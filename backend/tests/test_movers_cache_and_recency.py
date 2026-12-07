"""TDD for Board/Economy cache versioning, selective invalidation, and stale daily recency:
6a — `movers` & `holdscore` caches version on `digest.state["last_hour"]` and `leaguehistory`
     writes/backfill/`seedready.poll()`, and `arbitrage.invalidate_economy_caches()` (not
     `invalidate_caches()`) clears them on economy-affecting settings changes.
6b — Stale daily-fallback items in `movers._top_movers` are skipped whenever their latest stored
     daily point lags the league's latest daily timestamp by more than 2 days (fixed across all windows).
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from app import (
    arbitrage,
    cache,
    db,
    digest,
    holdscore,
    leaguehistory,
    main,
    movers,
    seedready,
)

DAY = 86400
T0 = 1_750_000_000


@pytest.fixture(autouse=True)
def _clean_caches():
    def _clear():
        movers.invalidate()
        holdscore.invalidate()
        cache.clear(leaguehistory._cache)
        cache.clear(leaguehistory._scout_cache)
        cache.clear(leaguehistory._shist_cache)

    _clear()
    yield
    _clear()


def _stub_economy_builders(
    monkeypatch, *, include_raw: bool = False
) -> dict[str, list[int]]:
    """Install call-counting stubs for movers/holdscore builders to inspect cache hits/misses."""
    counts: dict[str, list[int]] = {"mov": [], "series": [], "lb": [], "raw": []}
    monkeypatch.setattr(
        movers,
        "_top_movers",
        lambda *a, **k: (
            counts["mov"].append(1),
            {"assets": [], "rev": len(counts["mov"])},
        )[1],
    )
    monkeypatch.setattr(
        movers,
        "_build_current_series",
        lambda league: (counts["series"].append(1), (league, {}, {}))[1],
    )
    monkeypatch.setattr(
        holdscore,
        "_leaderboard",
        lambda *a, **k: (
            counts["lb"].append(1),
            {"assets": [], "rev": len(counts["lb"])},
        )[1],
    )
    if include_raw:
        orig_read_rows = holdscore.marketseries.read_rows
        monkeypatch.setattr(
            holdscore.marketseries,
            "read_rows",
            lambda c: (counts["raw"].append(1), orig_read_rows(c))[1],
        )
    return counts


# ------------------------------------------------------------------ 6a: cache versioning & invalidation


def test_movers_rebuilds_when_digest_last_hour_advances(monkeypatch):
    calls: list[int] = []

    def fake_top(window_h, n, min_value_ex, direction):
        calls.append(len(calls) + 1)
        return {
            "league": "TestLeague",
            "window_h": window_h,
            "delta_days": 1,
            "direction": direction,
            "count": 1,
            "assets": [{"id": "div", "change_pct": float(len(calls))}],
        }

    monkeypatch.setattr(movers, "_top_movers", fake_top)
    monkeypatch.setitem(digest.state, "last_hour", 10_000)
    r1 = movers.top_movers(24, 3)
    r2 = movers.top_movers(24, 3)
    assert len(calls) == 1 and r1 == r2, "memoized within the same digest hour"

    monkeypatch.setitem(digest.state, "last_hour", 10_000 + 3600)
    r3 = movers.top_movers(24, 3)
    assert len(calls) == 2, (
        "advancing digest.state['last_hour'] must invalidate movers cache"
    )
    assert r3["assets"][0]["change_pct"] == 2.0


def test_holdscore_leaderboard_rebuilds_when_digest_last_hour_advances(monkeypatch):
    calls: list[int] = []

    def fake_lb(horizon, category, numeraire, num_id, num_name, k):
        calls.append(len(calls) + 1)
        return {"league": "TestLeague", "assets": [], "rev": len(calls)}

    monkeypatch.setattr(holdscore, "_leaderboard", fake_lb)
    monkeypatch.setitem(digest.state, "last_hour", 20_000)
    r1 = holdscore.leaderboard("3d", "all", "divine", k=2.0)
    r2 = holdscore.leaderboard("3d", "all", "divine", k=2.0)
    assert len(calls) == 1 and r1["rev"] == r2["rev"] == 1

    monkeypatch.setitem(digest.state, "last_hour", 20_000 + 3600)
    r3 = holdscore.leaderboard("3d", "all", "divine", k=2.0)
    assert len(calls) == 2, (
        "advancing digest.state['last_hour'] must invalidate holdscore leaderboard cache"
    )
    assert r3["rev"] == 2


def test_leaguehistory_daily_write_invalidates_movers_and_holdscore(monkeypatch):
    """Writing new daily rows via leaguehistory._store_item_history bumps its data version,
    so movers and holdscore caches recompute without waiting for TTL."""
    counts = _stub_economy_builders(monkeypatch, include_raw=True)
    try:
        movers.top_movers(24, 3)
        movers._current_series()
        holdscore.leaderboard("3d")
        holdscore.build_context(holdscore.DIVINE_ID)
        assert (
            len(counts["mov"]),
            len(counts["series"]),
            len(counts["lb"]),
            len(counts["raw"]),
        ) == (1, 1, 1, 1)

        # Write a real daily row through leaguehistory._store_item_history
        leaguehistory._store_item_history(
            "CacheVersionTestLeague",
            999901,
            True,
            {"HasMore": False},
            [("CacheVersionTestLeague", 999901, "2026-09-01", 10.0, 10.0, 500.0)],
        )

        movers.top_movers(24, 3)
        movers._current_series()
        holdscore.leaderboard("3d")
        holdscore.build_context(holdscore.DIVINE_ID)
        assert len(counts["mov"]) == 2, (
            "movers.top_movers must rebuild after league_daily write"
        )
        assert len(counts["series"]) == 2, (
            "movers._current_series must rebuild after league_daily write"
        )
        assert len(counts["lb"]) == 2, (
            "holdscore.leaderboard must rebuild after league_daily write"
        )
        assert len(counts["raw"]) == 2, (
            "holdscore raw/ctx caches must rebuild after league_daily write"
        )
    finally:
        with db.tx() as c:
            c.execute(
                "DELETE FROM league_daily WHERE league = ?", ("CacheVersionTestLeague",)
            )
            c.execute(
                "DELETE FROM kv_ops WHERE key LIKE ?",
                ("lh_%:CacheVersionTestLeague:%",),
            )


def test_leaguehistory_backfill_invalidates_only_when_rows_fetched(monkeypatch):
    counts = _stub_economy_builders(monkeypatch)
    rows_to_return = {"n": 0}

    async def fake_leagues():
        return [{"Value": "BackfillCacheLeague", "IsCurrent": True}]

    async def fake_universe(name):
        return {291}

    async def fake_fetch_item(name, item_id, current):
        return rows_to_return["n"]

    monkeypatch.setattr(leaguehistory, "_leagues", fake_leagues)
    monkeypatch.setattr(leaguehistory, "_universe", fake_universe)
    monkeypatch.setattr(leaguehistory, "fetch_item", fake_fetch_item)
    monkeypatch.setattr(leaguehistory, "_start_crawl", lambda leagues: (set(), {}))
    monkeypatch.setattr(leaguehistory, "_marks", lambda name: (set(), {}))
    monkeypatch.setattr(leaguehistory, "_has_history", lambda: True)

    movers.top_movers(24, 3)
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["lb"])) == (1, 1)

    # 0-fetch no-op crawl leaves caches warm and version unchanged.
    v0 = leaguehistory.state["version"]
    asyncio.run(leaguehistory.backfill(force=True, full=True))
    assert leaguehistory.state["version"] == v0
    movers.top_movers(24, 3)
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["lb"])) == (1, 1), (
        "0-row backfill must leave movers/holdscore caches warm"
    )

    # Fetching rows bumps version once and invalidates both caches.
    rows_to_return["n"] = 3
    asyncio.run(leaguehistory.backfill(force=True, full=True))
    assert leaguehistory.state["version"] == v0 + 1
    movers.top_movers(24, 3)
    holdscore.leaderboard("3d")
    assert len(counts["mov"]) == 2, "backfill completion must invalidate movers cache"
    assert len(counts["lb"]) == 2, "backfill completion must invalidate holdscore cache"


def test_seedready_poll_bumps_version_and_invalidates_only_when_rows_fetched(
    monkeypatch,
):
    counts = _stub_economy_builders(monkeypatch)
    fetched_rows = {"n": 0}
    fetch_calls: list[int] = []

    async def fake_leagues():
        return [{"Value": "SeedPollCacheLeague", "IsCurrent": True}]

    async def fake_listing(name):
        return {291: {"2026-09-01": (10.0, 100.0), "2026-09-02": (11.0, 100.0)}}

    async def fake_fetch_item(name, item_id, current):
        fetch_calls.append(item_id)
        return fetched_rows["n"]

    monkeypatch.setattr(leaguehistory, "_backfill_lock", asyncio.Lock())
    monkeypatch.setattr(leaguehistory, "_leagues", fake_leagues)
    monkeypatch.setattr(seedready, "_listing", fake_listing)
    monkeypatch.setattr(leaguehistory, "fetch_item", fake_fetch_item)
    monkeypatch.setattr(seedready, "_stored", lambda name, since: {291: {}})
    monkeypatch.setattr(seedready, "_fingerprints", lambda name: {})

    movers.top_movers(24, 3)
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["lb"])) == (1, 1)

    # 0 fetched rows -> fetch ran, no version bump, caches stay warm.
    v0 = leaguehistory.state["version"]
    asyncio.run(seedready.poll())
    assert fetch_calls == [291]
    assert leaguehistory.state["version"] == v0
    movers.top_movers(24, 3)
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["lb"])) == (1, 1), (
        "seedready.poll() with 0 fetched rows must leave caches warm"
    )

    # Fetching rows bumps version once and invalidates movers + holdscore.
    fetched_rows["n"] = 2
    asyncio.run(seedready.poll())
    assert fetch_calls == [291, 291]
    assert leaguehistory.state["version"] == v0 + 1
    movers.top_movers(24, 3)
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["lb"])) == (2, 2), (
        "seedready.poll() must bump leaguehistory version and invalidate economy caches when rows are fetched"
    )


def test_store_item_history_coalesces_inside_batch_writes_even_under_backfill_lock():
    """_store_item_history defers version bumps inside batch_writes() and emits a single
    bump on exit regardless of whether _backfill_lock is held."""
    v0 = leaguehistory.state["version"]
    try:
        with leaguehistory.batch_writes():
            leaguehistory._store_item_history(
                "BatchWriteTestLeague",
                999902,
                True,
                {"HasMore": False},
                [("BatchWriteTestLeague", 999902, "2026-09-01", 10.0, 10.0, 500.0)],
            )
            leaguehistory._store_item_history(
                "BatchWriteTestLeague",
                999903,
                True,
                {"HasMore": False},
                [("BatchWriteTestLeague", 999903, "2026-09-01", 20.0, 20.0, 500.0)],
            )
            assert leaguehistory.state["version"] == v0, (
                "version must not bump mid-batch"
            )
        assert leaguehistory.state["version"] == v0 + 1, (
            "batch_writes() exit must bump version exactly once"
        )
    finally:
        with db.tx() as c:
            c.execute(
                "DELETE FROM league_daily WHERE league = ?", ("BatchWriteTestLeague",)
            )
            c.execute(
                "DELETE FROM kv_ops WHERE key LIKE ?",
                ("lh_%:BatchWriteTestLeague:%",),
            )


def test_arbitrage_invalidate_caches_keeps_economy_caches_warm_while_economy_invalidation_clears_them(
    monkeypatch,
):
    counts = _stub_economy_builders(monkeypatch)

    movers.top_movers(24, 3)
    movers._current_series()
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (1, 1, 1)

    # Graph/route/capital/recipe/watchlist invalidation must NOT blow away economy rankings.
    arbitrage.invalidate_caches()
    movers.top_movers(24, 3)
    movers._current_series()
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (
        1,
        1,
        1,
    ), "arbitrage.invalidate_caches() must keep holdscore and movers caches warm"

    # Dedicated economy invalidation drops rankings while keeping pure daily series warm.
    arbitrage.invalidate_economy_caches()
    movers.top_movers(24, 3)
    movers._current_series()
    holdscore.leaderboard("3d")
    assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (
        2,
        1,
        2,
    ), (
        "arbitrage.invalidate_economy_caches() must clear ranking caches while keeping pure daily series warm"
    )


def test_put_settings_invalidates_economy_caches_only_for_economy_keys(monkeypatch):
    counts = _stub_economy_builders(monkeypatch)
    orig_settings = db.kv_get("settings")
    try:
        movers.top_movers(24, 3)
        movers._current_series()
        holdscore.leaderboard("3d")
        assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (
            1,
            1,
            1,
        )

        # Unrelated settings patch (watchlist) keeps economy caches warm.
        main.put_settings(main.SettingsPatch(patch={"watchlist": ["divine", "chaos"]}))
        movers.top_movers(24, 3)
        movers._current_series()
        holdscore.leaderboard("3d")
        assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (
            1,
            1,
            1,
        )

        # Economy-affecting settings patch (allow_digest_edges) invalidates rankings, not daily series.
        main.put_settings(main.SettingsPatch(patch={"allow_digest_edges": False}))
        movers.top_movers(24, 3)
        movers._current_series()
        holdscore.leaderboard("3d")
        assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (
            2,
            1,
            2,
        )

        # Changing reference also invalidates rankings and keys holdscore on reference.
        main.put_settings(main.SettingsPatch(patch={"reference": "chaos"}))
        movers.top_movers(24, 3)
        movers._current_series()
        holdscore.leaderboard("3d")
        assert (len(counts["mov"]), len(counts["series"]), len(counts["lb"])) == (
            3,
            1,
            3,
        )

        # Even without manual cache clear, holdscore.leaderboard keys on settings["reference"].
        db.kv_set("settings", {**(db.kv_get("settings") or {}), "reference": "divine"})
        holdscore.leaderboard("3d")
        assert len(counts["lb"]) == 4

        # _apply_meta_bridge also invalidates economy caches.
        leaguehistory._apply_meta_bridge(({}, {}))
        movers.top_movers(24, 3)
        holdscore.leaderboard("3d")
        assert (len(counts["mov"]), len(counts["lb"])) == (4, 5)
    finally:
        db.kv_set("settings", orig_settings or {})


# ------------------------------------------------------------------ 6b: stale daily-fallback recency guard


def _daily_pts(end_day_offset: int, prices: list[float], val_ex: float = 5e8):
    """Build [(epoch, close, val_ex)] ending at T0 + end_day_offset * DAY."""
    n = len(prices)
    start_day = end_day_offset - (n - 1)
    return [(T0 + (start_day + i) * DAY, p, val_ex) for i, p in enumerate(prices)]


def test_stale_daily_fallback_items_are_skipped_on_24h_movers(monkeypatch):
    """When an item falls back to poe2scout daily closes (no hourly exchange card),
    a stale series whose last day lags the league's latest day by > 2 days
    must NOT be promoted as a 24h mover."""
    # League's newest daily timestamp is day 20.
    # Each item jumps on its final stored day so _median3 produces a real 24h change
    # (day -1 smoothed = 100, day 0 smoothed = (100 + P) / 2).
    series = {
        # Active: latest day = 20 (0d lag), +20% 24h jump
        1: _daily_pts(20, [100.0, 100.0, 100.0, 140.0]),
        # Active: latest day = 19 (1d lag), +30% 24h jump
        2: _daily_pts(19, [100.0, 100.0, 100.0, 160.0]),
        # Boundary: latest day = 18 (2d lag == _STALE_DAILY_DAYS), +40% 24h jump -> kept
        3: _daily_pts(18, [100.0, 100.0, 100.0, 180.0]),
        # Stale: latest day = 17 (3d lag > 2d), +150% jump -> skipped
        4: _daily_pts(17, [100.0, 100.0, 100.0, 400.0]),
        # Very stale: latest day = 7 (13d lag > 2d), +200% jump -> skipped
        5: _daily_pts(7, [100.0, 100.0, 100.0, 500.0]),
    }
    meta = {
        1: ("Fresh Zero", "currency"),
        2: ("Fresh One", "currency"),
        3: ("Boundary Two", "currency"),
        4: ("Stale Three", "currency"),
        5: ("Ancient Thirteen", "currency"),
    }
    monkeypatch.setattr(
        movers, "_current_series", lambda: ("RecencyLeague", series, meta)
    )
    monkeypatch.setattr(movers, "exchange_cards", lambda names, window_h, num=None: {})
    monkeypatch.setattr(movers, "exchange_category", lambda name, groups=None: None)
    res = movers.top_movers(window_h=24, n=10, min_value_ex=0.0, direction="both")
    names = [a["name"] for a in res["assets"]]
    assert "Stale Three" not in names, (
        "3-day-stale daily fallback must be skipped on 24h window"
    )
    assert "Ancient Thirteen" not in names, (
        "13-day-stale daily fallback must be skipped on 24h window"
    )
    assert names == ["Boundary Two", "Fresh One", "Fresh Zero"], (
        f"active items within 2 days must remain sorted by |change_pct|, got {names}"
    )


def test_stale_daily_recency_guard_scales_with_window_and_spares_hourly_cards(
    monkeypatch,
):
    """Across ALL windows (24h and 7d), daily-fallback items silent for >2 days are skipped,
    while <=2-day-old daily items and items backed by a fresh hourly exchange card stay."""
    series = {
        # Active anchor setting league_latest_t = day 20 (+10% on both 24h and 7d)
        1: _daily_pts(20, [100.0] * 10 + [120.0]),
        # 2 days behind (day 18): <=2d -> stays on BOTH 24h and 7d
        2: _daily_pts(18, [100.0] * 10 + [150.0]),
        # 5 days behind (day 15): >2d -> skipped on BOTH 24h and 7d
        3: _daily_pts(15, [100.0] * 10 + [200.0]),
        # 13 days behind in league_daily (day 7), but priced by a live hourly exchange card
        4: _daily_pts(7, [100.0] * 5 + [100.0]),
    }
    meta = {
        1: ("Today Item", "currency"),
        2: ("Two Days Behind", "currency"),
        3: ("Five Days Behind", "currency"),
        4: ("Hourly Exchange Item", "currency"),
    }
    monkeypatch.setattr(
        movers, "_current_series", lambda: ("RecencyLeague", series, meta)
    )
    monkeypatch.setattr(
        movers,
        "exchange_cards",
        lambda names, window_h, num=None: {
            "Hourly Exchange Item": {"change_pct": 42.0, "trend_num": "exalted"}
        },
    )
    monkeypatch.setattr(movers, "exchange_category", lambda name, groups=None: None)
    for window_h in (24, 168):
        res = movers.top_movers(
            window_h=window_h, n=10, min_value_ex=0.0, direction="both"
        )
        names = [a["name"] for a in res["assets"]]
        assert "Hourly Exchange Item" in names, (
            f"hourly exchange card must stay on {window_h}h window"
        )
        assert "Today Item" in names
        assert "Two Days Behind" in names, (
            f"2-day-old daily item must stay on {window_h}h window"
        )
        assert "Five Days Behind" not in names, (
            f"5-day-silent daily item must be skipped on {window_h}h window"
        )
