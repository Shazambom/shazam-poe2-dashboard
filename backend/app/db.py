import gzip
import json
import logging
import os
import shutil
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from string import Template
from typing import Any

from . import devtelemetry
from .config import MARKET_DB_PATH, MARKET_SEED_PATH, USER_DB_PATH
from .datapolicy import is_user_kv

# ⚠️  BEFORE changing any schema, kv routing, or the snapshot: READ docs/db-maintenance.md.
#     user data → numbered migration (never dropped); market data → no migration, ships in the
#     snapshot + bump snapshot_version. Getting it wrong loses user data OR forces every client to
#     re-seed. A new operational kv key needs nothing (lands in kv_ops); a user kv key must be
#     added to USER_KV in datapolicy.py. When unsure, ask — don't guess.
log = logging.getLogger("poe2arb.db")

# WAL lets any number of readers run alongside one writer. Writes serialise on
# _write_lock; reads use a per-thread connection and never wait on writers, so a
# digest backfill burst can't stall API requests.
#
# The DB is split into two files (see docs/db-architecture.md):
#   user.sqlite   (main)    — persist forever + migrate: capital, kv, user_meta
#   market.sqlite (ATTACH market) — disposable/snapshot-seeded: digest, orderbook,
#                                    league_daily, item_meta, kv_ops, market_meta
# One connection per thread opens user.sqlite and ATTACHes market.sqlite. Market
# tables live only in the attached file, so unqualified names (e.g. league_daily)
# resolve to market unambiguously; user tables resolve to main.
_write_lock = threading.Lock()
_local = threading.local()

USER_SCHEMA = """
CREATE TABLE IF NOT EXISTS capital (
    currency TEXT PRIMARY KEY,
    qty REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

MARKET_SCHEMA = """
CREATE TABLE IF NOT EXISTS digest_markets (
    hour INTEGER NOT NULL,
    league TEXT NOT NULL,
    market_id TEXT NOT NULL,
    cur_a TEXT NOT NULL,
    cur_b TEXT NOT NULL,
    vol_a INTEGER, vol_b INTEGER,
    lo_stock_a INTEGER, lo_stock_b INTEGER,
    hi_stock_a INTEGER, hi_stock_b INTEGER,
    lo_ratio_a INTEGER, lo_ratio_b INTEGER,
    hi_ratio_a INTEGER, hi_ratio_b INTEGER,
    PRIMARY KEY (hour, league, market_id)
);
-- A league's whole window (Hold and Movers card hundreds of assets at once) carrying the five
-- columns those readers want, so the scan is answered from the index and never touches a table
-- row: 0.43s -> 0.02s over 314,000 rows. Supersedes the old idx_digest_league_hour, whose
-- (league, hour) is its prefix.
CREATE INDEX IF NOT EXISTS idx_digest_window
    ON digest_markets(league, hour, cur_a, cur_b, vol_a, vol_b);
DROP INDEX IF EXISTS idx_digest_league_hour;
-- One market across time: a card's history seeks it, and `pair_volume` (the volume rule's input,
-- read on every graph build) is answered from it without touching a table row — 0.35s -> 0.04s.
-- Supersedes the old idx_digest_pair, whose (league, cur_a, cur_b) is its prefix.
CREATE INDEX IF NOT EXISTS idx_digest_pair_hour
    ON digest_markets(league, cur_a, cur_b, hour, vol_a, vol_b);
DROP INDEX IF EXISTS idx_digest_pair;

CREATE TABLE IF NOT EXISTS orderbook (
    league TEXT NOT NULL,
    have TEXT NOT NULL,
    want TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    offers TEXT NOT NULL,
    PRIMARY KEY (league, have, want)
);

CREATE TABLE IF NOT EXISTS orderbook_history (
    league TEXT NOT NULL,
    have TEXT NOT NULL,
    want TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    best_rate REAL,
    best_stock INTEGER,
    depth INTEGER
);
CREATE INDEX IF NOT EXISTS idx_obh ON orderbook_history(league, have, want, fetched_at);

CREATE TABLE IF NOT EXISTS league_daily (
    league TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    day TEXT NOT NULL,          -- YYYY-MM-DD
    close REAL, average REAL, volume INTEGER,
    PRIMARY KEY (league, item_id, day)
);
-- cross() filters by item_id (not the leading PK column), so it needs its own index.
CREATE INDEX IF NOT EXISTS idx_league_daily_item ON league_daily(item_id, day);

CREATE TABLE IF NOT EXISTS item_meta (
    item_id INTEGER PRIMARY KEY,
    name TEXT,
    category TEXT
);

-- The mod-pool tables (app/modpool.py): per item type, the pools every currency opens on it,
-- precomputed for the Mods tab, plus the orbs that carry a minimum modifier level. Rebuilt on
-- shazam before each seed publish; clients only read them.
CREATE TABLE IF NOT EXISTS mod_pools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    class TEXT NOT NULL,
    domain TEXT NOT NULL,
    keywords TEXT NOT NULL,
    data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mod_currencies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    floor INTEGER NOT NULL,
    cap INTEGER
);

CREATE TABLE IF NOT EXISTS kv_ops (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS market_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Sidecar analytics transport (docs/db-architecture.md "Heavy analytics"). Both tables
-- are additive, empty, and RUNTIME-only: they are NOT copied into the exported snapshot
-- (ops/export-market-snapshot.py builds from its own explicit table list), and the boot
-- self-heal above (executescript(MARKET_SCHEMA) after seeding) recreates them against any
-- older seed. So adding them needs NO snapshot rebuild — the snapshot's data is unchanged.
--   analytics_cache: the sidecar is the SOLE writer; the backend/endpoints only READ it, so
--     the sidecar can never take down a request (graceful degrade when it's down).
--   analytics_jobs: the control channel — the backend enqueues 'queued' rows; the sidecar
--     claims them (queued->running), runs the compute, writes analytics_cache, marks done/error.
CREATE TABLE IF NOT EXISTS analytics_cache (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    computed_at INTEGER NOT NULL,
    value_json TEXT NOT NULL,
    PRIMARY KEY (kind, key)
);

CREATE TABLE IF NOT EXISTS analytics_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'queued',   -- queued | running | done | error
    enqueued_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_analytics_jobs_state ON analytics_jobs(state, id);
"""

# kv routing (user vs operational) is defined ONCE in datapolicy.py — add new user keys there.
_is_user_kv = is_user_kv


# ---------------------------------------------------------------------------
# Startup (single-threaded, before any per-thread connection ATTACHes market)
# ---------------------------------------------------------------------------


def _read_snapshot_version(path) -> int:
    """market_meta.snapshot_version for a market DB file, or -1 if missing/corrupt."""
    if not path or not os.path.exists(path):
        return -1
    try:
        c = sqlite3.connect(str(path), timeout=10)
        try:
            row = c.execute(
                "SELECT value FROM market_meta WHERE key='snapshot_version'"
            ).fetchone()
            return int(row[0]) if row else 0
        finally:
            c.close()
    except (sqlite3.Error, ValueError, TypeError):
        return -1


def _seed_version() -> int:
    """snapshot_version of the bundled seed. For a gzipped seed, read the cheap plaintext
    `<seed>.version` sidecar so we don't decompress 300MB+ on every launch; fall back to
    decompressing if the sidecar is missing. For a plain .sqlite seed, read it directly."""
    p = MARKET_SEED_PATH
    if p is not None and str(p).endswith(".gz"):
        sidecar = p.parent / (p.name + ".version")
        if sidecar.exists():
            try:
                return int(sidecar.read_text().strip())
            except (ValueError, OSError):
                pass
        # No sidecar: decompress to a temp just to read the version (rare).
        try:
            tmp = MARKET_DB_PATH.with_suffix(".vercheck")
            with gzip.open(p, "rb") as fi, open(tmp, "wb") as fo:
                shutil.copyfileobj(fi, fo)
            v = _read_snapshot_version(tmp)
            tmp.unlink()
            return v
        except OSError:
            return -1
    return _read_snapshot_version(p)


def _carry_crawl(new, old) -> tuple[int, int]:
    """Copy the league-history crawl the client did after the seed's own into the new file: for
    every (league, item) whose local `lh_fetch` stamp is newer than the seed's (or that the seed
    never fetched), its league_daily rows, its stamp and its `lh_complete` mark. Reads the old DB
    through its WAL; writes the new file in rollback-journal mode so the merge is in the main file
    before the rename. Returns (items, rows) carried."""
    c = sqlite3.connect(str(new))
    try:
        c.execute("PRAGMA journal_mode=DELETE")
        c.execute("ATTACH DATABASE ? AS loc", (str(old),))
        have = {
            r[0]
            for r in c.execute("SELECT name FROM loc.sqlite_master WHERE type='table'")
        }
        if not {"kv_ops", "league_daily"} <= have:
            devtelemetry.tlog("seed", "local DB has no crawl tables; nothing to carry")
            return 0, 0  # an older layout: no crawl bookkeeping to carry
        seed_at = dict(
            c.execute(
                "SELECT key, CAST(value AS REAL) FROM main.kv_ops WHERE key LIKE 'lh_fetch:%'"
            )
        )
        newer = []
        for key, at in c.execute(
            "SELECT key, CAST(value AS REAL) FROM loc.kv_ops WHERE key LIKE 'lh_fetch:%'"
        ).fetchall():
            if key in seed_at and seed_at[key] >= at:
                continue
            league, _, item = key[len("lh_fetch:") :].rpartition(":")
            try:
                newer.append((key, league, int(item)))
            except ValueError:
                continue
        if not newer:
            return 0, 0
        c.execute(
            "CREATE TEMP TABLE carry(key TEXT, league TEXT, item_id INTEGER, PRIMARY KEY (league, item_id))"
        )
        c.executemany("INSERT OR IGNORE INTO carry VALUES (?,?,?)", newer)
        with c:
            rows = c.execute(
                "INSERT OR REPLACE INTO main.league_daily(league, item_id, day, close, average, volume) "
                "SELECT l.league, l.item_id, l.day, l.close, l.average, l.volume FROM loc.league_daily l "
                "JOIN carry k ON k.league = l.league AND k.item_id = l.item_id"
            ).rowcount
            c.execute(
                "INSERT OR REPLACE INTO main.kv_ops(key, value) SELECT o.key, o.value FROM loc.kv_ops o "
                "JOIN carry k ON o.key = k.key OR o.key = 'lh_complete:' || k.league || ':' || k.item_id"
            )
        return len(newer), rows
    finally:
        c.close()


def _seed_cuts(path) -> tuple[list[str], list[str]]:
    """Read a seed's promise (docs/bugs/2026-09-28-partial-sync-data.md): every current league ends on
    the day the server verified final for every item (kv seed_cut:<league>). Returns (summary per
    league, problems); a problem means the seed shipped partial days."""
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        # The leagues the server's seed poll found current (the crawl's lh_current can lag an ending).
        row = c.execute("SELECT value FROM kv_ops WHERE key='seed_poll'").fetchone()
        current = (
            (json.loads(row[0]) or {}).get("leagues") or [] if row and row[0] else []
        )
        if not current:
            row = c.execute(
                "SELECT value FROM kv_ops WHERE key='lh_current'"
            ).fetchone()
            current = json.loads(row[0]) if row and row[0] else []
        summary, problems = [], []
        for lg in current:
            r = c.execute(
                "SELECT value FROM kv_ops WHERE key=?", (f"seed_cut:{lg}",)
            ).fetchone()
            last = c.execute(
                "SELECT MAX(day) FROM league_daily WHERE league=?", (lg,)
            ).fetchone()[0]
            if not r:
                problems.append(f"{lg!r} has no verified day (last row {last})")
                continue
            cut = json.loads(r[0]).get("day")
            summary.append(f"{lg} through {cut}")
            if last is not None and (cut is None or last > cut):
                problems.append(
                    f"{lg!r} has rows through {last}, verified only through {cut}"
                )
        return summary, problems
    finally:
        c.close()


def _report_seed_cuts(tmp: Path, seed_v: int) -> None:
    try:  # the seed as shipped, before the client's own crawl is carried into it
        summary, problems = _seed_cuts(tmp)
        if summary:
            devtelemetry.tlog("seed", "current leagues: " + "; ".join(summary))
        if problems:
            devtelemetry.t0("seed-partial", f"seed v{seed_v}: " + "; ".join(problems))
    except (sqlite3.Error, ValueError) as exc:
        log.warning("market seed: could not read its verified days (%s)", exc)


def seed_market() -> None:
    """Replace the local market.sqlite with the bundled snapshot when the snapshot is
    newer (or when there's no local market DB yet). Atomic: write .tmp, fsync, rename.
    Supports a gzipped seed (`.gz`) — decompressed here, once, only when replacing.
    No-op when no seed is bundled (dev/server) — the live crawl builds market.sqlite.

    This is the "throw in a snapshot without regard of structure" rule: a newer
    snapshot_version wholesale-replaces the local file — no migration. The one merge: the client's
    league-history crawl newer than the seed's is carried into the new file (`_carry_crawl`), so an
    update never restarts a crawl the client already did (owner, 2026-09-28). User
    data is untouched (it lives in user.sqlite).
    """
    if not MARKET_SEED_PATH or not MARKET_SEED_PATH.exists():
        devtelemetry.tlog("seed", f"no seed bundled (path={MARKET_SEED_PATH})")
        return
    seed_v = _seed_version()
    local_v = _read_snapshot_version(MARKET_DB_PATH)
    if seed_v < 0:
        log.error(
            "market seed: bundled seed unreadable (version %s); will crawl live", seed_v
        )
        devtelemetry.t0(
            "seed-unreadable",
            f"seed v{seed_v} at {MARKET_SEED_PATH}; local v{local_v}; crawling live",
        )
        return
    if MARKET_DB_PATH.exists() and seed_v <= local_v:
        log.info("market seed: local v%s >= seed v%s, keeping local", local_v, seed_v)
        devtelemetry.tlog("seed", f"kept local v{local_v} (seed v{seed_v})")
        if local_v <= 0:
            devtelemetry.t0(
                "unseeded",
                f"seed bundled (v{seed_v}) but the local DB has no snapshot (v{local_v}); crawling live",
            )
        return
    log.info(
        "market seed: seeding market.sqlite from snapshot (seed v%s > local v%s)",
        seed_v,
        local_v,
    )
    devtelemetry.tlog(
        "seed",
        f"replacing local v{local_v} with seed v{seed_v} ({MARKET_SEED_PATH.stat().st_size >> 20} MB gz)",
    )
    tmp = MARKET_DB_PATH.with_suffix(MARKET_DB_PATH.suffix + ".tmp")
    is_gz = str(MARKET_SEED_PATH).endswith(".gz")
    try:
        # Sync through the WRITE handle: on Windows os.fsync on a read-only handle fails with
        # EBADF, which silently left every Windows install unseeded (beta telemetry, 2026-09-25).
        with open(tmp, "wb") as fo:
            if is_gz:
                with gzip.open(MARKET_SEED_PATH, "rb") as fi:
                    shutil.copyfileobj(fi, fo, length=1 << 20)
            else:
                with open(MARKET_SEED_PATH, "rb") as fi:
                    shutil.copyfileobj(fi, fo, length=1 << 20)
            fo.flush()
            os.fsync(fo.fileno())
        _report_seed_cuts(tmp, seed_v)
        if MARKET_DB_PATH.exists() and local_v < 0:
            # Corrupt (often why it is being replaced): no crawl anyone could read, nothing lost.
            devtelemetry.tlog(
                "seed", f"local DB unreadable (v{local_v}); nothing to carry"
            )
        elif MARKET_DB_PATH.exists():
            try:
                items, rows = _carry_crawl(tmp, MARKET_DB_PATH)
                if items:
                    devtelemetry.tlog(
                        "seed",
                        f"carried over {items} crawled item(s), {rows} row(s), newer than the seed",
                    )
            except (sqlite3.Error, OSError) as exc:
                log.error("market seed: could not carry the local crawl over (%s)", exc)
                devtelemetry.t0(
                    "crawl-lost",
                    f"{type(exc).__name__}: {str(exc)[:160]}; local v{local_v} seed v{seed_v}; the crawl refetches what it had",
                )
        # Drop any stale WAL/SHM from a previous market DB so the seeded file is
        # opened clean (the seed is exported VACUUMed, no sidecars).
        for suffix in ("-wal", "-shm"):
            side = MARKET_DB_PATH.parent / (MARKET_DB_PATH.name + suffix)
            if side.exists():
                side.unlink()
        os.replace(tmp, MARKET_DB_PATH)
        devtelemetry.tlog(
            "seed",
            f"replaced: now v{_read_snapshot_version(MARKET_DB_PATH)} ({MARKET_DB_PATH.stat().st_size >> 20} MB)",
        )
    except (OSError, EOFError) as exc:
        log.error("market seed: failed to seed (%s); will crawl live", exc)
        devtelemetry.t0(
            "seed-failed",
            f"{type(exc).__name__}: {str(exc)[:160]}; local v{local_v} seed v{seed_v}; crawling live",
        )
        if tmp.exists():
            tmp.unlink()


def _run_user_migrations(conn: sqlite3.Connection) -> None:
    """Apply every user migration with id > user_meta.schema_version, in order, each in
    its own transaction. Back up user.sqlite before running any. Abort loudly on
    failure (loud failure > silent corruption)."""
    from .migrations_user import USER_MIGRATIONS

    row = conn.execute(
        "SELECT value FROM user_meta WHERE key='schema_version'"
    ).fetchone()
    version = int(row[0]) if row else 0
    pending = [m for m in USER_MIGRATIONS if m[0] > version]
    if not pending:
        return

    backup = USER_DB_PATH.with_suffix(USER_DB_PATH.suffix + f".bak-{version}")
    try:
        # Use SQLite's online backup so WAL content is included and the copy is consistent.
        bconn = sqlite3.connect(str(backup))
        conn.commit()
        conn.backup(bconn)
        bconn.close()
        log.info("user migrations: backed up user.sqlite -> %s", backup.name)
    except sqlite3.Error as exc:
        log.warning("user migrations: backup failed (non-fatal): %s", exc)

    for mid, desc, fn in pending:
        log.info("user migration %d: %s", mid, desc)
        try:
            # A migration may return a callable to run AFTER its transaction is durable (file
            # moves etc. that must never precede the commit — see m1).
            after = fn(conn)
            conn.execute(
                "INSERT INTO user_meta(key, value) VALUES('schema_version', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (str(mid),),
            )
            conn.commit()
        except Exception:
            conn.rollback()
            log.exception("user migration %d FAILED — aborting startup", mid)
            raise
        if callable(after):
            after()


def _boot_databases() -> None:
    # 1. Seed/replace market.sqlite from the bundled snapshot if newer.
    seed_market()
    # 2. User DB: schema + migrations (before anything reads user data).
    uconn = sqlite3.connect(str(USER_DB_PATH), timeout=30)
    try:
        uconn.execute("PRAGMA journal_mode=WAL")
        uconn.executescript(USER_SCHEMA)
        uconn.commit()
        _run_user_migrations(uconn)
    finally:
        uconn.close()
    # 3. Ensure market.sqlite exists with its schema (covers dev/server with no seed,
    #    and self-heals a missing table against an older seed).
    mconn = sqlite3.connect(str(MARKET_DB_PATH), timeout=30)
    try:
        mconn.execute("PRAGMA journal_mode=WAL")
        mconn.executescript(MARKET_SCHEMA)
        mconn.commit()
        # 4. Planner statistics. Without them SQLite can't tell that idx_digest_pair_hour is
        #    selective and reads the whole window for one market's history (~50ms a query,
        #    and the board asks two dozen). Measured once, when an index has none — a seeded
        #    install starts from zero, and step 3 may have just built one — so a warm start
        #    pays nothing and a cold one pays ~1s on a 500MB DB.
        has = mconn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='sqlite_stat1'"
        ).fetchone()
        measured = (
            has
            and mconn.execute(
                "SELECT 1 FROM sqlite_stat1 WHERE idx IN ('idx_digest_window','idx_digest_pair_hour')"
            ).fetchone()
        )
        if not measured:
            mconn.execute("ANALYZE")
            mconn.commit()
    finally:
        mconn.close()


_boot_databases()


def analyze() -> None:
    """Re-measure the market tables so the query planner keeps choosing the right index.
    Cheap (a few hundred ms on a full year of digest rows) and off the request path: the
    background digest loop calls it after the row count has moved."""
    with tx() as c:
        c.execute("ANALYZE market")


# ---------------------------------------------------------------------------
# Per-thread connections
# ---------------------------------------------------------------------------

_tx_gen = 0


def tx_gen() -> int:
    """Monotonic write generation incremented on every committed `tx()`. Used by read-mostly
    in-memory memos (settings, gamedata, recipes, modpool) to stay coherent across writes."""
    return _tx_gen


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(str(USER_DB_PATH), check_same_thread=False, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("ATTACH DATABASE ? AS market", (str(MARKET_DB_PATH),))
    # WAL is persistent in the DB headers and already enabled by _boot_databases().
    conn.execute("PRAGMA busy_timeout=15000")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA cache_size=-4000")  # 4 MiB page cache per thread connection
    # user.sqlite must survive power loss ("never lose user data"); its writes are rare, debounced
    # single-row upserts, so FULL costs nothing a user can feel. Market data is disposable: NORMAL.
    conn.execute("PRAGMA main.synchronous=FULL")
    conn.execute("PRAGMA market.synchronous=NORMAL")
    return conn


def _conn() -> sqlite3.Connection:
    c = getattr(_local, "conn", None)
    if c is None:
        c = _local.conn = _connect()
    return c


@contextmanager
def tx() -> Iterator[sqlite3.Connection]:
    """Write transaction: serialised app-wide, committed on exit."""
    global _tx_gen
    with _write_lock:
        c = _conn()
        try:
            yield c
            c.commit()
            _tx_gen += 1
        except Exception:
            c.rollback()
            raise


@contextmanager
def q() -> Iterator[sqlite3.Connection]:
    """Read-only access on this thread's connection. WAL readers see a consistent
    snapshot and never block, so use this for every SELECT-only path."""
    yield _conn()


def sql_with_lists(query: Template, /, **lengths: int) -> str:
    """Expand bind markers for IN lists. Callers supply fixed SQL templates and bind all values."""
    return query.substitute(
        {name: ",".join("?" * size) for name, size in lengths.items()}
    )


def _kv_table(key: str) -> str:
    return "kv" if _is_user_kv(key) else "kv_ops"


_KV_SELECT = {
    "kv": "SELECT value FROM kv WHERE key=?",
    "kv_ops": "SELECT value FROM kv_ops WHERE key=?",
}


def kv_get(key: str, default: Any = None) -> Any:
    table = _kv_table(key)
    with q() as c:
        row = c.execute(_KV_SELECT[table], (key,)).fetchone()
    return json.loads(row["value"]) if row else default


def kv_set(key: str, value: Any) -> None:
    table = _kv_table(key)
    with tx() as c:
        c.execute(
            f"INSERT INTO {table}(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, json.dumps(value)),
        )


def _kv_read(c: sqlite3.Connection, key: str, default: Any = None) -> Any:
    """A kv value inside a transaction the caller holds (routed like kv_get)."""
    row = c.execute(_KV_SELECT[_kv_table(key)], (key,)).fetchone()
    return json.loads(row["value"]) if row else default


def _kv_write(c: sqlite3.Connection, key: str, value: Any) -> None:
    """A kv write inside a transaction the caller holds (routed like kv_set)."""
    c.execute(
        f"INSERT INTO {_kv_table(key)}(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, json.dumps(value)),
    )


def kv_update(key: str, fn: Callable[[Any], Any], default: Any = None) -> Any:
    """Read-modify-write a kv blob inside ONE write transaction: `fn(current) -> new` runs while
    the app-wide write lock is held, so concurrent updaters (a polled GET and a POST, two threadpool
    requests) can never overwrite each other. `fn` must be pure and quick — it runs under the lock
    and must not touch the DB itself (tx() is not reentrant). Returns the stored value."""
    with tx() as c:
        value = fn(_kv_read(c, key, default))
        _kv_write(c, key, value)
    return value


def get_capital() -> dict[str, float]:
    with q() as c:
        rows = c.execute("SELECT currency, qty FROM capital").fetchall()
    return {r["currency"]: r["qty"] for r in rows}


# ---------------------------------------------------------------- sales ledger (user data)
def _parse_iso_utc(t: Any) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(t).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else None


def _sales_upsert(c: sqlite3.Connection, league: str, rows: list[dict]) -> list[dict]:
    """Upsert Merchant History rows by (item_id, instant); returns the rows that were NEW. Never deletes."""
    new: list[dict] = []
    for r in rows:
        item_id, t = r.get("item_id"), r.get("time")
        if not item_id or not t:
            continue
        price = r.get("price") or {}
        iid, ts = str(item_id), str(t)
        canonical_ts = ts
        if c.execute(
            "SELECT 1 FROM sales WHERE item_id=? AND time=?", (iid, ts)
        ).fetchone():
            is_new = False
        else:
            existing_times = [
                row[0]
                for row in c.execute(
                    "SELECT time FROM sales WHERE item_id=?", (iid,)
                ).fetchall()
            ]
            parsed = _parse_iso_utc(ts)
            matched = next(
                (
                    et
                    for et in existing_times
                    if parsed is not None and _parse_iso_utc(et) == parsed
                ),
                None,
            )
            if matched is not None:
                is_new = False
                canonical_ts = matched
            else:
                is_new = True
        if is_new:
            new.append(r)
        c.execute(
            "INSERT INTO sales(item_id, time, league, price_amount, price_currency, item_json) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(item_id, time) DO UPDATE SET price_amount=excluded.price_amount, price_currency=excluded.price_currency, item_json=excluded.item_json",
            (
                iid,
                canonical_ts,
                league,
                price.get("amount"),
                price.get("currency"),
                json.dumps(r.get("item") or {}),
            ),
        )
    return new


def capital_add(currency: str, qty: float) -> None:
    """Credit a holding in place (a sale just paid out): the row is created when absent."""
    if not currency or not qty or float(qty) <= 0:
        return
    with tx() as c:
        _capital_add(c, currency, qty)


def _capital_add(c: sqlite3.Connection, currency: str, qty: float) -> None:
    c.execute(
        "INSERT INTO capital(currency, qty) VALUES(?, ?) ON CONFLICT(currency) DO UPDATE SET qty = qty + excluded.qty",
        (currency, float(qty)),
    )


def sales_list(league: str | None = None) -> list[dict]:
    with q() as c:
        if league:
            rows = c.execute(
                "SELECT * FROM sales WHERE league=? ORDER BY time DESC", (league,)
            ).fetchall()
        else:
            rows = c.execute("SELECT * FROM sales ORDER BY time DESC").fetchall()
    out = []
    for r in rows:
        try:
            item = json.loads(r["item_json"])
        except (TypeError, ValueError):
            item = {}
        out.append(
            {
                "item_id": r["item_id"],
                "time": r["time"],
                "league": r["league"],
                "price": {"amount": r["price_amount"], "currency": r["price_currency"]}
                if r["price_currency"]
                else None,
                "item": item,
            }
        )
    return out


def sales_leagues() -> list[str]:
    with q() as c:
        return [
            r[0]
            for r in c.execute(
                "SELECT league FROM sales GROUP BY league ORDER BY MAX(time) DESC"
            ).fetchall()
        ]


def sales_count(league: str | None = None) -> int:
    with q() as c:
        if league:
            return c.execute(
                "SELECT COUNT(*) FROM sales WHERE league=?", (league,)
            ).fetchone()[0]
        return c.execute("SELECT COUNT(*) FROM sales").fetchone()[0]


COUNTED_AT = "capital_counted_at"  # {currency: when the user last set it, "*": when counting began}
CURRENCY_SYNC_STATE = "currency_sync_state"  # {last_league, by_league: {league: {tab_name, tabs, synced_at, slots: {cur: qty}}}}


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _count_stamps(c: sqlite3.Connection, now_iso: str) -> dict[str, str]:
    stamps = _kv_read(c, COUNTED_AT) or {}
    if "*" not in stamps:
        stamps["*"] = now_iso
        _kv_write(c, COUNTED_AT, stamps)
    return stamps


def _capital_upsert(c: sqlite3.Connection, currency: str, qty: float) -> None:
    c.execute(
        "INSERT INTO capital(currency, qty) VALUES(?, ?) "
        "ON CONFLICT(currency) DO UPDATE SET qty = excluded.qty",
        (currency, float(qty)),
    )


def _sold_after(sold_iso: Any, cutoff_dt: datetime, skew_s: float) -> bool:
    sold = _sale_time(sold_iso)
    return sold is not None and sold - timedelta(seconds=skew_s) > cutoff_dt


def _sales_after(
    c: sqlite3.Connection,
    league: str,
    currency: str,
    cutoff_dt: datetime,
    skew_s: float,
) -> float:
    rows = c.execute(
        "SELECT time, price_amount FROM sales WHERE league=? AND price_currency=?",
        (league, currency),
    ).fetchall()
    total = 0.0
    for r in rows:
        amt = float(r["price_amount"] or 0.0)
        if amt > 0 and _sold_after(r["time"], cutoff_dt, skew_s):
            total += amt
    return total


def set_capital(entries: dict[str, float], counted: list[str] | tuple = ()) -> None:
    """The user's holdings. `counted`: the currencies whose total the user typed just now (a recount): each
    is stamped, since that amount already counts every sale of it made before now (sales_ingest). The add
    bar and the Stash's own re-saves pass none."""
    with tx() as c:
        c.execute("DELETE FROM capital")
        c.executemany(
            "INSERT INTO capital(currency, qty) VALUES(?, ?)",
            [(k, float(v)) for k, v in entries.items() if float(v) > 0],
        )
        if counted:
            now = _now_iso()
            stamps = _count_stamps(c, now)
            stamps.update(dict.fromkeys(counted, now))
            _kv_write(c, COUNTED_AT, stamps)


def capital_from_tab(
    league: str,
    tab_name: str | None,
    counts: dict[str, tuple[int | float, str | None]],
    *,
    tabs: list[str] | None = None,
    preserve_synced_at: bool = False,
    skew_s: float = 0.0,
    force: bool = False,
    now_dt: datetime | None = None,
) -> dict[str, Any]:
    """Merge a complete Currency stash tab observation into `capital` in one atomic transaction.

    Structurally never deletes or modifies currencies absent from `counts`. When `tab_name` is
    None or empty, clears stored sync metadata for `league` without touching `capital` or
    `capital_counted_at`. Tracks per-currency last seen tab quantities in `currency_sync_state`
    (`USER_KV`) and advances `capital_counted_at` monotonically so:
      - first sync stamps `now` (never resurrects historical Merchant sales);
      - unchanged stacks skip overwrites (preserving uncollected sales and manual recounts);
      - changed stacks advance cutoff to `min(now, max(floor, indexed - skew_s))` and add sales
        strictly after `indexed - skew_s` (order-independent with `sales_ingest`, zero double-count);
      - `force=True` snaps to the tab without ever backdating `capital_counted_at`.
    """
    if not tab_name:
        if league:
            with tx() as c:
                state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
                by_lg = state.get("by_league")
                if isinstance(by_lg, dict) and league in by_lg:
                    del by_lg[league]
                    _kv_write(c, CURRENCY_SYNC_STATE, state)
        return {"tab": None, "tabs": [], "at": None, "changed": {}, "previous": {}}
    now = now_dt or datetime.now(UTC)
    now_iso = now.isoformat()
    changed: dict[str, float] = {}
    previous: dict[str, float | None] = {}
    with tx() as c:
        stamps = _count_stamps(c, now_iso)
        began = _parse_iso_utc(stamps["*"]) or now
        state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
        by_lg = state.setdefault("by_league", {})
        # `capital` is global (not league-scoped); ignore per-league slot memo when another league
        # wrote capital more recently so A -> B -> A round trips never leave B's numbers in place.
        same_league = state.get("last_league") in (None, league)
        prev_slots = (
            ((by_lg.get(league) or {}).get("slots") or {}) if same_league else {}
        )
        existing = {
            r["currency"]: float(r["qty"])
            for r in c.execute("SELECT currency, qty FROM capital").fetchall()
        }

        for cur, (raw_qty, idx_iso) in counts.items():
            qty = float(raw_qty)
            if qty <= 0:
                continue
            prev_qty = prev_slots.get(cur)
            is_first = prev_qty is None
            qty_changed = is_first or float(prev_qty) != qty
            if not qty_changed and not force:
                continue

            prev_own = _parse_iso_utc(stamps.get(cur))
            floor_dt = max(prev_own, began) if prev_own is not None else began
            idx_dt = _parse_iso_utc(idx_iso)
            idx_pc = (
                (idx_dt - timedelta(seconds=skew_s)) if idx_dt is not None else None
            )

            if is_first:
                eff = max(floor_dt, now)
                post_sales = 0.0
            elif idx_pc is not None and idx_pc > floor_dt:
                eff = min(now, idx_pc)
                post_sales = _sales_after(c, league, cur, eff, skew_s)
            elif force and not qty_changed:
                # Manual refresh on an unchanged stack snaps manual edits to the tab without
                # wiping credited-but-uncollected sales that landed after `floor_dt`.
                eff = floor_dt
                post_sales = _sales_after(c, league, cur, floor_dt, skew_s)
            else:
                eff = max(floor_dt, now)
                post_sales = 0.0

            total = qty + post_sales
            old = existing.get(cur)
            _capital_upsert(c, cur, total)
            stamps[cur] = eff.isoformat()
            if old != total:
                changed[cur] = total
                previous[cur] = old

        # Prune unseen currencies from `slots` only (never from `capital` or `capital_counted_at`)
        # so a currency that leaves the tab and returns later re-syncs cleanly.
        tab_list = [str(t) for t in (tabs or [tab_name]) if str(t).strip()] or [
            tab_name
        ]
        prev_synced = (by_lg.get(league) or {}).get("synced_at")
        synced_at = (
            str(prev_synced) if (preserve_synced_at and prev_synced) else now_iso
        )
        state["last_league"] = league
        by_lg[league] = {
            "tab_name": tab_name,
            "tabs": tab_list,
            "synced_at": synced_at,
            "slots": {k: float(v[0]) for k, v in counts.items() if float(v[0]) > 0},
        }
        _kv_write(c, COUNTED_AT, stamps)
        _kv_write(c, CURRENCY_SYNC_STATE, state)
    return {
        "tab": tab_name,
        "tabs": tab_list,
        "at": synced_at,
        "changed": changed,
        "previous": previous,
    }


def currency_sync_meta(league: str) -> dict[str, Any] | None:
    """Last successful stash tab sync summary `{name, tabs, at}` for `league`, or None."""
    if not league:
        return None
    state = kv_get(CURRENCY_SYNC_STATE) or {}
    entry = (state.get("by_league") or {}).get(league)
    if (
        not isinstance(entry, dict)
        or not entry.get("tab_name")
        or not entry.get("synced_at")
    ):
        return None
    name = str(entry["tab_name"])
    raw_tabs = entry.get("tabs")
    tabs = (
        [str(t) for t in raw_tabs if str(t).strip()]
        if isinstance(raw_tabs, list) and raw_tabs
        else [name]
    )
    return {"name": name, "tabs": tabs, "at": str(entry["synced_at"])}


def _sale_time(t: Any) -> datetime | None:
    dt = _parse_iso_utc(t)
    if dt is None:
        devtelemetry.tlog("sales", f"unreadable sale time {t!r}: not credited")
    return dt


def sales_ingest(
    league: str, rows: list[dict], skew_s: float = 0.0
) -> tuple[list[dict], list[dict], dict[str, float]]:
    """Record Merchant History rows and credit the new money, in ONE transaction (no save can land between
    the check and the credit; a crash leaves neither). Returns (the NEW rows, the ones credited,
    {currency: amount added}).

    A new sale is new money only when it was made after the user last counted that currency (or, for one
    they never counted, after counting began: this install's first fetch or save). `skew_s` is the trade
    site's clock minus this PC's (from the fetch), so a sale's time is compared on the PC's clock."""
    added: dict[str, float] = {}
    credited: list[dict] = []
    with tx() as c:
        new = _sales_upsert(c, league, rows)
        stamps = _count_stamps(c, _now_iso())
        for r in new:
            price = r.get("price") or {}
            cur, amount = price.get("currency"), price.get("amount")
            if not cur or not amount or float(amount) <= 0:
                continue
            cutoff = datetime.fromisoformat(stamps.get(cur, stamps["*"]))
            if not _sold_after(r.get("time"), cutoff, skew_s):
                continue
            _capital_add(c, str(cur), float(amount))
            added[str(cur)] = added.get(str(cur), 0.0) + float(amount)
            credited.append(r)
    return new, credited, added
