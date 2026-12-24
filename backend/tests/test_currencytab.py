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
    reg, groups = _make_registry()
    essence_tab = [
        _row(
            "Essences", "Perfect Essence of Enhancement", 150, x=30, y=0, max_stack=10
        ),
        _row("Essences", "Chaos Orb", 1, x=25, y=0, max_stack=20),
    ]
    res = currencytab.observe_rows(essence_tab, reg, groups)
    assert res["state"] == "none"
    assert res["counts"] == {}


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
