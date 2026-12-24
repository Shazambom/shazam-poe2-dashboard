"""Pure public stash tab isolation, filtering, and name-to-id mapping.

Takes sanitized rows fetched from the player's public unpriced stackable listings by the Electron
main process (`desktop/src/trade/currencytab.js`), auto-detects the 8 invisible default premium
specialty stash tabs (Currency, Breach, Delirium, Abyss, Fragments, Ritual, Expedition, Essence)
using slot geometry and the game's own exchange categories (`currencies.Registry.groups`), merges
any user-specified custom tab names (`stash_sync_tabs`), and sums stack counts per trade id.
No network, no SQLite, no hand-maintained currency lists.
"""

from __future__ import annotations

from urllib.parse import urlparse

from . import catalog
from .arbitrage import CASH
from .currencies import Registry

ALLOWED_FRAMES = frozenset(
    {0, 5}
)  # 5 = Currency, 0 = Normal (Fragments/Boss keys such as Head of the King)
CURRENCY_FRAME = 5
GRID_MAX_X = (
    23  # Quad stash tabs span columns 0..23; specialty slot tabs extend past 23
)
MIN_HOME_ITEMS = 3  # Core Currency-category items that identify a 1D Currency tab

# Game-derived `Registry.groups()` labels for the 8 invisible default premium specialty tabs
# (Currency, Breach, Delirium, Abyss, Fragments, Ritual, Expedition, Essences), plus the two
# trade-site fallback labels used by Expedition artifacts and Omen of Recombination when absent
# from `CurrencyExchange`. Socketables (Runes, Soul Cores, Idols) stay opt-in via custom tab names.
DEFAULT_SPECIALTY_GROUPS = frozenset(
    {
        "Currency",
        "Breach",
        "Delirium",
        "Abyss",
        "Fragments",
        "Ritual",
        "Expedition",
        "Essences",
        "StackableCurrency",
        "Omen",
    }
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


def _group_exchange_rows(rows: list[dict]) -> dict[str, list[dict]]:
    by_stash: dict[str, list[dict]] = {}
    for raw in rows or ():
        if not isinstance(raw, dict):
            continue
        frame = _parse_int(raw.get("frame"), -1)
        if frame not in ALLOWED_FRAMES:
            continue
        stash = str(raw.get("stash") or "").strip()
        qty = _parse_int(raw.get("qty"), 0)
        mx = _parse_int(raw.get("max"), 0)
        x = _parse_int(raw.get("x"), -1)
        y = _parse_int(raw.get("y"), -1)
        # Normal-frame items (e.g. Fragments/Boss keys) must carry a stack cap (`max > 0`) so
        # unstackable white gear bases never enter even before Registry lookup.
        if frame != CURRENCY_FRAME and mx <= 0:
            continue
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
    specialty_ids: set[str] = set()
    seen_groups: set[str] = set()
    flat_row_groups: set[str] = set()
    overstack_2d = False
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
        is_over = mx > 0 and qty > mx
        has_overstack = has_overstack or is_over
        if y != 0 and is_over:
            overstack_2d = True
        has_wide_x = has_wide_x or (y == 0 and x > GRID_MAX_X)

        tid = resolve_name(r, reg)
        if tid:
            grp = groups.get(tid)
            if grp:
                seen_groups.add(grp)
                if y == 0:
                    flat_row_groups.add(grp)
                if grp == home:
                    home_ids.add(tid)
                if grp in DEFAULT_SPECIALTY_GROUPS:
                    specialty_ids.add(tid)
            prev_qty, prev_at = counts.get(tid, (0, None))
            counts[tid] = (prev_qty + qty, _newer_iso(prev_at, at))
        else:
            label = str(r.get("base") or r.get("name") or "").strip()
            if label:
                unnamed.add(label)

    # Currency, Essence, Delirium, and Ritual tabs are strictly 1D (`y == 0`); if a tab has
    # 1D-only specialty items on row 0 and NO overstacked 2D specialty slots at `y > 0`, any
    # `y > 0` row proves a 2D normal tab shares the same name. Breach, Abyss, Expedition, and
    # Fragments legitimately span `y = 0..2`, so they rely on duplicate `(x, y)` collision checks.
    flat_specialty = {home, "Essences", "Delirium", "Ritual", "Omen"}
    is_currency_tab = len(home_ids) >= MIN_HOME_ITEMS
    has_2d_specialty = bool(
        seen_groups
        & {"Breach", "Abyss", "Expedition", "Fragments", "StackableCurrency"}
    )
    is_flat_only = is_currency_tab or (
        bool(flat_row_groups & flat_specialty)
        and not overstack_2d
        and not has_2d_specialty
    )
    shared = has_dup_slot or (is_flat_only and has_y_gt_0)
    mapped_n = len(counts)
    slot_proof = has_overstack or has_wide_x
    specialty_majority = len(specialty_ids) > 0 and len(specialty_ids) * 2 >= mapped_n

    return {
        "shared": shared,
        "home_count": len(home_ids),
        "auto_ok": slot_proof and specialty_majority,
        "counts": counts,
        "unnamed": unnamed,
    }


def _empty(state: str, skipped_shared: list[str] | None = None) -> dict:
    return {
        "state": state,
        "tab": None,
        "tabs": [],
        "auto_tabs": [],
        "skipped_shared": list(skipped_shared or ()),
        "counts": {},
        "unnamed": [],
    }


def _custom_tab_keys(custom_tabs: list[str] | tuple[str, ...] | None) -> set[str]:
    out: set[str] = set()
    for raw in custom_tabs or ():
        name = str(raw or "").strip()
        if name:
            out.add(name.casefold())
    return out


def observe_rows(
    rows: list[dict],
    reg: Registry,
    groups: dict[str, str],
    *,
    custom_tabs: list[str] | tuple[str, ...] | None = None,
) -> dict:
    """Identify qualifying auto-detected specialty tab(s) plus user-named custom tabs.

    Returns `{state, tab, tabs, auto_tabs, skipped_shared, counts, unnamed}` where:
      - `state`: `'ok' | 'none' | 'shared' | 'busy'`
      - `tab`: primary tab name (`tabs[0]`, kept for backwards compatibility)
      - `tabs`: ordered list of all synced tab names (Currency tab first)
      - `auto_tabs`: subset of `tabs` that qualified via invisible specialty-tab auto-detection
      - `skipped_shared`: auto-detected tab names skipped due to same-name collision
      - `counts`: `{trade_id: (qty, newest_indexed_iso)}`
      - `unnamed`: sorted unique display names from qualifying tab(s) absent from the registry
    """
    home = _home_group(groups) if (reg.by_id and groups) else None
    if not home:
        return _empty("busy")

    custom_keys = _custom_tab_keys(custom_tabs)
    qualifying: list[
        tuple[int, int, str, bool, dict[str, tuple[int, str | None]], set[str]]
    ] = []
    skipped_shared: list[str] = []

    for stash_name, tab_rows in _group_exchange_rows(rows).items():
        info = _analyze_tab(tab_rows, reg, groups, home)
        is_custom = stash_name.casefold() in custom_keys
        is_auto = info["auto_ok"] and not info["shared"]

        if info["auto_ok"] and info["shared"] and not is_custom:
            skipped_shared.append(stash_name)
            continue

        if (is_auto or is_custom) and info["counts"]:
            qualifying.append(
                (
                    info["home_count"],
                    len(info["counts"]),
                    stash_name,
                    is_auto,
                    info["counts"],
                    info["unnamed"],
                )
            )

    if not qualifying:
        return _empty("shared" if skipped_shared else "none", sorted(skipped_shared))

    qualifying.sort(key=lambda t: (-t[0], -t[1], t[2]))
    merged: dict[str, tuple[int, str | None]] = {}
    all_unnamed: set[str] = set()
    tab_names: list[str] = []
    auto_names: list[str] = []
    for _, _, sname, is_auto, counts, unnamed in qualifying:
        tab_names.append(sname)
        if is_auto:
            auto_names.append(sname)
        all_unnamed.update(unnamed)
        for tid, (qty, at) in counts.items():
            prev_qty, prev_at = merged.get(tid, (0, None))
            merged[tid] = (prev_qty + qty, _newer_iso(prev_at, at))

    return {
        "state": "ok",
        "tab": tab_names[0],
        "tabs": tab_names,
        "auto_tabs": auto_names,
        "skipped_shared": sorted(skipped_shared),
        "counts": merged,
        "unnamed": sorted(all_unnamed),
    }
