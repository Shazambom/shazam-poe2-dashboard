"""Sales ledger (trading roadmap batch 6): migration 5, idempotent upsert, league filter, endpoints.

DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_sales.py -q
"""

import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from starlette.testclient import TestClient

from app import db, migrations_user
from app.main import app

client = TestClient(app)

ROW = {
    "time": "2026-09-16T20:11:03Z",
    "item_id": "abc123",
    "item": {
        "name": "Hate Pelt",
        "typeLine": "Vaal Regalia",
        "rarity": "Rare",
        "frameType": 2,
        "ilvl": 82,
        "properties": [
            {"name": "Energy Shield", "values": [["512", 1]], "displayMode": 0}
        ],
        "explicitMods": ["+120 to maximum Life"],
    },
    "price": {"amount": 3, "currency": "divine"},
}


def test_m5_creates_the_table_and_is_idempotent(tmp_path):
    c = sqlite3.connect(str(tmp_path / "u.sqlite"))
    c.executescript(db.USER_SCHEMA)
    migrations_user._m5_sales(c)
    migrations_user._m5_sales(c)
    cols = [r[1] for r in c.execute("PRAGMA table_info(sales)")]
    assert cols == [
        "item_id",
        "time",
        "league",
        "price_amount",
        "price_currency",
        "item_json",
    ]
    assert (5, migrations_user._m5_sales) in [
        (n, fn) for n, _, fn in migrations_user.USER_MIGRATIONS
    ]


def test_ingest_is_idempotent_and_filters_by_league():
    r1 = client.post(
        "/api/sales/ingest",
        json={"league": "L1", "result": [ROW, {**ROW, "item_id": "def"}]},
    ).json()
    assert r1["ok"] and r1["new"] == 2 and r1["total"] == 2
    r2 = client.post("/api/sales/ingest", json={"league": "L1", "result": [ROW]}).json()
    assert r2["new"] == 0 and r2["total"] == 2, "same item_id+time twice → one row"
    client.post(
        "/api/sales/ingest",
        json={"league": "L2", "result": [{**ROW, "item_id": "zzz"}]},
    )
    got = client.get("/api/sales?league=L1").json()
    assert [r["item_id"] for r in got["rows"]] == ["abc123", "def"] or sorted(
        r["item_id"] for r in got["rows"]
    ) == ["abc123", "def"]
    assert got["rows"][0]["item"]["name"] == "Hate Pelt" and got["rows"][0][
        "price"
    ] == {"amount": 3, "currency": "divine"}
    assert set(got["leagues"]) == {"L1", "L2"}
    assert len(client.get("/api/sales").json()["rows"]) == 3
    assert (
        client.post("/api/sales/ingest", json={"league": " ", "result": []}).status_code
        == 400
    )


def test_rows_without_identity_are_skipped():
    r = client.post(
        "/api/sales/ingest",
        json={"league": "L3", "result": [{"item": {}}, {"item_id": "x"}]},
    ).json()
    assert r["new"] == 0 and r["total"] == 0


def test_new_sales_credit_capital_once():
    db.set_capital({"divine": 10})
    sold = {
        **ROW,
        "time": "2099-01-01T00:00:00Z",
    }  # made after counting began (older sales: test_sales_credit.py)
    r = client.post(
        "/api/sales/ingest",
        json={
            "league": "L9",
            "result": [
                {**sold, "item_id": "cap1"},
                {
                    **sold,
                    "item_id": "cap2",
                    "price": {"amount": 40, "currency": "chaos"},
                },
            ],
        },
    ).json()
    assert r["new"] == 2 and r["credited"] == 2
    assert db.get_capital() == {"divine": 13, "chaos": 40}
    client.post(
        "/api/sales/ingest",
        json={"league": "L9", "result": [{**sold, "item_id": "cap1"}]},
    )  # same sale again
    assert db.get_capital() == {"divine": 13, "chaos": 40}, (
        "a re-fetched sale never credits twice"
    )
    db.set_capital({})


def test_sales_capital_and_currencies_etag_304_and_invalidation():
    bloated = {
        **ROW,
        "item_id": "slim1",
        "item": {
            **ROW["item"],
            "socketedItems": [{"name": "Huge Rune", "explicitMods": ["+50 Life"]}],
            "grantedSkills": [{"name": "Huge Skill"}],
        },
    }
    client.post("/api/sales/ingest", json={"league": "LEtag", "result": [bloated]})

    r1 = client.get("/api/sales?league=LEtag")
    assert r1.status_code == 200 and r1.headers.get("etag")
    item_out = r1.json()["rows"][0]["item"]
    assert item_out["name"] == "Hate Pelt"
    assert "socketedItems" not in item_out and "grantedSkills" not in item_out
    assert (
        client.get(
            "/api/sales?league=LEtag", headers={"If-None-Match": r1.headers["etag"]}
        ).status_code
        == 304
    )

    # New sale invalidates /api/sales ETag
    client.post(
        "/api/sales/ingest",
        json={"league": "LEtag", "result": [{**ROW, "item_id": "slim2"}]},
    )
    r2 = client.get(
        "/api/sales?league=LEtag", headers={"If-None-Match": r1.headers["etag"]}
    )
    assert r2.status_code == 200 and len(r2.json()["rows"]) == 2

    # /api/capital ETag + 304 + invalidation on PUT /api/capital
    db.set_capital({"divine": 5})
    c1 = client.get("/api/capital")
    assert c1.status_code == 200 and c1.headers.get("etag")
    assert (
        client.get(
            "/api/capital", headers={"If-None-Match": c1.headers["etag"]}
        ).status_code
        == 304
    )
    client.put("/api/capital", json={"entries": {"divine": 6}, "counted": ["divine"]})
    c2 = client.get("/api/capital", headers={"If-None-Match": c1.headers["etag"]})
    assert c2.status_code == 200 and c2.headers["etag"] != c1.headers["etag"]
    db.set_capital({})

    # /api/currencies ETag + 304 (including RFC 9110 multi-tag and strong-tag forms)
    cur1 = client.get("/api/currencies")
    assert cur1.status_code == 200 and cur1.headers.get("etag")
    assert cur1.headers.get("cache-control") == "no-cache"
    etag = cur1.headers["etag"]
    assert (
        client.get("/api/currencies", headers={"If-None-Match": etag}).status_code
        == 304
    )
    assert (
        client.get(
            "/api/currencies",
            headers={"If-None-Match": f'W/"other", {etag[2:]}'},
        ).status_code
        == 304
    )

    # Risk #6: PUT /api/capital with matching If-None-Match must still return 200 JSON, never 304
    db.set_capital({"divine": 7})
    c_before = client.get("/api/capital")
    put_resp = client.put(
        "/api/capital",
        json={"entries": {"divine": 7}, "counted": ["divine"]},
        headers={"If-None-Match": c_before.headers["etag"]},
    )
    assert put_resp.status_code == 200 and put_resp.json()["rows"]
    db.set_capital({})

    # Risk #7: transient g.values() failure in /api/sales must not poison _sales_memo
    from unittest.mock import patch

    from app import arbitrage

    g = arbitrage.cached_graph()
    calls = 0
    orig_values = g.values

    def flaky_values():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("transient")
        return orig_values()

    with patch.object(g, "values", flaky_values):
        s_err = client.get("/api/sales?league=LEtag")
        assert s_err.status_code == 200 and s_err.json()["prices"] == {}
        s_ok = client.get("/api/sales?league=LEtag")
        assert s_ok.status_code == 200 and calls == 2
