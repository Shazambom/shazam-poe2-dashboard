"""Day-0 empty-league drill: verifies every read/stream API endpoint under 0h and 2h of market data.

Simulates a brand-new league ("Conquerors of Wraeclast") appearing before any daily history exists
in `league_daily`, verifying:
  - Unset league auto-selects the new league over an older league with daily history.
  - All Board, Economy (Hold, Movers, Inflation, LeagueArc, Arc, Market), Stash, Strat, Convert,
    and Arbitrage SSE endpoints return 200 with zero NaN/Infinity values at both 0h and 2h.
  - At 2h of hourly digest data, Board prices and Convert routes light up immediately.
"""

from __future__ import annotations

import json
import math
import sys
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import db, digest, gateway, main, settings
from app.currencies import registry

NEW_LEAGUE = "Conquerors of Wraeclast"
OLD_LEAGUE = "Forbidden Rites"


def _find_non_finite(obj: Any, path: str = "") -> list[str]:
    if isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        return [f"{path}={obj}"]
    if isinstance(obj, dict):
        return [
            hit for k, v in obj.items() for hit in _find_non_finite(v, f"{path}.{k}")
        ]
    if isinstance(obj, list):
        return [
            hit
            for i, v in enumerate(obj)
            for hit in _find_non_finite(v, f"{path}[{i}]")
        ]
    return []


def _boot_day0_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hours_of_data: int
) -> TestClient:
    user_db = tmp_path / "user.sqlite"
    market_db = tmp_path / "market.sqlite"

    monkeypatch.setattr(db, "USER_DB_PATH", user_db)
    monkeypatch.setattr(db, "MARKET_DB_PATH", market_db)
    monkeypatch.setattr(db, "MARKET_SEED_PATH", tmp_path / "missing-seed.sqlite.gz")
    monkeypatch.setattr(db, "_local", threading.local())
    monkeypatch.setattr(gateway, "_client", None)

    async def offline_request(
        method: str, url: str, *, policy: object = None, **_kwargs: object
    ) -> httpx.Response:
        del policy
        return httpx.Response(503, request=httpx.Request(method, url))

    monkeypatch.setattr(gateway, "request", offline_request)
    db._boot_databases()

    now_h = (int(time.time()) // 3600) * 3600
    monkeypatch.setitem(digest.state, "last_hour", now_h if hours_of_data > 0 else None)
    monkeypatch.setitem(
        digest.state, "last_fetch", time.time() if hours_of_data > 0 else None
    )
    monkeypatch.setitem(digest.state, "last_error", None)
    monkeypatch.setitem(digest.state, "rows", hours_of_data * 3)
    settings.forget_youngest()

    currencies = [
        {
            "id": "exalted",
            "text": "Exalted Orb",
            "category": "currency",
            "image": "/img/ex.png",
        },
        {
            "id": "divine",
            "text": "Divine Orb",
            "category": "currency",
            "image": "/img/div.png",
        },
        {
            "id": "chaos",
            "text": "Chaos Orb",
            "category": "currency",
            "image": "/img/chaos.png",
        },
        {
            "id": "vaal",
            "text": "Vaal Orb",
            "category": "currency",
            "image": "/img/vaal.png",
        },
    ]
    with db.tx() as conn:
        conn.execute("INSERT OR REPLACE INTO kv VALUES('settings', '{}')")
        conn.execute(
            "INSERT OR REPLACE INTO kv_ops VALUES('currencies_v1', ?)",
            (json.dumps(currencies),),
        )
        conn.execute(
            "INSERT OR REPLACE INTO kv_ops VALUES('lh_current', ?)",
            (json.dumps([OLD_LEAGUE, NEW_LEAGUE]),),
        )
        conn.execute(
            "INSERT OR REPLACE INTO kv_ops VALUES('trade_leagues', ?)",
            (
                json.dumps(
                    {
                        "at": time.time(),
                        "leagues": [
                            {"id": NEW_LEAGUE, "text": NEW_LEAGUE},
                            {"id": OLD_LEAGUE, "text": OLD_LEAGUE},
                        ],
                    }
                ),
            ),
        )
        conn.execute(
            "INSERT OR REPLACE INTO league_daily(league, item_id, day, close, average, volume)"
            " VALUES(?,?,?,?,?,?)",
            (OLD_LEAGUE, 291, "2026-09-04", 120.0, 120.0, 5000),
        )
        if hours_of_data > 0:
            meta_of = {
                tid: registry.metas(tid)[0]
                for tid in ("exalted", "divine", "chaos", "vaal")
            }
            rows = []
            for offset in range(hours_of_data):
                hour = now_h - offset * 3600
                for a, b, va, vb, hsa, hsb in (
                    ("divine", "exalted", 100, 10_000, 50, 5_000),
                    ("chaos", "exalted", 500, 2_500, 200, 1_000),
                    ("divine", "chaos", 80, 1_600, 40, 800),
                ):
                    ma, mb = meta_of[a], meta_of[b]
                    rows.append(
                        (
                            hour,
                            NEW_LEAGUE,
                            f"{ma}|{mb}",
                            ma,
                            mb,
                            va,
                            vb,
                            None,
                            None,
                            hsa,
                            hsb,
                            None,
                            None,
                            None,
                            None,
                        )
                    )
            conn.executemany(
                "INSERT OR REPLACE INTO digest_markets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                rows,
            )

    return TestClient(main.app)


@pytest.mark.parametrize("hours_of_data", [0, 2])
def test_day0_new_league_endpoints_never_crash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hours_of_data: int
) -> None:
    client = _boot_day0_client(tmp_path, monkeypatch, hours_of_data)

    status = client.get("/api/status")
    assert status.status_code == 200
    status_json = status.json()
    assert status_json["league"] == NEW_LEAGUE

    json_endpoints = [
        "/api/health",
        "/api/leagues",
        "/api/currencies",
        "/api/board",
        "/api/hold",
        "/api/movers",
        "/api/inflation",
        "/api/inflation/cross",
        "/api/inflation/marketcap",
        "/api/leaguearc",
        "/api/arc?item=Divine+Orb",
        "/api/signals",
        "/api/convert?have=chaos&want=divine&amount=100",
        "/api/market/edges",
        "/api/market/top",
        "/api/market/history?a=divine&b=exalted",
        "/api/capital",
        "/api/sales",
        "/api/strategy/calc",
        "/api/mods/pools",
        "/api/arbitrage/presets",
    ]
    payloads: dict[str, Any] = {}
    for url in json_endpoints:
        resp = client.get(url)
        assert resp.status_code == 200, (
            f"{url} returned {resp.status_code}: {resp.text}"
        )
        data = resp.json()
        assert not _find_non_finite(data), f"non-finite value in {url}"
        payloads[url] = data

    # /api/asset cleanly 404s at 0h, then serves 200 OK once hourly digest data lands at 2h
    asset_resp = client.get("/api/asset?q=divine")
    if hours_of_data == 0:
        assert asset_resp.status_code == 404
    else:
        assert asset_resp.status_code == 200
        assert not _find_non_finite(asset_resp.json())

    sse = client.get("/api/routes/stream?preset=balanced")
    assert sse.status_code == 200
    assert "event: done" in sse.text

    board_mids = {row["id"]: row["mid"] for row in payloads["/api/board"]["rows"]}
    convert_res = payloads["/api/convert?have=chaos&want=divine&amount=100"]
    if hours_of_data == 0:
        assert all(mid is None for mid in board_mids.values())
        assert convert_res["best"] is None
    else:
        assert board_mids["divine"] == pytest.approx(100.0)
        assert board_mids["chaos"] == pytest.approx(5.0)
        assert convert_res["best"] is not None
        assert convert_res["direct"] is not None
