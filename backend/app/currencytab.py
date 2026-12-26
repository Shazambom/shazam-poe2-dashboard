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

# Canonical specialty tab kinds eligible to vote for `tab_kind` and own absent-item clearing.
# Trade-site fallback labels (`StackableCurrency`, `Omen`) stay in `DEFAULT_SPECIALTY_GROUPS` so
# tabs holding them still auto-sync their seen items, but they never vote to claim a tab kind.
_CANONICAL_SPECIALTY_KINDS = frozenset(
    {
        "Currency",
        "Breach",
        "Delirium",
        "Abyss",
        "Fragments",
        "Ritual",
        "Expedition",
        "Essences",
    }
)

# Metadata path prefixes that belong to the opt-in Socketables stash tab (Runes, Soul Cores,
# Abyssal Eyes, Raven-Touched Shard, etc.) even when GGG files them under a league category.
_EXCLUDED_META_PREFIXES = ("Metadata/Items/SoulCores/",)

# Strictly stackable Currency Exchange `(category, subcategory) -> required specialty tab kind(s)`.
# A currency is `managed` (safe to zero when absent) only once EVERY listed tab kind is actively
# synced. Single-tab entries also identify their tab kind during voting; multi-tab entries abstain.
# Explicitly omits unstackable subcategories (`Reliquary Keys`, `Expedition` logbooks),
# socketables (`Abyssal Eyes`, `Runes`, `Soul Cores`, `Idols`), and non-specialty groups (`Gems` /
# Lineage support gems, `Uncut Gems`, `Waystones`, `Atziri's Temple`, `Conquerors`).
_SUBGROUP_TABS: dict[tuple[str, str], frozenset[str]] = {
    ("Delirium", "Liquid Emotions"): frozenset({"Delirium"}),
    ("Ritual", "Omens"): frozenset({"Ritual"}),
    ("Ritual", "Special Omens"): frozenset({"Ritual"}),
    ("Ritual", "Ritual"): frozenset({"Ritual"}),
    ("Breach", "Catalysts"): frozenset({"Breach"}),
    ("Abyss", "Abyssal Bones"): frozenset({"Abyss"}),
    ("Fragments", "Pinnacle Fragments"): frozenset({"Fragments"}),
    ("Fragments", "Ultimatum Fragments"): frozenset({"Fragments"}),
    ("Expedition", "Alloys"): frozenset({"Expedition"}),
    ("Expedition", "Fluxes"): frozenset({"Expedition"}),
    ("Expedition", "Starlit Ore"): frozenset({"Expedition"}),
    ("Expedition", "Verisium"): frozenset({"Expedition"}),
    # Cross-tab stackables that live in two specialty tabs (or in Fragments):
    ("Abyss", "Omens"): frozenset({"Abyss", "Ritual"}),
    ("Expedition", "Omens"): frozenset({"Expedition", "Ritual"}),
    ("Delirium", "Delirium"): frozenset({"Delirium", "Fragments"}),
    ("Breach", "Breach"): frozenset({"Breach", "Fragments"}),
    ("Ritual", "Pinnacle Fragments"): frozenset({"Fragments"}),
    ("Breach", "Pinnacle Fragments"): frozenset({"Fragments"}),
    ("Abyss", "Pinnacle Fragments"): frozenset({"Fragments"}),
}


def _is_excluded_meta(cur: object | None) -> bool:
    return any(
        str(m).startswith(_EXCLUDED_META_PREFIXES)
        for m in (getattr(cur, "metadata_ids", ()) or ())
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
    subgroups: dict[str, str] | None = None,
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
    kind_tids: dict[str, set[str]] = {}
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
                    if not _is_excluded_meta(reg.by_id.get(tid)):
                        if grp in (home, "Essences"):
                            kind_tids.setdefault(grp, set()).add(tid)
                        elif subgroups is not None:
                            sub = subgroups.get(tid)
                            need = _SUBGROUP_TABS.get((grp, sub)) if sub else None
                            if need and len(need) == 1:
                                kind_tids.setdefault(next(iter(need)), set()).add(tid)
                        elif grp in _CANONICAL_SPECIALTY_KINDS:
                            kind_tids.setdefault(grp, set()).add(tid)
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
    tab_kind = _pick_tab_kind(
        kind_tids,
        home,
        is_currency_tab=is_currency_tab,
        has_y_gt_0=has_y_gt_0,
        home_count=len(home_ids),
        non_home_total=(mapped_n - len(home_ids)) + len(unnamed),
    )

    return {
        "shared": shared,
        "home_count": len(home_ids),
        "auto_ok": slot_proof and specialty_majority,
        "tab_kind": tab_kind,
        "counts": counts,
        "unnamed": unnamed,
    }


def _pick_tab_kind(
    kind_tids: dict[str, set[str]],
    home: str,
    *,
    is_currency_tab: bool,
    has_y_gt_0: bool,
    home_count: int,
    non_home_total: int,
) -> str | None:
    """Identify the single specialty tab kind, failing closed (`None`) on ambiguity.

    - Currency (`home`) is strictly 1D (`not has_y_gt_0`) and qualifies only with >= `MIN_HOME_ITEMS`
      core Currency items or when every mapped item in the tab is a Currency item (`non_home_total == 0`).
      That stops a Fragments/Breach/Socketables tab holding 1 crafting-slot orb + abstaining items
      from claiming the private Currency tab.
    - Non-`home` specialty kinds must strictly win among non-`home` kinds, and on a 1D tab must
      also strictly outnumber `home_count` so a sparse 1D Currency tab with 1-2 orbs + a flex-slot
      specialty item never claims a private specialty tab.
    """
    if is_currency_tab and not has_y_gt_0:
        return home
    if not has_y_gt_0 and home_count > 0 and non_home_total == 0:
        return home
    non_home = {k: len(v) for k, v in kind_tids.items() if k != home}
    if not non_home:
        return None
    top = max(non_home.values())
    winners = [k for k, n in non_home.items() if n == top]
    if len(winners) != 1:
        return None
    if not has_y_gt_0 and top <= home_count:
        return None
    return winners[0]


def _is_managed(grp: str, sub: str | None, home: str, synced_kinds: set[str]) -> bool:
    if grp in (home, "Essences"):
        return grp in synced_kinds
    if not sub:
        return False
    need = _SUBGROUP_TABS.get((grp, sub))
    return bool(need) and need.issubset(synced_kinds)


def _managed_ids(
    synced_kinds: set[str],
    reg: Registry,
    groups: dict[str, str],
    home: str,
    subgroups: dict[str, str] | None,
) -> set[str]:
    """Currency IDs belonging to an actively synced specialty tab (safe to zero when absent)."""
    if not synced_kinds:
        return set()
    subs = subgroups or {}
    return {
        tid
        for tid, cur in reg.by_id.items()
        if not _is_excluded_meta(cur)
        and (grp := groups.get(tid))
        and _is_managed(grp, subs.get(tid), home, synced_kinds)
    }


def _empty(state: str, skipped_shared: list[str] | None = None) -> dict:
    return {
        "state": state,
        "tab": None,
        "tabs": [],
        "auto_tabs": [],
        "skipped_shared": list(skipped_shared or ()),
        "counts": {},
        "slot_tabs": {},
        "managed": set(),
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
    subgroups: dict[str, str] | None = None,
    include_managed: bool = True,
) -> dict:
    """Identify qualifying auto-detected specialty tab(s) plus user-named custom tabs.

    Returns `{state, tab, tabs, auto_tabs, skipped_shared, counts, slot_tabs, managed, unnamed}`:
      - `state`: `'ok' | 'none' | 'shared' | 'busy'`
      - `tab`: primary tab name (`tabs[0]`, kept for backwards compatibility)
      - `tabs`: ordered list of all synced tab names (Currency tab first)
      - `auto_tabs`: subset of `tabs` that qualified via invisible specialty-tab auto-detection
      - `skipped_shared`: auto-detected tab names skipped due to same-name collision
      - `counts`: `{trade_id: (qty, newest_indexed_iso)}`
      - `slot_tabs`: `{trade_id: sorted_tab_names}` where each currency was observed
      - `managed`: set of trade ids covered by currently synced specialty tabs
      - `unnamed`: sorted unique display names from qualifying tab(s) absent from the registry
    """
    home = _home_group(groups) if (reg.by_id and groups) else None
    if not home:
        return _empty("busy")

    custom_keys = _custom_tab_keys(custom_tabs)
    qualifying: list[tuple[str, bool, dict]] = []
    skipped_shared: list[str] = []

    for stash_name, tab_rows in _group_exchange_rows(rows).items():
        info = _analyze_tab(tab_rows, reg, groups, home, subgroups=subgroups)
        is_custom = stash_name.casefold() in custom_keys
        is_auto = info["auto_ok"] and not info["shared"]

        if info["auto_ok"] and info["shared"] and not is_custom:
            skipped_shared.append(stash_name)
            continue

        if (is_auto or is_custom) and info["counts"]:
            qualifying.append((stash_name, is_auto, info))

    if not qualifying:
        return _empty("shared" if skipped_shared else "none", sorted(skipped_shared))

    qualifying.sort(key=lambda t: (-t[2]["home_count"], -len(t[2]["counts"]), t[0]))
    merged: dict[str, tuple[int, str | None]] = {}
    slot_tabs: dict[str, set[str]] = {}
    synced_kinds: set[str] = set()
    all_unnamed: set[str] = set()
    tab_names: list[str] = []
    auto_names: list[str] = []
    for sname, is_auto, info in qualifying:
        tab_names.append(sname)
        if is_auto:
            auto_names.append(sname)
            if info["tab_kind"]:
                synced_kinds.add(info["tab_kind"])
        all_unnamed.update(info["unnamed"])
        for tid, (qty, at) in info["counts"].items():
            prev_qty, prev_at = merged.get(tid, (0, None))
            merged[tid] = (prev_qty + qty, _newer_iso(prev_at, at))
            slot_tabs.setdefault(tid, set()).add(sname)

    return {
        "state": "ok",
        "tab": tab_names[0],
        "tabs": tab_names,
        "auto_tabs": auto_names,
        "skipped_shared": sorted(skipped_shared),
        "counts": merged,
        "slot_tabs": {tid: sorted(tset) for tid, tset in slot_tabs.items()},
        "managed": (
            _managed_ids(synced_kinds, reg, groups, home, subgroups)
            if include_managed
            else set()
        ),
        "unnamed": sorted(all_unnamed),
    }
