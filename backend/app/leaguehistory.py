"""Cross-league inflation: how the current league's inflation tracks against past
leagues at the same league-age.

The currency-exchange digest is a forward cursor with limited retention, so it can't
give us past leagues' launch weeks. poe2scout (api.poe2scout.com) keeps full daily
history per league, priced in the league base (Exalted). We back that up into
`league_daily` and serve age-aligned, rebased indices.

The inflation proxy is Divine-in-Exalted: as a league ages, Exalted floods and Divine
costs more Exalted — the canonical "how inflated is this league" curve. Each league is
rebased to its own day-0 = 100 and plotted by day-of-league, so you can read
"Forbidden Rites at day 10 vs Dawn of the Hunt at day 10".
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import threading
import time
import urllib.parse
from collections.abc import Sequence
from string import Template
from typing import TypedDict

from starlette.concurrency import run_in_threadpool

from . import cache, db, devtelemetry, gateway, marketseries
from .threadwork import finish, finish_write

log = logging.getLogger(__name__)


def _slug(s):
    return re.sub(r"[^a-z0-9]+", "-", str(s).lower()).strip("-")


state = {"version": 0}
_batch_lock = threading.Lock()
_batch_depth = 0
_batch_dirty = False


def mark_dirty() -> None:
    """Record a `league_daily` write: bump `state['version']` immediately outside a batch,
    or defer to a single bump when the outermost `batch_writes()` exits."""
    global _batch_dirty
    with _batch_lock:
        if _batch_depth > 0:
            _batch_dirty = True
        else:
            state["version"] += 1


@contextlib.contextmanager
def batch_writes():
    """Coalesce `league_daily` writes into one `state['version']` bump when the batch finishes."""
    global _batch_depth, _batch_dirty
    with _batch_lock:
        _batch_depth += 1
    try:
        yield
    finally:
        with _batch_lock:
            _batch_depth -= 1
            if _batch_depth == 0 and _batch_dirty:
                _batch_dirty = False
                state["version"] += 1


_scout_cache: dict = {}


def scout_prices(league: str) -> dict[str, float]:
    """Latest poe2scout close (in Exalted) per currency for `league`, keyed by BOTH
    lowercased name and slug — so the board can price currencies the currency-exchange
    graph doesn't cover (e.g. Hinekora's Lock, omens). 5-min TTL cached."""
    return cache.memo(
        _scout_cache,
        league,
        300,
        lambda: _scout_prices(league),
        version=state["version"],
    )


def scout_lookup(table: dict, trade_id: str):
    """Look a registry trade id up in a poe2scout name/slug-keyed table (scout_prices /
    scout_history): by the registry's display name first, then by the id itself."""
    from .currencies import registry

    return table.get(str(registry.name(trade_id)).lower()) or table.get(
        str(trade_id).lower()
    )


def _scout_prices(league: str) -> dict[str, float]:
    out: dict[str, float] = {}
    try:
        with db.q() as c:
            rows = c.execute(
                """SELECT im.name, ld.close FROM league_daily ld
                   JOIN item_meta im ON im.item_id = ld.item_id
                   JOIN (SELECT item_id, MAX(day) md FROM league_daily WHERE league = ? GROUP BY item_id) mx
                     ON mx.item_id = ld.item_id AND mx.md = ld.day
                   WHERE ld.league = ?""",
                (league, league),
            ).fetchall()
        for name, close in rows:
            if close is None or not name:
                continue
            out[name.lower()] = close
            out[_slug(name)] = close
    except Exception as e:  # never let a price lookup break the board
        log.warning("scout_prices(%s) failed: %s", league, e)
    return out


_shist_cache: dict = {}


def scout_history(league: str, days: int = 60) -> dict[str, list]:
    """Per-currency daily price trend (Close, in Exalted) for `league` from poe2scout,
    keyed by lowercased name AND slug — so the board can draw a sparkline for currencies
    the GGG exchange digest doesn't cover (Hinekora's Lock, omens, …). Each value is a
    list of {t: epoch_seconds, v: close}, oldest→newest. 5-min TTL cached."""
    return cache.memo(
        _shist_cache,
        league,
        300,
        lambda: _scout_history(league, days),
        version=state["version"],
    )


def _scout_history(league: str, days: int) -> dict[str, list]:
    series: dict[str, list] = {}
    try:
        with db.q() as c:
            rows = c.execute(
                """SELECT im.name, ld.day, ld.close FROM league_daily ld
                   JOIN item_meta im ON im.item_id = ld.item_id
                   WHERE ld.league = ? AND ld.close IS NOT NULL
                   ORDER BY ld.day""",
                (league,),
            ).fetchall()
        for name, day, close in rows:
            if not name:
                continue
            try:
                t = marketseries.day_to_epoch(day)
            except (ValueError, TypeError):
                continue
            pt = {"t": t, "v": close}
            series.setdefault(name.lower(), []).append(pt)
            series.setdefault(_slug(name), []).append(pt)
    except Exception as e:
        log.warning("scout_history(%s) failed: %s", league, e)
    for k in series:
        series[k] = series[k][-days:]
    return series


_backfill_lock = asyncio.Lock()  # only one backfill crawl at a time (shared rate limit)

# Live backfill progress, surfaced to the UI so a cold start streams in visibly
# ("building your dashboard…") instead of showing a blank/stale board.
progress: dict = {
    "running": False,
    "phase": "idle",
    "league": None,
    "league_done": 0,
    "league_total": 0,
    "leagues_done": 0,
    "leagues_total": 0,
    "started": None,
    "updated": None,
    "last": None,
}


BASE = "https://api.poe2scout.com/poe2"
# Item ids are global across leagues (poe2scout), priced in the league base (Exalted).
# Mirror and Hinekora are the hardest inflation anchors; Divine is the densest and
# the default. (Hinekora has no Dawn-of-the-Hunt data — it's a newer currency.)
ITEMS = {a.item_id: a.name for a in marketseries.ANCHORS.values()}
DEFAULT_ITEM = marketseries.ANCHORS["divine"].item_id
MIRROR_ITEM = marketseries.ANCHORS[
    "mirror"
].item_id  # numeraire for the economy market cap

# Hold leaderboard tracks EVERY currency category poe2scout exposes (discovered live
# from /Items/Categories). Items below the price floor are dust and skipped so the
# commodity tails (e.g. 140+ cheap runes) don't drown the board. This fallback list
# is only used if the category-discovery call fails.
CATEGORIES = [
    "currency",
    "ritual",
    "essences",
    "fragments",
    "delirium",
    "breach",
    "uncutgems",
    "abyss",
    "ultimatum",
    "expedition",
    "verisium",
    "runes",
    "lineagesupportgems",
    "idol",
    "vaultkeys",
    "incursion",
    "vaal",
]
PRICE_FLOOR_EX = 5.0
# Softcore challenge/event leagues worth comparing (skip HC/SSF variants, private leagues, and permanent realms: Standard, Hardcore, Early Access).
_EARLY_ACCESS_RE = re.compile(r"\bearly access\b", re.IGNORECASE)
_MODE = r"(?:hc|hardcore|ssf|solo self-found)"
_SKIP_MODE_RE = re.compile(rf"\b{_MODE}\b", re.IGNORECASE)
_EDGE_MODE_RE = re.compile(rf"^{_MODE}(?:\s+(?!\()|$)|\s+{_MODE}$", re.IGNORECASE)
_TRAILING_PAREN_RE = re.compile(r"(?:\s+\([^)]*\))+$")
REFRESH_S = (
    12 * 3600
)  # re-pull current leagues at most twice a day; past leagues are final


def base_league_name(name: str) -> str:
    """Strip leading/trailing HC, Hardcore, SSF, and Solo Self-Found mode modifiers iteratively,
    preserving the original casing of the remaining text."""
    core = (name or "").strip()
    while core:
        stripped = _EDGE_MODE_RE.sub("", core).strip()
        if stripped == core:
            break
        core = stripped
    return core


def is_private_league(name: str) -> bool:
    """True for GGG private leagues, whose names carry a `(PL…)` suffix."""
    return "(pl" in (name or "").strip().lower()


def is_permanent_league(name: str) -> bool:
    """True for non-challenge permanent realms (Standard, Hardcore, Early Access variants)."""
    low = (name or "").strip().lower()
    if not low or is_private_league(low):
        return False
    if _EARLY_ACCESS_RE.search(low):
        return True
    core = base_league_name(_TRAILING_PAREN_RE.sub("", low))
    return not core or core == "standard"


def is_skipped_league(name: str) -> bool:
    """True for permanent, private, Hardcore, or SSF realms that should not be tracked as softcore challenge leagues."""
    low = (name or "").strip().lower()
    if not low:
        return True
    return (
        is_private_league(low)
        or is_permanent_league(low)
        or bool(_SKIP_MODE_RE.search(low))
    )


async def _get(path: str):
    # Every fetch is a heartbeat for the orb's stall rule: between leagues the crawl only fetches
    # item universes, and a league with nothing to do ticks no items.
    progress["updated"] = time.time()
    r = await gateway.request(
        "GET",
        f"{BASE}{path}",
        policy="poe2scout",
        headers={"Accept": "application/json"},
    )
    progress["updated"] = time.time()
    r.raise_for_status()
    return r.json()


async def _leagues() -> list[dict]:
    data = await _get("/Leagues")
    rows = (
        data if isinstance(data, list) else data.get("items", data.get("Leagues", []))
    )
    return [
        league_row
        for league_row in rows
        if not is_skipped_league(league_row.get("Value", ""))
    ]


def _has_history() -> bool:
    """Whether the install holds any league history (a first build vs a routine refresh)."""
    with db.q() as c:
        return c.execute("SELECT 1 FROM league_daily LIMIT 1").fetchone() is not None


def _stored_counts() -> dict[tuple[str, int], int]:
    """One grouped read of stored day-counts per (league, item) — avoids a COUNT(*)
    probe per item during backfill."""
    with db.q() as c:
        rows = c.execute(
            "SELECT league, item_id, COUNT(*) n FROM league_daily GROUP BY league, item_id"
        ).fetchall()
    return {(r["league"], r["item_id"]): r["n"] for r in rows}


async def _category_apiids(league: str) -> list[str]:
    """Every currency category poe2scout exposes for a league (live discovery);
    falls back to the static CATEGORIES list if the call fails."""
    try:
        data = await _get(f"/Leagues/{urllib.parse.quote(league)}/Items/Categories")
        cats = [
            c.get("ApiId") for c in data.get("CurrencyCategories", []) if c.get("ApiId")
        ]
        return cats or CATEGORIES
    except Exception as exc:
        log.warning("poe2scout categories %s failed: %s", league, exc)
        return CATEGORIES


async def category_items(league: str, cat: str) -> list[dict]:
    """Every item poe2scout lists in one category, following `Pages` (the largest category held
    142 items in Forbidden Rites; one page is 250, but a bigger one must not lose its tail). Raises
    if any page fails, so a caller never mistakes a partial listing for the whole."""
    enc, items, page = urllib.parse.quote(league), [], 1
    while True:
        data = await _get(
            f"/Leagues/{enc}/Currencies/ByCategory?category={cat}&perPage=250&page={page}"
        )
        items += data.get("Items", [])
        if page >= int(data.get("Pages") or 1):
            return items
        page += 1


def _store_item_metadata(meta: list[tuple[int, str, str]]) -> None:
    with db.tx() as c:
        c.executemany(
            "INSERT OR REPLACE INTO item_meta(item_id, name, category) VALUES (?,?,?)",
            meta,
        )


def _store_universe(
    meta: list[tuple[int, str, str]], bridge: dict[str, str]
) -> tuple[dict, dict] | None:
    if meta:
        _store_item_metadata(meta)
    if bridge:
        return _merge_meta_bridge(bridge)
    return None


async def _commit_universe(
    meta: list[tuple[int, str, str]], bridge: dict[str, str]
) -> None:
    updated = await run_in_threadpool(_store_universe, meta, bridge)
    if updated is not None:
        _apply_meta_bridge(updated)


async def _universe(league: str) -> set[int]:
    """Item ids to track for a league: the named anchors plus everything in EVERY
    currency category above the price floor. Also upserts item_meta (name, category)
    — global ids, so any league's crawl fills the map."""
    ids = set(ITEMS)
    meta = []
    bridge_new: dict[str, str] = {}  # GGG BaseItemTypeId -> trade ApiId (authoritative)
    for cat in await _category_apiids(league):
        try:
            listed = await category_items(league, cat)
        except Exception as exc:
            log.warning("poe2scout category %s/%s failed: %s", league, cat, exc)
            continue
        for x in listed:
            iid = x.get("ItemId")
            if not iid:
                continue
            meta.append((iid, x.get("Text") or str(iid), cat))
            # poe2scout hands us the exact GGG metadata id (BaseItemTypeId) next to the trade
            # ApiId — the authoritative bridge the digest needs to key markets by trade id.
            bt, api = x.get("BaseItemTypeId"), x.get("ApiId")
            if bt and api:
                bridge_new[bt] = api
            if iid in ITEMS or (x.get("CurrentPrice") or 0) >= PRICE_FLOOR_EX:
                ids.add(iid)
    if meta or bridge_new:
        await finish(_commit_universe(meta, bridge_new))
    return ids


def _merge_meta_bridge(new: dict[str, str]) -> tuple[dict, dict] | None:
    """Merge freshly-crawled metadata→trade mappings into the authoritative bridge kv (`meta_bridge`,
    operational → ships in the market snapshot per db-maintenance.md), then refresh the registry and
    drop graph caches so newly-mapped currencies enter the exchange graph immediately."""
    changed = 0

    def apply(cur):
        nonlocal changed
        cur = dict(cur or {})
        changed = sum(1 for bt, api in new.items() if cur.get(bt) != api)
        cur.update(new)
        return cur

    cur = db.kv_update("meta_bridge", apply, {})
    from .currencies import registry

    bridge = registry._read_bridge() if changed else None
    log.info(
        "meta_bridge: %d total mappings (%d new/changed this pass)", len(cur), changed
    )
    return bridge


def _apply_meta_bridge(bridge: tuple[dict, dict]) -> None:
    from . import arbitrage
    from .currencies import registry

    registry._apply_bridge(*bridge)
    arbitrage.invalidate_caches()
    arbitrage.invalidate_economy_caches()


_DELETE_WITHDRAWN_DAYS = Template(
    "DELETE FROM league_daily WHERE league=? AND item_id=? AND day BETWEEN ? AND ? "
    "AND day NOT IN ($days)"
)


def _store_item_history(
    name: str, item_id: int, current: bool, data: dict, rows: list
) -> None:
    if rows:
        with db.tx() as c:
            if current:
                days = [r[2] for r in rows]
                c.execute(
                    db.sql_with_lists(_DELETE_WITHDRAWN_DAYS, days=len(days)),
                    (name, item_id, min(days), max(days), *days),
                )
            c.executemany(
                "INSERT OR REPLACE INTO league_daily VALUES (?,?,?,?,?,?)", rows
            )
        mark_dirty()
    db.kv_set(f"lh_fetch:{name}:{item_id}", time.time())
    # A past league with no more pages is fully captured, rows or none: mark it final (an item
    # poe2scout has no history for would otherwise be refetched every crawl).
    if not current and not data.get("HasMore"):
        db.kv_set(f"lh_complete:{name}:{item_id}", True)


async def fetch_item(name: str, item_id: int, current: bool) -> int:
    """Pull one item's daily history into league_daily and stamp it. Returns the rows stored; raises
    on a failed request (nothing is stamped then). For a league still running, a stored day inside
    the returned span that poe2scout no longer reports is removed, so a withdrawn row cannot ship."""
    data = await _get(
        f"/Leagues/{urllib.parse.quote(name)}/Items/{item_id}/DailyStatsHistory?dayCount=500"
    )
    rows = [
        (name, item_id, s["Time"], s.get("Close"), s.get("Average"), s.get("Volume"))
        for s in data.get("DailyStats", [])
        if s.get("Time")
    ]
    await finish_write(_store_item_history, name, item_id, current, data, rows)
    return len(rows)


# A seed is cut when the server exports it, but the day its server verifies trails the export: a day
# is final only after it ends, and the server's poll then has to see it final for most items.
SEED_LAG_S = 2 * 86400


def seed_edge(seed_at: int | None, seed_day: str | None) -> str | None:
    """The last day of a current league's history the market seed this install holds owes: the day
    its server verified for the league, or at least the last day already final when it was cut
    (`seed_at`, the export's epoch). None when no seed landed: then everything is owed."""
    if seed_at is None:
        return None
    return max(
        time.strftime("%Y-%m-%d", time.gmtime(seed_at - SEED_LAG_S)), seed_day or ""
    )


def crawl_verdict(
    current: bool,
    items: int,
    fetched: int,
    stored_hits: int,
    was_current: bool = False,
    *,
    empty: int = 0,
    seed_at: int | None = None,
    seed_day: str | None = None,
    lacked_since: Sequence[str] = (),
) -> str | None:
    """Was this league's crawl a full-sync fallback? A past league is fetched once and then marked
    complete, so refetching a tenth of it means the marks were missing, unless the league was
    current on the previous crawl: it just ended, and its final pass over every item is by design
    (a current league is never marked complete).

    A current league refreshes wholesale every 12h by design; that is a fallback only when the client
    held (almost) none of the history poe2scout returned (`empty` fetches returned nothing) and the
    seed owed it: `lacked_since` holds the first day of each item the client had no history for, and
    the seed owes an item whose history began by its `seed_edge`. A league that began after the seed
    is crawled from scratch on every install of that build; that is no fallback."""
    if not items:
        return None
    if not current and was_current:
        return None
    if not current:
        return "league-full-crawl" if fetched >= 0.1 * items else None
    if fetched - empty < 0.5 * items or stored_hits >= 0.5 * items:
        return None
    edge = seed_edge(seed_at, seed_day)
    if edge is not None and sum(1 for d in lacked_since if d <= edge) < 0.5 * items:
        return None
    return "league-full-crawl"


def _seed_facts(name: str) -> tuple[int | None, str | None, dict[int, str]]:
    """What the market seed this install holds owes a current league: when it was cut
    (snapshot_version, the export's epoch; None when no seed landed), the day its server verified
    (kv seed_cut:<league>), and each item's first day of the league's history on hand now."""
    seed_at = db._read_snapshot_version(db.MARKET_DB_PATH)
    seed_day = (db.kv_get(f"seed_cut:{name}") or {}).get("day")
    with db.q() as c:
        first = c.execute(
            "SELECT item_id, MIN(day) FROM league_daily WHERE league=? GROUP BY item_id",
            (name,),
        ).fetchall()
    return seed_at if seed_at > 0 else None, seed_day, {r[0]: r[1] for r in first}


def _marks(name: str) -> tuple[set, dict]:
    """One read of a league's crawl bookkeeping: the items marked complete, and when each was
    last fetched (kv_ops; one query each instead of two per item)."""
    with db.q() as c:
        rows = c.execute(
            "SELECT key, value FROM kv_ops WHERE key LIKE ? OR key LIKE ?",
            (f"lh_complete:{name}:%", f"lh_fetch:{name}:%"),
        ).fetchall()
    complete, fetched_at = set(), {}
    for r in rows:
        kind, _, item = r["key"].split(":", 2)
        try:
            item_id, value = int(item), json.loads(r["value"])
        except (ValueError, TypeError):
            continue
        if kind == "lh_complete" and value:
            complete.add(item_id)
        elif kind == "lh_fetch":
            fetched_at[item_id] = float(value or 0)
    return complete, fetched_at


def plan_league(
    item_ids,
    current: bool,
    force: bool,
    stored: set,
    complete: set,
    fetched_at: dict,
    now: float,
) -> tuple[list, dict]:
    """Which of a league's items this crawl fetches, in order, and why the rest are skipped. A
    past league's item marked complete is final; a current league's stored item fetched within
    REFRESH_S is fresh. `force` fetches everything. The orb counts the fetch list only."""
    todo, tally = [], {"complete": 0, "fresh": 0}
    for item_id in item_ids:
        if not force and not current and item_id in complete:
            tally["complete"] += 1
        elif (
            not force
            and current
            and item_id in stored
            and now - fetched_at.get(item_id, 0) < REFRESH_S
        ):
            tally["fresh"] += 1
        else:
            todo.append(item_id)
    return todo, tally


class CrawlResult(TypedDict, total=False):
    skipped: str
    error: str
    fetched: dict[str, int]
    leagues: int
    attempted: int
    errors: int


def _record_current_leagues(leagues: list[dict]) -> set[str]:
    was_current = set(
        db.kv_get("lh_current", []) or []
    )  # the previous crawl's: a league that just ended
    db.kv_set(
        "lh_current",
        [
            league_row["Value"]
            for league_row in leagues
            if league_row.get("IsCurrent") and league_row.get("Value")
        ],
    )
    return was_current


def _start_crawl(leagues: list[dict]) -> tuple[set[str], dict]:
    was_current = _record_current_leagues(leagues)
    return was_current, _stored_counts()


async def backfill(force: bool = False, full: bool = True) -> CrawlResult:
    """Pull daily history for the target leagues × items into league_daily. Past
    leagues are fetched once; current leagues refresh on a 12h cadence.

    full=True fetches every currency item (needed for the economy market cap);
    full=False fetches only the named anchors (fast — used on a cold cross() call).

    Only one crawl runs at a time (they share the poe2scout rate limit); overlapping
    callers return immediately rather than queueing for minutes."""
    if _backfill_lock.locked() and not force:
        return {"skipped": "backfill already running"}
    async with _backfill_lock:
        fetched, attempted, errors = {}, 0, 0
        building = not await run_in_threadpool(_has_history)
        # `building`: the install holds no history yet (a first build, not a refresh) — the header
        # says "Building your dashboard" only then.
        progress.update(
            {
                "running": True,
                "phase": "leagues",
                "building": building,
                "started": time.time(),
                "updated": time.time(),
                "league": None,
                "last": None,
                "league_done": 0,
                "league_total": 0,
                "leagues_done": 0,
                "leagues_total": 0,
            }
        )
        try:
            leagues = await _leagues()
        except Exception as exc:
            progress.update(
                {"running": False, "phase": "error", "updated": time.time()}
            )
            log.warning("poe2scout leagues fetch failed: %s", exc)
            return {"error": str(exc)}
        progress["leagues_total"] = len(leagues)
        was_current, stored = await finish_write(_start_crawl, leagues)
        with batch_writes():
            for li, lg in enumerate(leagues):
                name, current = lg.get("Value"), bool(lg.get("IsCurrent"))
                if not name:
                    continue
                item_ids = set(ITEMS)
                if full:
                    try:
                        item_ids = await _universe(name)
                    except Exception as exc:
                        log.warning("poe2scout universe %s failed: %s", name, exc)
                complete, fetched_at = await run_in_threadpool(_marks, name)
                have = {i for (lg, i) in stored if lg == name}
                if current and full:
                    # Sticky: an item this league already holds history for keeps being crawled after its
                    # spot price dips under the floor, so its series never silently stops. The floor only
                    # decides which new items join.
                    item_ids |= have
                todo, tally = plan_league(
                    item_ids, current, force, have, complete, fetched_at, time.time()
                )
                tally.update({"fetched": 0, "errors": 0, "empty": 0})
                progress.update(
                    {
                        "league": name,
                        "league_total": len(todo),
                        "league_done": 0,
                        "leagues_done": li,
                        "phase": "crawling",
                        "updated": time.time(),
                    }
                )
                t0 = time.time()
                for item_id in todo:
                    progress["league_done"] += 1
                    progress["updated"] = time.time()
                    attempted += 1
                    try:
                        n = await fetch_item(name, item_id, current)
                        tally["fetched"] += 1
                    except Exception as exc:
                        tally["errors"] += 1
                        errors += 1
                        log.warning(
                            "poe2scout history %s/%s failed: %s", name, item_id, exc
                        )
                        continue
                    if n:
                        fetched[f"{name}/{item_id}"] = n
                        mark_dirty()
                    else:
                        tally["empty"] += 1
                # Beta telemetry: why this league did or did not crawl (counts only), what the seed
                # could carry for it, and whether the crawl was a full-sync fallback (a T0 blocker).
                seed_at, seed_day, first_days = (
                    await run_in_threadpool(_seed_facts, name)
                    if current
                    else (None, None, {})
                )
                stored_hits = sum(1 for i in item_ids if stored.get((name, i)))
                lacked_since = [
                    d
                    for i, d in first_days.items()
                    if i in item_ids and not stored.get((name, i))
                ]
                facts = (
                    f" seed_at={seed_at} seed_day={seed_day} lacked={len(lacked_since)}"
                    if current
                    else ""
                )
                devtelemetry.tlog(
                    "lh",
                    f"league={name!r} current={current} was_current={name in was_current} items={len(item_ids)} complete={tally['complete']} fresh={tally['fresh']} fetched={tally['fetched']} empty={tally['empty']} errors={tally['errors']} s={time.time() - t0:.0f}"
                    + facts,
                )
                verdict = crawl_verdict(
                    current,
                    len(item_ids),
                    tally["fetched"],
                    stored_hits,
                    was_current=name in was_current,
                    empty=tally["empty"],
                    seed_at=seed_at,
                    seed_day=seed_day,
                    lacked_since=lacked_since,
                )
                if verdict and not force:
                    devtelemetry.t0(
                        verdict,
                        f"league={name!r} current={current} items={len(item_ids)} fetched={tally['fetched']} empty={tally['empty']} stored={stored_hits} complete_marks={tally['complete']}"
                        + facts,
                    )
        progress.update(
            {
                "running": False,
                "phase": "done",
                "updated": time.time(),
                "leagues_done": len(leagues),
            }
        )
        return {
            "fetched": fetched,
            "leagues": len(leagues),
            "attempted": attempted,
            "errors": errors,
        }


# cross()/marketcap() only change on the 12h backfill; cache their aggregation
# (versioned via state["version"]).
_cache: dict[str, dict] = {}
_CACHE_TTL_S = 600


def _cached(key: str, build):
    return cache.memo(_cache, key, _CACHE_TTL_S, build, version=state["version"])


def _finalize(leagues: list[dict]) -> list[dict]:
    leagues.sort(key=lambda x: (not x["current"], -x["days"]))
    return leagues


def cross(item_id: int = DEFAULT_ITEM) -> dict:
    """Age-aligned, rebased indices per league for one item (default Divine). age =
    real days since each league's first captured day; index = 100 × close / day0_close."""
    if item_id not in ITEMS:
        item_id = DEFAULT_ITEM

    def build():
        with db.q() as c:
            rows = marketseries.item_rows(c, item_id)
        by_league: dict[str, list] = {}
        for r in rows:
            by_league.setdefault(r[0], []).append((r[1], r[2]))
        current = set(db.kv_get(marketseries.CURRENT_LEAGUES_KEY, []))
        leagues = []
        for name, series in by_league.items():
            series.sort()
            day0, base = series[0][0], series[0][1]
            if not base:
                continue
            pts = [
                {
                    "age": marketseries.league_age(d, day0),
                    "day": d,
                    "index": round(100.0 * cl / base, 2),
                }
                for d, cl in series
            ]
            leagues.append(
                {
                    "league": name,
                    "days": pts[-1]["age"] + 1,
                    "points": pts,
                    "final_index": pts[-1]["index"],
                    "current": name in current,
                }
            )
        return {
            "item_id": item_id,
            "item_name": ITEMS[item_id],
            "leagues": _finalize(leagues),
            "items": [{"id": k, "name": v} for k, v in ITEMS.items()],
        }

    return _cached(f"cross:{item_id}", build)


def marketcap() -> dict:
    """Economy size per league, in Mirrors: the total value TRADED per day across all
    currencies (Σ volume × price, in Exalted) converted to Mirrors via that day's
    Mirror price. This is traded throughput (GDP-like), not a supply-based cap — total
    minted supply isn't observable. Age-aligned per league, plus a cumulative total."""

    def build():
        with db.q() as c:
            rows = marketseries.read_rows(c)  # close>0, ORDER BY league, day
        # per league: {day: total_exalted_traded}, and {day: mirror_price}
        traded: dict[str, dict[str, float]] = {}
        mirror: dict[str, dict[str, float]] = {}
        for lg, item_id, day, close, volume in rows:
            if not volume or volume <= 0:
                continue
            traded.setdefault(lg, {}).setdefault(day, 0.0)
            traded[lg][day] += close * volume
            if item_id == MIRROR_ITEM:
                mirror.setdefault(lg, {})[day] = close
        current = set(db.kv_get(marketseries.CURRENT_LEAGUES_KEY, []))
        leagues = []
        for name, by_day in traded.items():
            days = sorted(by_day)
            day0, mp, last_price = days[0], mirror.get(name, {}), None
            pts, cum = [], 0.0
            for d in days:
                price = mp.get(d) or last_price  # carry the last Mirror price over gaps
                last_price = price or last_price
                if not price:
                    continue  # no Mirror price yet → skip early days
                val = by_day[d] / price  # traded value that day, in Mirrors
                cum += val
                pts.append(
                    {
                        "age": marketseries.league_age(d, day0),
                        "day": d,
                        "mirrors": round(val, 2),
                        "cum": round(cum, 2),
                    }
                )
            if not pts:
                continue
            leagues.append(
                {
                    "league": name,
                    "days": pts[-1]["age"] + 1,
                    "points": pts,
                    "total_mirrors": round(cum, 2),
                    "latest_mirrors": pts[-1]["mirrors"],
                    "current": name in current,
                }
            )
        return {"unit": "Mirror of Kalandra", "leagues": _finalize(leagues)}

    return _cached("marketcap", build)
