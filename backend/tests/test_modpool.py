"""The mod-pool tables (docs/mods-page-design.md → "Moving the tables into the market pipeline").

`app.modpool` turns the RePoE PoE2 export plus poe2db's currency pages into per-item-type pools
that ride the market seed. Everything is derived from the data: which item classes have a pool
and in which mod domain, which currencies open extra pools (the socketables say "Can roll X
modifiers"; the bones and the Genesis Tree key on tags no base carries), which orbs carry a
minimum modifier level, which essences and alloys force which mod. A new patch's data lands in
the tables with no code change.

    DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_modpool.py -q
"""

import gzip
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from app import datapolicy, db, modpool

FIX = Path(__file__).resolve().parent / "fixtures" / "mods"


def _gz(name):
    with gzip.open(FIX / name, "rt", encoding="utf-8") as f:
        return json.load(f)


@pytest.fixture(scope="module")
def export():
    return modpool.Export(
        mods=_gz("mods.json.gz"),
        bases=_gz("base_items.json.gz"),
        classes=_gz("item_classes.json.gz"),
        augments=_gz("augments.min.json.gz"),
    )


@pytest.fixture(scope="module")
def derived(export):
    return modpool.derive(export)


# ------------------------------------------------------------------ text rules
def test_strip_markup_takes_the_printed_side():
    assert modpool.strip_markup("+(5-8) to [Strength|Strength]") == "+(5-8) to Strength"
    assert (
        modpool.strip_markup("Adds (3-4) to (5-8) [Cold] damage to [Attack|Attacks]")
        == "Adds (3-4) to (5-8) Cold damage to Attacks"
    )
    assert modpool.strip_markup("plain") == "plain"


def test_family_text_replaces_every_number_and_range_with_hash():
    assert modpool.family_text("+(10-19) to maximum Life") == "+# to maximum Life"
    assert (
        modpool.family_text("Adds 1 to (2-3) Cold damage to Attacks")
        == "Adds # to # Cold damage to Attacks"
    )
    assert (
        modpool.family_text("(0.5-0.8)% of Damage Leeched as Life")
        == "#% of Damage Leeched as Life"
    )
    assert (
        modpool.family_text("-(15-12)% to Fire Resistance") == "-#% to Fire Resistance"
    )
    assert (
        modpool.family_text("Regenerate (1-2) Life per second\n+(3-4) to maximum Life")
        == "Regenerate # Life per second\n+# to maximum Life"
    )


def test_tier_text_prints_ranges_with_an_en_dash():
    assert modpool.tier_text("+(10-19) to maximum Life") == "+(10–19) to maximum Life"
    assert modpool.tier_text("Adds 1 to (2-3) Cold") == "Adds 1 to (2–3) Cold"


# ------------------------------------------------------------------ pools
def test_pools_one_per_spawn_tag_set_per_class_named_as_poe2db_does(derived):
    by_class = {}
    for p in derived.pools:
        by_class.setdefault(p["class"], []).append(p)
    assert len(by_class["Rings"]) == 1 and by_class["Rings"][0]["id"] == "ring"
    assert len(by_class["Amulets"]) == 1
    gloves = sorted(p["name"] for p in by_class["Gloves"])
    for v in ["Str", "Dex", "Int", "Str/Dex", "Str/Int", "Dex/Int", "Str/Dex/Int"]:
        assert f"Gloves · {v}" in gloves
    assert "Gloves" not in gloves, "the attribute-less golden base is not a pool"
    wands = {p["name"]: p for p in by_class["Wands"]}
    assert "Wands" in wands and "Siphoning Wand" in wands["Wands"]["keywords"], (
        "the plain variant keeps the class name"
    )
    assert any(
        n.startswith("Wands · ") and "Bone Wand" in p["keywords"]
        for n, p in wands.items()
    )
    assert sorted(p["name"] for p in by_class["Jewels"]) == [
        "Jewels · Diamond",
        "Jewels · Emerald",
        "Jewels · Ruby",
        "Jewels · Sapphire",
        "Jewels · Time-Lost Diamond",
        "Jewels · Time-Lost Emerald",
        "Jewels · Time-Lost Ruby",
        "Jewels · Time-Lost Sapphire",
    ]
    assert {p["name"] for p in by_class["Waystones"]} == {
        "Waystones · T1–5",
        "Waystones · T6–10",
        "Waystones · T11–15",
        "Waystones · T16",
    }
    assert len(by_class["Tablet"]) == 8 and any(
        p["name"] == "Tablet · Breach" for p in by_class["Tablet"]
    )
    assert sorted(p["name"] for p in by_class["Relics"]) == [
        "Relics · Amphora, Tapestry",
        "Relics · Coffer, Incense, Vase",
        "Relics · Seal, Urn",
    ]
    assert len(by_class["Life Flasks"]) == 1
    assert all(" Staff" not in p["name"] for p in by_class.get("Staves", [])), (
        "a lone base drops the class word: Staves · Reaping"
    )
    assert "Sanctified Relics" not in by_class, "no mod keys on a sanctified relic"
    assert "Fishing Rods" not in by_class, (
        "a class nothing rolls on is not a pool: no allowlist"
    )
    ids = [p["id"] for p in derived.pools]
    assert len(set(ids)) == len(ids)
    for p in derived.pools:
        assert (
            p["id"]
            and p["name"]
            and p["class"]
            and p["domain"]
            and p["tags"]
            and p["keywords"]
        ), p


def test_pool_domains_are_derived_from_where_the_bases_tags_reach(derived):
    domains = {p["class"]: p["domain"] for p in derived.pools}
    assert domains["Rings"] == "item" and domains["Wands"] == "item"
    assert domains["Jewels"] == "misc"
    assert domains["Life Flasks"] == "flask"
    assert domains["Relics"] == "sanctum_relic"
    assert domains["Waystones"] == "area"
    assert domains["Tablet"] == "tablet"
    assert domains["Expedition Logbooks"] == "expedition_relic"
    logbook = next(p for p in derived.pools if p["class"] == "Expedition Logbooks")
    assert "expedition_atoll_remnant_logbook" in logbook["tags"], (
        "a logbook rolls its areas' mods: its tags are its domain's"
    )


# ------------------------------------------------------------------ families
def test_families_cover_every_pool_domain_the_corruption_upgrades_and_the_keyed_desecrations(
    derived,
):
    fam = derived.families
    affixes = {f["affix"] for f in fam}
    assert affixes == {"prefix", "suffix", "corrupted", "enchant"}
    assert any(
        f["domain"] == d
        for d in [
            "misc",
            "flask",
            "area",
            "tablet",
            "sanctum_relic",
            "expedition_relic",
        ]
        for f in fam
    )
    enchant = [f for f in fam if f["affix"] == "enchant"]
    assert enchant and all(
        t["id"].startswith("CorruptionUpgrade") for f in enchant for t in f["tiers"]
    )
    assert not any("upgraded_corruption_mod" in f["tags"] for f in fam), (
        "a bookkeeping tag is never a chip"
    )
    ids = [f["id"] for f in fam]
    assert len(set(ids)) == len(ids)
    for f in fam:
        assert "[" not in f["text"] and "|" not in f["text"], f["text"]
        assert f["tiers"] and all(
            t["text"] and isinstance(t["ilvl"], int) and t["weights"]
            for t in f["tiers"]
        ), f["id"]
        levels = [t["ilvl"] for t in f["tiers"]]
        assert levels == sorted(levels, reverse=True), f["id"]
    assert not any(
        t["id"] in ("BeltFlaskLifeRecoveryRateEssence1", "HandWrapsStrength1")
        for f in fam
        for t in f["tiers"]
    ), "zero-weight mods never roll"


def test_the_ring_life_family_matches_poe2db(derived):
    ring = next(p for p in derived.pools if p["id"] == "ring")
    built = modpool.build_pool(ring, derived.families, derived.sections)
    base = built["sections"][0]
    life = next(f for f in base["prefix"] if f["text"] == "+# to maximum Life")
    assert [(t["tier"], t["name"], t["ilvl"]) for t in life["tiers"]] == [
        (1, "Virile", 54),
        (2, "Rotund", 46),
        (3, "Robust", 38),
        (4, "Stout", 33),
        (5, "Stalwart", 24),
        (6, "Sanguine", 16),
        (7, "Healthy", 6),
        (8, "Hale", 1),
    ]
    assert life["tiers"][0]["text"] == "+(100–119) to maximum Life"
    assert "weights" not in life["tiers"][0], "the client never sees spawn weights"
    assert life["tags"] == ["life"]
    assert (
        next(f for f in base["prefix"] if f["text"] == "+# to maximum Mana")[
            "tiers"
        ].__len__()
        == 12
    )


# ------------------------------------------------------------------ derived pool section tests
def test_sections_are_derived_from_the_data_not_listed(derived):
    secs = {s["id"]: s for s in derived.sections}
    assert derived.sections[0]["id"] == "base"
    # The socketables say which pool they open: "Can roll Destruction modifiers" → tag destruction.
    assert secs["destruction"]["title"] == "Thrud's Might"
    assert secs["destruction"]["keys"] == ["destruction"]
    assert (
        "Wands" in secs["destruction"]["classes"]
        and "Bows" in secs["destruction"]["classes"]
        and "Gloves" not in secs["destruction"]["classes"]
    )
    assert secs["marksman"]["title"] == "Kolr's Hunt" and secs["marksman"][
        "classes"
    ] == ["Gloves"]
    # The bones and the Genesis Tree key on tags no base carries; their mods carry the base tags.
    # The bones' lords (unveiled at the Well of Souls) are ONE section, the lords as tags in it
    # (poe2db: one "Desecrated Modifiers" group; owner 2026-09-25). The Altered Collarbone's
    # otherworldly mods share the domain but are never unveiled: their own section (poe2db:
    # "Otherworldly"; owner 2026-09-28). Item-domain keys stay their own section.
    assert secs["desecrated"]["keys"] == ["amanamu_mod", "kurgal_mod", "ulaman_mod"]
    assert (
        secs["desecrated"]["title"] == "Desecrated"
        and secs["desecrated"]["classes"] is None
    )
    assert (
        secs["breach_desecration"]["keys"] == ["breach_desecration"]
        and secs["breach_desecration"]["domain"] == "desecrated"
    )
    assert (
        secs["breach_desecration"]["title"] == "Breach Desecration"
        and not secs["breach_desecration"]["floored"]
    )
    assert secs["breach_desecration"]["classes"] == ["Amulets", "Belts", "Rings"], (
        "the Altered Collarbone's targets, from the tags its mods name"
    )
    assert not any(k in secs for k in ["ulaman_mod", "amanamu_mod", "kurgal_mod"])
    # No currency names the Genesis Tree's pools; its mods scope them (each zero-weights the other
    # class): Rings and Belts, as poe2db lists them (not Amulets, weapons or armour).
    for k in ["genesis_tree_caster", "genesis_tree_minion"]:
        assert (
            k in secs
            and secs[k]["classes"] == ["Belts", "Rings"]
            and secs[k]["keys"] == [k]
        ), k
    assert secs["genesis_tree_caster"]["title"] == "Genesis Tree Caster"
    # A key with no base tag and no carrier (Kulemak, Watcher) would show on every item: not a section.
    assert "kulemak_abyss_prefix" not in secs and "watcher_abyss_suffix" not in secs
    assert secs["corrupted"]["affixes"] == ["corrupted"] and secs["enchant"][
        "affixes"
    ] == ["enchant"]
    # The orb's minimum modifier level applies where regular orbs roll: item-domain prefix/suffix pools.
    assert secs["base"]["floored"] and secs["destruction"]["floored"]
    assert (
        not secs["desecrated"]["floored"]
        and not secs["corrupted"]["floored"]
        and not secs["enchant"]["floored"]
    )


def test_build_pool_gives_each_item_type_only_the_sections_with_something_in_them(
    derived,
):
    pools = {p["id"]: p for p in derived.pools}
    ring = modpool.build_pool(pools["ring"], derived.families, derived.sections)
    ids = [s["id"] for s in ring["sections"]]
    assert (
        ids[0] == "base"
        and "desecrated" in ids
        and "corrupted" in ids
        and "enchant" in ids
        and "destruction" not in ids
    )
    assert "kurgal_mod" not in ids and "breach_desecration" in ids
    breach = next(s for s in ring["sections"] if s["id"] == "breach_desecration")
    assert len(breach["prefix"] + breach["suffix"]) == 16, (
        "poe2db Rings: Otherworldly /16"
    )
    assert not any(
        "breach_desecration" in f["tags"] for f in breach["prefix"] + breach["suffix"]
    ), "the key titles the section"
    assert not any(
        set(f["tags"]) & {"amanamu_mod", "kurgal_mod", "ulaman_mod"}
        for f in breach["prefix"] + breach["suffix"]
    ), (
        "a lord's tag never rides into the otherworldly pool on a family that also holds a lord's tier"
    )
    # In the merged section each family says which lord (key) rolls it, and the lords are chips.
    des = next(s for s in ring["sections"] if s["id"] == "desecrated")

    # One family can hold a lord's tier and an otherworldly tier (same group and text): each section
    # shows only its own currency's tiers.
    def tiers_of(sec):
        return {
            (f["id"], t["name"], t["ilvl"])
            for f in sec["prefix"] + sec["suffix"]
            for t in f["tiers"]
        }

    assert not (tiers_of(des) & tiers_of(breach)), "no tier is in both pools"
    exp = next(
        f for f in breach["suffix"] if f["id"] == "suffix:ExposureEffect@desecrated"
    )
    assert [t["name"] for t in exp["tiers"]] and not any(
        "Kurgal" in t["name"] for t in exp["tiers"]
    )
    keyed = [
        f
        for f in des["prefix"] + des["suffix"]
        if set(f["tags"]) & {"amanamu_mod", "kurgal_mod", "ulaman_mod"}
    ]
    assert keyed and len(keyed) == len(des["prefix"] + des["suffix"]), (
        "every desecrated family carries its key"
    )
    assert all(len(f["tags"]) == len(set(f["tags"])) for f in keyed), (
        "a bone the mod already carries is not added twice"
    )
    chips = {t["id"]: t for t in ring["tags"]}
    assert chips["amanamu_mod"]["label"] == "Amanamu"
    assert all(
        set(f["tags"][:1]) & {"amanamu_mod", "kurgal_mod", "ulaman_mod"} for f in keyed
    ), "the bone leads the row's tags: the two the row shows include it"
    order = [t["id"] for t in ring["tags"]]
    assert order.index("life") < order.index("amanamu_mod"), (
        "the base pool's tags lead the row; the bones follow"
    )
    assert order[0] == "elemental" and order.index("attack") < order.index("evasion"), (
        "within a group the commoner tag first"
    )
    assert "genesis_tree_caster" not in chips, (
        "a single-key section is titled by its key; no chip repeats it"
    )
    amulet = modpool.build_pool(pools["amulet"], derived.families, derived.sections)
    assert not {"genesis_tree_caster", "genesis_tree_minion"} & {
        s["id"] for s in amulet["sections"]
    }, "poe2db Amulets: no Genesis Tree"
    wand = modpool.build_pool(pools["wand"], derived.families, derived.sections)
    wids = [s["id"] for s in wand["sections"]]
    assert "destruction" in wids and "marksman" not in wids
    assert all(
        k in ring["sections"][0] for k in ("prefix", "suffix")
    ) and "prefix" not in next(s for s in ring["sections"] if s["id"] == "corrupted")
    assert ring["tags"] and all(set(t) == {"id", "label"} for t in ring["tags"]), (
        "a chip is an id and a label; counts stay here"
    )
    assert not any(
        t["id"] in ("resource", "drop", "elemental_damage") for t in ring["tags"]
    ), "compound and bookkeeping tags are not chips"
    # A Preserved Cranium desecrates a jewel, a Preserved Vertebrae a waystone: their mods key on the
    # base's own tags, no lord, and land in the Desecrated section (poe2db Ruby: Desecrated /32).
    jewel = modpool.build_pool(pools["jewel_ruby"], derived.families, derived.sections)
    assert [s["id"] for s in jewel["sections"]] == [
        "base",
        "desecrated",
        "corrupted",
        "enchant",
    ]  # its own corruptions (owner 2026-10-12)
    assert jewel["sections"][0]["prefix"] or jewel["sections"][0]["suffix"]
    jdes = jewel["sections"][1]
    assert len(jdes["prefix"] + jdes["suffix"]) == 32
    assert not any(
        set(f["tags"]) & {"amanamu_mod", "kurgal_mod", "ulaman_mod"}
        for f in jdes["prefix"] + jdes["suffix"]
    )
    lost = modpool.build_pool(
        pools["jewel_time_lost_ruby"], derived.families, derived.sections
    )
    assert (
        len(
            next(s for s in lost["sections"] if s["id"] == "desecrated")["prefix"]
            + next(s for s in lost["sections"] if s["id"] == "desecrated")["suffix"]
        )
        == 12
    ), "radius jewel mods"
    way = modpool.build_pool(pools["map_t16"], derived.families, derived.sections)
    wdes = next(s for s in way["sections"] if s["id"] == "desecrated")
    assert len(wdes["prefix"] + wdes["suffix"]) == 17
    assert "breach_desecration" not in [
        s["id"] for s in jewel["sections"] + way["sections"]
    ]


def test_build_pool_never_repeats_a_section_title_as_a_tag_and_needs_no_base_section(
    derived,
):
    """A key that titles its section is not a tag in it, whether or not the export already marks the
    mod with it; and the chip row is built from whatever sections there are, not from the first."""
    pools = {p["id"]: p for p in derived.pools}
    caster = next(s for s in derived.sections if s["id"] == "genesis_tree_caster")
    whole = modpool.build_pool(pools["ring"], derived.families, derived.sections)
    shown = next(s for s in whole["sections"] if s["id"] == "genesis_tree_caster")
    fam = next(
        f
        for f in derived.families
        if f["id"] == (shown["prefix"] + shown["suffix"])[0]["id"]
    )
    marked = [
        {**f, "tags": ["genesis_tree_caster"] + list(f["tags"])} if f is fam else f
        for f in derived.families
    ]
    built = modpool.build_pool(pools["ring"], marked, [caster])
    assert [s["id"] for s in built["sections"]] == ["genesis_tree_caster"]
    rows = built["sections"][0]["prefix"] + built["sections"][0]["suffix"]
    row = next(r for r in rows if r["id"] == fam["id"])
    assert row["tags"] == list(fam["tags"]), (
        "the section's own key is its title, never its tag"
    )
    assert built["tags"] and "genesis_tree_caster" not in {
        t["id"] for t in built["tags"]
    }


# ------------------------------------------------------------------ poe2db pages
def test_currencies_from_the_stackable_list_every_item_with_a_level_rule():
    rows = modpool.currencies_from((FIX / "stackable.html").read_text())
    by = {r["name"]: r for r in rows}
    assert by["Greater Exalted Orb"] == {
        "id": "greater-exalted-orb",
        "name": "Greater Exalted Orb",
        "floor": 35,
        "cap": None,
    }
    assert by["Perfect Orb of Augmentation"]["floor"] == 70
    assert by["Gnawed Jawbone"] == {
        "id": "gnawed-jawbone",
        "name": "Gnawed Jawbone",
        "floor": 0,
        "cap": 64,
    }
    assert by["Ancient Rib"]["floor"] == 40
    assert "Exalted Orb" not in by and "Essence of the Body" not in by, (
        "no level rule, no row"
    )


def test_grant_pages_are_found_from_the_list_and_parsed_from_their_table():
    slugs = modpool.grant_slugs((FIX / "stackable.html").read_text())
    assert ("Essence_of_the_Body", "Essence of the Body") in slugs and (
        "Runic_Alloy",
        "Runic Alloy",
    ) in slugs
    assert not any(s[1] == "Greater Exalted Orb" for s in slugs)
    ess = modpool.grant_from(
        "Greater Essence of the Body", (FIX / "essence-greater-body.html").read_text()
    )
    assert ess is not None
    assert ess["kind"] == "essence" and ess["tier"] == 2
    assert {
        "class": "Body Armours",
        "text": "+(100–119) to maximum Life",
        "affix": "prefix",
        "level": 43,
    } in ess["rows"]
    assert {
        "class": "Amulets",
        "text": "+(85–99) to maximum Life",
        "affix": "prefix",
        "level": 36,
    } in ess["rows"]
    alloy = modpool.grant_from("Runic Alloy", (FIX / "alloy-runic.html").read_text())
    assert alloy is not None
    assert alloy["kind"] == "alloy" and alloy["tier"] == 1
    assert {
        "class": "Rings",
        "text": "+(37–49) to maximum Runic Ward",
        "affix": "prefix",
        "level": 10,
    } in alloy["rows"]
    assert (
        modpool.grant_from("Exalted Orb", "<html><body>no table</body></html>") is None
    )


def test_socketable_targets_resolve_to_class_names(export):
    plural = modpool.plural_index(export.classes)
    assert modpool.classes_of(["Helmets"], plural, export) == ["Helmets"]
    assert modpool.classes_of("Wand or Staff", plural, export) == ["Wands", "Staves"]
    assert modpool.classes_of("Quarterstaff or Spear", plural, export) == [
        "Quarterstaves",
        "Spears",
    ]
    assert modpool.singulars("Foci") == ["Focus"] and "Staff" in modpool.singulars(
        "Staves"
    )
    assert "Bows" in modpool.classes_of(
        "[MartialWeapon|Martial Weapon]", plural, export
    )
    assert "Wands" not in modpool.classes_of(
        "[MartialWeapon|Martial Weapon]", plural, export
    )
    assert "Wands" in modpool.classes_of("[CasterWeapon|Caster Weapon]", plural, export)
    assert "Body Armours" in modpool.classes_of("Armour", plural, export)
    assert modpool.classes_of("Nonsense here", plural, export) == [], (
        "an unknown phrase is dropped, never a crash"
    )


# ------------------------------------------------------------------ storage and reads
def test_store_then_read_back_through_the_query_layer(export, derived):
    pages = {
        "Greater Essence of the Body": (FIX / "essence-greater-body.html").read_text(),
        "Runic Alloy": (FIX / "alloy-runic.html").read_text(),
    }
    result = modpool.assemble(
        derived,
        export=export,
        currencies=modpool.currencies_from((FIX / "stackable.html").read_text()),
        grants=[modpool.grant_from(n, h) for n, h in pages.items()],
        source={"repoe": "abc", "patch": "0.3.x"},
    )
    modpool.store(result)
    pools = modpool.pools()
    assert any(p["id"] == "ring" for p in pools) and all(
        "sections" not in p for p in pools
    )
    ring = modpool.pool("ring")
    assert ring is not None
    assert ring["sections"][0]["id"] == "base" and ring["tags"]
    assert any(g["name"] == "Runic Alloy" for g in ring["grants"]["alloys"])
    assert not any(
        g["name"] == "Greater Essence of the Body" for g in ring["grants"]["essences"]
    ), "the Body essence names no ring"
    amulet = modpool.pool("amulet")
    assert amulet is not None
    assert any(
        g["name"] == "Greater Essence of the Body" for g in amulet["grants"]["essences"]
    )
    assert all(
        r["class"] == "Amulets" for g in amulet["grants"]["essences"] for r in g["rows"]
    )
    wand = modpool.pool("wand")
    assert wand is not None
    assert any(a["name"] == "Adept Rune" for a in wand["grants"]["augments"])
    assert modpool.pool("nope") is None
    cur = modpool.currencies()
    assert any(c["name"] == "Greater Exalted Orb" and c["floor"] == 35 for c in cur)
    assert db.kv_get("mods_meta")["source"]["patch"] == "0.3.x"


def test_stored_grants_read_the_last_good_currencies_and_pages_back(export, derived):
    pages = {
        "Greater Essence of the Body": (FIX / "essence-greater-body.html").read_text(),
        "Runic Alloy": (FIX / "alloy-runic.html").read_text(),
    }
    result = modpool.assemble(
        derived,
        export=export,
        currencies=modpool.currencies_from((FIX / "stackable.html").read_text()),
        grants=[modpool.grant_from(n, h) for n, h in pages.items()],
        source={},
    )
    modpool.store(result)
    cur, grants = modpool.stored_grants()
    assert any(c["name"] == "Greater Exalted Orb" for c in cur)
    names = {g["name"]: g for g in grants}
    assert set(names) == {"Greater Essence of the Body", "Runic Alloy"}
    body = names["Greater Essence of the Body"]
    assert body["kind"] == "essence" and body["tier"] == 2
    assert {
        "class": "Body Armours",
        "text": "+(100–119) to maximum Life",
        "affix": "prefix",
        "level": 43,
    } in body["rows"]
    assert {
        "class": "Amulets",
        "text": "+(85–99) to maximum Life",
        "affix": "prefix",
        "level": 36,
    } in body["rows"]
    # A rebuild with those carried-over grants gives the same pools back.
    again = modpool.assemble(
        derived, export=export, currencies=cur, grants=grants, source={}
    )
    assert {p["id"]: p["data"]["grants"] for p in again["pools"]} == {
        p["id"]: p["data"]["grants"] for p in result["pools"]
    }


def test_the_tables_ride_the_seed():
    for t in ("mod_pools", "mod_currencies"):
        assert t in datapolicy.SEED_TABLES
        assert f"CREATE TABLE IF NOT EXISTS {t}" in db.MARKET_SCHEMA


def _priced_graph(values, edges):
    """A real Graph: the given digest edges (a, b, rate b per a, units of a per hour) and value table."""
    from app.arbitrage import Edge, Graph

    g = Graph(
        {
            "reference": "exalted",
            "league": "L",
            "gold_value_per_1k": 0.0,
            "max_steps": 3,
            "filters": {},
        }
    )
    for a, b, rate, vol in edges:
        g.add(
            Edge(
                a,
                b,
                "digest",
                rate,
                [{"rate": rate, "stock": 1_000_000}],
                age_s=0.0,
                vol_in_per_h=vol,
                meta={"inactive": False, "quoted_rate": rate},
            )
        )
    g.values = lambda: dict(values)
    return g


@pytest.fixture
def ring_grants(export, derived, monkeypatch):
    from app.currencies import registry

    pages = {"Runic Alloy": (FIX / "alloy-runic.html").read_text()}
    modpool.store(
        modpool.assemble(
            derived,
            export=export,
            currencies=[],
            grants=[modpool.grant_from(n, h) for n, h in pages.items()],
            source={},
        )
    )
    monkeypatch.setattr(
        registry, "by_id", dict(registry.by_id)
    )  # the links below die with the test
    monkeypatch.setattr(registry, "meta_to_trade", dict(registry.meta_to_trade))
    registry._link("Metadata/Items/Currency/RunicAlloyTest", "runic-alloy")
    registry._link("Metadata/Items/Currency/AdeptRuneTest", "adept-rune")


def test_a_cost_is_shown_in_the_market_that_trades_the_grant_at_that_markets_rate(
    ring_grants, monkeypatch
):
    """The volume rule (CLAUDE.md): a grant's cost is shown in its highest-volume counterpart it is
    (owner 2026-10-08: the busiest market, the view shows the readable side), at THAT market's rate — never its reference value divided by the
    counterpart's. The reference value rides along only for the display's approximation."""
    from app import arbitrage

    values = {
        "exalted": 1.0,
        "divine": 500.0,
        "runic-alloy": 49.11,
        "adept-rune": 1005.0,
    }
    g = _priced_graph(
        values,
        [
            ("divine", "exalted", 500.0, 1_000),
            ("exalted", "divine", 1 / 500.0, 500_000),
            ("runic-alloy", "divine", 0.1, 40),
            (
                "runic-alloy",
                "exalted",
                48.0,
                10,
            ),  # divine busiest: 0.1 of one (the view draws "10 per Divine")
            ("adept-rune", "divine", 2.1, 30),
            ("adept-rune", "exalted", 990.0, 1),  # the rune's market is divine
        ],
    )
    monkeypatch.setattr(arbitrage, "cached_graph", lambda *a, **k: g)
    out = modpool.prices("ring")
    assert out is not None
    assert out["reference"] == "exalted"
    assert out["prices"] == {
        "Runic Alloy": {"price": 0.1, "cur": "divine", "value_ref": 49.11},
        "Adept Rune": {"price": 2.1, "cur": "divine", "value_ref": 1005.0},
    }
    wand_prices = modpool.prices("wand")
    assert wand_prices is not None
    assert wand_prices["prices"] == {
        "Adept Rune": {"price": 2.1, "cur": "divine", "value_ref": 1005.0}
    }, "a pool prices its own grants only"
    assert modpool.prices("nope") is None
    from fastapi.testclient import TestClient

    from app import main

    r = TestClient(main.app).get("/api/mods/pool/wand/prices")
    assert r.status_code == 200 and r.json()["prices"]["Adept Rune"]["cur"] == "divine"
    assert TestClient(main.app).get("/api/mods/pool/nope/prices").status_code == 404


def test_a_cost_with_no_market_in_its_currency_stays_in_the_reference_at_its_value(
    ring_grants, monkeypatch
):
    """Worth past a divine but no divine market: showing it in divine would be a conversion through
    ex. It stays in the reference, at the value table's number. A grant nothing prices is absent."""
    from app import arbitrage

    g = _priced_graph(
        {"exalted": 1.0, "divine": 500.0, "adept-rune": 1005.0},
        [
            ("divine", "exalted", 500.0, 1_000),
            ("exalted", "divine", 1 / 500.0, 500_000),
        ],
    )
    monkeypatch.setattr(arbitrage, "cached_graph", lambda *a, **k: g)
    ring_prices = modpool.prices("ring")
    assert ring_prices is not None
    assert ring_prices["prices"] == {
        "Adept Rune": {"price": 1005.0, "cur": "exalted", "value_ref": 1005.0}
    }


def test_derive_builds_the_families_and_the_pools_once(export, monkeypatch):
    """families_from and pools_from each scan every mod against every class; derive() computes
    each once and hands them on (it ran families_from three times and pools_from twice)."""
    calls = {"families_from": 0, "pools_from": 0}
    for name in calls:
        real = getattr(modpool, name)

        def counted(*a, _real=real, _name=name, **k):
            calls[_name] += 1
            return _real(*a, **k)

        monkeypatch.setattr(modpool, name, counted)
    modpool.derive(export)
    assert calls == {"families_from": 1, "pools_from": 1}, calls


def test_a_desktop_install_never_rebuilds_its_mod_tables(monkeypatch, tmp_path):
    """Desktop installs read the mod tables their seed carries; only shazam builds them
    (`python -m app.modpool --force` in the publisher). A backend with a seed bundled is a desktop
    install, so POST /api/mods/refresh refuses there and never scrapes or overwrites the tables."""
    from fastapi.testclient import TestClient

    from app import db, main

    ran = []

    async def fake_refresh(force=False):
        ran.append(force)
        return {"pools": 1}

    monkeypatch.setattr(modpool, "refresh", fake_refresh)
    seed = tmp_path / "market-seed.sqlite.gz"
    seed.write_bytes(b"x")
    monkeypatch.setattr(db, "MARKET_SEED_PATH", seed)
    r = TestClient(main.app).post("/api/mods/refresh")
    assert r.status_code == 403 and ran == []
    monkeypatch.setattr(
        db, "MARKET_SEED_PATH", None
    )  # the server, or a dev backend with no seed
    r = TestClient(main.app).post("/api/mods/refresh")
    assert r.status_code == 200 and ran == [True]


def test_a_socketables_whole_pool_applies_to_every_item_it_can_be_set_into(derived):
    """Owner, 2026-10-12: a socketable that opens a mod pool opens all of it on any item it fits,
    whatever the base (poe2db: every body armour lists the 21 soul tiers, every weapon the 9 of Thrud's Might)."""
    pools = {p["id"]: p for p in derived.pools}

    def count(pid, sid):
        return sum(
            len(f["tiers"])
            for s in modpool.build_pool(pools[pid], derived.families, derived.sections)[
                "sections"
            ]
            if s["id"] == sid
            for a in ("prefix", "suffix")
            for f in s[a]
        )

    assert {count(p, "soul") for p in pools if p.startswith("body_armour")} == {21}
    str_soul = next(
        s
        for s in modpool.build_pool(
            pools["body_armour_str"], derived.families, derived.sections
        )["sections"]
        if s["id"] == "soul"
    )
    assert any(
        "Evasion" in t["text"] and "Energy Shield" in t["text"]
        for f in str_soul["prefix"]
        for t in f["tiers"]
    ), "a pure-armour chest lists the evasion and energy shield tier too"
    for pid in ("claw", "dagger", "flail", "crossbow", "wand", "bow"):
        assert count(pid, "destruction") == 9, pid
    # A pool no socketable carries (the Genesis Tree, the bones) still follows the item's own tags.
    assert count("ring", "genesis_tree_caster") and not count(
        "amulet", "genesis_tree_caster"
    )


def test_jewels_and_relics_show_their_corruption_modifiers(derived):
    """Owner, 2026-10-12, measured against poe2db: a jewel lists its 11 corruption modifiers and the 7
    upgrades of them; a relic its one. A pool with no corruption of its own (tablets, waystones) shows neither."""
    pools = {p["id"]: p for p in derived.pools}

    def built(pid):
        return {
            s["id"]: s
            for s in modpool.build_pool(pools[pid], derived.families, derived.sections)[
                "sections"
            ]
        }

    for pid in (
        "jewel_ruby",
        "jewel_emerald",
        "jewel_sapphire",
        "jewel_diamond",
        "jewel_time_lost_ruby",
    ):
        b = built(pid)
        assert list(b)[:2] == ["base", "desecrated"] and list(b)[-2:] == [
            "corrupted",
            "enchant",
        ], pid
        texts = sorted(
            t["text"] for f in b["corrupted"]["corrupted"] for t in f["tiers"]
        )
        assert (
            len(texts) == 11
            and "+(4–6) to Strength" in texts
            and "Immune to Maim" in texts
            and "+(3–7)% to Chaos Resistance" in texts
        ), pid
        up = sorted(t["text"] for f in b["enchant"]["enchant"] for t in f["tiers"])
        assert up == sorted(
            [
                "+(14–16) to Strength",
                "+(14–16) to Dexterity",
                "+(14–16) to Intelligence",
                "+(15–20)% to Fire Resistance",
                "+(15–20)% to Cold Resistance",
                "+(15–20)% to Lightning Resistance",
                "+(10–13)% to Chaos Resistance",
            ]
        ), pid
        assert b["corrupted"]["title"] == "Corrupted" and not b["corrupted"]["floored"]
    for pid in (
        "relic_seal_urn",
        "relic_amphora_tapestry",
        "relic_coffer_incense_vase",
    ):
        b = built(pid)
        assert [t["text"] for f in b["corrupted"]["corrupted"] for t in f["tiers"]] == [
            "(8–10)% increased Honour restored"
        ], pid
        assert "enchant" not in b, (
            "an upgrade needs a corruption of the same family to upgrade"
        )
    for pid in ("toweraugmentation_abyss", "map_t16", "lifeflask"):
        assert not {"corrupted", "enchant"} & set(built(pid)), pid
    # Gear is unchanged: its own corruption families only.
    ring = built("ring")
    assert len(ring["corrupted"]["corrupted"]) == 12 and not any(
        "Immune to Maim" in f["text"] for f in ring["corrupted"]["corrupted"]
    )


def test_refresh_refuses_to_wipe_mod_pools_when_repoe_derives_nothing(
    export, derived, monkeypatch
):
    """A transient empty RePoE export must never wipe mod_pools to 0 rows (shazam incident 2026-11-18)."""
    import asyncio

    from app import catalog, gamedata

    good = modpool.assemble(
        derived,
        export=export,
        currencies=modpool.currencies_from((FIX / "stackable.html").read_text()),
        grants=[],
        source={"repoe": "good"},
    )
    modpool.store(good)
    before = len(modpool.pools())
    assert before > 0

    async def empty_repoe(url, cache_name, max_age):
        return b"{}"

    async def fake_page(slug, max_age):
        if slug == "Stackable_Currency":
            return (FIX / "stackable.html").read_text()
        if slug == "Reforging_Bench":
            return "Used in Three to One Reforge<table><thead><tr><th>From</th><th>To</th></tr></thead><tbody><tr><td>A x3</td><td>B x1</td></tr></tbody></table>"
        return "<html></html>"

    async def ok_none(*a, **k):
        return None

    catalog_calls = {"n": 0}

    async def track_catalog(*a, **k):
        catalog_calls["n"] += 1

    monkeypatch.setattr(gamedata, "_get", empty_repoe)
    monkeypatch.setattr(modpool, "_page", fake_page)
    monkeypatch.setattr(modpool, "grant_slugs", lambda _: [])
    monkeypatch.setattr(modpool, "refresh_tablet_uses", ok_none)
    monkeypatch.setattr(catalog, "refresh", track_catalog)

    st = asyncio.run(modpool.refresh(force=True))
    assert len(modpool.pools()) == before, (
        "last good mod_pools must survive an empty RePoE build"
    )
    assert catalog_calls["n"] == 0, (
        "catalog.refresh must not run with an empty RePoE base_items export"
    )
    assert st.get("last_error") and "0 pools" in st["last_error"]


# ------------------------------------------------------------------ PoE2 1.0 shield split & weapon classes
def _split_shield_export(export: modpool.Export) -> modpool.Export:
    """Clone the fixture export with Shield bases split into TowerShield, CrestShield, and
    RoundShield (keeping the legacy Shield class entry with 0 released bases, plus HiddenItem
    and FishingRod)."""
    classes = dict(export.classes)
    for cid, name in (
        ("TowerShield", "Tower Shields"),
        ("CrestShield", "Crest Shields"),
        ("RoundShield", "Round Shields"),
    ):
        classes[cid] = {
            "category": "[Shield]",
            "category_id": cid,
            "name": name,
            "influence_tags": None,
        }
    bases = {}
    for bid, b in export.bases.items():
        if b.get("item_class") == "Shield" and b.get("release_state") == "released":
            tags = set(b.get("tags") or [])
            if "str_shield" in tags:
                new_cid = "TowerShield"
            elif "str_int_shield" in tags:
                new_cid = "CrestShield"
            elif "str_dex_shield" in tags:
                new_cid = "RoundShield"
            else:
                new_cid = "TowerShield"
            bases[bid] = {**b, "item_class": new_cid}
        else:
            bases[bid] = b
    return modpool.Export(
        mods=export.mods,
        bases=bases,
        classes=classes,
        augments=export.augments,
    )


def test_split_shields_derive_three_shield_pools_plus_bucklers(export):
    split = _split_shield_export(export)
    d = modpool.derive(split)
    by_class = {}
    for p in d.pools:
        by_class.setdefault(p["class"], []).append(p)
    assert "Shields" not in by_class
    assert "Hidden Items" not in by_class
    assert "Fishing Rods" not in by_class
    for cls, expected_name in (
        ("Tower Shields", "Tower Shields · Str"),
        ("Crest Shields", "Crest Shields · Str/Int"),
        ("Round Shields", "Round Shields · Str/Dex"),
    ):
        assert cls in by_class and len(by_class[cls]) == 1, cls
        pool = by_class[cls][0]
        assert pool["name"] == expected_name
        built = modpool.build_pool(pool, d.families, d.sections)
        base = built["sections"][0]
        assert base["prefix"] and base["suffix"], cls
    assert "Bucklers" in by_class
    assert "Bucklers · Dex" in {p["name"] for p in by_class["Bucklers"]}
    for pool in by_class["Bucklers"]:
        built = modpool.build_pool(pool, d.families, d.sections)
        assert built["sections"][0]["prefix"] and built["sections"][0]["suffix"]


def test_classes_of_resolves_shield_group_after_split_without_hidden_items(export):
    split = _split_shield_export(export)
    plural = modpool.plural_index(split.classes)
    expected = {"Tower Shields", "Crest Shields", "Round Shields", "Bucklers"}
    for target in ("Shield", "Shields", "[Shield|Shield]", ["Shields"]):
        resolved = modpool.classes_of(target, plural, split)
        assert set(resolved) == expected, (target, resolved)
        assert len(resolved) == len(expected), (target, resolved)
        assert "Hidden Items" not in resolved
        assert "Shields" not in resolved
    armour = modpool.classes_of("Armour", plural, split)
    assert expected.issubset(armour)
    assert "Hidden Items" not in armour
    assert modpool.classes_of("Default", plural, split) == [], (
        "generic bookkeeping tags must never expand via by_tag"
    )


def test_classes_of_preserves_pre_1_0_shield_vs_buckler_separation(export):
    ctags = modpool._class_tags(export)
    assert "HiddenItem" not in ctags
    assert "FishingRod" not in ctags
    plural = modpool.plural_index(export.classes)
    assert modpool.classes_of("Shield", plural, export) == ["Shields"]
    assert modpool.classes_of("Shields", plural, export) == ["Shields"]
    assert modpool.classes_of(["Shields"], plural, export) == ["Shields"]
    assert modpool.classes_of("Buckler", plural, export) == ["Bucklers"]
    assert modpool.classes_of("Bucklers", plural, export) == ["Bucklers"]


def test_assemble_maps_shield_essence_grants_after_split_without_duplicating_bucklers(
    export,
):
    split = _split_shield_export(export)
    d = modpool.derive(split)
    body = modpool.grant_from(
        "Greater Essence of the Body", (FIX / "essence-greater-body.html").read_text()
    )
    assert body is not None
    distinct = {
        "name": "Essence of Shielding",
        "kind": "essence",
        "tier": 1,
        "rows": [
            {
                "class": "Shields",
                "text": "+50 to Armour",
                "affix": "prefix",
                "level": 10,
            },
            {
                "class": "Bucklers",
                "text": "+50 to Evasion",
                "affix": "prefix",
                "level": 10,
            },
        ],
    }
    shields_only = {
        "name": "Essence of Block",
        "kind": "essence",
        "tier": 1,
        "rows": [
            {
                "class": "Shields",
                "text": "+5% Block Chance",
                "affix": "suffix",
                "level": 10,
            }
        ],
    }
    res = modpool.assemble(
        d,
        export=split,
        currencies=[],
        grants=[body, distinct, shields_only],
        source={},
    )
    by_class: dict[str, list[dict]] = {}
    for p in res["pools"]:
        by_class.setdefault(p["class"], []).append(p)
    for cls in ("Tower Shields", "Crest Shields", "Round Shields"):
        assert by_class[cls], cls
        for pool in by_class[cls]:
            ess = {g["name"]: g for g in pool["data"]["grants"]["essences"]}
            assert "Greater Essence of the Body" in ess, cls
            assert len(ess["Greater Essence of the Body"]["rows"]) == 1
            assert ess["Greater Essence of the Body"]["rows"][0]["class"] == "Shields"
            assert ess["Essence of Shielding"]["rows"] == [distinct["rows"][0]]
            assert ess["Essence of Block"]["rows"] == [shields_only["rows"][0]]
    assert by_class["Bucklers"]
    for pool in by_class["Bucklers"]:
        buckler_ess = {g["name"]: g for g in pool["data"]["grants"]["essences"]}
        assert len(buckler_ess["Greater Essence of the Body"]["rows"]) == 1
        assert (
            buckler_ess["Greater Essence of the Body"]["rows"][0]["class"] == "Bucklers"
        )
        assert buckler_ess["Essence of Shielding"]["rows"] == [distinct["rows"][1]], (
            "Bucklers must match its own row and never duplicate the Shields row"
        )
        assert buckler_ess["Essence of Block"]["rows"] == [shields_only["rows"][0]]


def test_swords_daggers_and_traps_in_classes_of(export):
    plural = modpool.plural_index(export.classes)
    for target in ("Sword", "Swords", ["Sword"], ["Swords"]):
        resolved = modpool.classes_of(target, plural, export)
        assert set(resolved) == {"One Hand Swords", "Two Hand Swords"}, (
            target,
            resolved,
        )
        assert "Hidden Items" not in resolved
    assert modpool.classes_of("Dagger", plural, export) == ["Daggers"]
    assert modpool.classes_of("Daggers", plural, export) == ["Daggers"]
    assert modpool.classes_of("Trap", plural, export) == ["Traps"]
    assert modpool.classes_of("Traps", plural, export) == ["Traps"]

    martial = modpool.classes_of("[MartialWeapon|Martial Weapon]", plural, export)
    caster = modpool.classes_of("[CasterWeapon|Caster Weapon]", plural, export)
    weapon = modpool.classes_of("Weapon", plural, export)
    all_eq = modpool.classes_of("All Equipment", plural, export)

    assert "Traps" in weapon and "Traps" in all_eq
    assert "Traps" not in martial and "Traps" not in caster
    for cls in ("One Hand Swords", "Two Hand Swords", "Daggers"):
        assert cls in martial and cls in weapon
    for group in (martial, caster, weapon, all_eq):
        assert "Fishing Rods" not in group
        assert "Hidden Items" not in group


def test_split_shields_ignore_leftover_demigod_golden_shield_on_shield_class(export):
    """C12a: Leaving attribute-less unique-only FourShieldDemigod ('Golden Shield') on
    item_class='Shield' after the 1.0 shield split must neither keep 'Shields' active in
    classes_of() nor produce a bogus 'shield' pool."""
    split = _split_shield_export(export)
    demigod_id = "Metadata/Items/Armours/Shields/FourShieldDemigod"
    assert demigod_id in export.bases
    bases = {
        **split.bases,
        demigod_id: {**export.bases[demigod_id], "item_class": "Shield"},
    }
    with_demigod = modpool.Export(
        mods=split.mods,
        bases=bases,
        classes=split.classes,
        augments=split.augments,
    )
    assert "Shield" not in modpool._class_tags(with_demigod)
    plural = modpool.plural_index(with_demigod.classes)
    expected = {"Tower Shields", "Crest Shields", "Round Shields", "Bucklers"}
    for target in ("Shield", "Shields", ["Shields"]):
        resolved = modpool.classes_of(target, plural, with_demigod)
        assert set(resolved) == expected, (target, resolved)
        assert "Shields" not in resolved
    derived_split = modpool.derive(with_demigod)
    assert "Shields" not in {p["class"] for p in derived_split.pools}
    assert "shield" not in {p["id"] for p in derived_split.pools}


def test_classes_of_handles_plural_group_names(export):
    """C11: Plural group names ('Weapons', 'Martial Weapons', 'Caster Weapons') must expand
    via groups instead of falling through to by_tag and silently dropping Wands/Staves/Sceptres/Traps."""
    plural = modpool.plural_index(export.classes)
    weapon = modpool.classes_of("Weapon", plural, export)
    assert len(weapon) == 18
    for target in ("Weapons", ["Weapons"]):
        resolved = modpool.classes_of(target, plural, export)
        assert set(resolved) == set(weapon), (target, resolved)
        assert len(resolved) == 18
        for cls in ("Wands", "Staves", "Sceptres", "Traps"):
            assert cls in resolved, (target, cls)
    assert modpool.classes_of("Martial Weapons", plural, export) == modpool.classes_of(
        "Martial Weapon", plural, export
    )
    assert modpool.classes_of("Caster Weapons", plural, export) == modpool.classes_of(
        "Caster Weapon", plural, export
    )
    assert set(modpool.classes_of("Caster Weapons", plural, export)) == {
        "Wands",
        "Staves",
        "Sceptres",
    }


def test_augments_do_not_merge_fallback_shields_category_onto_explicit_bucklers(export):
    """C12b: When an augment defines separate 'Shields' and 'Bucklers' categories after the
    shield split, Bucklers must keep only its explicit 'Bucklers' text/bonded while a
    'Shields'-only augment still applies to all 4 shield classes and Adept Rune (RuneDexterity)
    still merges 'All Equipment' + 'Armour'."""
    split = _split_shield_export(export)
    augments = {
        "Metadata/Items/SoulCores/RuneDexterity": export.augments[
            "Metadata/Items/SoulCores/RuneDexterity"
        ],
        "Metadata/Items/SoulCores/TestSplitShieldBucklerRune": {
            "type_name": "Rune",
            "required_level": 10,
            "categories": {
                "Shields": {
                    "target": ["Shields"],
                    "stat_text": ["+20% increased Block Chance"],
                    "bonded_stat_text": ["+10% Shield Bonded"],
                },
                "Bucklers": {
                    "target": ["Bucklers"],
                    "stat_text": ["+20% increased Parry Damage"],
                    "bonded_stat_text": ["+10% Buckler Bonded"],
                },
            },
        },
        "Metadata/Items/SoulCores/TestShieldsOnlyRune": {
            "type_name": "Rune",
            "required_level": 10,
            "categories": {
                "Shields": {
                    "target": ["Shields"],
                    "stat_text": ["+30 to maximum Life"],
                    "bonded_stat_text": [],
                },
            },
        },
    }
    bases = {
        **split.bases,
        "Metadata/Items/SoulCores/TestSplitShieldBucklerRune": {
            "name": "Split Shield Rune"
        },
        "Metadata/Items/SoulCores/TestShieldsOnlyRune": {"name": "Shields Only Rune"},
    }
    split_aug = modpool.Export(
        mods=split.mods,
        bases=bases,
        classes=split.classes,
        augments=augments,
    )
    d = modpool.derive(split_aug)
    res = modpool.assemble(d, export=split_aug, currencies=[], grants=[], source={})
    by_class: dict[str, list[dict]] = {}
    for p in res["pools"]:
        by_class.setdefault(p["class"], []).append(p)

    for pool in by_class["Bucklers"]:
        augs = {a["name"]: a for a in pool["data"]["grants"]["augments"]}
        assert augs["Split Shield Rune"]["text"] == ["+20% increased Parry Damage"]
        assert augs["Split Shield Rune"]["bonded"] == ["+10% Buckler Bonded"]
        assert augs["Shields Only Rune"]["text"] == ["+30 to maximum Life"]
        assert augs["Adept Rune"]["text"] == ["+9 to Dexterity"]
        assert augs["Adept Rune"]["bonded"] == [
            "+20 to maximum Life",
            "+20 to maximum Mana",
        ]

    for cls in ("Tower Shields", "Crest Shields", "Round Shields"):
        for pool in by_class[cls]:
            augs = {a["name"]: a for a in pool["data"]["grants"]["augments"]}
            assert augs["Split Shield Rune"]["text"] == [
                "+20% increased Block Chance"
            ], cls
            assert augs["Split Shield Rune"]["bonded"] == ["+10% Shield Bonded"], cls
            assert augs["Shields Only Rune"]["text"] == ["+30 to maximum Life"], cls


def test_assemble_caches_grant_classes_without_eager_recomputation(export, monkeypatch):
    """C2: assemble() must call classes_of at most once per unique grant row class across
    all pools and grants (no eager dict.setdefault evaluation)."""
    from collections import Counter

    split = _split_shield_export(export)
    no_aug = modpool.Export(
        mods=split.mods,
        bases=split.bases,
        classes=split.classes,
        augments={},
    )
    d = modpool.derive(no_aug)
    body = modpool.grant_from(
        "Greater Essence of the Body", (FIX / "essence-greater-body.html").read_text()
    )
    assert body is not None
    alloy = modpool.grant_from("Runic Alloy", (FIX / "alloy-runic.html").read_text())
    assert alloy is not None
    grants = [body, alloy]
    unique_grant_classes = {r["class"] for g in grants for r in g["rows"]}

    calls: Counter[str] = Counter()
    real_classes_of = modpool.classes_of

    def spy(target, plural, exp):
        if isinstance(target, str):
            calls[target] += 1
        return real_classes_of(target, plural, exp)

    monkeypatch.setattr(modpool, "classes_of", spy)
    modpool.assemble(d, export=no_aug, currencies=[], grants=grants, source={})
    assert calls, "expected grant fallback resolution to invoke classes_of"
    assert set(calls).issubset(unique_grant_classes)
    assert all(count == 1 for count in calls.values()), dict(calls)


# ------------------------------------------------------------------ PoE2 1.0: the lords' new mods, the radius wording
def test_a_lord_whose_newer_mods_lack_the_unveiled_tag_stays_in_the_desecrated_section(
    export,
):
    # 1.0 added lord-keyed mods (the dagger's, the trap's) without `unveiled_mod`; the lords then
    # each became their own section and the Desecrated section vanished from every pool.
    mods = dict(export.mods)
    mid = next(
        k
        for k, m in mods.items()
        if m.get("domain") == "desecrated"
        and any(
            w["tag"] == "amanamu_mod" and w["weight"] > 0
            for w in m.get("spawn_weights") or []
        )
    )
    mods[mid] = {
        **mods[mid],
        "implicit_tags": [t for t in mods[mid]["implicit_tags"] if t != "unveiled_mod"],
    }
    d = modpool.derive(
        modpool.Export(
            mods=mods,
            bases=export.bases,
            classes=export.classes,
            augments=export.augments,
        )
    )
    secs = {s["id"]: s for s in d.sections}
    assert secs["desecrated"]["keys"] == ["amanamu_mod", "kurgal_mod", "ulaman_mod"]
    assert "amanamu_mod" not in secs
    assert secs["breach_desecration"]["keys"] == ["breach_desecration"]
    pools = {p["id"]: p for p in d.pools}
    lost = modpool.build_pool(pools["jewel_time_lost_ruby"], d.families, d.sections)
    assert "desecrated" in [s["id"] for s in lost["sections"]]


def _modsview(rows: dict) -> str:
    return f"<script>new ModsView({json.dumps(rows)});</script>"


def test_radius_scopes_read_which_passives_a_time_lost_mod_applies_to():
    page = _modsview(
        {
            "baseitem": {"Code": "Time-Lost Diamond"},
            "gen": {"1": "Prefix", "2": "Suffix"},
            "normal": [
                {
                    "Name": "Armoured",
                    "ModGenerationTypeID": "1",
                    "ModFamilyList": ["IncreasedPhysicalDamageReductionRatingPercent"],
                    "str": '<span class="KeywordPopups">Small Passive</span> Skills in Radius also grant '
                    "<span class='mod-value'>(2—3)</span>% increased Armour",
                    "spawn_no": ["str_radius_jewel", "default"],
                },
                {
                    "Name": "of Potency",
                    "ModGenerationTypeID": "2",
                    "ModFamilyList": ["JewelRadiusSmallNodeEffect"],
                    "str": "(16—24)% increased Effect of Small Passive Skills in Radius",
                    "spawn_no": ["radius_jewel", "default"],
                },
            ],
            "desecrated": [
                {
                    "Name": "of the Lightless",
                    "ModGenerationTypeID": "2",
                    "ModFamilyList": ["AbyssRadiusJewelMod"],
                    "str": "Notable Passive Skills in Radius also grant Charms gain 0.1 charges per Second",
                    "spawn_no": ["int_radius_jewel", "default"],
                }
            ],
        }
    )
    assert modpool.radius_scopes_from(page) == [
        [
            "prefix",
            "IncreasedPhysicalDamageReductionRatingPercent",
            "Armoured",
            ["str_radius_jewel", "default"],
            "Small",
        ],
        [
            "suffix",
            "AbyssRadiusJewelMod",
            "of the Lightless",
            ["int_radius_jewel", "default"],
            "Notable",
        ],
    ]
    assert modpool.radius_scopes_from("<html>no table here</html>") == []


def test_a_time_lost_mod_reads_as_the_passives_it_applies_to(export):
    # The export prints a Time-Lost Ruby's armour mod as the plain jewel's "(2-3)% increased Armour";
    # in game it is "Small Passive Skills in Radius also grant ..." (owner 2026-12-13, poe2db).
    m = export.mods["JewelRadiusArmour"]
    scopes = [
        [
            "prefix",
            m["groups"][0],
            m["name"],
            [w["tag"] for w in m["spawn_weights"]],
            "Small",
        ]
    ]
    d = modpool.derive(export, scopes)
    pools = {p["id"]: p for p in d.pools}
    lost = modpool.build_pool(pools["jewel_time_lost_ruby"], d.families, d.sections)
    rows = lost["sections"][0]["prefix"]
    armour = [r for r in rows if r["text"].endswith("grant #% increased Armour")]
    assert [r["text"] for r in armour] == [
        "Small Passive Skills in Radius also grant #% increased Armour"
    ]
    assert "#% increased Armour" not in [r["text"] for r in rows]
    assert armour[0]["tiers"][0]["text"].startswith(
        "Small Passive Skills in Radius also grant ("
    )
    ruby = modpool.build_pool(pools["jewel_ruby"], d.families, d.sections)
    assert "#% increased Armour" in [r["text"] for r in ruby["sections"][0]["prefix"]]
    assert not any(
        "in Radius also grant" in r["text"] for r in ruby["sections"][0]["prefix"]
    )


def test_gear_shows_no_corruption_upgrade_weighted_on_no_class(derived):
    # The seven upgrades weighted on `default` alone are the jewel's (poe2db lists them on jewels
    # only); they showed on every gear pool beside gear's own stronger ones (found 2026-12-13).
    pools = {p["id"]: p for p in derived.pools}
    for pid in ("ring", "bow", "body_armour_str"):
        built = modpool.build_pool(pools[pid], derived.families, derived.sections)
        up = next(s for s in built["sections"] if s["id"] == "enchant")["enchant"]
        texts = [t["text"] for f in up for t in f["tiers"]]
        assert texts, pid
        assert "+(14–16) to Strength" not in texts, pid
        assert "+(10–13)% to Chaos Resistance" not in texts, pid


def _bloodmark(tag: str, people: str, text: str) -> dict:
    return {
        "domain": "conquerors",
        "generation_type": "suffix",
        "name": "of Blood",
        "groups": [f"Bloodmark{tag.capitalize()}"],
        "implicit_tags": [f"conquerors_{people}_mod"],
        "required_level": 65,
        "spawn_weights": [{"tag": tag, "weight": 1}, {"tag": "default", "weight": 0}],
        "text": text,
    }


def test_the_bloodvials_modifiers_are_a_bloodmarks_section_on_the_items_they_name(
    export,
):
    # 1.0: the Bloodvials add a Bloodmark, a suffix of the `conquerors` domain keyed on the item's
    # own tags (poe2db "Bloodmarks", on 52 item types; the app had no section, found 2026-12-13).
    mods = {
        **export.mods,
        "ConquerorsRingStorm1": _bloodmark(
            "ring", "maraketh", "(10-12)% increased [SkillSpeed|Skill Speed] in a Storm"
        ),
        "ConquerorsBowPoison1": _bloodmark(
            "bow", "karui", "Always [Poison] on [Hit] with [Attack|Attacks]"
        ),
        "ConquerorsBodyArmourHeartOfIce1": _bloodmark(
            "body_armour", "ezomyte", "Grants Skill: Heart of Ice"
        ),
        # A body armour's mark keyed on the attribute tag, the other armour pieces zeroed out of
        # it; a buckler carries the tag too and is not what the Bloodvial is used on.
        "ConquerorsBodyArmourDexAppliesToEle1": {
            **_bloodmark("dex_armour", "ezomyte", "Evasion also grants a blood test"),
            "spawn_weights": [
                {"tag": "helmet", "weight": 0},
                {"tag": "gloves", "weight": 0},
                {"tag": "boots", "weight": 0},
                {"tag": "dex_armour", "weight": 1},
                {"tag": "default", "weight": 0},
            ],
        },
    }
    d = modpool.derive(
        modpool.Export(
            mods=mods,
            bases=export.bases,
            classes=export.classes,
            augments=export.augments,
        )
    )
    sec = next(s for s in d.sections if s["id"] == "conquerors")
    assert sec["title"] == "Bloodmarks" and not sec["floored"]
    ids = [s["id"] for s in d.sections]
    assert ids.index("conquerors") < ids.index("corrupted")
    pools = {p["id"]: p for p in d.pools}

    def marks(pid):
        built = modpool.build_pool(pools[pid], d.families, d.sections)
        sec = next((s for s in built["sections"] if s["id"] == "conquerors"), None)
        return built, (sec["prefix"] + sec["suffix"] if sec else [])

    ring, rows = marks("ring")
    assert [(r["text"], r["tags"]) for r in rows] == [
        ("#% increased Skill Speed in a Storm", ["conquerors_maraketh_mod"])
    ]
    assert rows[0]["tiers"] == [
        {
            "tier": 1,
            "name": "of Blood",
            "ilvl": 65,
            "text": "(10–12)% increased Skill Speed in a Storm",
        }
    ]
    assert {"id": "conquerors_maraketh_mod", "label": "Maraketh"} in ring["tags"]
    des = next(s for s in ring["sections"] if s["id"] == "desecrated")
    assert "#% increased Skill Speed in a Storm" not in [
        r["text"] for r in des["prefix"] + des["suffix"]
    ]
    assert [r["text"] for r in marks("bow")[1]] == ["Always Poison on Hit with Attacks"]
    assert marks("jewel_ruby")[1] == [] and marks("belt")[1] == []
    assert sorted(r["text"] for r in marks("body_armour_dex")[1]) == [
        "Evasion also grants a blood test",
        "Grants Skill: Heart of Ice",
    ]
    assert marks("buckler_dex")[1] == [] and marks("helmet_dex")[1] == []
    assert sec["classes"] == ["Body Armours", "Bows", "Rings"]


def test_strip_markup_prints_the_exports_html_entities():
    # The belt's Bloodmark arrives as "Legacy of &lt;Utility Flask&gt;".
    assert (
        modpool.strip_markup("Legacy of &lt;Utility Flask&gt;")
        == "Legacy of <Utility Flask>"
    )


def test_a_tag_that_is_only_a_pool_name_still_has_a_label():
    assert modpool.label("conquerors_karui_mod") == "Karui"
    assert modpool.label("conquerors_mod") == "Conquerors"
    assert modpool.label("desecrated") == "Desecrated"


def test_radius_wording_that_matches_no_modifier_is_reported(export):
    m = export.mods["JewelRadiusArmour"]
    good = [
        [
            "prefix",
            m["groups"][0],
            m["name"],
            [w["tag"] for w in m["spawn_weights"]],
            "Small",
        ]
    ]
    assert modpool.radius_unmatched(modpool.families_from(export, good), good) is None
    stale = [["prefix", "NoSuchGroup", "Nobody", ["nothing", "default"], "Small"]]
    err = modpool.radius_unmatched(modpool.families_from(export, stale), stale)
    assert err and "radius wording" in err
    assert modpool.radius_unmatched(modpool.families_from(export), []) is None


def test_no_chip_or_row_names_a_key_nothing_opens_or_a_bookkeeping_tag(derived):
    # A unique's veiled mods key on tags no base or currency carries (watcher_abyss_suffix); a
    # regular desecration of the same family then showed "Watcher Abyss Suffix" on its row, and
    # one jewel corruption "Blue Herring" (QA 2026-12-13).
    hidden = {"watcher_abyss_suffix", "kulemak_abyss_special_prefix", "blue_herring"}
    for p in derived.pools:
        built = modpool.build_pool(p, derived.families, derived.sections)
        assert not hidden & {t["id"] for t in built["tags"]}, p["id"]
        for s in built["sections"]:
            for a in modpool.AFFIXES:
                for r in s.get(a, []):
                    assert not hidden & set(r["tags"]), (p["id"], r["text"])
    body = modpool.build_pool(
        next(p for p in derived.pools if p["id"] == "body_armour_str"),
        derived.families,
        derived.sections,
    )
    assert {"amanamu_mod", "kurgal_mod", "ulaman_mod"} & {t["id"] for t in body["tags"]}
