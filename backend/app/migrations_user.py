"""User-database migrations (user.sqlite).

User data is migrated forward, never dropped: numbered, ordered, forward-only,
idempotent, data-preserving. See docs/db-maintenance.md for the rulebook.

Each migration is `(id, description, fn)` where `fn(conn)` receives the write
connection. The runner in db.py applies every migration with id > the stored
`user_meta.schema_version`, each in its own transaction, then advances the version.

RULES:
- Append only. Never renumber or edit a shipped migration (users may be past it).
- Make fns idempotent where cheap (CREATE TABLE IF NOT EXISTS, guard ALTER with a
  PRAGMA table_info check) so a half-applied migration re-runs safely.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable
from datetime import datetime
from typing import Any, cast

from .config import DB_PATH
from .datapolicy import is_user_kv as _is_user_kv

log = logging.getLogger("poe2arb.migrate")


def watches_to_workspace(folders: list) -> dict:
    """Pure transform: flat `watches` folders[] -> the nested `trading_workspace` v2 doc.
    Shared by migration #2 and the read-time coercion in main.py. Preserves every folder
    and search (ids, titles, {type,slug,live,done}); the league is still injected at open
    time (never stored)."""
    tree = []
    for f in folders or []:
        if not isinstance(f, dict):
            continue
        children = []
        for s in f.get("searches", []) or []:
            if not isinstance(s, dict):
                continue
            children.append(
                {
                    "id": "n_" + str(s.get("id", "")),
                    "kind": "search",
                    "name": s.get("title", "Search"),
                    "type": s.get("type", "search"),
                    "slug": s.get("slug", ""),
                    "live": bool(s.get("live", False)),
                    "done": bool(s.get("done", False)),
                    "notify": {"sound": True, "orb": True, "os": True},
                }
            )
        tree.append(
            {
                "id": "n_" + str(f.get("id", "")),
                "kind": "folder",
                "name": f.get("title", "Folder"),
                "open": f.get("open", True) is not False,
                "children": children,
            }
        )
    return {"version": 2, "tree": tree, "layout": None, "openTabs": []}


def _m2_watches_to_workspace(conn: sqlite3.Connection) -> None:
    """Forward-only, idempotent, data-preserving: derive `trading_workspace` (v2 nested
    tree) from the legacy flat `watches` kv blob. Leaves `watches` untouched as a backup
    (roll-forward posture: fix this transform and re-derive, never revert user data)."""
    existing = conn.execute(
        "SELECT value FROM kv WHERE key='trading_workspace'"
    ).fetchone()
    if existing:
        return  # idempotent
    row = conn.execute("SELECT value FROM kv WHERE key='watches'").fetchone()
    try:
        folders = json.loads(row[0]) if row and row[0] else []
        if not isinstance(folders, list):
            folders = []
    except (ValueError, TypeError):
        log.warning(
            "m2: watches blob unparseable; seeding empty workspace (legacy left intact)"
        )
        folders = []
    ws = watches_to_workspace(folders)
    conn.execute(
        "INSERT INTO kv(key, value) VALUES('trading_workspace', ?)", (json.dumps(ws),)
    )
    log.info(
        "m2: derived trading_workspace with %d folders (watches kept as backup)",
        len(ws["tree"]),
    )


def _m1_split_from_legacy(conn: sqlite3.Connection) -> Callable[[], None] | None:
    """One-time split: lift the user's rows out of the pre-split poe2arb.sqlite into
    user.sqlite. Market rows are intentionally NOT copied — market.sqlite comes from
    the bundled seed (fresh full history) or a live crawl. Idempotent: guarded by
    user_meta.split_done and only reads the legacy file if it still exists.

    secret.key stays in DATA_DIR untouched, so the copied secret:* blobs remain
    decryptable and the user's PoE session/oauth survive the split.
    """
    done = conn.execute("SELECT value FROM user_meta WHERE key='split_done'").fetchone()
    if done and done[0] == "1":
        return None
    backup = DB_PATH.with_suffix(DB_PATH.suffix + ".premigration")
    if not DB_PATH.exists():
        if backup.exists():
            # The live file was renamed but split_done never landed (a crash between the rename
            # and the commit on an older build). Refuse to stamp "done" over a lift that never
            # happened — restore the backup by hand (mv it back to poe2arb.sqlite) and re-run.
            raise RuntimeError(
                f"legacy split: {backup.name} exists but the lift never committed; "
                f"restore it to {DB_PATH.name} and restart"
            )
        # Fresh install, no legacy DB — nothing to lift. Mark done so we don't re-check.
        conn.execute(
            "INSERT OR REPLACE INTO user_meta(key, value) VALUES('split_done','1')"
        )
        return None

    log.info("legacy split: lifting user rows out of %s", DB_PATH)
    legacy = sqlite3.connect(str(DB_PATH), timeout=30)
    legacy.row_factory = sqlite3.Row
    try:
        # capital — all rows are user-owned.
        try:
            rows = legacy.execute("SELECT currency, qty FROM capital").fetchall()
            for r in rows:
                conn.execute(
                    "INSERT INTO capital(currency, qty) VALUES(?, ?) "
                    "ON CONFLICT(currency) DO UPDATE SET qty=excluded.qty",
                    (r["currency"], r["qty"]),
                )
            log.info("legacy split: copied %d capital rows", len(rows))
        except sqlite3.OperationalError:
            pass  # legacy DB predates the capital table

        # kv — only the user keys; operational keys are disposable (come from the seed).
        try:
            rows = legacy.execute("SELECT key, value FROM kv").fetchall()
            n = 0
            for r in rows:
                if _is_user_kv(r["key"]):
                    conn.execute(
                        "INSERT INTO kv(key, value) VALUES(?, ?) "
                        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        (r["key"], r["value"]),
                    )
                    n += 1
            log.info("legacy split: copied %d user kv rows", n)
        except sqlite3.OperationalError:
            pass
    finally:
        legacy.close()

    conn.execute(
        "INSERT OR REPLACE INTO user_meta(key, value) VALUES('split_done','1')"
    )

    def _rename_legacy() -> None:
        # Runs only AFTER the lift is committed (the runner calls it post-commit): if the commit
        # fails or the process dies first, the legacy file is still in place and the next boot
        # simply lifts again. Keeps the file as a safety backup; moves the WAL/SHM sidecars too
        # so the .premigration copy is self-consistent.
        try:
            for suffix in ("", "-wal", "-shm"):
                src = DB_PATH.parent / (DB_PATH.name + suffix)
                if src.exists():
                    src.rename(backup.parent / (backup.name + suffix))
            log.info("legacy split: renamed %s -> %s", DB_PATH.name, backup.name)
        except OSError as exc:
            log.warning("legacy split: could not rename legacy DB (non-fatal): %s", exc)

    return _rename_legacy


def _m3_liq_floor(conn: sqlite3.Connection) -> None:
    """One-time: bake the per-step liquidity/volume minimums into filters saved before they
    existed (they'd otherwise keep overriding the newer defaults with 0). Idempotent on the
    `_liq_floor_v1` marker; after it the user is free to lower them and it sticks. This used
    to be a write-on-read shim inside settings.get_settings() — a getter must not write."""
    row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    if not row:
        return
    try:
        s = json.loads(row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(s, dict) or s.get("_liq_floor_v1"):
        return
    f = s.setdefault("filters", {})
    if isinstance(f, dict):
        f["min_liquidity_ref"] = max(f.get("min_liquidity_ref") or 0.0, 50.0)
        f["min_volume_ref_per_h"] = max(f.get("min_volume_ref_per_h") or 0.0, 100.0)
    s["_liq_floor_v1"] = True
    conn.execute("UPDATE kv SET value=? WHERE key='settings'", (json.dumps(s),))
    log.info("m3: baked liquidity/volume floors into saved filters")


def _m4_notifications(conn: sqlite3.Connection) -> None:
    """Fold the legacy `ping_sound` / `ping_volume` settings keys into the per-family
    `notifications` object (both families inherit the old sound switch; volume carries over),
    then drop the old keys. Idempotent: no-op once they are gone."""
    row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    if not row:
        return
    try:
        s = json.loads(row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(s, dict) or not ({"ping_sound", "ping_volume"} & set(s)):
        return
    n = s.setdefault("notifications", {})
    if "ping_sound" in s:
        on = bool(s.pop("ping_sound"))
        n.setdefault("live", {})["sound"] = on
        n.setdefault("signals", {})["sound"] = on
    if "ping_volume" in s:
        n["volume"] = s.pop("ping_volume")
    conn.execute("UPDATE kv SET value=? WHERE key='settings'", (json.dumps(s),))
    log.info("m4: folded ping_sound/ping_volume into settings.notifications")


def _m6_liq_floor_200(conn: sqlite3.Connection) -> None:
    """One-time (owner mandate 2026-09-17): raise the saved per-step liquidity floor to 200 ex.
    A new default never reaches a filter the user already saved (m3 baked 50 into every install),
    and liquidity decides whether a loop can be traded at all. Never lowers a higher floor;
    idempotent on `_liq_floor_v2`, after which the user's own choice sticks."""
    row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    if not row:
        return
    try:
        s = json.loads(row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(s, dict) or s.get("_liq_floor_v2"):
        return
    f = s.setdefault("filters", {})
    if isinstance(f, dict):
        f["min_liquidity_ref"] = max(f.get("min_liquidity_ref") or 0.0, 200.0)
    s["_liq_floor_v2"] = True
    conn.execute("UPDATE kv SET value=? WHERE key='settings'", (json.dumps(s),))
    log.info("m6: raised the saved liquidity floor to 200")


SALES_DDL = """
CREATE TABLE IF NOT EXISTS sales (
    item_id TEXT NOT NULL,
    time TEXT NOT NULL,
    league TEXT NOT NULL,
    price_amount REAL,
    price_currency TEXT,
    item_json TEXT NOT NULL,
    PRIMARY KEY (item_id, time)
);
CREATE INDEX IF NOT EXISTS sales_league_time ON sales(league, time DESC);
"""


def _m5_sales(conn: sqlite3.Connection) -> None:
    """The Sales ledger (trading roadmap batch 6): every Merchant History row the desktop shell fetched,
    upserted by (item_id, time), kept forever. Idempotent DDL."""
    conn.executescript(SALES_DDL)


def _m7_league_default(conn: sqlite3.Connection) -> None:
    """One-time (owner, 2026-10-02): free a saved "Standard" so the league reads as the youngest
    current one. Every settings save used to store the whole merged blob, so installs that never
    picked a league kept the old default, Standard, which has no league history (an empty Hold page,
    bug report FY0M4R). Who chose Standard on purpose can't be told apart; they pick it again once
    and it sticks (idempotent on `_league_default_v1`). Any other league is the user's choice: kept."""
    row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    if not row:
        return
    try:
        s = json.loads(row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(s, dict) or s.get("_league_default_v1"):
        return
    if s.get("league") == "Standard":
        del s["league"]
    s["_league_default_v1"] = True
    conn.execute("UPDATE kv SET value=? WHERE key='settings'", (json.dumps(s),))
    log.info("m7: league default freed")


def _m9_reset_hidden_knobs(conn: sqlite3.Connection) -> None:
    """One-time (code review, 2026-10-08): stable builds no longer show the recipe/digest switches, the gold-fee
    overrides or "Show at most" (beta and dev keep them: lib/tweaks.js). A user who had changed one would keep that
    state with nothing on screen to change it back, so those values return to the defaults once, the way m8 did for
    the presets. Everything else stays. Idempotent on `_hidden_knobs_reset_v1`."""
    from .arbpresets import HIDDEN_KNOB_DEFAULTS as d

    row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    if not row:
        return
    try:
        s = json.loads(row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(s, dict) or s.get("_hidden_knobs_reset_v1"):
        return
    s["allow_digest_edges"] = d["allow_digest_edges"]
    s["allow_recipe_edges"] = d["allow_recipe_edges"]
    s["gold_model"] = json.loads(json.dumps(d["gold_model"]))
    filters = cast(dict, s.get("filters")) if isinstance(s.get("filters"), dict) else {}
    s["filters"] = {**filters, "limit": d["limit"]}
    s["_hidden_knobs_reset_v1"] = True
    conn.execute("UPDATE kv SET value=? WHERE key='settings'", (json.dumps(s),))
    log.info("m9: hidden knobs reset to defaults")


def _m8_arbitrage_balanced(conn: sqlite3.Connection) -> None:
    """One-time (owner, 2026-10-05): every install's Arbitrage values become the Balanced preset. "Default will
    override people's current configs … by creating this new default we're improving the app, not changing a
    user's preferences." Start from, Show at most, the sort and the share of capital stay the user's (a preset
    never carries them). Idempotent on `_arb_balanced_v1`; afterwards the user's own edits stick."""
    from .arbpresets import ARBITRAGE_PRESETS

    row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    if not row:
        return
    try:
        s = json.loads(row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(s, dict) or s.get("_arb_balanced_v1"):
        return
    balanced = json.loads(
        json.dumps(ARBITRAGE_PRESETS[0]["values"])
    )  # a copy: never alias the constant
    saved_filters = (
        cast(dict, s.get("filters")) if isinstance(s.get("filters"), dict) else {}
    )
    s.update({k: v for k, v in balanced.items() if k != "filters"})
    s["filters"] = {**saved_filters, **balanced["filters"]}
    s["_arb_balanced_v1"] = True
    conn.execute("UPDATE kv SET value=? WHERE key='settings'", (json.dumps(s),))
    log.info("m8: arbitrage values replaced with the Balanced preset")


STASH_SNAPSHOTS_DDL = """
CREATE TABLE IF NOT EXISTS stash_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    league TEXT NOT NULL,
    at INTEGER NOT NULL,
    exalted REAL,
    chaos REAL,
    divine REAL,
    hinekoras_lock REAL,
    mirror REAL,
    snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS stash_snapshots_line ON stash_snapshots(
    league, at, id, exalted, chaos, divine, hinekoras_lock, mirror
);
CREATE INDEX IF NOT EXISTS stash_snapshots_at ON stash_snapshots(at);
"""


def _m10_stash_snapshots(conn: sqlite3.Connection) -> None:
    """Stash sync history snapshots (60-day TTL, exact counts + prices + 5-unit totals). Idempotent DDL."""
    conn.executescript(STASH_SNAPSHOTS_DDL)


def _m11_parse_dt(raw: Any) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else None


def _m11_reset_entry_capital(
    conn: sqlite3.Connection,
    league: str,
    covered: set[str],
    slots: dict[str, Any],
    stamps: dict[str, str],
    sync_dt: datetime | None,
    settled: dict[str, str],
    pc_clock_set: set[str],
) -> None:
    for cur in covered:
        slot_qty = float(slots.get(cur, 0.0) or 0.0)
        stamp_dt = _m11_parse_dt(stamps.get(cur))
        if stamp_dt is not None and sync_dt is not None and stamp_dt > sync_dt:
            # User explicitly recounted this row (including to 0 / deleted, or an absent managed
            # currency) after the last sync: keep their `capital` row intact and anchor
            # `settled[cur]` at max(max_sale_dt, stamp_dt) so nothing is rewound or double-counted.
            max_sale_row = conn.execute(
                "SELECT MAX(time) FROM sales "
                "WHERE league=? AND price_currency=? AND price_amount > 0",
                (league, cur),
            ).fetchone()
            max_sale_dt = _m11_parse_dt(max_sale_row[0]) if max_sale_row else None
            if max_sale_dt is not None and max_sale_dt > stamp_dt:
                settled[cur] = max_sale_dt.isoformat()
                pc_clock_set.discard(cur)
            else:
                settled[cur] = stamp_dt.isoformat()
                pc_clock_set.add(cur)
            continue
        if slot_qty > 0:
            conn.execute(
                "INSERT INTO capital(currency, qty) VALUES(?, ?) "
                "ON CONFLICT(currency) DO UPDATE SET qty = excluded.qty",
                (cur, slot_qty),
            )
        else:
            conn.execute("DELETE FROM capital WHERE currency=?", (cur,))


def _m11_migrate_entry(
    conn: sqlite3.Connection,
    league: str,
    entry: dict[str, Any],
    stamps: dict[str, str],
    began: datetime | None,
    *,
    reset_capital: bool,
) -> None:
    raw_slots = entry.get("slots")
    slots: dict[str, Any] = raw_slots if isinstance(raw_slots, dict) else {}
    raw_ms = entry.get("managed_since")
    ms: dict[str, Any] = raw_ms if isinstance(raw_ms, dict) else {}
    raw_tabs = entry.get("tabs")
    entry_tabs = (
        [str(t) for t in raw_tabs if str(t).strip()]
        if isinstance(raw_tabs, list)
        else []
    )
    if not entry_tabs and entry.get("tab_name"):
        entry_tabs = [str(entry["tab_name"])]
    # Stable 0.3.28 entries lacked `slot_tabs`; backfill from `tabs` so the first post-upgrade
    # live sync recognizes unchanged stacks as same-source instead of advancing `settled` to now.
    if (
        (not isinstance(entry.get("slot_tabs"), dict) or not entry.get("slot_tabs"))
        and slots
        and entry_tabs
    ):
        entry["slot_tabs"] = {str(cur): list(entry_tabs) for cur in slots}

    sync_dt = _m11_parse_dt(entry.get("synced_at"))
    raw_dt = entry.get("detached_tabs")
    detached_tabs: dict[str, list[str]] = (
        {
            str(k): [str(t) for t in v if str(t).strip()]
            for k, v in raw_dt.items()
            if isinstance(v, list)
        }
        if isinstance(raw_dt, dict)
        else {}
    )
    for raw_c in entry.get("detached") or ():
        cur = str(raw_c)
        if cur in slots or cur in detached_tabs:
            continue
        stamp_dt = _m11_parse_dt(stamps.get(cur))
        recounted = stamp_dt is not None and sync_dt is not None and stamp_dt > sync_dt
        if cur not in ms or recounted:
            detached_tabs[cur] = []

    covered = (set(map(str, slots)) | set(map(str, ms))) - set(detached_tabs)
    settled: dict[str, str] = {}
    pc_clock_set: set[str] = set()
    for cur in covered:
        cands = [
            dt
            for dt in (
                began,
                _m11_parse_dt(stamps.get(cur)),
                _m11_parse_dt(ms.get(cur)),
            )
            if dt is not None
        ]
        if not cands and sync_dt is not None:
            cands = [sync_dt]
        if cands:
            settled[cur] = max(cands).isoformat()
            pc_clock_set.add(cur)

    entry["detached_tabs"] = detached_tabs
    entry.pop("detached", None)
    entry["settled"] = settled
    entry.setdefault("slot_at", {})
    entry.setdefault("zero_tabs", {})

    if reset_capital:
        _m11_reset_entry_capital(
            conn, league, covered, slots, stamps, sync_dt, settled, pc_clock_set
        )
    # Migrated cutoffs came from PC-clock `capital_counted_at`/`managed_since`; mark so
    # `_site_cutoffs` and the first post-upgrade sync convert them by `skew_s` once observed.
    entry["settled_pc_clock"] = sorted(pc_clock_set)


def _m11_split_sales_pool(conn: sqlite3.Connection) -> None:
    """Split Vault/counted holdings (`capital`) from derived Merchant pending sales for synced rows.

    Heals untagged legacy `detached` entries covered by `managed_since` (one-time cleanup for
    v0.3.29-beta.1..3 ghosts unless recounted after last sync; `user.sqlite.bak-10` is written
    before this runs), strips baked-in sale credits from covered rows in `last_league` while
    preserving post-sync manual recounts, backfills `slot_tabs` for stable 0.3.28 profiles, and
    seeds `settled` cutoffs flagged for site-clock calibration on the first live sync. Idempotent
    on `_sales_pool_v1`.
    """
    sync_row = conn.execute(
        "SELECT value FROM kv WHERE key='currency_sync_state'"
    ).fetchone()
    if not sync_row:
        return
    try:
        state = json.loads(sync_row[0])
    except (ValueError, TypeError):
        return
    if not isinstance(state, dict) or state.get("_sales_pool_v1"):
        return

    stamps_row = conn.execute(
        "SELECT value FROM kv WHERE key='capital_counted_at'"
    ).fetchone()
    stamps: dict[str, str] = {}
    if stamps_row:
        try:
            raw_s = json.loads(stamps_row[0])
            if isinstance(raw_s, dict):
                stamps = {str(k): str(v) for k, v in raw_s.items() if v}
        except (ValueError, TypeError):
            stamps = {}

    began = _m11_parse_dt(stamps.get("*"))
    by_lg = state.get("by_league")
    last_league = state.get("last_league")
    if isinstance(by_lg, dict):
        for lg, entry in by_lg.items():
            if isinstance(entry, dict):
                _m11_migrate_entry(
                    conn,
                    str(lg),
                    entry,
                    stamps,
                    began,
                    reset_capital=(lg == last_league),
                )

    state["_sales_pool_v1"] = True
    conn.execute(
        "UPDATE kv SET value=? WHERE key='currency_sync_state'",
        (json.dumps(state),),
    )
    log.info("m11: split Vault counted holdings from derived Merchant sales pool")


USER_MIGRATIONS: list[
    tuple[int, str, Callable[[sqlite3.Connection], Callable[[], None] | None]]
] = [
    (1, "initial split from legacy poe2arb.sqlite", _m1_split_from_legacy),
    (2, "derive trading_workspace tree from flat watches", _m2_watches_to_workspace),
    (3, "bake liquidity/volume filter floors into pre-floor settings", _m3_liq_floor),
    (4, "fold ping_sound/ping_volume into settings.notifications", _m4_notifications),
    (5, "sales ledger table (Merchant History)", _m5_sales),
    (6, "raise the saved liquidity filter floor to 200", _m6_liq_floor_200),
    (
        7,
        "free a saved Standard league so the youngest league is the default",
        _m7_league_default,
    ),
    (
        8,
        "replace saved arbitrage values with the Balanced preset",
        _m8_arbitrage_balanced,
    ),
    (9, "reset the values stable builds no longer show", _m9_reset_hidden_knobs),
    (10, "stash sync history snapshots table", _m10_stash_snapshots),
    (
        11,
        "split Vault holdings from derived Merchant sales pool",
        _m11_split_sales_pool,
    ),
]
