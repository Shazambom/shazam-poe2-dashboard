"""Pure public stash tab qualification, specialty detection, and name-to-id mapping.

Takes sanitized rows fetched from the player's public unpriced listings by the Electron main
process (`desktop/src/trade/currencytab.js`), qualifies every public unpriced tab holding
recognized Currency Exchange items, detects cleanly isolated specialty stash tabs (Currency,
Breach, Delirium, Abyss, Fragments, Ritual, Expedition, Essence) for `_managed_ids` absent-item
clearing, and sums counts per trade id. No network, no SQLite, no hand-maintained currency lists.
"""

from __future__ import annotations

from urllib.parse import urlparse

from . import catalog
from .arbitrage import CASH
from .currencies import Registry

ALLOWED_FRAMES = frozenset(
    {0, 4, 5}
)  # 5 = Currency/Uncut Gems, 4 = Support Gems (Lineage), 0 = Normal (stacked Fragments/Boss keys)
NORMAL_FRAME = 0
GEM_FRAME = 4
CURRENCY_FRAME = 5
GRID_MAX_X = (
    23  # Quad stash tabs span columns 0..23; specialty slot tabs extend past 23
)
MIN_HOME_ITEMS = 3  # Core Currency-category items that identify a 1D Currency tab

# Game-derived `Registry.groups()` labels for the 8 invisible default premium specialty tabs
# (Currency, Breach, Delirium, Abyss, Fragments, Ritual, Expedition, Essences), plus the two
# trade-site fallback labels used by Expedition artifacts and Omen of Recombination when absent
# from `CurrencyExchange`. Socketables (Runes, Soul Cores, Idols) sync automatically from any
# public unpriced tab holding them, while staying outside specialty `_managed_ids` clearing.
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

# Metadata path prefixes that belong to the Socketables stash tab (Runes, Soul Cores,
# Abyssal Eyes, Raven-Touched Shard, etc.) even when GGG files them under a league category;
# excluded from specialty `_managed_ids` clearing while still syncing automatically when seen.
_EXCLUDED_META_PREFIXES = ("Metadata/Items/SoulCores/",)
GEM_GROUP = "Gems"


def preserve_absent_ids(
    groups: dict[str, str], *, gems_truncated: bool = False
) -> set[str] | None:
    """Currencies whose absent stacks must be preserved when the companion gem pass degraded."""
    if not gems_truncated:
        return None
    return {tid for tid, grp in groups.items() if grp == GEM_GROUP}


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


def _pick_id(
    ids: list[str],
    row: dict,
    reg: Registry,
    preferred_ids: set[str] | frozenset[str] | None,
) -> tuple[str, bool]:
    """Resolve tie among `ids` sharing a display name.

    Checks exact CDN icon art FIRST (lazy — only when `len(ids) > 1`) so an untradable
    item with a distinct icon never resolves wrongly to a differently-iconed exchange item,
    then prefers `preferred_ids`, then static trade IDs.
    """
    if len(ids) == 1:
        return ids[0], False
    row_art = _icon_art(row.get("icon"))
    if row_art:
        art_matches = [
            tid
            for tid in ids
            if (cur := reg.by_id.get(tid)) is not None
            and _icon_art(cur.icon) == row_art
        ]
        if len(art_matches) == 1:
            return art_matches[0], True
        if art_matches:
            ids = art_matches
    if preferred_ids is not None:
        pref = [tid for tid in ids if tid in preferred_ids]
        if pref:
            ids = pref
    static_matches = [tid for tid in ids if reg.is_static(tid)]
    return (static_matches[0] if static_matches else ids[0]), False


def resolve_name(
    row: dict,
    reg: Registry,
    *,
    preferred_ids: set[str] | frozenset[str] | None = None,
) -> str | None:
    """Map a fetched item row (`base` then `name`) to an Arbiter trade id via the live registry."""
    candidates = []
    for key in ("base", "name"):
        val = str(row.get(key) or "").strip().lower()
        if val and val not in candidates:
            candidates.append(val)
    fallback: str | None = None
    for cname in candidates:
        ids = reg.ids_named(cname)
        if not ids:
            continue
        picked, art_pinned = _pick_id(ids, row, reg, preferred_ids)
        if art_pinned or preferred_ids is None or picked in preferred_ids:
            return picked
        if fallback is None:
            fallback = picked
    return fallback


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


def is_ready(reg: Registry, groups: dict[str, str]) -> bool:
    """True when the currency registry and home group are populated enough to classify tabs."""
    return bool(reg.by_id and groups and _home_group(groups))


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
        x = _parse_int(raw.get("x"), -1)
        y = _parse_int(raw.get("y"), -1)
        if stash and qty > 0 and x >= 0 and y >= 0:
            by_stash.setdefault(stash, []).append(raw)
    return by_stash


def _record_kind_vote(
    kind_tids: dict[str, set[str]],
    tid: str,
    grp: str,
    home: str,
    reg: Registry,
    subgroups: dict[str, str] | None,
) -> None:
    if _is_excluded_meta(reg.by_id.get(tid)):
        return
    if grp in (home, "Essences"):
        kind_tids.setdefault(grp, set()).add(tid)
    elif subgroups is not None:
        sub = subgroups.get(tid)
        need = _SUBGROUP_TABS.get((grp, sub)) if sub else None
        if need and len(need) == 1:
            kind_tids.setdefault(next(iter(need)), set()).add(tid)
    elif grp in _CANONICAL_SPECIALTY_KINDS:
        kind_tids.setdefault(grp, set()).add(tid)


def _is_unverified_unstacked_normal(
    frame: int,
    mx: int,
    tid: str | None,
    exchange_ids: set[str] | frozenset[str] | None,
) -> bool:
    # Unstacked normal-frame items (frame=0, max<=0: white gear, waystones, single-unit
    # boss keys like Breachlord Sac) are admitted ONLY when proven tradable via exchange_ids.
    return (
        frame == NORMAL_FRAME
        and mx <= 0
        and (not tid or exchange_ids is None or tid not in exchange_ids)
    )


def _record_mapped_row(
    tid: str,
    qty: int,
    y: int,
    at: str | None,
    *,
    reg: Registry,
    groups: dict[str, str],
    home: str,
    subgroups: dict[str, str] | None,
    seen_groups: set[str],
    flat_row_groups: set[str],
    home_ids: set[str],
    specialty_ids: set[str],
    kind_tids: dict[str, set[str]],
    counts: dict[str, tuple[int, str | None]],
) -> None:
    grp = groups.get(tid)
    if grp:
        seen_groups.add(grp)
        if y == 0:
            flat_row_groups.add(grp)
        if grp == home:
            home_ids.add(tid)
        if grp in DEFAULT_SPECIALTY_GROUPS:
            specialty_ids.add(tid)
            _record_kind_vote(kind_tids, tid, grp, home, reg, subgroups)
    prev_qty, prev_at = counts.get(tid, (0, None))
    counts[tid] = (prev_qty + qty, _newer_iso(prev_at, at))


def _analyze_tab(
    tab_rows: list[dict],
    reg: Registry,
    groups: dict[str, str],
    home: str,
    subgroups: dict[str, str] | None = None,
    exchange_ids: set[str] | frozenset[str] | None = None,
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
    ignored_non_home = 0
    ignored_distinct: set[str] = set()
    ignored_gems = 0
    unverified_normal: set[str] = set()

    for r in tab_rows:
        frame = _parse_int(r.get("frame"), -1)
        mx = _parse_int(r.get("max"), 0)
        tid = resolve_name(r, reg, preferred_ids=exchange_ids)
        if _is_unverified_unstacked_normal(frame, mx, tid, exchange_ids):
            if tid and exchange_ids is None:
                unverified_normal.add(tid)
            continue
        x = _parse_int(r.get("x"), -1)
        y = _parse_int(r.get("y"), -1)
        qty = _parse_int(r.get("qty"), 0)
        at = str(r.get("at") or "").strip() or None
        has_y_gt_0 = has_y_gt_0 or y != 0
        has_dup_slot = has_dup_slot or (x, y) in seen_xy
        seen_xy.add((x, y))
        is_over = mx > 0 and qty > mx
        has_overstack = has_overstack or is_over
        if y != 0 and is_over:
            overstack_2d = True
        has_wide_x = has_wide_x or (y == 0 and x > GRID_MAX_X)

        if tid:
            if exchange_ids is not None and tid not in exchange_ids:
                ignored_distinct.add(tid)
                if groups.get(tid) != home:
                    ignored_non_home += 1
                continue
            _record_mapped_row(
                tid,
                qty,
                y,
                at,
                reg=reg,
                groups=groups,
                home=home,
                subgroups=subgroups,
                seen_groups=seen_groups,
                flat_row_groups=flat_row_groups,
                home_ids=home_ids,
                specialty_ids=specialty_ids,
                kind_tids=kind_tids,
                counts=counts,
            )
        elif frame == GEM_FRAME:
            ignored_non_home += 1
            ignored_gems += 1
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
    specialty_majority = (
        len(specialty_ids) > 0
        and len(specialty_ids) * 2 >= mapped_n + len(ignored_distinct) + ignored_gems
    )
    tab_kind = _pick_tab_kind(
        kind_tids,
        home,
        is_currency_tab=is_currency_tab,
        has_y_gt_0=has_y_gt_0,
        home_count=len(home_ids),
        non_home_total=(mapped_n - len(home_ids)) + len(unnamed) + ignored_non_home,
    )

    return {
        "shared": shared,
        "home_count": len(home_ids),
        "auto_ok": slot_proof and specialty_majority,
        "tab_kind": tab_kind,
        "counts": counts,
        "unnamed": unnamed,
        "unverified_normal": unverified_normal,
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
    exchange_ids: set[str] | frozenset[str] | None = None,
) -> set[str]:
    """Currency IDs belonging to an actively synced specialty tab (safe to zero when absent)."""
    if not synced_kinds:
        return set()
    subs = subgroups or {}
    return {
        tid
        for tid, cur in reg.by_id.items()
        if (exchange_ids is None or tid in exchange_ids)
        and not _is_excluded_meta(cur)
        and (grp := groups.get(tid))
        and _is_managed(grp, subs.get(tid), home, synced_kinds)
    }


def _empty(state: str) -> dict:
    return {
        "state": state,
        "tab": None,
        "tabs": [],
        "auto_tabs": [],
        "counts": {},
        "slot_tabs": {},
        "managed": set(),
        "unnamed": [],
        "unverified_normal": set(),
    }


def observe_rows(
    rows: list[dict],
    reg: Registry,
    groups: dict[str, str],
    *,
    subgroups: dict[str, str] | None = None,
    exchange_ids: set[str] | frozenset[str] | None = None,
    include_managed: bool = True,
) -> dict:
    """Qualify every public unpriced tab holding recognized Currency Exchange items.

    Returns `{state, tab, tabs, auto_tabs, counts, slot_tabs, managed, unnamed}`:
      - `state`: `'ok' | 'none' | 'busy'`
      - `tab`: primary tab name (`tabs[0]`, kept for backwards compatibility)
      - `tabs`: ordered list of all synced tab names (Currency tab first)
      - `auto_tabs`: subset of `tabs` cleanly identified as specialty tabs for `_managed_ids`
      - `counts`: `{trade_id: (qty, newest_indexed_iso)}`
      - `slot_tabs`: `{trade_id: sorted_tab_names}` where each currency was observed
      - `managed`: set of trade ids covered by cleanly synced specialty tabs
      - `unnamed`: sorted unique display names from qualifying tab(s) absent from the registry
    """
    home = _home_group(groups) if (reg.by_id and groups) else None
    if not home:
        return _empty("busy")

    qualifying: list[tuple[str, bool, dict]] = []
    all_unverified: set[str] = set()
    for stash_name, tab_rows in _group_exchange_rows(rows).items():
        info = _analyze_tab(
            tab_rows,
            reg,
            groups,
            home,
            subgroups=subgroups,
            exchange_ids=exchange_ids,
        )
        # Collect unverified normal-frame IDs even when a tab holds only unstacked normal items
        # (empty `counts`), so `exchange_ids=None` fallback never wipes prior holdings.
        all_unverified.update(info["unverified_normal"])
        if not info["counts"]:
            continue
        is_specialty = info["auto_ok"] and not info["shared"]
        qualifying.append((stash_name, is_specialty, info))

    if not qualifying:
        return _empty("none")

    qualifying.sort(key=lambda t: (-t[2]["home_count"], -len(t[2]["counts"]), t[0]))
    merged: dict[str, tuple[int, str | None]] = {}
    slot_tabs: dict[str, set[str]] = {}
    synced_kinds: set[str] = set()
    all_unnamed: set[str] = set()
    tab_names: list[str] = []
    auto_names: list[str] = []
    for sname, is_specialty, info in qualifying:
        tab_names.append(sname)
        if is_specialty:
            auto_names.append(sname)
            if info["tab_kind"]:
                synced_kinds.add(info["tab_kind"])
        all_unnamed.update(info["unnamed"])
        for tid, (qty, at) in info["counts"].items():
            prev_qty, prev_at = merged.get(tid, (0, None))
            merged[tid] = (prev_qty + qty, _newer_iso(prev_at, at))
            slot_tabs.setdefault(tid, set()).add(sname)

    managed = (
        _managed_ids(
            synced_kinds,
            reg,
            groups,
            home,
            subgroups,
            exchange_ids=exchange_ids,
        )
        - all_unverified
        if include_managed
        else set()
    )
    return {
        "state": "ok",
        "tab": tab_names[0],
        "tabs": tab_names,
        "auto_tabs": auto_names,
        "counts": merged,
        "slot_tabs": {tid: sorted(tset) for tid, tset in slot_tabs.items()},
        "managed": managed,
        "unnamed": sorted(all_unnamed),
        "unverified_normal": all_unverified,
    }
