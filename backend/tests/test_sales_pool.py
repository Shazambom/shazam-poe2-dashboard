"""TDD suite for split-pool holdings (Vault counted base + derived Merchant pending pool),
per-currency settlement, PUT /api/capital echo safety, and user migration m11.
"""

from __future__ import annotations

import itertools
import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, cast

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/

from app import arbitrage, db, migrations_user, stashhistory

LEAGUE = "Conquerors of Wraeclast"


def _sale(
    item_id: str,
    dt: datetime,
    amount: float,
    currency: str = "divine",
) -> dict[str, Any]:
    return {
        "item_id": item_id,
        "time": dt.isoformat(),
        "price": {"amount": amount, "currency": currency},
        "item": {"name": item_id},
    }


def _raw_capital() -> dict[str, float]:
    with db.q() as c:
        return {
            r["currency"]: float(r["qty"])
            for r in c.execute("SELECT currency, qty FROM capital").fetchall()
        }


def _reset() -> None:
    db.kv_set(db.COUNTED_AT, None)
    db.kv_set(db.CURRENCY_SYNC_STATE, None)
    with db.tx() as c:
        c.execute("DELETE FROM sales")
        c.execute("DELETE FROM capital")
        c.execute("DELETE FROM stash_snapshots")


def setup_function() -> None:
    _reset()


teardown_function = setup_function


def test_sales_ingest_never_writes_capital_for_covered_currency() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(hours=1)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"divine", "chaos", "exalted"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    new_rows, credited, added = db.sales_ingest(
        LEAGUE,
        [
            _sale("s1", t1, 12, "divine"),
            _sale("s2", t1 + timedelta(minutes=10), 35, "divine"),
            _sale("s3", t1 + timedelta(minutes=20), 12, "divine"),
        ],
    )
    assert len(new_rows) == 3
    assert len(credited) == 3
    assert added == {"divine": 59.0}
    # Raw `capital` table holds Vault ground truth only (divine absent = 0)
    assert _raw_capital() == {"chaos": 82.0}
    # Effective capital combines Vault + Merchant transparently
    assert db.get_capital(LEAGUE) == {"chaos": 82.0, "divine": 59.0}


def test_per_currency_isolation_other_tab_changes_do_not_wipe_pending_divines() -> None:
    """Dumping Chaos/Exalted into Vault while 59 Divines sit in Merchant must NOT clear Divine."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(hours=1)
    t2 = t0 + timedelta(hours=2)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, t0.isoformat()), "exalted": (120, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"], "exalted": ["Vault"]},
        managed={"divine", "chaos", "exalted"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("s1", t1, 59, "divine")])
    assert db.get_capital(LEAGUE)["divine"] == 59.0

    # Player maps and dumps Chaos + Exalted into Vault without touching Divine
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (95, t2.isoformat()), "exalted": (140, t2.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"], "exalted": ["Vault"]},
        managed={"divine", "chaos", "exalted"},
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    assert _raw_capital() == {"chaos": 95.0, "exalted": 140.0}
    assert db.get_capital(LEAGUE) == {"chaos": 95.0, "exalted": 140.0, "divine": 59.0}

    # Player finally collects 59 Divines from Merchant into Vault -> settles cleanly to 59, never 118
    t3 = t2 + timedelta(minutes=30)
    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {
            "chaos": (95, t2.isoformat()),
            "exalted": (140, t2.isoformat()),
            "divine": (59, t3.isoformat()),
        },
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"], "exalted": ["Vault"], "divine": ["Vault"]},
        managed={"divine", "chaos", "exalted"},
        now_dt=t3,
        server_time=t3.isoformat(),
    )
    assert _raw_capital()["divine"] == 59.0
    assert db.get_capital(LEAGUE)["divine"] == 59.0
    assert res["changed"] == {}


def test_deposit_with_stale_indexed_never_double_counts() -> None:
    """Codex adversarial #1: 50 -> 62 deposit with stale `indexed` must yield 62, NEVER 74."""
    t_old = datetime(2026, 12, 27, 10, 0, tzinfo=UTC)
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t_sale = datetime(2026, 12, 27, 16, 10, tzinfo=UTC)
    t_read = datetime(2026, 12, 27, 16, 30, tzinfo=UTC)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t_old.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("s1", t_sale, 12, "divine")])
    assert db.get_capital(LEAGUE)["divine"] == 62.0

    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (62, t_old.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t_read,
        server_time=t_read.isoformat(),
    )
    assert _raw_capital()["divine"] == 62.0
    assert db.get_capital(LEAGUE)["divine"] == 62.0
    assert res["changed"] == {}


def test_vanish_after_sale_clears_pre_vanish_sales() -> None:
    """Codex adversarial #2: 50 -> 0 vanish after +12 sale between reads yields 0, NEVER 12."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t_sale = datetime(2026, 12, 27, 16, 10, tzinfo=UTC)
    t_read = datetime(2026, 12, 27, 16, 30, tzinfo=UTC)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("s1", t_sale, 12, "divine")])
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {},
        tabs=["Vault"],
        slot_tabs={},
        managed={"divine"},
        now_dt=t_read,
        server_time=t_read.isoformat(),
    )
    assert _raw_capital() == {}
    assert db.get_capital(LEAGUE) == {}


def test_newly_tracked_tab_showing_sold_currency_baselines_cutoff() -> None:
    """Codex adversarial #3: adding Dump tab with 12 Divine while 12 pending yields 12, NEVER 24."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t_sale = datetime(2026, 12, 27, 16, 10, tzinfo=UTC)
    t_read = datetime(2026, 12, 27, 16, 30, tzinfo=UTC)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"divine", "chaos"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("s1", t_sale, 12, "divine")])
    assert db.get_capital(LEAGUE)["divine"] == 12.0

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat()), "divine": (12, t0.isoformat())},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Vault"], "divine": ["Dump"]},
        managed={"divine", "chaos"},
        now_dt=t_read,
        server_time=t_read.isoformat(),
    )
    assert _raw_capital()["divine"] == 12.0
    assert db.get_capital(LEAGUE)["divine"] == 12.0


def test_custom_only_stack_retains_coverage_at_zero_via_zero_tabs() -> None:
    """Codex adversarial #4: custom-only stack empties 4 -> 0, sells +2, collects 0 -> 2 -> 2."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat()), "custom-relic": (4, t0.isoformat())},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Vault"], "custom-relic": ["Dump"]},
        managed={"chaos"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat())},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"chaos"},
        now_dt=t1,
        server_time=t1.isoformat(),
    )
    assert db.get_capital(LEAGUE) == {"chaos": 100.0}

    db.sales_ingest(LEAGUE, [_sale("r1", t2, 2, "custom-relic")])
    assert _raw_capital() == {"chaos": 100.0}
    assert db.get_capital(LEAGUE) == {"chaos": 100.0, "custom-relic": 2.0}

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat()), "custom-relic": (2, t3.isoformat())},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Vault"], "custom-relic": ["Dump"]},
        managed={"chaos"},
        now_dt=t3,
        server_time=t3.isoformat(),
    )
    assert _raw_capital()["custom-relic"] == 2.0
    assert db.get_capital(LEAGUE)["custom-relic"] == 2.0


def test_incidental_reindex_with_unchanged_qty_preserves_pending_sales() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("s1", t1, 12, "divine")])
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t2.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 62.0


def test_put_capital_echo_safety_add_deltas_and_recount_clear() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"divine", "chaos"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("s1", t1, 59, "divine")])
    assert db.get_capital(LEAGUE) == {"chaos": 82.0, "divine": 59.0}

    # Unrelated edit to Chaos echoes divine=59 in `entries` -> must NOT bake 59 into raw capital!
    db.set_capital(
        {"chaos": 90, "divine": 59},
        counted=["chaos"],
        deltas={},
        league=LEAGUE,
        now_dt=t2,
    )
    assert _raw_capital() == {"chaos": 90.0}
    assert db.get_capital(LEAGUE) == {"chaos": 90.0, "divine": 59.0}

    # Even if a new +20 sale lands mid-flight before an unrelated edit, no corruption occurs
    db.sales_ingest(LEAGUE, [_sale("s2", t2 + timedelta(seconds=5), 20, "divine")])
    db.set_capital(
        {"chaos": 95, "divine": 59},
        counted=["chaos"],
        deltas={},
        league=LEAGUE,
        now_dt=t2 + timedelta(seconds=10),
    )
    assert _raw_capital() == {"chaos": 95.0}
    assert db.get_capital(LEAGUE) == {"chaos": 95.0, "divine": 79.0}

    # Add bar +10 Divine via `deltas` adds 10 to held without clearing pending 79 -> 89
    db.set_capital(
        {"chaos": 95, "divine": 89},
        counted=[],
        deltas={"divine": 10},
        league=LEAGUE,
        now_dt=t2 + timedelta(seconds=20),
    )
    assert _raw_capital() == {"chaos": 95.0, "divine": 10.0}
    assert db.get_capital(LEAGUE) == {"chaos": 95.0, "divine": 89.0}

    # User recounts Divine to 0 (`counted=["divine"]`) -> clears both held and pending permanently
    db.set_capital(
        {"chaos": 95},
        counted=["divine"],
        deltas={},
        league=LEAGUE,
        now_dt=t3,
    )
    assert _raw_capital() == {"chaos": 95.0}
    assert db.get_capital(LEAGUE) == {"chaos": 95.0}


def test_order_independence_all_six_permutations() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t_s1 = t0 + timedelta(minutes=10)
    t_collect = t0 + timedelta(minutes=20)
    t_read = t0 + timedelta(minutes=25)
    t_s2 = t0 + timedelta(minutes=30)

    outcomes = set()
    for perm in itertools.permutations(["s1", "tab", "s2"]):
        _reset()
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"divine": (50, t0.isoformat())},
            tabs=["Vault"],
            slot_tabs={"divine": ["Vault"]},
            managed={"divine"},
            now_dt=t0,
            server_time=t0.isoformat(),
        )
        for ev in perm:
            if ev == "s1":
                db.sales_ingest(LEAGUE, [_sale("s1", t_s1, 12, "divine")])
            elif ev == "tab":
                db.capital_from_tab(
                    LEAGUE,
                    "Vault",
                    {"divine": (62, t_collect.isoformat())},
                    tabs=["Vault"],
                    slot_tabs={"divine": ["Vault"]},
                    managed={"divine"},
                    now_dt=t_read,
                    server_time=t_read.isoformat(),
                )
            elif ev == "s2":
                db.sales_ingest(LEAGUE, [_sale("s2", t_s2, 20, "divine")])
        outcomes.add(
            (
                _raw_capital().get("divine", 0.0),
                db.get_capital(LEAGUE).get("divine", 0.0),
            )
        )
    assert outcomes == {(62.0, 82.0)}


def test_vanished_tab_drops_cleanly_and_is_order_independent() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    outcomes: list[float] = []
    for order in ("ingest_first", "drop_first"):
        setup_function()
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"chaos": (100, t0.isoformat()), "essence-of-horror": (4, t0.isoformat())},
            tabs=["Vault", "Essence"],
            slot_tabs={"chaos": ["Vault"], "essence-of-horror": ["Essence"]},
            managed={"chaos"},
            now_dt=t0,
            server_time=t0.isoformat(),
        )
        if order == "ingest_first":
            db.sales_ingest(LEAGUE, [_sale("e1", t1, 2, "essence-of-horror")])
            assert db.get_capital(LEAGUE)["essence-of-horror"] == 6.0
        # Essence tab emptied/hidden -> previously synced slot drops dynamically to 0 and settles up to t2
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"chaos": (100, t0.isoformat())},
            tabs=["Vault"],
            slot_tabs={"chaos": ["Vault"]},
            managed={"chaos"},
            now_dt=t2,
            server_time=t2.isoformat(),
        )
        if order == "drop_first":
            db.sales_ingest(LEAGUE, [_sale("e1", t1, 2, "essence-of-horror")])
        assert "essence-of-horror" not in _raw_capital()
        assert "essence-of-horror" not in db.get_capital(LEAGUE)

        # Pre-drop late sale ignored; post-drop sale counts via zero_tabs coverage
        db.sales_ingest(
            LEAGUE,
            [
                _sale("e_old", t0 - timedelta(minutes=5), 9, "essence-of-horror"),
                _sale("e_new", t3, 1, "essence-of-horror"),
            ],
        )
        outcomes.append(db.get_capital(LEAGUE)["essence-of-horror"])
    assert outcomes == [1.0, 1.0]


def test_league_switch_isolates_pending_sales() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    db.capital_from_tab(
        "League A",
        "Vault",
        {"chaos": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"divine", "chaos"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest("League A", [_sale("a1", t0 + timedelta(minutes=5), 50, "divine")])
    assert db.get_capital("League A") == {"chaos": 100.0, "divine": 50.0}
    # Reading for League B must NOT include League A's pending sales
    assert db.get_capital("League B") == {"chaos": 100.0}


def test_stash_snapshots_flat_on_merchant_to_vault_collect() -> None:
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)

    class _FakeGraph:
        def __init__(self) -> None:
            self.s = {"league": LEAGUE, "reference": "exalted"}
            self.edges = [("divine", "exalted")]

        def has_market(self) -> bool:
            return True

        def values(self) -> dict[str, float]:
            return {"exalted": 1.0, "divine": 100.0}

    g = cast(arbitrage.Graph, _FakeGraph())
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    assert stashhistory.record(LEAGUE, db.get_capital(LEAGUE), g, g.values(), now=1000)

    # Sale arrives (+12) -> next sync records 62
    db.sales_ingest(LEAGUE, [_sale("s1", t1, 12, "divine")])
    assert stashhistory.record(LEAGUE, db.get_capital(LEAGUE), g, g.values(), now=2000)

    # Player collects +12 into Vault (50 -> 62) -> total stays 62 -> dedupes, ZERO extra point!
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (62, t2.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    assert (
        stashhistory.record(LEAGUE, db.get_capital(LEAGUE), g, g.values(), now=3000)
        is False
    )


def test_m11_migration_splits_legacy_profile_and_is_idempotent() -> None:
    """Replays the exact real-world v0.3.29-beta.3 state (662 div, 100 chaos, 120 ex, 9 frac, manual)."""
    t_old = datetime(2026, 12, 24, 20, 23, tzinfo=UTC)
    t_chaos = datetime(2026, 12, 27, 15, 30, tzinfo=UTC)
    t_sync = datetime(2026, 12, 27, 16, 17, tzinfo=UTC)
    t_aft = datetime(2026, 12, 27, 19, 43, tzinfo=UTC)

    # Seed pre-m11 database state directly
    with db.tx() as c:
        c.execute("DELETE FROM capital")
        c.executemany(
            "INSERT INTO capital(currency, qty) VALUES(?, ?)",
            [
                ("divine", 662.0),
                ("chaos", 100.0),
                ("exalted", 120.0),
                ("fracturing-orb", 9.0),
                ("verisium", 5597.0),  # genuine detached / manual item
            ],
        )
        c.execute(
            "INSERT OR REPLACE INTO kv(key, value) VALUES(?, ?)",
            (
                db.COUNTED_AT,
                json.dumps(
                    {
                        "*": "2026-10-04T02:39:48+00:00",
                        "divine": t_old.isoformat(),
                        "chaos": t_chaos.isoformat(),
                        "exalted": t_sync.isoformat(),
                        "fracturing-orb": t_old.isoformat(),
                    }
                ),
            ),
        )
        c.execute(
            "INSERT OR REPLACE INTO kv(key, value) VALUES(?, ?)",
            (
                db.CURRENCY_SYNC_STATE,
                json.dumps(
                    {
                        "last_league": LEAGUE,
                        "by_league": {
                            LEAGUE: {
                                "tab_name": "Vault",
                                "tabs": ["Vault"],
                                "synced_at": t_sync.isoformat(),
                                "slots": {"chaos": 82.0, "exalted": 120.0},
                                "slot_tabs": {"chaos": ["Vault"], "exalted": ["Vault"]},
                                "managed_since": {
                                    "divine": t_sync.isoformat(),
                                    "chaos": t_sync.isoformat(),
                                    "exalted": t_sync.isoformat(),
                                    "fracturing-orb": t_sync.isoformat(),
                                },
                                "detached": ["divine", "fracturing-orb", "verisium"],
                            }
                        },
                    }
                ),
            ),
        )
        # Sales: pre-16:17 divine sales (must NOT reappear) + 3 afternoon sales (+59) + chaos (+21)
        c.executemany(
            "INSERT INTO sales(item_id, time, league, price_amount, price_currency, item_json) "
            "VALUES(?,?,?,?,?,?)",
            [
                (
                    "old_div",
                    (t_old + timedelta(days=1)).isoformat(),
                    LEAGUE,
                    400.0,
                    "divine",
                    "{}",
                ),
                ("d1", t_aft.isoformat(), LEAGUE, 12.0, "divine", "{}"),
                (
                    "d2",
                    (t_aft + timedelta(hours=1)).isoformat(),
                    LEAGUE,
                    35.0,
                    "divine",
                    "{}",
                ),
                (
                    "d3",
                    (t_aft + timedelta(hours=2)).isoformat(),
                    LEAGUE,
                    12.0,
                    "divine",
                    "{}",
                ),
                (
                    "c1",
                    (t_chaos + timedelta(hours=2)).isoformat(),
                    LEAGUE,
                    21.0,
                    "chaos",
                    "{}",
                ),
            ],
        )

    # Run m11 twice to verify idempotence
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)

    # Raw capital holds pure Vault counts + manual/detached items
    assert _raw_capital() == {"chaos": 82.0, "exalted": 120.0, "verisium": 5597.0}
    # Effective capital combines Vault + Merchant transparently
    assert db.get_capital(LEAGUE) == {
        "divine": 59.0,
        "chaos": 103.0,
        "exalted": 120.0,
        "verisium": 5597.0,
    }


def test_cached_reapply_adding_tracked_tab_never_double_counts_and_keeps_post_look_sales() -> (
    None
):
    """F1 regression: adding a custom tab via reapply settles up to the look time, not double-counting."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t_sale1 = t0 + timedelta(minutes=5)
    t_look = t0 + timedelta(minutes=10)
    t_sale2 = t0 + timedelta(minutes=12)
    t_reapply = t0 + timedelta(minutes=15)

    # Vault synced with divine absent but managed; 12 div sale lands and is collected into Dump
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"divine", "chaos"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(LEAGUE, [_sale("d1", t_sale1, 12, "divine")])
    assert db.get_capital(LEAGUE)["divine"] == 12.0

    # A look runs at t_look while Dump is not tracked yet (Vault still unchanged)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"divine", "chaos"},
        now_dt=t_look,
        server_time=t_look.isoformat(),
    )
    # Another 5 div sale happens AFTER the look, before the user edits tracked tabs
    db.sales_ingest(LEAGUE, [_sale("d2", t_sale2, 5, "divine")])
    assert db.get_capital(LEAGUE)["divine"] == 17.0

    # User adds Dump to tracked tabs via cached reapply (preserve_synced_at=True, managed=None)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, t0.isoformat()), "divine": (12, t_look.isoformat())},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Vault"], "divine": ["Dump"]},
        managed=None,
        preserve_synced_at=True,
        now_dt=t_reapply,
        server_time=t_reapply.isoformat(),
    )
    # d1 (12 div, already in Dump at t_look) is settled; d2 (5 div, after t_look) stays pending
    assert _raw_capital()["divine"] == 12.0
    assert db.get_capital(LEAGUE)["divine"] == 17.0


def test_stable_0328_upgrade_first_live_sync_keeps_pending_sales() -> None:
    """F2 regression: stable 0.3.28 profile without slot_tabs/managed_since keeps uncollected sales."""
    t0 = datetime(2026, 12, 26, 10, 0, tzinfo=UTC)
    t_sale = t0 + timedelta(minutes=10)
    t_sync = t0 + timedelta(minutes=30)

    with db.tx() as c:
        c.execute("INSERT INTO capital(currency, qty) VALUES('divine', 62.0)")
        c.execute(
            "INSERT INTO sales(item_id, time, league, price_amount, price_currency, item_json) "
            "VALUES('s1', ?, ?, 12.0, 'divine', '{}')",
            (t_sale.isoformat(), LEAGUE),
        )
        db._kv_write(c, db.COUNTED_AT, {"*": t0.isoformat(), "divine": t0.isoformat()})
        db._kv_write(
            c,
            db.CURRENCY_SYNC_STATE,
            {
                "last_league": LEAGUE,
                "by_league": {
                    LEAGUE: {
                        "tab_name": "Vault",
                        "tabs": ["Vault"],
                        "synced_at": t0.isoformat(),
                        "slots": {"divine": 50.0},
                    }
                },
            },
        )
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)

    assert _raw_capital()["divine"] == 50.0
    assert db.get_capital(LEAGUE)["divine"] == 62.0

    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t_sync,
        server_time=t_sync.isoformat(),
    )
    assert res["changed"] == {}
    assert db.get_capital(LEAGUE)["divine"] == 62.0


def test_cached_reapply_preserves_manual_recount_and_add_bar_on_unchanged_tabs() -> (
    None
):
    """F3 regression: editing tracked tabs via reapply must not revert manual recounts/adds."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=5)
    t2 = t0 + timedelta(minutes=10)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat()), "chaos": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "chaos": ["Vault"]},
        managed={"divine", "chaos"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.set_capital(
        {"divine": 80.0, "chaos": 105.0},
        ["divine"],
        deltas={"chaos": 5.0},
        league=LEAGUE,
        now_dt=t1,
    )
    assert db.get_capital(LEAGUE) == {"divine": 80.0, "chaos": 105.0}

    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat()), "chaos": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "chaos": ["Vault"]},
        managed=None,
        preserve_synced_at=True,
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    assert res["changed"] == {}
    assert db.get_capital(LEAGUE) == {"divine": 80.0, "chaos": 105.0}


def test_clear_tab_sync_teardown_folds_pending_sales_and_preserves_totals() -> None:
    """F4 regression: full teardown (`tab_name=None`) must fold pending sales instead of dropping them."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    outcomes: list[float] = []
    for order in ("ingest_first", "clear_first"):
        setup_function()
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"divine": (50, t0.isoformat())},
            tabs=["Vault"],
            slot_tabs={"divine": ["Vault"]},
            managed={"divine"},
            now_dt=t0,
            server_time=t0.isoformat(),
        )
        if order == "ingest_first":
            db.sales_ingest(LEAGUE, [_sale("s1", t1, 12, "divine")])
            assert db.get_capital(LEAGUE)["divine"] == 62.0
        res = db.capital_from_tab(
            LEAGUE, None, {}, now_dt=t2, server_time=t2.isoformat()
        )
        assert res["changed"] == {}
        if order == "clear_first":
            db.sales_ingest(LEAGUE, [_sale("s1", t1, 12, "divine")])
        assert db.get_capital(LEAGUE)["divine"] == 62.0
        # Re-ingesting s1 never double-counts; a later manual-mode sale credits normally
        db.sales_ingest(
            LEAGUE,
            [_sale("s1", t1, 12, "divine"), _sale("s2", t3, 3, "divine")],
        )
        outcomes.append(db.get_capital(LEAGUE)["divine"])
    assert outcomes == [65.0, 65.0]


def test_set_capital_delta_id_is_idempotent_across_retries() -> None:
    """F5 regression: replaying PUT /api/capital with the same delta_id never double-applies."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    for _ in range(3):
        db.set_capital(
            {"divine": 60.0},
            [],
            deltas={"divine": 10.0},
            delta_id="batch-1",
            league=LEAGUE,
            now_dt=t0 + timedelta(minutes=1),
        )
    assert db.get_capital(LEAGUE)["divine"] == 60.0
    # A new distinct Add-bar batch with a new delta_id applies normally
    db.set_capital(
        {"divine": 65.0},
        [],
        deltas={"divine": 5.0},
        delta_id="batch-2",
        league=LEAGUE,
        now_dt=t0 + timedelta(minutes=2),
    )
    assert db.get_capital(LEAGUE)["divine"] == 65.0


def test_healthy_zero_skew_clears_stale_last_skew_s() -> None:
    """F6 regression: a healthy 0.0 skew with server_time clears a stale non-zero last_skew_s."""
    t0_pc = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t0_site = t0_pc + timedelta(hours=1)  # PC clock 1h slow during first sync
    # NTP then fixes the PC clock so PC == site == 17:10
    t1 = t0_site + timedelta(minutes=10)
    t_recount = t0_site + timedelta(minutes=20)
    t_sale = t_recount + timedelta(minutes=5)

    # First sync has +3600s skew (PC clock 1h slow)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0_site.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        skew_s=3600.0,
        server_time=t0_site.isoformat(),
        now_dt=t0_pc,
    )
    assert (db.kv_get(db.CURRENCY_SYNC_STATE) or {}).get("last_skew_s") == 3600.0

    # Clock fixed: next sync reports skew_s=0.0 with a valid server_time
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, t0_site.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        skew_s=0.0,
        server_time=t1.isoformat(),
        now_dt=t1,
    )
    assert (db.kv_get(db.CURRENCY_SYNC_STATE) or {}).get("last_skew_s") == 0.0

    # Manual recount settles at t_recount (NOT t_recount + 1h), so sale 5m later is counted
    db.set_capital({"divine": 70.0}, ["divine"], league=LEAGUE, now_dt=t_recount)
    db.sales_ingest(
        LEAGUE,
        [_sale("s1", t_sale, 9, "divine")],
        skew_s=0.0,
        server_time=t_sale.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 79.0


def test_m11_preserves_post_sync_manual_recount_and_calibrates_pc_clock_skew() -> None:
    """F9 + F10 regression: m11 preserves post-sync manual recounts and calibrates skewed clocks."""
    t_sync_pc = datetime(2026, 12, 27, 10, 0, tzinfo=UTC)
    t_recount_pc = datetime(2026, 12, 27, 10, 15, tzinfo=UTC)
    # PC clock is 1 hour slow (skew = +3600s), so site clock at t_sync_pc is 11:00 and at t_recount_pc is 11:15.
    t_old_sale_site = datetime(
        2026, 12, 27, 10, 30, tzinfo=UTC
    )  # 09:30 PC (before sync!)
    t_new_sale_site = datetime(
        2026, 12, 27, 11, 20, tzinfo=UTC
    )  # 10:20 PC (after recount!)

    with db.tx() as c:
        # User synced chaos=82 at 10:00 PC, then recounted to 100 at 10:15 PC (18 in private tab),
        # and had a 5 chaos sale at 11:20 site (10:20 PC) baked in -> capital=105.
        c.execute("INSERT INTO capital(currency, qty) VALUES('chaos', 105.0)")
        c.executemany(
            "INSERT INTO sales(item_id, time, league, price_amount, price_currency, item_json) "
            "VALUES(?, ?, ?, ?, ?, '{}')",
            [
                ("old_s", t_old_sale_site.isoformat(), LEAGUE, 20.0, "chaos"),
                ("new_s", t_new_sale_site.isoformat(), LEAGUE, 5.0, "chaos"),
            ],
        )
        db._kv_write(
            c,
            db.COUNTED_AT,
            {
                "*": (t_sync_pc - timedelta(days=1)).isoformat(),
                "chaos": t_recount_pc.isoformat(),
            },
        )
        db._kv_write(
            c,
            db.CURRENCY_SYNC_STATE,
            {
                "last_league": LEAGUE,
                "by_league": {
                    LEAGUE: {
                        "tab_name": "Vault",
                        "tabs": ["Vault"],
                        "synced_at": t_sync_pc.isoformat(),
                        "slots": {"chaos": 82.0},
                        "slot_tabs": {"chaos": ["Vault"]},
                        "managed_since": {"chaos": t_sync_pc.isoformat()},
                    }
                },
            },
        )
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)

    # First post-upgrade ingest learns skew = +3600s; old_s (10:30 site < 11:15 site) must NOT count,
    # while new_s (11:20 site > 11:15 site) DOES count, and user's 100 recount survives!
    db.sales_ingest(
        LEAGUE,
        [],
        skew_s=3600.0,
        server_time=(t_recount_pc + timedelta(hours=1, minutes=10)).isoformat(),
    )
    assert db.get_capital(LEAGUE)["chaos"] == 105.0


def test_vault_flap_preserves_zero_in_vault_pending_merchant_balance() -> None:
    """Risk #1: 0 in Vault + pending Merchant sales survives Vault temporarily dropping out of sync."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, t0.isoformat()), "distilled-greed": (4, t0.isoformat())},
        tabs=["Vault", "Delirium"],
        slot_tabs={"chaos": ["Vault"], "distilled-greed": ["Delirium"]},
        managed={"chaos", "divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(
        LEAGUE, [_sale("d59", t1, 59, "divine")], server_time=t1.isoformat()
    )
    assert db.get_capital(LEAGUE)["divine"] == 59.0

    # Poll 1: Vault drops out, Delirium remains synced -> 59 divines fold to manual + detached
    db.capital_from_tab(
        LEAGUE,
        "Delirium",
        {"distilled-greed": (4, t0.isoformat())},
        tabs=["Delirium"],
        slot_tabs={"distilled-greed": ["Delirium"]},
        managed=set(),
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 59.0

    # Poll 2: Vault returns (divine still 0 in Vault) -> 59 divines must NOT be deleted
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, t0.isoformat()), "distilled-greed": (4, t0.isoformat())},
        tabs=["Vault", "Delirium"],
        slot_tabs={"chaos": ["Vault"], "distilled-greed": ["Delirium"]},
        managed={"chaos", "divine"},
        now_dt=t3,
        server_time=t3.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 59.0


def test_pre_skew_manual_edit_preserves_settled_pc_clock_calibration() -> None:
    """Risk #2: Editing an unrelated currency before last_skew_s is observed must not strip settled_pc_clock."""
    t_sync_pc = datetime(2026, 12, 27, 10, 0, 0, tzinfo=UTC)
    with db.tx() as c:
        c.execute("INSERT INTO capital(currency, qty) VALUES('divine', 10.0)")
        db._kv_write(
            c,
            db.COUNTED_AT,
            {"*": (t_sync_pc - timedelta(days=1)).isoformat()},
        )
        db._kv_write(
            c,
            db.CURRENCY_SYNC_STATE,
            {
                "last_league": LEAGUE,
                "by_league": {
                    LEAGUE: {
                        "tab_name": "Vault",
                        "tabs": ["Vault"],
                        "synced_at": t_sync_pc.isoformat(),
                        "slots": {"divine": 10.0},
                        "slot_tabs": {"divine": ["Vault"]},
                        "managed_since": {"divine": t_sync_pc.isoformat()},
                    }
                },
            },
        )
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)

    # Unrelated manual edit before any server_time / skew_s has been observed
    db.set_capital(
        {"divine": 10.0, "mirror": 1.0},
        counted=["mirror"],
        league=LEAGUE,
        now_dt=t_sync_pc + timedelta(minutes=1),
    )
    st = db.kv_get(db.CURRENCY_SYNC_STATE)
    assert st["by_league"][LEAGUE].get("settled_pc_clock"), "must stay uncalibrated"

    # Fast PC clock (skew = -25s => site clock is 09:59:35 at sync); sale at 09:59:50 site is AFTER sync!
    t_sale_site = t_sync_pc - timedelta(seconds=10)
    db.sales_ingest(
        LEAGUE,
        [_sale("fast_sale", t_sale_site, 5, "divine")],
        skew_s=-25.0,
        server_time=(t_sync_pc + timedelta(minutes=2, seconds=-25)).isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 15.0


def test_m11_recount_does_not_rewind_settled_and_keeps_zero_or_absent_recounts() -> (
    None
):
    """Risk #3: m11 never rewinds settled[cur] before recount stamp, and keeps 0 / absent recounts."""
    t_sync = datetime(2026, 12, 27, 10, 0, tzinfo=UTC)
    t_old_sale = datetime(2026, 12, 27, 9, 0, tzinfo=UTC)
    t_mid_sale = datetime(2026, 12, 27, 10, 30, tzinfo=UTC)
    t_recount = datetime(2026, 12, 27, 11, 0, tzinfo=UTC)

    with db.tx() as c:
        # divine recounted to 50 at 11:00; chaos (slot=100) deleted at 11:00; annul (absent) recounted to 25 at 11:00
        c.execute("INSERT INTO capital(currency, qty) VALUES('divine', 50.0)")
        c.execute("INSERT INTO capital(currency, qty) VALUES('annul', 25.0)")
        c.execute(
            "INSERT INTO sales(item_id, time, league, price_amount, price_currency, item_json) "
            "VALUES('s_old', ?, ?, 10.0, 'divine', '{}')",
            (t_old_sale.isoformat(), LEAGUE),
        )
        db._kv_write(
            c,
            db.COUNTED_AT,
            {
                "*": (t_sync - timedelta(days=1)).isoformat(),
                "divine": t_recount.isoformat(),
                "chaos": t_recount.isoformat(),
                "annul": t_recount.isoformat(),
            },
        )
        db._kv_write(
            c,
            db.CURRENCY_SYNC_STATE,
            {
                "last_league": LEAGUE,
                "by_league": {
                    LEAGUE: {
                        "tab_name": "Vault",
                        "tabs": ["Vault"],
                        "synced_at": t_sync.isoformat(),
                        "slots": {"divine": 40.0, "chaos": 100.0},
                        "slot_tabs": {"divine": ["Vault"], "chaos": ["Vault"]},
                        "managed_since": {
                            "divine": t_sync.isoformat(),
                            "chaos": t_sync.isoformat(),
                            "annul": t_sync.isoformat(),
                        },
                    }
                },
            },
        )
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)

    # Late-ingested sale from 10:30 (already counted in 11:00 recount) must NOT double-count
    db.sales_ingest(
        LEAGUE,
        [_sale("s_mid", t_mid_sale, 10, "divine")],
        skew_s=0.0,
        server_time=(t_recount + timedelta(minutes=5)).isoformat(),
    )
    cap = db.get_capital(LEAGUE)
    assert cap["divine"] == 50.0
    assert "chaos" not in cap
    assert cap["annul"] == 25.0


def test_reapply_cross_league_and_inactive_clear_preserve_state() -> None:
    """Risk #5a & #10a: A->B->A reapply ignores stale league-A synced_at; clearing inactive league keeps global stamps."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    # League A synced at t0 with 10 divine; 50 divine sale at t1 collected into Vault by t3 (Vault=60)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (10, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    db.sales_ingest(
        LEAGUE, [_sale("old50", t1, 50, "divine")], server_time=t1.isoformat()
    )
    # Switch to League B at t2
    db.capital_from_tab(
        "League B",
        "Vault",
        {"divine": (2, t2.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    # Switch back to League A at t3 via reapply=True: must anchor at t3 (NOT stale t0!), so Vault=60 not 110
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (60, t3.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        preserve_synced_at=True,
        now_dt=t3,
        server_time=t3.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 60.0

    # Clearing inactive "League B" must not mutate global capital_counted_at
    stamps_before = db.kv_get(db.COUNTED_AT)
    db.capital_from_tab("League B", None, {}, now_dt=t3 + timedelta(minutes=5))
    assert db.kv_get(db.COUNTED_AT) == stamps_before


def test_get_capital_memo_ignores_rolled_back_tx() -> None:
    """Risk #4: get_capital() inside an uncommitted/rolled-back tx must not poison _capital_memo."""
    db.set_capital({"chaos": 10.0}, counted=["chaos"], league=LEAGUE)
    assert db.get_capital(LEAGUE)["chaos"] == 10.0
    try:
        with db.tx() as c:
            c.execute("UPDATE capital SET qty = 999.0 WHERE currency = 'chaos'")
            assert db.get_capital(LEAGUE)["chaos"] == 999.0
            raise RuntimeError("abort")
    except RuntimeError:
        pass
    assert db.get_capital(LEAGUE)["chaos"] == 10.0


def test_add_bar_restore_after_zero_tab_drop_preserves_late_merchant_sales() -> None:
    """Fable #1: restoring a dropped zero_tabs currency via Add-bar +delta must freeze at the
    settled cutoff (not now_iso) so late-ingested Merchant sales after the drop still credit."""
    t0 = datetime(2026, 12, 27, 16, 0, tzinfo=UTC)
    t_drop = t0 + timedelta(minutes=10)
    t_sale = t0 + timedelta(minutes=15)
    t_add = t0 + timedelta(minutes=20)

    outcomes: list[float] = []
    for order in ("ingest_first", "add_first"):
        setup_function()
        # Initial sync covers divine in Dump and exalted in Vault (neither managed).
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"divine": (5, t0.isoformat()), "exalted": (100, t0.isoformat())},
            tabs=["Vault", "Dump"],
            slot_tabs={"divine": ["Dump"], "exalted": ["Vault"]},
            managed=set(),
            now_dt=t0,
            server_time=t0.isoformat(),
        )
        # Dump tab empties -> divine drops to 0 into zero_tabs, settled at t_drop.
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"exalted": (100, t0.isoformat())},
            tabs=["Vault"],
            slot_tabs={"exalted": ["Vault"]},
            managed=set(),
            now_dt=t_drop,
            server_time=t_drop.isoformat(),
        )
        assert "divine" not in db.get_capital(LEAGUE)

        if order == "ingest_first":
            db.sales_ingest(LEAGUE, [_sale("late1", t_sale, 4, "divine")])
        db.set_capital(
            {"exalted": 100.0},
            [],
            deltas={"divine": 3.0},
            league=LEAGUE,
            now_dt=t_add,
        )
        if order == "add_first":
            db.sales_ingest(LEAGUE, [_sale("late1", t_sale, 4, "divine")])
        outcomes.append(db.get_capital(LEAGUE)["divine"])

    assert outcomes == [7.0, 7.0], f"order-dependent Add-bar restore: {outcomes}"
