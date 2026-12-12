"""Ingest GGG's public hourly Currency Exchange digest.

GET https://web.poecdn.com/api/currency-exchange/poe2/<unix_hour>

Each response holds every market pair that traded in that hour, across all leagues.
We store rows per (hour, league, market) and derive an executed-volume-weighted rate:
    rate(A->B) ≈ volume_traded[B] / volume_traded[A]
i.e. how many B were exchanged per A over the hour. That is the most honest "what
actually cleared" number available; lowest/highest_ratio are kept raw for reference.
"""

from __future__ import annotations

import asyncio
import logging
import time
from string import Template

import httpx
from starlette.concurrency import run_in_threadpool

from . import cache, db, devtelemetry, gateway, settings
from .config import DIGEST_BACKFILL_HOURS, DIGEST_POLL_SECONDS, GGG_DIGEST_URL
from .currencies import registry
from .datapolicy import MARKET_RETENTION_DAYS
from .threadwork import finish_write

log = logging.getLogger(__name__)

state = {"last_hour": None, "last_fetch": None, "last_error": None, "rows": 0}
_sync_lock = asyncio.Lock()


def _hour(ts: float) -> int:
    return int(ts) - int(ts) % 3600


async def _fetch(hour_id: int | None) -> dict:
    url = GGG_DIGEST_URL + (f"/{hour_id}" if hour_id else "")
    r = await gateway.request("GET", url, policy="digest")
    r.raise_for_status()
    return r.json()


def _store(hour: int, markets: list[dict]) -> int:
    rows = []
    for m in markets:
        pair = m.get("market_pair") or []
        if len(pair) != 2:
            continue
        a, b = pair
        vt, ls, hs, lr, hr = (
            m.get(k, {})
            for k in (
                "volume_traded",
                "lowest_stock",
                "highest_stock",
                "lowest_ratio",
                "highest_ratio",
            )
        )
        registry.resolve_meta(a)
        registry.resolve_meta(b)
        rows.append(
            (
                hour,
                m.get("league", ""),
                m.get("market_id", f"{a}|{b}"),
                a,
                b,
                vt.get(a),
                vt.get(b),
                ls.get(a),
                ls.get(b),
                hs.get(a),
                hs.get(b),
                lr.get(a),
                lr.get(b),
                hr.get(a),
                hr.get(b),
            )
        )
    with db.tx() as c:
        c.executemany(
            "INSERT OR REPLACE INTO digest_markets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
    return len(rows)


def cold_start_reason(cursor, seed_bundled: bool) -> str | None:
    """A missing digest cursor means the hourly digest rebuilds from scratch. With a seed bundled
    that is a full-sync fallback (the seed carries the cursor); without one (dev, server) it is
    how the DB is built."""
    return "digest-cold" if cursor is None and seed_bundled else None


def _store_page(
    cursor: int, markets: list, next_cursor: int, persisted: int | None
) -> None:
    rows = _store(cursor, markets)
    state.update(last_hour=cursor, last_fetch=time.time(), last_error=None, rows=rows)
    if next_cursor != persisted:
        db.kv_set("digest_cursor", next_cursor)


async def sync_once() -> None:
    async with _sync_lock:
        await _sync_pages()


async def _sync_pages() -> None:
    persisted = cursor = await run_in_threadpool(db.kv_get, "digest_cursor")
    if cursor is None:
        reason = cold_start_reason(cursor, bool(db.MARKET_SEED_PATH))
        if reason:
            devtelemetry.t0(
                reason,
                f"digest cursor missing with a seed bundled; backfilling {DIGEST_BACKFILL_HOURS}h from scratch",
            )
        cursor = _hour(time.time() - DIGEST_BACKFILL_HOURS * 3600)
    elif state["last_hour"] is None:
        state["last_hour"] = cursor - 3600  # restart: reflect what's already stored
    for _ in range(500):  # safety cap per sync pass
        try:
            data = await _fetch(cursor)
        except (httpx.HTTPError, gateway.RateLimited) as exc:
            if (
                isinstance(exc, httpx.HTTPStatusError)
                and exc.response.status_code == 404
            ):
                # the tip hour isn't published yet — caught up, not an error
                state.update(last_fetch=time.time(), last_error=None)
                return
            state["last_error"] = str(exc)
            log.warning("digest fetch failed: %s", exc)
            return
        markets = data.get("markets", [])
        nxt = data.get("next_change_id")
        next_cursor = cursor if nxt is None else nxt
        await finish_write(_store_page, cursor, markets, next_cursor, persisted)
        if nxt is None or nxt == cursor:
            break
        cursor = persisted = next_cursor


def prune_old() -> int:
    """Drop digest rows older than MARKET_RETENTION_DAYS (the longest reader window is 14d, so
    nothing can miss them). Runs in the background sync loop, never on a request."""
    cutoff = _hour(time.time()) - MARKET_RETENTION_DAYS * 86400
    with db.tx() as c:
        return c.execute(
            "DELETE FROM digest_markets WHERE hour < ?", (cutoff,)
        ).rowcount


ANALYZE_EVERY_S = 3600.0
_last_analyze = 0.0


def maybe_analyze(stored: bool) -> None:
    """Keep the planner's statistics honest as hours land. Statistics taken once, when the DB
    was empty, would tell SQLite the digest's pair index is worthless and send every card's
    history back to scanning the window. Hourly at most, and only after new rows."""
    global _last_analyze
    if not stored or time.time() - _last_analyze < ANALYZE_EVERY_S:
        return
    _last_analyze = time.time()
    db.analyze()


def _maintain(stored: bool) -> int:
    pruned = prune_old()
    maybe_analyze(stored)
    return pruned


async def run_forever() -> None:
    while True:
        try:
            before = state["last_hour"]
            await sync_once()
            n = await finish_write(_maintain, state["last_hour"] != before)
            if n:
                log.info(
                    "digest: pruned %d rows older than %dd", n, MARKET_RETENTION_DAYS
                )
        except Exception as exc:  # never let the loop die
            log.exception("digest loop error: %s", exc)
        await asyncio.sleep(DIGEST_POLL_SECONDS)


# ------------------------------------------------------------------ queries
def traded_bounds(rows) -> dict[tuple[str, str], tuple[float, float]]:
    """(cheapest, dearest) `cur_a` per `cur_b` that actually EXECUTED in each market across the
    window — one observation per traded hour.

    Not the digest's ratio columns: those are what was LISTED, and the book is full of bait (the
    divine<->exalted market carries a 1:1 listing beside the real 1:500, which reads as a 500x
    spread and would price a Divine at 3 Exalted). What people paid is solid: an active market
    repeats it hour after hour, an inactive one wanders by orders of magnitude."""
    out: dict[tuple[str, str], tuple[float, float]] = {}
    for r in rows:
        if not r["vol_a"] or not r["vol_b"]:
            continue
        px = r["vol_a"] / r["vol_b"]  # a per b, what this hour traded at
        prev = out.get((r["cur_a"], r["cur_b"]))
        out[(r["cur_a"], r["cur_b"])] = (
            (min(px, prev[0]), max(px, prev[1])) if prev else (px, px)
        )
    return out


def directed_rates(
    a: str,
    b: str,
    r,
    age: float,
    bounds: tuple[float, float] | None = None,
    wide_spread: float | None = None,
    rate: float | None = None,
    volume: tuple[float, float] | None = None,
    _settings: dict | None = None,
) -> dict[tuple[str, str], dict]:
    """The directed edges one traded hour of the a<->b market supports. An edge a->b hands you b,
    so someone must have been STANDING there offering b: the receiving side's standing stock
    (`hi_stock_*`) must be > 0. No sellers → no edge in that direction — traded volume is never a
    stand-in for stock (Esh's Radiance "for 13 chaos": zero Radiance ever listed for chaos, only
    chaos bids that a holder occasionally dumps into).

    `bounds` is (cheapest, dearest) `a` per `b` traded across the window (`traded_bounds`). When
    they are `wide_spread` apart this market is INACTIVE — nobody quotes it — and its executed
    average is a price nobody will give you: you buy at the dearest and sell at the cheapest,
    never in the middle (owner, 2026-09-19 — a Tecrod's Gaze that sells for 12 divine was offered
    at 471 exalted because one sparse hour traded 2 of them for 175 ex). A market that repeats its
    price keeps that price.

    `rate` is that market's `a` per `b` across the whole window (`window_rates`) and is what an
    ACTIVE market is priced at; without it the newest hour alone sets the price, which for a quiet
    market is one or two trades. The two mechanisms divide the space: `wide_spread` is the >2x
    trip-wire that gives up on a market, `rate` is the denoiser underneath it. Both directions come
    from the ONE number rather than from two divisions, so their product stays within a single
    rounding step of 1 — a market that traded against itself would be a free two-hop loop."""
    lo, hi = bounds or (0.0, 0.0)
    s = settings.get_settings() if _settings is None else _settings
    wide = settings.wide_spread(s) if wide_spread is None else wide_spread
    inactive = bool(lo > 0 and hi > 0 and wide > 0 and hi / lo >= wide)
    px = rate if rate else (r["vol_a"] / r["vol_b"])  # a per b
    if (
        inactive
        and volume
        and _deep(r, px, volume, settings.depth_hours(s), settings.depth_balance(s))
    ):
        inactive = False  # wide, but a book stands on both sides
    to_b = (1.0 / hi) if inactive else (1.0 / px)  # b per a — you pay the dearest
    to_a = lo if inactive else px  # a per b — you take the cheapest
    # `quoted_rate` is what the market would be priced at if it were quoted (the window rate),
    # carried on every edge so the value table can quote a currency's busiest market whatever
    # its spread says (Graph.quote_busiest_markets — the volume rule, owner 2026-09-23).
    out: dict[tuple[str, str], dict] = {}
    if r["hi_stock_b"]:
        out[(a, b)] = {
            "rate": to_b,
            "stock": r["hi_stock_b"],
            "inactive": inactive,
            "quoted_rate": 1.0 / px,
            "volume_from": r["vol_a"],
            "volume_to": r["vol_b"],
            "hour": r["hour"],
            "age_s": age,
        }
    if r["hi_stock_a"]:
        out[(b, a)] = {
            "rate": to_a,
            "stock": r["hi_stock_a"],
            "inactive": inactive,
            "quoted_rate": px,
            "volume_from": r["vol_b"],
            "volume_to": r["vol_a"],
            "hour": r["hour"],
            "age_s": age,
        }
    return out


def _deep(
    r, a_per_b: float, volume: tuple[float, float], min_hours: float, min_balance: float
) -> bool:
    """Whether the standing stock on BOTH sides of a market is a book: each side covers
    `min_hours` of that side's executed volume, and the thin side (in the deep side's units)
    holds at least `min_balance` of the deep one. A wide spread with this behind it is a market
    that is merely wide (owner, 2026-09-23); without it, one order against a wall is not."""
    va_h, vb_h = volume
    sa, sb = r["hi_stock_a"] or 0, r["hi_stock_b"] or 0
    hours = min(sa / va_h if va_h else 0.0, sb / vb_h if vb_h else 0.0)
    ua, ub = sa, sb * a_per_b  # both in a's units
    balance = min(ua, ub) / max(ua, ub) if max(ua, ub) else 0.0
    return hours >= min_hours and balance >= min_balance


def latest_rates(league: str, max_age_hours: int = 6) -> dict[tuple[str, str], dict]:
    """Directed rate map {(from, to): {...}} from the most recent hour(s) with data."""
    now = time.time()
    since = _hour(now) - max_age_hours * 3600
    with db.q() as c:
        rows = c.execute(
            """SELECT hour, cur_a, cur_b, vol_a, vol_b, hi_stock_a, hi_stock_b
               FROM digest_markets WHERE league=? AND hour>=? ORDER BY hour DESC""",
            (league, since),
        ).fetchall()
    bounds = traded_bounds(rows)  # how far the executed hours ran, per market
    # The pricing window is never narrower than the rows it prices: a setting past RATE_WINDOW_H
    # would otherwise leave the older markets to their newest hour alone.
    priced = window_rates(league, max(RATE_WINDOW_H, max_age_hours))
    day = pair_volume(
        league, 24
    )  # each side's executed units per hour: the depth yardstick
    s = settings.get_settings()
    wide = settings.wide_spread(s)
    out: dict[tuple[str, str], dict] = {}
    for r in rows:
        a = registry.resolve_meta(r["cur_a"])
        b = registry.resolve_meta(r["cur_b"])
        if not a or not b or not r["vol_a"] or not r["vol_b"]:
            continue
        if (a, b) in out or (b, a) in out:  # newest hour already recorded
            continue
        out.update(
            directed_rates(
                a,
                b,
                r,
                now - (r["hour"] + 3600),
                bounds.get((r["cur_a"], r["cur_b"])),
                wide,
                priced.get((r["cur_a"], r["cur_b"])),
                volume=(day.get((a, b), 0.0), day.get((b, a), 0.0)),
                _settings=s,
            )
        )
    return out


# ------------------------------------------------------------------ what a market is priced at
# A quiet market trades once or twice a day, so in 13% of market-hours the window above holds
# exactly ONE traded hour — and 87% of those move 1-2 units, where a single misclick becomes the
# price for hours. `traded_bounds` cannot catch it: one hour means lo == hi, which reads as a
# perfectly steady market. Pricing from a longer window instead, each hour weighted by what it
# traded and halved every RATE_HALF_LIFE_H, cut rates that miss the next day's executed average by
# 2x from 5.2% of active market-hours to 3.8%, and by 5x from 0.7% to 0.3% (197,398 market-hours
# of the owner's DB, 2026-09-20). A busy market does not move: its own recent hours already carry
# nearly all the weight, which is what makes one rule safe for every market.
#
# The result is a weighted MEDIANT of hours the market really traded at, so it can never fall
# outside them — we cannot print a price nobody paid. `tests/test_window_rates.py` holds that, and
# the exactness of the summation, over every market in the production DB.
RATE_HALF_LIFE_H = 12.0
RATE_WINDOW_H = 48  # 4 half-lives; older hours are worth under 6% of the newest

_rate_cache: dict[tuple[str, int], tuple[float, object, dict]] = {}


def window_rates(
    league: str, hours: int = RATE_WINDOW_H
) -> dict[tuple[str, str], float]:
    """`cur_a` per `cur_b` for every market that traded in the window, keyed on the raw metadata
    ids `traded_bounds` uses. Rebuilt only when a new digest hour lands — `latest_rates` runs on
    every graph build, and the graph is rebuilt every few seconds."""
    return cache.memo(
        _rate_cache,
        (league, hours),
        86_400.0,
        lambda: _window_rates(league, hours),
        version=state["last_hour"],
        max_entries=8,
    )


def _window_rates(league: str, hours: int) -> dict[tuple[str, str], float]:
    now = _hour(time.time())
    with db.q() as c:
        rows = c.execute(
            _TRADED_ROWS,
            (league, now - hours * 3600),
        ).fetchall()
    return _fold_rates(rows, now)


def _fold_rates(rows, now: int) -> dict[tuple[str, str], float]:
    """Fold traded hours into one `cur_a` per `cur_b` per market. Pure over the rows, so a test
    can push the whole production DB through it and check the answer against exact summation."""
    acc: dict[tuple[str, str], list[float]] = {}
    for r in rows:
        va, vb = r["vol_a"], r["vol_b"]
        if not va or not vb:  # a side with no volume has no rate to contribute
            continue
        w = 2.0 ** (-((now - r["hour"]) / 3600.0) / RATE_HALF_LIFE_H)
        e = acc.get((r["cur_a"], r["cur_b"]))
        if e is None:
            e = acc[(r["cur_a"], r["cur_b"])] = [0.0, 0.0]
        e[0] += w * va
        e[1] += w * vb
    return {k: a / b for k, (a, b) in acc.items() if b > 0}


# An hour with no volume on a side has no rate, so the history readers below pass over it. Asking
# SQLite not to hand it over is the same judgement one step earlier: a fifth of the rows, never
# materialised. Written to match `not va or not vb` exactly, NULL and 0 alike — proved equal for
# every market in `tests/test_query_plans.py`, and over the owner's DB (933,985 rows, 9,538
# markets, 0 differences). The rows stay in the table; only these two readers skip them, and the
# Python guard below stays as the thing that can never divide by zero.
TRADED_ONLY = (
    " AND vol_a IS NOT NULL AND vol_a <> 0 AND vol_b IS NOT NULL AND vol_b <> 0"
)
_TRADED_ROWS = Template(
    "SELECT hour, cur_a, cur_b, vol_a, vol_b FROM digest_markets "
    "WHERE league=? AND hour>=?$traded"
).substitute(traded=TRADED_ONLY)
_PAIR_HISTORY = Template(
    Template(
        """SELECT hour, cur_a, cur_b, vol_a, vol_b FROM digest_markets WHERE league=? AND hour>=?
                AND ((cur_a IN ($a) AND cur_b IN ($b)) OR (cur_a IN ($b) AND cur_b IN ($a)))$traded ORDER BY hour"""
    ).safe_substitute(traded=TRADED_ONLY)
)
_PARTNER_VOLUME = Template(
    """SELECT cur_a, cur_b, SUM(vol_a) va, SUM(vol_b) vb FROM digest_markets
                    WHERE league=? AND hour>=? AND (cur_a IN ($ids) OR cur_b IN ($ids))
                    GROUP BY cur_a, cur_b"""
)


def pair_history(league: str, a: str, b: str, hours: int = 168) -> list[dict]:
    """Hourly series for the a<->b market, expressed as b per a."""
    metas_a = registry.metas(a)
    metas_b = registry.metas(b)
    if not metas_a or not metas_b:
        return []
    since = _hour(time.time()) - hours * 3600
    with db.q() as c:
        rows = c.execute(
            db.sql_with_lists(_PAIR_HISTORY, a=len(metas_a), b=len(metas_b)),
            (league, since, *metas_a, *metas_b, *metas_b, *metas_a),
        ).fetchall()
    series = []
    for r in rows:
        flipped = r["cur_a"] in metas_b
        va, vb = (r["vol_b"], r["vol_a"]) if flipped else (r["vol_a"], r["vol_b"])
        if not va or not vb:
            continue
        series.append(
            {"hour": r["hour"], "rate": vb / va, "volume_a": va, "volume_b": vb}
        )
    return series


def window_history(league: str, hours: int = 168):
    """`pair_history` for MANY pairs over one window: the window's rows are read ONCE (one index
    range scan) and grouped by market, and the returned `history(a, b)` answers any pair from
    memory exactly as `pair_history(league, a, b, hours)` would. Per-pair queries cost a table
    lookup for every row in the window (the (league, hour) index doesn't carry the pair), which
    made carding hundreds of assets (Hold, Movers) take tens of seconds."""
    since = _hour(time.time()) - hours * 3600
    with db.q() as c:
        rows = c.execute(
            _TRADED_ROWS,
            (league, since),
        ).fetchall()
    by_pair: dict[tuple[str, str], list] = {}
    for r in rows:
        by_pair.setdefault((r["cur_a"], r["cur_b"]), []).append(r)

    def history(a: str, b: str, _hours: int | None = None) -> list[dict]:
        metas_a, metas_b = registry.metas(a), registry.metas(b)
        found = []
        for ma in metas_a:
            for mb in metas_b:
                found += [(r, False) for r in by_pair.get((ma, mb), ())]
                found += [(r, True) for r in by_pair.get((mb, ma), ())]
        series = []
        for r, flipped in sorted(found, key=lambda x: x[0]["hour"]):
            va, vb = (r["vol_b"], r["vol_a"]) if flipped else (r["vol_a"], r["vol_b"])
            if not va or not vb:
                continue
            series.append(
                {"hour": r["hour"], "rate": vb / va, "volume_a": va, "volume_b": vb}
            )
        return series

    return history


_volume_cache: dict[tuple[str, float], tuple[float, dict]] = {}
_activity_cache: dict[tuple[str, int, int], tuple[float, dict]] = {}

ACTIVITY_RECENT_H = 6
ACTIVITY_WINDOW_H = 24


def pair_activity(
    league: str,
    recent_hours: int = ACTIVITY_RECENT_H,
    stab_hours: int = ACTIVITY_WINDOW_H,
) -> dict:
    """Recent flow and 24h stability per market for route sizing/filtering (never pricing).

    One index range scan over max(recent_hours, stab_hours) of `digest_markets`, cached
    on `state["last_hour"]`:
      - league_hours: distinct digest hours present in `stab_hours` (0 on synthetic/empty DBs)
      - vol_recent:   {(a, b): avg src units/h over `recent_hours`} (quiet hours count as 0)
      - hours_active: {canon_pair: distinct traded hours in `stab_hours`}
      - range_24h:    {canon_pair: trimmed spread across hourly executed rates in `stab_hours`, preserving fresh 2-hour step re-pricings}
    """
    return cache.memo(
        _activity_cache,
        (league, recent_hours, stab_hours),
        600,
        lambda: _pair_activity(league, recent_hours, stab_hours),
        version=state["last_hour"],
    )


def _trimmed_range(pxs: list[float]) -> float:
    """Outlier-resistant spread (trimmed p90 / p10) across chronological hourly executed rates.

    Trims `len(pxs) // 10` observations from each tail (1 each for 10-19h, 2 each for 20-24h),
    so a single thin outlier print cannot ban a liquid market for 24h while genuinely wild pairs
    still report a wide spread. Preserves a sustained fresh re-pricing across the newest 2 traded
    hours while staying immune to any single-hour outlier (even at the newest hour)."""
    n = len(pxs)
    if n < 2:
        return 1.0
    s = sorted(pxs)
    trim = n // 10
    lo, hi = s[trim], s[n - 1 - trim]
    recent_hi = min(pxs[-2], pxs[-1])
    recent_lo = max(pxs[-2], pxs[-1])
    hi = max(hi, recent_hi)
    lo = min(lo, recent_lo)
    return (hi / lo) if lo > 0 else 1.0


def _pair_activity(league: str, recent_hours: int, stab_hours: int) -> dict:
    now = _hour(time.time())
    win = max(recent_hours, stab_hours)
    since = now - win * 3600
    recent_since = now - recent_hours * 3600
    stab_since = now - stab_hours * 3600
    with db.q() as c:
        rows = c.execute(
            """SELECT hour, cur_a, cur_b, vol_a, vol_b FROM digest_markets
               WHERE league=? AND hour>=?""",
            (league, since),
        ).fetchall()
    league_hrs: set[int] = set()
    vol_recent: dict[tuple[str, str], float] = {}
    hrs_active: dict[tuple[str, str], set[int]] = {}
    px_by_pair: dict[tuple[str, str], list[tuple[int, float]]] = {}
    for r in rows:
        h = r["hour"]
        if h >= stab_since:
            league_hrs.add(h)
        a = registry.resolve_meta(r["cur_a"])
        b = registry.resolve_meta(r["cur_b"])
        if not a or not b:
            continue
        va = float(r["vol_a"] or 0.0)
        vb = float(r["vol_b"] or 0.0)
        if h >= recent_since:
            vol_recent[(a, b)] = vol_recent.get((a, b), 0.0) + va / recent_hours
            vol_recent[(b, a)] = vol_recent.get((b, a), 0.0) + vb / recent_hours
        if h >= stab_since and va > 0 and vb > 0:
            canon = (a, b) if a < b else (b, a)
            px = (va / vb) if a < b else (vb / va)
            hrs_active.setdefault(canon, set()).add(h)
            px_by_pair.setdefault(canon, []).append((h, px))
    return {
        "league_hours": len(league_hrs),
        "vol_recent": vol_recent,
        "hours_active": {k: len(v) for k, v in hrs_active.items()},
        "range_24h": {
            k: _trimmed_range([px for _, px in sorted(pts)])
            for k, pts in px_by_pair.items()
        },
    }


def pair_volume(league: str, hours: float = 24) -> dict[tuple[str, str], float]:
    """Executed volume per hour of the *source* currency for each directed pair,
    averaged over the whole window (quiet hours count as zero — that's the point). A league younger
    than the window is averaged over the hours it has existed: the hours before it began are not quiet hours."""
    # Versioned on the digest hour, like window_rates: a catch-up after a day closed must not leave the empty
    # answer computed while the data was stale in place for ten minutes (no edge passes the depth yardstick).
    return cache.memo(
        _volume_cache,
        (league, hours),
        600,
        lambda: _pair_volume(league, hours),
        version=state["last_hour"],
    )


def _pair_volume(league: str, hours: float) -> dict[tuple[str, str], float]:
    now = _hour(time.time())
    since = now - hours * 3600
    with db.q() as c:
        first = c.execute(
            "SELECT MIN(hour) FROM digest_markets WHERE league=?", (league,)
        ).fetchone()[0]
        rows = c.execute(
            """SELECT cur_a, cur_b, SUM(vol_a) va, SUM(vol_b) vb FROM digest_markets
                            WHERE league=? AND hour>=? GROUP BY cur_a, cur_b""",
            (league, since),
        ).fetchall()
    if first is not None and first > since:
        hours = max(1.0, (now - first) / 3600)  # the closed hours since its first
    out: dict[tuple[str, str], float] = {}
    for r in rows:
        a, b = registry.resolve_meta(r["cur_a"]), registry.resolve_meta(r["cur_b"])
        if not a or not b:
            continue
        out[(a, b)] = out.get((a, b), 0) + (r["va"] or 0) / hours
        out[(b, a)] = out.get((b, a), 0) + (r["vb"] or 0) / hours
    return out


_partners_cache: dict[tuple[str, str, int], tuple[float, list[tuple[str, float]]]] = {}


def partners(league: str, want: str, hours: int = 168) -> list[tuple[str, float]]:
    """Haves that actually trade into `want`, ranked by executed volume of `want` over
    the window. Drives batch padding: the pairs the market uses most get the free slots."""
    return cache.memo(
        _partners_cache,
        (league, want, hours),
        600,
        lambda: _partners(league, want, hours),
        version=state["last_hour"],
    )


def _partners(league: str, want: str, hours: int) -> list[tuple[str, float]]:
    metas = registry.metas(want)
    out: list[tuple[str, float]] = []
    if metas:
        since = _hour(time.time()) - hours * 3600
        with db.q() as c:
            rows = c.execute(
                db.sql_with_lists(_PARTNER_VOLUME, ids=len(metas)),
                (league, since, *metas, *metas),
            ).fetchall()
        agg: dict[str, float] = {}
        for r in rows:
            if r["cur_a"] in metas:
                other, vol = r["cur_b"], r["va"] or 0
            else:
                other, vol = r["cur_a"], r["vb"] or 0
            tid = registry.resolve_meta(other)
            if tid and tid != want:
                agg[tid] = agg.get(tid, 0) + vol
        out = sorted(agg.items(), key=lambda kv: kv[1], reverse=True)
    return out


def top_markets(league: str, hours: int = 24, limit: int = 40) -> list[dict]:
    since = _hour(time.time()) - hours * 3600
    with db.q() as c:
        rows = c.execute(
            """SELECT cur_a, cur_b, SUM(vol_a) va, SUM(vol_b) vb, COUNT(*) n
               FROM digest_markets WHERE league=? AND hour>=? GROUP BY cur_a, cur_b
               ORDER BY n DESC, va DESC LIMIT ?""",
            (league, since, limit),
        ).fetchall()
    return [
        {
            "a": registry.resolve_meta(r["cur_a"]) or r["cur_a"],
            "b": registry.resolve_meta(r["cur_b"]) or r["cur_b"],
            "meta_a": r["cur_a"],
            "meta_b": r["cur_b"],
            "volume_a": r["va"],
            "volume_b": r["vb"],
            "hours_active": r["n"],
        }
        for r in rows
    ]


def top_markets_valued(
    league: str, hours: int, limit: int, by: str, ref_value: dict[str, float]
) -> list[dict]:
    """Busiest markets with `value_ex` (traded value in the reference, volume × ref value; the other
    side of the trade is the fallback). `by='activity'` keeps the raw turnover order; `by='value'`
    re-sorts on value_ex. Pulls the full field (not top-N) so a value sort is over every market."""
    rows = top_markets(league, hours, max(limit, 1000))
    for r in rows:
        va = (r.get("volume_a") or 0) * (ref_value.get(r["a"]) or 0)
        vb = (r.get("volume_b") or 0) * (ref_value.get(r["b"]) or 0)
        r["value_ex"] = round(va or vb, 2) if (va or vb) else None
        # the market's own realised rate over the window: b per a (the number a trader reads beside the volume)
        r["rate"] = (
            ((r.get("volume_b") or 0) / r["volume_a"]) if r.get("volume_a") else None
        )  # raw; the view rounds
    if by == "value":
        rows.sort(key=lambda r: r.get("value_ex") or 0, reverse=True)
    return rows[:limit]
