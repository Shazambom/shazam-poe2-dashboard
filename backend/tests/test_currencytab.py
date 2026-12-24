"""Pure tests for Currency stash tab isolation, filtering, and name-to-id mapping (`app.currencytab`).

DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_currencytab.py -q
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/

from app import currencies, currencytab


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


def test_dump_tab_is_ignored_beside_currency_tab_and_rejected_alone():
    reg, groups = _make_registry()
    dump = [
        _row("Dump", "Exalted Orb", 20, x=0, y=0, max_stack=20),
        _row("Dump", "Divine Orb", 5, x=1, y=0, max_stack=10),
        _row("Dump", "Chaos Orb", 15, x=2, y=0, max_stack=20),
        _row("Dump", "Vaal Orb", 10, x=0, y=3, max_stack=20),
    ]
    alone = currencytab.observe_rows(dump, reg, groups)
    assert alone["state"] == "none"
    assert alone["counts"] == {}

    both = currencytab.observe_rows(_vault_rows() + dump, reg, groups)
    assert both["state"] == "ok"
    assert both["tab"] == "Vault"
    assert both["counts"]["exalted"][0] == 248


def test_top_row_only_dump_tab_with_no_slot_proof_is_rejected():
    reg, groups = _make_registry()
    top_row_dump = [
        _row("Dump", "Exalted Orb", 20, x=0, y=0, max_stack=20),
        _row("Dump", "Divine Orb", 5, x=1, y=0, max_stack=10),
        _row("Dump", "Chaos Orb", 15, x=2, y=0, max_stack=20),
        _row("Dump", "Vaal Orb", 10, x=3, y=0, max_stack=20),
    ]
    res = currencytab.observe_rows(top_row_dump, reg, groups)
    assert res["state"] == "none"
    assert res["counts"] == {}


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


def test_overstacked_socketables_runes_tab_is_ignored_unless_named():
    reg, groups = _make_registry()
    runes_tab = [
        _row("Runes", "Iron Rune", 45, x=1, y=0, max_stack=10),
        _row("Runes", "Soul Core of Azcapa", 12, x=30, y=0, max_stack=10),
    ]
    alone = currencytab.observe_rows(runes_tab, reg, groups)
    assert alone["state"] == "none"
    assert alone["counts"] == {}

    named = currencytab.observe_rows(runes_tab, reg, groups, custom_tabs=["  runes  "])
    assert named["state"] == "ok"
    assert named["tabs"] == ["Runes"]
    assert named["auto_tabs"] == []
    assert named["counts"]["iron-rune"][0] == 45
    assert named["counts"]["soul-core-of-azcapa"][0] == 12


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


def test_custom_tab_names_sync_2d_dump_tab_sum_without_double_counting_and_ignore_gear():
    reg, groups = _make_registry()
    dump = [
        _row(
            "Dump", "Chaos Orb", 15, x=0, y=0, max_stack=20, at="2026-12-23T22:20:00Z"
        ),
        _row("Dump", "Chaos Orb", 5, x=1, y=5, max_stack=20, at="2026-12-23T22:12:00Z"),
        _row("Dump", "Head of the King", 1, x=2, y=3, max_stack=1, frame=0),
        # Non-exchange items must never enter counts even in a named custom tab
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
    # Passing "vault" (already auto-detected) and "dump" must not double-count Vault
    res = currencytab.observe_rows(
        _vault_rows() + dump, reg, groups, custom_tabs=["  dump ", "VAULT"]
    )
    assert res["state"] == "ok"
    assert set(res["tabs"]) == {"Vault", "Dump"}
    assert res["auto_tabs"] == ["Vault"]
    assert res["counts"]["chaos"] == (71, "2026-12-23T22:20:00Z")  # 51 + 15 + 5
    assert res["counts"]["exalted"][0] == 248  # not doubled!
    assert res["counts"]["head-of-the-king"][0] == 1
    assert all("amulet" not in k and "ultimatum" not in k for k in res["counts"])


def test_colliding_auto_tab_is_skipped_when_other_clean_specialty_tabs_exist():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        # Colliding Essence tab (duplicate (x, y) slot)
        _row("23", "Perfect Essence of Enhancement", 21, x=49, y=0, max_stack=10),
        _row("23", "Perfect Essence of Enhancement", 5, x=49, y=0, max_stack=10),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "ok"
    assert res["tabs"] == ["Vault"]
    assert res["skipped_shared"] == ["23"]
    assert (
        res["counts"]["perfect-essence-of-enhancement"][0] == 2
    )  # only Vault's 2, not colliding 23


def test_colliding_1d_essence_or_delirium_tab_with_2d_normal_tab_returns_shared():
    reg, groups = _make_registry()
    essence_collision = [
        _row("23", "Perfect Essence of Enhancement", 21, x=49, y=0, max_stack=10),
        _row("23", "Chaos Orb", 10, x=0, y=5, max_stack=20),
    ]
    res1 = currencytab.observe_rows(essence_collision, reg, groups)
    assert res1["state"] == "shared"
    assert res1["counts"] == {}

    delirium_collision = [
        _row("Delirium", "Diluted Liquid Greed", 5, x=49, y=0, max_stack=10),
        _row("Delirium", "Chaos Orb", 10, x=1, y=5, max_stack=20),
    ]
    res2 = currencytab.observe_rows(delirium_collision, reg, groups)
    assert res2["state"] == "shared"
    assert res2["counts"] == {}


def test_two_tabs_sharing_same_name_returns_shared_and_writes_nothing():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        # Duplicate slot coordinate (x=6, y=0) proves two public tabs share the name "Vault"
        _row("Vault", "Chaos Orb", 10, x=6, y=0, max_stack=20),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "shared"
    assert res["counts"] == {}


def test_same_name_mixed_with_2d_grid_row_returns_shared():
    reg, groups = _make_registry()
    rows = _vault_rows() + [
        _row("Vault", "Chaos Orb", 10, x=1, y=4, max_stack=20),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "shared"
    assert res["counts"] == {}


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


def test_sparse_currency_tab_colliding_with_2d_tab_is_flagged_shared():
    reg, groups = _make_registry()
    rows = [
        _row("Stash", "Exalted Orb", 50, x=6, y=0, max_stack=20),
        _row("Stash", "Chaos Orb", 10, x=0, y=5, max_stack=20),
    ]
    res = currencytab.observe_rows(rows, reg, groups)
    assert res["state"] == "shared"
    assert res["skipped_shared"] == ["Stash"]
    assert res["counts"] == {}
