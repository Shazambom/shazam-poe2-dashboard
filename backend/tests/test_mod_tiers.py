"""Tests for GET /api/mods/tiers and modpool.tiers() projection."""

from __future__ import annotations

import json

from fastapi.testclient import TestClient

from app import db, main, modpool


def _seed_sample_pools() -> None:
    ring_data = {
        "sections": [
            {
                "id": "base",
                "title": None,
                "floored": True,
                "prefix": [
                    {
                        "id": "prefix:IncreasedLife",
                        "text": "+# to maximum Life",
                        "tags": ["life"],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "Virile",
                                "ilvl": 54,
                                "text": "+(120–139) to maximum Life",
                            },
                            {
                                "tier": 2,
                                "name": "Athlete's",
                                "ilvl": 44,
                                "text": "+(100–119) to maximum Life",
                            },
                        ],
                    },
                    {
                        "id": "prefix:ItemRarity",
                        "text": "#% increased Rarity of Items found",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "Dragon's",
                                "ilvl": 62,
                                "text": "(21–25)% increased Rarity of Items found",
                            },
                        ],
                    },
                    {
                        "id": "prefix:HybridPhysAcc",
                        "text": "#% increased Physical Damage\n+# to Accuracy Rating",
                        "tags": ["physical"],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "Dictator's",
                                "ilvl": 82,
                                "text": "(75–79)% increased Physical Damage\n+(175–200) to Accuracy Rating",
                            },
                        ],
                    },
                ],
                "suffix": [
                    {
                        "id": "suffix:ItemRarity",
                        "text": "#% increased Rarity of Items found",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "of Excavation",
                                "ilvl": 62,
                                "text": "(21–25)% increased Rarity of Items found",
                            },
                        ],
                    },
                ],
            },
            {
                "id": "corrupted",
                "title": "Corrupted",
                "floored": False,
                "corrupted": [
                    {
                        "id": "corrupted:AllRes",
                        "text": "+#% to all Elemental Resistances",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "Vaal",
                                "ilvl": 1,
                                "text": "+(5–8)% to all Elemental Resistances",
                            },
                        ],
                    },
                ],
            },
        ],
        "tags": [],
        "grants": {},
    }
    bow_data = {
        "sections": [
            {
                "id": "base",
                "title": None,
                "floored": True,
                "prefix": [
                    {
                        "id": "prefix:FireDamage",
                        "text": "Adds # to # Fire Damage",
                        "tags": ["fire"],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "Flaring",
                                "ilvl": 77,
                                "text": "Adds (88–101) to (133–154) Fire Damage",
                            },
                            {
                                "tier": 2,
                                "name": "Incinerating",
                                "ilvl": 65,
                                "text": "Adds (62–85) to (101–129) Fire Damage",
                            },
                        ],
                    },
                ],
                "suffix": [
                    {
                        "id": "suffix:SkillLevel",
                        "text": "+# to Level of all Projectile Skills",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "of the Marksman",
                                "ilvl": 81,
                                "text": "+5 to Level of all Projectile Skills",
                            },
                        ],
                    },
                    {
                        "id": "suffix:MidPlus",
                        "text": "Bow Attacks have +#% Surpassing chance",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "of Surpassing",
                                "ilvl": 70,
                                "text": "Bow Attacks have +(15–20)% Surpassing chance",
                            },
                        ],
                    },
                    {
                        "id": "suffix:ReversedReduced",
                        "text": "#% reduced Attribute Requirements",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "of Ease",
                                "ilvl": 50,
                                "text": "(25–23)% reduced Attribute Requirements",
                            },
                        ],
                    },
                    {
                        "id": "suffix:NegRange",
                        "text": "-#% to Fire Resistance",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "of Ash",
                                "ilvl": 1,
                                "text": "-(15–12)% to Fire Resistance",
                            },
                        ],
                    },
                    {
                        "id": "suffix:NonRangeTwoNums",
                        "text": "#% chance to fire 2 additional Projectiles",
                        "tags": [],
                        "tiers": [
                            {
                                "tier": 1,
                                "name": "of Volley",
                                "ilvl": 70,
                                "text": "(16–20)% chance to fire 2 additional Projectiles",
                            },
                        ],
                    },
                ],
            },
        ],
        "tags": [],
        "grants": {},
    }
    with db.tx() as c:
        c.execute("DELETE FROM mod_pools")
        c.execute(
            "INSERT INTO mod_pools(id, name, class, domain, keywords, data) VALUES (?,?,?,?,?,?)",
            (
                "ring",
                "Rings",
                "Rings",
                "item",
                json.dumps(["Breach Ring", "Iron Ring"]),
                json.dumps(ring_data),
            ),
        )
        c.execute(
            "INSERT INTO mod_pools(id, name, class, domain, keywords, data) VALUES (?,?,?,?,?,?)",
            (
                "bow",
                "Bows",
                "Bows",
                "item",
                json.dumps(["Dualstring Bow"]),
                json.dumps(bow_data),
            ),
        )


def test_modpool_tiers_projects_base_single_line_ranges_and_preserves_dual_affix():
    _seed_sample_pools()
    out = modpool.tiers()
    assert set(out["pools"].keys()) == {"ring", "bow"}

    ring = out["pools"]["ring"]
    assert ring["class"] == "Rings"
    assert ring["domain"] == "item"
    assert ring["bases"] == ["Breach Ring", "Iron Ring"]

    # Single-range explicit mod normalized without leading '+'
    assert ring["mods"]["# to maximum life"] == [
        {"side": "p", "tiers": [[1, 120, 139], [2, 100, 119]]}
    ]
    # Dual-family explicit mod preserves both prefix ('p') and suffix ('s')
    assert ring["mods"]["#% increased rarity of items found"] == [
        {"side": "p", "tiers": [[1, 21, 25]]},
        {"side": "s", "tiers": [[1, 21, 25]]},
    ]
    # Multiline hybrid and non-base (corrupted) mods are omitted
    assert not any("\n" in k for k in ring["mods"])
    assert "#% to all elemental resistances" not in ring["mods"]

    # Dual-range and fixed-value mods on Bow
    bow = out["pools"]["bow"]
    assert bow["mods"]["adds # to # fire damage"] == [
        {"side": "p", "tiers": [[1, 88, 101, 133, 154], [2, 62, 85, 101, 129]]}
    ]
    assert bow["mods"]["# to level of all projectile skills"] == [
        {"side": "s", "tiers": [[1, 5, 5]]}
    ]
    # Mid-string '+' before '#' stripped, reversed (25-23) normalized, -(15-12) negated, non-range 2-num skipped
    assert bow["mods"]["bow attacks have #% surpassing chance"] == [
        {"side": "s", "tiers": [[1, 15, 20]]}
    ]
    assert bow["mods"]["#% reduced attribute requirements"] == [
        {"side": "s", "tiers": [[1, 23, 25]]}
    ]
    assert bow["mods"]["-#% to fire resistance"] == [
        {"side": "s", "tiers": [[1, -15, -12]]}
    ]
    assert "#% chance to fire 2 additional projectiles" not in bow["mods"]


def test_get_api_mods_tiers_supports_etag_304_and_invalidates_on_db_write():
    _seed_sample_pools()
    client = TestClient(main.app)
    r1 = client.get("/api/mods/tiers")
    assert r1.status_code == 200
    etag = r1.headers.get("etag")
    assert etag
    assert "ring" in r1.json()["pools"]

    r2 = client.get("/api/mods/tiers", headers={"If-None-Match": etag})
    assert r2.status_code == 304

    with db.tx() as c:
        c.execute("DELETE FROM mod_pools WHERE id = 'bow'")
    r3 = client.get("/api/mods/tiers", headers={"If-None-Match": etag})
    assert r3.status_code == 200
    assert "bow" not in r3.json()["pools"]
    assert r3.headers.get("etag") != etag
