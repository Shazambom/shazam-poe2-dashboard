"""Pure Currency stash tab isolation, filtering, and name-to-id mapping.

Takes sanitized rows fetched from the player's public unpriced listings by the Electron main
process (`desktop/src/trade/currencytab.js`), proves which tab(s) are Currency stash tabs using
slot geometry and the game's own exchange categories (`currencies.Registry.groups`), and sums
stack counts per trade id. No network, no SQLite, no hand-maintained currency lists.
"""

from __future__ import annotations

from urllib.parse import urlparse

from . import catalog
from .arbitrage import CASH
from .currencies import Registry

CURRENCY_FRAME = 5
GRID_MAX_X = (
    23  # Quad stash tabs span columns 0..23; specialty slot tabs extend past 23
)
MIN_HOME_ITEMS = (
    3  # Distinct core Currency-category items required to reject Essence/Fragment tabs
)


def _icon_art(icon: str | None) -> str | None:
    """Extract GGG's game art path from either a relative `/gen/image/...` path or a full CDN URL."""
    if not icon:
        return None
    path = urlparse(icon).path if "://" in icon else icon
    return catalog.art_of(path)


def resolve_name(row: dict, reg: Registry) -> str | None:
    """Map a fetched item row (`base` then `name`) to an Arbiter trade id via the live registry."""
    candidates = []
    for key in ("base", "name"):
        val = str(row.get(key) or "").strip().lower()
        if val and val not in candidates:
            candidates.append(val)
    for cname in candidates:
        ids = reg.ids_named(cname)
        if not ids:
            continue
        if len(ids) == 1:
            return ids[0]
        row_art = _icon_art(row.get("icon"))
        if row_art:
            art_matches = [
                tid
                for tid in ids
                if (cur := reg.by_id.get(tid)) is not None
                and _icon_art(cur.icon) == row_art
            ]
            if len(art_matches) == 1:
                return art_matches[0]
            if art_matches:
                ids = art_matches
        static_matches = [tid for tid in ids if reg.is_static(tid)]
        return static_matches[0] if static_matches else ids[0]
    return None


def _newer_iso(a: str | None, b: str | None) -> str | None:
    if not a:
        return b
    if not b:
        return a
    return a if a >= b else b


def _home_group(groups: dict[str, str]) -> str | None:
    for cid in CASH:
        grp = groups.get(cid)
        if grp:
            return grp
    return None


def _parse_int(val: object, default: int = -1) -> int:
    if isinstance(val, bool) or not isinstance(val, (int, float, str)):
        return default
    try:
        return int(val)
    except ValueError:
        return default


def _group_currency_rows(rows: list[dict]) -> dict[str, list[dict]]:
    by_stash: dict[str, list[dict]] = {}
    for raw in rows or ():
        if not isinstance(raw, dict):
            continue
        if _parse_int(raw.get("frame"), -1) != CURRENCY_FRAME:
            continue
        stash = str(raw.get("stash") or "").strip()
        qty = _parse_int(raw.get("qty"), 0)
        x = _parse_int(raw.get("x"), -1)
        y = _parse_int(raw.get("y"), -1)
        if stash and qty > 0 and x >= 0 and y >= 0:
            by_stash.setdefault(stash, []).append(raw)
    return by_stash


def _analyze_tab(
    tab_rows: list[dict],
    reg: Registry,
    groups: dict[str, str],
    home: str,
) -> dict:
    has_y_gt_0 = False
    has_overstack = False
    has_wide_x = False
    seen_xy: set[tuple[int, int]] = set()
    has_dup_slot = False
    home_ids: set[str] = set()
    counts: dict[str, tuple[int, str | None]] = {}
    unnamed: set[str] = set()

    for r in tab_rows:
        x = _parse_int(r.get("x"), -1)
        y = _parse_int(r.get("y"), -1)
        qty = _parse_int(r.get("qty"), 0)
        mx = _parse_int(r.get("max"), 0)
        at = str(r.get("at") or "").strip() or None
        has_y_gt_0 = has_y_gt_0 or y != 0
        has_dup_slot = has_dup_slot or (x, y) in seen_xy
        seen_xy.add((x, y))
        has_overstack = has_overstack or (mx > 0 and qty > mx)
        has_wide_x = has_wide_x or (y == 0 and x > GRID_MAX_X)

        tid = resolve_name(r, reg)
        if tid:
            if groups.get(tid) == home:
                home_ids.add(tid)
            prev_qty, prev_at = counts.get(tid, (0, None))
            counts[tid] = (prev_qty + qty, _newer_iso(prev_at, at))
        else:
            label = str(r.get("base") or r.get("name") or "").strip()
            if label:
                unnamed.add(label)

    return {
        "slot_proof": has_overstack or has_wide_x,
        "shared": has_y_gt_0 or has_dup_slot,
        "home_count": len(home_ids),
        "counts": counts,
        "unnamed": unnamed,
    }


def _empty(state: str) -> dict:
    return {"state": state, "tab": None, "counts": {}, "unnamed": []}


def observe_rows(rows: list[dict], reg: Registry, groups: dict[str, str]) -> dict:
    """Identify qualifying Currency stash tab(s) and aggregate currency counts.

    Returns `{state, tab, counts, unnamed}` where:
      - `state`: `'ok' | 'none' | 'shared' | 'busy'`
      - `counts`: `{trade_id: (qty, newest_indexed_iso)}`
      - `unnamed`: sorted unique display names from qualifying tab(s) absent from the registry
    """
    home = _home_group(groups) if (reg.by_id and groups) else None
    if not home:
        return _empty("busy")

    qualifying: list[
        tuple[int, int, str, dict[str, tuple[int, str | None]], set[str]]
    ] = []
    for stash_name, tab_rows in _group_currency_rows(rows).items():
        info = _analyze_tab(tab_rows, reg, groups, home)
        if info["slot_proof"] and info["home_count"] >= MIN_HOME_ITEMS:
            if info["shared"]:
                return _empty("shared")
            qualifying.append(
                (
                    info["home_count"],
                    len(info["counts"]),
                    stash_name,
                    info["counts"],
                    info["unnamed"],
                )
            )

    if not qualifying:
        return _empty("none")

    qualifying.sort(key=lambda t: (-t[0], -t[1], t[2]))
    merged: dict[str, tuple[int, str | None]] = {}
    all_unnamed: set[str] = set()
    tab_names: list[str] = []
    for _, _, sname, counts, unnamed in qualifying:
        tab_names.append(sname)
        all_unnamed.update(unnamed)
        for tid, (qty, at) in counts.items():
            prev_qty, prev_at = merged.get(tid, (0, None))
            merged[tid] = (prev_qty + qty, _newer_iso(prev_at, at))

    return {
        "state": "ok",
        "tab": tab_names[0],
        "counts": merged,
        "unnamed": sorted(all_unnamed),
    }
