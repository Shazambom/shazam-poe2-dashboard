"""Single outbound HTTP gateway with per-host rate policies.

Every request the backend makes goes through `request()`. Each policy owns a
pyrate-limiter `Limiter` (sliding window, multiple rates) that starts conservative and
is re-derived from GGG's `X-Rate-Limit-*` headers after every response, scaled by a
safety factor so we never approach the real ceiling. 429s (or a state header showing
the window nearly spent) put the policy in a penalty box that all callers wait on.

GGG header format (per rule in X-Rate-Limit-Rules, e.g. "Ip,Account"):
  X-Rate-Limit-Ip:        12:6:60,16:12:120     -> hits:window_s:penalty_s, ...
  X-Rate-Limit-Ip-State:  3:6:0,4:12:0          -> hits_so_far:window_s:penalty_active
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import cast
from urllib.parse import urlparse

import httpx
from pyrate_limiter import Duration, InMemoryBucket, Limiter, Rate, RateItem

from .config import USER_AGENT

log = logging.getLogger(__name__)

SAFETY = 0.5  # use at most half of any advertised window
PRESSURE_MIN_WINDOW_S = 60  # Policy.pressure reads windows at least this long
STATE_HOLD = 0.8  # if a window is >80% spent, hold until it rolls
DEFAULT_TIMEOUT = 30


class RateLimited(Exception):
    def __init__(self, retry_after: float, policy: str):
        super().__init__(f"{policy}: rate limited, retry after {retry_after:.0f}s")
        self.retry_after = retry_after


@dataclass
class Policy:
    name: str
    rates: list[Rate]
    hosts: tuple[str, ...]
    limiter: Limiter = field(init=False)
    penalty_until: float = 0.0
    last_headers: dict = field(default_factory=dict)
    requests: int = 0
    throttled: int = 0
    advertised: list[tuple[int, int, int]] = field(default_factory=list)
    last_states: list[tuple[int, int, int]] = field(
        default_factory=list
    )  # (hits, window_s, limit) as the site last reported
    last_states_at: float = 0.0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    safety: float = SAFETY  # the share of an advertised window this policy uses

    def __post_init__(self) -> None:
        self.limiter = Limiter(self.rates)

    # ---------------------------------------------------------- waiting
    async def acquire(self, timeout: float = 120) -> None:
        while True:
            hold = self.penalty_until - time.time()
            if hold <= 0:
                break
            await asyncio.sleep(min(hold, 5))
        ok = await self.limiter.try_acquire_async(
            self.name, blocking=True, timeout=timeout
        )
        if not ok:
            raise RateLimited(timeout, self.name)
        self.requests += 1

    def penalize(self, seconds: float, why: str) -> None:
        self.penalty_until = max(self.penalty_until, time.time() + seconds)
        self.throttled += 1
        log.warning("%s: holding %.0fs (%s)", self.name, seconds, why)

    def headroom(self, now: float | None = None) -> float:
        """The free share of the tightest window the site last reported (its state headers count every
        request on the account/IP — the user's own browsing too, via the trade tap's /observe). A window
        that has rolled over since it was reported counts as free; nothing reported = 1.0."""
        now = time.time() if now is None else now
        free = [
            1 - hits / lim
            for hits, win, lim in self.last_states
            if lim and now - self.last_states_at < win
        ]
        return max(0.0, min(free, default=1.0))

    def pressure(self, now: float | None = None) -> float:
        """The used share (0–1) of the fullest window of a minute or longer the site last reported: how
        close this budget is to the site's own limit. Shorter windows are bursts, gone before anyone could
        act on them. A window that has rolled over since it was reported counts as empty."""
        now = time.time() if now is None else now
        used = [
            hits / lim
            for hits, win, lim in self.last_states
            if lim and win >= PRESSURE_MIN_WINDOW_S and now - self.last_states_at < win
        ]
        return min(1.0, max(used, default=0.0))

    def _spare_wait(self, spare: float, now: float) -> float:
        """Seconds until every window has its required share free again (0 when it has).
        Short burst windows (< 60 s) keep the full `spare` headroom so live pings stay instant;
        long windows (>= 60 s) cap spare at `self.safety` so multi-batch reads fit one window."""
        elapsed = now - self.last_states_at
        waits = [
            win - elapsed
            for hits, win, lim in self.last_states
            if lim
            and elapsed < win
            and 1 - hits / lim
            < (min(spare, self.safety) if win >= PRESSURE_MIN_WINDOW_S else spare)
        ]
        return max(1.0, min(*waits, 30.0)) if waits else 0.0

    def try_acquire_now(self, spare: float = 0.0) -> float:
        """Non-blocking reservation for an out-of-process caller (the Electron live-search engine):
        0.0 when a slot was taken, else the seconds to wait. Never sleeps — request threads stay
        snappy; the caller decides whether to retry. `spare` (0–1): a low-priority request (reprice's
        extra listings) is refused unless every reported window has at least that share free; a
        refusal spends nothing."""
        now = time.time()
        hold = self.penalty_until - now
        if hold > 0:
            return hold
        if spare > 0:
            wait = self._spare_wait(spare, now)
            if wait > 0:
                return wait
        if not self.limiter.try_acquire(self.name, blocking=False):
            return max(1.0, min(self._refused_wait(now), 30.0))
        self.requests += 1
        return 0.0

    def _refused_wait(self, now: float) -> float:
        """Seconds until the limiter has a slot again — from the bucket that is full (a long rule can be the one), not
        a guess from the windows. Falls back to the shortest window if the library cannot say."""
        try:
            # Limiter(rates) creates a synchronous InMemoryBucket.
            bucket = cast(
                InMemoryBucket, self.limiter.bucket_factory.get(RateItem(self.name, 0))
            )
            ms = cast(int, bucket.waiting(RateItem(self.name, cast(int, bucket.now()))))
            if ms and ms > 0:
                return ms / 1000.0
        except Exception:  # an internal of the rate library changed: still answer
            log.debug(
                "could not calculate the limiter wait from its bucket", exc_info=True
            )
        return min((r.interval for r in self.rates), default=1000) / 1000.0

    def hint(self) -> None:
        """A request made by ANOTHER process on the same account/IP (an EE2 price check) just spent a
        slot: consume one from our view if there is one, never penalise, never block."""
        self.limiter.try_acquire(self.name, blocking=False)
        self.requests += 1

    # ---------------------------------------------------------- adapting
    def observe(self, resp: httpx.Response) -> None:
        self.observe_headers(resp.status_code, dict(resp.headers.items()))

    @staticmethod
    def _refused_for(h: dict) -> float:
        """Seconds a 429 refuses for: its Retry-After, else the longest penalty in the site's own counters
        ("hits:window:penalty", one per rule), else a minute."""
        try:
            ra = float(h.get("retry-after", 0))
        except ValueError:
            ra = 0.0
        if ra > 0:
            return ra
        worst = max(
            (
                p
                for k, v in h.items()
                if k.endswith("-state")
                for _, _, p in _triples(str(v))
            ),
            default=0,
        )
        return float(worst) or 60.0

    def observe_headers(self, status_code: int, headers: dict) -> None:
        """Reconcile to the server's X-Rate-Limit-* view. Also the entry point for headers
        observed by another process against the same budget (Electron → /api/ratelimits/observe)."""
        h = {
            k.lower(): v
            for k, v in headers.items()
            if k.lower().startswith("x-rate-limit") or k.lower() == "retry-after"
        }
        if h:
            self.last_headers = h
        if status_code == 429:
            self.penalize(self._refused_for(h) + 1, "429")
            return
        rules = [
            r.strip().lower()
            for r in h.get("x-rate-limit-rules", "").split(",")
            if r.strip()
        ]
        if not rules:
            return
        advertised: list[tuple[int, int, int]] = []
        reported: list[tuple[int, int, int]] = []
        hold = 0.0
        for rule in rules:
            limits = _triples(h.get(f"x-rate-limit-{rule}", ""))
            states = _triples(h.get(f"x-rate-limit-{rule}-state", ""))
            advertised += limits
            for (lim, win, _pen), st in zip(
                limits, states + [(0, 0, 0)] * len(limits), strict=False
            ):
                hits, _, pen_active = st
                reported.append((hits, win, lim))
                if pen_active:
                    hold = max(hold, pen_active)
                elif lim and hits >= max(1, int(lim * STATE_HOLD)):
                    hold = max(hold, min(win, 30))
        if reported:
            self.last_states, self.last_states_at = reported, time.time()
        if hold:
            self.penalize(hold, "window nearly spent")
        if advertised and advertised != self.advertised:
            self.advertised = advertised
            rates = _rate_chain(
                [(max(1, int(lim * self.safety)), win) for lim, win, _ in advertised]
            )
            try:
                limiter = Limiter(rates)
            except (
                ValueError
            ) as exc:  # never keep reporting rules the limiter does not enforce
                log.warning(
                    "%s: kept the previous rates; %s rejected (%s)",
                    self.name,
                    [(r.limit, r.interval // 1000) for r in rates],
                    exc,
                )
                return
            self.rates, self.limiter = rates, limiter
            log.info(
                "%s: rates now %s",
                self.name,
                [(r.limit, r.interval // 1000) for r in self.rates],
            )

    def to_json(self) -> dict:
        return {
            "name": self.name,
            "rates": [
                {"limit": r.limit, "window_s": r.interval // 1000} for r in self.rates
            ],
            "advertised": [
                {"limit": limit, "window_s": w, "penalty_s": p}
                for limit, w, p in self.advertised
            ],
            "penalty_remaining_s": max(0.0, self.penalty_until - time.time()),
            "requests": self.requests,
            "throttled": self.throttled,
            "pressure": round(self.pressure(), 3),
            # The answer the Live page shows a banner on: the site's counter has reached the share this
            # budget stops at, so from here listings are refused.
            "near_limit": self.pressure() >= min(self.safety, STATE_HOLD),
            "state": self.last_headers.get("x-rate-limit-ip-state")
            or self.last_headers.get("x-rate-limit-account-state"),
        }


def _rate_chain(rules: list[tuple[int, int]]) -> list[Rate]:
    """(limit, window_s) rules → a rate list pyrate-limiter accepts (longer windows: larger limits, a rate that never
    rises) that never loosens a rule. Equal windows keep the strictest limit; a shorter rule whose limit a longer one
    already matches is dropped (the longer is stricter); a longer rule allowing a higher rate than the rule before it
    is dropped only when that rule implies it (1 per 5 s is at most 2 per 10 s, under 4 per 10 s) — otherwise the
    shorter rule is tightened until it does (3 per 4 s can put 6 inside 5 s; 2 per 4 s holds 4 per 5 s)."""
    by_win: dict[int, int] = {}
    for lim, win in rules:
        if win > 0 and lim > 0:
            by_win[win] = min(lim, by_win.get(win, lim))
    kept: list[tuple[int, int]] = []

    def add(lim: int, win: int) -> None:
        while (
            kept and lim <= kept[-1][0]
        ):  # the new, longer rule is stricter: the shorter one is redundant
            kept.pop()
        if kept and lim / win > kept[-1][0] / kept[-1][1]:
            short_lim, short_win = kept[-1]
            k = -(
                -win // short_win
            )  # how many shorter windows can touch one longer window
            if short_lim * k <= lim:
                return  # implied: the shorter rule already holds the longer one
            kept.pop()  # not implied: tighten the shorter rule until it is (never loosen)
            add(max(1, lim // k), short_win)
            return
        kept.append((lim, win))

    for win in sorted(by_win):
        add(by_win[win], win)
    return [Rate(lim, Duration.SECOND * win) for lim, win in kept]


def _triples(s: str) -> list[tuple[int, int, int]]:
    out = []
    for part in s.split(","):
        bits = part.strip().split(":")
        if len(bits) == 3 and all(b.isdigit() for b in bits):
            out.append((int(bits[0]), int(bits[1]), int(bits[2])))
    return out


POLICIES: dict[str, Policy] = {
    p.name: p
    for p in [
        # Trade-site exchange: undocumented, the strictest. Start at 1 per 6 s / 8 per minute.
        Policy(
            "trade",
            [Rate(1, Duration.SECOND * 6), Rate(8, Duration.MINUTE)],
            ("www.pathofexile.com", "pathofexile2.com"),
        ),
        # Trade-site listing fetch + whisper, driven by the Electron live-search engine through
        # /api/ratelimits (same host, separate GGG rules; reached by override only — host lookup
        # resolves to "trade" above). Conservative starts; re-derived from headers like the rest.
        Policy(
            "trade-fetch",
            [Rate(1, Duration.SECOND), Rate(20, Duration.MINUTE)],
            ("www.pathofexile.com", "pathofexile2.com"),
        ),
        Policy(
            "trade-whisper",
            [Rate(1, Duration.SECOND * 2), Rate(10, Duration.MINUTE)],
            ("www.pathofexile.com", "pathofexile2.com"),
        ),
        # Trade-site item search (POST /api/trade2/search) on the account: the unique price floor
        # (desktop/src/trade/uniqueprice.js) spends it, and an ExiledExchange2 price check reports its search
        # here too (ee2-history hint). A conservative start (one per 10 s, four a minute) until the site's
        # headers re-derive it.
        Policy(
            "trade-search",
            [Rate(1, Duration.SECOND * 10), Rate(4, Duration.MINUTE)],
            ("www.pathofexile.com", "pathofexile2.com"),
        ),
        # Merchant History (/api/trade2/history) for the Sales tab. Observed 2026-09-17: a handful of GETs
        # across two machines on one account → 429 with retry-after ≈ 1 h. The budget is per ACCOUNT, so start
        # far below anything that could trip it (one per 5 min, six per hour); headers can only loosen it. The
        # tab polls every 10 min while visible and never on a mere re-open (see SalesView).
        Policy(
            "trade-history",
            [Rate(1, Duration.MINUTE * 5), Rate(6, Duration.HOUR)],
            ("www.pathofexile.com", "pathofexile2.com"),
        ),
        # OAuth'd account API and token endpoint.
        Policy(
            "ggg-api",
            [Rate(1, Duration.SECOND * 2), Rate(20, Duration.MINUTE)],
            ("api.pathofexile.com",),
        ),
        # Public hourly digest CDN: no headers. Quick enough that a week's backfill
        # lands in a few minutes, still far below anything a CDN would notice.
        Policy(
            "digest",
            [Rate(1, Duration.SECOND), Rate(30, Duration.MINUTE)],
            ("web.poecdn.com",),
        ),
        # Static/community mirrors.
        Policy(
            "static",
            [Rate(1, Duration.SECOND), Rate(30, Duration.MINUTE)],
            ("ggpk.exposed", "github.com", "objects.githubusercontent.com"),
        ),
        # poe2scout economy history — no auth, Cloudflare-fronted; be polite.
        Policy(
            "poe2scout",
            [Rate(1, Duration.SECOND), Rate(20, Duration.MINUTE)],
            ("api.poe2scout.com",),
        ),
        # poe2db item pages, read by the mod-pool build on shazam only (app/modpool.py): a hundred
        # pages once a day, spaced out.
        Policy(
            "poe2db",
            [Rate(1, Duration.SECOND * 2), Rate(20, Duration.MINUTE)],
            ("poe2db.tw",),
        ),
    ]
}


def policy_for(url: str, override: str | None = None) -> Policy:
    if override:
        return POLICIES[override]
    host = urlparse(url).hostname or ""
    for p in POLICIES.values():
        if host in p.hosts:
            return p
    return POLICIES["static"]


_client: httpx.AsyncClient | None = None


def client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(
            timeout=DEFAULT_TIMEOUT,
            headers={"User-Agent": USER_AGENT},
            follow_redirects=True,
        )
    return _client


async def request(
    method: str, url: str, *, policy: str | None = None, retries: int = 2, **kw
) -> httpx.Response:
    """Rate-limited request. Waits for the policy's window, adapts to headers, and
    retries once after a 429 penalty. Raises RateLimited if it can't get a slot."""
    p = policy_for(url, policy)
    for attempt in range(retries + 1):
        await p.acquire()
        resp = await client().request(method, url, **kw)
        p.observe(resp)
        if resp.status_code != 429:
            return resp
        if attempt == retries:
            raise RateLimited(max(1.0, p.penalty_until - time.time()), p.name)
    raise RateLimited(60, p.name)  # unreachable


async def aclose() -> None:
    """Close the shared httpx client on shutdown so pooled sockets are released cleanly."""
    global _client
    c, _client = _client, None
    if c is not None:
        await c.aclose()


def status() -> dict:
    return {k: v.to_json() for k, v in POLICIES.items()}
