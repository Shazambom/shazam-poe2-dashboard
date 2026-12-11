"""The league-history crawl decides up front which items it will fetch, so the loading orb counts
fetch candidates only: a seeded client that skips a whole league shows nothing to do, not
"crawling 500/500" of bookkeeping (docs/bugs/2026-09-25-windows-seed-never-applied.md).

    DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_leaguehistory.py -q
"""

import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from app import leaguehistory as lh

NOW = 1_790_000_000.0


def _plan(**kw):
    args: dict[str, Any] = {
        "item_ids": [1, 2, 3, 4],
        "current": False,
        "force": False,
        "stored": set(),
        "complete": set(),
        "fetched_at": {},
        "now": NOW,
    }
    args.update(kw)
    return lh.plan_league(**args)


def test_a_past_league_fetches_only_what_is_not_marked_complete():
    todo, tally = _plan(complete={1, 2})
    assert todo == [3, 4]
    assert tally == {"complete": 2, "fresh": 0}


def test_a_current_league_skips_items_stored_and_fetched_within_the_refresh_window():
    todo, tally = _plan(
        current=True,
        stored={1, 2, 3},
        fetched_at={1: NOW - 60, 2: NOW - lh.REFRESH_S - 1},
    )
    assert todo == [2, 3, 4], "2 is stale, 3 was never fetched here, 4 is not stored"
    assert tally == {"complete": 0, "fresh": 1}


def test_a_current_league_ignores_complete_marks_and_a_past_league_ignores_freshness():
    assert _plan(current=True, complete={1, 2, 3, 4})[0] == [1, 2, 3, 4], (
        "a league still running is never final"
    )
    assert _plan(
        current=False, stored={1, 2, 3, 4}, fetched_at=dict.fromkeys(range(1, 5), NOW)
    )[0] == [1, 2, 3, 4]


def test_force_fetches_everything_and_keeps_the_order():
    todo, tally = _plan(item_ids=[4, 1, 3], force=True, complete={1, 3, 4})
    assert todo == [4, 1, 3] and tally == {"complete": 0, "fresh": 0}


def test_marks_read_a_league_bookkeeping_in_one_pass():
    from app import db

    db.kv_set("lh_complete:MarksTest:7", True)
    db.kv_set("lh_complete:MarksTest:8", False)
    db.kv_set("lh_fetch:MarksTest:7", 123.0)
    db.kv_set("lh_complete:MarksOther:7", True)
    complete, fetched_at = lh._marks("MarksTest")
    assert complete == {7} and fetched_at == {7: 123.0}


def test_every_fetch_is_a_heartbeat_so_a_league_with_nothing_to_do_never_reads_as_stalled(
    monkeypatch,
):
    """Between leagues the crawl only fetches item universes (no per-item ticks any more); the
    orb's stall rule (no tick for 30 s) must see those fetches."""
    import asyncio

    from app import gateway

    class R:
        def raise_for_status(self):
            pass

        def json(self):
            return {"ok": True}

    async def fake(*a, **k):
        return R()

    monkeypatch.setattr(gateway, "request", fake)
    lh.progress["updated"] = NOW - 999
    monkeypatch.setattr(lh.time, "time", lambda: NOW)
    assert asyncio.run(lh._get("/x")) == {"ok": True}
    assert lh.progress["updated"] == NOW


def test_the_orb_calls_a_crawl_stalled_only_past_the_longest_rate_wait(monkeypatch):
    """poe2scout allows 20 requests a minute: a league's universe fetch can wait 40 s for the
    next slot with nothing to tick. That is not a stalled crawl."""
    from app import main

    lh.progress.update(
        {
            "running": True,
            "phase": "crawling",
            "updated": NOW - 45,
            "league_total": 0,
            "league_done": 0,
        }
    )
    monkeypatch.setattr(main.time, "time", lambda: NOW)
    assert main.backfill_status()["phase"] == "crawling"
    lh.progress["updated"] = NOW - main.STALL_S - 1
    assert main.backfill_status()["phase"] == "stalled"


def test_permanent_hardcore_and_early_access_leagues_are_skipped(monkeypatch):
    """PoE 2 1.0 splits Early Access into a permanent realm (e.g. Early Access Standard) and adds
    SSF / HC SSF / Solo Self-Found variants: never treat them as softcore challenge leagues."""
    import asyncio

    permanent_variants = (
        "Standard",
        "Hardcore",
        "SSF Standard",
        "Standard SSF",
        "HC SSF Standard",
        "Solo Self-Found Standard",
        "SSF Hardcore",
        "Hardcore SSF",
        "HC SSF",
        "Solo Self-Found Hardcore",
        "Hardcore Solo Self-Found",
        "Standard (Ruthless)",
        "Hardcore (Ruthless)",
        "SSF Hardcore (Ruthless)",
        "Early Access",
        "Early Access Standard",
        "Early Access Hardcore",
        "Standard (Early Access)",
        "Hardcore (Early Access)",
        "HC Early Access",
        "Hardcore Early Access",
        "SSF Early Access",
        "Early Access SSF",
        "HC SSF Early Access",
        "Solo Self-Found Early Access",
    )
    for name in permanent_variants:
        assert lh.is_permanent_league(name), f"should treat {name!r} as permanent"
        assert lh.is_skipped_league(name), f"should skip permanent {name!r}"

    skipped_challenge_variants = (
        "HC Forbidden Rites",
        "Hardcore Forbidden Rites",
        "Forbidden Rites Hardcore",
        "Forbidden Rites HC",
        "HC Conquerors of Wraeclast",
        "HC Dawn of the Hunt",
        "SSF Conquerors of Wraeclast",
        "Conquerors of Wraeclast SSF",
        "Solo Self-Found Conquerors of Wraeclast",
        "Conquerors of Wraeclast Solo Self-Found",
        "HC SSF Conquerors of Wraeclast",
        "SSF HC Conquerors of Wraeclast",
        "Hardcore SSF Conquerors of Wraeclast",
        "HC Solo Self-Found Conquerors of Wraeclast",
        "Conquerors of Wraeclast HC SSF",
        "SSF Forbidden Rites",
        "HC SSF Forbidden Rites",
    )
    for name in skipped_challenge_variants:
        assert lh.is_skipped_league(name), f"should skip {name!r}"
        assert not lh.is_permanent_league(name), (
            f"challenge variant {name!r} must not be treated as permanent"
        )

    softcore_challenge_leagues = (
        "Conquerors of Wraeclast",
        "Conquerors of Wraeclast Standard",
        "Forbidden Rites",
        "Runes of Aldur",
        "Dawn of the Hunt",
        "Raise the Standard",
    )
    for name in softcore_challenge_leagues:
        assert not lh.is_skipped_league(name), f"should keep {name!r}"
        assert not lh.is_permanent_league(name), (
            f"should not treat {name!r} as permanent"
        )

    for private_name in (
        "Friends (PL99999)",
        "friends (pl12345)",
        "Standard (PL12345)",
        "Hardcore (PL12345)",
        "Early Access (PL12345)",
        "SSF Friends (PL12345)",
        "HC Friends (PL12345)",
    ):
        assert not lh.is_permanent_league(private_name), (
            f"private league {private_name!r} must not be permanent"
        )
        assert lh.is_skipped_league(private_name), (
            f"private league {private_name!r} must be skipped"
        )
        assert lh.is_private_league(private_name), (
            f"private league {private_name!r} must be recognized as private"
        )

    for blank in ("", "   "):
        assert not lh.is_permanent_league(blank)
        assert lh.is_skipped_league(blank)

    async def fake_get(path):
        assert path == "/Leagues"
        return [
            {"Value": "SSF Conquerors of Wraeclast"},
            {"Value": "HC SSF Conquerors of Wraeclast"},
            {"Value": "Solo Self-Found Conquerors of Wraeclast"},
            {"Value": "Conquerors of Wraeclast"},
            {"Value": "HC Conquerors of Wraeclast"},
            {"Value": "Conquerors of Wraeclast Hardcore"},
            {"Value": "Standard"},
            {"Value": "SSF Standard"},
            {"Value": "Early Access Standard"},
            {"Value": "SSF Early Access"},
            {"Value": "Standard (Early Access)"},
            {"Value": "Hardcore"},
            {"Value": "Conquerors of Wraeclast Standard"},
        ]

    monkeypatch.setattr(lh, "_get", fake_get)
    kept = [league_row["Value"] for league_row in asyncio.run(lh._leagues())]
    assert kept == ["Conquerors of Wraeclast", "Conquerors of Wraeclast Standard"]


def test_base_league_name_strips_edge_mode_modifiers_and_preserves_casing():
    cases = [
        ("HC Forbidden Rites", "Forbidden Rites"),
        ("Hardcore Forbidden Rites", "Forbidden Rites"),
        ("Forbidden Rites Hardcore", "Forbidden Rites"),
        ("Forbidden Rites HC", "Forbidden Rites"),
        ("SSF Conquerors of Wraeclast", "Conquerors of Wraeclast"),
        ("Conquerors of Wraeclast SSF", "Conquerors of Wraeclast"),
        ("Solo Self-Found Conquerors of Wraeclast", "Conquerors of Wraeclast"),
        ("HC SSF Conquerors of Wraeclast", "Conquerors of Wraeclast"),
        ("SSF HC Conquerors of Wraeclast", "Conquerors of Wraeclast"),
        ("HC Solo Self-Found Conquerors of Wraeclast", "Conquerors of Wraeclast"),
        ("SSF Forbidden Rites HC", "Forbidden Rites"),
        ("Forbidden Rites HC SSF", "Forbidden Rites"),
        ("Conquerors of Wraeclast Standard", "Conquerors of Wraeclast Standard"),
        ("Raise the Standard", "Raise the Standard"),
        ("Hardcore", ""),
        ("HC SSF", ""),
        ("SSF Hardcore", ""),
        ("Hardcore (Ruthless)", "Hardcore (Ruthless)"),
        ("SSF Hardcore (Ruthless)", "Hardcore (Ruthless)"),
        ("", ""),
        ("   ", ""),
    ]
    for raw, expected in cases:
        assert lh.base_league_name(raw) == expected, f"base_league_name({raw!r})"


def test_parenthesized_permanent_realms_vs_parenthesized_challenge_leagues():
    permanent_parenthesized = (
        "Hardcore SSF (Ruthless)",
        "HC (Ruthless)",
        "HC SSF (Ruthless)",
        "Standard SSF (Ruthless)",
        "SSF Hardcore (Ruthless)",
        "Hardcore Solo Self-Found (Ruthless)",
        "Hardcore (Legacy)",
        "Standard (Legacy)",
    )
    for name in permanent_parenthesized:
        assert lh.is_permanent_league(name), f"{name!r} should be permanent"
        assert lh.is_skipped_league(name), f"{name!r} should be skipped"

    non_permanent_parenthesized = (
        "Conquerors of Wraeclast (SSF)",
        "Conquerors of Wraeclast (Ruthless)",
        "Raise the Standard (Ruthless)",
        "(Ruthless)",
        " (Ruthless)",
    )
    for name in non_permanent_parenthesized:
        assert not lh.is_permanent_league(name), f"{name!r} must not be permanent"
