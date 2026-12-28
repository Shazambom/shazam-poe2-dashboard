"""PoE2 player-story simulations and stateful property-based fuzzer for Vault + Merchant sync.

Models a realistic Path of Exile 2 player over multi-hour sessions:
- Overnight offline sales accumulating in the Merchant tab
- Logging in with arbitrary ordering between Merchant History ingest and public stash tab sync
- Collecting Merchant proceeds into Vault (all at once, per-currency, or partial)
- Running maps, dropping loot, dumping into Vault or custom tracked tabs (e.g. Dump / Essence)
- Mid-map sales arriving while farming
- Spending currency on crafting or big upgrades (partial spend and full stack wipe to 0)
- Managing tracked tabs (cached reapply, detach/private, re-open, full teardown)
- Manual recounts, Add-bar delta retries (`delta_id`), force refreshes, stale `indexed`, clock skew

Verifies both exact Vault + Merchant oracle equality (for unconfounded player sessions) and strict
safety + self-healing convergence invariants (for confounded / adversarial fuzzed sessions).
"""

from __future__ import annotations

import random
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from app import db, migrations_user

LEAGUE = "Conquerors of Wraeclast"
MANAGED = frozenset({"divine", "chaos", "exalted", "annul", "regal"})
CUSTOM_CURS = ("essence-of-horror", "essence-of-hysteria")
MANUAL_CURS = ("mirror-shard", "omen-of-light")


@dataclass
class SaleEvent:
    item_id: str
    site_time: datetime
    cur: str
    amount: float
    collected: bool = False
    ingested: bool = False


@dataclass
class PlayerWorld:
    """Physical PoE2 game state oracle + Arbiter DB driver."""

    site_now: datetime = field(
        default_factory=lambda: datetime(2026, 12, 27, 8, 0, tzinfo=UTC)
    )
    skew_s: float = 0.0  # site_now - pc_now (positive = PC clock slow)
    # Public tabs: tab_name -> {cur: qty}
    tabs: dict[str, dict[str, float]] = field(
        default_factory=lambda: {"Vault": {}, "Dump": {}, "Essence": {}}
    )
    tracked_tabs: list[str] = field(default_factory=lambda: ["Vault"])
    # Last trade-site `indexed` timestamp per (tab, cur)
    indexed_at: dict[tuple[str, str], datetime] = field(default_factory=dict)
    # All Merchant sales ever made
    sales: list[SaleEvent] = field(default_factory=list)
    sale_seq: int = 0
    # Manual-only / private currencies (never in public tabs)
    manual_holdings: dict[str, float] = field(default_factory=dict)
    # Cached snapshot for 0-request reapply (captured on each live look)
    last_look_rows: dict[str, dict[str, tuple[float, str | None]]] | None = None
    last_look_site_time: datetime | None = None
    # Track currencies that experienced a confounded event (Vault changed while older uncollected
    # Merchant sales of that SAME currency were still sitting in Merchant) or manual override
    confounded: set[str] = field(default_factory=set)
    recounted_override: dict[str, float] = field(default_factory=dict)
    # Track currencies modified with a stale `indexed` timestamp since last sync, or currently
    # detached from a hidden tab, or collected-and-wiped `0 -> N -> 0` between syncs
    stale_since_sync: set[str] = field(default_factory=set)
    detached_snapshot: set[str] = field(default_factory=set)
    wiped_from_zero_between_syncs: set[str] = field(default_factory=set)

    @property
    def pc_now(self) -> datetime:
        return self.site_now - timedelta(seconds=self.skew_s)

    def advance(self, *, minutes: int = 0, hours: int = 0, seconds: int = 0) -> None:
        self.site_now += timedelta(hours=hours, minutes=minutes, seconds=seconds)

    def set_skew(self, new_skew_s: float) -> None:
        self.skew_s = float(new_skew_s)

    # --- Physical game actions ---

    def _set_tab_qty(
        self, tab: str, cur: str, qty: float, *, stale_indexed: bool = False
    ) -> None:
        bucket = self.tabs.setdefault(tab, {})
        if qty <= 0:
            bucket.pop(cur, None)
            self.indexed_at.pop((tab, cur), None)
        else:
            had_idx = (tab, cur) in self.indexed_at
            bucket[cur] = float(qty)
            if stale_indexed and had_idx:
                self.stale_since_sync.add(cur)
            else:
                self.indexed_at[(tab, cur)] = self.site_now

    def vault_total(self, cur: str) -> float:
        return sum(self.tabs.get(t, {}).get(cur, 0.0) for t in self.tracked_tabs)

    def merchant_total(self, cur: str) -> float:
        return sum(s.amount for s in self.sales if s.cur == cur and not s.collected)

    def true_total(self, cur: str) -> float:
        if cur in self.manual_holdings:
            return self.manual_holdings[cur] + self.merchant_total(cur)
        return self.vault_total(cur) + self.merchant_total(cur)

    def sell_item(self, cur: str, amount: float) -> SaleEvent:
        self.sale_seq += 1
        ev = SaleEvent(
            item_id=f"sale-{self.sale_seq}",
            site_time=self.site_now,
            cur=cur,
            amount=float(amount),
        )
        self.sales.append(ev)
        return ev

    def collect_currency(
        self, cur: str, *, dest_tab: str = "Vault", stale_indexed: bool = False
    ) -> float:
        """Player moves ALL uncollected Merchant proceeds of `cur` into `dest_tab`."""
        amt = 0.0
        for s in self.sales:
            if s.cur == cur and not s.collected:
                s.collected = True
                amt += s.amount
        if amt > 0:
            cur_qty = self.tabs.setdefault(dest_tab, {}).get(cur, 0.0)
            self._set_tab_qty(dest_tab, cur, cur_qty + amt, stale_indexed=stale_indexed)
            self.confounded.discard(cur)
            self.recounted_override.pop(cur, None)
        return amt

    def collect_partial_currency(
        self, cur: str, *, dest_tab: str = "Vault", stale_indexed: bool = False
    ) -> float:
        """Player collects ONLY the oldest uncollected sale of `cur`, leaving newer ones in Merchant."""
        pending = [s for s in self.sales if s.cur == cur and not s.collected]
        if not pending:
            return 0.0
        first = pending[0]
        first.collected = True
        cur_qty = self.tabs.setdefault(dest_tab, {}).get(cur, 0.0)
        self._set_tab_qty(
            dest_tab, cur, cur_qty + first.amount, stale_indexed=stale_indexed
        )
        if len(pending) > 1:
            self.confounded.add(cur)
        else:
            self.confounded.discard(cur)
        self.recounted_override.pop(cur, None)
        return first.amount

    def collect_all(
        self, *, dest_tab: str = "Vault", stale_indexed: bool = False
    ) -> dict[str, float]:
        got: dict[str, float] = {}
        curs = sorted({s.cur for s in self.sales if not s.collected})
        for cur in curs:
            amt = self.collect_currency(
                cur, dest_tab=dest_tab, stale_indexed=stale_indexed
            )
            if amt > 0:
                got[cur] = amt
        return got

    def deposit_map_loot(
        self,
        cur: str,
        amount: float,
        *,
        dest_tab: str = "Vault",
        stale_indexed: bool = False,
    ) -> None:
        if amount <= 0:
            return
        if self.merchant_total(cur) > 0:
            self.confounded.add(cur)
        cur_qty = self.tabs.setdefault(dest_tab, {}).get(cur, 0.0)
        self._set_tab_qty(dest_tab, cur, cur_qty + amount, stale_indexed=stale_indexed)
        self.recounted_override.pop(cur, None)

    def spend_currency(
        self,
        cur: str,
        amount: float,
        *,
        from_tab: str = "Vault",
        stale_indexed: bool = False,
    ) -> float:
        cur_qty = self.tabs.get(from_tab, {}).get(cur, 0.0)
        spent = min(cur_qty, float(amount))
        if spent <= 0:
            return 0.0
        if self.merchant_total(cur) > 0:
            self.confounded.add(cur)
        new_qty = cur_qty - spent
        self._set_tab_qty(from_tab, cur, new_qty, stale_indexed=stale_indexed)
        if new_qty <= 0 and self.vault_total(cur) <= 0:
            # If the last sync saw 0 for this currency, a `0 -> +N -> 0` cycle between syncs
            # leaves Vault absent on both ends (indistinguishable from uncollected Merchant).
            prev_slots = (
                (db.kv_get(db.CURRENCY_SYNC_STATE) or {})
                .get("by_league", {})
                .get(LEAGUE, {})
                .get("slots", {})
            )
            if prev_slots.get(cur, 0.0) <= 0:
                self.wiped_from_zero_between_syncs.add(cur)
        self.recounted_override.pop(cur, None)
        return spent

    # --- Arbiter sync & API actions ---

    def _build_observation(
        self,
        source_tabs: dict[str, dict[str, tuple[float, str | None]]],
    ) -> tuple[dict[str, tuple[float, str | None]], dict[str, list[str]]]:
        counts: dict[str, tuple[float, str | None]] = {}
        slot_tabs: dict[str, list[str]] = {}
        for tab in self.tracked_tabs:
            for cur, (qty, idx_iso) in (source_tabs.get(tab) or {}).items():
                if qty <= 0:
                    continue
                prev = counts.get(cur)
                if prev is None:
                    counts[cur] = (qty, idx_iso)
                    slot_tabs[cur] = [tab]
                else:
                    best_idx = max(
                        (x for x in (prev[1], idx_iso) if x is not None),
                        default=None,
                    )
                    counts[cur] = (prev[0] + qty, best_idx)
                    slot_tabs[cur].append(tab)
        return counts, slot_tabs

    def sync_tabs(self, *, force: bool = False) -> dict[str, Any]:
        """Run a live public stash tab look + apply."""
        snap: dict[str, dict[str, tuple[float, str | None]]] = {}
        for tab, bucket in self.tabs.items():
            snap[tab] = {
                cur: (
                    qty,
                    self.indexed_at[(tab, cur)].isoformat()
                    if (tab, cur) in self.indexed_at
                    else None,
                )
                for cur, qty in bucket.items()
                if qty > 0
            }
        self.last_look_rows = snap
        self.last_look_site_time = self.site_now
        if not self.tracked_tabs:
            return db.capital_from_tab(
                LEAGUE,
                None,
                {},
                skew_s=self.skew_s,
                server_time=self.site_now.isoformat(),
                now_dt=self.pc_now,
            )
        counts, slot_tabs = self._build_observation(snap)
        managed = set(MANAGED) if "Vault" in self.tracked_tabs else set()
        return db.capital_from_tab(
            LEAGUE,
            self.tracked_tabs[0],
            counts,
            tabs=list(self.tracked_tabs),
            slot_tabs=slot_tabs,
            managed=managed,
            skew_s=self.skew_s,
            server_time=self.site_now.isoformat(),
            force=force,
            now_dt=self.pc_now,
        )

    def reapply_cached_tabs(self) -> dict[str, Any]:
        """Reapply last_look_rows with updated tracked_tabs (zero trade-site requests)."""
        assert self.last_look_rows is not None
        if not self.tracked_tabs:
            return db.capital_from_tab(
                LEAGUE,
                None,
                {},
                skew_s=self.skew_s,
                server_time=self.site_now.isoformat(),
                now_dt=self.pc_now,
            )
        counts, slot_tabs = self._build_observation(self.last_look_rows)
        return db.capital_from_tab(
            LEAGUE,
            self.tracked_tabs[0],
            counts,
            tabs=list(self.tracked_tabs),
            slot_tabs=slot_tabs,
            managed=None,
            preserve_synced_at=True,
            skew_s=self.skew_s,
            server_time=self.site_now.isoformat(),
            now_dt=self.pc_now,
        )

    def ingest_sales(
        self, *, max_time: datetime | None = None
    ) -> tuple[list[dict], list[dict], dict[str, float]]:
        """Fetch Merchant History (all sales up to `max_time` or `site_now`, newest first)."""
        cutoff = max_time or self.site_now
        rows = []
        for s in reversed(self.sales):
            if s.site_time <= cutoff:
                s.ingested = True
                rows.append(
                    {
                        "item_id": s.item_id,
                        "time": s.site_time.isoformat(),
                        "price": {"amount": s.amount, "currency": s.cur},
                        "item": {"typeLine": f"Item {s.item_id}"},
                    }
                )
        return db.sales_ingest(
            LEAGUE,
            rows,
            skew_s=self.skew_s,
            server_time=self.site_now.isoformat(),
        )

    def holdings(self) -> dict[str, float]:
        return db.get_capital(LEAGUE)


def setup_function() -> None:
    with db.tx() as c:
        c.execute("DELETE FROM capital")
        c.execute("DELETE FROM sales")
        c.execute("DELETE FROM stash_snapshots")
    db.kv_set(db.COUNTED_AT, None)
    db.kv_set(db.CURRENCY_SYNC_STATE, None)
    db.kv_set("settings", {"league": LEAGUE})


teardown_function = setup_function


# ---------------------------------------------------------------------------
# Named PoE2 Player Story Scenarios
# ---------------------------------------------------------------------------


def test_story_overnight_sales_wakeup_collect_and_map() -> None:
    """Player sleeps 8h with 4 overnight sales, wakes up, collects divines only, maps, crafts,
    then collects remaining chaos later."""
    w = PlayerWorld()
    w.deposit_map_loot("divine", 20)
    w.deposit_map_loot("chaos", 150)
    w.deposit_map_loot("exalted", 300)
    w.sync_tabs()
    w.ingest_sales()
    assert w.holdings() == {"divine": 20.0, "chaos": 150.0, "exalted": 300.0}

    # Player logs off for 8 hours; 4 sales happen overnight
    w.advance(hours=2)
    w.sell_item("divine", 12)
    w.advance(hours=2)
    w.sell_item("chaos", 45)
    w.advance(hours=2)
    w.sell_item("divine", 7)
    w.advance(hours=1)
    w.sell_item("exalted", 60)
    w.advance(hours=1)

    # Morning login: tab sync fires first (Vault unchanged), then Merchant History ingests
    w.sync_tabs()
    w.ingest_sales()
    assert w.holdings() == {"divine": 39.0, "chaos": 195.0, "exalted": 360.0}

    # Player collects ONLY divines into Vault; leaves chaos & exalted sitting in Merchant
    w.advance(minutes=3)
    w.collect_currency("divine")
    w.advance(minutes=1)
    res = w.sync_tabs()
    assert res["changed"] == {}  # seamless invisible handoff: 39 -> 39
    assert w.holdings() == {"divine": 39.0, "chaos": 195.0, "exalted": 360.0}

    # Player runs 3 maps, drops 25 regal & 2 annul (doesn't touch chaos/exalted/divine)
    w.advance(minutes=20)
    w.deposit_map_loot("regal", 25)
    w.deposit_map_loot("annul", 2)
    w.advance(minutes=2)
    w.sync_tabs()
    # Uncollected chaos +45 and exalted +60 survive map dumps untouched!
    assert w.holdings() == {
        "divine": 39.0,
        "chaos": 195.0,
        "exalted": 360.0,
        "regal": 25.0,
        "annul": 2.0,
    }

    # Player finally collects chaos & exalted from Merchant, then spends 100 exalted crafting
    w.advance(minutes=5)
    w.collect_currency("chaos")
    w.collect_currency("exalted")
    w.advance(minutes=2)
    w.spend_currency("exalted", 100)
    w.advance(minutes=3)
    w.sync_tabs()
    w.ingest_sales()
    assert w.holdings() == {
        "divine": 39.0,
        "chaos": 195.0,
        "exalted": 260.0,
        "regal": 25.0,
        "annul": 2.0,
    }


def test_story_mid_map_sale_while_farming_and_dumping_loot() -> None:
    """Mid-map divine sale hits while player farms 5 maps dumping chaos/exalted/regal into Vault."""
    w = PlayerWorld()
    w.deposit_map_loot("chaos", 80)
    w.deposit_map_loot("exalted", 100)
    w.sync_tabs()
    w.ingest_sales()

    # Map 1: mid-map 15 div sale lands
    w.advance(minutes=8)
    w.sell_item("divine", 15)
    w.ingest_sales()
    assert w.holdings()["divine"] == 15.0

    # Maps 2..5: player keeps dumping chaos/exalted/regal and syncing every 10 minutes
    for i in range(4):
        w.advance(minutes=10)
        w.deposit_map_loot("chaos", 12 + i)
        w.deposit_map_loot("exalted", 20)
        w.deposit_map_loot("regal", 5)
        w.sync_tabs()
        # Divine pending sale NEVER drops during other-currency map dumps
        assert w.holdings()["divine"] == 15.0

    # Player grabs the 15 divines out of Merchant into Vault
    w.advance(minutes=5)
    w.collect_currency("divine")
    w.advance(minutes=2)
    res = w.sync_tabs()
    assert res["changed"] == {}
    assert w.holdings()["divine"] == 15.0
    assert w.holdings()["chaos"] == w.true_total("chaos")
    assert w.holdings()["exalted"] == w.true_total("exalted")


def test_story_crafting_binge_partial_and_full_stack_spend() -> None:
    """Player spends 30/50 divines, then wipes the last 20/20 to zero, then sells for 15 div."""
    w = PlayerWorld()
    w.deposit_map_loot("divine", 50)
    w.deposit_map_loot("chaos", 200)
    w.sync_tabs()
    w.ingest_sales()

    # Partial spend: 50 -> 20
    w.advance(minutes=15)
    w.spend_currency("divine", 30)
    w.sync_tabs()
    assert w.holdings()["divine"] == 20.0

    # Full wipe: 20 -> 0
    w.advance(minutes=15)
    w.spend_currency("divine", 20)
    w.sync_tabs()
    assert "divine" not in w.holdings()

    # New sale AFTER full wipe: +15 div
    w.advance(minutes=10)
    w.sell_item("divine", 15)
    w.ingest_sales()
    assert w.holdings()["divine"] == 15.0

    # Collect 15 div into Vault (0 -> 15): seamless handoff, stays 15
    w.advance(minutes=10)
    w.collect_currency("divine")
    w.advance(minutes=1)
    res = w.sync_tabs()
    assert res["changed"] == {}
    assert w.holdings()["divine"] == 15.0


def test_story_buy_big_upgrade_wipe_vault_then_recover_from_merchant() -> None:
    """40 div in Vault + 25 div in Merchant -> collect to 65 -> buy 65 div upgrade -> sell old gear."""
    w = PlayerWorld()
    w.deposit_map_loot("divine", 40)
    w.deposit_map_loot("chaos", 100)
    w.sync_tabs()
    w.ingest_sales()

    w.advance(hours=2)
    w.sell_item("divine", 25)
    w.ingest_sales()
    assert w.holdings()["divine"] == 65.0

    # Collect into Vault and immediately spend all 65 on a Headhunter BEFORE any sync in between
    w.advance(minutes=5)
    w.collect_currency("divine")
    w.spend_currency("divine", 65)
    w.advance(minutes=5)
    w.sync_tabs()
    assert "divine" not in w.holdings()

    # Sell old belt for 18 div -> shows 18 div immediately
    w.advance(minutes=15)
    w.sell_item("divine", 18)
    w.ingest_sales()
    assert w.holdings()["divine"] == 18.0


def test_story_multi_tab_dump_add_reapply_private_and_reopen() -> None:
    """Adds Dump tab via cached reapply with a post-look sale in flight, makes Dump private,
    then reopens Dump later."""
    w = PlayerWorld()
    w.deposit_map_loot("chaos", 100)
    w.sync_tabs()
    w.ingest_sales()

    # Sale of 10 div lands, collected into untracked Dump tab
    w.advance(minutes=5)
    w.sell_item("divine", 10)
    w.ingest_sales()
    w.advance(minutes=2)
    w.collect_currency("divine", dest_tab="Dump")
    # Also drop 4 essence-of-horror into Dump
    w.deposit_map_loot("essence-of-horror", 4, dest_tab="Dump")

    # Live look runs while Dump is NOT tracked yet (snapshot captures Dump rows!)
    w.advance(minutes=3)
    w.sync_tabs()
    assert w.holdings()["divine"] == 10.0
    assert "essence-of-horror" not in w.holdings()

    # Another 3 div sale lands AFTER the look, BEFORE user adds Dump to tracked tabs
    w.advance(minutes=2)
    w.sell_item("divine", 3)
    w.ingest_sales()
    assert w.holdings()["divine"] == 13.0

    # User adds Dump via cached reapply -> divine=10 Vault + 3 post-look pending = 13 (NOT 23!)
    w.advance(minutes=3)
    w.tracked_tabs = ["Vault", "Dump"]
    w.reapply_cached_tabs()
    assert w.holdings()["divine"] == 13.0
    assert w.holdings()["essence-of-horror"] == 4.0

    # Essence sale lands while Dump is tracked, then user makes Dump private (detach)
    w.advance(minutes=10)
    w.sell_item("essence-of-horror", 2)
    w.ingest_sales()
    assert w.holdings()["essence-of-horror"] == 6.0

    w.advance(minutes=10)
    w.tracked_tabs = ["Vault"]
    w.sync_tabs()
    # Detached essence folds its +2 pending into manual holdings -> stays 6.0!
    assert w.holdings()["essence-of-horror"] == 6.0
    # Divine is still managed by Vault (0 in Vault, 3 pending -> wait: Dump left tracked_tabs
    # so divine's source tab Dump departed -> divine detaches with 10 + 3 = 13!)
    assert w.holdings()["divine"] == 13.0

    # Later user makes Dump public again (with 13 div after collecting the 3) -> syncs cleanly
    w.advance(minutes=10)
    w.collect_currency("divine", dest_tab="Dump")
    w.tracked_tabs = ["Vault", "Dump"]
    w.sync_tabs()
    assert w.holdings()["divine"] == 13.0


def test_story_manual_recount_add_bar_retries_and_tab_edits() -> None:
    """User keeps extra currency in a private tab, recounts, adds via Add bar with retry, edits tabs."""
    w = PlayerWorld()
    w.deposit_map_loot("chaos", 100)
    w.deposit_map_loot("divine", 50)
    w.sync_tabs()
    w.ingest_sales()

    # User has 30 extra divine in private tab -> recounts divine to 80
    w.advance(minutes=5)
    db.set_capital(
        {"divine": 80.0, "chaos": 100.0}, ["divine"], league=LEAGUE, now_dt=w.pc_now
    )
    # User adds +5 chaos via Add bar, and a network hiccup replays the same delta_id twice
    for _ in range(2):
        db.set_capital(
            {"divine": 80.0, "chaos": 105.0},
            [],
            deltas={"chaos": 5.0},
            delta_id="add-retry-1",
            league=LEAGUE,
            now_dt=w.pc_now,
        )
    assert w.holdings() == {"divine": 80.0, "chaos": 105.0}

    # User toggles custom tab Dump via cached reapply -> unchanged Vault rows keep recounts & adds!
    w.advance(minutes=5)
    w.tracked_tabs = ["Vault", "Dump"]
    w.reapply_cached_tabs()
    assert w.holdings() == {"divine": 80.0, "chaos": 105.0}

    # Pressing Refresh (force=True) snaps back to real public Vault counts while keeping sales
    w.advance(minutes=5)
    w.sell_item("divine", 6)
    w.ingest_sales()
    assert w.holdings()["divine"] == 86.0
    w.advance(minutes=1)
    w.sync_tabs(force=True)
    assert w.holdings() == {"divine": 56.0, "chaos": 100.0}


def test_story_stale_ggg_indexed_timestamps_and_delayed_history() -> None:
    """GGG trade site leaves `indexed` stale on stack change AND Merchant History arrives 30m late."""
    w = PlayerWorld()
    w.deposit_map_loot("divine", 50)
    w.sync_tabs()
    w.ingest_sales()

    # Sale at +10m, NOT ingested yet (Merchant History is delayed 30m)
    w.advance(minutes=10)
    w.sell_item("divine", 12)

    # Player collects the 12 div into Vault at +15m, but GGG leaves `indexed` frozen at t0!
    w.advance(minutes=5)
    w.collect_currency("divine", stale_indexed=True)
    w.advance(minutes=5)
    w.sync_tabs()
    assert w.holdings()["divine"] == 62.0

    # 20m later, delayed Merchant History finally arrives with the +10m sale -> must NOT double-count!
    w.advance(minutes=20)
    w.ingest_sales()
    assert w.holdings()["divine"] == 62.0


def test_story_clock_skew_wake_from_sleep_and_ntp_snap() -> None:
    """PC wakes from sleep 1h slow, syncs, recounts, then NTP snaps PC clock back to 0.0 skew."""
    w = PlayerWorld(skew_s=3600.0)
    w.deposit_map_loot("divine", 50)
    w.sync_tabs()
    w.ingest_sales()

    # Sale happens while skewed -> counted cleanly
    w.advance(minutes=10)
    w.sell_item("divine", 8)
    w.ingest_sales()
    assert w.holdings()["divine"] == 58.0

    # NTP fixes PC clock -> skew drops to 0.0 on next sync
    w.advance(minutes=10)
    w.set_skew(0.0)
    w.sync_tabs()
    assert w.holdings()["divine"] == 58.0

    # Manual recount + subsequent sale 5m later -> last_skew_s was cleared to 0.0, so sale counts!
    w.advance(minutes=5)
    db.set_capital({"divine": 70.0}, ["divine"], league=LEAGUE, now_dt=w.pc_now)
    w.advance(minutes=5)
    w.sell_item("divine", 4)
    w.ingest_sales()
    assert w.holdings()["divine"] == 74.0


def test_story_upgrade_from_0328_into_live_morning_session() -> None:
    """Starts from a stable 0.3.28 profile with uncollected overnight sales, runs m11, then plays."""
    t0 = datetime(2026, 12, 27, 2, 0, tzinfo=UTC)
    t_sale = t0 + timedelta(hours=3)
    with db.tx() as c:
        c.execute("INSERT INTO capital(currency, qty) VALUES('divine', 62.0)")
        c.execute("INSERT INTO capital(currency, qty) VALUES('chaos', 120.0)")
        c.execute(
            "INSERT INTO sales(item_id, time, league, price_amount, price_currency, item_json) "
            "VALUES('overnight-1', ?, ?, 12.0, 'divine', '{}')",
            (t_sale.isoformat(), LEAGUE),
        )
        db._kv_write(
            c,
            db.COUNTED_AT,
            {"*": t0.isoformat(), "divine": t0.isoformat(), "chaos": t0.isoformat()},
        )
        db._kv_write(
            c,
            db.CURRENCY_SYNC_STATE,
            {
                "last_league": LEAGUE,
                "by_league": {
                    LEAGUE: {
                        "tab_name": "Vault",
                        "tabs": ["Vault"],
                        "synced_at": t0.isoformat(),
                        "slots": {"divine": 50.0, "chaos": 120.0},
                    }
                },
            },
        )
    with db.tx() as c:
        migrations_user._m11_split_sales_pool(c)

    w = PlayerWorld(site_now=t0 + timedelta(hours=6))
    w.tabs["Vault"] = {"divine": 50.0, "chaos": 120.0}
    w.indexed_at[("Vault", "divine")] = t0
    w.indexed_at[("Vault", "chaos")] = t0
    w.sales.append(
        SaleEvent("overnight-1", t_sale, "divine", 12.0, collected=False, ingested=True)
    )

    # First live sync after upgrade: Vault unchanged -> overnight 12 div MUST survive!
    res = w.sync_tabs()
    assert res["changed"] == {}
    assert w.holdings() == {"divine": 62.0, "chaos": 120.0}

    # Player collects the 12 div into Vault, maps for 20 chaos, and syncs
    w.advance(minutes=10)
    w.collect_currency("divine")
    w.deposit_map_loot("chaos", 20)
    w.advance(minutes=2)
    w.sync_tabs()
    assert w.holdings() == {"divine": 62.0, "chaos": 140.0}


def test_story_confounded_map_drop_same_currency_self_heals_on_collect() -> None:
    """5 div sitting in Merchant; player drops 1 div in a map and dumps it to Vault (50->51) before
    collecting Merchant. Bounded safety during ambiguity, exact self-heal to 56 on collect."""
    w = PlayerWorld()
    w.deposit_map_loot("divine", 50)
    w.sync_tabs()
    w.ingest_sales()

    w.advance(minutes=10)
    w.sell_item("divine", 5)
    w.ingest_sales()
    assert w.holdings()["divine"] == 55.0

    # Ambiguous event: player dumps 1 div map drop into Vault while 5 div still sits in Merchant
    w.advance(minutes=5)
    w.deposit_map_loot("divine", 1)
    w.advance(minutes=1)
    w.sync_tabs()
    # Conservative: never double-counts (<= 56) and never under-reports Vault (>= 51)
    assert 51.0 <= w.holdings()["divine"] <= 56.0

    # Player collects the 5 div from Merchant into Vault -> self-heals to exact 56!
    w.advance(minutes=10)
    w.collect_currency("divine")
    w.advance(minutes=1)
    w.sync_tabs()
    assert w.holdings()["divine"] == 56.0


def test_story_vanish_before_sync_then_overnight_sale_self_heals_on_collect() -> None:
    """Player wipes 10 annuls to 0 and logs off before sync; overnight +3 annul sells; morning sync
    conservatively settles at 0 (no ghost), then collecting the 3 annuls self-heals to 3."""
    w = PlayerWorld()
    w.deposit_map_loot("annul", 10)
    w.deposit_map_loot("chaos", 50)
    w.sync_tabs()
    w.ingest_sales()

    w.advance(minutes=5)
    w.spend_currency("annul", 10)  # wiped before sync!
    w.advance(hours=4)
    w.sell_item("annul", 3)  # overnight sale while Vault already vanished
    w.advance(hours=2)

    # Morning sync sees 10 -> 0 vanish; conservative settlement avoids permanent ghost
    w.sync_tabs()
    w.ingest_sales()
    assert "annul" not in w.holdings()

    # Player collects the 3 annuls into Vault -> immediately self-heals to 3.0
    w.advance(minutes=5)
    w.collect_currency("annul")
    w.advance(minutes=1)
    w.sync_tabs()
    assert w.holdings()["annul"] == 3.0


def test_story_league_switch_round_trip_and_capital_memo_coherence() -> None:
    """Switching leagues A -> B -> A must never serve stale memoized or stale league-B counts."""
    t0 = datetime(2026, 12, 27, 12, 0, tzinfo=UTC)
    league_b = "Standard"

    # Sync League A (divine=100) + pending sale (+10) -> 110
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t0,
        server_time=t0.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 100.0
    db.sales_ingest(
        LEAGUE,
        [
            {
                "item_id": "a1",
                "time": (t0 + timedelta(minutes=5)).isoformat(),
                "price": {"amount": 10, "currency": "divine"},
            }
        ],
        server_time=(t0 + timedelta(minutes=5)).isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 110.0

    # Switch to League B (divine=5)
    t1 = t0 + timedelta(minutes=10)
    db.capital_from_tab(
        league_b,
        "StdVault",
        {"divine": (5, t1.isoformat())},
        tabs=["StdVault"],
        slot_tabs={"divine": ["StdVault"]},
        managed={"divine"},
        now_dt=t1,
        server_time=t1.isoformat(),
    )
    assert db.get_capital(league_b)["divine"] == 5.0

    # Switch back to League A (Vault still 100) -> must overwrite League B's 5 back to 100
    t2 = t0 + timedelta(minutes=20)
    db.capital_from_tab(
        LEAGUE,
        "Vault",
        {"divine": (100, t0.isoformat())},
        tabs=["Vault"],
        slot_tabs={"divine": ["Vault"]},
        managed={"divine"},
        now_dt=t2,
        server_time=t2.isoformat(),
    )
    assert db.get_capital(LEAGUE)["divine"] == 100.0


def test_story_same_second_sales_and_overlapping_history_pages() -> None:
    """Two sales in the exact same second + overlapping Merchant History re-ingests count once."""
    w = PlayerWorld()
    w.deposit_map_loot("chaos", 50)
    w.sync_tabs()
    w.ingest_sales()

    # Two items sell in the exact same second
    w.advance(minutes=10)
    s1 = w.sell_item("chaos", 15)
    s2 = w.sell_item("chaos", 20)
    assert s1.site_time == s2.site_time

    # Overlapping re-ingests must count 15 + 20 = 35 exactly once
    w.ingest_sales()
    w.ingest_sales()
    assert w.holdings()["chaos"] == 85.0

    # Collect both -> stays 85.0 cleanly
    w.advance(minutes=5)
    w.collect_currency("chaos")
    w.advance(minutes=1)
    res = w.sync_tabs()
    assert res["changed"] == {}
    assert w.holdings()["chaos"] == 85.0


def test_story_zero_collect_and_full_spend_between_syncs_clears_on_next_drop_or_recount() -> (
    None
):
    """When Vault starts at 0 and the player collects +23 and spends all 23 back to 0 inside a
    single sync gap, Vault looks identical (0 -> 0) to uncollected Merchant proceeds. The line
    self-heals automatically on the next Vault drop (0 -> 1) or immediately on manual removal."""
    w = PlayerWorld()
    w.deposit_map_loot("chaos", 50)
    w.sync_tabs()
    w.ingest_sales()

    # Vault has 0 regal; 23 regal sells, gets collected AND spent back to 0 before any sync
    w.advance(hours=2)
    w.sell_item("regal", 23)
    w.ingest_sales()
    assert w.holdings()["regal"] == 23.0
    w.advance(minutes=5)
    w.collect_currency("regal")
    w.spend_currency("regal", 23)
    w.advance(minutes=2)
    w.sync_tabs()
    # Indistinguishable from 23 regal still sitting in Merchant
    assert w.holdings()["regal"] == 23.0

    # Self-heal path 1: dropping 1 regal into Vault (0 -> 1) advances settled and clears the 23
    w.advance(minutes=10)
    w.deposit_map_loot("regal", 1)
    w.advance(minutes=1)
    w.sync_tabs()
    assert w.holdings()["regal"] == 1.0


# ---------------------------------------------------------------------------
# Stateful Randomized Fuzzers
# ---------------------------------------------------------------------------


def _prev_slots() -> dict[str, float]:
    return (
        (db.kv_get(db.CURRENCY_SYNC_STATE) or {})
        .get("by_league", {})
        .get(LEAGUE, {})
        .get("slots", {})
    )


def _clean_sleep(w: PlayerWorld, rng: random.Random, pool: list[str]) -> None:
    w.advance(hours=rng.randint(2, 8))
    for _ in range(rng.randint(1, 4)):
        w.advance(minutes=rng.randint(5, 45))
        w.sell_item(rng.choice(pool), float(rng.randint(1, 25)))


def _clean_collect_one(w: PlayerWorld, rng: random.Random, _pool: list[str]) -> None:
    pending_curs = sorted({s.cur for s in w.sales if not s.collected})
    if pending_curs:
        w.collect_currency(rng.choice(pending_curs), stale_indexed=False)


def _clean_map_drop(w: PlayerWorld, rng: random.Random, pool: list[str]) -> None:
    clean_curs = [c for c in pool if w.merchant_total(c) == 0]
    if clean_curs:
        w.deposit_map_loot(
            rng.choice(clean_curs), float(rng.randint(1, 30)), stale_indexed=False
        )


def _clean_spend_partial(w: PlayerWorld, rng: random.Random, pool: list[str]) -> None:
    clean_held = [c for c in pool if w.vault_total(c) > 1 and w.merchant_total(c) == 0]
    if clean_held:
        cur = rng.choice(clean_held)
        w.spend_currency(
            cur, float(rng.randint(1, int(w.vault_total(cur)) - 1)), stale_indexed=False
        )


def _clean_spend_all(w: PlayerWorld, rng: random.Random, pool: list[str]) -> None:
    prev_slots = _prev_slots()
    clean_held = [
        c
        for c in pool
        if w.vault_total(c) > 0
        and prev_slots.get(c, 0.0) > 0
        and w.merchant_total(c) == 0
    ]
    if clean_held:
        cur = rng.choice(clean_held)
        w.spend_currency(cur, w.vault_total(cur))
        w.advance(minutes=1)
        w.sync_tabs()


def _run_clean_action(
    w: PlayerWorld, rng: random.Random, pool: list[str], action: str
) -> None:
    handlers = {
        "sleep_sales": _clean_sleep,
        "mid_map_sale": lambda w, r, p: w.sell_item(
            r.choice(p), float(r.randint(1, 15))
        ),
        "collect_one": _clean_collect_one,
        "collect_all": lambda w, _r, _p: w.collect_all(stale_indexed=False),
        "map_drop": _clean_map_drop,
        "spend_partial": _clean_spend_partial,
        "spend_all_and_sync": _clean_spend_all,
        "sync_live": lambda w, _r, _p: w.sync_tabs(),
        "ingest": lambda w, _r, _p: w.ingest_sales(),
        "force_sync": lambda w, _r, _p: w.sync_tabs(force=True),
        "reapply_noop": lambda w, _r, _p: w.reapply_cached_tabs(),
    }
    handlers[action](w, rng, pool)


@pytest.mark.parametrize("seed", range(50))
def test_fuzz_clean_player_sessions_exact_oracle(seed: int) -> None:
    """50 randomized multi-hour PoE2 sessions (45 events each = 2,250 events) following the owner's
    workflow with honest trade-site `indexed` timestamps.

    Expectation: after every sync + ingest, Arbiter matches the exact physical `Vault + Merchant`
    oracle for EVERY currency with zero drift, zero double-counting, and zero lost sales.
    """
    setup_function()
    rng = random.Random(10_000 + seed)
    w = PlayerWorld()
    pool = sorted(MANAGED)

    for cur in pool:
        if rng.random() < 0.75:
            w.deposit_map_loot(cur, float(rng.randint(1, 120)))
    for mcur in MANUAL_CURS:
        if rng.random() < 0.5:
            w.manual_holdings[mcur] = float(rng.randint(1, 10))
    w.sync_tabs()
    if w.manual_holdings:
        entries = dict(w.holdings())
        entries.update(w.manual_holdings)
        db.set_capital(entries, list(w.manual_holdings), league=LEAGUE, now_dt=w.pc_now)
    w.ingest_sales()

    actions = [
        "sleep_sales",
        "mid_map_sale",
        "collect_one",
        "collect_all",
        "map_drop",
        "spend_partial",
        "spend_all_and_sync",
        "sync_live",
        "ingest",
        "force_sync",
        "reapply_noop",
    ]
    weights = [10, 14, 14, 8, 16, 12, 6, 14, 12, 4, 4]
    for step in range(45):
        w.advance(minutes=rng.randint(1, 25))
        _run_clean_action(w, rng, pool, rng.choices(actions, weights=weights, k=1)[0])
        if step % 5 != 4:
            continue
        if rng.random() < 0.5:
            w.sync_tabs()
            w.ingest_sales()
        else:
            w.ingest_sales()
            w.sync_tabs()
        got = w.holdings()
        for cur in pool:
            expected = w.true_total(cur)
            actual = got.get(cur, 0.0)
            assert actual == pytest.approx(expected), (
                f"seed={seed} step={step} cur={cur}: actual={actual} expected={expected} "
                f"(vault={w.vault_total(cur)}, merchant={w.merchant_total(cur)})"
            )
        for mcur, mqty in w.manual_holdings.items():
            assert got.get(mcur, 0.0) == pytest.approx(mqty)


def _assert_adv_sync_invariants(
    w: PlayerWorld, pool: list[str], seed: int, step: int
) -> None:
    st_kv = (
        (db.kv_get(db.CURRENCY_SYNC_STATE) or {}).get("by_league", {}).get(LEAGUE, {})
    )
    det_now = set(st_kv.get("detached_tabs") or {})
    got = w.holdings()
    assert got.get("mirror-shard") == 7.0
    for val in got.values():
        assert val >= 0.0
    if "Vault" not in w.tracked_tabs:
        return
    for cur in pool:
        if (
            cur in w.recounted_override
            or cur in det_now
            or cur in w.stale_since_sync
            or cur in w.wiped_from_zero_between_syncs
        ):
            continue
        phys_all_tabs = sum(b.get(cur, 0.0) for b in w.tabs.values())
        upper = phys_all_tabs + w.merchant_total(cur)
        assert got.get(cur, 0.0) <= upper + 1e-6, (
            f"DOUBLE COUNT seed={seed} step={step} cur={cur}: got={got.get(cur, 0.0)} > upper={upper}"
        )
        assert got.get(cur, 0.0) >= w.vault_total(cur) - 1e-6, (
            f"UNDER VAULT seed={seed} step={step} cur={cur}: got={got.get(cur, 0.0)} < vault={w.vault_total(cur)}"
        )


def _toggle_tab(w: PlayerWorld, rng: random.Random, *, live: bool) -> None:
    tab = rng.choice(["Dump", "Essence"])
    if tab in w.tracked_tabs:
        w.tracked_tabs.remove(tab)
    else:
        w.tracked_tabs.append(tab)
    if live:
        w.sync_tabs()
    else:
        w.reapply_cached_tabs()


def _adv_collect(w: PlayerWorld, rng: random.Random, *, partial: bool) -> None:
    pending = sorted({s.cur for s in w.sales if not s.collected})
    if not pending:
        return
    cur = rng.choice(pending)
    dest = "Vault" if cur in MANAGED else "Essence"
    stale = rng.random() < 0.3
    if partial:
        w.collect_partial_currency(cur, dest_tab=dest, stale_indexed=stale)
    else:
        w.collect_currency(cur, dest_tab=dest, stale_indexed=stale)


def _adv_spend(w: PlayerWorld, rng: random.Random, pool: list[str]) -> None:
    cur = rng.choice(pool)
    cur_v = w.tabs["Vault"].get(cur, 0.0)
    if cur_v > 0:
        amt = cur_v if rng.random() < 0.3 else float(rng.randint(1, int(cur_v)))
        w.spend_currency(cur, amt, from_tab="Vault", stale_indexed=(rng.random() < 0.3))


def _adv_add_bar_retry(
    w: PlayerWorld, rng: random.Random, pool: list[str], seed: int, step: int
) -> None:
    cur = rng.choice(pool)
    delta = float(rng.randint(1, 5))
    cur_h = w.holdings()
    for _ in range(2):
        db.set_capital(
            {**cur_h, cur: cur_h.get(cur, 0.0) + delta},
            [],
            deltas={cur: delta},
            delta_id=f"fuzz-{seed}-{step}",
            league=LEAGUE,
            now_dt=w.pc_now,
        )
    w.recounted_override[cur] = delta


def _adv_teardown(w: PlayerWorld) -> None:
    prev_tracked = list(w.tracked_tabs)
    w.tracked_tabs = []
    w.sync_tabs()
    w.advance(minutes=2)
    w.tracked_tabs = prev_tracked or ["Vault"]
    w.sync_tabs()
    w.recounted_override.clear()
    w.stale_since_sync.clear()


def _adv_sync_live(w: PlayerWorld, pool: list[str], seed: int, step: int) -> None:
    w.sync_tabs()
    _assert_adv_sync_invariants(w, pool, seed, step)
    w.stale_since_sync.clear()


def _adv_force_sync(w: PlayerWorld) -> None:
    w.sync_tabs(force=True)
    w.recounted_override.clear()
    w.stale_since_sync.clear()


def _run_adv_action(
    w: PlayerWorld,
    rng: random.Random,
    seed: int,
    step: int,
    pool: list[str],
    all_tab_curs: list[str],
    action: str,
) -> None:
    handlers = {
        "sale": lambda: w.sell_item(
            rng.choice(all_tab_curs), float(rng.randint(1, 20))
        ),
        "collect_one": lambda: _adv_collect(w, rng, partial=False),
        "collect_partial": lambda: _adv_collect(w, rng, partial=True),
        "map_drop_any": lambda: w.deposit_map_loot(
            (cur := rng.choice(all_tab_curs)),
            float(rng.randint(1, 25)),
            dest_tab=(rng.choice(["Vault", "Dump"]) if cur in MANAGED else "Essence"),
            stale_indexed=(rng.random() < 0.3),
        ),
        "spend_any": lambda: _adv_spend(w, rng, pool),
        "sync_live": lambda: _adv_sync_live(w, pool, seed, step),
        "ingest": w.ingest_sales,
        "toggle_custom_tab_reapply": lambda: _toggle_tab(w, rng, live=False),
        "toggle_custom_tab_live": lambda: _toggle_tab(w, rng, live=True),
        "clock_skew_change": lambda: w.set_skew(rng.choice([0.0, 0.0, 1200.0, -600.0])),
        "add_bar_retry": lambda: _adv_add_bar_retry(w, rng, pool, seed, step),
        "force_sync": lambda: _adv_force_sync(w),
        "teardown_and_resync": lambda: _adv_teardown(w),
    }
    handlers[action]()


@pytest.mark.parametrize("seed", range(50))
def test_fuzz_adversarial_sessions_strict_invariants(seed: int) -> None:
    """50 adversarial sessions (50 events each = 2,500 events) verifying safety invariants at
    every live sync and exact convergence to tracked-tabs totals after end-of-session collection."""
    setup_function()
    rng = random.Random(20_000 + seed)
    w = PlayerWorld(skew_s=rng.choice([0.0, 0.0, 1800.0, -900.0]))
    pool = sorted(MANAGED)
    all_tab_curs = pool + list(CUSTOM_CURS)

    for cur in pool:
        if rng.random() < 0.6:
            w.deposit_map_loot(cur, float(rng.randint(5, 80)))
    w.manual_holdings["mirror-shard"] = 7.0
    w.sync_tabs()
    entries = dict(w.holdings())
    entries["mirror-shard"] = 7.0
    db.set_capital(entries, ["mirror-shard"], league=LEAGUE, now_dt=w.pc_now)
    w.ingest_sales()

    actions = [
        "sale",
        "collect_one",
        "collect_partial",
        "map_drop_any",
        "spend_any",
        "sync_live",
        "ingest",
        "toggle_custom_tab_reapply",
        "toggle_custom_tab_live",
        "clock_skew_change",
        "add_bar_retry",
        "force_sync",
        "teardown_and_resync",
    ]
    weights = [15, 10, 6, 14, 12, 14, 12, 5, 5, 4, 4, 4, 2]
    for step in range(50):
        w.advance(minutes=rng.randint(1, 30))
        act = rng.choices(actions, weights=weights, k=1)[0]
        _run_adv_action(w, rng, seed, step, pool, all_tab_curs, act)

    w.advance(minutes=10)
    w.set_skew(0.0)
    w.tracked_tabs = ["Vault", "Dump", "Essence"]
    for cur in sorted({s.cur for s in w.sales if not s.collected}):
        w.collect_currency(
            cur,
            dest_tab=("Vault" if cur in MANAGED else "Essence"),
            stale_indexed=False,
        )
    if w.wiped_from_zero_between_syncs:
        cur_h = w.holdings()
        zeroed = [c for c in w.wiped_from_zero_between_syncs if w.vault_total(c) == 0]
        for c in zeroed:
            cur_h.pop(c, None)
        db.set_capital(cur_h, zeroed, league=LEAGUE, now_dt=w.pc_now)
    w.advance(minutes=2)
    w.sync_tabs(force=True)
    w.ingest_sales()
    got_final = w.holdings()
    assert got_final.get("mirror-shard") == 7.0
    for cur in all_tab_curs:
        expected = w.vault_total(cur)
        assert got_final.get(cur, 0.0) == pytest.approx(expected), (
            f"CONVERGENCE FAIL seed={seed} cur={cur}: got={got_final.get(cur, 0.0)} expected={expected}"
        )


@pytest.mark.parametrize("seed", range(40))
def test_fuzz_sync_vs_ingest_order_commutativity(seed: int) -> None:
    """30 randomized multi-currency scenarios verifying that `(sync_then_ingest)` and
    `(ingest_then_sync)` converge to identical final holdings."""
    rng = random.Random(30_000 + seed)
    pool = sorted(MANAGED)
    init_vault = {c: float(rng.randint(0, 100)) for c in pool}
    events = []
    t_offset = 5
    for _ in range(rng.randint(2, 6)):
        t_offset += rng.randint(2, 20)
        events.append((t_offset, rng.choice(pool), float(rng.randint(1, 15))))
    # Pick 0..2 currencies that change in Vault after sales (either collected or spent to 0)
    changed_curs = rng.sample(pool, k=rng.randint(0, 2))
    changed_mode = {c: rng.choice(["collect", "wipe"]) for c in changed_curs}

    outcomes: list[dict[str, float]] = []
    for order in ("sync_first", "ingest_first"):
        setup_function()
        w = PlayerWorld()
        for c, q in init_vault.items():
            if q > 0:
                w.deposit_map_loot(c, q)
        w.sync_tabs()
        w.ingest_sales()

        base_t = w.site_now
        for mins, cur, amt in events:
            w.site_now = base_t + timedelta(minutes=mins)
            w.sell_item(cur, amt)

        w.advance(minutes=5)
        for cur, mode in changed_mode.items():
            if mode == "collect":
                w.collect_currency(cur)
            else:
                w.spend_currency(cur, w.vault_total(cur))
        w.advance(minutes=2)

        if order == "sync_first":
            w.sync_tabs()
            w.ingest_sales()
        else:
            w.ingest_sales()
            w.sync_tabs()
        outcomes.append(w.holdings())

    assert outcomes[0] == outcomes[1], (
        f"ORDER MISMATCH seed={seed}: sync_first={outcomes[0]} vs ingest_first={outcomes[1]}"
    )
