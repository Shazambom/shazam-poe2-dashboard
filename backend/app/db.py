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


_capital_memo: tuple[int, str, dict[str, dict[str, float]]] = (-1, "", {})


def get_capital(league: str | None = None) -> dict[str, float]:
    """Effective holdings (`Vault/counted + derived Merchant pending`) in one WAL read snapshot."""
    global _capital_memo
    lg_key = (league or "").strip()
    db_path = str(USER_DB_PATH)
    gen = _tx_gen
    with q() as c:
        in_tx = c.in_transaction
        if not in_tx:
            m_gen, m_path, m_map = _capital_memo
            if m_gen == gen and m_path == db_path and lg_key in m_map:
                return dict(m_map[lg_key])
            c.execute("BEGIN DEFERRED")
        try:
            held, pending = _holdings_in_tx(c, league)
        finally:
            if not in_tx:
                c.rollback()
    out = _combine_holdings(held, pending)
    if not in_tx and _tx_gen == gen and str(USER_DB_PATH) == db_path:
        cur_gen, cur_path, cur_map = _capital_memo
        base = dict(cur_map) if (cur_gen == gen and cur_path == db_path) else {}
        base[lg_key] = out
        _capital_memo = (gen, db_path, base)
    return dict(out)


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
CURRENCY_SYNC_STATE = "currency_sync_state"  # {last_league, last_skew_s, last_delta_id, _sales_pool_v1, by_league: {league: {tab_name, tabs, synced_at, slots, slot_at, slot_tabs, managed_since, zero_tabs, detached_tabs, settled}}}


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


def _is_zero_tab_candidate(
    cur: str,
    zero_tabs: dict[str, Any],
    slots_map: dict[str, Any],
    ms_map: dict[str, Any],
    next_held: dict[str, float],
) -> bool:
    return (
        cur in zero_tabs
        and cur not in slots_map
        and cur not in ms_map
        and next_held.get(cur, 0.0) > 0
    )


def _restore_added_zero_tabs(
    c: sqlite3.Connection,
    entry: dict[str, Any],
    active_lg: str,
    delta_map: dict[str, float],
    existing: dict[str, float],
    next_held: dict[str, float],
    stamps: dict[str, str],
    *,
    eff_skew: float,
    now: datetime,
) -> tuple[bool, bool]:
    zero_tabs = entry.get("zero_tabs")
    if not isinstance(zero_tabs, dict) or not zero_tabs:
        return False, False
    slots_map = entry.get("slots") or {}
    ms_map = entry.get("managed_since") or {}
    candidates = {
        cur
        for cur in delta_map
        if existing.get(cur, 0.0) <= 0
        and _is_zero_tab_candidate(cur, zero_tabs, slots_map, ms_map, next_held)
    }
    if not candidates:
        return False, False
    cutoffs = _site_cutoffs(entry, candidates, stamps, skew_s=eff_skew)
    pending, _ = _pending_from_cutoffs(c, active_lg, cutoffs)
    settled = entry.setdefault("settled", {})
    pc_curs = _pc_clock_set(entry, candidates)
    state_dirty = False
    stamps_dirty = False
    for cur in candidates:
        if pending.get(cur, 0.0) > 0:
            continue
        settled_iso = settled.pop(cur, None)
        zero_tabs.pop(cur, None)
        state_dirty = True
        if _fold_and_freeze_to_manual(
            c,
            stamps,
            cur,
            settled_iso=settled_iso,
            settled_pc_clock=(cur in pc_curs),
            pending_amt=0.0,
            max_sale_site_dt=None,
            skew_s=eff_skew,
            fallback_dt=now,
        ):
            stamps_dirty = True
    return state_dirty, stamps_dirty


def _apply_counted_sync_state(
    entry: dict[str, Any],
    counted_set: set[str],
    covered: set[str],
    next_held: dict[str, float],
    *,
    skew_calibrated: bool,
    eff_skew: float,
    site_now: datetime,
) -> bool:
    state_dirty = False
    settled = entry.setdefault("settled", {})
    if skew_calibrated and entry.get("settled_pc_clock"):
        _calibrate_pc_clock_entry(entry, eff_skew)
        settled = entry.setdefault("settled", {})
        state_dirty = True
    zero_tabs = entry.get("zero_tabs")
    slots_map = entry.get("slots") or {}
    ms_map = entry.get("managed_since") or {}
    for cur in counted_set:
        if isinstance(zero_tabs, dict) and _is_zero_tab_candidate(
            cur, zero_tabs, slots_map, ms_map, next_held
        ):
            # Manually re-entered after a public tab drop -> restore as manual holding.
            zero_tabs.pop(cur, None)
            settled.pop(cur, None)
            state_dirty = True
            continue
        if cur in covered and _advance_settled(settled, cur, site_now):
            if not skew_calibrated and entry.get("settled_pc_clock") is not True:
                pc_list = _pc_clock_set(entry, covered)
                pc_list.add(cur)
                entry["settled_pc_clock"] = sorted(pc_list)
            state_dirty = True
    return state_dirty


def set_capital(
    entries: dict[str, float],
    counted: list[str] | tuple = (),
    *,
    deltas: dict[str, float] | None = None,
    delta_id: str | None = None,
    league: str | None = None,
    now_dt: datetime | None = None,
) -> None:
    """The user's holdings.

    - `counted`: currencies whose total the user explicitly recounted or removed (advances cutoffs
      so prior sales are settled and writes the user's absolute count).
    - `deltas`: Add-bar `+delta` adjustments (added onto `held` without advancing cutoffs or
      baking pending sales into `capital`). Deduplicated by optional `delta_id` across retries.
    - Untouched covered currencies echoed in `entries` preserve their stored Vault count so
      unrelated edits can never bake derived Merchant pending sales into `capital`.
    """
    now = now_dt or datetime.now(UTC)
    now_iso = now.isoformat()
    counted_set = {str(x) for x in counted}
    delta_map = {str(k): float(v) for k, v in (deltas or {}).items() if float(v) != 0.0}
    did = str(delta_id).strip() if delta_id else ""
    with tx() as c:
        existing = {
            r["currency"]: float(r["qty"])
            for r in c.execute("SELECT currency, qty FROM capital").fetchall()
        }
        state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
        active_lg, entry = _active_sync_entry(c, state, league)
        covered = _covered_currencies(entry)
        skew_calibrated = state.get("last_skew_s") is not None
        eff_skew = float(state.get("last_skew_s") or 0.0)
        site_now = now + timedelta(seconds=eff_skew)

        state_dirty = False
        if delta_map and did:
            if state.get("last_delta_id") == did:
                delta_map = {}
            else:
                state["last_delta_id"] = did
                state_dirty = True

        next_held: dict[str, float] = {}
        all_keys = set(entries) | set(existing) | counted_set | set(delta_map)
        for cur in all_keys:
            if cur in covered:
                if cur in counted_set:
                    val = float(entries.get(cur, 0.0))
                elif cur in delta_map:
                    val = existing.get(cur, 0.0) + delta_map[cur]
                else:
                    val = existing.get(cur, 0.0)
            else:
                val = float(entries.get(cur, 0.0))
            if val > 0:
                next_held[cur] = val

        c.execute("DELETE FROM capital")
        c.executemany(
            "INSERT INTO capital(currency, qty) VALUES(?, ?)",
            list(next_held.items()),
        )
        if delta_map and entry is not None and active_lg:
            stamps = _count_stamps(c, now_iso)
            d_state, d_stamps = _restore_added_zero_tabs(
                c,
                entry,
                active_lg,
                delta_map,
                existing,
                next_held,
                stamps,
                eff_skew=eff_skew,
                now=now,
            )
            if d_stamps:
                _kv_write(c, COUNTED_AT, stamps)
            if d_state:
                state_dirty = True
        if counted_set:
            stamps = _count_stamps(c, now_iso)
            stamps.update(dict.fromkeys(counted_set, now_iso))
            _kv_write(c, COUNTED_AT, stamps)
            if (
                entry is not None
                and active_lg
                and _apply_counted_sync_state(
                    entry,
                    counted_set,
                    covered,
                    next_held,
                    skew_calibrated=skew_calibrated,
                    eff_skew=eff_skew,
                    site_now=site_now,
                )
            ):
                state_dirty = True
        if state_dirty:
            _kv_write(c, CURRENCY_SYNC_STATE, state)


def _clean_tabs(raw: Any, fallback: list[str] | tuple[str, ...] = ()) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        return list(fallback)
    return [str(t) for t in raw if str(t).strip()] or list(fallback)


def _max_dt(*dts: datetime | None) -> datetime | None:
    vals = [d for d in dts if d is not None]
    return max(vals) if vals else None


def _pc_to_site(dt: datetime | None, skew_s: float) -> datetime | None:
    return (dt + timedelta(seconds=skew_s)) if dt is not None else None


def _pc_clock_set(entry: dict[str, Any], cur_set: set[str]) -> set[str]:
    raw = entry.get("settled_pc_clock")
    if raw is True:
        return set(cur_set)
    if isinstance(raw, list):
        return set(map(str, raw))
    return set()


def _calibrate_pc_clock_entry(entry: dict[str, Any], skew_s: float) -> None:
    """Convert m11-migrated PC-clock cutoffs on `entry` to site clock once skew is known."""
    raw_flag = entry.pop("settled_pc_clock", None)
    if not raw_flag or skew_s == 0.0:
        return
    delta = timedelta(seconds=skew_s)
    settled = entry.get("settled")
    if isinstance(settled, dict):
        targets = set(settled) if raw_flag is True else set(map(str, raw_flag))
        for cur in targets:
            dt = _parse_iso_utc(settled.get(cur))
            if dt is not None:
                settled[cur] = (dt + delta).isoformat()
    ms = entry.get("managed_since")
    if isinstance(ms, dict):
        for cur, iso in list(ms.items()):
            dt = _parse_iso_utc(iso)
            if dt is not None:
                ms[cur] = (dt + delta).isoformat()


def _normalized_detached_tabs(
    entry: dict[str, Any],
    *,
    seen_positive: set[str] | dict[str, float] | tuple[str, ...] = (),
    existing: dict[str, float] | None = None,
    managed_set: set[str] | None = None,
) -> tuple[dict[str, list[str]], set[str]]:
    """Return `(detached_tabs, legacy_healed)`.

    Explicit `detached_tabs` entries (including empty tab lists for currencies detached while
    unmanaged) stay detached until seen again or cleared. Legacy flat `detached` entries (from
    pre-m11 profiles) auto-heal when covered by `managed_set`.
    """
    raw_dt = entry.get("detached_tabs")
    out: dict[str, list[str]] = {}
    if isinstance(raw_dt, dict):
        for k, v in raw_dt.items():
            cur = str(k)
            if cur in seen_positive:
                continue
            if existing is not None and existing.get(cur, 0.0) <= 0:
                continue
            out[cur] = _clean_tabs(v)
    healed: set[str] = set()
    ms = (
        managed_set
        if managed_set is not None
        else set(map(str, (entry.get("managed_since") or {})))
    )
    for raw_c in entry.get("detached") or ():
        cur = str(raw_c)
        if cur in seen_positive or cur in out:
            continue
        if existing is not None and existing.get(cur, 0.0) <= 0:
            continue
        if cur in ms:
            healed.add(cur)
            continue
        out[cur] = []
    return out, healed


def _covered_currencies(entry: dict[str, Any] | None) -> set[str]:
    if not isinstance(entry, dict) or not entry.get("synced_at"):
        return set()
    slots = set(map(str, (entry.get("slots") or {})))
    managed = set(map(str, (entry.get("managed_since") or {})))
    zero_tabs = set(map(str, (entry.get("zero_tabs") or {})))
    detached_tabs, _ = _normalized_detached_tabs(entry)
    return (slots | managed | zero_tabs) - set(detached_tabs)


def _active_sync_entry(
    c: sqlite3.Connection, state: dict[str, Any], league: str | None
) -> tuple[str, dict[str, Any] | None]:
    active_lg = (league or "").strip()
    if not active_lg:
        settings = _kv_read(c, "settings") or {}
        active_lg = (
            str(settings.get("league") or "").strip()
            if isinstance(settings, dict)
            else ""
        )
    if not active_lg:
        active_lg = str(state.get("last_league") or "").strip()
    if not active_lg or state.get("last_league") != active_lg:
        return active_lg, None
    by_lg = state.get("by_league")
    entry = by_lg.get(active_lg) if isinstance(by_lg, dict) else None
    return active_lg, entry if isinstance(entry, dict) else None


def _site_cutoffs(
    entry: dict[str, Any],
    covered: set[str],
    stamps: dict[str, str],
    *,
    skew_s: float = 0.0,
) -> dict[str, datetime]:
    """Per-currency site-clock settlement cutoffs for every covered currency."""
    began = _pc_to_site(_parse_iso_utc(stamps.get("*")), skew_s)
    raw_settled = entry.get("settled")
    settled: dict[str, Any] = raw_settled if isinstance(raw_settled, dict) else {}
    raw_ms = entry.get("managed_since")
    ms: dict[str, Any] = raw_ms if isinstance(raw_ms, dict) else {}
    synced_dt = _pc_to_site(_parse_iso_utc(entry.get("synced_at")), skew_s)
    settled_pc_all = bool(entry.get("settled_pc_clock"))
    settled_pc_curs = _pc_clock_set(entry, covered)
    out: dict[str, datetime] = {}
    for cur in covered:
        s_raw = _parse_iso_utc(settled.get(cur))
        s_dt = _pc_to_site(s_raw, skew_s) if cur in settled_pc_curs else s_raw
        if s_dt is not None:
            st_floor = (
                _pc_to_site(_parse_iso_utc(stamps.get(cur)), skew_s)
                if settled_pc_all
                else None
            )
            cut = _max_dt(began, s_dt, st_floor)
        else:
            ms_raw = _parse_iso_utc(ms.get(cur))
            ms_dt = _pc_to_site(ms_raw, skew_s) if settled_pc_all else ms_raw
            st_dt = _pc_to_site(_parse_iso_utc(stamps.get(cur)), skew_s)
            cut = _max_dt(began, ms_dt, st_dt, synced_dt)
        if cut is not None:
            out[cur] = cut
    return out


def _sum_pending_rows(
    rows: list[tuple[str, datetime, float]], cutoffs: dict[str, datetime]
) -> tuple[dict[str, float], dict[str, datetime]]:
    out: dict[str, float] = {}
    max_dt: dict[str, datetime] = {}
    for cur, sold, amt in rows:
        cutoff = cutoffs.get(cur)
        if cutoff is not None and sold > cutoff:
            out[cur] = out.get(cur, 0.0) + amt
            prev_m = max_dt.get(cur)
            if prev_m is None or sold > prev_m:
                max_dt[cur] = sold
    return out, max_dt


_SALES_COVERED_SQL = (
    "SELECT price_currency, time, price_amount FROM sales "
    "WHERE league=? AND time >= ? "
    "AND price_currency IN (SELECT value FROM json_each(?))"
)
_SALES_COVERED_ITEMS_SQL = (
    "SELECT price_currency, time, price_amount FROM sales "
    "WHERE league=? AND time >= ? "
    "AND price_currency IN (SELECT value FROM json_each(?)) "
    "AND item_id IN (SELECT value FROM json_each(?))"
)


def _fetch_sales_rows(
    c: sqlite3.Connection,
    league: str,
    currencies: set[str],
    min_cutoff: datetime,
    *,
    item_ids: list[str] | None = None,
) -> list[tuple[str, datetime, float]]:
    if not league or not currencies:
        return []
    min_site = (
        (min_cutoff - timedelta(days=1)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S")
    )
    cur_json = json.dumps(sorted(currencies))
    if item_ids is not None:
        if not item_ids:
            return []
        rows = c.execute(
            _SALES_COVERED_ITEMS_SQL,
            (league, min_site, cur_json, json.dumps(item_ids)),
        ).fetchall()
    else:
        rows = c.execute(_SALES_COVERED_SQL, (league, min_site, cur_json)).fetchall()
    out: list[tuple[str, datetime, float]] = []
    for r in rows:
        amt = float(r["price_amount"] or 0.0)
        if amt <= 0:
            continue
        sold = _parse_iso_utc(r["time"])
        if sold is not None:
            out.append((str(r["price_currency"] or ""), sold, amt))
    return out


def _pending_from_cutoffs(
    c: sqlite3.Connection,
    league: str,
    cutoffs: dict[str, datetime],
    *,
    item_ids: list[str] | None = None,
) -> tuple[dict[str, float], dict[str, datetime]]:
    if not league or not cutoffs:
        return {}, {}
    rows = _fetch_sales_rows(
        c, league, set(cutoffs), min(cutoffs.values()), item_ids=item_ids
    )
    return _sum_pending_rows(rows, cutoffs)


def _holdings_in_tx(
    c: sqlite3.Connection, league: str | None
) -> tuple[dict[str, float], dict[str, float]]:
    held = {
        r["currency"]: float(r["qty"])
        for r in c.execute("SELECT currency, qty FROM capital").fetchall()
    }
    state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
    active_lg, entry = _active_sync_entry(c, state, league)
    if entry is None:
        return held, {}
    stamps = _kv_read(c, COUNTED_AT) or {}
    skew_s = float(state.get("last_skew_s") or 0.0)
    covered = _covered_currencies(entry)
    cutoffs = _site_cutoffs(entry, covered, stamps, skew_s=skew_s)
    pending, _ = _pending_from_cutoffs(c, active_lg, cutoffs)
    return held, pending


def _combine_holdings(
    held: dict[str, float], pending: dict[str, float]
) -> dict[str, float]:
    out: dict[str, float] = {}
    for cur in held.keys() | pending.keys():
        tot = held.get(cur, 0.0) + pending.get(cur, 0.0)
        if tot > 0:
            out[cur] = tot
    return out


def _fold_and_freeze_to_manual(
    c: sqlite3.Connection,
    stamps: dict[str, str],
    cur: str,
    *,
    settled_iso: Any,
    settled_pc_clock: bool,
    pending_amt: float,
    max_sale_site_dt: datetime | None,
    skew_s: float,
    fallback_dt: datetime,
) -> bool:
    """Fold already-derived pending sales into `capital` and freeze the cutoff into
    `capital_counted_at` (PC clock) when a covered currency transitions back to manual."""
    if pending_amt > 0:
        _capital_add(c, cur, pending_amt)
    s_raw = _parse_iso_utc(settled_iso)
    s_site = _pc_to_site(s_raw, skew_s) if settled_pc_clock else s_raw
    site_freeze = _max_dt(s_site, max_sale_site_dt)
    freeze_pc = (
        (site_freeze - timedelta(seconds=skew_s))
        if site_freeze is not None
        else fallback_dt
    )
    prev_pc = _parse_iso_utc(stamps.get(cur))
    if prev_pc is None or freeze_pc > prev_pc:
        stamps[cur] = freeze_pc.isoformat()
        return True
    return False


def _advance_settled(settled: dict[str, str], cur: str, dt: datetime) -> bool:
    prev_s = _parse_iso_utc(settled.get(cur))
    if prev_s is None or dt > prev_s:
        settled[cur] = dt.isoformat()
        return True
    return False


def _clear_tab_sync(
    league: str,
    now: datetime,
    now_iso: str,
    skew_s: float,
    *,
    skew_known: bool,
) -> dict[str, Any]:
    changed: dict[str, float] = {}
    previous: dict[str, float | None] = {}
    after_tot: dict[str, float] = {}
    if league:
        with tx() as c:
            state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
            if skew_known or skew_s != 0.0:
                state["last_skew_s"] = float(skew_s)
            eff_skew = float(state.get("last_skew_s") or 0.0)
            by_lg = state.get("by_league")
            if isinstance(by_lg, dict) and league in by_lg:
                before_held = {
                    r["currency"]: float(r["qty"])
                    for r in c.execute("SELECT currency, qty FROM capital").fetchall()
                }
                prev_e = by_lg.get(league)
                stamps = _count_stamps(c, now_iso)
                before_pending: dict[str, float] = {}
                before_max_dt: dict[str, datetime] = {}
                is_active_league = state.get("last_league") == league
                if isinstance(prev_e, dict) and is_active_league:
                    prev_cov = _covered_currencies(prev_e)
                    prev_cut = _site_cutoffs(prev_e, prev_cov, stamps, skew_s=eff_skew)
                    before_pending, before_max_dt = _pending_from_cutoffs(
                        c, league, prev_cut
                    )
                before_tot = _combine_holdings(before_held, before_pending)
                by_lg.pop(league, None)
                if isinstance(prev_e, dict) and is_active_league:
                    raw_sp = prev_e.get("settled")
                    settled_prev: dict[str, Any] = (
                        raw_sp if isinstance(raw_sp, dict) else {}
                    )
                    sp_pc_curs = _pc_clock_set(prev_e, _covered_currencies(prev_e))
                    dirty = False
                    for cur in _covered_currencies(prev_e):
                        if _fold_and_freeze_to_manual(
                            c,
                            stamps,
                            cur,
                            settled_iso=settled_prev.get(cur),
                            settled_pc_clock=(cur in sp_pc_curs),
                            pending_amt=before_pending.get(cur, 0.0),
                            max_sale_site_dt=before_max_dt.get(cur),
                            skew_s=eff_skew,
                            fallback_dt=now,
                        ):
                            dirty = True
                    if dirty:
                        _kv_write(c, COUNTED_AT, stamps)
                _kv_write(c, CURRENCY_SYNC_STATE, state)
                after_tot = {
                    r["currency"]: float(r["qty"])
                    for r in c.execute("SELECT currency, qty FROM capital").fetchall()
                    if float(r["qty"]) > 0
                }
                for cur in before_tot.keys() | after_tot.keys():
                    old_v = before_tot.get(cur)
                    new_v = after_tot.get(cur, 0.0)
                    if old_v != new_v:
                        changed[cur] = new_v
                        previous[cur] = old_v
    return {
        "tab": None,
        "tabs": [],
        "at": None,
        "changed": changed,
        "previous": previous,
        "totals": after_tot,
    }


def _reconcile_present_slots(
    c: sqlite3.Connection,
    counts: dict[str, tuple[int | float, str | None]],
    *,
    tab_list: list[str],
    slot_tabs: dict[str, list[str]] | None,
    prev_entry: dict[str, Any],
    prev_covered: set[str],
    settled: dict[str, str],
    site_now: datetime,
    reapply_site_dt: datetime,
    reapply: bool,
    force: bool,
) -> tuple[dict[str, list[str]], dict[str, str]]:
    first = not prev_entry
    prev_slots: dict[str, Any] = prev_entry.get("slots") or {}
    prev_slot_at: dict[str, Any] = prev_entry.get("slot_at") or {}

    next_slot_tabs: dict[str, list[str]] = {}
    next_slot_at: dict[str, str] = {}
    for cur, (raw_qty, idx_iso) in counts.items():
        qty = float(raw_qty)
        if qty <= 0:
            continue
        src = _clean_tabs((slot_tabs or {}).get(cur), tab_list)
        next_slot_tabs[cur] = src
        idx_raw = _parse_iso_utc(idx_iso)
        idx_dt = min(idx_raw, site_now) if idx_raw is not None else None
        if idx_dt is not None:
            next_slot_at[cur] = idx_dt.isoformat()

        was_qty = prev_slots.get(cur)
        was_covered = cur in prev_covered

        if first or not was_covered:
            _capital_upsert(c, cur, qty)
            _advance_settled(settled, cur, reapply_site_dt if reapply else site_now)
            continue

        if was_qty is None or float(was_qty) != qty:
            _capital_upsert(c, cur, qty)
            if reapply:
                _advance_settled(settled, cur, reapply_site_dt)
            else:
                prev_idx = _parse_iso_utc(prev_slot_at.get(cur))
                prev_s_dt = _parse_iso_utc(settled.get(cur))
                ev = (
                    idx_dt
                    if (
                        idx_dt is not None
                        and (prev_idx is None or idx_dt > prev_idx)
                        and (prev_s_dt is None or idx_dt > prev_s_dt)
                    )
                    else site_now
                )
                _advance_settled(settled, cur, ev)
        elif force:
            _capital_upsert(c, cur, qty)
    return next_slot_tabs, next_slot_at


def _reconcile_absent_managed(
    c: sqlite3.Connection,
    managed_set: set[str],
    *,
    skip: set[str],
    first: bool,
    prev_covered: set[str],
    prev_ms: dict[str, str],
    legacy_healed: set[str],
    settled: dict[str, str],
    site_now: datetime,
) -> None:
    for cur in managed_set:
        if cur in skip:
            continue
        c.execute("DELETE FROM capital WHERE currency=?", (cur,))
        if first or cur not in prev_covered:
            _advance_settled(settled, cur, site_now)
        elif cur in legacy_healed:
            ms_dt = _parse_iso_utc(prev_ms.get(cur))
            _advance_settled(settled, cur, ms_dt if ms_dt is not None else site_now)


def _reconcile_absent_slots(
    c: sqlite3.Connection,
    *,
    seen_positive: dict[str, float],
    next_slots: dict[str, float],
    next_slot_at: dict[str, str],
    next_slot_tabs: dict[str, list[str]],
    managed_set: set[str],
    preserve_absent: set[str] | frozenset[str],
    prev_entry: dict[str, Any],
    prev_covered: set[str],
    next_detached_tabs: dict[str, list[str]],
    legacy_healed: set[str],
    settled: dict[str, str],
    site_now: datetime,
    reapply: bool,
) -> dict[str, list[str]]:
    first = not prev_entry
    prev_slots: dict[str, Any] = prev_entry.get("slots") or {}
    prev_slot_at: dict[str, Any] = prev_entry.get("slot_at") or {}
    prev_slot_tabs: dict[str, Any] = prev_entry.get("slot_tabs") or {}
    prev_zero_tabs: dict[str, Any] = prev_entry.get("zero_tabs") or {}
    prev_ms: dict[str, str] = prev_entry.get("managed_since") or {}

    next_zero_tabs: dict[str, list[str]] = {}
    for cur, raw_prev in prev_slots.items():
        if cur in seen_positive:
            continue
        if cur in preserve_absent:
            next_slots[cur] = float(raw_prev)
            if cur in prev_slot_at:
                next_slot_at[cur] = str(prev_slot_at[cur])
            if cur in prev_slot_tabs:
                next_slot_tabs[cur] = _clean_tabs(prev_slot_tabs[cur])
            continue
        # Dynamic drop: any previously synced stack absent from all active public tabs drops to 0.
        c.execute("DELETE FROM capital WHERE currency=?", (cur,))
        if cur not in managed_set:
            next_zero_tabs[cur] = []
        if not reapply:
            _advance_settled(settled, cur, site_now)

    for cur in prev_zero_tabs:
        if cur in seen_positive or cur in next_zero_tabs or cur in managed_set:
            continue
        next_zero_tabs[cur] = []

    _reconcile_absent_managed(
        c,
        managed_set,
        skip=set(seen_positive)
        | set(next_detached_tabs)
        | set(prev_slots)
        | set(preserve_absent),
        first=first,
        prev_covered=prev_covered,
        prev_ms=prev_ms,
        legacy_healed=legacy_healed,
        settled=settled,
        site_now=site_now,
    )
    return next_zero_tabs


def _fold_dropped_coverage(
    c: sqlite3.Connection,
    *,
    dropped: set[str],
    before_held: dict[str, float],
    before_pending: dict[str, float],
    before_max_dt: dict[str, datetime],
    prev_tabs: list[str],
    tab_list: list[str],
    next_detached_tabs: dict[str, list[str]],
    settled: dict[str, str],
    stamps: dict[str, str],
    pc_curs: set[str],
    skew_s: float,
    now: datetime,
) -> bool:
    departed_all = [t for t in prev_tabs if t not in set(tab_list)]
    stamps_dirty = False
    for cur in dropped:
        pending_amt = before_pending.get(cur, 0.0)
        if before_held.get(cur, 0.0) + pending_amt > 0:
            next_detached_tabs[cur] = departed_all
        if _fold_and_freeze_to_manual(
            c,
            stamps,
            cur,
            settled_iso=settled.get(cur),
            settled_pc_clock=(cur in pc_curs),
            pending_amt=pending_amt,
            max_sale_site_dt=before_max_dt.get(cur),
            skew_s=skew_s,
            fallback_dt=now,
        ):
            stamps_dirty = True
    return stamps_dirty


def capital_from_tab(
    league: str,
    tab_name: str | None,
    counts: dict[str, tuple[int | float, str | None]],
    *,
    tabs: list[str] | None = None,
    slot_tabs: dict[str, list[str]] | None = None,
    managed: set[str] | frozenset[str] | None = None,
    preserve_absent: set[str] | frozenset[str] | None = None,
    preserve_synced_at: bool = False,
    skew_s: float = 0.0,
    server_time: str | None = None,
    force: bool = False,
    now_dt: datetime | None = None,
) -> dict[str, Any]:
    """Merge a complete public stash tab observation into `capital` (Vault base) in one atomic tx.

    `capital` stores confirmed Vault counts only for covered currencies; uncollected Merchant sales
    are derived at read time from `sales` against per-currency site-clock `settled` cutoffs.
    Only a real count change, vanish, or coverage change on currency `c` advances `settled[c]`, so
    other tabs' activity never wipes uncollected proceeds sitting in Merchant.
    """
    now = now_dt or datetime.now(UTC)
    now_iso = now.isoformat()
    site_parsed = _parse_iso_utc(server_time)
    skew_known = site_parsed is not None

    if not tab_name:
        return _clear_tab_sync(league, now, now_iso, skew_s, skew_known=skew_known)

    with tx() as c:
        stamps = _count_stamps(c, now_iso)
        state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
        if skew_known or skew_s != 0.0:
            state["last_skew_s"] = float(skew_s)
        skew_calibrated = state.get("last_skew_s") is not None
        eff_skew = float(state.get("last_skew_s") or 0.0)
        site_now = site_parsed or (now + timedelta(seconds=eff_skew))
        site_now_iso = site_now.isoformat()

        by_lg = state.setdefault("by_league", {})
        before_held = {
            r["currency"]: float(r["qty"])
            for r in c.execute("SELECT currency, qty FROM capital").fetchall()
        }
        same_league = state.get("last_league") in (None, league)
        prev_entry = dict(by_lg.get(league) or {}) if same_league else {}
        if prev_entry and skew_calibrated:
            _calibrate_pc_clock_entry(prev_entry, eff_skew)
        prev_covered = _covered_currencies(prev_entry)
        before_cutoffs = (
            _site_cutoffs(prev_entry, prev_covered, stamps, skew_s=eff_skew)
            if prev_entry
            else {}
        )
        before_min_cut = min(before_cutoffs.values()) if before_cutoffs else None
        cached_sales = (
            _fetch_sales_rows(c, league, set(before_cutoffs), before_min_cut)
            if before_min_cut is not None
            else []
        )
        before_pending, before_max_dt = _sum_pending_rows(cached_sales, before_cutoffs)
        before_tot = _combine_holdings(before_held, before_pending)

        prev_ms: dict[str, str] = prev_entry.get("managed_since") or {}
        prev_tabs = _clean_tabs(
            prev_entry.get("tabs"),
            [str(prev_entry["tab_name"])] if prev_entry.get("tab_name") else (),
        )
        raw_prev_settled = prev_entry.get("settled")
        settled: dict[str, str] = (
            dict(raw_prev_settled) if isinstance(raw_prev_settled, dict) else {}
        )
        prev_synced_iso = prev_entry.get("synced_at")
        reapply_site_dt = (
            _pc_to_site(_parse_iso_utc(prev_synced_iso), eff_skew) or site_now
        )

        tab_list = _clean_tabs(tabs, [tab_name])
        managed_set = set(managed) if managed else set()
        seen_positive: dict[str, float] = {
            cur: float(raw_qty)
            for cur, (raw_qty, _) in counts.items()
            if float(raw_qty) > 0
        }
        next_detached_tabs, legacy_healed = _normalized_detached_tabs(
            prev_entry,
            seen_positive=seen_positive,
            existing=before_held,
            managed_set=managed_set,
        )
        preserve_set = set(preserve_absent) if preserve_absent else set()
        next_slots = dict(seen_positive)
        next_slot_tabs, next_slot_at = _reconcile_present_slots(
            c,
            counts,
            tab_list=tab_list,
            slot_tabs=slot_tabs,
            prev_entry=prev_entry,
            prev_covered=prev_covered,
            settled=settled,
            site_now=site_now,
            reapply_site_dt=reapply_site_dt,
            reapply=preserve_synced_at,
            force=force,
        )
        next_zero_tabs = _reconcile_absent_slots(
            c,
            seen_positive=seen_positive,
            next_slots=next_slots,
            next_slot_at=next_slot_at,
            next_slot_tabs=next_slot_tabs,
            managed_set=managed_set,
            preserve_absent=preserve_set,
            prev_entry=prev_entry,
            prev_covered=prev_covered,
            next_detached_tabs=next_detached_tabs,
            legacy_healed=legacy_healed,
            settled=settled,
            site_now=site_now,
            reapply=preserve_synced_at,
        )

        next_managed_since = (
            dict(prev_ms)
            if managed is None
            else {cur: str(prev_ms.get(cur) or site_now_iso) for cur in managed_set}
        )
        synced_at = (
            str(prev_synced_iso)
            if (preserve_synced_at and prev_synced_iso)
            else now_iso
        )
        next_entry: dict[str, Any] = {
            "tab_name": tab_name,
            "tabs": tab_list,
            "synced_at": synced_at,
            "slots": next_slots,
            "slot_at": next_slot_at,
            "slot_tabs": next_slot_tabs,
            "managed_since": next_managed_since,
            "zero_tabs": next_zero_tabs,
            "detached_tabs": next_detached_tabs,
            "settled": settled,
        }
        next_covered = _covered_currencies(next_entry)
        prev_pc_curs = (
            _pc_clock_set(prev_entry, prev_covered)
            if (not skew_calibrated and prev_entry.get("settled_pc_clock"))
            else set()
        )
        if prev_pc_curs & next_covered:
            next_entry["settled_pc_clock"] = sorted(prev_pc_curs & next_covered)
        stamps_dirty = _fold_dropped_coverage(
            c,
            dropped=prev_covered - next_covered,
            before_held=before_held,
            before_pending=before_pending,
            before_max_dt=before_max_dt,
            prev_tabs=prev_tabs,
            tab_list=tab_list,
            next_detached_tabs=next_detached_tabs,
            settled=settled,
            stamps=stamps,
            pc_curs=prev_pc_curs,
            skew_s=eff_skew,
            now=now,
        )
        next_entry["settled"] = {k: v for k, v in settled.items() if k in next_covered}

        state["last_league"] = league
        state["_sales_pool_v1"] = True
        by_lg[league] = next_entry
        if stamps_dirty:
            _kv_write(c, COUNTED_AT, stamps)
        _kv_write(c, CURRENCY_SYNC_STATE, state)

        after_held = {
            r["currency"]: float(r["qty"])
            for r in c.execute("SELECT currency, qty FROM capital").fetchall()
        }
        after_cutoffs = _site_cutoffs(next_entry, next_covered, stamps, skew_s=eff_skew)
        after_min_cut = min(after_cutoffs.values()) if after_cutoffs else None
        if after_min_cut is None:
            after_pending: dict[str, float] = {}
        elif (
            before_min_cut is not None
            and after_min_cut >= before_min_cut
            and set(after_cutoffs).issubset(set(before_cutoffs))
        ):
            after_pending, _ = _sum_pending_rows(cached_sales, after_cutoffs)
        else:
            after_pending, _ = _pending_from_cutoffs(c, league, after_cutoffs)
        after_tot = _combine_holdings(after_held, after_pending)

    changed: dict[str, float] = {}
    previous: dict[str, float | None] = {}
    for cur in before_tot.keys() | after_tot.keys():
        old_v = before_tot.get(cur)
        new_v = after_tot.get(cur, 0.0)
        if old_v != new_v:
            changed[cur] = new_v
            previous[cur] = old_v
    return {
        "tab": tab_name,
        "tabs": tab_list,
        "at": synced_at,
        "changed": changed,
        "previous": previous,
        "totals": after_tot,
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
    return {
        "name": name,
        "tabs": _clean_tabs(entry.get("tabs"), [name]),
        "at": str(entry["synced_at"]),
    }


def _sale_time(t: Any) -> datetime | None:
    dt = _parse_iso_utc(t)
    if dt is None:
        devtelemetry.tlog("sales", f"unreadable sale time {t!r}: not credited")
    return dt


def sales_ingest(
    league: str,
    rows: list[dict],
    skew_s: float = 0.0,
    *,
    server_time: str | None = None,
) -> tuple[list[dict], list[dict], dict[str, float]]:
    """Record Merchant History rows and credit new money in ONE transaction.

    - For currencies covered by active public stash tab sync in `league`: never mutates `capital`
      (pending sales are derived at read time from `sales` against site-clock `settled` cutoffs).
    - For manual/uncovered currencies: credits `capital` directly when newer than `capital_counted_at`.
    """
    added: dict[str, float] = {}
    credited: list[dict] = []
    skew_known = _parse_iso_utc(server_time) is not None
    batch_ids = list({str(r["item_id"]) for r in rows if r.get("item_id")})
    with tx() as c:
        stamps = _count_stamps(c, _now_iso())
        state = _kv_read(c, CURRENCY_SYNC_STATE) or {}
        state_dirty = False
        if (skew_known or skew_s != 0.0) and state.get("last_skew_s") != float(skew_s):
            state["last_skew_s"] = float(skew_s)
            state_dirty = True
        skew_calibrated = state.get("last_skew_s") is not None
        eff_skew = float(state.get("last_skew_s") or 0.0)
        _, entry = _active_sync_entry(c, state, league)
        if skew_calibrated and entry is not None and entry.get("settled_pc_clock"):
            _calibrate_pc_clock_entry(entry, eff_skew)
            state_dirty = True
        if state_dirty:
            _kv_write(c, CURRENCY_SYNC_STATE, state)
        covered = _covered_currencies(entry)
        cutoffs = (
            _site_cutoffs(entry, covered, stamps, skew_s=eff_skew)
            if entry is not None
            else {}
        )
        before_pending, _ = _pending_from_cutoffs(
            c, league, cutoffs, item_ids=batch_ids
        )

        new = _sales_upsert(c, league, rows)
        for r in new:
            price = r.get("price") or {}
            cur_raw, amount = price.get("currency"), price.get("amount")
            if not cur_raw or not amount or float(amount) <= 0:
                continue
            cur = str(cur_raw)
            if cur in covered:
                cutoff_site = cutoffs.get(cur)
                if cutoff_site is not None and _sold_after(
                    r.get("time"), cutoff_site, 0.0
                ):
                    credited.append(r)
                continue
            cutoff = datetime.fromisoformat(stamps.get(cur, stamps["*"]))
            if not _sold_after(r.get("time"), cutoff, skew_s):
                continue
            _capital_add(c, cur, float(amount))
            added[cur] = added.get(cur, 0.0) + float(amount)
            credited.append(r)

        after_pending, _ = _pending_from_cutoffs(c, league, cutoffs, item_ids=batch_ids)
        for cur in before_pending.keys() | after_pending.keys():
            delta = after_pending.get(cur, 0.0) - before_pending.get(cur, 0.0)
            if abs(delta) > 1e-9:
                added[cur] = added.get(cur, 0.0) + delta
    return new, credited, added
