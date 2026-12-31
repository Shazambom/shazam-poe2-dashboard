"""Pull the exchange gold fees straight from the game's data tables.

GGG stores the Currency Exchange fee per item in Data/CurrencyExchange.datc64
(column GoldPurchaseFee, i32) keyed by a BaseItemTypes row. ggpk.exposed serves the
current patch's raw files over HTTP, and the community schema
(poe-tool-dev/dat-schema) tells us the column layout, so we can build
{metadata_id: gold_fee} with no game client and no hand entry.

datc64 layout: u32 row_count, fixed-width rows, 8 bytes of 0xBB, then the variable
section. Strings are UTF-16LE terminated by four zero bytes; string/array fields hold
a u64 offset relative to the start of the variable section (the 0xBB marker).
64-bit foreign-row refs are 16 bytes (row index + padding); 0xFE.. means null.
"""

from __future__ import annotations

import json
import logging
import struct
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import cast

from starlette.concurrency import run_in_threadpool

from . import db, gateway
from .config import DATA_DIR
from .threadwork import finish_write

log = logging.getLogger(__name__)

GGPK = "https://ggpk.exposed"
# ggpk.exposed became a VueFinder SPA and the tables moved to data/balance/;
# the old /poe2/data/<file> paths 302 to an HTML viewer page.
GGPK_FILE = GGPK + "/files?q=download&adapter=poe2&path=poe2://data/balance/{name}"
SCHEMA_URL = "https://github.com/poe-tool-dev/dat-schema/releases/download/latest/schema.min.json"
SCHEMA_MAX_AGE = 7 * 86400
MAGIC = b"\xbb" * 8
NULL_ROW = 0xFEFEFEFEFEFEFEFE
CACHE = DATA_DIR / "gamedata"
CACHE.mkdir(parents=True, exist_ok=True)
_file_cache_lock = threading.Lock()
_fee_write_lock = threading.Lock()

SIZES = {
    "bool": 1,
    "i16": 2,
    "u16": 2,
    "i32": 4,
    "u32": 4,
    "f32": 4,
    "i64": 8,
    "u64": 8,
    "string": 8,
    "foreignrow": 16,
    "row": 8,
    "enumrow": 4,
    "array": 16,
}

state = {
    "loaded_at": None,
    "version": None,
    "rows": 0,
    "last_error": None,
    "source": None,
}


# ------------------------------------------------------------------ parsing
class Dat:
    def __init__(self, raw: bytes):
        self.count = struct.unpack_from("<I", raw, 0)[0]
        self.data_start = raw.find(MAGIC)
        if self.data_start < 0:
            raise ValueError("no variable-section marker; not a datc64 file?")
        self.row_width = (self.data_start - 4) // self.count if self.count else 0
        self.raw = raw

    def row(self, i: int) -> bytes:
        off = 4 + i * self.row_width
        return self.raw[off : off + self.row_width]

    def string(self, offset: int) -> str:
        p = self.data_start + offset
        end = p
        while end + 1 < len(self.raw):
            if self.raw[end] == 0 and self.raw[end + 1] == 0:
                break
            end += 2
        return self.raw[p:end].decode("utf-16-le", errors="replace")


def column_offsets(columns: list[dict]) -> tuple[dict[str, tuple[int, str]], int]:
    """({name: (offset, type)}, row_width) for named columns; unnamed ones still take space."""
    out: dict[str, tuple[int, str]] = {}
    off = 0
    for i, c in enumerate(columns):
        t = "array" if c.get("array") else c["type"]
        if c.get("name"):
            out[c["name"]] = (off, t)
        out[f"_{i}"] = (off, t)
        off += SIZES[t]
    return out, off


def read(dat: Dat, r: bytes, off: int, t: str):
    if t == "bool":
        return bool(r[off])
    if t in ("i32", "enumrow"):
        return struct.unpack_from("<i", r, off)[0]
    if t == "u32":
        return struct.unpack_from("<I", r, off)[0]
    if t == "f32":
        return struct.unpack_from("<f", r, off)[0]
    if t in ("i16", "u16"):
        return struct.unpack_from("<h" if t == "i16" else "<H", r, off)[0]
    if t == "string":
        return dat.string(struct.unpack_from("<Q", r, off)[0])
    if t in ("foreignrow", "row"):
        v = struct.unpack_from("<Q", r, off)[0]
        return None if v == NULL_ROW else v
    return None


# ------------------------------------------------------------------ fetching
def _read_cache[T](
    path: Path, max_age: int, read_file: Callable[[Path], T]
) -> T | None:
    if max_age <= 0:
        return None
    with _file_cache_lock:
        if path.exists() and time.time() - path.stat().st_mtime < max_age:
            return read_file(path)
    return None


def _read_raw_cache(path: Path) -> bytes | None:
    with _file_cache_lock:
        try:
            return path.read_bytes()
        except FileNotFoundError:
            return None
        except OSError:
            log.warning("ignoring unreadable cached file %s", path)
            return None


def _write_cache(path: Path, content: bytes) -> None:
    with _file_cache_lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)


def _read_version() -> str | None:
    path = CACHE / "version"
    with _file_cache_lock:
        try:
            return path.read_text(encoding="utf-8").strip() or None
        except FileNotFoundError:
            return None
        except (OSError, UnicodeDecodeError):
            log.warning("ignoring unreadable cached version file %s", path)
            return None


async def _get(url: str, name: str, max_age_s: int) -> bytes:
    path = CACHE / name
    cached = await run_in_threadpool(_read_cache, path, max_age_s, Path.read_bytes)
    if cached is not None:
        return cached
    r = await gateway.request("GET", url, policy="static")
    r.raise_for_status()
    if r.content[:1] == b"<":  # HTML error/viewer page — never cache it as data
        raise ValueError(
            f"{name}: got HTML instead of a data file (URL layout changed?)"
        )
    if name == "schema.min.json":
        await run_in_threadpool(_parse_schema, r.content)
    await finish_write(_write_cache, path, r.content)
    return r.content


def _schema_table(schema: dict, name: str, valid_for: int) -> list[dict]:
    for t in schema["tables"]:
        if t["name"] == name and t["validFor"] in (valid_for, 3):
            return t["columns"]
    raise KeyError(name)


def _ce_layout(schema: dict) -> tuple[dict[str, tuple[int, str]], int]:
    return column_offsets(_schema_table(schema, "CurrencyExchange", 2))


def _parse_schema(
    raw: bytes,
) -> tuple[dict[str, tuple[int, str]], int, dict[str, tuple[int, str]]]:
    schema = json.loads(raw)
    cols, expected = _ce_layout(schema)
    cat_cols, _ = column_offsets(_schema_table(schema, "CurrencyExchangeCategories", 3))
    return cols, expected, cat_cols


async def _fetch_version() -> str | None:
    try:
        v = await gateway.request("GET", f"{GGPK}/version?poe=2", policy="static")
        return (v.text.strip()[:40] or None) if v.status_code == 200 else None
    except Exception:
        log.debug("could not read the game data version", exc_info=True)
        return None


async def _load_schema(
    max_age_s: int,
) -> tuple[dict[str, tuple[int, str]], int, dict[str, tuple[int, str]], bool]:
    """Fetch and parse schema.min.json, falling back to cached bytes if refresh fails."""
    try:
        schema_raw = await _get(SCHEMA_URL, "schema.min.json", max_age_s)
        cols, expected, cat_cols = await run_in_threadpool(_parse_schema, schema_raw)
        return cols, expected, cat_cols, max_age_s > 0
    except Exception as exc:
        cached_schema = await run_in_threadpool(
            _read_raw_cache, CACHE / "schema.min.json"
        )
        if cached_schema is None:
            raise
        cols, expected, cat_cols = await run_in_threadpool(_parse_schema, cached_schema)
        log.warning("schema refresh failed; falling back to cached schema: %s", exc)
        return cols, expected, cat_cols, False


async def refresh(force: bool = False) -> dict:
    """Download tables, parse, and store {trade_id/metadata_id: fee} in kv."""
    max_age = 0 if force else 86400
    try:
        version = await _fetch_version()
        prev_version = state.get("version")
        if not force and version and prev_version is None:
            prev_version = await run_in_threadpool(_read_version)
        version_changed = bool(version and version != prev_version)
        if version_changed:
            max_age = 0
        schema_max_age = 0 if (force or version_changed) else SCHEMA_MAX_AGE
        cols, expected, cat_cols, can_retry_schema = await _load_schema(schema_max_age)
        ce_raw = await _get(
            GGPK_FILE.format(name="currencyexchange.datc64"),
            "currencyexchange.datc64",
            max_age,
        )
        bit_raw = await _get(
            GGPK_FILE.format(name="baseitemtypes.datc64"),
            "baseitemtypes.datc64",
            max_age,
        )
        cat_raw = await _get(
            GGPK_FILE.format(name="currencyexchangecategories.datc64"),
            "currencyexchangecategories.datc64",
            max_age,
        )
    except Exception as exc:
        state["last_error"] = str(exc)
        log.warning("gold fee refresh failed: %s", exc)
        return await run_in_threadpool(fees)

    ce = Dat(ce_raw)
    if expected != ce.row_width and can_retry_schema:
        try:
            fresh_raw = await _get(SCHEMA_URL, "schema.min.json", 0)
            fresh_cols, fresh_expected, fresh_cat_cols = await run_in_threadpool(
                _parse_schema, fresh_raw
            )
        except Exception as exc:
            log.warning(
                "CurrencyExchange schema refresh after row width mismatch failed; keeping cached schema: %s",
                exc,
            )
        else:
            cols, expected, cat_cols = fresh_cols, fresh_expected, fresh_cat_cols
    if expected != ce.row_width:
        log.warning(
            "CurrencyExchange row width %d != schema %d; parsing may be off",
            ce.row_width,
            expected,
        )

    bit = Dat(bit_raw)  # BaseItemTypes: column 0 is Id (string) in both games
    cats = Dat(cat_raw)

    def base_id(idx: int | None) -> str | None:
        if idx is None or idx >= bit.count:
            return None
        return cast(str, read(bit, bit.row(idx), 0, "string"))

    def cat_name(idx: int | None) -> str | None:
        if idx is None or idx >= cats.count:
            return None
        o, t = cast(tuple[int, str], cat_cols.get("Name", cat_cols.get("_1")))
        return cast(str, read(cats, cats.row(idx), o, t))

    by_meta: dict[str, dict] = {}
    for i in range(ce.count):
        r = ce.row(i)
        item = read(ce, r, *cols["Item"])
        meta = base_id(cast(int | None, item))
        if not meta:
            continue
        by_meta[meta] = {
            "fee": read(ce, r, *cols["GoldPurchaseFee"]),
            "category": cat_name(cast(int | None, read(ce, r, *cols["Category"]))),
            "subcategory": cat_name(
                cast(int | None, read(ce, r, *cols["SubCategory"]))
            ),
            "standard": read(ce, r, *cols["EnabledInStandardLeague"]),
            "challenge": read(ce, r, *cols["EnabledInChallengeLeague"]),
        }

    return await finish_write(_store_fees, by_meta, version)


def _store_fees(by_meta: dict, version: str | None) -> dict:
    with _fee_write_lock:
        db.kv_set("gold_fees_meta", by_meta)
        if version:
            _write_cache(CACHE / "version", version.encode("utf-8"))
        state.update(
            loaded_at=time.time(),
            version=version,
            rows=len(by_meta),
            last_error=None,
            source="ggpk.exposed",
        )
        log.info("loaded %d exchange gold fees (patch %s)", len(by_meta), version)
        return fees()


# ------------------------------------------------------------------ queries
_fees_cache: tuple | None = None
_cats_cache: tuple | None = None


def _cat_maps() -> tuple[dict[str, str], dict[str, str]]:
    """Populate both `{meta: category}` and `{meta: subcategory}` in one pass per `tx_gen`."""
    global _cats_cache
    ver = (str(db.MARKET_DB_PATH), db.tx_gen())
    if _cats_cache and _cats_cache[0] == ver:
        return _cats_cache[1]
    cats: dict[str, str] = {}
    subcats: dict[str, str] = {}
    for meta, e in (db.kv_get("gold_fees_meta", {}) or {}).items():
        if not isinstance(e, dict):
            continue
        if e.get("category"):
            cats[meta] = e["category"]
        if e.get("subcategory"):
            subcats[meta] = e["subcategory"]
    res = (cats, subcats)
    _cats_cache = (ver, res)
    return res


def categories() -> dict[str, str]:
    """{metadata id: the game's Currency Exchange category} — the one reader of the table's categories."""
    return _cat_maps()[0]


def subcategories() -> dict[str, str]:
    """{metadata id: the game's Currency Exchange subcategory} — distinguishes stackable specialty items from unstackables."""
    return _cat_maps()[1]


def fees() -> dict:
    """Fees keyed by trade id (where mapped) plus the raw metadata-keyed table."""
    global _fees_cache
    from .currencies import registry

    ver = (
        str(db.MARKET_DB_PATH),
        db.tx_gen(),
        registry.loaded_at,
        len(registry.meta_to_trade),
    )
    if _fees_cache and _fees_cache[0] == ver:
        return _fees_cache[1]
    by_meta = db.kv_get("gold_fees_meta", {})
    by_trade: dict[str, int] = {}
    unmapped = []
    for meta, e in by_meta.items():
        tid = registry.resolve_meta(meta)
        if tid:
            by_trade[tid] = e["fee"]
        else:
            unmapped.append(meta)
    res = {
        "by_trade": by_trade,
        "by_meta": by_meta,
        "unmapped": sorted(unmapped),
        "state": state,
    }
    _fees_cache = (ver, res)
    return res


def exchange_trade_ids(league: str) -> frozenset[str] | None:
    """Trade ids enabled on Ange's Currency Exchange (`CurrencyExchange.datc64`) for `league`.

    Returns `None` when `gold_fees_meta` is not loaded or `<50%` of enabled entries resolve
    through `registry.meta_to_trade` (preventing a sparse cold-start bridge from wiping holdings).
    """
    from .currencies import registry
    from .leaguehistory import is_permanent_league

    by_meta = fees().get("by_meta") or {}
    if not by_meta:
        return None
    flag = "standard" if is_permanent_league(league) else "challenge"
    enabled_metas = [
        meta
        for meta, e in by_meta.items()
        if isinstance(e, dict) and e.get(flag) is not False
    ]
    if not enabled_metas:
        return None
    out = frozenset(
        tid for meta in enabled_metas if (tid := registry.resolve_meta(meta))
    )
    if len(out) * 2 < len(enabled_metas):
        return None
    return out
