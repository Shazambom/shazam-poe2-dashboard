"""Pure tests for Currency stash tab isolation, filtering, and name-to-id mapping (`app.currencytab`).

DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_currencytab.py -q
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/

from app import arbitrage, currencies, currencytab


def _cdn_icon(art_path: str) -> str:
    payload = (
        base64.urlsafe_b64encode(
            json.dumps([25, 14, {"f": art_path, "scale": 1, "realm": "poe2"}]).encode()
        )
        .decode()
        .rstrip("=")
    )
    return f"https://web.poecdn.com/gen/image/{payload}/deadbeef/Item.png"


def _make_registry() -> tuple[currencies.Registry, dict[str, str]]:
    reg = currencies.Registry()
    reg.by_id = {
        "exalted": currencies.Currency(
            "exalted", "Exalted Orb", icon="/gen/image/x/a.png"
        ),
        "divine": currencies.Currency(
            "divine", "Divine Orb", icon="/gen/image/x/b.png"
        ),
        "chaos": currencies.Currency("chaos", "Chaos Orb", icon="/gen/image/x/c.png"),
        "vaal": currencies.Currency("vaal", "Vaal Orb", icon="/gen/image/x/d.png"),
        "alch": currencies.Currency(
            "alch", "Orb of Alchemy", icon="/gen/image/x/e.png"
        ),
        "artificers-shard": currencies.Currency(
            "artificers-shard", "Artificer's Shard"
        ),
        "omen-of-whittling": currencies.Currency(
            "omen-of-whittling", "Omen of Whittling"
        ),
        "perfect-essence-of-enhancement": currencies.Currency(
            "perfect-essence-of-enhancement", "Perfect Essence of Enhancement"
        ),
        "kolrs-hunt": currencies.Currency("kolrs-hunt", "Kolr's Hunt"),
        "flesh-catalyst": currencies.Currency("flesh-catalyst", "Flesh Catalyst"),
        "refined-flesh-catalyst": currencies.Currency(
            "refined-flesh-catalyst", "Refined Flesh Catalyst"
        ),
        "diluted-liquid-greed": currencies.Currency(
            "diluted-liquid-greed", "Diluted Liquid Greed"
        ),
        "verisium": currencies.Currency("verisium", "Verisium"),
        "black-scythe-artifact": currencies.Currency(
            "black-scythe-artifact", "Black Scythe Artifact"
        ),
        "preserved-jawbone": currencies.Currency(
            "preserved-jawbone", "Preserved Jawbone"
        ),
        "head-of-the-king": currencies.Currency("head-of-the-king", "Head of the King"),
        "call-of-the-shadows": currencies.Currency(
            "call-of-the-shadows", "Call of the Shadows"
        ),
        "breach-splinter": currencies.Currency("breach-splinter", "Breach Splinter"),
        "simulacrum-splinter": currencies.Currency(
            "simulacrum-splinter", "Simulacrum Splinter"
        ),
        "omen-of-greater-exaltation": currencies.Currency(
            "omen-of-greater-exaltation", "Omen of Greater Exaltation"
        ),
        "omen-of-recombination": currencies.Currency(
            "omen-of-recombination", "Omen of Recombination"
        ),
        "iron-rune": currencies.Currency("iron-rune", "Iron Rune"),
        "soul-core-of-azcapa": currencies.Currency(
            "soul-core-of-azcapa", "Soul Core of Azcapa"
        ),
        "dup-a": currencies.Currency(
            "dup-a", "Twin Orb", icon=_cdn_icon("2DItems/Currency/TwinA")
        ),
        "dup-b": currencies.Currency(
            "dup-b", "Twin Orb", icon=_cdn_icon("2DItems/Currency/TwinB")
        ),
    }
    reg._static_ids = {"exalted", "divine", "chaos", "vaal", "alch", "dup-b"}
    reg._stems_n = -1
    groups = {
        "exalted": "Currency",
        "divine": "Currency",
        "chaos": "Currency",
        "vaal": "Currency",
        "alch": "Currency",
        "artificers-shard": "Currency",
        "omen-of-whittling": "Ritual",
        "perfect-essence-of-enhancement": "Essences",
        "kolrs-hunt": "Expedition",
        "flesh-catalyst": "Breach",
        "refined-flesh-catalyst": "Breach",
        "diluted-liquid-greed": "Delirium",
        "verisium": "Expedition",
        "black-scythe-artifact": "StackableCurrency",
        "preserved-jawbone": "Abyss",
        "head-of-the-king": "Ritual",
        "call-of-the-shadows": "Fragments",
        "breach-splinter": "Breach",
        "simulacrum-splinter": "Delirium",
        "omen-of-greater-exaltation": "Ritual",
        "omen-of-recombination": "Omen",
        "iron-rune": "Runes",
        "soul-core-of-azcapa": "Soul Cores",
        "dup-a": "Currency",
        "dup-b": "Currency",
    }
    return reg, groups


def _row(
    stash: str,
    name: str,
    qty: int,
    *,
    x: int = 1,
    y: int = 0,
    max_stack: int = 20,
    frame: int = 5,
    base: str | None = None,
    at: str = "2026-12-23T22:08:59Z",
    icon: str | None = None,
) -> dict:
    return {
        "stash": stash,
        "x": x,
        "y": y,
        "name": name,
        "base": base if base is not None else name,
        "frame": frame,
        "qty": qty,
        "max": max_stack,
        "at": at,
        "icon": icon,
    }


def _vault_rows() -> list[dict]:
    return [
        _row(
            "Vault",
            "Exalted Orb",
            248,
            x=6,
            y=0,
            max_stack=20,
            at="2026-12-23T22:10:03Z",
        ),
        _row(
            "Vault",
            "Divine Orb",
            159,
            x=7,
            y=0,
            max_stack=10,
            at="2026-12-23T22:09:28Z",
        ),
        _row("Vault", "Chaos Orb", 51, x=4, y=0, max_stack=20),
        _row("Vault", "Vaal Orb", 67, x=5, y=0, max_stack=20),
        _row("Vault", "Orb of Alchemy", 58, x=2, y=0, max_stack=20),
        _row("Vault", "Artificer's Shard", 1, x=21, y=0, max_stack=10),
        _row("Vault", "Omen of Whittling", 52, x=40, y=0, max_stack=10),
        _row("Vault", "Perfect Essence of Enhancement", 2, x=35, y=0, max_stack=10),
        _row("Vault", "Kolr's Hunt", 1, x=34, y=0, max_stack=10),
        # Rare amulet sitting in the Currency tab crafting slot must never enter counts
        _row(
            "Vault",
            "Wrath Heart",
            1,
            x=25,
            y=0,
            max_stack=0,
            frame=2,
            base="Lunar Amulet",
        ),
    ]


def test_vault_fixture_selects_currency_tab_and_drops_crafting_slot_amulet():
    reg, groups = _make_registry()
    res = currencytab.observe_rows(_vault_rows(), reg, groups)
    assert res["state"] == "ok"
    assert res["tab"] == "Vault"
    assert res["counts"]["exalted"] == (248, "2026-12-23T22:10:03Z")
    assert res["counts"]["divine"] == (159, "2026-12-23T22:09:28Z")
    assert res["counts"]["chaos"] == (51, "2026-12-23T22:08:59Z")
    assert res["counts"]["artificers-shard"] == (1, "2026-12-23T22:08:59Z")
    assert res["counts"]["omen-of-whittling"] == (52, "2026-12-23T22:08:59Z")
    assert len(res["counts"]) == 9
    assert res["unnamed"] == []


def test_normal_dump_tab_auto_syncs_alone_and_sums_with_currency_tab():
    reg, groups = _make_registry()
    dump = [
        _row("Dump", "Exalted Orb", 20, x=0, y=0, max_stack=20),
        _row("Dump", "Divine Orb", 5, x=1, y=0, max_stack=10),
        _row("Dump", "Chaos Orb", 15, x=2, y=0, max_stack=20),
        _row("Dump", "Vaal Orb", 10, x=0, y=3, max_stack=20),
    ]
    alone = currencytab.observe_rows(dump, reg, groups)
    assert alone["state"] == "ok"
    assert alone["tabs"] == ["Dump"]
    assert alone["auto_tabs"] == []
    assert alone["managed"] == set()
    assert alone["counts"]["exalted"][0] == 20
    assert alone["counts"]["divine"][0] == 5

    both = currencytab.observe_rows(_vault_rows() + dump, reg, groups)
    assert both["state"] == "ok"
    assert both["tab"] == "Vault"
    assert both["tabs"] == ["Vault", "Dump"]
    assert both["counts"]["exalted"][0] == 268
    assert both["counts"]["divine"][0] == 164
    assert both["slot_tabs"]["exalted"] == ["Dump", "Vault"]


def test_top_row_only_normal_tab_auto_syncs_without_claiming_specialty_managed():
    reg, groups = _make_registry()
    top_row_dump = [
        _row("Dump", "Exalted Orb", 20, x=0, y=0, max_stack=20),
        _row("Dump", "Divine Orb", 5, x=1, y=0, max_stack=10),
        _row("Dump", "Chaos Orb", 15, x=2, y=0, max_stack=20),
        _row("Dump", "Vaal Orb", 10, x=3, y=0, max_stack=20),
    ]
    res = currencytab.observe_rows(top_row_dump, reg, groups)
    assert res["state"] == "ok"
    assert res["tabs"] == ["Dump"]
    assert res["auto_tabs"] == []
    assert res["managed"] == set()
    assert res["counts"]["exalted"][0] == 20


def test_overstacked_essence_tab_with_one_crafting_slot_orb_is_rejected():
    """Behaviour updated: Essence is now one of the 8 invisible default specialty tabs."""
    reg, groups = _make_registry()
    essence_tab = [
        _row("23", "Perfect Essence of Enhancement", 150, x=30, y=0, max_stack=10),
        _row("23", "Chaos Orb", 1, x=25, y=0, max_stack=20),
    ]
    res = currencytab.observe_rows(essence_tab, reg, groups)
    assert res["state"] == "ok"
    assert res["tabs"] == ["23"]
    assert res["auto_tabs"] == ["23"]
    assert res["counts"]["perfect-essence-of-enhancement"][0] == 150
    assert res["counts"]["chaos"][0] == 1


def test_socketables_uncut_gems_and_lineage_support_gems_auto_sync_without_config():
    reg, groups = _make_registry()
    reg.by_id["uncut-skill-gem-20"] = currencies.Currency(
        "uncut-skill-gem-20", "Uncut Skill Gem (Level 20)"
    )
    reg.by_id["rakias-flow"] = currencies.Currency("rakias-flow", "Rakiata's Flow")
    groups["uncut-skill-gem-20"] = "Uncut Gems"
    groups["rakias-flow"] = "Gems"
    reg._stems_n = -1
    rows = [
        _row("Runes", "Iron Rune", 45, x=1, y=0, max_stack=10),
        _row("Runes", "Soul Core of Azcapa", 12, x=30, y=0, max_stack=10),
        _row("Gems", "Uncut Skill Gem (Level 20)", 1, x=0, y=0, max_stack=0, frame=5),
        _row("Gems", "Rakiata's Flow", 1, x=1, y=0, max_stack=0, frame=4),
        _row("Gems", "Rakiata's Flow", 1, x=2, y=0, max_stack=0, frame=4),
        # Non-Ange regular support gem must be ignored without polluting unnamed
        _row("Gems", "Heightened Curse", 1, x=3, y=0, max_stack=0, frame=4),
        # Tab holding ONLY non-Ange regular support gems must not qualify at all
        _row("JunkGems", "Heightened Curse", 1, x=0, y=0, max_stack=0, frame=4),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "ok"
    assert set(res["tabs"]) == {"Runes", "Gems"}
    assert "JunkGems" not in res["tabs"]
    assert res["counts"]["iron-rune"][0] == 45
    assert res["counts"]["soul-core-of-azcapa"][0] == 12
    assert res["counts"]["uncut-skill-gem-20"][0] == 1
    assert res["counts"]["rakias-flow"][0] == 2
    assert res["unnamed"] == []


def test_all_eight_default_specialty_tabs_auto_detect_including_2d_and_frame0_boss_keys():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        # Essence (1D, wide x + overstack)
        _row("23", "Perfect Essence of Enhancement", 21, x=49, y=0, max_stack=10),
        # Breach (2D y=0..1, overstack)
        _row("27", "Flesh Catalyst", 52, x=0, y=0, max_stack=20),
        _row("27", "Refined Flesh Catalyst", 7, x=0, y=1, max_stack=20),
        # Delirium (1D, wide x without overstack)
        _row("Delirium", "Diluted Liquid Greed", 5, x=49, y=0, max_stack=10),
        # Expedition (2D y=0..1, overstack + StackableCurrency fallback artifact)
        _row("25", "Verisium", 5597, x=0, y=0, max_stack=1000),
        _row("25", "Black Scythe Artifact", 12, x=4, y=1, max_stack=1000),
        # Abyss (2D y=0..1, overstack)
        _row("28", "Preserved Jawbone", 50, x=1, y=1, max_stack=20),
        # Fragments (2D y=1..2, frameType=0 Head of the King 4/1 + frameType=5 splinters/fragments)
        _row("24", "Breach Splinter", 1731, x=0, y=1, max_stack=300, frame=5),
        _row("24", "Simulacrum Splinter", 7, x=1, y=1, max_stack=300, frame=5),
        _row("24", "Head of the King", 4, x=4, y=2, max_stack=1, frame=0),
        _row("24", "Call of the Shadows", 12, x=14, y=2, max_stack=5, frame=5),
        # Ritual (1D, wide x + overstack + Omen fallback)
        _row("26", "Omen of Greater Exaltation", 37, x=8, y=0, max_stack=10),
        _row("26", "Omen of Recombination", 1, x=36, y=0, max_stack=10),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "ok"
    assert set(res["tabs"]) == {"Vault", "23", "27", "Delirium", "25", "28", "24", "26"}
    assert set(res["auto_tabs"]) == {
        "Vault",
        "23",
        "27",
        "Delirium",
        "25",
        "28",
        "24",
        "26",
    }
    assert res["counts"]["exalted"][0] == 248
    assert (
        res["counts"]["perfect-essence-of-enhancement"][0] == 23
    )  # 2 in Vault + 21 in 23
    assert res["counts"]["flesh-catalyst"][0] == 52
    assert res["counts"]["refined-flesh-catalyst"][0] == 7
    assert res["counts"]["diluted-liquid-greed"][0] == 5
    assert res["counts"]["verisium"][0] == 5597
    assert res["counts"]["black-scythe-artifact"][0] == 12
    assert res["counts"]["preserved-jawbone"][0] == 50
    assert res["counts"]["breach-splinter"][0] == 1731
    assert res["counts"]["simulacrum-splinter"][0] == 7
    assert res["counts"]["head-of-the-king"][0] == 4
    assert res["counts"]["call-of-the-shadows"][0] == 12
    assert res["counts"]["omen-of-greater-exaltation"][0] == 37
    assert res["counts"]["omen-of-recombination"][0] == 1


def test_2d_dump_tab_auto_syncs_alongside_currency_tab_and_ignores_gear():
    reg, groups = _make_registry()
    dump = [
        _row(
            "Dump", "Chaos Orb", 15, x=0, y=0, max_stack=20, at="2026-12-23T22:20:00Z"
        ),
        _row("Dump", "Chaos Orb", 5, x=1, y=5, max_stack=20, at="2026-12-23T22:12:00Z"),
        _row("Dump", "Head of the King", 1, x=2, y=3, max_stack=1, frame=0),
        # Non-exchange items must never enter counts even in a public normal tab
        _row(
            "Dump",
            "Wrath Heart",
            1,
            x=3,
            y=3,
            max_stack=0,
            frame=2,
            base="Lunar Amulet",
        ),
        _row(
            "Dump",
            "Lunar Amulet",
            1,
            x=4,
            y=3,
            max_stack=0,
            frame=0,
            base="Lunar Amulet",
        ),
        _row("Dump", "Inscribed Ultimatum", 1, x=5, y=3, max_stack=0, frame=5),
    ]
    res = currencytab.observe_rows(_vault_rows() + dump, reg, groups)
    assert res["state"] == "ok"
    assert set(res["tabs"]) == {"Vault", "Dump"}
    assert res["auto_tabs"] == ["Vault"]
    assert res["counts"]["chaos"] == (71, "2026-12-23T22:20:00Z")  # 51 + 15 + 5
    assert res["counts"]["exalted"][0] == 248
    assert res["counts"]["head-of-the-king"][0] == 1
    assert all("amulet" not in k and "ultimatum" not in k for k in res["counts"])


def test_same_name_public_tabs_sum_cleanly_while_failing_closed_on_managed_specialty():
    reg, groups = _make_registry()
    subgroups = {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"}
    reg.by_id["mirror"] = currencies.Currency("mirror", "Mirror of Kalandra")
    groups["mirror"] = "Currency"
    subgroups["mirror"] = "Currency"
    reg._stems_n = -1

    # Duplicate (x, y) slot on "23" sums both tabs and abstains from Essence managed voting
    rows = _vault_rows() + [
        _row("23", "Perfect Essence of Enhancement", 21, x=49, y=0, max_stack=10),
        _row("23", "Perfect Essence of Enhancement", 5, x=49, y=0, max_stack=10),
    ]
    res = currencytab.observe_rows(rows, reg, groups, subgroups=subgroups)
    assert res["state"] == "ok"
    assert set(res["tabs"]) == {"Vault", "23"}
    assert res["auto_tabs"] == ["Vault"]
    assert res["counts"]["perfect-essence-of-enhancement"][0] == 28  # 2 + 21 + 5
    assert "mirror" in res["managed"]

    # 1D Currency tab + 2D normal tab sharing name "Vault": sums both, abstains from managed Currency
    mixed = _vault_rows() + [
        _row("Vault", "Chaos Orb", 10, x=1, y=4, max_stack=20),
    ]
    res_mixed = currencytab.observe_rows(mixed, reg, groups, subgroups=subgroups)
    assert res_mixed["state"] == "ok"
    assert res_mixed["tabs"] == ["Vault"]
    assert res_mixed["auto_tabs"] == []
    assert res_mixed["counts"]["chaos"][0] == 61  # 51 + 10
    assert "mirror" not in res_mixed["managed"]

    # Sparse 1D currency + 2D normal tab sharing name "Stash": sums cleanly
    sparse_mixed = [
        _row("Stash", "Exalted Orb", 50, x=6, y=0, max_stack=20),
        _row("Stash", "Chaos Orb", 10, x=0, y=5, max_stack=20),
    ]
    res_sm = currencytab.observe_rows(sparse_mixed, reg, groups, subgroups=subgroups)
    assert res_sm["state"] == "ok"
    assert res_sm["tabs"] == ["Stash"]
    assert res_sm["counts"]["exalted"][0] == 50
    assert res_sm["counts"]["chaos"][0] == 10
    assert "mirror" not in res_sm["managed"]


def test_two_genuine_currency_tabs_are_summed_with_newest_timestamp():
    reg, groups = _make_registry()
    vault2 = [
        _row(
            "Vault 2",
            "Exalted Orb",
            52,
            x=6,
            y=0,
            max_stack=20,
            at="2026-12-23T22:15:00Z",
        ),
        _row(
            "Vault 2",
            "Divine Orb",
            1,
            x=7,
            y=0,
            max_stack=10,
            at="2026-12-23T22:01:00Z",
        ),
        _row(
            "Vault 2", "Chaos Orb", 9, x=4, y=0, max_stack=20, at="2026-12-23T22:01:00Z"
        ),
    ]
    res = currencytab.observe_rows(_vault_rows() + vault2, reg, groups)
    assert res["state"] == "ok"
    assert res["counts"]["exalted"] == (300, "2026-12-23T22:15:00Z")
    assert res["counts"]["divine"] == (160, "2026-12-23T22:09:28Z")
    assert res["counts"]["chaos"] == (60, "2026-12-23T22:08:59Z")


def test_split_stacks_in_same_tab_are_summed_with_newest_timestamp():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        # Spare Exalted stack sitting in a bottom flex slot (x=55, y=0)
        _row(
            "Vault",
            "Exalted Orb",
            12,
            x=55,
            y=0,
            max_stack=20,
            at="2026-12-23T22:12:00Z",
        ),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "ok"
    assert res["counts"]["exalted"] == (260, "2026-12-23T22:12:00Z")


def test_exact_name_collision_uses_parsed_cdn_art_path():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        _row(
            "Vault",
            "Twin Orb",
            7,
            x=52,
            y=0,
            max_stack=20,
            icon=_cdn_icon("2DItems/Currency/TwinA"),
        ),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "ok"
    assert res["counts"]["dup-a"][0] == 7
    assert "dup-b" not in res["counts"]


def test_unknown_currency_name_is_skipped_and_reported_as_unnamed():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        _row("Vault", "Remnant of Corruption", 3, x=53, y=0, max_stack=20),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "ok"
    assert "Remnant of Corruption" in res["unnamed"]
    assert all("remnant" not in k for k in res["counts"])


def test_empty_registry_returns_busy_not_none():
    reg = currencies.Registry()
    reg.by_id = {}
    reg._stems_n = -1
    res = currencytab.observe_rows(_vault_rows(), reg, {})
    assert res["state"] == "busy"
    assert res["counts"] == {}


def _add_items(
    reg: currencies.Registry,
    groups: dict[str, str],
    subgroups: dict[str, str],
    specs: list[tuple[str, str, str, str]],
) -> None:
    for tid, name, grp, sub in specs:
        reg.by_id.setdefault(tid, currencies.Currency(tid, name))
        groups[tid] = grp
        subgroups[tid] = sub
    reg._stems_n = -1


def test_observe_rows_tracks_slot_tabs_and_managed_specialty_ids_excluding_unstackables_and_gems():
    reg, groups = _make_registry()
    subgroups = {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("mirror", "Mirror of Kalandra", "Currency", "Currency"),
            ("atziris-communion", "Atziri's Communion", "Gems", "Lineage Support Gems"),
            ("expedition-logbook", "Expedition Logbook", "Expedition", "Expedition"),
            ("celestial-alloy", "Celestial Alloy", "Expedition", "Alloys"),
            (
                "xeshts-reliquary-key",
                "Xesht's Reliquary Key",
                "Fragments",
                "Reliquary Keys",
            ),
            (
                "faded-crisis-fragment",
                "Faded Crisis Fragment",
                "Fragments",
                "Pinnacle Fragments",
            ),
            ("idol-of-ralakesh", "Idol of Ralakesh", "Idols", "Idols"),
            ("architects-orb", "Architect's Orb", "Atziri's Temple", "Currency"),
            ("breach-splinter", "Breach Splinter", "Breach", "Breach"),
            ("breachstone", "Breachstone", "Breach", "Breach"),
            ("omen-of-abyssal-echoes", "Omen of Abyssal Echoes", "Abyss", "Omens"),
            ("ancient-jawbone", "Ancient Jawbone", "Abyss", "Abyssal Bones"),
            ("simulacrum", "Simulacrum", "Delirium", "Delirium"),
            ("distilled-ire", "Distilled Ire", "Delirium", "Liquid Emotions"),
        ],
    )
    # Currency tab + Expedition tab + Fragments tab public; ONE stray Breach Splinter in Currency tab
    rows = _vault_rows() + [
        _row("Vault", "Breach Splinter", 5, x=54, y=0, max_stack=300),
        _row("ExpTab", "Celestial Alloy", 25, x=0, y=1, max_stack=20),
        _row("FragTab", "Faded Crisis Fragment", 15, x=0, y=1, max_stack=10),
    ]
    res = currencytab.observe_rows(rows, reg, groups, subgroups=subgroups)
    assert res["state"] == "ok"
    assert res["slot_tabs"]["exalted"] == ["Vault"]
    assert res["slot_tabs"]["celestial-alloy"] == ["ExpTab"]
    assert res["slot_tabs"]["faded-crisis-fragment"] == ["FragTab"]

    managed = res["managed"]
    # Covered specialty items (including absent Mirror of Kalandra) are managed
    assert "mirror" in managed
    assert "celestial-alloy" in managed
    assert "faded-crisis-fragment" in managed
    # Stray Breach Splinter inside Vault must NOT make Breach specialty tab managed
    assert "breachstone" not in managed
    assert "ancient-jawbone" not in managed
    assert "omen-of-abyssal-echoes" not in managed
    # User-managed / unstackable items are NEVER managed
    assert "atziris-communion" not in managed
    assert "expedition-logbook" not in managed
    assert "xeshts-reliquary-key" not in managed
    assert "idol-of-ralakesh" not in managed
    assert "architects-orb" not in managed


def test_sparse_specialty_tab_with_crafting_orb_and_cross_tab_fragments_never_claim_private_tabs():
    reg, groups = _make_registry()
    subgroups = {"exalted": "Currency"}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("mirror", "Mirror of Kalandra", "Currency", "Currency"),
            ("breach-splinter", "Breach Splinter", "Breach", "Breach"),
            ("breachstone", "Breachstone", "Breach", "Breach"),
            ("flesh-catalyst", "Flesh Catalyst", "Breach", "Catalysts"),
            ("aldurs-saga", "Aldur's Saga", "Expedition", "Omens"),
            ("celestial-alloy", "Celestial Alloy", "Expedition", "Alloys"),
        ],
    )
    # 1-item Breach tab with 1 Exalted Orb in crafting slot (no Currency or Fragments tab public!)
    rows_breach = [
        _row("BreachTab", "Flesh Catalyst", 25, x=0, y=1, max_stack=20),
        _row("BreachTab", "Exalted Orb", 5, x=0, y=0, max_stack=20),
    ]
    res_b = currencytab.observe_rows(rows_breach, reg, groups, subgroups=subgroups)
    assert res_b["state"] == "ok"
    assert "flesh-catalyst" in res_b["managed"]
    # Must NOT claim private Currency tab or cross-tab Breachstone (lives in Fragments too)
    assert "mirror" not in res_b["managed"]
    assert "breachstone" not in res_b["managed"]

    # Expedition tab alone must NOT claim Expedition Omens (also live in Ritual tab)
    rows_exp = [_row("ExpTab", "Celestial Alloy", 25, x=0, y=1, max_stack=20)]
    res_e = currencytab.observe_rows(rows_exp, reg, groups, subgroups=subgroups)
    assert "celestial-alloy" in res_e["managed"]
    assert "aldurs-saga" not in res_e["managed"]

    # Fragments tab holding only Breach Splinter + Breachstone must NOT claim private Breach Catalysts
    rows_frag = [
        _row("FragTab", "Breach Splinter", 500, x=0, y=1, max_stack=300),
        _row("FragTab", "Breachstone", 15, x=1, y=1, max_stack=10),
    ]
    res_f = currencytab.observe_rows(rows_frag, reg, groups, subgroups=subgroups)
    assert "flesh-catalyst" not in res_f["managed"]


def test_socketables_under_league_categories_are_never_managed():
    reg, groups = _make_registry()
    subgroups: dict[str, str] = {}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("preserved-jawbone", "Preserved Jawbone", "Abyss", "Abyssal Bones"),
            ("amanamus-gaze", "Amanamu's Gaze", "Abyss", "Abyssal Eyes"),
            (
                "diluted-liquid-greed",
                "Diluted Liquid Greed",
                "Delirium",
                "Liquid Emotions",
            ),
            ("simulacrum", "Simulacrum", "Delirium", "Delirium"),
            ("raven-touched-shard", "Raven-Touched Shard", "Delirium", "Delirium"),
            (
                "call-of-the-shadows",
                "Call of the Shadows",
                "Fragments",
                "Pinnacle Fragments",
            ),
        ],
    )
    reg.by_id["amanamus-gaze"].metadata_ids = ["Metadata/Items/SoulCores/AmanamusGaze"]
    reg.by_id["raven-touched-shard"].metadata_ids = [
        "Metadata/Items/SoulCores/AugmentAnoint"
    ]
    rows = [
        _row("AbyssTab", "Preserved Jawbone", 50, x=1, y=1, max_stack=20),
        _row("DeliriumTab", "Diluted Liquid Greed", 50, x=49, y=0, max_stack=10),
        _row("FragTab", "Call of the Shadows", 12, x=14, y=2, max_stack=5),
    ]
    res = currencytab.observe_rows(rows, reg, groups, subgroups=subgroups)
    assert res["state"] == "ok"
    assert "preserved-jawbone" in res["managed"]
    assert "simulacrum" in res["managed"]
    # Socketables live in the opt-in Socketables tab and must NEVER be wiped as managed.
    assert "amanamus-gaze" not in res["managed"]
    assert "raven-touched-shard" not in res["managed"]
    # include_managed=False skips computing managed ids (cached reapply path).
    reapply_res = currencytab.observe_rows(
        rows, reg, groups, subgroups=subgroups, include_managed=False
    )
    assert reapply_res["managed"] == set()


def test_sparse_currency_abstaining_fragments_and_fallback_classes_fail_closed_on_tab_kind():
    reg, groups = _make_registry()
    subgroups = {
        "exalted": "Currency",
        "divine": "Currency",
        "omen-of-whittling": "Omens",
        "omen-of-greater-exaltation": "Omens",
        "breach-splinter": "Breach",
        "simulacrum-splinter": "Delirium",
    }
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("mirror", "Mirror of Kalandra", "Currency", "Currency"),
            ("celestial-alloy", "Celestial Alloy", "Expedition", "Alloys"),
        ],
    )

    # C2: Sparse 1D Currency tab (2 orbs + 1 flex-slot Omen) must NOT claim private Ritual tab
    sparse_cur = [
        _row("Vault", "Exalted Orb", 50, x=6, y=0, max_stack=20),
        _row("Vault", "Divine Orb", 15, x=7, y=0, max_stack=10),
        _row("Vault", "Omen of Whittling", 5, x=40, y=0, max_stack=10),
    ]
    res_c2 = currencytab.observe_rows(sparse_cur, reg, groups, subgroups=subgroups)
    assert res_c2["state"] == "ok"
    assert "omen-of-greater-exaltation" not in res_c2["managed"]
    assert "mirror" not in res_c2["managed"]

    # C3: Tab with abstaining cross-tab splinters + 1 crafting-slot Exalted Orb must NOT claim Currency
    frag_with_ex = [
        _row("FragTab", "Breach Splinter", 500, x=0, y=0, max_stack=300),
        _row("FragTab", "Simulacrum Splinter", 400, x=1, y=0, max_stack=300),
        _row("FragTab", "Exalted Orb", 1, x=25, y=0, max_stack=20),
    ]
    res_c3 = currencytab.observe_rows(frag_with_ex, reg, groups, subgroups=subgroups)
    assert res_c3["state"] == "ok"
    assert "mirror" not in res_c3["managed"]

    # C4: Generic RePoE fallback classes (`StackableCurrency`, `Omen`) auto-sync their items
    # but never vote to claim private Expedition or Ritual tabs.
    fallback_exp = [
        _row("ArtTab", "Black Scythe Artifact", 2000, x=0, y=1, max_stack=1000)
    ]
    res_c4_exp = currencytab.observe_rows(
        fallback_exp, reg, groups, subgroups=subgroups
    )
    assert res_c4_exp["state"] == "ok"
    assert res_c4_exp["counts"]["black-scythe-artifact"][0] == 2000
    assert "celestial-alloy" not in res_c4_exp["managed"]

    fallback_omen = [
        _row("OmenTab", "Omen of Recombination", 15, x=36, y=0, max_stack=10)
    ]
    res_c4_omen = currencytab.observe_rows(
        fallback_omen, reg, groups, subgroups=subgroups
    )
    assert res_c4_omen["state"] == "ok"
    assert res_c4_omen["counts"]["omen-of-recombination"][0] == 15
    assert "omen-of-greater-exaltation" not in res_c4_omen["managed"]

    # Unnamed new-league items + 1 crafting-slot Exalted Orb must NOT claim private Currency tab
    unnamed_with_ex = [
        _row("MysteryTab", "Future League Relic", 50, x=30, y=0, max_stack=20),
        _row("MysteryTab", "Exalted Orb", 1, x=25, y=0, max_stack=20),
    ]
    res_unnamed = currencytab.observe_rows(
        unnamed_with_ex, reg, groups, subgroups=subgroups
    )
    assert res_unnamed["state"] == "ok"
    assert "mirror" not in res_unnamed["managed"]


def test_registry_group_meta_resolves_category_and_subcategory_from_same_metadata_id():
    reg = currencies.Registry()
    c = currencies.Currency("dual", "Dual Item", category="Fallback")
    c.metadata_ids = ["Metadata/A", "Metadata/B"]
    reg.by_id = {"dual": c}
    cats = {"Metadata/A": "Abyss"}
    subs = {"Metadata/B": "WrongSub", "Metadata/A": "Abyssal Bones"}
    grps, sbs = reg.group_meta(categories=cats, subcategories=subs)
    assert grps == {"dual": "Abyss"}
    assert sbs == {"dual": "Abyssal Bones"}


class _StubGraph(arbitrage.Graph):
    def __init__(self, league: str, vals: dict[str, float], *, market: bool = True):
        self.s = {"league": league}
        self._vals = vals
        self._market = market

    def has_market(self) -> bool:
        return self._market

    def values(self) -> dict[str, float]:
        return self._vals


def test_single_unit_frame0_breachlord_sac_and_priced_exchange_allowlist():
    """Single-unit frame=0 boss keys (Breachlord Sac: max=0) count ONLY when priced in
    `graph.values()`; unpriced items (Waystones, Wombgifts, untraded artifacts) are excluded
    without polluting `unnamed` or tab geometry."""
    reg, groups = _make_registry()
    subgroups = {"head-of-the-king": "Pinnacle Fragments"}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("breachlord-sac", "Breachlord Sac", "Breach", "Pinnacle Fragments"),
            ("waystone-16", "Waystone (Tier 16)", "Waystones", ""),
            ("banded-wombgift", "Banded Wombgift", "Breach", ""),
        ],
    )

    # Priced in live exchange graph -> tradable on Ange; unpriced or px <= 0 -> excluded.
    g = _StubGraph(
        "Conquerors of Wraeclast",
        {
            "exalted": 1.0,
            "breachlord-sac": 2771.4,
            "head-of-the-king": 1272.5,
            "waystone-16": 0.0,
        },
    )
    allowed = arbitrage.priced_trade_ids(g, "Conquerors of Wraeclast")
    assert allowed == frozenset({"exalted", "breachlord-sac", "head-of-the-king"})
    assert allowed is not None
    assert "waystone-16" not in allowed
    assert "banded-wombgift" not in allowed
    assert "black-scythe-artifact" not in allowed

    # Mismatched league or unseeded `{reference: 1.0}` graph returns None (safe fallback)
    assert arbitrage.priced_trade_ids(g, "Standard") is None
    assert (
        arbitrage.priced_trade_ids(
            _StubGraph("Conquerors of Wraeclast", {"exalted": 1.0}),
            "Conquerors of Wraeclast",
        )
        is None
    )
    assert arbitrage.priced_trade_ids(None, "Conquerors of Wraeclast") is None

    rows = [
        _row("24", "Breachlord Sac", 1, x=0, y=2, max_stack=0, frame=0),
        _row("24", "Head of the King", 4, x=4, y=2, max_stack=1, frame=0),
        _row("24", "Waystone (Tier 16)", 5, x=6, y=2, max_stack=0, frame=0),
        _row("24", "Banded Wombgift", 3, x=7, y=2, max_stack=20, frame=5),
        _row("24", "Black Scythe Artifact", 12, x=8, y=2, max_stack=1000, frame=5),
        _row("24", "Lunar Amulet", 1, x=9, y=2, max_stack=0, frame=0),
        # Tab holding ONLY unpriced non-Ange items must not qualify at all
        _row("MapsOnly", "Waystone (Tier 16)", 10, x=0, y=0, max_stack=0, frame=0),
    ]
    res = currencytab.observe_rows(
        rows, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res["state"] == "ok"
    assert res["tabs"] == ["24"]
    assert res["auto_tabs"] == ["24"]
    assert res["counts"]["breachlord-sac"][0] == 1
    assert res["counts"]["head-of-the-king"][0] == 4
    assert "waystone-16" not in res["counts"]
    assert "banded-wombgift" not in res["counts"]
    assert "black-scythe-artifact" not in res["counts"]
    assert "breachlord-sac" in res["managed"]
    assert "waystone-16" not in res["managed"]
    assert res["unnamed"] == []

    # Ignored non-exchange rows must not taint 1D Currency tab geometry (`y > 0` / `shared`).
    cur_rows = [
        _row("Vault", "Exalted Orb", 50, x=0, y=0, max_stack=20, frame=5),
        _row("Vault", "Divine Orb", 5, x=1, y=0, max_stack=20, frame=5),
        _row("Vault", "Chaos Orb", 40, x=2, y=0, max_stack=20, frame=5),
        _row("Vault", "Waystone (Tier 16)", 1, x=0, y=2, max_stack=0, frame=0),
    ]
    cur_allowed = frozenset({"exalted", "divine", "chaos"})
    res_cur = currencytab.observe_rows(
        cur_rows, reg, groups, subgroups=subgroups, exchange_ids=cur_allowed
    )
    assert res_cur["state"] == "ok"
    assert res_cur["tabs"] == ["Vault"]
    assert res_cur["counts"]["exalted"][0] == 50
    assert "waystone-16" not in res_cur["counts"]


def test_priced_trade_ids_requires_live_market_strict_league_and_finite_prices():
    """Review #1 & #9: stale-digest / scout-only graphs (`has_market() == False`) must return
    None instead of a >=5 ex partial allowlist, and league/price checks must fail closed."""
    scout_only = _StubGraph(
        "Conquerors of Wraeclast",
        {"exalted": 1.0, "divine": 320.0, "breachlord-sac": 2771.4},
        market=False,
    )
    assert arbitrage.priced_trade_ids(scout_only, "Conquerors of Wraeclast") is None

    blank_league = _StubGraph("", {"exalted": 1.0, "divine": 320.0})
    assert arbitrage.priced_trade_ids(blank_league, "Conquerors of Wraeclast") is None

    live_with_bad_px = _StubGraph(
        "Conquerors of Wraeclast",
        {
            "exalted": 1.0,
            "divine": 320.0,
            "inf-item": float("inf"),
            "bool-item": True,
            "nan-item": float("nan"),
        },
    )
    allowed = arbitrage.priced_trade_ids(
        live_with_bad_px, "  Conquerors of Wraeclast  "
    )
    assert allowed == frozenset({"exalted", "divine"})


def test_unstacked_frame0_rejected_when_exchange_ids_is_none():
    """Review #5: falling back to `exchange_ids=None` must still drop unstacked `frame=0, max=0`
    registry items (waystones, reliquary keys) instead of failing open into counts/geometry."""
    reg, groups = _make_registry()
    subgroups = {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("waystone-16", "Waystone (Tier 16)", "Waystones", ""),
            ("breachlord-sac", "Breachlord Sac", "Breach", "Pinnacle Fragments"),
        ],
    )
    rows = [
        _row("MapsOnly", "Waystone (Tier 16)", 5, x=0, y=0, max_stack=0, frame=0),
        _row("Vault", "Exalted Orb", 50, x=0, y=0, max_stack=20, frame=5),
        _row("Vault", "Divine Orb", 5, x=1, y=0, max_stack=20, frame=5),
        _row("Vault", "Chaos Orb", 40, x=2, y=0, max_stack=20, frame=5),
        _row("Vault", "Waystone (Tier 16)", 1, x=0, y=2, max_stack=0, frame=0),
        _row("24", "Breachlord Sac", 1, x=0, y=2, max_stack=0, frame=0),
    ]
    res = currencytab.observe_rows(rows, reg, groups, subgroups=subgroups)
    assert res["state"] == "ok"
    assert res["tabs"] == ["Vault"]
    assert res["auto_tabs"] == ["Vault"]
    assert "waystone-16" not in res["counts"]
    assert "breachlord-sac" not in res["counts"]


def test_ignored_frame5_and_frame4_rows_prevent_false_currency_claim_and_preserve_geometry():
    """Review #3 & #4: excluded frame=5 stackables and frame=4 support gems must stay out of
    counts/unnamed while still preventing false Currency claims, preserving specialty slot_proof,
    and failing closed on same-name 2D tab collisions."""
    reg, groups = _make_registry()
    subgroups = {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("mirror", "Mirror of Kalandra", "Currency", "Currency"),
            ("verisium", "Verisium", "Expedition", "Verisium"),
            ("banded-wombgift", "Banded Wombgift", "Breach", ""),
        ],
    )
    allowed = frozenset({"exalted", "divine", "chaos", "mirror", "verisium"})

    # (a) Public non-Currency tab with unpriced frame=5 items / frame=4 support gem + 1 crafting
    # slot Exalted Orb at (x=25, y=0) MUST NOT claim Currency or manage private Currency items.
    crafting_only = [
        _row("BreachTab", "Banded Wombgift", 3, x=2, y=0, max_stack=20, frame=5),
        _row("BreachTab", "Exalted Orb", 1, x=25, y=0, max_stack=20, frame=5),
    ]
    res_a = currencytab.observe_rows(
        crafting_only, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res_a["state"] == "ok"
    assert "divine" not in res_a["managed"]
    assert "mirror" not in res_a["managed"]

    gem_with_craft = [
        _row("GemTab", "Heightened Curse", 1, x=1, y=0, max_stack=0, frame=4),
        _row("GemTab", "Exalted Orb", 1, x=25, y=0, max_stack=20, frame=5),
    ]
    res_gem = currencytab.observe_rows(
        gem_with_craft, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res_gem["state"] == "ok"
    assert "divine" not in res_gem["managed"]
    assert "mirror" not in res_gem["managed"]

    # (b) 2D Expedition tab whose overstack proof (2000/1000) is on unpriced Black Scythe Artifact
    # must retain slot_proof -> auto_tabs.
    exp_rows = [
        _row("Exp", "Verisium", 500, x=0, y=0, max_stack=1000, frame=5),
        _row("Exp", "Black Scythe Artifact", 2000, x=4, y=1, max_stack=1000, frame=5),
    ]
    res_b = currencytab.observe_rows(
        exp_rows, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res_b["state"] == "ok"
    assert res_b["auto_tabs"] == ["Exp"]
    assert "black-scythe-artifact" not in res_b["counts"]

    # (c) 1D Currency tab sharing a name with a 2D normal tab holding an unpriced frame=5 stackable
    # or frame=4 support gem at y > 0 must fail closed (`shared=True` -> excluded from auto_tabs).
    shared_rows = [
        _row("Vault", "Exalted Orb", 50, x=0, y=0, max_stack=20, frame=5),
        _row("Vault", "Divine Orb", 5, x=1, y=0, max_stack=20, frame=5),
        _row("Vault", "Chaos Orb", 40, x=2, y=0, max_stack=20, frame=5),
        _row("Vault", "Black Scythe Artifact", 12, x=1, y=4, max_stack=1000, frame=5),
    ]
    res_c = currencytab.observe_rows(
        shared_rows, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res_c["state"] == "ok"
    assert res_c["auto_tabs"] == []


def test_resolve_name_prefers_exchange_id_on_duplicate_display_name_or_base_collision():
    """Review #8: when duplicate display names or base-vs-name collisions exist, resolve_name
    must prefer the priced/exchange ID instead of resolving to an unpriced duplicate and dropping."""
    reg, groups = _make_registry()
    reg.by_id["dup-unpriced"] = currencies.Currency("dup-unpriced", "Flux Orb")
    reg.by_id["dup-priced"] = currencies.Currency("dup-priced", "Flux Orb")
    reg._static_ids.add("dup-unpriced")
    groups["dup-unpriced"] = "Currency"
    groups["dup-priced"] = "Currency"
    reg.by_id["base-unpriced"] = currencies.Currency("base-unpriced", "Uncut Gem")
    reg.by_id["name-priced"] = currencies.Currency(
        "name-priced", "Uncut Gem (Level 20)"
    )
    groups["base-unpriced"] = "Gems"
    groups["name-priced"] = "Gems"
    reg._stems_n = -1

    allowed = frozenset({"exalted", "dup-priced", "name-priced"})
    rows = [
        _row("Vault", "Exalted Orb", 50, x=0, y=0, max_stack=20, frame=5),
        _row("Vault", "Flux Orb", 3, x=1, y=0, max_stack=20, frame=5),
        {
            **_row("Gems", "Uncut Gem (Level 20)", 2, x=0, y=1, max_stack=0, frame=5),
            "base": "Uncut Gem",
            "name": "Uncut Gem (Level 20)",
        },
    ]
    res = currencytab.observe_rows(rows, reg, groups, exchange_ids=allowed)
    assert res["counts"]["dup-priced"][0] == 3
    assert res["counts"]["name-priced"][0] == 2


def test_review_regressions_art_first_specialty_majority_shared_1d_and_none_fallback_managed():
    """Review regressions:
    1. _pick_id checks exact CDN icon art BEFORE preferred_ids so non-exchange dup-a (TwinA)
       is never misattributed to exchange dup-b (TwinB).
    2. Excluded frame=5 items / frame=4 gems count against specialty_majority so a non-specialty
       tab with 1 stray Essence never claims Essences.
    3. Excluded 2D-group items in a colliding normal tab never flip has_2d_specialty on a 1D
       Essence/Delirium/Ritual tab.
    4. When exchange_ids is None, Pinnacle Fragments / Reliquary Keys are not marked managed
       (preventing wipe of previously synced Breachlord Sac on cold fallback).
    """
    reg, groups = _make_registry()
    subgroups = {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"}
    _add_items(
        reg,
        groups,
        subgroups,
        [
            ("essence-of-horror", "Essence of Horror", "Essences", "Essences"),
            ("essence-of-hysteria", "Essence of Hysteria", "Essences", "Essences"),
            ("bloodstone-of-sevira", "Bloodstone of Sevira", "Forgemarks", ""),
            ("banded-wombgift", "Banded Wombgift", "Breach", ""),
            ("breachlord-sac", "Breachlord Sac", "Breach", "Pinnacle Fragments"),
            (
                "call-of-the-shadows",
                "Call of the Shadows",
                "Fragments",
                "Pinnacle Fragments",
            ),
        ],
    )
    reg.by_id["dup-a"] = currencies.Currency(
        "dup-a", "Twin Orb", icon=_cdn_icon("2DItems/Currency/TwinA")
    )
    reg.by_id["dup-b"] = currencies.Currency(
        "dup-b", "Twin Orb", icon=_cdn_icon("2DItems/Currency/TwinB")
    )
    groups["dup-a"] = "Currency"
    groups["dup-b"] = "Currency"
    reg._stems_n = -1

    allowed = frozenset(
        {"exalted", "dup-b", "essence-of-horror", "essence-of-hysteria"}
    )

    # 1. Non-exchange dup-a with TwinA art must resolve to dup-a (excluded), NOT dup-b!
    rows_art = [
        _row("Vault", "Exalted Orb", 50, x=0, y=0, max_stack=20, frame=5),
        {
            **_row("Vault", "Twin Orb", 7, x=1, y=0, max_stack=20, frame=5),
            "icon": _cdn_icon("2DItems/Currency/TwinA"),
        },
    ]
    res_art = currencytab.observe_rows(
        rows_art, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert "dup-b" not in res_art["counts"]

    # 2. Non-specialty tab with 5 excluded items + 1 stray Essence must NOT claim Essences!
    rows_stray = [
        _row("Misc", "Bloodstone of Sevira", 10, x=25, y=0, max_stack=10, frame=5),
        _row("Misc", "Banded Wombgift", 5, x=26, y=0, max_stack=20, frame=5),
        _row("Misc", "Black Scythe Artifact", 50, x=27, y=0, max_stack=1000, frame=5),
        _row("Misc", "Essence of Horror", 1, x=0, y=0, max_stack=20, frame=5),
    ]
    res_stray = currencytab.observe_rows(
        rows_stray, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res_stray["auto_tabs"] == []
    assert "essence-of-hysteria" not in res_stray["managed"]

    # 3. 1D Essence tab sharing name with 2D tab holding excluded Black Scythe Artifact (StackableCurrency)
    #    or Banded Wombgift (Breach) at y=4 must fail closed (shared=True -> auto_tabs == []).
    rows_ess_shared = [
        _row("Ess", "Essence of Horror", 50, x=0, y=0, max_stack=20, frame=5),
        _row("Ess", "Banded Wombgift", 3, x=1, y=4, max_stack=20, frame=5),
    ]
    res_ess = currencytab.observe_rows(
        rows_ess_shared, reg, groups, subgroups=subgroups, exchange_ids=allowed
    )
    assert res_ess["auto_tabs"] == []
    assert "essence-of-hysteria" not in res_ess["managed"]

    # 4. exchange_ids=None fallback: Fragments tab with overstacked Call of the Shadows must NOT
    #    mark unverified frame=0 Pinnacle Fragments (breachlord-sac) as managed.
    rows_frag_none = [
        _row("24", "Call of the Shadows", 5, x=0, y=0, max_stack=1, frame=0),
        _row("24", "Breachlord Sac", 1, x=1, y=2, max_stack=0, frame=0),
    ]
    res_frag = currencytab.observe_rows(
        rows_frag_none, reg, groups, subgroups=subgroups, exchange_ids=None
    )
    assert "breachlord-sac" not in res_frag["counts"]
    assert "breachlord-sac" not in res_frag["managed"]

    # 5. exchange_ids=None fallback with a tab holding ONLY unstacked frame=0 Breachlord Sac:
    #    even though that tab has empty `counts` and does not qualify, `unverified_normal` MUST
    #    still collect `breachlord-sac` so `capital_from_tab` preserves it instead of wiping to 0.
    rows_boss_only = [
        _row("Vault", "Exalted Orb", 50, x=0, y=0, max_stack=20, frame=5),
        _row("Vault", "Divine Orb", 10, x=1, y=0, max_stack=20, frame=5),
        _row("Vault", "Chaos Orb", 40, x=2, y=0, max_stack=20, frame=5),
        _row("Vault", "Vaal Orb", 30, x=3, y=0, max_stack=20, frame=5),
        _row("BossKeys", "Breachlord Sac", 1, x=0, y=0, max_stack=0, frame=0),
    ]
    res_boss_only = currencytab.observe_rows(
        rows_boss_only, reg, groups, subgroups=subgroups, exchange_ids=None
    )
    assert res_boss_only["state"] == "ok"
    assert "breachlord-sac" in res_boss_only["unverified_normal"]
    assert "breachlord-sac" not in res_boss_only["managed"]
