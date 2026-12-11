"""Unit tests for gamedata schema caching, patch invalidation, and row-width retry."""

from __future__ import annotations

import asyncio
import json
import logging
import struct
import sys
import threading
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from app import db, gamedata, gateway, migrations_user

META_ID = "Metadata/Items/Currency/TestOrb"
CATEGORY = "Currency"


def _string_dat(text: str) -> bytes:
    row = struct.pack("<Q", len(gamedata.MAGIC))
    payload = text.encode("utf-16-le") + b"\x00\x00\x00\x00"
    return struct.pack("<I", 1) + row + gamedata.MAGIC + payload


def _ce_dat(fee: int, *, extra_col: int | None = None) -> bytes:
    if extra_col is None:
        row = struct.pack("<QQQiBB", 0, 0, 0, fee, 1, 1)
    else:
        row = struct.pack("<QQQiiBB", 0, 0, 0, extra_col, fee, 1, 1)
    return struct.pack("<I", 1) + row + gamedata.MAGIC


def _schema_bytes(*, extra_col: bool = False) -> bytes:
    ce_cols = [
        {"name": "Item", "type": "row"},
        {"name": "Category", "type": "row"},
        {"name": "SubCategory", "type": "row"},
    ]
    if extra_col:
        ce_cols.append({"name": "NewCol", "type": "i32"})
    ce_cols.extend(
        [
            {"name": "GoldPurchaseFee", "type": "i32"},
            {"name": "EnabledInStandardLeague", "type": "bool"},
            {"name": "EnabledInChallengeLeague", "type": "bool"},
        ]
    )
    doc = {
        "tables": [
            {"name": "CurrencyExchange", "validFor": 2, "columns": ce_cols},
            {
                "name": "CurrencyExchangeCategories",
                "validFor": 3,
                "columns": [{"name": "Name", "type": "string"}],
            },
        ]
    }
    return json.dumps(doc).encode("utf-8")


def _seed_disk_cache(
    cache_dir: Path,
    *,
    fee: int = 100,
    extra_col_schema: bool = False,
    extra_col_dat: int | None = None,
    version: str | None = None,
) -> None:
    cache_dir.mkdir(parents=True, exist_ok=True)
    (cache_dir / "schema.min.json").write_bytes(
        _schema_bytes(extra_col=extra_col_schema)
    )
    (cache_dir / "currencyexchange.datc64").write_bytes(
        _ce_dat(fee, extra_col=extra_col_dat)
    )
    (cache_dir / "baseitemtypes.datc64").write_bytes(_string_dat(META_ID))
    (cache_dir / "currencyexchangecategories.datc64").write_bytes(_string_dat(CATEGORY))
    if version is not None:
        (cache_dir / "version").write_text(version, encoding="utf-8")


@pytest.fixture
def isolated_gamedata(monkeypatch, tmp_path):
    cache_dir = tmp_path / "gamedata"
    cache_dir.mkdir()
    monkeypatch.setattr(gamedata, "CACHE", cache_dir)
    monkeypatch.setattr(
        gamedata,
        "state",
        {
            "loaded_at": None,
            "version": None,
            "rows": 0,
            "last_error": None,
            "source": None,
        },
    )
    monkeypatch.setattr(gamedata, "_fees_cache", None)
    monkeypatch.setattr(gamedata, "_cats_cache", None)
    monkeypatch.setattr(db, "MARKET_DB_PATH", tmp_path / "market.sqlite")
    monkeypatch.setattr(db, "USER_DB_PATH", tmp_path / "user.sqlite")
    monkeypatch.setattr(db, "MARKET_SEED_PATH", None)
    monkeypatch.setattr(migrations_user, "DB_PATH", tmp_path / "legacy.sqlite")
    monkeypatch.setattr(db, "_local", threading.local())
    monkeypatch.setattr(db, "_tx_gen", db.tx_gen())
    db._boot_databases()

    get_calls: list[tuple[str, int]] = []
    real_get = gamedata._get

    async def spy_get(url: str, name: str, max_age_s: int) -> bytes:
        get_calls.append((name, max_age_s))
        return await real_get(url, name, max_age_s)

    monkeypatch.setattr(gamedata, "_get", spy_get)
    return cache_dir, get_calls


def _install_gateway(
    monkeypatch,
    *,
    version: str | Exception | int = "1.0.0",
    schema: bytes | Exception | None = None,
    ce_raw: bytes | None = None,
    bit_raw: bytes | None = None,
    cat_raw: bytes | None = None,
) -> list[str]:
    fetched_urls: list[str] = []
    schema_payload = _schema_bytes() if schema is None else schema
    ce_payload = _ce_dat(250) if ce_raw is None else ce_raw
    bit_payload = _string_dat(META_ID) if bit_raw is None else bit_raw
    cat_payload = _string_dat(CATEGORY) if cat_raw is None else cat_raw

    async def fake_request(method: str, url: str, **_kwargs):
        fetched_urls.append(url)
        req = httpx.Request(method, url)
        if "/version" in url:
            if isinstance(version, Exception):
                raise version
            if isinstance(version, int):
                return httpx.Response(version, text="unavailable", request=req)
            return httpx.Response(200, text=version, request=req)
        if url == gamedata.SCHEMA_URL:
            if isinstance(schema_payload, Exception):
                raise schema_payload
            return httpx.Response(200, content=schema_payload, request=req)
        if "currencyexchange.datc64" in url:
            return httpx.Response(200, content=ce_payload, request=req)
        if "baseitemtypes.datc64" in url:
            return httpx.Response(200, content=bit_payload, request=req)
        if "currencyexchangecategories.datc64" in url:
            return httpx.Response(200, content=cat_payload, request=req)
        raise AssertionError(f"unexpected URL: {url}")

    monkeypatch.setattr(gateway, "request", fake_request)
    return fetched_urls


def test_force_refresh_busts_schema_cache(monkeypatch, isolated_gamedata):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="0.2.0")
    gamedata.state["version"] = "0.2.0"

    fetched = _install_gateway(
        monkeypatch,
        version="0.2.0",
        schema=_schema_bytes(),
        ce_raw=_ce_dat(250),
    )

    asyncio.run(gamedata.refresh(force=True))

    assert get_calls == [
        ("schema.min.json", 0),
        ("currencyexchange.datc64", 0),
        ("baseitemtypes.datc64", 0),
        ("currencyexchangecategories.datc64", 0),
    ]
    assert gamedata.SCHEMA_URL in fetched
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 250


def test_patch_change_while_running_busts_schema_and_dat_caches(
    monkeypatch, isolated_gamedata
):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="0.2.0")
    gamedata.state["version"] = "0.2.0"

    fetched = _install_gateway(
        monkeypatch,
        version="1.0.0",
        schema=_schema_bytes(extra_col=True),
        ce_raw=_ce_dat(250, extra_col=999),
    )

    asyncio.run(gamedata.refresh(force=False))

    assert get_calls == [
        ("schema.min.json", 0),
        ("currencyexchange.datc64", 0),
        ("baseitemtypes.datc64", 0),
        ("currencyexchangecategories.datc64", 0),
    ]
    assert gamedata.SCHEMA_URL in fetched
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 250
    assert gamedata.state["version"] == "1.0.0"
    assert (cache_dir / "version").read_text(encoding="utf-8") == "1.0.0"


def test_cold_boot_same_patch_uses_disk_cache(monkeypatch, isolated_gamedata):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="1.0.0")
    assert gamedata.state["version"] is None

    loop_thread = threading.get_ident()
    read_version_threads: list[int] = []
    real_read_version = gamedata._read_version

    def spy_read_version() -> str | None:
        read_version_threads.append(threading.get_ident())
        return real_read_version()

    monkeypatch.setattr(gamedata, "_read_version", spy_read_version)
    fetched = _install_gateway(monkeypatch, version="1.0.0")

    asyncio.run(gamedata.refresh(force=False))

    assert gamedata.SCHEMA_MAX_AGE == 7 * 86400
    assert read_version_threads and all(t != loop_thread for t in read_version_threads)
    assert get_calls == [
        ("schema.min.json", gamedata.SCHEMA_MAX_AGE),
        ("currencyexchange.datc64", 86400),
        ("baseitemtypes.datc64", 86400),
        ("currencyexchangecategories.datc64", 86400),
    ]
    assert fetched == [f"{gamedata.GGPK}/version?poe=2"]
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 100
    assert gamedata.state["version"] == "1.0.0"


def test_cold_boot_new_patch_busts_schema_and_dat_caches(
    monkeypatch, isolated_gamedata
):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="0.2.0")
    assert gamedata.state["version"] is None

    fetched = _install_gateway(
        monkeypatch,
        version="1.0.0",
        schema=_schema_bytes(extra_col=True),
        ce_raw=_ce_dat(250, extra_col=999),
    )

    asyncio.run(gamedata.refresh(force=False))

    assert get_calls == [
        ("schema.min.json", 0),
        ("currencyexchange.datc64", 0),
        ("baseitemtypes.datc64", 0),
        ("currencyexchangecategories.datc64", 0),
    ]
    assert gamedata.SCHEMA_URL in fetched
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 250
    assert (cache_dir / "version").read_text(encoding="utf-8") == "1.0.0"


def test_row_width_mismatch_retries_schema_with_zero_max_age(
    monkeypatch, isolated_gamedata
):
    cache_dir, get_calls = isolated_gamedata
    # Cached schema is stale (width 30), cached dat has new wider layout (width 34).
    _seed_disk_cache(
        cache_dir,
        fee=250,
        extra_col_schema=False,
        extra_col_dat=999,
        version="1.0.0",
    )
    gamedata.state["version"] = "1.0.0"

    fetched = _install_gateway(
        monkeypatch,
        version="1.0.0",
        schema=_schema_bytes(extra_col=True),
    )

    asyncio.run(gamedata.refresh(force=False))

    schema_calls = [age for name, age in get_calls if name == "schema.min.json"]
    assert schema_calls == [gamedata.SCHEMA_MAX_AGE, 0]
    assert fetched.count(gamedata.SCHEMA_URL) == 1
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 250


def test_row_width_mismatch_does_not_double_fetch_when_already_fresh(
    monkeypatch, isolated_gamedata, caplog
):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="1.0.0")
    gamedata.state["version"] = "1.0.0"

    fetched = _install_gateway(
        monkeypatch,
        version="1.0.0",
        schema=_schema_bytes(extra_col=False),
        ce_raw=_ce_dat(250, extra_col=999),
    )

    with caplog.at_level(logging.WARNING, logger="app.gamedata"):
        asyncio.run(gamedata.refresh(force=True))

    schema_calls = [age for name, age in get_calls if name == "schema.min.json"]
    assert schema_calls == [0]
    assert fetched.count(gamedata.SCHEMA_URL) == 1
    assert any("row width" in rec.message for rec in caplog.records)
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 999


def test_row_width_mismatch_retry_network_error_falls_back_gracefully(
    monkeypatch, isolated_gamedata, caplog
):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(
        cache_dir,
        fee=250,
        extra_col_schema=False,
        extra_col_dat=999,
        version="1.0.0",
    )
    gamedata.state["version"] = "1.0.0"

    fetched = _install_gateway(
        monkeypatch,
        version="1.0.0",
        schema=httpx.ConnectError("schema host unreachable"),
    )

    with caplog.at_level(logging.WARNING, logger="app.gamedata"):
        asyncio.run(gamedata.refresh(force=False))

    schema_calls = [age for name, age in get_calls if name == "schema.min.json"]
    assert schema_calls == [gamedata.SCHEMA_MAX_AGE, 0]
    assert fetched.count(gamedata.SCHEMA_URL) == 1
    warnings = [rec.message for rec in caplog.records]
    assert any("schema" in msg.lower() for msg in warnings)
    assert any("row width" in msg for msg in warnings)
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 999


def test_version_file_not_written_when_version_fetch_fails(
    monkeypatch, isolated_gamedata
):
    cache_dir, _get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="0.2.0")

    _install_gateway(
        monkeypatch,
        version=httpx.ConnectError("version endpoint down"),
    )

    asyncio.run(gamedata.refresh(force=False))

    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 100
    assert (cache_dir / "version").read_text(encoding="utf-8") == "0.2.0"

    # Also verify no version file is created when none existed and /version returns 503.
    (cache_dir / "version").unlink()
    _install_gateway(monkeypatch, version=503)

    asyncio.run(gamedata.refresh(force=False))

    assert not (cache_dir / "version").exists()


def test_column_offsets_returns_offsets_and_row_width():
    cols, width = gamedata.column_offsets(
        [
            {"name": "Item", "type": "row"},
            {"type": "i32"},
            {"name": "Tags", "type": "row", "array": True},
            {"name": "Enabled", "type": "bool"},
        ]
    )

    assert cols["Item"] == (0, "row")
    assert cols["_1"] == (8, "i32")
    assert cols["Tags"] == (12, "array")
    assert cols["Enabled"] == (28, "bool")
    assert width == 29


@pytest.mark.parametrize(
    "bad_schema",
    [
        pytest.param(b"{not valid json", id="corrupt-json"),
        pytest.param(
            json.dumps(
                {
                    "tables": [
                        {
                            "name": "CurrencyExchangeCategories",
                            "validFor": 3,
                            "columns": [{"name": "Name", "type": "string"}],
                        }
                    ]
                }
            ).encode("utf-8"),
            id="missing-currency-exchange",
        ),
        pytest.param(
            json.dumps(
                {
                    "tables": [
                        {
                            "name": "CurrencyExchange",
                            "validFor": 2,
                            "columns": [
                                {"name": "Item", "type": "row"},
                                {"name": "Category", "type": "row"},
                                {"name": "SubCategory", "type": "row"},
                                {"name": "NewCol", "type": "i32"},
                                {"name": "GoldPurchaseFee", "type": "i32"},
                                {"name": "EnabledInStandardLeague", "type": "bool"},
                                {"name": "EnabledInChallengeLeague", "type": "bool"},
                            ],
                        }
                    ]
                }
            ).encode("utf-8"),
            id="missing-categories-table",
        ),
    ],
)
def test_row_width_mismatch_retry_bad_schema_does_not_poison_disk_cache(
    monkeypatch, isolated_gamedata, bad_schema
):
    cache_dir, _get_calls = isolated_gamedata
    _seed_disk_cache(
        cache_dir,
        fee=250,
        extra_col_schema=False,
        extra_col_dat=999,
        version="1.0.0",
    )
    original_schema = (cache_dir / "schema.min.json").read_bytes()
    gamedata.state["version"] = "1.0.0"

    _install_gateway(
        monkeypatch,
        version="1.0.0",
        schema=bad_schema,
    )

    asyncio.run(gamedata.refresh(force=False))

    assert (cache_dir / "schema.min.json").read_bytes() == original_schema
    assert gamedata.state["last_error"] is None
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 999

    # Subsequent refresh against intact cached schema + matching dat succeeds cleanly.
    (cache_dir / "currencyexchange.datc64").write_bytes(_ce_dat(420))
    asyncio.run(gamedata.refresh(force=False))

    assert gamedata.state["last_error"] is None
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 420


def test_corrupt_version_file_does_not_block_refresh_and_force_skips_read(
    monkeypatch, isolated_gamedata
):
    cache_dir, _get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100)
    (cache_dir / "version").write_bytes(b"\xff\xfe\x00corrupt")

    _install_gateway(monkeypatch, version="1.0.0", ce_raw=_ce_dat(250))

    asyncio.run(gamedata.refresh(force=False))

    assert gamedata.state["last_error"] is None
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 250
    assert (cache_dir / "version").read_text(encoding="utf-8") == "1.0.0"

    # Re-corrupt version file and reset in-memory version; force=True must skip _read_version
    # and recover by overwriting CACHE / "version".
    (cache_dir / "version").write_bytes(b"\xff\xfe\x00corrupt")
    gamedata.state["version"] = None
    read_version_calls = 0
    real_read_version = gamedata._read_version

    def spy_read_version() -> str | None:
        nonlocal read_version_calls
        read_version_calls += 1
        return real_read_version()

    monkeypatch.setattr(gamedata, "_read_version", spy_read_version)
    _install_gateway(monkeypatch, version="1.0.1", ce_raw=_ce_dat(300))

    asyncio.run(gamedata.refresh(force=True))

    assert read_version_calls == 0
    assert gamedata.state["last_error"] is None
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 300
    assert (cache_dir / "version").read_text(encoding="utf-8") == "1.0.1"


def test_blank_version_response_returns_none_and_avoids_spurious_cache_bust(
    monkeypatch, isolated_gamedata
):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="1.0.0")
    gamedata.state["version"] = "1.0.0"

    _install_gateway(monkeypatch, version="   \n\t  ")

    assert asyncio.run(gamedata._fetch_version()) is None

    asyncio.run(gamedata.refresh(force=False))

    assert gamedata.state["version"] is None
    assert (cache_dir / "version").read_text(encoding="utf-8") == "1.0.0"

    get_calls.clear()
    fetched = _install_gateway(monkeypatch, version="1.0.0")

    asyncio.run(gamedata.refresh(force=False))

    assert get_calls == [
        ("schema.min.json", gamedata.SCHEMA_MAX_AGE),
        ("currencyexchange.datc64", 86400),
        ("baseitemtypes.datc64", 86400),
        ("currencyexchangecategories.datc64", 86400),
    ]
    assert fetched == [f"{gamedata.GGPK}/version?poe=2"]


@pytest.mark.parametrize("trigger", ["force", "version_changed"])
def test_schema_outage_on_zero_max_age_falls_back_to_cached_schema(
    monkeypatch, isolated_gamedata, caplog, trigger
):
    cache_dir, get_calls = isolated_gamedata
    _seed_disk_cache(cache_dir, fee=100, version="0.2.0")
    gamedata.state["version"] = "0.2.0"

    new_version = "0.2.0" if trigger == "force" else "1.0.0"
    fetched = _install_gateway(
        monkeypatch,
        version=new_version,
        schema=httpx.ConnectError("schema host unreachable"),
        ce_raw=_ce_dat(325),
    )

    with caplog.at_level(logging.WARNING, logger="app.gamedata"):
        asyncio.run(gamedata.refresh(force=(trigger == "force")))

    assert gamedata.SCHEMA_URL in fetched
    assert get_calls == [
        ("schema.min.json", 0),
        ("currencyexchange.datc64", 0),
        ("baseitemtypes.datc64", 0),
        ("currencyexchangecategories.datc64", 0),
    ]
    assert gamedata.state["last_error"] is None
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 325
    assert any("cached schema" in rec.message.lower() for rec in caplog.records)
    assert gamedata.state["version"] == new_version
    assert (cache_dir / "version").read_text(encoding="utf-8") == new_version


def test_schema_json_loads_runs_off_event_loop(monkeypatch, isolated_gamedata):
    cache_dir, _get_calls = isolated_gamedata
    _seed_disk_cache(
        cache_dir,
        fee=250,
        extra_col_schema=False,
        extra_col_dat=999,
        version="1.0.0",
    )
    gamedata.state["version"] = "1.0.0"

    loop_thread = threading.get_ident()
    loads_threads: list[int] = []
    real_loads = gamedata.json.loads

    def spy_loads(*args, **kwargs):
        loads_threads.append(threading.get_ident())
        return real_loads(*args, **kwargs)

    monkeypatch.setattr(gamedata.json, "loads", spy_loads)
    _install_gateway(monkeypatch, version="1.0.0", schema=_schema_bytes(extra_col=True))

    asyncio.run(gamedata.refresh(force=False))

    assert len(loads_threads) >= 2
    assert all(t != loop_thread for t in loads_threads)
    assert db.kv_get("gold_fees_meta")[META_ID]["fee"] == 250
