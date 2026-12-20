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
import math
import time
from string import Template
from typing import TypeGuard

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
# perfectly steady market. Pricing from a 48h window weighted by volume and halved every
# RATE_HALF_LIFE_H keeps thin markets anchored against misclicks.
#
# Pure wall-clock decay alone, however, leaves a steady liquid market's newest closed hour with
# only ~6% of the 48h weight, causing ~20-38% lag when a liquid item reprices (e.g. Aldur's Legacy
# on 2026-12-19: 66.68d closed hour shown as 47.78d). To track genuine liquid shifts without
# eroding steady-market depth or chasing single-hour bursts/oscillations:
#   - Every hour still keeps its 12h wall-clock baseline (steady markets never self-retire).
#   - When consecutive hours agree smoothly without oscillating (`eff_ag > RATE_CONFIRM_MIN_AGREE`),
#     their paired scarcer-side volume `min(va, vb, pva, pvb)` confirms a real price level and
#     retires older hours ONLY to the extent those older hours disagree with the confirmed price
#     (`1 - agree(old, confirmed)`), with that retirement power itself decaying over
#     `RATE_CONFIRM_DECAY_H` so a brief pump fades if the market goes quiet and drifts back.
#
# Because every weight is strictly positive and symmetric in `(vol_a, vol_b)`, the result remains a
# weighted MEDIANT of hours the market really traded at (never outside `[min, max]`, reciprocal to
# machine precision, and exact on steady or single-hour markets). `tests/test_window_rates.py` and
# `tests/test_pricing_fuzz.py` hold these invariants across synthetic, adversarial, and real DBs.
RATE_HALF_LIFE_H = 12.0
RATE_WINDOW_H = 48  # 4 half-lives; older hours are worth under 6% of the newest
RATE_CONFIRM_UNITS = (
    6.0  # paired scarcer-side units scaling confirmed regime retirement
)
RATE_CONFIRM_MIN_AGREE = (
    0.67  # > 1/1.5: blocks 1.5x+ bid-ask bounces & single-hour spikes
)
RATE_CONFIRM_DECAY_H = (
    4.0  # half-life of retirement power (prevents permanent burned-bridge lock)
)
_DECAY_CUTOFF_HL = 1074.0  # exact IEEE-754 float64 underflow cutoff for 2**(-hl)
_REBASE_SPAN_S = (
    200 * 3600
)  # rebase incremental scale every ~200h (2**50 << float64 max)

_rate_cache: dict[tuple[str, int], tuple[float, object, dict]] = {}


def _pos_finite(x: object) -> TypeGuard[int | float]:
    return (
        isinstance(x, (int, float))
        and not isinstance(x, bool)
        and math.isfinite(x)
        and x > 0.0
    )


def _rate_agree(va: float, vb: float, pva: float, pvb: float) -> float:
    """Overflow/underflow-safe symmetric ratio agreement `min(r1/r2, r2/r1)` in [0, 1]."""
    m1 = va if va > vb else vb
    m2 = pva if pva > pvb else pvb
    x = (va / m1) * (pvb / m2)
    y = (pva / m2) * (vb / m1)
    hi = x if x > y else y
    if hi <= 0.0:
        return 0.0
    lo = y if x > y else x
    return lo / hi


def _confirm_step(
    va: float, vb: float, pva: float, pvb: float, p2a: float, p2b: float
) -> tuple[float, float]:
    """Continuous, symmetric, non-oscillating confirmation strength for `(j-2, j-1, j)`.

    Returns `(raw_ev, ag)`. A bounce back toward `j-2` (`ag2 > ag`) smoothly reduces effective
    agreement via `2*ag - ag2`, suppressing alternating bid-ask sawtooths with zero boolean cliffs.
    """
    ag = _rate_agree(va, vb, pva, pvb)
    if ag <= RATE_CONFIRM_MIN_AGREE:
        return 0.0, ag
    ag2 = _rate_agree(va, vb, p2a, p2b)
    eff_ag = ag if ag >= ag2 else (2.0 * ag - ag2)
    if eff_ag <= RATE_CONFIRM_MIN_AGREE:
        return 0.0, ag
    u = va if va < vb else vb
    if pva < u:
        u = pva
    if pvb < u:
        u = pvb
    ev = (u / RATE_CONFIRM_UNITS) * (
        (eff_ag - RATE_CONFIRM_MIN_AGREE) / (1.0 - RATE_CONFIRM_MIN_AGREE)
    )
    return ev, ag


def _fold_window(pts: list[tuple[int, float, float]]) -> tuple[float, float]:
    """Fold ascending `(hour, vol_a, vol_b)` points inside one window into `(na, nb)`.

    Normalized to `h0 = pts[-1][0]` so stale windows never underflow, and strictly symmetric
    in `(vol_a, vol_b)` so orientation swaps remain reciprocal to floating-point precision.
    """
    n = len(pts)
    if n == 0:
        return 0.0, 0.0
    if n == 1:
        return pts[0][1], pts[0][2]
    h0 = pts[-1][0]
    inv_hl = 1.0 / (RATE_HALF_LIFE_H * 3600.0)
    inv_chl = 1.0 / (RATE_CONFIRM_DECAY_H * 3600.0)

    active: list[tuple[int, float, float, float]] = []
    for j in range(2, n):
        hj, vaj, vbj = pts[j]
        _, pvaj, pvbj = pts[j - 1]
        _, p2a, p2b = pts[j - 2]
        raw_ev, _ = _confirm_step(vaj, vbj, pvaj, pvbj, p2a, p2b)
        if raw_ev > 0.0:
            ev = raw_ev * (2.0 ** (-(h0 - hj) * inv_chl))
            if ev > 0.0:
                active.append((j, ev, vaj, vbj))

    na = nb = 0.0
    for i in range(n):
        hi, va_i, vb_i = pts[i]
        hl = (h0 - hi) * inv_hl
        for lim, ev, ra, rb in active:
            if i < lim:
                hl += ev * (1.0 - _rate_agree(va_i, vb_i, ra, rb))
        if hl < _DECAY_CUTOFF_HL:
            w = 2.0 ** (-hl)
            na += w * va_i
            nb += w * vb_i
    return na, nb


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
    """Fold traded hours into one `cur_a` per `cur_b` per market. Pure over the rows, so tests
    can push the whole production DB through it and check exact invariants."""
    by_mkt: dict[tuple[str, str], dict[int, list[float]]] = {}
    for r in rows:
        va, vb = r["vol_a"], r["vol_b"]
        if not (_pos_finite(va) and _pos_finite(vb)):
            continue
        k = (r["cur_a"], r["cur_b"])
        h = r["hour"]
        m = by_mkt.get(k)
        if m is None:
            m = by_mkt[k] = {}
        e = m.get(h)
        if e is None:
            m[h] = [float(va), float(vb)]
        else:
            e[0] += float(va)
            e[1] += float(vb)
    out: dict[tuple[str, str], float] = {}
    for k, m in by_mkt.items():
        pts = [(h, v[0], v[1]) for h, v in sorted(m.items())]
        na, nb = _fold_window(pts)
        if na > 0.0 and nb > 0.0:
            out[k] = na / nb
    return out


def _coalesce_series(
    series: list[dict],
) -> tuple[list[int], list[float], list[float], list[dict]]:
    """Filter valid positive-volume rows, coalesce duplicate hours, and sort ascending."""
    by_h: dict[int, list] = {}
    is_sorted = True
    prev_h: int | None = None
    for p in series:
        va, vb = p.get("volume_a"), p.get("volume_b")
        if not (_pos_finite(va) and _pos_finite(vb)):
            continue
        h = p["hour"]
        if prev_h is not None and h <= prev_h:
            is_sorted = False
        prev_h = h
        e = by_h.get(h)
        if e is None:
            by_h[h] = [float(va), float(vb), p]
        else:
            e[0] += float(va)
            e[1] += float(vb)
            e[2] = p
    items = list(by_h.items()) if is_sorted else sorted(by_h.items())
    return (
        [h for h, _ in items],
        [v[0] for _, v in items],
        [v[1] for _, v in items],
        [v[2] for _, v in items],
    )


def _eval_window_mediant(
    hs: list[int],
    vol_a: list[float],
    vol_b: list[float],
    strict_pen: list[float],
    adj_pen: list[float],
    start: int,
    end: int,
    hk: int,
    inv_hl: float,
    inv_scale: float,
) -> float | None:
    """Evaluate weighted mediant `nb / na` across `[start, end]` normalized to `hk`."""
    if start == end:
        return vol_b[start] / vol_a[start]
    na = nb = 0.0
    for i in range(start, end + 1):
        pen = strict_pen[i] + (adj_pen[i] if i > start else 0.0)
        hl = (hk - hs[i]) * inv_hl + pen * inv_scale
        if hl < _DECAY_CUTOFF_HL:
            w = 2.0 ** (-hl)
            na += w * vol_a[i]
            nb += w * vol_b[i]
    return (nb / na) if na > 0.0 else None


def _apply_step_penalty(
    vol_a: list[float],
    vol_b: list[float],
    strict_pen: list[float],
    adj_pen: list[float],
    start: int,
    k: int,
    scale: float,
) -> bool:
    """Apply confirmed regime-mismatch penalties from step `k` onto older points in `[start, k)`."""
    va_k, vb_k = vol_a[k], vol_b[k]
    raw_ev, ag = _confirm_step(
        va_k, vb_k, vol_a[k - 1], vol_b[k - 1], vol_a[k - 2], vol_b[k - 2]
    )
    if raw_ev <= 0.0:
        return False
    scaled_ev = raw_ev * scale
    applied = False
    if ag < 1.0:
        adj_pen[k - 1] = scaled_ev * (1.0 - ag)
        applied = True
    for i in range(start, k - 1):
        d = 1.0 - _rate_agree(vol_a[i], vol_b[i], va_k, vb_k)
        if d > 0.0:
            strict_pen[i] += scaled_ev * d
            applied = True
    return applied


def fold_series(series: list[dict], until: int | None = None) -> list[dict]:
    """Fold an hourly `pair_history` series with the exact same rule as `_fold_rates`, evaluated
    at every traded hour and optionally carried forward to `until`.

    Uses a non-negative incremental penalty accumulator `(strict_pen, adj_pen)` factored by
    `2**(h / RATE_CONFIRM_DECAY_H)`, giving O(N * W) time (W <= 48), zero subtraction/cancellation
    drift on extreme burst expiries, and exact agreement with `_fold_rates` at every interior
    hour and at `until`.
    """
    if not series or all(p.get("volume_a") is None for p in series):
        return series
    hs, vol_a, vol_b, orig = _coalesce_series(series)
    n = len(hs)
    if not n:
        return []

    window_s = RATE_WINDOW_H * 3600
    inv_hl = 1.0 / (RATE_HALF_LIFE_H * 3600.0)
    inv_chl = 1.0 / (RATE_CONFIRM_DECAY_H * 3600.0)

    # `strict_pen[i]` accumulates penalties from steps `j >= i + 2` (always inside `[start, k]`
    # whenever `i >= start`). `adj_pen[i]` holds the optional penalty from `j = i + 1` which
    # uses `i - 1`, so it applies iff `i > start`. Together they match `_fold_window` bit-for-bit.
    strict_pen = [0.0] * n
    adj_pen = [0.0] * n
    h_base = hs[0]
    start = 0
    out: list[dict] = []
    any_pen = False

    for k in range(n):
        hk = hs[k]
        if hk - h_base > _REBASE_SPAN_S:
            rebase = 2.0 ** (-(hk - h_base) * inv_chl)
            for i in range(start, k):
                strict_pen[i] *= rebase
                adj_pen[i] *= rebase
            h_base = hk

        cut = hk - window_s
        while hs[start] < cut:
            start += 1

        if k - 2 >= start and _apply_step_penalty(
            vol_a,
            vol_b,
            strict_pen,
            adj_pen,
            start,
            k,
            2.0 ** ((hk - h_base) * inv_chl),
        ):
            any_pen = True

        inv_scale = (2.0 ** (-(hk - h_base) * inv_chl)) if any_pen else 0.0
        rate = _eval_window_mediant(
            hs, vol_a, vol_b, strict_pen, adj_pen, start, k, hk, inv_hl, inv_scale
        )
        if rate is not None:
            out.append(
                {
                    **orig[k],
                    "hour": hk,
                    "rate": rate,
                    "volume_a": vol_a[k],
                    "volume_b": vol_b[k],
                }
            )

    if out and until is not None and until > hs[-1]:
        cut = until - window_s
        while start < n and hs[start] < cut:
            start += 1
        if start < n:
            hk = hs[-1]
            inv_scale = (2.0 ** (-(hk - h_base) * inv_chl)) if any_pen else 0.0
            rate = _eval_window_mediant(
                hs,
                vol_a,
                vol_b,
                strict_pen,
                adj_pen,
                start,
                n - 1,
                hk,
                inv_hl,
                inv_scale,
            )
            if rate is not None:
                out.append({"hour": until, "rate": rate, "volume_a": 0, "volume_b": 0})
    return out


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
    sync_acc: dict[tuple[str, str], list[float]] = {}
    latest_by_canon: dict[tuple[str, str], tuple[int, float, float]] = {}
    inv_hl = 1.0 / (RATE_HALF_LIFE_H * 3600.0)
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
            if a < b:
                canon, vlo, vhi = (a, b), va, vb
            else:
                canon, vlo, vhi = (b, a), vb, va
            hrs_active.setdefault(canon, set()).add(h)
            px_by_pair.setdefault(canon, []).append((h, vlo / vhi))
            w = 2.0 ** (-(now - h) * inv_hl)
            se = sync_acc.get(canon)
            if se is None:
                sync_acc[canon] = [w * vlo, w * vhi]
            else:
                se[0] += w * vlo
                se[1] += w * vhi
            prev_lat = latest_by_canon.get(canon)
            if prev_lat is None or h > prev_lat[0]:
                latest_by_canon[canon] = (h, vlo, vhi)
            elif h == prev_lat[0]:
                latest_by_canon[canon] = (h, prev_lat[1] + vlo, prev_lat[2] + vhi)
    sync_rate: dict[tuple[str, str], float] = {}
    for (lo, hi), (s_lo, s_hi) in sync_acc.items():
        if s_lo > 0.0 and s_hi > 0.0:
            r_lo_to_hi = s_hi / s_lo
            sync_rate[(lo, hi)] = r_lo_to_hi
            sync_rate[(hi, lo)] = 1.0 / r_lo_to_hi
    latest_hour: dict[tuple[str, str], tuple[int, float]] = {}
    for (lo, hi), (lh, l_lo, l_hi) in latest_by_canon.items():
        if l_lo > 0.0 and l_hi > 0.0:
            r_lo_to_hi = l_hi / l_lo
            latest_hour[(lo, hi)] = (lh, r_lo_to_hi)
            latest_hour[(hi, lo)] = (lh, 1.0 / r_lo_to_hi)
    return {
        "league_hours": len(league_hrs),
        "vol_recent": vol_recent,
        "hours_active": {k: len(v) for k, v in hrs_active.items()},
        "range_24h": {
            k: _trimmed_range([px for _, px in sorted(pts)])
            for k, pts in px_by_pair.items()
        },
        "sync_rate": sync_rate,
        "latest_hour": latest_hour,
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
