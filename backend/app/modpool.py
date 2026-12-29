"""The mod-pool tables for Trading → Mods (docs/mods-page-design.md).

What can roll on every item type, in every pool a currency opens on it, derived from the game
data with nothing hand-listed: the RePoE PoE2 export (mods, base items, item classes, the
socketables) and poe2db's currency pages (the orbs with a minimum modifier level, the essences
and alloys and what they force). A new patch's data lands in the tables by running `refresh()`
again; the rules below are the game's rules, not a table of its facts.

The pipeline: `refresh()` runs on shazam before the seed is published (a CLI entry the cron
calls), fetches through the gateway with the same on-disk cache the gold-fee loader uses, and
writes `mod_pools` / `mod_currencies` (market tables in `datapolicy.SEED_TABLES`, so every
install gets them with the seed), a `mods_meta` watermark in kv_ops, and the Reforging Bench's
3-to-1 list (kv_ops `bench_recipes`, route search's reforge steps: `recipes.derived`). Desktop
installs never fetch; the endpoints only read.

Derivations, each one a rule the export supports:
- An item class's pool domain is the mod domain its released bases' tags reach under the
  first-matching-spawn-weight rule (jewels → misc, flasks → flask, waystones → area, ...). A class
  nothing rolls on is not a pool. Logbooks are the one class whose bases carry no spawn tag: their
  pool is everything their domain uses.
- A pool is one class × one spawn-tag set (poe2db's class × attribute unit), named from its
  attribute tags, its bases' shared stem plus a numeric range, or its bases.
- A Time-Lost jewel's modifier reads "Small/Notable Passive Skills in Radius also grant ...": the
  export prints it as the plain jewel's, so which passives it applies to comes from poe2db's
  Time-Lost Diamond page (`radius_scopes_from`); the last good list rides `mods_meta`.
- The bones' desecrations and the Bloodvials' Bloodmarks are domains of their own (`OPENED_DOMAINS`),
  keyed on the item's tags. A Bloodmark lands on the classes its mods plainly name.
- A section (a pool another currency opens) is every spawn tag no released base carries: the
  socketable whose text says "Can roll X modifiers" is its carrier (title and classes); a key whose
  mods carry base tags (the bones, the Genesis Tree) needs none; a key with neither would show on
  every item and is skipped. A socketable's pool applies whole to every item it can be set into. Corruption implicits and their upgrades (the `upgraded_corruption_mod`
  tag) are two more. The orb's minimum modifier level applies where regular orbs roll: item-domain
  prefix/suffix pools.
"""

from __future__ import annotations

import asyncio
import html as html_lib
import json
import logging
import re
import threading
import time
from collections import Counter, defaultdict
from dataclasses import dataclass, field

from starlette.concurrency import run_in_threadpool

from . import catalog, db, gamedata, gateway
from .threadwork import finish_write

log = logging.getLogger("poe2arb.modpool")
_refresh_write_lock = threading.Lock()

REPOE = "https://repoe-fork.github.io/poe2/"
REPOE_FILES = ("mods.json", "base_items.json", "item_classes.json", "augments.min.json")
POE2DB = "https://poe2db.tw/us/"
BENCH_SLUGS = ("Master_Smiths_Bench", "Reforging_Bench")
# The Time-Lost jewel carrying every attribute's tag: its page lists every radius modifier.
RADIUS_PAGE = "Time-Lost_Diamond"
PAGE_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}
AFFIXES = ("prefix", "suffix", "corrupted", "enchant")
# Tags that group families for the game's bookkeeping, never worth a chip.
GENERIC_TAGS = frozenset(
    {
        "resource",
        "drop",
        "default",
        "unveiled_mod",
        "upgraded_corruption_mod",
        "blue_herring",
    }
)
# The one class whose bases carry no spawn tag: a logbook rolls its areas' mods. Keyed by the
# class's display name, since the export lists two logbook classes under one name.
DOMAIN_OVERRIDES = {"Expedition Logbooks": "expedition_relic"}
# The domains another currency opens on an item, keyed on the item's own tags: the bones'
# desecrations and the Bloodvials' Bloodmarks. The export names the domain, the game the pool.
OPENED_DOMAINS = {"desecrated": "Desecrated", "conquerors": "Bloodmarks"}
# PoE1 leftovers the export still carries with released bases and a category. A class with no
# category at all (hidden items) is not an item class and needs no listing.
LEGACY_CLASSES = frozenset(
    {
        "FishingRod",
        "MemoryLine",
        "HeistEquipmentWeapon",
        "HeistEquipmentTool",
        "HeistEquipmentUtility",
        "HeistEquipmentReward",
    }
)
# Socketable target phrases that name a group rather than classes. Armour and the martial weapons
# are read off base tags; the caster weapons and jewellery carry no shared tag.
CASTER = ("Wand", "Staff", "Sceptre")
JEWELLERY = ("Ring", "Amulet", "Belt", "Quiver")

state: dict = {"loaded_at": None, "last_error": None, "pools": 0, "source": None}


@dataclass
class Export:
    mods: dict
    bases: dict
    classes: dict
    augments: dict
    _class_tags: dict | None = field(
        default=None, repr=False, compare=False
    )  # memo of _class_tags()
    _class_lookup: tuple | None = field(
        default=None, repr=False, compare=False
    )  # memo of _class_lookup() keyed by plural identity


@dataclass
class Derived:
    pools: list = field(default_factory=list)
    families: list = field(default_factory=list)
    sections: list = field(default_factory=list)


# ------------------------------------------------------------------ text rules
_MARKUP_PAIR = re.compile(r"\[([^\]|]*)\|([^\]]*)\]")
_MARKUP_ONE = re.compile(r"\[([^\]]*)\]")
_RANGE = re.compile(r"\((-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)\)")
_NUMBER = re.compile(r"\(-?\d+(?:\.\d+)?--?\d+(?:\.\d+)?\)|\d+(?:\.\d+)?")


def strip_markup(text: str) -> str:
    """The game's [keyword|display] markup: the printed side, HTML entities as characters."""
    return html_lib.unescape(_MARKUP_ONE.sub(r"\1", _MARKUP_PAIR.sub(r"\2", text)))


def family_text(text: str) -> str:
    """Every number and range → #, so a family's tiers share one text."""
    return _NUMBER.sub("#", text)


def tier_text(text: str) -> str:
    return _RANGE.sub(r"(\1–\2)", text)


def slug(s: str) -> str:
    return re.sub(r"^_|_$", "", re.sub(r"[^a-z0-9]+", "_", s.lower()))


def label(tag: str) -> str:
    """A tag as a chip or a title: ulaman_mod → Ulaman, genesis_tree_caster → Genesis Tree Caster."""
    words = [w for w in tag.split("_") if w != "mod"]
    words = [w for w in words if w not in OPENED_DOMAINS] or words
    return " ".join(w.capitalize() for w in words)


# ------------------------------------------------------------------ the export's rules
def rolls_on(weights: list, tags: set) -> bool:
    """RePoE's rule: the first spawn-weight tag the item carries decides. Weights are the
    export's {tag, weight} dicts or this module's [tag, weight] pairs."""
    for w in weights:
        tag, weight = (w["tag"], w["weight"]) if isinstance(w, dict) else (w[0], w[1])
        if tag in tags:
            return weight > 0
    return False


def plural_index(classes: dict) -> dict:
    """Every way a socketable's target names a class → the class's display name."""
    idx = {}
    for cid, c in classes.items():
        name = c.get("name") or cid
        idx[cid] = name
        idx[name] = name
        for single in singulars(name):
            idx[single] = name
    return idx


def singulars(plural: str) -> list:
    """The singular forms a plural class name can take: Staves → Staff, Rings → Ring, Foci → Focus."""
    out = []
    if plural.endswith("ves"):
        out.append(plural[:-3] + "ff")
        out.append(plural[:-3] + "f")
    if plural.endswith("i"):
        out.append(plural[:-1] + "us")
    if plural.endswith("s"):
        out.append(plural[:-1])
    return out


_TARGET_SPLIT = re.compile(r",\s*|\s+(?:or|and)\s+")
_ATTR = re.compile(
    r"^((?:str|dex|int)(?:_(?:str|dex|int))*)_(?:armour|shield|special_relic)$"
)
_TIER_IN_NAME = re.compile(r"\(Tier (\d+)\)")


def _attrs(tags) -> list | None:
    for t in tags:
        m = _ATTR.match(t)
        if m:
            return [a.capitalize() for a in m.group(1).split("_")]
    return None


def _active_released_bases(export: Export):
    """Yield (cid, cls, base) for released bases of active, non-legacy item classes,
    excluding attribute-less unique-only armour bases (e.g. Demigod golden pieces)."""
    for b in export.bases.values():
        if b.get("release_state") != "released":
            continue
        cid = b.get("item_class")
        if not cid or cid in LEGACY_CLASSES:
            continue
        cls = export.classes.get(cid, {})
        if not cls.get("category"):
            continue
        tags = b.get("tags") or []
        if "armour" in tags and not _attrs(tags):
            continue
        yield cid, cls, b


def _class_tags(export: Export) -> dict:
    """Class id → the union of its released bases' tags. One scan of the bases per export."""
    if export._class_tags is None:
        out = defaultdict(set)
        for cid, _cls, b in _active_released_bases(export):
            out[cid].update(b.get("tags") or [])
        export._class_tags = out
    return export._class_tags


def _class_lookup(
    export: Export, plural: dict
) -> tuple[dict[str, list[str]], set[str], dict[str, list[str]]]:
    """Build (by_tag, active, groups) in one pass over _class_tags(export), memoized on export."""
    cached = export._class_lookup
    if cached is not None and cached[0] is plural:
        return cached[1]
    ctags = _class_tags(export)
    by_tag: dict[str, list[str]] = defaultdict(list)
    active: set[str] = set()
    for c, t in ctags.items():
        name = plural.get(c)
        if name is None:
            continue
        active.add(name)
        for tag in t:
            if tag not in GENERIC_TAGS:
                by_tag[tag].append(name)
    armour = by_tag.get("armour", [])
    martial = by_tag.get("weapon", [])
    caster = [plural[c] for c in CASTER if c in plural]
    jewellery = [plural[c] for c in JEWELLERY if c in plural]
    weapon = list(
        dict.fromkeys(
            martial + caster + by_tag.get("onehand", []) + by_tag.get("twohand", [])
        )
    )
    groups = {
        "Martial Weapon": martial,
        "Caster Weapon": caster,
        "Weapon": weapon,
        "Armour": armour,
        "All Equipment": list(dict.fromkeys(armour + weapon + jewellery)),
    }
    lookup = (by_tag, active, groups)
    export._class_lookup = (plural, lookup)
    return lookup


def _classes_of_detail(
    target, plural: dict, export: Export
) -> tuple[list[str], set[str], set[str]]:
    """Resolve target -> (classes, concrete_classes, fallback_only_classes)."""
    by_tag, active, groups = _class_lookup(export, plural)
    parts = (
        [strip_markup(t).strip() for t in target]
        if isinstance(target, list)
        else [part.strip() for part in _TARGET_SPLIT.split(strip_markup(target))]
    )
    out: list[str] = []
    concrete: set[str] = set()
    non_fallback: set[str] = set()
    fallback_raw: set[str] = set()
    for p in parts:
        group = next(
            (groups[cand] for cand in (p, *singulars(p)) if cand in groups),
            None,
        )
        if group is not None:
            out.extend(group)
            non_fallback.update(group)
        elif p in plural and plural[p] in active:
            name = plural[p]
            out.append(name)
            concrete.add(name)
            non_fallback.add(name)
        elif matched := next(
            (by_tag[s] for cand in (p, *singulars(p)) if (s := slug(cand)) in by_tag),
            None,
        ):
            out.extend(matched)
            fallback_raw.update(matched)
        elif isinstance(target, list) or p in plural:
            name = plural.get(p, p)
            out.append(name)
            non_fallback.add(name)
        else:
            log.warning(
                "modpool: unknown socketable target %r in %r; dropped", p, target
            )
    return list(dict.fromkeys(out)), concrete, fallback_raw - non_fallback


def classes_of(target, plural: dict, export: Export) -> list:
    """A socketable's target (a class list, or a phrase such as "Wand or Staff") → class names.
    An unknown phrase is dropped with a warning; the nightly build never fails on a new word."""
    return _classes_of_detail(target, plural, export)[0]


# ------------------------------------------------------------------ pools


def pool_name(class_name: str, tags: list, bases: list, split: bool) -> str:
    """A pool's display name, a function of its identity and nothing else."""
    attrs = _attrs(tags)
    if attrs:
        return f"{class_name} · {'/'.join(attrs)}"
    if not split:
        return class_name
    tiers = sorted(
        int(m.group(1)) for n in bases for m in [_TIER_IN_NAME.search(n)] if m
    )
    if tiers and len(tiers) == len(bases):
        return f"{class_name} · T{tiers[0]}" + (
            f"–{tiers[-1]}" if tiers[-1] != tiers[0] else ""
        )
    words = [n.split(" ") for n in bases]
    last = words[0][-1]
    shared = all(len(w) > 1 and w[-1] == last for w in words) and (
        len(words) > 1 or last == class_name or last in singulars(class_name)
    )
    short = sorted(" ".join(w[:-1]) for w in words) if shared else sorted(bases)
    head = ", ".join(short[:3])
    return f"{class_name} · {head}" + (f" +{len(short) - 3}" if len(short) > 3 else "")


def _spawn_tags_by_domain(mods: dict) -> dict:
    """Every tag a domain's mods key on, at any weight: a zero says as much as a one under the
    first-match rule (a Bone Wand's no_fire_spell_mods shuts the fire spell families)."""
    out = defaultdict(set)
    for m in mods.values():
        if m.get("generation_type") in ("prefix", "suffix"):
            for w in m.get("spawn_weights") or []:
                out[m["domain"]].add(w["tag"])
    return out


def _domain_of(class_tags: set, mods: dict) -> str | None:
    """The mod domain a class's bases reach: the domain of most mods that roll on its tags and
    do not roll on anything (a mod keyed on `default` alone says nothing about the class)."""
    counts = Counter()
    for m in mods.values():
        if m.get("generation_type") not in ("prefix", "suffix"):
            continue
        w = m.get("spawn_weights") or []
        if rolls_on(w, class_tags) and not rolls_on(w, {"default"}):
            counts[m["domain"]] += 1
    return counts.most_common(1)[0][0] if counts else None


def _released_classes(export: Export) -> dict:
    # Classes are grouped by display name: two class ids with one name are one thing to the user.
    by_name: dict = {}
    for cid, cls, b in _active_released_bases(export):
        entry = by_name.setdefault(cls.get("name") or cid, {"cid": cid, "bases": []})
        entry["bases"].append(b)
    # Two classes whose released bases are the same items (the export's two logbook classes) are
    # one thing: keep the name the overrides know, else the first.
    by_bases: dict = {}
    for name, entry in list(by_name.items()):
        key = tuple(
            sorted(
                (b["name"], tuple(sorted(b.get("tags") or []))) for b in entry["bases"]
            )
        )
        other = by_bases.get(key)
        if other and other != name:
            keep, drop = (name, other) if name in DOMAIN_OVERRIDES else (other, name)
            by_name.pop(drop, None)
            by_bases[key] = keep
        else:
            by_bases[key] = name
    return by_name


def pools_from(export: Export, families: list | None = None) -> list:
    spawn_tags = _spawn_tags_by_domain(export.mods)
    by_name = _released_classes(export)
    pools = []
    for class_name, entry in by_name.items():
        cid, bases = entry["cid"], entry["bases"]
        class_tags = {t for b in bases for t in b.get("tags") or []}
        domain = DOMAIN_OVERRIDES.get(class_name) or _domain_of(class_tags, export.mods)
        if not domain:
            continue
        spawn = spawn_tags[domain]
        groups = defaultdict(list)
        desecrates = defaultdict(
            set
        )  # a variant's base tags the bones' mods key on (a waystone's `map` is no area tag)
        for b in bases:
            tags = tuple(sorted(set(b.get("tags") or []) & spawn))
            if (
                class_name in DOMAIN_OVERRIDES
            ):  # a logbook: every tag its domain's mods roll on
                tags = tuple(
                    sorted(
                        {
                            w["tag"]
                            for m in export.mods.values()
                            if m.get("domain") == domain
                            for w in m.get("spawn_weights") or []
                            if w["weight"] > 0
                        }
                        - {"default"}
                    )
                )
            groups[tags].append(b["name"])
            for opened in OPENED_DOMAINS:
                desecrates[tags] |= set(b.get("tags") or []) & spawn_tags.get(
                    opened, set()
                )
        variants = [(list(t), sorted(set(n))) for t, n in groups.items() if t]
        if any(
            _attrs(t) for t, _ in variants
        ):  # the attribute-less golden bases are unique-only
            variants = [(t, n) for t, n in variants if _attrs(t)]
        split = len(variants) > 1 and not any(_attrs(t) for t, _ in variants)
        big = max(variants, key=lambda v: len(v[1])) if split else None
        generic = (
            big
            if big
            and len(big[1]) >= 3
            and all(v is big or len(big[1]) > 2 * len(v[1]) for v in variants)
            else None
        )
        for tags, names in variants:
            attrs = _attrs(tags)
            name = (
                class_name
                if (tags, names) == generic
                else pool_name(class_name, tags, names, split)
            )
            if attrs:
                pid = f"{slug(cid)}_{'_'.join(a.lower() for a in attrs)}"
            elif not split or (tags, names) == generic:
                pid = slug(cid)
            else:
                pid = f"{slug(cid)}_{slug(name.split(' · ', 1)[1])}"
            if any(
                p["id"] == pid for p in pools
            ):  # two tag sets with the same attributes: the bases tell them apart
                pid = f"{pid}_{slug(names[0])}"
            pools.append(
                {
                    "id": pid,
                    "name": name,
                    "class": class_name,
                    "domain": domain,
                    "tags": tags,
                    "keywords": names,
                    "desecrates": sorted(desecrates[tuple(tags)]),
                }
            )
    # A pool nothing rolls on is not a pool (sanctified relics, junk classes).
    fams = families if families is not None else families_from(export)
    keep = []
    for p in pools:
        tags = set(p["tags"])
        if any(
            f["domain"] == p["domain"]
            and f["affix"] in ("prefix", "suffix")
            and any(rolls_on(t["weights"], tags) for t in f["tiers"])
            for f in fams
        ):
            keep.append(p)
        else:
            log.info("modpool: nothing rolls on %s; not a pool", p["id"])
    ids = [p["id"] for p in keep]
    if len(set(ids)) != len(ids):
        raise ValueError(f"pool ids collide: {[i for i in ids if ids.count(i) > 1]}")
    return sorted(keep, key=lambda p: (p["class"], p["name"]))


# ------------------------------------------------------------------ families
def primary_tags(tags, universe: set, freq: Counter) -> list:
    """The tags worth a chip: no bookkeeping tag, no compound whose part is itself a tag
    (elemental_damage beside elemental and damage); rarest first, so a family's chips are its
    most specific."""
    out = [
        t
        for t in set(tags)
        if t not in GENERIC_TAGS
        and not ("_" in t and any(p in universe for p in t.split("_")))
    ]
    return sorted(out, key=lambda t: (freq.get(t, 0), t))


def _base_tags(export: Export) -> set:
    return {
        t
        for b in export.bases.values()
        if b.get("release_state") == "released"
        for t in b.get("tags") or []
    }


def families_from(export: Export, scopes: list | None = None) -> list:
    """Every family that can land on some pool: prefix/suffix/corrupted mods of every pool domain,
    the corruption upgrades, and every desecrated prefix and suffix (the bones' lords, the Altered
    Collarbone, the jewel and waystone bones). `scopes` (`radius_scopes_from`) words a Time-Lost
    jewel's modifier as the passives it applies to."""
    scoped = {(a, g, n, tuple(tags)): scope for a, g, n, tags, scope in scopes or []}
    domains = set(DOMAIN_OVERRIDES.values())
    class_tags = _class_tags(export)
    for _cid, tags in class_tags.items():
        d = _domain_of(tags, export.mods)
        if d:
            domains.add(d)
    by_key: dict = {}
    for mid, m in export.mods.items():
        weights = [[w["tag"], w["weight"]] for w in m.get("spawn_weights") or []]
        if not m.get("text") or not any(w > 0 for _, w in weights):
            continue
        affix = m.get("generation_type")
        implicit = m.get("implicit_tags") or []
        if (
            m.get("domain") in domains
            and affix in ("prefix", "suffix", "corrupted")
            and not m.get("is_essence_only")
        ):
            pass
        elif (
            m.get("domain") == "item"
            and affix == "unique"
            and "upgraded_corruption_mod" in implicit
        ):
            affix = "enchant"
        elif m.get("domain") in OPENED_DOMAINS and affix in ("prefix", "suffix"):
            pass  # every rollable desecration (the bones' lords, the Altered Collarbone, the jewel/waystone bones) and Bloodmark
        else:
            continue
        text = strip_markup(m["text"])
        group = (m.get("groups") or [None])[0] or m.get("type") or mid
        scope = scoped.get((affix, group, m.get("name"), tuple(t for t, _ in weights)))
        if scope:
            text = f"{scope} Passive Skills in Radius also grant {text}"
        key = (m["domain"], affix, group, family_text(text))
        fam = by_key.setdefault(
            key,
            {
                "affix": affix,
                "domain": m["domain"],
                "group": group,
                "text": family_text(text),
                "tags": set(),
                "tiers": [],
            },
        )
        fam["tags"].update(implicit)
        fam["tiers"].append(
            {
                "id": mid,
                "name": m.get("name") or "",
                "ilvl": int(m.get("required_level") or 0),
                "text": tier_text(text),
                "weights": weights,
            }
        )
    universe, freq = set(), Counter()
    for f in by_key.values():
        for t in f["tags"]:
            universe.add(t)
            freq[t] += 1
    seen = Counter()
    out = []
    for f in by_key.values():
        base = f"{f['affix']}:{f['group']}" + (
            "" if f["domain"] == "item" else f"@{f['domain']}"
        )
        seen[base] += 1
        fid = base if seen[base] == 1 else f"{base}#{seen[base]}"
        out.append(
            {
                "id": fid,
                "affix": f["affix"],
                "domain": f["domain"],
                "group": f["group"],
                "text": f["text"],
                "tags": primary_tags(f["tags"], universe, freq),
                "tiers": sorted(f["tiers"], key=lambda t: (-t["ilvl"], t["id"])),
            }
        )
    return out


# ------------------------------------------------------------------ derived sections for mod pools
_CAN_ROLL = re.compile(r"Can roll (\w+) modifiers", re.I)


def _socketable_carriers(export: Export, plural: dict) -> dict:
    # Carriers: a socketable whose text names the pool it opens.
    carriers = {}
    for mid, a in export.augments.items():
        for c in (a.get("categories") or {}).values():
            for t in c.get("stat_text") or []:
                m = _CAN_ROLL.search(strip_markup(t))
                if m:
                    carriers[m.group(1).lower()] = (
                        export.bases.get(mid, {}).get("name") or mid.split("/")[-1],
                        classes_of(c.get("target"), plural, export),
                    )
    return carriers


def _named_classes(export: Export, families: list, domain: str, plural: dict) -> list:
    """The classes a domain's mods plainly name: one of them rolls on the class and zero-weights
    nothing but `default`. A class reached only through a mod that zeroes other classes out of a
    shared tag (a body armour's Bloodmark on `dex_armour`, which a buckler carries too) is not one."""
    plain = [
        t["weights"]
        for f in families
        if f["domain"] == domain
        for t in f["tiers"]
        if all(w > 0 for tag, w in t["weights"] if tag != "default")
    ]
    return sorted(
        {
            plural.get(c, c)
            for c, tags in _class_tags(export).items()
            if any(rolls_on(w, tags) for w in plain)
        }
    )


def _domain_section(domain: str, title: str, classes: list | None = None) -> dict:
    """The one section of a domain another currency opens (its keys, if any, are added by the caller)."""
    return {
        "id": domain,
        "title": title,
        "domain": domain,
        "affixes": ["prefix", "suffix"],
        "keys": [],
        "classes": classes,
        "floored": False,
        "unkeyed": True,
    }


def _closing_sections(
    export: Export, families: list, by_domain: dict, plural: dict
) -> list:
    """The sections after the keyed ones: an opened domain no key names (the Bloodmarks: every mod
    keys on the item's own tags), then the corruptions and their upgrades."""
    sections = []
    for domain, title in OPENED_DOMAINS.items():
        if domain not in by_domain and any(f["domain"] == domain for f in families):
            sections.append(
                _domain_section(
                    domain, title, _named_classes(export, families, domain, plural)
                )
            )
    for affix, title in (("corrupted", "Corrupted"), ("enchant", "Corrupted upgrade")):
        if any(f["affix"] == affix for f in families):
            sections.append(
                {
                    "id": affix,
                    "title": title,
                    "domain": "item",
                    "affixes": [affix],
                    "keys": [],
                    "classes": None,
                    "floored": False,
                }
            )
    return sections


def sections_from(export: Export, families: list, pools: list | None = None) -> list:
    carried = _base_tags(export)
    plural = plural_index(export.classes)
    carriers = _socketable_carriers(export, plural)
    keyed: dict = defaultdict(list)  # key tag → the (family, tier) pairs keyed on it
    for f in families:
        if f["affix"] not in ("prefix", "suffix"):
            continue
        for t in f["tiers"]:
            for tag, w in t["weights"]:
                if w > 0 and tag not in carried:
                    keyed[tag].append((f, t))
    sections = [
        {
            "id": "base",
            "title": None,
            "domain": None,
            "affixes": ["prefix", "suffix"],
            "keys": [],
            "classes": None,
            "floored": True,
        }
    ]
    pool_classes = {
        p["class"]
        for p in (pools if pools is not None else pools_from(export, families))
    }
    by_domain: dict = {}  # the unveiled keys of a non-item domain are one section (poe2db: one "Desecrated" group, the lords as tags in it)
    for tag, pairs in sorted(keyed.items()):
        domain = Counter(f["domain"] for f, _ in pairs).most_common(1)[0][0]
        socketed = tag in carriers
        if socketed:
            title, classes = carriers[tag]
        elif any(
            t in carried and t != "default"
            for _, tier in pairs
            for t, _w in tier["weights"]
        ):
            # No currency names the pool, so its mods do: each zero-weights the scoped classes it is
            # not for (a Genesis Tree ring mod names belt 0, a belt mod ring 0), and the union is
            # where the pool lands. Measured against poe2db 2026-09-28: Genesis Tree on Rings and
            # Belts only, the Altered Collarbone's on Amulets, Rings and Belts.
            zeroed = {
                t
                for _, tier in pairs
                for t, w in tier["weights"]
                if w == 0 and t in carried and t != "default"
            }
            title = label(tag)
            classes = (
                sorted(
                    {
                        plural.get(c, c)
                        for c, ct in _class_tags(export).items()
                        if c and ct & zeroed
                    }
                    & pool_classes
                )
                if zeroed
                else None
            )
        else:
            log.info("modpool: key %s has no carrier and no base tag; skipped", tag)
            sections[0].setdefault("skipped", []).append(tag)
            continue
        # Unveiled at the Well: any of the key's mods says so (1.0's dagger and trap mods of the
        # lords lack the tag the older ones carry).
        unveiled = any(
            "unveiled_mod"
            in (export.mods.get(tier["id"], {}).get("implicit_tags") or [])
            for _, tier in pairs
        )
        if domain != "item" and not unveiled:
            # Same domain, never unveiled at the Well: another currency's pool (the Altered
            # Collarbone's otherworldly mods; poe2db "Otherworldly", owner 2026-09-28).
            sections.append(
                {
                    "id": tag,
                    "title": title,
                    "domain": domain,
                    "affixes": ["prefix", "suffix"],
                    "keys": [tag],
                    "classes": classes,
                    "floored": False,
                }
            )
            continue
        if domain != "item":
            if domain not in by_domain:
                by_domain[domain] = _domain_section(
                    domain, OPENED_DOMAINS.get(domain) or label(domain)
                )
                sections.append(by_domain[domain])
            by_domain[domain]["keys"].append(tag)
            continue
        sections.append(
            {
                "id": tag,
                "title": title,
                "domain": domain,
                "affixes": ["prefix", "suffix"],
                "keys": [tag],
                "classes": classes,
                "floored": True,
                "socketed": socketed,
            }
        )
    sections.extend(_closing_sections(export, families, by_domain, plural))
    return sections


def _rolled(tiers: list) -> set:
    """Every tag any of the tiers has a weight on."""
    return {t for tier in tiers for t, w in tier["weights"] if w > 0}


def _keys_on(family: dict, keys: list) -> bool:
    return not keys or bool(_rolled(family["tiers"]) & set(keys))


def _row_tags(
    family: dict, section: dict, rolled: set, all_keys: set | frozenset = frozenset()
) -> list:
    """The row's tags. A section's keys are never tags in it (one key is the section's title); in a
    section of several keys (the bones) the keys the family rolls on lead, so the two tags a row
    shows include the bone, then the family's own tags. Another pool's key rides on a family that
    also holds that pool's tiers; it is a tag only where the shown tiers roll on it."""
    keys = set(section["keys"])
    own = [
        t
        for t in family["tags"]
        if t not in keys and not (t in all_keys and t not in rolled)
    ]
    lead = (
        [k for k in section["keys"] if k in rolled] if len(section["keys"]) > 1 else []
    )
    return lead + own


def _section_tiers(
    *, family, section, pool, tags, corruption, corrupted_groups, all_keys
):
    """Filter tiers of a family already matched to the section's effective domain."""
    if section["id"] == "enchant" and pool["domain"] != "item":
        # Off gear, the upgrades are the ones weighted on no class, of a corruption the pool has
        # (poe2db Ruby: 7; a relic's one corruption has no upgrade).
        tiers = [
            t
            for t in family["tiers"]
            if family["group"] in corrupted_groups and _rolled([t]) == {"default"}
        ]
    elif section["id"] == "enchant":
        # On gear, the upgrades weighted on its own classes: the ones on no class are the jewel's.
        tiers = [
            t
            for t in family["tiers"]
            if rolls_on(t["weights"], tags) and _rolled([t]) != {"default"}
        ]
    elif section.get("socketed"):
        # A socketable's pool is all of it on any item the socketable fits, whatever the base
        # (owner 2026-10-12; poe2db lists it so): the export's per-base zeros are not applied.
        tiers = [t for t in family["tiers"] if _rolled([t]) & set(section["keys"])]
    else:
        tiers = [t for t in family["tiers"] if rolls_on(t["weights"], tags)]
    if family["domain"] != "item" and section["id"] != "base" and not corruption:
        # A desecration pool shows the tiers its own currency adds: a lord's tier under the
        # lords, an otherworldly tier under the Altered Collarbone, a tier keyed on no one
        # under the jewel and waystone bones. One family can hold tiers of two of them.
        tiers = [
            t
            for t in tiers
            if (_rolled([t]) & set(section["keys"]))
            or (section.get("unkeyed") and not _rolled([t]) & all_keys)
        ]
    return tiers


def build_pool(pool: dict, families: list, sections: list) -> dict:
    """One item type's pools, precomputed for the client: no spawn weights leave here."""
    out = []
    count, base = (
        Counter(),
        Counter(),
    )  # tag → rows carrying it, over every table / the base table
    all_keys = {k for s in sections for k in s["keys"]}
    # A key nothing opens (a unique's veiled mods) is never a tag: no table shows its tiers.
    not_tags = all_keys | {k for s in sections for k in s.get("skipped", ())}
    corrupted_groups: set = (
        set()
    )  # the corruption families this pool shows (an upgrade upgrades one of them)
    for s in sections:
        corruption = s["id"] in ("corrupted", "enchant")
        if (
            s["id"] != "base"
            and pool["domain"] != "item"
            and s["domain"] == "item"
            and not corruption
        ):
            continue  # a jewel or waystone takes no item-domain pool, but it can be desecrated and corrupted
        if s["classes"] is not None and pool["class"] not in s["classes"]:
            continue
        tags = set(pool["tags"]) | set(s["keys"])
        domain = s["domain"] or pool["domain"]
        if s["id"] == "corrupted":
            domain = pool[
                "domain"
            ]  # a jewel's and a relic's corruption modifiers are their own domain's
        if s["id"] != "base" and domain != "item" and not corruption:
            tags |= set(pool.get("desecrates") or ())
        sec = {"id": s["id"], "title": s["title"], "floored": s["floored"]}
        for a in s["affixes"]:
            sec[a] = []
        for f in families:
            if f["domain"] != domain or f["affix"] not in s["affixes"]:
                continue
            if not _keys_on(f, s["keys"]) and not (
                s.get("unkeyed") and not _rolled(f["tiers"]) & all_keys
            ):
                continue
            tiers = _section_tiers(
                family=f,
                section=s,
                pool=pool,
                tags=tags,
                corruption=corruption,
                corrupted_groups=corrupted_groups,
                all_keys=all_keys,
            )
            if not tiers:
                continue
            if s["id"] == "corrupted":
                corrupted_groups.add(f["group"])
            row_tags = _row_tags(f, s, _rolled(tiers), not_tags)
            sec[f["affix"]].append(
                {
                    "id": f["id"],
                    "text": f["text"],
                    "tags": row_tags,
                    "tiers": [
                        {
                            "tier": i + 1,
                            "name": t["name"],
                            "ilvl": t["ilvl"],
                            "text": t["text"],
                        }
                        for i, t in enumerate(tiers)
                    ],
                }
            )
            count.update(row_tags)
            if s["id"] == "base":
                base.update(row_tags)
        if s["id"] == "base" or any(sec[a] for a in s["affixes"]):
            out.append(sec)
    # Chips: every tag on any table, the base pool's tags first (as poe2db's row reads), commonest
    # first within a group, then the keys and whatever only the other pools carry.
    chips = [
        {"id": t, "label": label(t)}
        for t in sorted(count, key=lambda t: (-base[t], -count[t], t))
    ]
    return {"sections": out, "tags": chips}


def derive(export: Export, scopes: list | None = None) -> Derived:
    families = families_from(export, scopes)
    pools = pools_from(export, families)
    return Derived(
        pools=pools, families=families, sections=sections_from(export, families, pools)
    )


# ------------------------------------------------------------------ poe2db pages
_ITEM = re.compile(
    r'<a class="item_currency[^"]*"[^>]*href="([^"]+)"[^>]*>(?:<img[^>]*/>)?([^<]+)</a>(.*?)(?=<a class="item_currency|$)',
    re.S,
)
_LEVEL = re.compile(
    r"(Minimum Modifier Level|Maximum Item Level)</a>:\s*<span[^>]*>(\d+)</span>"
)
_TABLE = re.compile(
    r"<table[^>]*>.*?<th>Class</th><th>Modifier</th><th>Pre/Suf</th><th>Required Level</th>.*?<tbody[^>]*>(.*?)</tbody>",
    re.S,
)
_ROW = re.compile(r"<tr>(.*?)</tr>", re.S)
_CELL = re.compile(r"<td>(.*?)</td>", re.S)
# The bench's "Three to One" list: the card that says so, then its From / To table.
_BENCH = re.compile(
    r"Used in Three to One.*?<table[^>]*><thead><tr><th>From</th><th>To</th></tr></thead><tbody[^>]*>(.*?)</tbody>",
    re.S,
)
_QTY = re.compile(r"^(.+) x(\d+)$")
_TAGS = re.compile(r"<[^>]+>")


def _text(fragment: str) -> str:
    t = html_lib.unescape(_TAGS.sub("", fragment))
    return (
        re.sub(r"\s+", " ", t.replace("—", "–"))
        .replace("( ", "(")
        .replace(" )", ")")
        .replace(" %", "%")
        .replace(" ,", ",")
        .strip()
    )


_MODSVIEW = "ModsView("
_SCOPE = re.compile(r"(Small|Notable) Passive Skills in Radius also grant ")
_GENERATION = {"1": "prefix", "2": "suffix"}


def radius_scopes_from(page: str) -> list:
    """Which passives each Time-Lost jewel modifier applies to, from the modifier data on poe2db's
    page: [[affix, group, name, spawn tags, "Small" | "Notable"]]. The export prints these mods as
    the plain jewel's and carries no such field. A page without the data gives nothing."""
    at = page.find(_MODSVIEW)
    if at < 0:
        return []
    try:
        data, _ = json.JSONDecoder().raw_decode(page[at + len(_MODSVIEW) :])
    except ValueError:
        return []
    out = []
    for rows in data.values() if isinstance(data, dict) else ():
        for r in rows if isinstance(rows, list) else ():
            if not isinstance(r, dict):
                continue
            m = _SCOPE.match(_text(str(r.get("str") or "")))
            affix = _GENERATION.get(str(r.get("ModGenerationTypeID")))
            group = (r.get("ModFamilyList") or [None])[0]
            row = [
                affix,
                group,
                r.get("Name"),
                list(r.get("spawn_no") or []),
                m and m.group(1),
            ]
            if m and affix and group and row[2] and row not in out:
                out.append(row)
    return out


def radius_unmatched(families: list, scopes: list) -> str | None:
    """The error to report when the page gave wording and none of it landed on a modifier (the
    page and the export disagree on a name or a tag): the pools would ship the plain wording."""
    if not scopes or any(_SCOPE.match(f["text"]) for f in families):
        return None
    return f"radius wording: none of {len(scopes)} poe2db rows matched a modifier"


def currencies_from(page: str) -> list:
    """Every currency on poe2db's stackable list with a Minimum Modifier Level or a Maximum Item Level."""
    out, seen = [], set()
    for slug_, raw_name, body in _ITEM.findall(page):
        name = html_lib.unescape(raw_name).strip()
        if not name or name in seen:
            continue
        levels = {k: int(v) for k, v in _LEVEL.findall(body)}
        if not levels:
            continue
        seen.add(name)
        out.append(
            {
                "id": slug_.lower().replace("_", "-"),
                "name": name,
                "floor": levels.get("Minimum Modifier Level", 0),
                "cap": levels.get("Maximum Item Level"),
            }
        )
    return out


def grant_slugs(page: str) -> list:
    """The currencies whose text says they add a guaranteed modifier: their pages carry the table."""
    out, seen = [], set()
    for slug_, raw_name, body in _ITEM.findall(page):
        name = html_lib.unescape(raw_name).strip()
        if name and name not in seen and "guaranteed modifier" in _text(body):
            seen.add(name)
            out.append((slug_, name))
    return out


def grant_from(name: str, page: str) -> dict | None:
    """What a currency forces per item class, from its page's Class / Modifier / Pre-Suf / Level table."""
    m = _TABLE.search(page)
    if not m:
        return None
    rows = []
    for row in _ROW.findall(m.group(1)):
        cells = [_text(c) for c in _CELL.findall(row)]
        if len(cells) < 4:
            continue
        rows.append(
            {
                "class": cells[0],
                "text": cells[1],
                "affix": cells[2].lower(),
                "level": int(cells[3]) if cells[3].isdigit() else 0,
            }
        )
    kind = "alloy" if "Alloy" in name else "essence"
    tier = (
        0
        if name.startswith("Lesser ")
        else 2
        if name.startswith("Greater ")
        else 3
        if name.startswith("Perfect ")
        else 1
    )
    return {"name": name, "kind": kind, "tier": tier, "rows": rows}


def bench_recipes_from(page: str) -> list:
    """The Reforging Bench's 3-to-1 list from poe2db's Reforging_Bench page, by name:
    [{from, from_qty, to, to_qty}]. A page without the list, or with a layout we do not recognise,
    gives nothing (never a wrong recipe)."""
    m = _BENCH.search(page)
    if not m:
        log.warning(
            "bench recipes: no Three to One table on the page (layout changed?)"
        )
        return []
    out = []
    for row in _ROW.findall(m.group(1)):
        cells = [_QTY.match(_text(c)) for c in _CELL.findall(row)]
        if len(cells) == 2:
            first, second = cells
            if first and second:
                a, qa = first.groups()
                b, qb = second.groups()
                out.append({"from": a, "from_qty": int(qa), "to": b, "to_qty": int(qb)})
    return out


# A tablet's full uses (the Strat Calculator prices only full tablets and spreads a price over the
# maps it lasts). Normal bases from the Tablet page's "Tablet Item" list; each unique from the sample
# item on its own page, never the popup or Stats row, which print the base's 10 for the 5-use uniques.
_PANE = r'id="{}" class="tab-pane[^"]*">(.*?)(?=<div id="[A-Za-z]+" class="tab-pane|\Z)'
_BASE_CARD = re.compile(
    r'<a class="whiteitem TowerAugmentation"[^>]*href="[A-Za-z_]+">([^<]+Tablet)</a>.*?<span class=\'mod-value\'>(\d+)</span> uses? remaining',
    re.S,
)
_UNIQUE_LINK = re.compile(
    r'<a class="UniqueItem"[^>]*href="(?:/us/)?([A-Za-z_]+)"><span class="uniqueName">([^<]+)</span>'
)
_SAMPLE = re.compile(
    r'"name": "([^"]+)",\s*"typeLine": "[^"]*",\s*"baseType": "([^"]+Tablet)",(.*?)"implicitMods": \[\s*"[^"]*?\\n(\d+) uses? remaining"',
    re.S,
)


def _pane(page: str, pane_id: str) -> str:
    m = re.search(_PANE.format(pane_id), page, re.S)
    return m.group(1) if m else ""


def tablet_bases_from(page: str) -> list:
    """Every normal tablet base and its uses, from poe2db's Tablet page: [{name: None, base, uses}]."""
    out = {b: int(n) for b, n in _BASE_CARD.findall(_pane(page, "TabletItem"))}
    return [{"name": None, "base": b, "uses": n} for b, n in out.items()]


def tablet_unique_pages(page: str) -> list:
    """The unique tablets poe2db lists on its Tablet page, as (page slug, name)."""
    return list(
        dict.fromkeys(
            (slug_, html_lib.unescape(name))
            for slug_, name in _UNIQUE_LINK.findall(_pane(page, "TabletUnique"))
        )
    )


def unique_tablet_uses_from(page: str) -> dict | None:
    """A unique tablet's full uses from the sample item on its poe2db page, or None when the page has
    no sample or the sample is corrupted (a corrupted tablet's uses are not the full uses)."""
    m = _SAMPLE.search(page)
    if not m or re.search(r'"corrupted":\s*true', m.group(3)):
        return None
    return {
        "name": html_lib.unescape(m.group(1)),
        "base": m.group(2),
        "uses": int(m.group(4)),
    }


TABLET_USES = (
    "tablet_uses"  # kv_ops key: the tablets' full uses (read by GET /api/strategy/calc)
)


async def refresh_tablet_uses(max_age: int) -> str | None:
    """Rebuild kv_ops `tablet_uses` (rides the seed). An unreadable Tablet page keeps the last good
    list and returns the error for the cron; a listed unique whose page cannot be read or has no
    sample yet (e.g. right after a patch reset) keeps its last known uses rather than wiping it."""
    try:
        listing = await _page("Tablet", max_age)
    except Exception as exc:
        listing = ""
        log.warning("tablet uses: poe2db unreachable (%s)", exc)
    bases = tablet_bases_from(listing)
    if not bases:
        return "tablet uses: nothing parsed; kept the last good list"
    fetched: list[tuple[str, dict | None]] = []
    for slug_, name in tablet_unique_pages(listing):
        u = None
        try:
            u = unique_tablet_uses_from(await _page(slug_, max_age))
        except Exception as exc:
            log.warning("tablet uses: %s unreachable (%s)", name, exc)
        fetched.append((name, u))

    def merge(prev_rows):
        prev_uniques = {
            r["name"]: r
            for r in (prev_rows or [])
            if isinstance(r, dict) and r.get("name")
        }
        uniques = [
            u if u else prev_uniques[name]
            for name, u in fetched
            if u or name in prev_uniques
        ]
        return bases + uniques

    await run_in_threadpool(db.kv_update, TABLET_USES, merge, [])
    return None


# ------------------------------------------------------------------ assembly and storage
def _augments(export: Export, plural: dict) -> list:
    out = []
    for mid, a in export.augments.items():
        raw_fits = []
        concrete_classes: set[str] = set()
        for c in (a.get("categories") or {}).values():
            classes, concrete, fallback = _classes_of_detail(
                c.get("target"), plural, export
            )
            text = [strip_markup(t) for t in c.get("stat_text") or []]
            bonded = [strip_markup(t) for t in c.get("bonded_stat_text") or []]
            if classes and (text or bonded):
                concrete_classes.update(concrete)
                raw_fits.append((classes, fallback, text, bonded))
        fits = []
        for classes, fallback, text, bonded in raw_fits:
            kept = (
                [c for c in classes if not (c in fallback and c in concrete_classes)]
                if fallback and concrete_classes
                else classes
            )
            if kept:
                fits.append({"classes": kept, "text": text, "bonded": bonded})
        name = export.bases.get(mid, {}).get("name") or mid.split("/")[-1]
        if fits:
            out.append(
                {
                    "id": slug(mid.split("/")[-1]),
                    "name": name,
                    "type": strip_markup(a.get("type_name") or ""),
                    "level": a.get("required_level"),
                    "fits": fits,
                }
            )
    return sorted(out, key=lambda a: a["name"])


def assemble(
    derived: Derived,
    export: Export | None = None,
    currencies: list | None = None,
    grants: list | None = None,
    source: dict | None = None,
    radius: list | None = None,
) -> dict:
    """Everything the tables hold: per pool its sections, chips and grants; the currencies; the
    watermark (with the radius wording the build used, for the next build to fall back on)."""
    grants = [g for g in grants or [] if g]
    plural = plural_index(export.classes) if export else {}
    grant_classes: dict[str, set[str]] = {}

    def _grant_classes(rc: str, exp: Export) -> set[str]:
        cs = grant_classes.get(rc)
        if cs is None:
            cs = grant_classes[rc] = set(classes_of(rc, plural, exp))
        return cs

    augments = _augments(export, plural) if export else []
    pools = []
    for p in derived.pools:
        built = build_pool(p, derived.families, derived.sections)
        cls = p["class"]
        ess = []
        for g in grants:
            rows = [r for r in g["rows"] if r["class"] == cls]
            if not rows and export:
                rows = [
                    r for r in g["rows"] if cls in _grant_classes(r["class"], export)
                ]
            if rows:
                ess.append({**g, "rows": rows})
        ess.sort(key=lambda g: (g["tier"], g["name"]))
        aug = []
        for a in augments:
            fits = [f for f in a["fits"] if cls in f["classes"]]
            if fits:
                aug.append(
                    {
                        "id": a["id"],
                        "name": a["name"],
                        "type": a["type"],
                        "level": a["level"],
                        "text": sorted(
                            {t for f in fits for t in f["text"]},
                            key=lambda t: [
                                f["text"].index(t) if t in f["text"] else 0
                                for f in fits
                            ],
                        ),
                        "bonded": [t for f in fits for t in f["bonded"]],
                    }
                )
        order = {"Rune": 0, "Soul Core": 1, "Idol": 2}
        aug.sort(key=lambda a: (order.get(a["type"], 9), a["name"]))
        pools.append(
            {
                **p,
                "data": {
                    "sections": built["sections"],
                    "tags": built["tags"],
                    "grants": {
                        "essences": [g for g in ess if g["kind"] == "essence"],
                        "alloys": [g for g in ess if g["kind"] == "alloy"],
                        "augments": aug,
                    },
                },
            }
        )
    return {
        "pools": pools,
        "currencies": currencies or [],
        "meta": {
            "built_at": time.time(),
            "source": source or {},
            "pools": len(pools),
            "families": len(derived.families),
            "radius": radius or [],
        },
    }


def store(result: dict) -> None:
    with db.tx() as c:
        c.execute("DELETE FROM mod_pools")
        c.executemany(
            "INSERT INTO mod_pools(id, name, class, domain, keywords, data) VALUES (?,?,?,?,?,?)",
            [
                (
                    p["id"],
                    p["name"],
                    p["class"],
                    p["domain"],
                    json.dumps(p["keywords"]),
                    json.dumps(p["data"], separators=(",", ":")),
                )
                for p in result["pools"]
            ],
        )
        c.execute("DELETE FROM mod_currencies")
        c.executemany(
            "INSERT INTO mod_currencies(id, name, floor, cap) VALUES (?,?,?,?)",
            [(x["id"], x["name"], x["floor"], x["cap"]) for x in result["currencies"]],
        )
    db.kv_set("mods_meta", result["meta"])
    state.update(
        loaded_at=time.time(),
        pools=len(result["pools"]),
        last_error=None,
        source=result["meta"].get("source"),
    )


# ------------------------------------------------------------------ endpoint readers
_pools_cache: tuple | None = None
_tiers_cache: tuple | None = None
_currencies_cache: tuple | None = None
_pool_cache: dict[str, dict | None] = {}
_pool_cache_ver: tuple | None = None
_POOL_CACHE_MAX = 32


def _mod_ver() -> tuple:
    return (str(db.MARKET_DB_PATH), db.tx_gen())


def pools() -> list:
    global _pools_cache
    ver = _mod_ver()
    if _pools_cache and _pools_cache[0] == ver:
        return _pools_cache[1]
    with db.q() as c:
        rows = c.execute(
            "SELECT id, name, class, domain, keywords FROM mod_pools ORDER BY class, name"
        ).fetchall()
    res = [
        {
            "id": r["id"],
            "name": r["name"],
            "class": r["class"],
            "domain": r["domain"],
            "keywords": json.loads(r["keywords"]),
        }
        for r in rows
    ]
    _pools_cache = (ver, res)
    return res


def pool(pool_id: str) -> dict | None:
    global _pool_cache_ver
    ver = _mod_ver()
    if _pool_cache_ver != ver:
        _pool_cache.clear()
        _pool_cache_ver = ver
    if pool_id in _pool_cache:
        return _pool_cache[pool_id]
    with db.q() as c:
        r = c.execute(
            "SELECT id, name, class, domain, data FROM mod_pools WHERE id = ?",
            (pool_id,),
        ).fetchone()
    res = (
        {
            "id": r["id"],
            "name": r["name"],
            "class": r["class"],
            "domain": r["domain"],
            **json.loads(r["data"]),
        }
        if r
        else None
    )
    if len(_pool_cache) >= _POOL_CACHE_MAX:
        _pool_cache.pop(next(iter(_pool_cache)))
    _pool_cache[pool_id] = res
    return res


def currencies() -> list:
    global _currencies_cache
    ver = _mod_ver()
    if _currencies_cache and _currencies_cache[0] == ver:
        return _currencies_cache[1]
    with db.q() as c:
        rows = c.execute(
            "SELECT id, name, floor, cap FROM mod_currencies ORDER BY rowid"
        ).fetchall()
    res = [
        {"id": r["id"], "name": r["name"], "floor": r["floor"], "cap": r["cap"]}
        for r in rows
    ]
    _currencies_cache = (ver, res)
    return res


_TIER_VAL_RE = re.compile(
    r"(-?)\((-?\d+(?:\.\d+)?)[–-](-?\d+(?:\.\d+)?)\)|(-?\d+(?:\.\d+)?)"
)


def _compact_num(v: float) -> int | float:
    iv = int(v)
    return iv if v == iv else round(v, 4)


def _tier_tuple(tier_entry: dict, *, is_range_mod: bool) -> list[int | float] | None:
    text = str(tier_entry.get("text") or "")
    ranges: list[tuple[float, float]] = []
    for m in _TIER_VAL_RE.finditer(text):
        if m.group(2) is not None and m.group(3) is not None:
            sign = -1.0 if m.group(1) == "-" else 1.0
            a, b = sign * float(m.group(2)), sign * float(m.group(3))
            ranges.append((min(a, b), max(a, b)))
        elif m.group(4) is not None:
            val = float(m.group(4))
            ranges.append((val, val))
    if not ranges:
        return None
    tier_no = int(tier_entry.get("tier") or 0)
    if len(ranges) == 1:
        lo_min, lo_max = ranges[0]
        return [tier_no, _compact_num(lo_min), _compact_num(lo_max)]
    if len(ranges) == 2 and is_range_mod:
        lo_min, lo_max = ranges[0]
        hi_min, hi_max = ranges[1]
        return [
            tier_no,
            _compact_num(lo_min),
            _compact_num(lo_max),
            _compact_num(hi_min),
            _compact_num(hi_max),
        ]
    return None


def _pool_tier_mods(data: dict) -> dict[str, list[dict]]:
    base = next((s for s in data.get("sections", []) if s.get("id") == "base"), None)
    if not base:
        return {}
    mods: dict[str, list[dict]] = {}
    for side in ("prefix", "suffix"):
        for fam in base.get(side, []):
            raw_text = str(fam.get("text") or "")
            if not raw_text or "\n" in raw_text:
                continue
            is_range_mod = "# to #" in raw_text.lower()
            tuples = [
                tup
                for t in fam.get("tiers", [])
                if (tup := _tier_tuple(t, is_range_mod=is_range_mod)) is not None
            ]
            if not tuples:
                continue
            key = re.sub(r"\+(?=#)", "", raw_text.strip()).lower()
            mods.setdefault(key, []).append({"side": side[0], "tiers": tuples})
    return mods


def tiers() -> dict:
    """Compact explicit base-section tier projection across all mod pools (read-only, cached)."""
    global _tiers_cache
    ver = _mod_ver()
    if _tiers_cache and _tiers_cache[0] == ver:
        return _tiers_cache[1]
    with db.q() as c:
        rows = c.execute(
            "SELECT id, name, class, domain, keywords, data FROM mod_pools ORDER BY id"
        ).fetchall()
    out: dict[str, dict] = {}
    for r in rows:
        mods = _pool_tier_mods(json.loads(r["data"]))
        if not mods:
            continue
        out[r["id"]] = {
            "class": r["class"],
            "name": r["name"],
            "domain": r["domain"],
            "bases": json.loads(r["keywords"]),
            "mods": mods,
        }
    res = {"pools": out}
    _tiers_cache = (ver, res)
    return res


def prices(pool_id: str) -> dict | None:
    """What forcing a modifier costs: the pool's grants (essences, alloys, socketables), keyed by
    grant name, each {price, cur, value_ref}. By the volume rule (CLAUDE.md): `cur` is the market
    that trades the grant (the Board's `default_numeraire`) and `price` that market's own rate; a
    grant with no market in that currency stays in the reference at its value (never a conversion
    through ex). `value_ref` (the one value table) is only for the display's approximation. A grant
    nothing prices is absent; a cold graph prices nothing. Read-only."""
    from . import arbitrage
    from .currencies import registry
    from .movers import _slug

    p = pool(pool_id)
    if p is None:
        return None
    try:
        g = arbitrage.cached_graph()
        values, ref = g.values(), g.s["reference"]
    except Exception as exc:  # a cold or empty graph is no price, never an error
        log.warning("modpool: prices unavailable: %s", exc)
        return {"reference": None, "prices": {}}
    ranked = arbitrage.counterparts_by_volume(g, values)
    by_name = {
        cur.name.lower(): cid for cid, cur in registry.by_id.items()
    }  # one pass, not one per grant
    out = {}
    for kind in ("essences", "alloys", "augments"):
        for grant in p.get("grants", {}).get(kind, []):
            name = grant["name"]
            tid = next(
                (c for c in (name.lower(), _slug(name)) if c in registry.by_id), None
            ) or by_name.get(name.lower())
            if not tid:
                continue
            native = arbitrage.native_price(g, tid, values, ranked, ref)
            if native:
                out[name] = {
                    "price": native[0],
                    "cur": native[1],
                    "value_ref": float(values[tid]),
                }
    return {"reference": ref, "prices": out}


# ------------------------------------------------------------------ refresh (shazam's cron)
def _read_page(path) -> str:
    return path.read_text("utf-8", "replace")


async def _page(slug_: str, max_age: int) -> str:
    """A poe2db page, cached beside the gold-fee tables (these are HTML on purpose, so the data
    loader's HTML guard does not apply)."""
    path = gamedata.CACHE / f"poe2db-{slug_}.html"
    cached = await run_in_threadpool(gamedata._read_cache, path, max_age, _read_page)
    if cached is not None:
        return cached
    # poe2db's edge answers 503 to a request without a browser's Accept headers.
    r = await gateway.request(
        "GET", POE2DB + slug_, policy="poe2db", headers=PAGE_HEADERS
    )
    r.raise_for_status()
    await finish_write(gamedata._write_cache, path, r.content)
    return r.content.decode("utf-8", "replace")


def stored_grants() -> tuple[list, list]:
    """The last good currencies and grant pages, read back out of the tables (the grants are the
    union over every pool's rows, which is what the pages held)."""
    by_name: dict = {}
    with _refresh_write_lock:
        cur = currencies()
        with db.q() as c:
            rows = c.execute("SELECT data FROM mod_pools").fetchall()
    for r in rows:
        g = json.loads(r["data"]).get("grants") or {}
        for e in [*g.get("essences", []), *g.get("alloys", [])]:
            slot = by_name.setdefault(
                e["name"],
                {"name": e["name"], "kind": e["kind"], "tier": e["tier"], "rows": []},
            )
            for row in e["rows"]:
                if row not in slot["rows"]:
                    slot["rows"].append(row)
    return cur, list(by_name.values())


async def refresh(force: bool = False) -> dict:
    """Fetch the sources and rebuild the tables. Runs on shazam before the seed is published. If
    the export cannot be fetched nothing changes; if only poe2db is unreachable the pools still
    rebuild and the currencies and grants carry over from the last good tables. Either way the
    outcome is in `state`."""
    max_age = 0 if force else 86400
    try:
        raw = {
            f: await gamedata._get(REPOE + f, f"repoe-{f}", max_age)
            for f in REPOE_FILES
        }
        export = Export(
            **{
                k: json.loads(raw[f])
                for k, f in zip(
                    ("mods", "bases", "classes", "augments"), REPOE_FILES, strict=False
                )
            }
        )
    except Exception as exc:
        state["last_error"] = str(exc)
        log.warning("mod pool refresh failed: %s", exc)
        return state
    try:
        stackable = await _page("Stackable_Currency", max_age)
        cur = currencies_from(stackable)
        grants = [
            grant_from(name, await _page(s, max_age))
            for s, name in grant_slugs(stackable)
        ]
        if not cur:
            raise ValueError(
                "the currency list parsed to nothing (page layout changed?)"
            )
        pages_error = None
    except Exception as exc:
        cur, grants = await run_in_threadpool(stored_grants)
        pages_error = str(exc)
        log.warning(
            "mod pool refresh: poe2db unreachable (%s); keeping %d currencies and %d grant pages from the last build",
            exc,
            len(cur),
            len(grants),
        )
    # The bench's 3-to-1 list (route search's reforge steps, `recipes.derived`). Nothing
    # parsed keeps the last good list in kv_ops and fails the run so the cron shows it.
    bench = []
    for slug_ in BENCH_SLUGS:
        try:
            bench = bench_recipes_from(await _page(slug_, max_age))
        except Exception as exc:
            log.warning("bench recipes: poe2db %s unreachable (%s)", slug_, exc)
            continue
        if bench:
            break
    if bench:
        await run_in_threadpool(db.kv_set, "bench_recipes", bench)
    else:
        pages_error = "; ".join(
            filter(
                None,
                [pages_error, "bench recipes: nothing parsed; kept the last good list"],
            )
        )
    pages_error = (
        "; ".join(filter(None, [pages_error, await refresh_tablet_uses(max_age)]))
        or None
    )
    # The radius wording; an unreadable page keeps the last build's.
    try:
        scopes = radius_scopes_from(await _page(RADIUS_PAGE, max_age))
    except Exception as exc:
        scopes = []
        log.warning("radius wording: poe2db unreachable (%s)", exc)
    if not scopes:
        scopes = (await run_in_threadpool(db.kv_get, "mods_meta", {}) or {}).get(
            "radius", []
        )
        pages_error = "; ".join(
            filter(None, [pages_error, "radius wording: nothing parsed; kept the last"])
        )
    derived = derive(export, scopes)
    pages_error = (
        "; ".join(
            filter(None, [pages_error, radius_unmatched(derived.families, scopes)])
        )
        or None
    )
    import hashlib

    source = {f: hashlib.sha256(raw[f]).hexdigest()[:16] for f in REPOE_FILES}
    result = assemble(
        derived,
        export=export,
        currencies=cur,
        grants=grants,
        source=source,
        radius=scopes,
    )
    if not result["pools"] or not derived.families:
        err = f"RePoE derived 0 pools / {len(derived.families)} families; kept the last good tables"
        state["last_error"] = "; ".join(filter(None, [pages_error, err]))
        log.warning("mod pool refresh refused empty build: %s", err)
        return state
    # The exchange's items named the game's way (only after RePoE passes validation so empty bases never wipe meta_catalog).
    pages_error = (
        "; ".join(
            filter(
                None,
                [pages_error, await catalog.refresh(export.bases, max_age=max_age)],
            )
        )
        or None
    )
    await finish_write(_store_refresh, result, pages_error)
    log.info(
        "mod pools rebuilt: %d pools, %d families, %d currencies, %d grant pages",
        len(result["pools"]),
        len(derived.families),
        len(result["currencies"]),
        len([g for g in grants if g]),
    )
    return state


def _store_refresh(result: dict, pages_error: str | None) -> None:
    with _refresh_write_lock:
        store(result)
        state["last_error"] = pages_error


if (
    __name__ == "__main__"
):  # the cron entry inside the backend container: python -m app.modpool [--force]
    logging.basicConfig(level=logging.INFO)
    import sys

    asyncio.run(refresh(force="--force" in sys.argv))
    raise SystemExit(1 if state.get("last_error") else 0)
