"""Stash Sync History — snapshot storage, 60-day TTL pruning, series & rate math, and diffs.

Records post-sync holdings with exact per-currency counts, prices, and precomputed net worth in
the five Stash display units (exalted, chaos, divine, hinekoras-lock, mirror). Net worth delta
and per-hour rate reflect total stash appreciation/depreciation across the selected time window
(both player actions and market price movement).
"""

from __future__ import annotations

import json
import math
import time
from typing import Any

from . import arbitrage, db, settings
from .datapolicy import STASH_HISTORY_DAYS

SNAPSHOT_VERSION = 1
MIN_RATE_S = 600  # 10m minimum window span before computing a /h rate
MAX_POINTS = 240  # chart thinning cap (always retains first + last point)
MAX_HOURS = STASH_HISTORY_DAYS * 24

_UNIT_COLS = ("exalted", "chaos", "divine", "hinekoras_lock", "mirror")
_UNIT_PAIRS = tuple(zip(settings.STASH_UNITS, _UNIT_COLS, strict=True))
_PRICE_PRECISION = 6
_UNIT_EPS = (0.01, 0.005, 0.0005, 1e-5, 1e-6)


def _ttl_cutoff(now: int) -> int:
    return now - STASH_HISTORY_DAYS * 86400


def _round_px(v: float | None) -> float | None:
    if v is None or not math.isfinite(v) or v <= 0:
        return None
    return round(float(v), _PRICE_PRECISION)


def _row_totals(row: Any) -> list[float | None]:
    return [row[col] for col in _UNIT_COLS]


def _delta_vec(a: list[float | None], b: list[float | None]) -> list[float | None]:
    return [
        (bv - av) if (av is not None and bv is not None) else None
        for av, bv in zip(a, b, strict=True)
    ]


def build_snapshot(
    caps: dict[str, float],
    g: arbitrage.Graph,
    ref_value: dict[str, float],
) -> tuple[dict[str, float | None], dict[str, Any]] | None:
    """Build (5-unit totals, compact JSON payload) from post-sync capital + live value table."""
    if not g.has_market():
        return None
    ref = str(g.s.get("reference") or "exalted")
    px: dict[str, float | None] = {}
    for unit in settings.STASH_UNITS:
        raw = 1.0 if unit == ref else ref_value.get(unit)
        px[unit] = _round_px(raw)

    total_ref = 0.0
    cur_map: dict[str, list[float | None]] = {}
    for cur in sorted(caps):
        qty = float(caps[cur])
        if not math.isfinite(qty) or qty <= 0:
            continue
        p_raw = 1.0 if cur == ref else ref_value.get(cur)
        p = _round_px(p_raw)
        cur_map[cur] = [qty, p]
        if p is not None:
            total_ref += qty * p

    totals: dict[str, float | None] = {}
    for unit, col in _UNIT_PAIRS:
        u_px = px.get(unit)
        totals[col] = (total_ref / u_px) if (u_px and u_px > 0) else None

    blob = {
        "v": SNAPSHOT_VERSION,
        "ref": ref,
        "px": px,
        "c": cur_map,
    }
    return totals, blob


def record(
    league: str,
    caps: dict[str, float],
    g: arbitrage.Graph,
    ref_value: dict[str, float],
    now: int | None = None,
) -> bool:
    """Persist a stash snapshot if counts or prices changed; prune rows past the 60-day TTL."""
    lg = (league or "").strip()
    if not lg:
        return False
    # Never tag a League A sync with a market graph built for League B after a league switch.
    if str(g.s.get("league") or "").strip() != lg:
        return False
    built = build_snapshot(caps, g, ref_value)
    if built is None:
        return False
    totals, blob = built
    ts = int(time.time() if now is None else now)
    cutoff = _ttl_cutoff(ts)
    blob_json = json.dumps(blob, separators=(",", ":"), sort_keys=True)

    # Read-only dedup fast path: unchanged 10m/1h polls skip opening a write tx or bumping tx_gen.
    with db.q() as c:
        latest_ro = c.execute(
            "SELECT snapshot FROM stash_snapshots WHERE league = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT 1",
            (lg, cutoff),
        ).fetchone()
    if latest_ro is not None and latest_ro["snapshot"] == blob_json:
        return False

    with db.tx() as c:
        c.execute("DELETE FROM stash_snapshots WHERE at < ?", (cutoff,))
        latest = c.execute(
            "SELECT snapshot FROM stash_snapshots WHERE league = ? ORDER BY at DESC, id DESC LIMIT 1",
            (lg,),
        ).fetchone()
        if latest is not None and latest["snapshot"] == blob_json:
            return False
        c.execute(
            "INSERT INTO stash_snapshots "
            "(league, at, exalted, chaos, divine, hinekoras_lock, mirror, snapshot) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                lg,
                ts,
                totals["exalted"],
                totals["chaos"],
                totals["divine"],
                totals["hinekoras_lock"],
                totals["mirror"],
                blob_json,
            ),
        )
    return True


def prune(now: int | None = None) -> int:
    """Delete snapshots older than STASH_HISTORY_DAYS. Skips write tx when nothing is expired."""
    ts = int(time.time() if now is None else now)
    cutoff = _ttl_cutoff(ts)
    with db.q() as c:
        expired = c.execute(
            "SELECT 1 FROM stash_snapshots WHERE at < ? LIMIT 1", (cutoff,)
        ).fetchone()
    if expired is None:
        return 0
    with db.tx() as c:
        cur = c.execute("DELETE FROM stash_snapshots WHERE at < ?", (cutoff,))
        return int(cur.rowcount or 0)


def _thin(rows: list[Any], cap: int = MAX_POINTS) -> list[Any]:
    n = len(rows)
    if n <= cap + 1:
        return rows
    step = (n - 1) / float(cap)
    idxs = {0, n - 1}
    for i in range(1, cap):
        idxs.add(round(i * step))
    return [rows[i] for i in sorted(idxs)]


def series(league: str, hours: int = 24, now: int | None = None) -> dict[str, Any]:
    """Read time-windowed stash value series, latest snapshot delta, and window per-hour rate."""
    lg = (league or "").strip()
    clamped_h = max(1, min(MAX_HOURS, int(hours or 24)))
    ts = int(time.time() if now is None else now)
    ttl_floor = _ttl_cutoff(ts)
    since = max(ttl_floor, ts - clamped_h * 3600)

    with db.q() as c:
        rows = c.execute(
            "SELECT id, at, exalted, chaos, divine, hinekoras_lock, mirror "
            "FROM stash_snapshots WHERE league = ? AND at >= ? ORDER BY at ASC, id ASC",
            (lg, since),
        ).fetchall()
        # Hourly syncs land ~60m02s apart; when a short window (e.g. 1h) catches only 1 fresh
        # snapshot, include the immediately preceding baseline snapshot if it is recent enough
        # (within 2x the window, min 2h) so the period still compares cleanly across that sync.
        if len(rows) == 1 and since > ttl_floor:
            anchor_floor = max(
                ttl_floor, int(rows[0]["at"]) - max(clamped_h * 3600 * 2, 7200)
            )
            prev_row = c.execute(
                "SELECT id, at, exalted, chaos, divine, hinekoras_lock, mirror "
                "FROM stash_snapshots WHERE league = ? AND at < ? AND at >= ? "
                "ORDER BY at DESC, id DESC LIMIT 1",
                (lg, since, anchor_floor),
            ).fetchone()
            if prev_row is not None:
                rows = [prev_row, rows[0]]
        total_60d = (
            len(rows)
            if since <= ttl_floor
            else int(
                c.execute(
                    "SELECT COUNT(*) FROM stash_snapshots WHERE league = ? AND at >= ?",
                    (lg, ttl_floor),
                ).fetchone()[0]
            )
        )
        newest_two = (
            [rows[-1], rows[-2]]
            if len(rows) >= 2
            else c.execute(
                "SELECT id, at, exalted, chaos, divine, hinekoras_lock, mirror "
                "FROM stash_snapshots WHERE league = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT 2",
                (lg, ttl_floor),
            ).fetchall()
        )

    points = [
        {"id": int(r["id"]), "t": int(r["at"]), "v": _row_totals(r)}
        for r in _thin(rows)
    ]

    last_info = None
    if len(newest_two) >= 2:
        latest, prev = newest_two[0], newest_two[1]
        last_info = {
            "from_id": int(prev["id"]),
            "to_id": int(latest["id"]),
            "from_at": int(prev["at"]),
            "to_at": int(latest["at"]),
            "delta": _delta_vec(_row_totals(prev), _row_totals(latest)),
        }

    window_info = None
    if len(rows) >= 2:
        first, latest = rows[0], rows[-1]
        span_s = max(0, int(latest["at"]) - int(first["at"]))
        delta = _delta_vec(_row_totals(first), _row_totals(latest))
        per_hour = (
            [(d / (span_s / 3600.0)) if d is not None else None for d in delta]
            if span_s >= MIN_RATE_S
            else None
        )
        window_info = {
            "first_at": int(first["at"]),
            "last_at": int(latest["at"]),
            "span_s": span_s,
            "count": len(rows),
            "delta": delta,
            "per_hour": per_hour,
        }

    return {
        "league": lg,
        "hours": clamped_h,
        "units": list(settings.STASH_UNITS),
        "total_points_60d": total_60d,
        "points": points,
        "last": last_info,
        "window": window_info,
    }


def _unit_worth(qty: float, px: float | None, u_px: float | None) -> float | None:
    if u_px is None or u_px <= 0:
        return None
    # Match build_snapshot: unpriced holdings contribute 0 to total_ref so transitions
    # between unpriced and priced reconcile cleanly with to_total - from_total.
    if qty == 0 or px is None:
        return 0.0
    return (qty * px) / u_px


def _unit_price(px: float | None, u_px: float | None) -> float | None:
    if px is None or u_px is None or u_px <= 0:
        return None
    return px / u_px


def diff(from_id: int, to_id: int, now: int | None = None) -> dict[str, Any] | None:
    """Compare two same-league snapshots, returning per-currency count + total value deltas."""
    ts = int(time.time() if now is None else now)
    ttl_floor = _ttl_cutoff(ts)
    fid, tid = int(from_id), int(to_id)
    with db.q() as c:
        fetched = c.execute(
            "SELECT id, league, at, exalted, chaos, divine, hinekoras_lock, mirror, snapshot "
            "FROM stash_snapshots WHERE id IN (?, ?) AND at >= ?",
            (fid, tid, ttl_floor),
        ).fetchall()
    by_id = {int(r["id"]): r for r in fetched}
    r_a, r_b = by_id.get(fid), by_id.get(tid)
    if r_a is None or r_b is None or r_a["league"] != r_b["league"]:
        return None

    snap_a = json.loads(r_a["snapshot"])
    snap_b = json.loads(r_b["snapshot"])
    c_a: dict[str, list[Any]] = snap_a.get("c") or {}
    c_b: dict[str, list[Any]] = snap_b.get("c") or {}
    px_a: dict[str, float | None] = snap_a.get("px") or {}
    px_b: dict[str, float | None] = snap_b.get("px") or {}

    rows: list[dict[str, Any]] = []
    for cur in sorted(set(c_a) | set(c_b)):
        qa_raw, pa = c_a.get(cur, [0.0, None])
        qb_raw, pb = c_b.get(cur, [0.0, None])
        qa, qb = float(qa_raw or 0.0), float(qb_raw or 0.0)
        d_qty = qb - qa

        deltas: list[float | None] = []
        from_px_u: list[float | None] = []
        to_px_u: list[float | None] = []
        for unit in settings.STASH_UNITS:
            ua = px_a.get(unit)
            ub = px_b.get(unit)
            va = _unit_worth(qa, pa, ua)
            vb = _unit_worth(qb, pb, ub)
            deltas.append((vb - va) if (va is not None and vb is not None) else None)
            from_px_u.append(_unit_price(pa, ua))
            to_px_u.append(_unit_price(pb, ub))

        any_unit_moved = any(
            d is not None and abs(d) >= eps
            for d, eps in zip(deltas, _UNIT_EPS, strict=True)
        )
        if d_qty == 0.0 and not any_unit_moved:
            continue

        rows.append(
            {
                "currency": cur,
                "from_qty": qa,
                "to_qty": qb,
                "delta_qty": d_qty,
                "from_px": from_px_u,
                "to_px": to_px_u,
                "delta": deltas,
            }
        )

    rows.sort(
        key=lambda r: (
            -(
                abs(r["delta"][2])
                if r["delta"][2] is not None
                else abs(r["delta"][0] or 0.0)
            ),
            r["currency"],
        )
    )
    from_total = _row_totals(r_a)
    to_total = _row_totals(r_b)
    return {
        "from_id": int(r_a["id"]),
        "to_id": int(r_b["id"]),
        "from_at": int(r_a["at"]),
        "to_at": int(r_b["at"]),
        "units": list(settings.STASH_UNITS),
        "from_total": from_total,
        "to_total": to_total,
        "delta": _delta_vec(from_total, to_total),
        "rows": rows,
    }
