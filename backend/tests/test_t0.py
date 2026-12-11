"""T0 blockers: a full-sync fallback on a client is detected by the client itself, named as a
T0 event over beta telemetry, and classified on the server without anyone reading logs
(docs/bugs/2026-09-25-windows-seed-never-applied.md; owner: "You should be able to auto detect it
and classify it as a T0 blocker critical error").

    DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_t0.py -q
"""

import gzip
import importlib.util
import json
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from app import db, devtelemetry, digest, leaguehistory

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def lines(monkeypatch):
    out = []
    monkeypatch.setattr(devtelemetry, "tlog", lambda tag, msg: out.append((tag, msg)))
    return out


# ------------------------------------------------------------------ the event
def test_t0_is_one_greppable_line_with_a_kind(lines):
    devtelemetry.t0("seed-failed", "OSError: EBADF")
    assert lines == [("T0", "seed-failed: OSError: EBADF")]
    assert {
        "seed-failed",
        "unseeded",
        "seed-unreadable",
        "digest-cold",
        "league-full-crawl",
        "mods-empty",
    } <= devtelemetry.T0_KINDS


# ------------------------------------------------------------------ the seed step
def _market(path: Path, version: int | None) -> None:
    c = sqlite3.connect(str(path))
    c.executescript(db.MARKET_SCHEMA)
    if version is not None:
        c.execute(
            "INSERT OR REPLACE INTO market_meta(key, value) VALUES('snapshot_version', ?)",
            (str(version),),
        )
    c.commit()
    c.close()


def _seed(d: Path, version: int) -> None:
    raw = d / "seed.sqlite"
    _market(raw, version)
    with open(raw, "rb") as fi, gzip.open(d / "market-seed.sqlite.gz", "wb") as fo:
        fo.write(fi.read())
    (d / "market-seed.sqlite.gz.version").write_text(str(version))
    raw.unlink()


@pytest.fixture
def env(tmp_path, monkeypatch):
    market = tmp_path / "market.sqlite"
    monkeypatch.setattr(db, "MARKET_DB_PATH", market)
    monkeypatch.setattr(db, "MARKET_SEED_PATH", tmp_path / "market-seed.sqlite.gz")
    return tmp_path, market


def test_a_failed_seed_is_a_t0(env, lines, monkeypatch):
    d, market = env
    _market(market, 3)
    _seed(d, 7)
    import os

    monkeypatch.setattr(
        os, "fsync", lambda fd: (_ for _ in ()).throw(OSError(9, "Bad file descriptor"))
    )
    db.seed_market()
    assert (
        "T0",
        "seed-failed: OSError: [Errno 9] Bad file descriptor; local v3 seed v7; crawling live",
    ) in lines


def test_a_bundled_seed_that_leaves_the_db_unseeded_is_a_t0(env, lines, monkeypatch):
    """The seed step says it kept the local DB, yet the local DB has no snapshot at all."""
    d, market = env
    _market(market, None)  # a crawl-built DB: no snapshot_version row → v0
    _seed(d, 7)
    monkeypatch.setattr(
        db, "_seed_version", lambda: 0
    )  # a seed whose version reads as 0
    db.seed_market()
    assert any(t == "T0" and m.startswith("unseeded:") for t, m in lines), lines


def test_an_unreadable_bundled_seed_is_a_t0(env, lines):
    d, market = env
    (d / "market-seed.sqlite.gz").write_bytes(b"not a gzip")
    (d / "market-seed.sqlite.gz.version").write_text("garbage")
    db.seed_market()
    assert any(t == "T0" and m.startswith("seed-unreadable:") for t, m in lines), lines
    assert not market.exists() or db._read_snapshot_version(market) <= 0


def test_a_healthy_seed_raises_no_t0(env, lines):
    d, market = env
    _seed(d, 5)
    db.seed_market()
    assert db._read_snapshot_version(market) == 5
    assert not [m for t, m in lines if t == "T0"], lines


# docs/bugs/2026-09-28-partial-sync-data.md: every current league in a seed ends on the day the server
# verified final for every item (kv seed_cut:<league>). A seed that breaks that is a partial seed.
def _league_seed(
    d: Path,
    version: int,
    cut: dict,
    days=("2026-09-26", "2026-09-27"),
    current=("Cur",),
) -> None:
    raw = d / "seed.sqlite"
    _market(raw, version)
    c = sqlite3.connect(str(raw))
    c.execute(
        "INSERT INTO kv_ops VALUES('lh_current', ?)", (json.dumps(list(current)),)
    )
    c.execute(
        "INSERT INTO kv_ops VALUES('seed_poll', ?)",
        (json.dumps({"at": 1, "leagues": ["Cur"]}),),
    )
    for day in days:
        c.execute("INSERT INTO league_daily VALUES('Cur', 1, ?, 1.0, 1.0, 5)", (day,))
    for lg, day in cut.items():
        c.execute(
            "INSERT INTO kv_ops VALUES(?, ?)",
            (f"seed_cut:{lg}", json.dumps({"day": day, "through": day, "stale": []})),
        )
    c.commit()
    c.close()
    with open(raw, "rb") as fi, gzip.open(d / "market-seed.sqlite.gz", "wb") as fo:
        fo.write(fi.read())
    (d / "market-seed.sqlite.gz.version").write_text(str(version))
    raw.unlink()


def test_a_seed_ending_on_its_verified_day_reports_it_and_raises_no_t0(env, lines):
    d, _market = env
    _league_seed(d, 5, {"Cur": "2026-09-27"})
    db.seed_market()
    assert not [m for t, m in lines if t == "T0"], lines
    assert any(t == "seed" and "Cur through 2026-09-27" in m for t, m in lines), lines


def test_a_seed_with_days_past_its_verified_day_is_a_t0(env, lines):
    d, _market = env
    _league_seed(d, 5, {"Cur": "2026-09-26"})
    db.seed_market()
    assert any(
        t == "T0" and m.startswith("seed-partial:") and "Cur" in m for t, m in lines
    ), lines


def test_a_seed_whose_current_league_was_never_verified_is_a_t0(env, lines):
    d, _market = env
    _league_seed(d, 5, {})
    db.seed_market()
    assert any(t == "T0" and m.startswith("seed-partial:") for t, m in lines), lines


def test_a_league_that_just_ended_is_not_mistaken_for_a_partial_seed(env, lines):
    """The crawl's lh_current can still list a league the seed poll already saw end."""
    d, _market = env
    _league_seed(d, 5, {"Cur": "2026-09-27"}, current=("Cur", "Ended"))
    db.seed_market()
    assert not [m for t, m in lines if t == "T0"], lines


def test_the_clients_own_newer_crawl_is_not_mistaken_for_a_partial_seed(env, lines):
    """The client's crawl carried into the new file legitimately runs past the seed's cut."""
    d, market = env
    _market(market, 3)
    c = sqlite3.connect(str(market))
    c.execute("INSERT INTO league_daily VALUES('Cur', 1, '2026-09-28', 1.0, 1.0, 5)")
    c.execute("INSERT INTO kv_ops VALUES('lh_fetch:Cur:1', '9999999999')")
    c.commit()
    c.close()
    _league_seed(d, 5, {"Cur": "2026-09-27"})
    db.seed_market()
    assert not [m for t, m in lines if t == "T0"], lines


# ------------------------------------------------------------------ the crawls
def test_league_crawl_verdict_names_a_full_or_cold_crawl_and_nothing_else():
    v = leaguehistory.crawl_verdict
    # A past league is fetched once; a seeded client has it marked complete, so fetching it again is a full crawl.
    assert v(current=False, items=500, fetched=0, stored_hits=500) is None
    assert v(current=False, items=500, fetched=3, stored_hits=497) is None, (
        "a few stragglers are not a crawl"
    )
    assert (
        v(current=False, items=500, fetched=120, stored_hits=380) == "league-full-crawl"
    )
    assert (
        v(current=False, items=500, fetched=500, stored_hits=500, was_current=True)
        is None
    ), "a league that just ended takes its final pass"
    # A current league refreshes every 12h: fetching it all with history present is the normal cadence.
    assert v(current=True, items=500, fetched=500, stored_hits=500) is None
    # A current league fetched wholesale with no history stored is a cold client: the seed did not land.
    assert (
        v(current=True, items=500, fetched=400, stored_hits=10) == "league-full-crawl"
    )
    assert v(current=True, items=0, fetched=0, stored_hits=0) is None
    # Launch day: poe2scout has no daily rows yet, so the empty fetches are no crawl at all.
    assert v(current=True, items=4, fetched=4, stored_hits=0, empty=4) is None
    assert v(current=True, items=4, fetched=4, stored_hits=0, empty=3) is None
    # A seeded client owes a T0 only for a league the seed could have carried.
    seed_at = _day("2026-12-10") + 3600

    def new(first_day: str, seed_day: str | None = None) -> str | None:
        return v(
            current=True,
            items=100,
            fetched=100,
            stored_hits=0,
            seed_at=seed_at,
            seed_day=seed_day,
            lacked_since=[first_day] * 100,
        )

    assert new("2026-12-11") is None, "the league began after the seed"
    assert new("2026-12-09") is None, "its first day was not final yet"
    assert new("2026-12-08") == "league-full-crawl", "it had final days"
    assert new("2026-12-11", seed_day="2026-12-11") == "league-full-crawl", (
        "the seed verified days for it and they are missing"
    )
    assert new("2026-12-12", seed_day="2026-12-11") is None, (
        "items whose history began after the verified day were never in the seed"
    )


def _crawl(monkeypatch, leagues, universe, history):
    """Run leaguehistory.backfill over fake poe2scout answers: `history[item_id]` is its DailyStats."""
    import asyncio

    async def fake_leagues():
        return leagues

    async def fake_universe(name):
        return set(universe)

    async def fake_get(path):
        item = int(path.split("/Items/")[1].split("/")[0])
        return {"DailyStats": history.get(item, []), "HasMore": False}

    monkeypatch.setattr(leaguehistory, "_leagues", fake_leagues)
    monkeypatch.setattr(leaguehistory, "_universe", fake_universe)
    monkeypatch.setattr(leaguehistory, "_get", fake_get)
    return asyncio.run(leaguehistory.backfill())


def test_a_league_that_just_ended_is_fetched_once_more_and_that_is_no_t0(
    monkeypatch, lines
):
    """The day a league ends it turns past with no complete marks (a current league is never
    marked), so the crawl takes its final pass over every item. That is by design, not a lost
    seed: the league was current on the previous crawl (`lh_current`)."""
    with db.tx() as c:
        c.execute("DELETE FROM kv_ops WHERE key LIKE 'lh_%'")
    db.kv_set("lh_current", ["Ended"])
    items = range(1, 41)
    _crawl(
        monkeypatch,
        [{"Value": "Ended", "IsCurrent": False}],
        items,
        {
            i: [{"Time": "2026-09-01", "Close": 1.0, "Average": 1.0, "Volume": 1}]
            for i in items
        },
    )
    assert not [m for t, m in lines if t == "T0"], lines
    assert db.kv_get("lh_current") == []


def test_a_past_item_with_no_history_is_final_and_not_refetched(monkeypatch, lines):
    """poe2scout answers some past-league items with no DailyStats. Nothing more will come, so the
    item is marked complete like any other; otherwise every crawl refetched it (and a league with
    enough of them read as a full crawl)."""
    with db.tx() as c:
        c.execute("DELETE FROM kv_ops WHERE key LIKE 'lh_%'")
    db.kv_set("lh_current", [])
    league = [{"Value": "Old", "IsCurrent": False}]
    rows = {
        1: [{"Time": "2025-01-01", "Close": 1.0, "Average": 1.0, "Volume": 1}],
        2: [],
    }
    _crawl(monkeypatch, league, [1, 2], rows)
    assert db.kv_get("lh_complete:Old:2") is True
    lines.clear()
    result = _crawl(monkeypatch, league, [1, 2], rows)
    assert "fetched" in result
    fetched = result["fetched"]
    assert fetched == {}, "nothing left to fetch"
    assert not [m for t, m in lines if t == "T0"], lines


def _day(day: str) -> int:
    return leaguehistory.marketseries.day_to_epoch(day)


@pytest.fixture
def seeded(monkeypatch):
    """Reset the crawl's state and set what the bundled seed carried: `rows` of league_daily, the
    previous crawl's current leagues, the seed's verified-day records, and the UTC day it was cut
    (market_meta.snapshot_version, the export's epoch; None = no seed landed)."""

    def setup(rows=(), lh_current=(), cuts=None, cut_on=None):
        with db.tx() as c:
            c.execute("DELETE FROM league_daily")
            c.execute(
                "DELETE FROM kv_ops WHERE key LIKE 'lh_%' OR key LIKE 'seed_cut:%'"
            )
            c.execute("DELETE FROM market_meta WHERE key='snapshot_version'")
            c.executemany("INSERT INTO league_daily VALUES(?,?,?,?,?,?)", rows)
            if cut_on:
                c.execute(
                    "INSERT INTO market_meta(key, value) VALUES('snapshot_version', ?)",
                    (str(_day(cut_on) + 1380),),
                )
        db.kv_set("lh_current", list(lh_current))
        for league, day in (cuts or {}).items():
            db.kv_set(
                f"seed_cut:{league}",
                {"day": day, "through": day, "stale": [], "revised": [], "at": 1.0},
            )

    yield setup
    with db.tx() as c:
        c.execute("DELETE FROM league_daily")
        c.execute("DELETE FROM kv_ops WHERE key LIKE 'lh_%' OR key LIKE 'seed_cut:%'")
        c.execute("DELETE FROM market_meta WHERE key='snapshot_version'")


NEW = "Conquerors of Wraeclast"
ITEMS = [287, 291, 295, 4287]
OLD_ROW = ("Forbidden Rites", 291, "2026-12-06", 292.7, 292.7, 100)


def _days(*days):
    """Every item's DailyStats: one row per day."""
    return {
        i: [{"Time": d, "Close": 10.0, "Average": 10.0, "Volume": 5} for d in days]
        for i in ITEMS
    }


def _t0s(lines):
    return [m for t, m in lines if t == "T0"]


def test_a_brand_new_league_with_no_daily_rows_yet_is_no_t0(monkeypatch, lines, seeded):
    """On launch day poe2scout lists the new current league before any daily close exists."""
    seeded(rows=[OLD_ROW], lh_current=["Forbidden Rites"], cut_on="2026-12-10")
    _crawl(
        monkeypatch, [{"Value": NEW, "IsCurrent": True}], ITEMS, {i: [] for i in ITEMS}
    )
    assert not _t0s(lines), lines


def test_a_new_league_stays_no_t0_on_the_crawls_after_launch_day(
    monkeypatch, lines, seeded
):
    """The seed predates the league. The first crawl finds nothing and records the league as
    current; the next one pulls its first day, which no seed this client holds could carry."""
    seeded(rows=[OLD_ROW], lh_current=["Forbidden Rites"], cut_on="2026-12-10")
    league = [{"Value": NEW, "IsCurrent": True}]
    _crawl(monkeypatch, league, ITEMS, {i: [] for i in ITEMS})
    _crawl(monkeypatch, league, ITEMS, _days("2026-12-11"))
    assert not _t0s(lines), lines


def test_a_day0_seed_with_no_verified_day_is_no_t0_when_day1_lands(
    monkeypatch, lines, seeded
):
    """A Day-0 seed lists the new league with seed_cut.day=None (unverified rows stripped by design)."""
    seeded(rows=[OLD_ROW], lh_current=[NEW], cuts={NEW: None}, cut_on="2026-12-11")
    _crawl(
        monkeypatch,
        [{"Value": NEW, "IsCurrent": True}],
        ITEMS,
        _days("2026-12-11", "2026-12-12"),
    )
    assert not _t0s(lines), lines


def test_a_cold_client_crawling_a_current_league_is_still_a_t0(
    monkeypatch, lines, seeded
):
    """No seed landed: the client builds the current league itself."""
    seeded()
    _crawl(
        monkeypatch,
        [{"Value": "Forbidden Rites", "IsCurrent": True}],
        ITEMS,
        _days("2026-12-10"),
    )
    assert any(m.startswith("league-full-crawl:") for m in _t0s(lines)), lines


def test_a_current_league_missing_its_verified_rows_is_still_a_t0(
    monkeypatch, lines, seeded
):
    seeded(
        rows=[("Runes of Aldur", 291, "2026-09-01", 350.0, 350.0, 100)],
        lh_current=["Forbidden Rites"],
        cuts={"Forbidden Rites": "2026-12-10"},
        cut_on="2026-12-11",
    )
    _crawl(
        monkeypatch,
        [{"Value": "Forbidden Rites", "IsCurrent": True}],
        ITEMS,
        _days("2026-12-10"),
    )
    assert any(m.startswith("league-full-crawl:") for m in _t0s(lines)), lines


def test_a_verified_day_is_owed_even_when_the_seeds_lh_current_lags(
    monkeypatch, lines, seeded
):
    """The seed's lh_current comes from the server's 12h crawl and can lag its seed poll: a seed that
    verified a day for the league owes its rows whatever lh_current says."""
    seeded(
        rows=[OLD_ROW],
        lh_current=["Forbidden Rites"],
        cuts={NEW: "2026-12-12"},
        cut_on="2026-12-13",
    )
    _crawl(
        monkeypatch,
        [{"Value": NEW, "IsCurrent": True}],
        ITEMS,
        _days("2026-12-11", "2026-12-12"),
    )
    assert any(m.startswith("league-full-crawl:") for m in _t0s(lines)), lines


def test_items_that_first_traded_after_the_verified_day_are_not_owed(
    monkeypatch, lines, seeded
):
    """A seed verified launch day, when only one tracked item had traded. A fresh install pulling
    the rest, which began trading the next day, is not rebuilding anything the seed owed."""
    seeded(
        rows=[OLD_ROW, (NEW, 291, "2026-12-11", 10.0, 10.0, 5)],
        lh_current=[NEW],
        cuts={NEW: "2026-12-11"},
        cut_on="2026-12-12",
    )
    history = _days("2026-12-12", "2026-12-13")
    history[291] = _days("2026-12-11", "2026-12-12", "2026-12-13")[291]
    _crawl(monkeypatch, [{"Value": NEW, "IsCurrent": True}], ITEMS, history)
    assert not _t0s(lines), lines


def test_an_established_league_the_seed_never_verified_is_a_t0(
    monkeypatch, lines, seeded
):
    """A seed poll that lost its cut (a reset server, a broken listing) records day=None for a league
    with weeks of final days; the export strips them all. The client rebuilding it is a T0."""
    seeded(rows=[OLD_ROW], lh_current=[NEW], cuts={NEW: None}, cut_on="2026-12-20")
    _crawl(
        monkeypatch,
        [{"Value": NEW, "IsCurrent": True}],
        ITEMS,
        _days("2026-12-11", "2026-12-19"),
    )
    assert any(m.startswith("league-full-crawl:") for m in _t0s(lines)), lines


def test_digest_cold_start_with_a_seed_bundled_is_a_t0(monkeypatch, lines):
    monkeypatch.setattr(db, "kv_get", lambda key, default=None: None)
    monkeypatch.setattr(db, "kv_set", lambda key, value: None)
    monkeypatch.setattr(
        db,
        "MARKET_SEED_PATH",
        Path("/nonexistent-but-configured/market-seed.sqlite.gz"),
    )
    assert digest.cold_start_reason(cursor=None, seed_bundled=True) == "digest-cold"
    assert digest.cold_start_reason(cursor=None, seed_bundled=False) is None, (
        "a dev/server DB builds itself: not a fallback"
    )
    assert digest.cold_start_reason(cursor=1790362800, seed_bundled=True) is None


# ------------------------------------------------------------------ the server-side classifier
def _load_scan():
    spec = importlib.util.spec_from_file_location("t0scan", ROOT / "ops" / "t0-scan.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


LOG = """===== 2026-09-25 19:24:19 from 172.25.0.3 =====
v0.3.6-beta.2 win32 frozen=True [seed]: replacing local v0 with seed v1790363310 (88 MB gz)
===== 2026-09-25 19:24:19 from 172.25.0.3 =====
v0.3.6-beta.2 win32 frozen=True [T0]: seed-failed: OSError: [Errno 9] Bad file descriptor; local v0 seed v1790363310; crawling live
===== 2026-09-25 19:24:20 from 172.25.0.3 =====
v0.3.6-beta.2 win32 frozen=True [mods]: snapshot v0 pools=0 currencies=0 meta=None
===== 2026-09-25 19:24:20 from 172.25.0.3 =====
v0.3.6-beta.2 win32 frozen=True [T0]: mods-empty: seed bundled, snapshot v0, pools=0
===== 2026-09-25 19:30:00 from 172.25.0.3 =====
v0.3.6-beta.3 win32 frozen=True [seed]: replaced: now v1790363310 (800 MB)
===== 2026-09-25 19:30:01 from 172.25.0.3 =====
v0.3.6-beta.3 win32 frozen=True [mods]: snapshot v1790363310 pools=94 currencies=16 meta=94
===== 2026-09-25 19:23:00 from 172.25.0.3 =====
v0.3.6-beta.1 win32 frozen=True [seed]: FAILED (OSError: [Errno 9] Bad file descriptor); crawling live
===== 2026-09-24 10:00:00 from 10.0.0.9 =====
v0.3.5 darwin frozen=True [T0]: digest-cold: cursor missing with a seed bundled
"""


def test_t0_scan_groups_events_by_version_platform_and_kind_with_times():
    scan = _load_scan()
    events = scan.parse(LOG.splitlines())
    assert [(e["version"], e["platform"], e["kind"]) for e in events] == [
        ("0.3.6-beta.2", "win32", "seed-failed"),
        ("0.3.6-beta.2", "win32", "mods-empty"),
        ("0.3.6-beta.2", "win32", "mods-empty"),
        ("0.3.6-beta.3", "win32", "ok"),
        ("0.3.6-beta.1", "win32", "seed-failed"),
        ("0.3.5", "darwin", "digest-cold"),
    ]
    assert events[4]["msg"].startswith("OSError: [Errno 9]"), (
        "the pre-T0 failure line is the same event"
    )
    assert events[0]["at"] == "2026-09-25 19:24:19" and events[0]["msg"].startswith(
        "OSError"
    )
    summary = scan.summarize(events)
    assert summary["0.3.6-beta.2"]["win32"]["seed-failed"]["count"] == 1
    assert summary["0.3.6-beta.2"]["win32"]["mods-empty"]["count"] == 2, (
        "the explicit T0 and the [mods] pools=0 line"
    )
    assert "0.3.6-beta.3" not in summary, "a healthy startup is not a blocker"
    assert (
        summary["0.3.6-beta.2"]["win32"]["seed-failed"]["last"] == "2026-09-25 19:24:19"
    )
    assert set(summary["0.3.6-beta.2"]["win32"]) == {"seed-failed", "mods-empty"}


def test_t0_scan_blocks_a_stable_release_whose_beta_line_has_a_t0():
    scan = _load_scan()
    events = scan.parse(LOG.splitlines())
    assert scan.blockers(events, "0.3.6") == [
        ("0.3.6-beta.2", "win32", "seed-failed"),
        ("0.3.6-beta.2", "win32", "mods-empty"),
        ("0.3.6-beta.1", "win32", "seed-failed"),
    ]
    assert scan.blockers(events, "0.3.6", since="2026-09-25 19:25:00") == [], (
        "only events after the cut-off count (a fixed beta clears the line)"
    )
    assert scan.blockers(events, "0.3.7") == []
    assert scan.blockers(events, "0.3.5") == [("0.3.5", "darwin", "digest-cold")]
    # Silence is not validation: the line needs a healthy client since the cut-off.
    assert scan.validated(events, "0.3.6", since="2026-09-25 19:25:00") == [
        ("0.3.6-beta.3", "win32", "2026-09-25 19:30:01")
    ]
    assert scan.validated(events, "0.3.6", since="2026-09-25 19:31:00") == []
    assert scan.validated(events, "0.3.7") == []


# ------------------------------------------------------------------ beta diagnostics for the 0.3.6 fixes
def test_the_lh_line_says_whether_the_league_was_current_and_how_many_items_came_back_empty(
    monkeypatch, lines
):
    with db.tx() as c:
        c.execute("DELETE FROM kv_ops WHERE key LIKE 'lh_%'")
    db.kv_set("lh_current", ["Ended"])
    _crawl(
        monkeypatch,
        [{"Value": "Ended", "IsCurrent": False}],
        [1, 2, 3],
        {
            1: [{"Time": "2026-09-01", "Close": 1.0, "Average": 1.0, "Volume": 1}],
            2: [],
            3: [],
        },
    )
    lh = [m for t, m in lines if t == "lh"]
    assert lh and "was_current=True" in lh[0] and "empty=2" in lh[0], lh


def test_capital_reports_how_long_it_waited_for_markets(monkeypatch, lines):
    """The startup fix (capital `syncing`) is only visible on a beta client through telemetry: one
    line when a client starts waiting, one when markets arrive, with the seconds in between."""
    from app import main

    clock = iter([100.0, 112.5])
    monkeypatch.setattr(main.time, "time", lambda: next(clock))
    monkeypatch.setattr(main, "_capital_sync", {"since": None})
    main._note_capital_sync({"syncing": True, "rows": [1, 2]})
    main._note_capital_sync({"syncing": True, "rows": [1, 2]})
    main._note_capital_sync({"syncing": False, "rows": [1, 2]})
    main._note_capital_sync({"syncing": False, "rows": [1, 2]})
    got = [m for t, m in lines if t == "capital"]
    assert got == [
        "syncing: no markets yet (rows=2)",
        "markets after 12.5s (rows=2)",
    ], got


def test_an_old_layout_local_db_and_a_refused_refresh_say_so(
    monkeypatch, lines, tmp_path
):
    import sqlite3

    old = tmp_path / "old.sqlite"
    c = sqlite3.connect(str(old))
    c.execute("CREATE TABLE market_meta (key TEXT, value TEXT)")
    c.commit()
    c.close()
    new = tmp_path / "new.sqlite"
    c = sqlite3.connect(str(new))
    c.executescript(db.MARKET_SCHEMA)
    c.commit()
    c.close()
    assert db._carry_crawl(new, old) == (0, 0)
    assert ("seed", "local DB has no crawl tables; nothing to carry") in lines
    from fastapi.testclient import TestClient

    from app import main

    monkeypatch.setattr(db, "MARKET_SEED_PATH", tmp_path / "seed.gz")
    assert TestClient(main.app).post("/api/mods/refresh").status_code == 403
    assert (
        "mods",
        "refresh refused: this install reads its tables from the seed",
    ) in lines
