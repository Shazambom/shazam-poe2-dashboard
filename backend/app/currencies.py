"""Currency registry.

Two id spaces exist:
  * trade ids  — short strings used by the trade site / exchange API ("chaos", "divine").
  * metadata ids — GGG item paths used by the hourly digest
    ("Metadata/Items/Currency/CurrencyRerollRare").

Metadata ids are linked to trade ids in this precedence (low → high):
  1. seed override file (`data/currency_map.json`) — a small offline fallback.
  2. the catalog (`meta_catalog` in kv_ops, `catalog.py`) — the game's item table joined to the trade
     site's list by exact name on shazam; names the exchange items the bridge doesn't list, and
     gives the game's name and icon to any item the trade site's list lacks (under the bridge's id
     when the bridge maps it).
  3. **poe2scout bridge** (`meta_bridge` in kv_ops) — AUTHORITATIVE. poe2scout returns
     each currency's GGG `BaseItemTypeId` alongside its trade `ApiId`, giving an exact
     metadata→trade map; the crawl persists it. This is the real source of truth.
  4. user overrides (`meta_overrides` kv) — an explicit human mapping wins over everything.
  5. fallback heuristic (icon-filename-stem / tiered suffix) — only for ids none of the
     above cover (e.g. league-mechanic items poe2scout doesn't list). Anything still
     unmatched is kept in `unmapped_meta` and logged so gaps are visible, never silent.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
from dataclasses import dataclass, field

from starlette.concurrency import run_in_threadpool

from . import db, devtelemetry, gateway, marketseries
from .config import SEED_DIR, TRADE_STATIC_URL

log = logging.getLogger(__name__)

STATIC_CACHE_KEY = (
    "trade_static_cache"  # operational kv: the last good /data/static (names + icons)
)


def static_entries(static: dict | None):
    """(group, entry) for every item of the trade site's list. An entry with the id "sep" is one of
    the list's sub-headings, not an item."""
    for g in (static or {}).get("result", []):
        for e in g.get("entries", []):
            if e.get("id") and e["id"] != "sep":
                yield g, e


def cacheable(static: dict) -> dict:
    """The trade site's list as `trade_static_cache` keeps it: items only, the fields the app reads."""
    groups: dict[int, dict] = {}
    for g, e in static_entries(static):
        group = groups.setdefault(
            id(g), {"id": g.get("id"), "label": g.get("label"), "entries": []}
        )
        group["entries"].append({k: e[k] for k in ("id", "text", "image") if e.get(k)})
    return {"result": list(groups.values())}


@dataclass
class Currency:
    id: str  # trade id
    name: str
    icon: str | None = None
    category: str | None = None
    metadata_ids: list[str] = field(default_factory=list)


class Registry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.version = 0
        self.by_id: dict[str, Currency] = {}
        self.meta_to_trade: dict[str, str] = {}
        self.unmapped_meta: set[str] = set()
        self.loaded_at: float | None = None
        self._cache_applied = False
        self._static_ids: set[str] = set()  # the ids the trade site's latest list names
        self._seed_overrides: dict[
            str, str
        ] = {}  # currency_map.json (offline fallback)
        self._bridge: dict[str, str] = {}  # kv meta_bridge (poe2scout, authoritative)
        self._user_overrides: dict[str, str] = {}  # kv meta_overrides (human, highest)
        self._catalog: dict[
            str, dict
        ] = {}  # kv meta_catalog (the game's item table, pipeline-built)
        self._load_seed()
        self.load_bridge()  # db is booted at import; safe to read kv

    # ---------------------------------------------------------------- seed
    def _load_seed(self) -> None:
        path = SEED_DIR / "currency_map.json"
        data = json.loads(path.read_text()) if path.exists() else None
        user_overrides = db.kv_get("meta_overrides", {}) or {}
        with self._lock:
            if data:
                self._seed_overrides = data.get("meta_to_trade", {})
                for tid, entry in data.get("currencies", {}).items():
                    self.by_id[tid] = Currency(
                        id=tid,
                        name=entry.get("name", tid),
                        icon=entry.get("icon"),
                        category=entry.get("category"),
                    )
            self._user_overrides = user_overrides

    def load_bridge(self) -> None:
        """(Re)load the authoritative poe2scout metadata→trade bridge from kv_ops (written by
        the crawl, shipped in the market snapshot) and rebuild all links. Call after a crawl."""
        self._apply_bridge(*self._read_bridge())

    @staticmethod
    def _read_bridge() -> tuple[dict, dict]:
        return db.kv_get("meta_bridge", {}) or {}, db.kv_get("meta_catalog", {}) or {}

    def _apply_bridge(self, bridge: dict, catalog: dict) -> None:
        with self._lock:
            self._bridge, self._catalog = bridge, catalog
            self._rebuild_links()

    # -------------------------------------------------------------- static
    def load_static_cache(self) -> bool:
        """Synchronously apply the cached /data/static (from kv_ops / market seed) at boot so
        startup never blocks on pathofexile.com while icons are immediately available."""
        with self._lock:
            if self.loaded_at or self._cache_applied:
                return True
        return self._apply_static_cache(self._read_static_cache())

    @staticmethod
    def _read_static_cache() -> dict | None:
        return db.kv_get(STATIC_CACHE_KEY)

    def _apply_static_cache(self, cached: dict | None) -> bool:
        with self._lock:
            if self.loaded_at or self._cache_applied:
                return True
            if not cached:
                return False
            self._apply_static(cached)
            self._cache_applied = True
            return True

    async def load_static(self) -> bool:
        """Fetch /api/trade2/data/static and merge into the registry. Names and ICONS come only
        from here, so one failed fetch at boot must not mean a text-only app: the last good copy
        is kept in kv_ops (`trade_static_cache`, also rides the market snapshot) and applied when
        the fetch fails; `keep_static_fresh` retries in the background. True = fetched live."""
        try:
            r = await gateway.request("GET", TRADE_STATIC_URL, policy="trade")
            r.raise_for_status()
            data = r.json()
            if next(static_entries(data), None) is None:
                raise ValueError("empty static payload")
        except (
            Exception
        ) as exc:  # network is optional; the cached copy (or the seed) still works
            log.warning("could not load trade static data: %s", exc)
            applied = False
            with self._lock:
                needs_cache = not self.loaded_at
                already_applied = self._cache_applied
            if needs_cache:
                applied = already_applied or self._apply_static_cache(
                    await run_in_threadpool(self._read_static_cache)
                )
            devtelemetry.tlog(
                "static",
                f"fetch failed ({type(exc).__name__}: {str(exc)[:160]}); "
                f"cache={'applied' if applied else 'none' if not self.loaded_at else 'n/a'}",
            )
            return False
        with self._lock:
            self._apply_static(data)
            self.loaded_at = time.time()
            count = len(self.by_id)
        await run_in_threadpool(db.kv_set, STATIC_CACHE_KEY, cacheable(data))
        log.info("registry loaded %d trade currencies", count)
        return True

    def _apply_static(self, data: dict) -> None:
        with self._lock:
            # Copy-on-write: other modules iterate `by_id` from worker threads without the lock, so a
            # rebuild publishes a new dict instead of changing the one they may be iterating.
            by_id = dict(self.by_id)
            listed = set()
            for group, entry in static_entries(data):
                tid = entry["id"]
                old = by_id.get(tid)
                by_id[tid] = Currency(
                    id=tid,
                    name=entry.get("text", old.name if old else tid),
                    icon=entry.get("image") or (old.icon if old else None),
                    category=(old.category if old else None)
                    or group.get("label")
                    or group.get("id"),
                    metadata_ids=list(old.metadata_ids) if old else [],
                )
                listed.add(tid)
            self.by_id, self._static_ids = by_id, listed
            self.version += 1
            self._rebuild_links()

    async def keep_static_fresh(self) -> None:
        """Fetch live /data/static in the background immediately at boot, then retry on failure (30 s, doubling to 10 min)."""
        delay = 30.0
        retried = False
        while not self.loaded_at:
            if await self.load_static():
                if retried:
                    devtelemetry.tlog("static", "recovered on retry")
                break
            retried = True
            await asyncio.sleep(delay)
            delay = min(delay * 2, 600.0)

    def _rebuild_links(self) -> None:
        """Rebuild meta→trade links from all sources in precedence order (later wins):
        seed file < catalog < poe2scout bridge < user overrides. Clears learned/heuristic links and the
        negative cache so a freshly-loaded bridge re-evaluates previously-unmapped ids."""
        with self._lock:
            self.meta_to_trade.clear()
            self.unmapped_meta.clear()
            self._stems_n = -1  # icon URLs may have updated on existing IDs; rebuild stem index on next lookup
            # The catalog names what the others don't: an id a user maps is theirs, and so is the
            # bridge's (the catalog may only name an item under the id the bridge gave it).
            catalog = {
                m: e
                for m, e in self._catalog.items()
                if isinstance(e, dict)
                and e.get("id")
                and self._bridge.get(m, e["id"]) == e["id"]
                and m not in self._user_overrides
            }
            by_id = dict(self.by_id)  # copy-on-write, as in _apply_static
            for e in catalog.values():
                # Not on the trade site: the game's own name/icon.
                if e.get("name") and e["id"] not in self._static_ids:
                    old = by_id.get(e["id"])
                    by_id[e["id"]] = Currency(
                        id=e["id"],
                        name=e["name"],
                        icon=e.get("icon"),
                        category=e.get("category"),
                        metadata_ids=list(old.metadata_ids) if old else [],
                    )
            self.by_id = by_id
            for source in (
                self._seed_overrides,
                {m: e["id"] for m, e in catalog.items()},
                self._bridge,
                self._user_overrides,
            ):
                for meta, tid in source.items():
                    self._link(meta, tid)
            self.version += 1
            log.info(
                "registry links rebuilt: seed=%d catalog=%d bridge=%d user=%d → %d metadata ids mapped",
                len(self._seed_overrides),
                len(catalog),
                len(self._bridge),
                len(self._user_overrides),
                len(self.meta_to_trade),
            )

    def _link(self, meta: str, tid: str) -> None:
        with self._lock:
            self.meta_to_trade[meta] = tid
            cur = self.by_id.get(tid)
            if cur is None:
                cur = Currency(id=tid, name=tid)
                self.by_id = {
                    **self.by_id,
                    tid: cur,
                }  # copy-on-write, as in _apply_static
            if meta not in cur.metadata_ids:
                cur.metadata_ids.append(meta)
            self.unmapped_meta.discard(meta)
            self.version += 1

    # ------------------------------------------------------------ mapping
    _icon_stem = re.compile(r"/([A-Za-z0-9_]+)\.png")

    def _stem_index(self) -> dict[str, str]:
        """icon filename stem -> trade id, rebuilt when the registry grows.
        Keeps resolve_meta O(1); the old per-call scan burned whole seconds per
        graph build once the registry held hundreds of currencies."""
        with self._lock:
            if getattr(self, "_stems_n", -1) != len(self.by_id):
                stems: dict[str, str] = {}
                by_names: dict[str, list[str]] = {}
                for tid, cur in self.by_id.items():
                    if cur.name:
                        by_names.setdefault(cur.name.lower(), []).append(tid)
                    if cur.icon:
                        m = self._icon_stem.search(cur.icon)
                        if m:
                            stems.setdefault(m.group(1).lower(), tid)
                self._stems = stems
                self._by_names = by_names
                self._stems_n = len(self.by_id)
            return self._stems

    def lookup_name(self, name_lower: str) -> str | None:
        """O(1) case-insensitive currency name -> trade id lookup."""
        with self._lock:
            self._stem_index()
            ids = self._by_names.get(name_lower)
            return ids[0] if ids else None

    def ids_named(self, name_lower: str) -> list[str]:
        """All trade ids sharing a case-insensitive currency display name."""
        with self._lock:
            self._stem_index()
            return list(self._by_names.get(name_lower, ()))

    def is_static(self, trade_id: str) -> bool:
        """True when `trade_id` is listed in GGG's live `/api/trade2/data/static` catalog."""
        with self._lock:
            return trade_id in self._static_ids

    def resolve_meta(self, meta: str) -> str | None:
        """Return the trade id for a metadata id, learning heuristically if needed."""
        with self._lock:
            if meta in self.meta_to_trade:
                return self.meta_to_trade[meta]
            if meta in self.unmapped_meta:  # negative cache: don't re-scan every call
                return None
            tid = self._stem_index().get(meta.rsplit("/", 1)[-1].lower())
            if tid:
                self._link(meta, tid)
                return tid
            # Tiered currencies: GGG appends 2/3 to the base metadata id for the
            # Greater/Perfect tiers (CurrencyAddModToMagic2 -> Greater Orb of
            # Augmentation). The trade site names them greater-/perfect- + base name.
            if meta[-1:] in ("2", "3") and not meta[-2:-1].isdigit():
                base_tid = self.resolve_meta(meta[:-1])
                if base_tid:
                    slug = re.sub(
                        r"[^a-z0-9]+", "-", self.by_id[base_tid].name.lower()
                    ).strip("-")
                    cand = ("greater-" if meta.endswith("2") else "perfect-") + slug
                    if cand in self.by_id:
                        self._link(meta, cand)
                        return cand
            self.unmapped_meta.add(meta)
            self.version += 1
            log.info(
                "currency: no trade mapping for metadata id %s "
                "(not in poe2scout bridge/seed/heuristic — its markets are excluded)",
                meta,
            )
            return None

    def set_override(self, meta: str, tid: str) -> None:
        db.kv_update("meta_overrides", lambda o: {**(o or {}), meta: tid}, {})
        with self._lock:
            self._user_overrides[meta] = tid  # highest precedence
            self._link(meta, tid)

    def metas(self, tid: str) -> list[str]:
        """Every GGG metadata id linked to a trade id (the digest keys by metadata id)."""
        with self._lock:
            cur = self.by_id.get(tid)
            return list(cur.metadata_ids) if cur else []

    def name(self, tid: str) -> str:
        # `by_id` is copy-on-write and Currency.name is never mutated in place.
        cur = self.by_id.get(tid)
        return cur.name if cur else tid

    def group_meta(
        self,
        categories: dict[str, str] | None = None,
        subcategories: dict[str, str] | None = None,
    ) -> tuple[dict[str, str], dict[str, str]]:
        """Return `(groups, subgroups)` atomically from the same matched metadata id per currency.

        `groups` maps each trade id to the game's own Currency Exchange category (else its trade-site
        category); `subgroups` maps each trade id with a gamedata subcategory to that subcategory.
        Never a hand-written list: the game decides what belongs to which mechanic.
        """
        if categories is None or subcategories is None:
            from . import gamedata

            if categories is None:
                categories = gamedata.categories()
            if subcategories is None:
                subcategories = gamedata.subcategories()
        with self._lock:
            grps: dict[str, str] = {}
            subs: dict[str, str] = {}
            for c in self.by_id.values():
                matched = next((m for m in c.metadata_ids if categories.get(m)), None)
                grp = categories[matched] if matched else c.category
                if grp:
                    grps[c.id] = grp
                sub = (
                    subcategories.get(matched)
                    if matched
                    else next(
                        (
                            subcategories[m]
                            for m in c.metadata_ids
                            if subcategories.get(m)
                        ),
                        None,
                    )
                )
                if sub:
                    subs[c.id] = sub
            return grps, subs

    def groups(self, categories: dict | None = None) -> dict[str, str]:
        """{trade id: Stash group} — the game's own Currency Exchange category for the item
        (gamedata.categories(), keyed by metadata id), else the trade site's category for an item the
        exchange doesn't list. Never a hand-written list: the game decides what belongs to which mechanic.
        `categories` ({metadata id: category}) is for tests."""
        return self.group_meta(categories=categories, subcategories={})[0]

    def subgroups(self, subcategories: dict | None = None) -> dict[str, str]:
        """{trade id: Currency Exchange subcategory} from gamedata (`gold_fees_meta`)."""
        return self.group_meta(categories={}, subcategories=subcategories)[1]

    def to_json(self, categories: dict | None = None) -> dict:
        if categories is None:
            from . import gamedata

            categories = gamedata.categories()
        with self._lock:
            groups = self.groups(categories)
            return {
                "loaded_at": self.loaded_at,
                "currencies": [
                    {
                        "id": c.id,
                        "name": c.name,
                        "icon": c.icon,
                        "category": c.category,
                        "group": groups.get(c.id),
                        "metadata_ids": list(c.metadata_ids),
                    }
                    for c in sorted(self.by_id.values(), key=lambda c: c.name)
                ],
                "unmapped_metadata_ids": sorted(self.unmapped_meta),
                # The hard-asset anchor vocabulary (Hold numeraires, Inflation anchors, cross-league
                # items) — one table, served so the client never hardcodes it.
                "anchors": [
                    {
                        "id": k,
                        "item_id": a.item_id,
                        "name": a.name,
                        "metadata_id": a.metadata_id,
                    }
                    for k, a in marketseries.ANCHORS.items()
                ],
            }


registry = Registry()
