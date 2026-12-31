"""DB and HTTP API tests for Public Currency Stash Tab sync (`db.capital_from_tab` & `POST /api/capital/tab`).

DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_capital_from_tab.py -q
"""

from __future__ import annotations

import itertools
import sys
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from starlette.testclient import TestClient

from app import arbitrage, currencies, datapolicy, db
from app.main import app

client = TestClient(app)
LEAGUE = "Tab-sync-tests"
STAMPS = "capital_counted_at"
SYNC_KEY = "currency_sync_state"


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _sale(item_id: str, amount: float, currency: str, when: datetime) -> dict:
    return {
        "item_id": item_id,
        "time": _iso(when),
        "item": {"name": "Soul Grasp", "typeLine": "Runeforged Blacksteel Gauntlets"},
        "price": {"amount": amount, "currency": currency},
    }


def _vault_payload(
    counts: dict[str, tuple[int, datetime]],
    *,
    stash: str = "Vault",
    force: bool = False,
    server_time: str | None = None,
) -> dict:
    # Include enough Currency-category slots + an overstack so pick_tabs always accepts Vault.
    names = {
        "exalted": ("Exalted Orb", 6, 20),
        "divine": ("Divine Orb", 7, 10),
        "chaos": ("Chaos Orb", 4, 20),
        "vaal": ("Vaal Orb", 5, 20),
        "alch": ("Orb of Alchemy", 2, 20),
    }
    rows = []
    for tid, (qty, when) in counts.items():
        nm, x, mx = names[tid]
        rows.append(
            {
                "stash": stash,
                "x": x,
                "y": 0,
                "name": nm,
                "base": nm,
                "frame": 5,
                "qty": qty,
                "max": mx,
                "at": _iso(when),
                "icon": None,
            }
        )
    return {"league": LEAGUE, "rows": rows, "force": force, "server_time": server_time}


def setup_function():
    db.kv_set(STAMPS, None)
    db.kv_set(SYNC_KEY, None)
    with db.tx() as c:
        c.execute("DELETE FROM sales WHERE league=?", (LEAGUE,))
        c.execute("DELETE FROM capital")


teardown_function = setup_function


def test_currency_sync_state_is_classified_as_user_kv():
    assert datapolicy.is_user_kv(SYNC_KEY)


def test_unseen_currencies_and_their_stamps_are_never_touched():
    t0 = datetime.now(UTC) - timedelta(minutes=20)
    db.set_capital(
        {"mirror": 2, "omen-of-light": 7, "divine": 100},
        counted=["mirror", "omen-of-light"],
    )
    before_stamps = dict(db.kv_get(STAMPS) or {})
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (159, _iso(t0)), "exalted": (248, _iso(t0))},
    )
    cap = db.get_capital()
    assert cap == {
        "mirror": 2.0,
        "omen-of-light": 7.0,
        "divine": 159.0,
        "exalted": 248.0,
    }
    after_stamps = db.kv_get(STAMPS) or {}
    assert after_stamps["mirror"] == before_stamps["mirror"]
    assert after_stamps["omen-of-light"] == before_stamps["omen-of-light"]


def test_first_sync_never_resurrects_historical_sales_even_with_old_indexed():
    now = datetime.now(UTC)
    db.set_capital({"mirror": 2, "divine": 50}, counted=["mirror"])
    with db.tx() as c:
        db._kv_write(
            c,
            STAMPS,
            {
                "*": (now - timedelta(days=14)).isoformat(),
                "mirror": (now - timedelta(days=14)).isoformat(),
            },
        )
    # 3-day-old sale already in ledger
    db.sales_ingest(LEAGUE, [_sale("old-1", 500, "divine", now - timedelta(days=3))])
    # Vault stack indexed 5 days ago
    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (159, _iso(now - timedelta(days=5)))},
    )
    assert db.get_capital() == {"mirror": 2.0, "divine": 159.0}
    assert res["changed"] == {"divine": 159.0}
    # A subsequent Sales sync with another historical sale before now must NOT double-credit
    _, credited, added = db.sales_ingest(
        LEAGUE, [_sale("old-2", 200, "divine", now - timedelta(hours=1))]
    )
    assert credited == [] and added == {}
    assert db.get_capital()["divine"] == 159.0


def test_uncollected_sale_preserved_when_tab_unchanged_and_converges_on_collection():
    t0 = datetime.now(UTC) - timedelta(minutes=20)
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (t0 - timedelta(days=2)).isoformat()})

    # Initial sync at t0: 159 div
    db.capital_from_tab(
        LEAGUE, "Vault", {"divine": (159, _iso(t0 - timedelta(minutes=5)))}, now_dt=t0
    )
    assert db.get_capital()["divine"] == 159.0

    # Uncollected sale (+20 div at t0+1m) -> 179
    _, credited, added = db.sales_ingest(
        LEAGUE, [_sale("s1", 20, "divine", t0 + timedelta(minutes=1))]
    )
    assert len(credited) == 1 and added == {"divine": 20.0}
    assert db.get_capital()["divine"] == 179.0

    # Re-sync with unchanged Vault qty (even if GGG bumped indexed!) -> keeps 179
    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (159, _iso(t0 + timedelta(minutes=2)))},
        now_dt=t0 + timedelta(minutes=3),
    )
    assert res["changed"] == {}
    assert db.get_capital()["divine"] == 179.0

    # Player collects +20 into Vault (159 -> 179, indexed t0+4m) -> converges to 179, zero double-count
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (179, _iso(t0 + timedelta(minutes=4)))},
        now_dt=t0 + timedelta(minutes=5),
    )
    assert db.get_capital()["divine"] == 179.0


def test_order_independence_across_all_permutations_of_sales_and_tab_read():
    # Starting from synced 159 div at t0:
    # - e_early: sale +10 at t0+1m (collected into deposit 159 -> 169 at t0+2m)
    # - e_tab:   Vault read shows 169 indexed at t0+2m
    # - e_late:  uncollected sale +25 at t0+4m
    # Every permutation of applying {e_early, e_tab, e_late} must land on 194!
    t0 = datetime.now(UTC) - timedelta(minutes=20)
    results = []
    for order in itertools.permutations(["early", "tab", "late"]):
        setup_function()
        with db.tx() as c:
            db._kv_write(c, STAMPS, {"*": (t0 - timedelta(days=2)).isoformat()})
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"divine": (159, _iso(t0 - timedelta(minutes=5)))},
            now_dt=t0,
        )
        for ev in order:
            if ev == "early":
                db.sales_ingest(
                    LEAGUE, [_sale("e1", 10, "divine", t0 + timedelta(minutes=1))]
                )
            elif ev == "tab":
                db.capital_from_tab(
                    LEAGUE,
                    "Vault",
                    {"divine": (169, _iso(t0 + timedelta(minutes=2)))},
                    now_dt=t0 + timedelta(minutes=5),
                )
            elif ev == "late":
                db.sales_ingest(
                    LEAGUE, [_sale("e2", 25, "divine", t0 + timedelta(minutes=4))]
                )
        results.append((order, db.get_capital()["divine"]))
    for order, val in results:
        assert val == 194.0, f"Order {order} gave {val}, expected 194.0"


def test_manual_recount_stands_on_auto_and_force_snaps_without_backdating_cutoff():
    t0 = datetime.now(UTC) - timedelta(minutes=20)
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (t0 - timedelta(days=2)).isoformat()})
    db.capital_from_tab(LEAGUE, "Vault", {"divine": (159, _iso(t0))}, now_dt=t0)
    # Sale at t0+2m (+25), later user recounts manually to 300 at now
    db.sales_ingest(LEAGUE, [_sale("s-mid", 25, "divine", t0 + timedelta(minutes=2))])
    db.set_capital({"divine": 300, "mirror": 1}, counted=["divine"])
    before_stamp = (db.kv_get(STAMPS) or {})["divine"]

    # Automatic sync with unchanged Vault (159) respects manual 300
    res_auto = db.capital_from_tab(
        LEAGUE, "Vault", {"divine": (159, _iso(t0 + timedelta(minutes=1)))}
    )
    assert res_auto["changed"] == {}
    assert db.get_capital()["divine"] == 300.0

    # Manual force=True snaps to 159 WITHOUT backdating counted_at or resurrecting s-mid (+25)
    res_force = db.capital_from_tab(
        LEAGUE, "Vault", {"divine": (159, _iso(t0 + timedelta(minutes=1)))}, force=True
    )
    assert res_force["changed"] == {"divine": 159.0}
    assert res_force["previous"] == {"divine": 300.0}
    assert db.get_capital() == {"divine": 159.0, "mirror": 1.0}
    after_stamp = (db.kv_get(STAMPS) or {})["divine"]
    assert datetime.fromisoformat(after_stamp) >= datetime.fromisoformat(before_stamp)


def test_currency_leaving_vault_is_untouched_and_resyncs_when_it_returns():
    t0 = datetime.now(UTC) - timedelta(minutes=20)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (10, _iso(t0)), "exalted": (200, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        now_dt=t0,
    )
    # Divine spent to 0 while Vault is still synced -> removed from capital with previous recorded
    r_gone = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (200, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        now_dt=t0 + timedelta(minutes=5),
    )
    assert "divine" not in db.get_capital()
    assert r_gone["changed"]["divine"] == 0.0
    assert r_gone["previous"]["divine"] == 10.0

    # Later loots 10 divine back into Vault -> re-syncs cleanly to 10!
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (10, _iso(t0 + timedelta(minutes=10))), "exalted": (200, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        now_dt=t0 + timedelta(minutes=11),
    )
    assert db.get_capital()["divine"] == 10.0


def test_clock_skew_aligns_site_indexed_timestamp_to_pc_clock():
    # PC clock is 10 minutes slower than site clock (skew_s = +600)
    t_pc = datetime.now(UTC) - timedelta(minutes=20)
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (t_pc - timedelta(days=2)).isoformat()})
    db.capital_from_tab(
        LEAGUE, "Vault", {"divine": (100, _iso(t_pc))}, skew_s=600.0, now_dt=t_pc
    )
    # Deposit happens at site time t_pc+12m (= PC time t_pc+2m)
    # Sale happens at site time t_pc+11m (= PC time t_pc+1m, BEFORE deposit!) -> must NOT be added
    db.sales_ingest(
        LEAGUE,
        [_sale("skew-before", 30, "divine", t_pc + timedelta(minutes=11))],
        skew_s=600.0,
    )
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (130, _iso(t_pc + timedelta(minutes=12)))},
        skew_s=600.0,
        now_dt=t_pc + timedelta(minutes=5),
    )
    assert db.get_capital()["divine"] == 130.0


@contextmanager
def _patched_registry(
    items: list[tuple[str, str]],
    groups: dict[str, str],
    subgroups: dict[str, str] | None = None,
):
    reg = currencies.registry
    orig_ids = dict(reg.by_id)
    try:
        for tid, nm in items:
            reg.by_id.setdefault(tid, currencies.Currency(tid, nm))
        reg._stems_n = -1
        with patch.object(reg, "group_meta", return_value=(groups, subgroups or {})):
            yield reg
    finally:
        reg.by_id = orig_ids
        reg._stems_n = -1


def test_http_endpoint_applies_tab_invalidates_only_on_change_and_surfaces_tab_on_capital():
    t0 = datetime.now(UTC) - timedelta(minutes=5)
    body = _vault_payload(
        {"exalted": (248, t0), "divine": (159, t0), "chaos": (51, t0)}
    )
    with (
        _patched_registry(
            [
                ("exalted", "Exalted Orb"),
                ("divine", "Divine Orb"),
                ("chaos", "Chaos Orb"),
            ],
            {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"},
        ),
        patch.object(arbitrage, "invalidate_caches") as inv,
    ):
        r1 = client.post("/api/capital/tab", json=body)
        assert r1.status_code == 200, r1.text
        d1 = r1.json()
        assert d1["state"] == "ok"
        assert d1["tab"] == "Vault"
        assert d1["changed"] == {"exalted": 248.0, "divine": 159.0, "chaos": 51.0}
        assert inv.call_count == 1

        # Second identical call changes nothing -> must NOT invalidate caches
        r2 = client.post("/api/capital/tab", json=body)
        assert r2.status_code == 200
        assert r2.json()["changed"] == {}
        assert inv.call_count == 1

        # GET /api/capital exposes synced tab metadata for the active league
        with patch(
            "app.main.get_settings",
            return_value={"league": LEAGUE, "reference": "exalted"},
        ):
            rc = client.get("/api/capital")
            assert rc.status_code == 200
            cap_json = rc.json()
            assert cap_json["tab"]["name"] == "Vault"
            assert cap_json["tab"]["at"]


def test_league_round_trip_reapplies_counts_over_global_capital():
    t0 = datetime(2026, 12, 23, 20, 0, tzinfo=UTC)
    db.capital_from_tab("LeagueA", "VaultA", {"exalted": (100, _iso(t0))}, now_dt=t0)
    assert db.get_capital()["exalted"] == 100.0

    # Switch to LeagueB and sync its tab (5 exalted)
    db.capital_from_tab(
        "LeagueB",
        "VaultB",
        {"exalted": (5, _iso(t0 + timedelta(minutes=1)))},
        now_dt=t0 + timedelta(minutes=1),
    )
    assert db.get_capital()["exalted"] == 5.0

    # Switch back to LeagueA where the stack is still 100: must restore 100, not leave B's 5
    r = db.capital_from_tab(
        "LeagueA",
        "VaultA",
        {"exalted": (100, _iso(t0))},
        now_dt=t0 + timedelta(minutes=2),
    )
    assert r["changed"]["exalted"] == 100.0
    assert db.get_capital()["exalted"] == 100.0


def test_force_refresh_on_unchanged_stack_preserves_credited_uncollected_sales():
    t0 = datetime(2026, 12, 23, 20, 0, tzinfo=UTC)
    db.capital_from_tab(
        LEAGUE, "Vault", {"exalted": (100, _iso(t0 - timedelta(minutes=1)))}, now_dt=t0
    )
    assert db.get_capital()["exalted"] == 100.0

    # A new sale lands after t0 and is credited (+50 -> 150)
    sale_time = t0 + timedelta(minutes=5)
    _, credited, _ = db.sales_ingest(
        LEAGUE, [_sale("s_force_keep", 50, "exalted", sale_time)]
    )
    assert len(credited) == 1
    assert db.get_capital()["exalted"] == 150.0

    # Topbar refresh runs force=True while stack in Vault is still 100: must keep 150 (100 + uncollected 50)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0 - timedelta(minutes=1)))},
        force=True,
        now_dt=t0 + timedelta(minutes=6),
    )
    assert db.get_capital()["exalted"] == 150.0


def test_currency_sync_meta_persists_multiple_tabs_and_stays_compatible_with_legacy_single_tab():
    t0 = datetime(2026, 12, 24, 18, 0, tzinfo=UTC)
    res = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault", "23", "Delirium"],
        now_dt=t0,
    )
    assert res["tabs"] == ["Vault", "23", "Delirium"]
    meta = db.currency_sync_meta(LEAGUE)
    assert meta == {
        "name": "Vault",
        "tabs": ["Vault", "23", "Delirium"],
        "at": t0.isoformat(),
    }

    # Legacy v0.3.27 stored entry (tab_name only, no tabs list) still hydrates cleanly
    db.kv_set(
        SYNC_KEY,
        {
            "last_league": LEAGUE,
            "by_league": {
                LEAGUE: {"tab_name": "Vault", "synced_at": t0.isoformat(), "slots": {}}
            },
        },
    )
    legacy = db.currency_sync_meta(LEAGUE)
    assert legacy == {"name": "Vault", "tabs": ["Vault"], "at": t0.isoformat()}


def test_http_endpoint_auto_syncs_normal_dump_tab_with_zero_config_and_tolerates_legacy_setting():
    from app import main, settings

    assert "stash_sync_tabs" not in settings.DEFAULTS
    assert "stash_sync_tabs" not in main.SETTINGS_OUTSIDE_THE_GRAPH

    t0 = datetime.now(UTC) - timedelta(minutes=5)
    dump_rows = [
        {
            "stash": "Dump",
            "x": 0,
            "y": 4,
            "name": "Chaos Orb",
            "base": "Chaos Orb",
            "frame": 5,
            "qty": 15,
            "max": 20,
            "at": _iso(t0),
            "icon": None,
        }
    ]
    body = {
        "league": LEAGUE,
        "rows": dump_rows,
        "force": False,
        "server_time": None,
    }
    orig_settings = db.kv_get("settings")
    try:
        # Legacy persisted stash_sync_tabs in user.sqlite must be tolerated cleanly without error
        db.kv_set("settings", {**(orig_settings or {}), "stash_sync_tabs": ["OldTab"]})
        assert isinstance(settings.get_settings(), dict)

        with _patched_registry(
            [("exalted", "Exalted Orb"), ("chaos", "Chaos Orb")],
            {"exalted": "Currency", "chaos": "Currency"},
        ):
            # Normal Dump tab auto-syncs immediately with zero configuration!
            r1 = client.post("/api/capital/tab", json=body)
            assert r1.status_code == 200
            d1 = r1.json()
            assert d1["state"] == "ok"
            assert d1["tabs"] == ["Dump"]
            assert d1["auto_tabs"] == []
            assert d1["changed"] == {"chaos": 15.0}

            # All tabs disappearing (rows=[]) returns state='none' and preserves holdings
            r_none = client.post("/api/capital/tab", json={**body, "rows": []})
            assert r_none.status_code == 200
            assert r_none.json()["state"] == "none"
            assert db.get_capital()["chaos"] == 15.0
    finally:
        db.kv_set("settings", orig_settings)
        settings.forget_youngest()


def test_disappeared_managed_items_clear_while_uncollected_sales_private_tabs_and_gems_survive():
    t0 = datetime(2026, 12, 26, 1, 0, tzinfo=UTC)
    # Pre-existing capital: stale Currency item, Lineage gem, unstackable logbook, custom-tab item
    db.set_capital(
        {
            "perfect-orb-of-augmentation": 5,
            "atziris-communion": 1,
            "expedition-logbook": 4,
            "chaos": 20,
            "divine": 10,
        }
    )
    with db.tx() as c:
        db._kv_write(
            c,
            STAMPS,
            {
                "*": (t0 - timedelta(hours=1)).isoformat(),
                "divine": t0.isoformat(),
                "chaos": t0.isoformat(),
                "perfect-orb-of-augmentation": (t0 - timedelta(minutes=30)).isoformat(),
                "atziris-communion": (t0 - timedelta(minutes=30)).isoformat(),
                "expedition-logbook": (t0 - timedelta(minutes=30)).isoformat(),
            },
        )

    # Sync 1: Vault (Currency) has divine=10, exalted=100; Dump (custom) has chaos=20.
    # `perfect-orb-of-augmentation` is in `managed` (Currency tab covered) and absent -> cleared!
    # `atziris-communion` (Gems) and `expedition-logbook` (unstackable) are NOT in `managed` -> preserved!
    managed = {"divine", "exalted", "chaos", "perfect-orb-of-augmentation"}
    r1 = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (10, _iso(t0)), "exalted": (100, _iso(t0)), "chaos": (20, _iso(t0))},
        tabs=["Vault", "Dump"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"], "chaos": ["Dump"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=1),
    )
    assert "perfect-orb-of-augmentation" not in db.get_capital()
    assert r1["changed"]["perfect-orb-of-augmentation"] == 0.0
    assert r1["previous"]["perfect-orb-of-augmentation"] == 5.0
    assert db.get_capital()["atziris-communion"] == 1.0
    assert db.get_capital()["expedition-logbook"] == 4.0

    # User manually re-adds perfect-orb-of-augmentation=3 while public Currency tab still has 0:
    # owner rule: public currency overrides it back to 0 on next sync!
    db.set_capital(
        {**db.get_capital(), "perfect-orb-of-augmentation": 3},
        counted=["perfect-orb-of-augmentation"],
    )
    r_override = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (10, _iso(t0)), "exalted": (100, _iso(t0)), "chaos": (20, _iso(t0))},
        tabs=["Vault", "Dump"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"], "chaos": ["Dump"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=2),
    )
    assert "perfect-orb-of-augmentation" not in db.get_capital()
    assert r_override["previous"]["perfect-orb-of-augmentation"] == 3.0

    # Uncollected Merchant sale of +7 divine arrives, then player empties all 10 divine from Vault!
    # A verified vanish (10 -> 0) settles pre-vanish sales conservatively (zero ghost), then recovers
    # cleanly to 7 the moment the player deposits the 7 divine into Vault!
    sale_t = t0 + timedelta(minutes=5)
    db.sales_ingest(LEAGUE, [_sale("s-uncol", 7, "divine", sale_t)])
    assert db.get_capital()["divine"] == 17.0
    r_spent = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0)), "chaos": (20, _iso(t0))},
        tabs=["Vault", "Dump"],
        slot_tabs={"exalted": ["Vault"], "chaos": ["Dump"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=6),
    )
    assert "divine" not in db.get_capital()
    assert r_spent["changed"]["divine"] == 0.0
    assert r_spent["previous"]["divine"] == 17.0

    # When player later collects the 7 divine into Vault, zero double-count (lands cleanly at 7)!
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {
            "divine": (7, _iso(t0 + timedelta(minutes=8))),
            "exalted": (100, _iso(t0)),
            "chaos": (20, _iso(t0)),
        },
        tabs=["Vault", "Dump"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"], "chaos": ["Dump"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=9),
    )
    assert db.get_capital()["divine"] == 7.0

    # When Dump empties/disappears while Vault remains synced, chaos from Dump drops dynamically to 0,
    # while untracked manual holdings (atziris-communion, expedition-logbook) stay untouched!
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (7, _iso(t0 + timedelta(minutes=8))), "exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=10),
    )
    assert "chaos" not in db.get_capital()
    assert db.get_capital()["atziris-communion"] == 1.0
    assert db.get_capital()["expedition-logbook"] == 4.0


def test_legacy_state_without_slot_tabs_drops_absent_synced_slots_cleanly():
    t0 = datetime(2026, 12, 26, 1, 0, tzinfo=UTC)
    db.set_capital(
        {"exalted": 100, "divine": 10, "essence-of-horror": 3, "mirror-shard": 2}
    )
    db.kv_set(
        SYNC_KEY,
        {
            "last_league": LEAGUE,
            "by_league": {
                LEAGUE: {
                    "tab_name": "Vault",
                    "tabs": ["Vault", "EssTab"],
                    "synced_at": t0.isoformat(),
                    "slots": {
                        "exalted": 100.0,
                        "divine": 10.0,
                        "essence-of-horror": 3.0,
                    },
                }
            },
        },
    )
    # Previously synced slots absent from the next sync drop to 0; manual mirror-shard stays untouched.
    r = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        now_dt=t0 + timedelta(minutes=1),
    )
    cap = db.get_capital()
    assert cap == {"exalted": 100.0, "mirror-shard": 2.0}
    assert r["changed"]["divine"] == 0.0
    assert r["changed"]["essence-of-horror"] == 0.0


def test_http_endpoint_clears_absent_currency_tab_item_but_preserves_lineage_gem_and_logbook():
    t0 = datetime.now(UTC) - timedelta(minutes=5)
    db.set_capital(
        {
            "mirror": 1,
            "atziris-communion": 1,
            "expedition-logbook": 4,
            "exalted": 200,
        }
    )
    body = _vault_payload(
        {"exalted": (248, t0), "divine": (159, t0), "chaos": (51, t0)}
    )
    with _patched_registry(
        [
            ("exalted", "Exalted Orb"),
            ("divine", "Divine Orb"),
            ("chaos", "Chaos Orb"),
            ("mirror", "Mirror of Kalandra"),
            ("atziris-communion", "Atziri's Communion"),
            ("expedition-logbook", "Expedition Logbook"),
        ],
        {
            "exalted": "Currency",
            "divine": "Currency",
            "chaos": "Currency",
            "mirror": "Currency",
            "atziris-communion": "Gems",
            "expedition-logbook": "Expedition",
        },
        {
            "exalted": "Currency",
            "divine": "Currency",
            "chaos": "Currency",
            "mirror": "Currency",
            "atziris-communion": "Lineage Support Gems",
            "expedition-logbook": "Expedition",
        },
    ):
        r = client.post("/api/capital/tab", json=body)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["state"] == "ok"
        assert d["changed"]["mirror"] == 0.0
        assert d["previous"]["mirror"] == 1.0
        cap = db.get_capital()
        assert "mirror" not in cap
        assert cap["atziris-communion"] == 1.0
        assert cap["expedition-logbook"] == 4.0


def test_absent_managed_items_never_resurrect_historical_sales_and_zero_to_n_preserves_new_sales():
    now = datetime(2026, 12, 26, 2, 0, tzinfo=UTC)
    db.set_capital({"divine": 50}, counted=[])
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (now - timedelta(days=14)).isoformat()})
    # Historical 3-day-old sale already in ledger
    db.sales_ingest(
        LEAGUE, [_sale("old-absent", 500, "divine", now - timedelta(days=3))]
    )

    # First sync: Vault has exalted=100, divine is ABSENT (managed). Must delete divine, NOT resurrect +500!
    managed = {"divine", "exalted"}
    r1 = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(now - timedelta(hours=1)))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=now,
    )
    assert "divine" not in db.get_capital()
    assert r1["changed"]["divine"] == 0.0

    # Later, player loots 7 divine into Vault at t+5m, and an uncollected +20 sale lands at t+7m!
    # Returning from 0 -> 7 must preserve the +20 sale strictly after indexed (both orders -> 27).
    t_dep = now + timedelta(minutes=5)
    t_sale = now + timedelta(minutes=7)
    db.sales_ingest(LEAGUE, [_sale("post-return", 20, "divine", t_sale)])
    assert db.get_capital()["divine"] == 20.0
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(now - timedelta(hours=1))), "divine": (7, _iso(t_dep))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"], "divine": ["Vault"]},
        managed=managed,
        now_dt=now + timedelta(minutes=8),
    )
    assert db.get_capital()["divine"] == 27.0


def test_departed_tab_slots_drop_dynamically_without_ghosts_and_reattach_on_return():
    t0 = datetime(2026, 12, 26, 3, 0, tzinfo=UTC)
    managed = {"exalted", "divine", "chaos"}
    # Vault has exalted=100; Vault 2 has divine=50; Dump has chaos=20 and head-of-the-king=4.
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {
            "exalted": (100, _iso(t0)),
            "divine": (50, _iso(t0)),
            "chaos": (20, _iso(t0)),
            "head-of-the-king": (4, _iso(t0)),
        },
        tabs=["Vault", "Vault 2", "Dump"],
        slot_tabs={
            "exalted": ["Vault"],
            "divine": ["Vault 2"],
            "chaos": ["Dump"],
            "head-of-the-king": ["Dump"],
        },
        managed=managed,
        now_dt=t0,
    )
    assert db.get_capital() == {
        "exalted": 100.0,
        "divine": 50.0,
        "chaos": 20.0,
        "head-of-the-king": 4.0,
    }

    # Vault 2 and Dump empty/disappear while Vault stays public -> divine, chaos, and head-of-the-king drop to 0!
    r_drop = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=1),
    )
    assert db.get_capital() == {"exalted": 100.0}
    assert r_drop["changed"] == {"divine": 0.0, "chaos": 0.0, "head-of-the-king": 0.0}

    # Manual re-entry of an unmanaged currency after drop survives future syncs!
    db.set_capital(
        {"exalted": 100.0, "head-of-the-king": 3.0},
        counted=["head-of-the-king"],
        league=LEAGUE,
        now_dt=t0 + timedelta(minutes=5),
    )
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=11),
    )
    assert db.get_capital() == {"exalted": 100.0, "head-of-the-king": 3.0}

    # Once divine returns in Vault, it syncs normally again.
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0)), "divine": (12, _iso(t0 + timedelta(minutes=15)))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"], "divine": ["Vault"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=16),
    )
    assert db.get_capital()["divine"] == 12.0


def test_dynamic_dump_tab_source_changes_preserve_uncollected_merchant_proceeds():
    """Trap 1 regression: moving currency across tabs (same qty) or collecting into a new tab
    must not jump settled[c] to site_now and wipe uncollected Merchant proceeds."""
    t0 = datetime(2026, 12, 26, 4, 0, tzinfo=UTC)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"chaos"},
        now_dt=t0,
        server_time=_iso(t0),
    )
    # 42 Chaos uncollected in Merchant at t0+1m -> total 124
    db.sales_ingest(LEAGUE, [_sale("m1", 42, "chaos", t0 + timedelta(minutes=1))])
    assert db.get_capital(LEAGUE)["chaos"] == 124.0

    # Player moves 10 Chaos from Vault into public Dump tab (total still 82, slot_tabs changed!)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (82, _iso(t0 + timedelta(minutes=2)))},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Dump", "Vault"]},
        managed={"chaos"},
        now_dt=t0 + timedelta(minutes=3),
        server_time=_iso(t0 + timedelta(minutes=3)),
    )
    assert db.get_capital(LEAGUE)["chaos"] == 124.0

    # Player collects the 42 Chaos into Dump at t0+4m (total 124), then sells +15 Chaos at t0+5m
    db.sales_ingest(LEAGUE, [_sale("m2", 15, "chaos", t0 + timedelta(minutes=5))])
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (124, _iso(t0 + timedelta(minutes=4)))},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Dump", "Vault"]},
        managed={"chaos"},
        now_dt=t0 + timedelta(minutes=6),
        server_time=_iso(t0 + timedelta(minutes=6)),
    )
    # Must settle m1 (t0+1m <= t0+4m) and PRESERVE m2 (+15 at t0+5m > t0+4m) -> 139!
    assert db.get_capital(LEAGUE)["chaos"] == 139.0


def test_gems_truncated_preserves_previously_synced_lineage_gems_while_syncing_stackables():
    t0 = datetime.now(UTC) - timedelta(minutes=10)
    with _patched_registry(
        [
            ("exalted", "Exalted Orb"),
            ("rakias-flow", "Rakiata's Flow"),
        ],
        {"exalted": "Currency", "rakias-flow": "Gems"},
    ):
        # Sync 1: Vault has 100 Exalted, Gems has 2 Rakiata's Flow
        r1 = client.post(
            "/api/capital/tab",
            json={
                "league": LEAGUE,
                "rows": [
                    {
                        "stash": "Vault",
                        "x": 6,
                        "y": 0,
                        "name": "Exalted Orb",
                        "base": "Exalted Orb",
                        "frame": 5,
                        "qty": 100,
                        "max": 20,
                        "at": _iso(t0),
                        "icon": None,
                    },
                    {
                        "stash": "Gems",
                        "x": 0,
                        "y": 0,
                        "name": "Rakiata's Flow",
                        "base": "Rakiata's Flow",
                        "frame": 4,
                        "qty": 1,
                        "max": 0,
                        "at": _iso(t0),
                        "icon": None,
                    },
                    {
                        "stash": "Gems",
                        "x": 1,
                        "y": 0,
                        "name": "Rakiata's Flow",
                        "base": "Rakiata's Flow",
                        "frame": 4,
                        "qty": 1,
                        "max": 0,
                        "at": _iso(t0),
                        "icon": None,
                    },
                ],
            },
        )
        assert r1.status_code == 200
        assert db.get_capital(LEAGUE) == {"exalted": 100.0, "rakias-flow": 2.0}

        # Sync 2: Gem tab becomes crowded (>100 support gems -> gems_truncated=True, 0 gem rows posted)
        # Vault updates 100 -> 120, and Rakiata's Flow MUST NOT be wiped to 0!
        r2 = client.post(
            "/api/capital/tab",
            json={
                "league": LEAGUE,
                "gems_truncated": True,
                "rows": [
                    {
                        "stash": "Vault",
                        "x": 6,
                        "y": 0,
                        "name": "Exalted Orb",
                        "base": "Exalted Orb",
                        "frame": 5,
                        "qty": 120,
                        "max": 20,
                        "at": _iso(t0 + timedelta(minutes=5)),
                        "icon": None,
                    }
                ],
            },
        )
        assert r2.status_code == 200
        assert db.get_capital(LEAGUE) == {"exalted": 120.0, "rakias-flow": 2.0}


def test_reappearing_specialty_tab_preserves_uncollected_sales_for_zero_tabs_currency():
    """Angle B #3 regression: specialty tab empties (moving cur to zero_tabs), Merchant sale lands,
    then specialty tab reappears without cur -> uncollected Merchant sale must NOT be wiped!"""
    t0 = datetime(2026, 12, 26, 5, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, _iso(t0)), "essence-of-horror": (3, _iso(t0))},
        tabs=["Vault", "EssTab"],
        slot_tabs={"chaos": ["Vault"], "essence-of-horror": ["EssTab"]},
        managed={"chaos", "essence-of-horror", "essence-of-greed"},
        now_dt=t0,
        server_time=_iso(t0),
    )
    # EssTab empties and disappears -> essence-of-horror drops to 0 in zero_tabs, settled=t1
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"chaos"},
        now_dt=t1,
        server_time=_iso(t1),
    )
    assert "essence-of-horror" not in db.get_capital(LEAGUE)

    # Uncollected Merchant sale of +4 essence-of-horror lands at t2 > t1
    db.sales_ingest(LEAGUE, [_sale("eh1", 4, "essence-of-horror", t2)])
    assert db.get_capital(LEAGUE)["essence-of-horror"] == 4.0

    # EssTab reappears with a different essence (essence-of-greed=1, horror still 0 in tab)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, _iso(t0)), "essence-of-greed": (1, _iso(t3))},
        tabs=["Vault", "EssTab"],
        slot_tabs={"chaos": ["Vault"], "essence-of-greed": ["EssTab"]},
        managed={"chaos", "essence-of-horror", "essence-of-greed"},
        now_dt=t3,
        server_time=_iso(t3),
    )
    assert db.get_capital(LEAGUE)["essence-of-horror"] == 4.0


def test_add_bar_delta_on_dropped_zero_tabs_currency_restores_manual_holding():
    """Angle A #5 / C #3 regression: re-entering a dropped unmanaged non-CASH currency via the
    Add bar (`deltas`, `counted=[]`) when pending=0 removes it from zero_tabs cleanly."""
    t0 = datetime(2026, 12, 26, 6, 0, tzinfo=UTC)
    t1 = t0 + timedelta(minutes=10)
    t2 = t0 + timedelta(minutes=20)
    t3 = t0 + timedelta(minutes=30)

    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, _iso(t0)), "head-of-the-king": (4, _iso(t0))},
        tabs=["Vault", "Dump"],
        slot_tabs={"chaos": ["Vault"], "head-of-the-king": ["Dump"]},
        managed={"chaos"},
        now_dt=t0,
        server_time=_iso(t0),
    )
    # Dump empties -> head-of-the-king drops to 0 in zero_tabs
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"chaos"},
        now_dt=t1,
        server_time=_iso(t1),
    )
    assert "head-of-the-king" not in db.get_capital(LEAGUE)

    # User manually re-adds 3 via Add bar (deltas only, counted=[])
    db.set_capital(
        {"chaos": 100.0, "head-of-the-king": 3.0},
        counted=[],
        deltas={"head-of-the-king": 3.0},
        league=LEAGUE,
        now_dt=t2,
    )
    st = (db.kv_get(SYNC_KEY) or {}).get("by_league", {}).get(LEAGUE, {})
    assert "head-of-the-king" not in (st.get("zero_tabs") or {})
    assert db.get_capital(LEAGUE)["head-of-the-king"] == 3.0

    # Later sync without Dump leaves the manual holding untouched
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"chaos": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"chaos": ["Vault"]},
        managed={"chaos"},
        now_dt=t3,
        server_time=_iso(t3),
    )
    assert db.get_capital(LEAGUE)["head-of-the-king"] == 3.0


def test_newly_public_second_specialty_tab_suppresses_historical_sales_and_preserves_late_ingested_sales():
    now = datetime(2026, 12, 26, 4, 0, tzinfo=UTC)
    db.set_capital({"flesh-catalyst": 5}, counted=[])
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (now - timedelta(days=14)).isoformat()})
    db.sales_ingest(
        LEAGUE, [_sale("old-cat", 500, "flesh-catalyst", now - timedelta(days=3))]
    )

    # Sync 1: only Vault (Currency) is public
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(now - timedelta(hours=1)))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine"},
        now_dt=now,
    )

    # Sync 2: player makes BreachTab public for the FIRST time (absent flesh-catalyst must NOT resurrect +500!)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(now - timedelta(hours=1)))},
        tabs=["Vault", "BreachTab"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine", "flesh-catalyst"},
        now_dt=now + timedelta(minutes=1),
    )
    assert "flesh-catalyst" not in db.get_capital()

    # C6b: An uncollected +7 divine sale happens at t+3m, an intermediate poll runs at t+4m before
    # sales_ingest runs at t+5m, then another poll runs at t+6m -> +7 MUST survive!
    t_sale = now + timedelta(minutes=3)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(now - timedelta(hours=1)))},
        tabs=["Vault", "BreachTab"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine", "flesh-catalyst"},
        now_dt=now + timedelta(minutes=4),
    )
    db.sales_ingest(LEAGUE, [_sale("late-div", 7, "divine", t_sale)])
    assert db.get_capital()["divine"] == 7.0
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(now - timedelta(hours=1)))},
        tabs=["Vault", "BreachTab"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine", "flesh-catalyst"},
        now_dt=now + timedelta(minutes=6),
    )
    assert db.get_capital()["divine"] == 7.0


def test_absent_zero_clear_is_order_independent_with_sales_ingest():
    """Conservative vanish settlement (no ghost): pre-vanish sales settle in either ingest order."""
    t0 = datetime(2026, 12, 26, 5, 0, tzinfo=UTC)
    managed = {"exalted", "divine"}
    results = []
    for order in ("sales_first", "tab_first"):
        setup_function()
        with db.tx() as c:
            db._kv_write(c, STAMPS, {"*": (t0 - timedelta(days=2)).isoformat()})
        db.capital_from_tab(
            LEAGUE,
            "Vault",
            {"exalted": (100, _iso(t0)), "divine": (10, _iso(t0))},
            tabs=["Vault"],
            slot_tabs={"exalted": ["Vault"], "divine": ["Vault"]},
            managed=managed,
            now_dt=t0,
        )
        # Both orders of (pre-vanish sale + vanish) settle conservatively to None (0),
        # and a post-vanish sale at t+7m is preserved in both orders.
        sale_pre = _sale("s-pre", 7, "divine", t0 + timedelta(minutes=5))
        sale_post = _sale("s-post", 9, "divine", t0 + timedelta(minutes=7))
        if order == "sales_first":
            db.sales_ingest(LEAGUE, [sale_pre, sale_post])
            db.capital_from_tab(
                LEAGUE,
                "Vault",
                {"exalted": (100, _iso(t0))},
                tabs=["Vault"],
                slot_tabs={"exalted": ["Vault"]},
                managed=managed,
                now_dt=t0 + timedelta(minutes=6),
            )
        else:
            db.capital_from_tab(
                LEAGUE,
                "Vault",
                {"exalted": (100, _iso(t0))},
                tabs=["Vault"],
                slot_tabs={"exalted": ["Vault"]},
                managed=managed,
                now_dt=t0 + timedelta(minutes=6),
            )
            db.sales_ingest(LEAGUE, [sale_pre, sale_post])
        results.append((order, db.get_capital().get("divine")))
    assert results == [("sales_first", 9.0), ("tab_first", 9.0)]


def test_zero_to_n_deposit_preserves_uncollected_sales_from_zero_start_and_across_indexing_lag():
    t0 = datetime(2026, 12, 26, 6, 0, tzinfo=UTC)
    managed = {"exalted", "divine"}
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (t0 - timedelta(days=2)).isoformat()})

    # C8a: divine starts at 0 (absent from capital and stamps, covered by Vault)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t0,
    )
    assert "divine" not in (db.kv_get(STAMPS) or {})

    # C8b: Player deposits 7 divine at t0+5m, an intermediate poll runs at t0+5m30s during GGG lag,
    # an uncollected +20 sale lands at t0+7m, then Sync sees divine=(7, t0+5m) at t0+8m -> 27!
    t_dep = t0 + timedelta(minutes=5)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=5, seconds=30),
    )
    db.sales_ingest(LEAGUE, [_sale("s-lag", 20, "divine", t0 + timedelta(minutes=7))])
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0)), "divine": (7, _iso(t_dep))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"], "divine": ["Vault"]},
        managed=managed,
        now_dt=t0 + timedelta(minutes=8),
    )
    assert db.get_capital()["divine"] == 27.0


def test_newly_added_or_reenabled_tab_with_existing_stamp_never_resurrects_historical_sales():
    t0 = datetime(2026, 12, 20, 12, 0, tzinfo=UTC)
    # User previously manually counted iron-rune at t0 -> stamps["iron-rune"] = t0 exists!
    db.set_capital({"exalted": 100, "iron-rune": 10}, counted=[])
    with db.tx() as c:
        db._kv_write(
            c,
            STAMPS,
            {"*": (t0 - timedelta(days=5)).isoformat(), "iron-rune": t0.isoformat()},
        )
    # Vault syncs at t0 so prev_entry is truthy (only Currency managed)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine"},
        now_dt=t0,
    )
    # Days later, an un-synced public Runes tab has iron-rune=15 indexed at t0+1d, and a +50 sale
    # happened at t0+3d (long since collected and spent).
    db.sales_ingest(
        LEAGUE, [_sale("old-rune", 50, "iron-rune", t0 + timedelta(days=3))]
    )
    # User adds Runes to custom tabs at t0+5d: must set 15, NEVER resurrect +50 -> 65!
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0)), "iron-rune": (15, _iso(t0 + timedelta(days=1)))},
        tabs=["Vault", "Runes"],
        slot_tabs={"exalted": ["Vault"], "iron-rune": ["Runes"]},
        managed={"exalted", "divine"},
        now_dt=t0 + timedelta(days=5),
    )
    assert db.get_capital()["iron-rune"] == 15.0


def test_spending_full_stack_after_older_sales_clears_to_zero_without_resurrecting_pre_sync_sales():
    t0 = datetime(2026, 12, 27, 2, 11, tzinfo=UTC)
    managed = {"exalted", "divine"}
    with db.tx() as c:
        db._kv_write(c, STAMPS, {"*": (t0 - timedelta(days=2)).isoformat()})

    # Night sync: Vault holds 50 divine and 500 exalted
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, _iso(t0)), "exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        managed=managed,
        now_dt=t0,
    )
    assert db.get_capital()["divine"] == 50.0

    # Overnight sales arrive (+15 and +10 divine), credited when user opens Arbiter at 10:28
    db.sales_ingest(
        LEAGUE,
        [
            _sale("overnight-1", 15, "divine", t0 + timedelta(hours=2)),
            _sale("overnight-2", 10, "divine", t0 + timedelta(hours=5)),
        ],
    )
    assert db.get_capital()["divine"] == 75.0

    # Unchanged sync at 10:29 before spending: keeps 75 (50 in tab + 25 uncollected), advances synced_at
    t_prev_sync = t0 + timedelta(hours=8, minutes=18)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, _iso(t0)), "exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        managed=managed,
        now_dt=t_prev_sync,
    )
    assert db.get_capital()["divine"] == 75.0

    # User collects the +25 and spends ALL 75 divine -> divine vanishes from Vault at 10:31!
    # Must clear divine to 0 (NOT resurrect the pre-10:29 overnight +25 sales) and stay 0 on later polls.
    r_zero = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t_prev_sync + timedelta(minutes=2),
    )
    assert "divine" not in db.get_capital()
    assert r_zero["changed"]["divine"] == 0.0
    assert r_zero["previous"]["divine"] == 75.0

    # Subsequent poll 10m later must NOT resurrect the overnight sales either
    r_next = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t_prev_sync + timedelta(minutes=12),
    )
    assert "divine" not in db.get_capital()
    assert r_next["changed"] == {}


def test_spending_full_stack_still_preserves_uncollected_sale_newer_than_previous_sync():
    """Conservative vanish settlement: pre-vanish sales settle at vanish; post-vanish sales count."""
    t0 = datetime(2026, 12, 27, 2, 11, tzinfo=UTC)
    managed = {"exalted", "divine"}
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, _iso(t0)), "exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        managed=managed,
        now_dt=t0,
    )
    t_prev_sync = t0 + timedelta(hours=8)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (50, _iso(t0)), "exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"], "exalted": ["Vault"]},
        managed=managed,
        now_dt=t_prev_sync,
    )
    # Pre-vanish sales (+25 overnight and +6 before vanish observation) are settled conservatively
    # on a verified vanish (0 ghosts even after overnight sleep); post-vanish sales (+8) survive!
    t_vanish = t_prev_sync + timedelta(minutes=2)
    db.sales_ingest(
        LEAGUE,
        [
            _sale("old-collected", 25, "divine", t0 + timedelta(hours=3)),
            _sale("pre-vanish", 6, "divine", t_prev_sync + timedelta(minutes=1)),
        ],
    )
    assert db.get_capital()["divine"] == 81.0
    r = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (500, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed=managed,
        now_dt=t_vanish,
    )
    assert "divine" not in db.get_capital()
    assert r["changed"]["divine"] == 0.0
    db.sales_ingest(
        LEAGUE, [_sale("post-vanish", 8, "divine", t_vanish + timedelta(minutes=1))]
    )
    assert db.get_capital()["divine"] == 8.0


def test_legacy_v0328_upgrade_without_slot_tabs_clears_managed_currency_when_other_tab_departed():
    t0 = datetime(2026, 12, 24, 18, 0, tzinfo=UTC)
    db.set_capital({"exalted": 100, "divine": 603, "essence-of-horror": 3})
    db.kv_set(
        SYNC_KEY,
        {
            "last_league": LEAGUE,
            "by_league": {
                LEAGUE: {
                    "tab_name": "Vault",
                    "tabs": ["Vault", "EssTab"],
                    "synced_at": t0.isoformat(),
                    "slots": {
                        "exalted": 100.0,
                        "divine": 603.0,
                        "essence-of-horror": 3.0,
                    },
                }
            },
        },
    )
    # Vault (Currency) stays public while EssTab is gone: both absent synced slots clear cleanly!
    r = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (100, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine"},
        now_dt=t0 + timedelta(days=3),
    )
    cap = db.get_capital()
    assert "divine" not in cap
    assert "essence-of-horror" not in cap
    assert r["changed"]["divine"] == 0.0
    assert r["changed"]["essence-of-horror"] == 0.0


def test_untagged_legacy_detached_managed_items_auto_heal_on_next_sync():
    t0 = datetime(2026, 12, 27, 16, 17, tzinfo=UTC)
    db.set_capital(
        {"exalted": 120, "divine": 603, "fracturing-orb": 9, "essence-of-horror": 3}
    )
    db.kv_set(
        SYNC_KEY,
        {
            "last_league": LEAGUE,
            "by_league": {
                LEAGUE: {
                    "tab_name": "Vault",
                    "tabs": ["Vault"],
                    "synced_at": t0.isoformat(),
                    "slots": {"exalted": 120.0},
                    "slot_tabs": {"exalted": ["Vault"]},
                    "managed_since": {
                        "exalted": t0.isoformat(),
                        "divine": t0.isoformat(),
                        "fracturing-orb": t0.isoformat(),
                    },
                    # Poisoned untagged legacy detached list (no `detached_tabs` map)
                    "detached": ["divine", "fracturing-orb", "essence-of-horror"],
                }
            },
        },
    )
    r = db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"exalted": (120, _iso(t0))},
        tabs=["Vault"],
        slot_tabs={"exalted": ["Vault"]},
        managed={"exalted", "divine", "fracturing-orb"},
        now_dt=t0 + timedelta(minutes=10),
    )
    cap = db.get_capital()
    assert "divine" not in cap
    assert "fracturing-orb" not in cap
    assert r["changed"]["divine"] == 0.0
    assert r["changed"]["fracturing-orb"] == 0.0
    # Unmanaged essence-of-horror (EssTab still not synced) stays protected
    assert cap["essence-of-horror"] == 3.0


def test_http_post_capital_tab_counts_only_priced_exchange_items_including_single_unit_breachlord_sac():
    t0 = datetime.now(UTC) - timedelta(minutes=5)
    at = _iso(t0)

    def _row(
        stash: str, name: str, qty: int, *, x: int, y: int, frame: int, mx: int
    ) -> dict:
        return {
            "stash": stash,
            "x": x,
            "y": y,
            "name": name,
            "base": name,
            "frame": frame,
            "qty": qty,
            "max": mx,
            "at": at,
        }

    priced_graph = SimpleNamespace(
        s={"league": LEAGUE},
        has_market=lambda: True,
        values=lambda: {"exalted": 1.0, "divine": 320.0, "breachlord-sac": 2771.4},
    )

    with (
        _patched_registry(
            [
                ("exalted", "Exalted Orb"),
                ("breachlord-sac", "Breachlord Sac"),
                ("waystone-16", "Waystone (Tier 16)"),
                ("banded-wombgift", "Banded Wombgift"),
                ("bloodstone-of-sevira", "Bloodstone of Sevira"),
            ],
            {
                "exalted": "Currency",
                "breachlord-sac": "Breach",
                "waystone-16": "Waystones",
                "banded-wombgift": "Breach",
                "bloodstone-of-sevira": "Forgemarks & Bloodmarks",
            },
            subgroups={
                "exalted": "Currency",
                "breachlord-sac": "Pinnacle Fragments",
            },
        ),
        patch.object(arbitrage, "cached_graph", return_value=priced_graph),
    ):
        body = {
            "league": LEAGUE,
            "server_time": _iso(t0 + timedelta(seconds=30)),
            "rows": [
                _row("24", "Breachlord Sac", 1, x=0, y=2, frame=0, mx=0),
                _row("24", "Waystone (Tier 16)", 5, x=1, y=2, frame=0, mx=0),
                _row("24", "Banded Wombgift", 3, x=2, y=2, frame=5, mx=20),
                _row("24", "Bloodstone of Sevira", 4, x=3, y=2, frame=5, mx=10),
                _row("Vault", "Exalted Orb", 50, x=0, y=0, frame=5, mx=20),
            ],
        }
        r = client.post("/api/capital/tab", json=body)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["state"] == "ok"
        cap = db.get_capital()
        assert cap["breachlord-sac"] == 1.0
        assert cap["exalted"] == 50.0
        assert "waystone-16" not in cap
        assert "banded-wombgift" not in cap
        assert "bloodstone-of-sevira" not in cap


def test_stale_digest_scout_only_graph_does_not_wipe_sub_5ex_holdings():
    """Review #1: reopening after >6h offline (has_market()==False, scout-only >=5 ex values)
    must NOT treat <5 ex currencies as non-exchange or wipe them from capital."""
    t0 = datetime.now(UTC) - timedelta(minutes=5)
    at = _iso(t0)

    def _row(stash: str, name: str, qty: int, *, x: int) -> dict:
        return {
            "stash": stash,
            "x": x,
            "y": 0,
            "name": name,
            "base": name,
            "frame": 5,
            "qty": qty,
            "max": 20,
            "at": at,
        }

    live_graph = SimpleNamespace(
        s={"league": LEAGUE},
        has_market=lambda: True,
        values=lambda: {"exalted": 1.0, "divine": 320.0, "vaal": 0.4, "regal": 0.2},
    )
    stale_scout_graph = SimpleNamespace(
        s={"league": LEAGUE},
        has_market=lambda: False,
        values=lambda: {"exalted": 1.0, "divine": 320.0},
    )
    rows = [
        _row("Vault", "Exalted Orb", 50, x=0),
        _row("Vault", "Divine Orb", 5, x=1),
        _row("Vault", "Vaal Orb", 120, x=2),
        _row("Vault", "Regal Orb", 80, x=3),
    ]
    with _patched_registry(
        [
            ("exalted", "Exalted Orb"),
            ("divine", "Divine Orb"),
            ("vaal", "Vaal Orb"),
            ("regal", "Regal Orb"),
        ],
        {
            "exalted": "Currency",
            "divine": "Currency",
            "vaal": "Currency",
            "regal": "Currency",
        },
        subgroups={
            "exalted": "Currency",
            "divine": "Currency",
            "vaal": "Currency",
            "regal": "Currency",
        },
    ):
        with patch.object(arbitrage, "cached_graph", return_value=live_graph):
            r1 = client.post(
                "/api/capital/tab",
                json={
                    "league": LEAGUE,
                    "server_time": _iso(t0 + timedelta(seconds=30)),
                    "rows": rows,
                },
            )
            assert r1.status_code == 200
            assert db.get_capital()["vaal"] == 120.0
            assert db.get_capital()["regal"] == 80.0

        with patch.object(arbitrage, "cached_graph", return_value=stale_scout_graph):
            r2 = client.post(
                "/api/capital/tab",
                json={
                    "league": LEAGUE,
                    "server_time": _iso(t0 + timedelta(minutes=10)),
                    "rows": rows,
                },
            )
            assert r2.status_code == 200
            cap = db.get_capital()
            assert cap["vaal"] == 120.0
            assert cap["regal"] == 80.0
            assert cap["divine"] == 5.0


def test_quiet_market_preserves_ange_holdings_via_gamedata_catalog():
    """Review #2: in HC/Standard or quiet markets where a legitimate Ange item (e.g. Mirror or
    Breachlord Sac) drops out of 6h/min-vol Graph.values(), CurrencyExchange.datc64 game data
    (`gold_fees_meta`) keeps it counted while still excluding non-Ange items."""
    t0 = datetime.now(UTC) - timedelta(minutes=5)
    at = _iso(t0)
    hc_league = "HC Conquerors of Wraeclast"

    def _row(
        stash: str, name: str, qty: int, *, x: int, y: int, frame: int, mx: int
    ) -> dict:
        return {
            "stash": stash,
            "x": x,
            "y": y,
            "name": name,
            "base": name,
            "frame": frame,
            "qty": qty,
            "max": mx,
            "at": at,
        }

    # Graph has live market for exalted/divine only; mirror & breachlord-sac had no trade in 6h.
    quiet_graph = SimpleNamespace(
        s={"league": hc_league},
        has_market=lambda: True,
        values=lambda: {"exalted": 1.0, "divine": 200.0},
    )
    prev_fees = db.kv_get("gold_fees_meta")
    db.kv_set(
        "gold_fees_meta",
        {
            "Metadata/Items/Currency/CurrencyAddModToRare": {
                "fee": 25,
                "category": "Currency",
                "subcategory": "Currency",
                "standard": True,
                "challenge": True,
            },
            "Metadata/Items/Currency/CurrencyDuplicate": {
                "fee": 10000,
                "category": "Currency",
                "subcategory": "Currency",
                "standard": True,
                "challenge": True,
            },
            "Metadata/Items/Currency/BreachPinnacleKey": {
                "fee": 2500,
                "category": "Breach",
                "subcategory": "Pinnacle Fragments",
                "standard": False,
                "challenge": True,
            },
        },
    )
    try:
        with (
            _patched_registry(
                [
                    ("exalted", "Exalted Orb"),
                    ("divine", "Divine Orb"),
                    ("mirror", "Mirror of Kalandra"),
                    ("breachlord-sac", "Breachlord Sac"),
                    ("waystone-16", "Waystone (Tier 16)"),
                    ("banded-wombgift", "Banded Wombgift"),
                ],
                {
                    "exalted": "Currency",
                    "divine": "Currency",
                    "mirror": "Currency",
                    "breachlord-sac": "Breach",
                    "waystone-16": "Waystones",
                    "banded-wombgift": "Breach",
                },
                subgroups={
                    "exalted": "Currency",
                    "divine": "Currency",
                    "mirror": "Currency",
                    "breachlord-sac": "Pinnacle Fragments",
                },
            ),
            patch.object(arbitrage, "cached_graph", return_value=quiet_graph),
        ):
            currencies.registry.meta_to_trade.update(
                {
                    "Metadata/Items/Currency/CurrencyAddModToRare": "exalted",
                    "Metadata/Items/Currency/CurrencyDuplicate": "mirror",
                    "Metadata/Items/Currency/BreachPinnacleKey": "breachlord-sac",
                }
            )
            body = {
                "league": hc_league,
                "server_time": _iso(t0 + timedelta(seconds=30)),
                "rows": [
                    _row("Vault", "Exalted Orb", 50, x=0, y=0, frame=5, mx=20),
                    _row("Vault", "Mirror of Kalandra", 1, x=1, y=0, frame=5, mx=10),
                    _row("24", "Breachlord Sac", 1, x=0, y=2, frame=0, mx=0),
                    _row("24", "Waystone (Tier 16)", 5, x=1, y=2, frame=0, mx=0),
                    _row("24", "Banded Wombgift", 3, x=2, y=2, frame=5, mx=20),
                ],
            }
            r = client.post("/api/capital/tab", json=body)
            assert r.status_code == 200, r.text
            cap = db.get_capital()
            assert cap["mirror"] == 1.0
            assert cap["breachlord-sac"] == 1.0
            assert "waystone-16" not in cap
            assert "banded-wombgift" not in cap
    finally:
        db.kv_set("gold_fees_meta", prev_fees or {})


def test_upfront_graph_failure_retries_and_emits_stashhist_telemetry():
    """Review #6: if upfront cached_graph() fails, post_capital_tab must still attempt
    stashhistory.record after invalidate_caches() and emit stashhist telemetry on failure."""
    from app import devtelemetry

    t0 = datetime.now(UTC) - timedelta(minutes=5)
    at = _iso(t0)
    calls = 0

    def _always_fail():
        nonlocal calls
        calls += 1
        raise RuntimeError("transient market db error")

    logged: list[tuple[str, str]] = []
    with (
        _patched_registry(
            [("exalted", "Exalted Orb")],
            {"exalted": "Currency"},
            subgroups={"exalted": "Currency"},
        ),
        patch.object(arbitrage, "cached_graph", side_effect=_always_fail),
        patch.object(
            devtelemetry, "tlog", side_effect=lambda k, m: logged.append((k, m))
        ),
    ):
        r = client.post(
            "/api/capital/tab",
            json={
                "league": LEAGUE,
                "server_time": _iso(t0 + timedelta(seconds=30)),
                "rows": [
                    {
                        "stash": "Vault",
                        "x": 0,
                        "y": 0,
                        "name": "Exalted Orb",
                        "base": "Exalted Orb",
                        "frame": 5,
                        "qty": 50,
                        "max": 20,
                        "at": at,
                    }
                ],
            },
        )
        assert r.status_code == 200
        assert calls == 2
        assert any(k == "stashhist" and "record-error=" in m for k, m in logged), (
            f"expected stashhist record-error telemetry, got {logged}"
        )


def test_gamedata_exchange_trade_ids_fails_closed_when_meta_bridge_is_unmapped():
    """Review C#6: if gold_fees_meta has many enabled items but <50% are mapped in
    registry.meta_to_trade (cold startup before meta_bridge loads), return None instead
    of a tiny seed-only allowlist that would wipe non-seed Ange holdings."""
    from app import gamedata

    prev_fees = db.kv_get("gold_fees_meta")
    sparse_meta = {
        f"Metadata/Items/Currency/Unmapped{i}": {
            "fee": 50,
            "category": "Currency",
            "subcategory": "Currency",
            "standard": True,
            "challenge": True,
        }
        for i in range(10)
    }
    sparse_meta["Metadata/Items/Currency/CurrencyAddModToRare"] = {
        "fee": 25,
        "category": "Currency",
        "subcategory": "Currency",
        "standard": True,
        "challenge": True,
    }
    db.kv_set("gold_fees_meta", sparse_meta)
    try:
        assert gamedata.exchange_trade_ids("Conquerors of Wraeclast") is None
    finally:
        db.kv_set("gold_fees_meta", prev_fees or {})
