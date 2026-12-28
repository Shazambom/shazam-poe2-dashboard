"""Tests for Stash Sync History: migration #10, snapshot capture, dedup, 60-day TTL,
series/window rate math, snapshot-to-snapshot diff (counts + price appreciation), and API.

DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_stash_history.py -q
"""

from __future__ import annotations

import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import cast
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from starlette.testclient import TestClient

from app import (
    arbitrage,
    currencies,
    datapolicy,
    db,
    migrations_user,
    settings,
    stashhistory,
)
from app.main import app

client = TestClient(app)
LEAGUE = "History-test-league"
OTHER_LEAGUE = "History-other-league"


class _FakeGraph:
    def __init__(
        self,
        ref_values: dict[str, float],
        ref: str = "exalted",
        has_edges: bool = True,
        league: str = LEAGUE,
    ):
        self._values = dict(ref_values)
        self.s = {"reference": ref, "league": league}
        self._has_edges = has_edges

    def has_market(self) -> bool:
        return self._has_edges

    def values(self) -> dict[str, float]:
        return dict(self._values)


def _graph(
    ref_values: dict[str, float],
    ref: str = "exalted",
    has_edges: bool = True,
    league: str = LEAGUE,
) -> arbitrage.Graph:
    return cast(
        arbitrage.Graph,
        _FakeGraph(ref_values, ref=ref, has_edges=has_edges, league=league),
    )


def _prices(
    div: float = 400.0,
    chaos: float = 10.0,
    lock: float | None = 40000.0,
    mirror: float | None = 400000.0,
    **extra: float,
) -> dict[str, float]:
    out: dict[str, float] = {"exalted": 1.0, "chaos": chaos, "divine": div}
    if lock is not None:
        out["hinekoras-lock"] = lock
    if mirror is not None:
        out["mirror"] = mirror
    out.update(extra)
    return out


def setup_function():
    with db.tx() as c:
        c.execute("DELETE FROM stash_snapshots")
        c.execute("DELETE FROM capital")
    db.kv_set("currency_sync_state", None)
    db.kv_set("capital_counted_at", None)


teardown_function = setup_function


def test_migration_10_exists_is_idempotent_and_uses_covering_indexes():
    m10 = next(m for m in migrations_user.USER_MIGRATIONS if m[0] == 10)
    assert m10[0] == 10
    with db.tx() as c:
        # Running migration #10 again must be a safe no-op.
        m10[2](c)

    with db.q() as c:
        series_plan = " ".join(
            r["detail"]
            for r in c.execute(
                "EXPLAIN QUERY PLAN SELECT id, at, exalted, chaos, divine, hinekoras_lock, mirror "
                "FROM stash_snapshots WHERE league = ? AND at >= ? ORDER BY at ASC, id ASC",
                (LEAGUE, 0),
            ).fetchall()
        )
        prune_plan = " ".join(
            r["detail"]
            for r in c.execute(
                "EXPLAIN QUERY PLAN DELETE FROM stash_snapshots WHERE at < ?",
                (0,),
            ).fetchall()
        )
    assert "COVERING INDEX stash_snapshots_line" in series_plan
    assert "TEMP B-TREE" not in series_plan
    assert "INDEX stash_snapshots_at" in prune_plan


def test_stash_units_constant_matches_datapolicy_ttl():
    assert settings.STASH_UNITS == (
        "exalted",
        "chaos",
        "divine",
        "hinekoras-lock",
        "mirror",
    )
    assert datapolicy.STASH_HISTORY_DAYS == 60


def test_record_stores_exact_counts_prices_and_5_unit_totals_and_handles_missing_anchors():
    t0 = 1_800_000_000
    g = _graph(
        _prices(
            div=400.0,
            chaos=10.0,
            lock=40000.0,
            mirror=None,
            **{"omen-of-light": 2000.0},
        )
    )
    caps = {
        "divine": 10.0,
        "chaos": 200.0,
        "omen-of-light": 2.0,
        "unpriced-orb": 5.0,
        "zero-orb": 0.0,
    }
    # Total in ex = 10*400 + 200*10 + 2*2000 = 4000 + 2000 + 4000 = 10000 ex
    # chaos = 1000, divine = 25, lock = 0.25, mirror = None
    assert stashhistory.record(LEAGUE, caps, g, g.values(), now=t0) is True

    with db.q() as c:
        row = dict(
            c.execute(
                "SELECT * FROM stash_snapshots WHERE league = ?", (LEAGUE,)
            ).fetchone()
        )
    assert row["at"] == t0
    assert row["exalted"] == pytest.approx(10000.0)
    assert row["chaos"] == pytest.approx(1000.0)
    assert row["divine"] == pytest.approx(25.0)
    assert row["hinekoras_lock"] == pytest.approx(0.25)
    assert row["mirror"] is None

    snap = json.loads(row["snapshot"])
    assert snap["v"] == 1
    assert snap["ref"] == "exalted"
    assert snap["c"]["divine"] == [10.0, 400.0]
    assert snap["c"]["unpriced-orb"] == [5.0, None]
    assert "zero-orb" not in snap["c"]


def test_record_skips_when_market_graph_has_no_edges():
    g = _graph({}, has_edges=False)
    assert (
        stashhistory.record(LEAGUE, {"divine": 10.0}, g, g.values(), now=1_800_000_000)
        is False
    )
    with db.q() as c:
        assert c.execute("SELECT COUNT(*) FROM stash_snapshots").fetchone()[0] == 0


def test_record_dedups_identical_state_and_captures_both_count_and_price_moves():
    t0 = 1_800_000_000
    g1 = _graph(_prices(div=400.0, **{"omen-of-light": 2000.0}))
    assert (
        stashhistory.record(
            LEAGUE, {"divine": 10.0, "omen-of-light": 2.0}, g1, g1.values(), now=t0
        )
        is True
    )

    # Exact same counts and prices 10 min later -> read-only dedup skips write tx and tx_gen bump.
    gen_before = db.tx_gen()
    assert (
        stashhistory.record(
            LEAGUE,
            {"divine": 10.0, "omen-of-light": 2.0},
            g1,
            g1.values(),
            now=t0 + 600,
        )
        is False
    )
    assert db.tx_gen() == gen_before
    with db.q() as c:
        rows = c.execute(
            "SELECT at, divine FROM stash_snapshots WHERE league = ? ORDER BY id",
            (LEAGUE,),
        ).fetchall()
    assert len(rows) == 1
    assert rows[0]["at"] == t0

    # Cross-league graph mismatch must refuse to record bogus prices under LEAGUE.
    g_other = _graph(_prices(div=999.0), league=OTHER_LEAGUE)
    assert (
        stashhistory.record(
            LEAGUE, {"divine": 10.0}, g_other, g_other.values(), now=t0 + 900
        )
        is False
    )

    # Price of omen-of-light rises 2000 -> 2400 ex (same counts!) -> captures appreciation as a new row!
    g2 = _graph(_prices(div=400.0, **{"omen-of-light": 2400.0}))
    assert (
        stashhistory.record(
            LEAGUE,
            {"divine": 10.0, "omen-of-light": 2.0},
            g2,
            g2.values(),
            now=t0 + 3600,
        )
        is True
    )
    with db.q() as c:
        rows = c.execute(
            "SELECT at, divine FROM stash_snapshots WHERE league = ? ORDER BY id",
            (LEAGUE,),
        ).fetchall()
    assert len(rows) == 2
    assert rows[0]["divine"] == pytest.approx(20.0)
    assert rows[1]["divine"] == pytest.approx(22.0)


def test_ttl_prunes_rows_older_than_60_days_and_idle_prune_skips_write_tx():
    now = 1_800_000_000
    ttl_s = datapolicy.STASH_HISTORY_DAYS * 86400
    g = _graph(_prices())

    assert (
        stashhistory.record(
            LEAGUE, {"divine": 1.0}, g, g.values(), now=now - ttl_s - 10
        )
        is True
    )
    assert (
        stashhistory.record(
            LEAGUE, {"divine": 2.0}, g, g.values(), now=now - ttl_s + 100
        )
        is True
    )

    # Prune deletes the 60d+10s row and keeps the fresh one.
    deleted = stashhistory.prune(now=now)
    assert deleted == 1
    with db.q() as c:
        kept = c.execute(
            "SELECT divine FROM stash_snapshots WHERE league = ?", (LEAGUE,)
        ).fetchall()
    assert [r["divine"] for r in kept] == [pytest.approx(2.0)]

    # Second prune finds nothing expired and must NOT bump db.tx_gen().
    gen_before = db.tx_gen()
    assert stashhistory.prune(now=now) == 0
    assert db.tx_gen() == gen_before


def test_series_window_rate_captures_counts_and_price_moves_and_respects_min_span():
    now = 1_800_000_000
    g1 = _graph(_prices(div=400.0, lock=40000.0))  # 1 lock = 100 div
    g2 = _graph(
        _prices(div=400.0, lock=42000.0)
    )  # 1 lock = 105 div (+5 div appreciation)
    # 2h ago: 10 div + 1 lock = 110 div
    stashhistory.record(
        LEAGUE, {"divine": 10.0, "hinekoras-lock": 1.0}, g1, g1.values(), now=now - 7200
    )
    # 1h ago: 13 div + 1 lock @ 105 div = 118 div (+8 div total)
    stashhistory.record(
        LEAGUE, {"divine": 13.0, "hinekoras-lock": 1.0}, g2, g2.values(), now=now - 3600
    )
    # now: 15 div + 1 lock @ 105 div = 120 div (+10 div over 2h = +5 div/hr!)
    stashhistory.record(
        LEAGUE, {"divine": 15.0, "hinekoras-lock": 1.0}, g2, g2.values(), now=now
    )
    # Other league must stay isolated.
    g_other = _graph(_prices(div=400.0), league=OTHER_LEAGUE)
    stashhistory.record(
        OTHER_LEAGUE, {"divine": 999.0}, g_other, g_other.values(), now=now
    )

    s = stashhistory.series(LEAGUE, hours=24, now=now)
    assert s["units"] == list(settings.STASH_UNITS)
    assert s["total_points_60d"] == 3
    assert len(s["points"]) == 3
    assert s["last"]["delta"][2] == pytest.approx(2.0)  # 120 - 118 div
    assert s["window"]["span_s"] == 7200
    assert s["window"]["delta"][2] == pytest.approx(10.0)  # 120 - 110 div
    assert s["window"]["per_hour"][2] == pytest.approx(5.0)  # +10 div / 2h

    # Negative depreciation / spend is signed negative too.
    stashhistory.record(
        LEAGUE, {"divine": 5.0, "hinekoras-lock": 1.0}, g2, g2.values(), now=now + 3600
    )
    s_down = stashhistory.series(LEAGUE, hours=24, now=now + 3600)
    assert s_down["last"]["delta"][2] == pytest.approx(-10.0)
    assert s_down["window"]["delta"][2] == pytest.approx(0.0)  # 110 -> 110


def test_series_suppresses_per_hour_under_min_span_and_thins_large_series():
    now = 1_800_000_000
    g = _graph(_prices(div=400.0))
    stashhistory.record(LEAGUE, {"divine": 10.0}, g, g.values(), now=now - 120)
    stashhistory.record(LEAGUE, {"divine": 12.0}, g, g.values(), now=now)
    short = stashhistory.series(LEAGUE, hours=24, now=now)
    assert short["window"]["delta"][2] == pytest.approx(2.0)
    assert short["window"]["per_hour"] is None

    # Now insert 300 distinct points and verify thinning keeps first + last within MAX_POINTS + 1.
    with db.tx() as c:
        c.execute("DELETE FROM stash_snapshots")
    for i in range(300):
        stashhistory.record(
            LEAGUE, {"divine": float(10 + i)}, g, g.values(), now=now - (300 - i) * 600
        )
    wide = stashhistory.series(LEAGUE, hours=1440, now=now)
    assert len(wide["points"]) <= stashhistory.MAX_POINTS + 1
    assert wide["points"][0]["v"][2] == pytest.approx(10.0)
    assert wide["points"][-1]["v"][2] == pytest.approx(309.0)


def test_diff_breaks_down_both_quantity_changes_and_price_appreciation_with_exact_sum():
    now = 1_800_000_000
    g1 = _graph(_prices(div=400.0, lock=40000.0, chaos=10.0))
    g2 = _graph(_prices(div=400.0, lock=43200.0, chaos=10.0))  # Lock +8 div each!
    stashhistory.record(
        LEAGUE,
        {"divine": 10.0, "hinekoras-lock": 1.0, "chaos": 100.0},
        g1,
        g1.values(),
        now=now - 3600,
    )
    stashhistory.record(
        LEAGUE,
        {"divine": 15.0, "hinekoras-lock": 1.0, "chaos": 100.0},
        g2,
        g2.values(),
        now=now,
    )

    s = stashhistory.series(LEAGUE, hours=24, now=now)
    from_id, to_id = s["points"][0]["id"], s["points"][1]["id"]
    d = stashhistory.diff(from_id, to_id, now=now)
    assert d is not None
    # Total change: +8 div (Lock price) + 5 div (Divine count) = +13 div; Chaos has 0 div delta
    # (kept in payload because Lock moved, so Lock-denominated rows also sum to Total change).
    assert d["delta"][2] == pytest.approx(13.0)
    by_cur = {r["currency"]: r for r in d["rows"]}
    div_moved = [r["currency"] for r in d["rows"] if abs(r["delta"][2] or 0.0) > 1e-9]
    assert div_moved == ["hinekoras-lock", "divine"]
    assert by_cur["hinekoras-lock"]["delta_qty"] == 0.0
    assert by_cur["hinekoras-lock"]["delta"][2] == pytest.approx(8.0)
    assert by_cur["hinekoras-lock"]["from_px"][2] == pytest.approx(100.0)
    assert by_cur["hinekoras-lock"]["to_px"][2] == pytest.approx(108.0)
    assert by_cur["divine"]["delta_qty"] == 5.0
    assert by_cur["divine"]["delta"][2] == pytest.approx(5.0)
    assert by_cur["chaos"]["delta"][2] == pytest.approx(0.0)
    # Exact sum identity in BOTH Divine and Lock units.
    assert sum(r["delta"][2] for r in d["rows"]) == pytest.approx(d["delta"][2])
    assert sum(r["delta"][3] for r in d["rows"]) == pytest.approx(d["delta"][3])

    # Numeraire appreciation (Lock rises while Divine/Chaos counts stay flat) must keep
    # Divine/Chaos in diff rows so Lock-denominated rows reconcile to Total change in Locks.
    g_lock_up = _graph(_prices(div=400.0, lock=44000.0, chaos=10.0))
    stashhistory.record(
        LEAGUE, {"divine": 100.0, "hinekoras-lock": 1.0}, g1, g1.values(), now=now + 100
    )
    stashhistory.record(
        LEAGUE,
        {"divine": 100.0, "hinekoras-lock": 1.0},
        g_lock_up,
        g_lock_up.values(),
        now=now + 200,
    )
    s_lock = stashhistory.series(LEAGUE, hours=24, now=now + 200)
    d_lock = stashhistory.diff(
        s_lock["points"][-2]["id"], s_lock["points"][-1]["id"], now=now + 200
    )
    assert d_lock is not None
    assert sum(r["delta"][3] for r in d_lock["rows"]) == pytest.approx(
        d_lock["delta"][3]
    )
    assert any(r["currency"] == "divine" for r in d_lock["rows"])

    # Unpriced -> priced holding transition reconciles with to_total - from_total.
    g3 = _graph(_prices(div=400.0, lock=43200.0, chaos=10.0, **{"thin-orb": 2000.0}))
    stashhistory.record(
        LEAGUE,
        {"divine": 15.0, "hinekoras-lock": 1.0, "chaos": 100.0, "thin-orb": 5.0},
        g2,
        g2.values(),
        now=now + 600,
    )
    stashhistory.record(
        LEAGUE,
        {"divine": 15.0, "hinekoras-lock": 1.0, "chaos": 100.0, "thin-orb": 5.0},
        g3,
        g3.values(),
        now=now + 1200,
    )
    s2 = stashhistory.series(LEAGUE, hours=24, now=now + 1200)
    d2 = stashhistory.diff(
        s2["points"][-2]["id"], s2["points"][-1]["id"], now=now + 1200
    )
    assert d2 is not None
    assert d2["delta"][2] == pytest.approx(25.0)
    assert [r["currency"] for r in d2["rows"]] == ["thin-orb"]
    assert d2["rows"][0]["delta"][2] == pytest.approx(25.0)


def test_http_endpoints_record_on_capital_tab_and_serve_series_and_diff():
    t0 = datetime.now(UTC) - timedelta(minutes=20)
    iso = t0.strftime("%Y-%m-%dT%H:%M:%SZ")
    payload = {
        "league": LEAGUE,
        "rows": [
            {
                "stash": "Vault",
                "x": 6,
                "y": 0,
                "name": "Exalted Orb",
                "base": "Exalted Orb",
                "frame": 5,
                "qty": 200,
                "max": 20,
                "at": iso,
                "icon": None,
            },
            {
                "stash": "Vault",
                "x": 7,
                "y": 0,
                "name": "Divine Orb",
                "base": "Divine Orb",
                "frame": 5,
                "qty": 10,
                "max": 10,
                "at": iso,
                "icon": None,
            },
            {
                "stash": "Vault",
                "x": 4,
                "y": 0,
                "name": "Chaos Orb",
                "base": "Chaos Orb",
                "frame": 5,
                "qty": 50,
                "max": 20,
                "at": iso,
                "icon": None,
            },
        ],
    }
    g = _graph(_prices(div=400.0, chaos=10.0))
    reg = currencies.registry
    orig_ids = dict(reg.by_id)
    try:
        for tid, nm in [
            ("exalted", "Exalted Orb"),
            ("divine", "Divine Orb"),
            ("chaos", "Chaos Orb"),
        ]:
            reg.by_id.setdefault(tid, currencies.Currency(tid, nm))
        reg._stems_n = -1
        with (
            patch.object(arbitrage, "cached_graph", return_value=g),
            patch.object(
                reg,
                "group_meta",
                return_value=(
                    {"exalted": "Currency", "divine": "Currency", "chaos": "Currency"},
                    {},
                ),
            ),
        ):
            r1 = client.post("/api/capital/tab", json=payload)
            assert r1.status_code == 200
            assert r1.json()["history"] is True

            # Identical sync -> deduped (history: False)
            r2 = client.post("/api/capital/tab", json=payload)
            assert r2.status_code == 200
            assert r2.json()["history"] is False

            # Count increase -> records second snapshot
            payload2 = json.loads(json.dumps(payload))
            payload2["rows"][1]["qty"] = 12
            payload2["rows"][1]["at"] = (t0 + timedelta(minutes=15)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            r3 = client.post("/api/capital/tab", json=payload2)
            assert r3.status_code == 200
            assert r3.json()["history"] is True

            # A history error must never fail POST /api/capital/tab.
            with patch.object(stashhistory, "record", side_effect=RuntimeError("boom")):
                r4 = client.post("/api/capital/tab", json=payload2)
                assert r4.status_code == 200
                assert r4.json()["state"] == "ok"
                assert r4.json()["history"] is False
    finally:
        reg.by_id = orig_ids
        reg._stems_n = -1

    hist = client.get("/api/stash/history", params={"league": LEAGUE, "hours": 24})
    assert hist.status_code == 200
    body = hist.json()
    assert len(body["points"]) == 2

    diff_r = client.get(
        "/api/stash/history/diff",
        params={"from_id": body["points"][0]["id"], "to_id": body["points"][1]["id"]},
    )
    assert diff_r.status_code == 200
    assert diff_r.json()["delta"][2] == pytest.approx(2.0)

    # Missing diff returns 404.
    assert (
        client.get(
            "/api/stash/history/diff", params={"from_id": 99999, "to_id": 99998}
        ).status_code
        == 404
    )


def test_short_window_includes_recent_baseline_anchor_but_not_ancient_snapshots():
    now = 1_800_000_000
    g = _graph(_prices(div=400.0))
    # Two hourly syncs spaced 61 minutes apart, latest 10 minutes ago -> 1h window catches
    # only the latest snapshot directly, so series() pulls in the 61m-prior baseline anchor.
    stashhistory.record(LEAGUE, {"divine": 10.0}, g, g.values(), now=now - 4260)
    stashhistory.record(LEAGUE, {"divine": 14.0}, g, g.values(), now=now - 600)
    s = stashhistory.series(LEAGUE, hours=1, now=now)
    assert len(s["points"]) == 2
    assert s["window"]["delta"][2] == pytest.approx(4.0)

    # An ancient snapshot 10 days earlier must NOT be pulled into a 1h window.
    setup_function()
    stashhistory.record(LEAGUE, {"divine": 10.0}, g, g.values(), now=now - 10 * 86400)
    stashhistory.record(LEAGUE, {"divine": 14.0}, g, g.values(), now=now - 600)
    s_old = stashhistory.series(LEAGUE, hours=1, now=now)
    assert len(s_old["points"]) == 1
    assert s_old["window"] is None
