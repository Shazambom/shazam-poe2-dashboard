"""DB and HTTP API tests for Public Currency Stash Tab sync (`db.capital_from_tab` & `POST /api/capital/tab`).

DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_capital_from_tab.py -q
"""

from __future__ import annotations

import itertools
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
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
        now_dt=t0,
    )
    # Divine spent to 0 -> disappears from Vault; capital must keep 10 untouched
    db.capital_from_tab(
        LEAGUE, "Vault", {"exalted": (200, _iso(t0))}, now_dt=t0 + timedelta(minutes=5)
    )
    assert db.get_capital()["divine"] == 10.0
    # User manually zeros divine to 0; later loots 10 divine back into Vault -> re-syncs to 10!
    db.set_capital({"exalted": 200}, counted=["divine"])
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (10, _iso(t0 + timedelta(minutes=10))), "exalted": (200, _iso(t0))},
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


def test_http_endpoint_applies_tab_invalidates_only_on_change_and_surfaces_tab_on_capital():
    t0 = datetime.now(UTC) - timedelta(minutes=5)
    # Ensure registry has the test currencies and Currency group
    reg = currencies.registry
    orig_groups = reg.groups
    orig_ids = dict(reg.by_id)
    try:
        for tid, nm in [
            ("exalted", "Exalted Orb"),
            ("divine", "Divine Orb"),
            ("chaos", "Chaos Orb"),
        ]:
            reg.by_id.setdefault(tid, currencies.Currency(tid, nm))
        reg._stems_n = -1
        fake_groups = {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"}
        body = _vault_payload(
            {"exalted": (248, t0), "divine": (159, t0), "chaos": (51, t0)}
        )

        with (
            patch.object(reg, "groups", return_value=fake_groups),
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
    finally:
        reg.by_id = orig_ids
        reg._stems_n = -1
        reg.groups = orig_groups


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


def test_http_endpoint_uses_saved_stash_sync_tabs_setting_outside_graph_cache():
    from app import main, settings

    assert settings.DEFAULTS["stash_sync_tabs"] == []
    assert "stash_sync_tabs" in main.SETTINGS_OUTSIDE_THE_GRAPH

    t0 = datetime.now(UTC) - timedelta(minutes=5)
    reg = currencies.registry
    orig_groups = reg.groups
    orig_ids = dict(reg.by_id)
    orig_tabs = settings.get_settings().get("stash_sync_tabs", [])
    try:
        for tid, nm in [
            ("exalted", "Exalted Orb"),
            ("chaos", "Chaos Orb"),
        ]:
            reg.by_id.setdefault(tid, currencies.Currency(tid, nm))
        reg._stems_n = -1
        fake_groups = {"exalted": "Currency", "chaos": "Currency"}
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

        with (
            patch.object(reg, "groups", return_value=fake_groups),
            patch.object(arbitrage, "invalidate_caches") as inv,
        ):
            # Without custom tab configured, Dump is ignored (none)
            settings.save_settings({"stash_sync_tabs": []})
            r0 = client.post("/api/capital/tab", json=body)
            assert r0.status_code == 200
            assert r0.json()["state"] == "none"

            # Saving stash_sync_tabs via PUT /api/settings does NOT invalidate route/graph caches
            rp = client.put(
                "/api/settings", json={"patch": {"stash_sync_tabs": ["Dump"]}}
            )
            assert rp.status_code == 200
            assert rp.json()["stash_sync_tabs"] == ["Dump"]
            assert inv.call_count == 0

            # Now POST /api/capital/tab syncs Dump and surfaces tabs=['Dump']
            r1 = client.post("/api/capital/tab", json=body)
            assert r1.status_code == 200
            d1 = r1.json()
            assert d1["state"] == "ok"
            assert d1["tabs"] == ["Dump"]
            assert d1["auto_tabs"] == []
            assert d1["changed"] == {"chaos": 15.0}

            # Cached reapply (reapply=True) must preserve original synced_at instead of advancing to now
            first_at = d1["at"]
            r2 = client.post("/api/capital/tab", json={**body, "reapply": True})
            assert r2.status_code == 200
            assert r2.json()["at"] == first_at

            # Removing the last custom tab + reapply=True clears stale sync metadata
            settings.save_settings({"stash_sync_tabs": []})
            r3 = client.post("/api/capital/tab", json={**body, "reapply": True})
            assert r3.status_code == 200
            assert r3.json()["state"] == "none"
            assert db.currency_sync_meta(LEAGUE) is None
    finally:
        settings.save_settings({"stash_sync_tabs": orig_tabs})
        reg.by_id = orig_ids
        reg._stems_n = -1
        reg.groups = orig_groups
