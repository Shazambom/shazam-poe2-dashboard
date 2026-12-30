"""Batch 5 — the backend owns the ONE pathofexile.com rate budget (audit F-E1).

Electron's live-search engine reserves a slot via POST /api/ratelimits/acquire before each trade
fetch/whisper and reports the response's X-Rate-Limit headers via POST /api/ratelimits/observe,
so both processes share gateway.Policy state instead of each parsing headers alone.

    DATA_DIR=$(mktemp -d) MARKET_SEED= python -m pytest backend/tests/test_ratelimits_api.py -q
"""

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from starlette.testclient import TestClient

from app import gateway
from app.main import app

client = TestClient(app)


def _fresh(name):
    p = gateway.POLICIES[name]
    p.penalty_until = 0.0
    p.limiter = gateway.Limiter(p.rates)
    return p


def test_trade_fetch_and_whisper_policies_exist_with_the_trade_host():
    for name in ("trade-fetch", "trade-whisper"):
        assert "www.pathofexile.com" in gateway.POLICIES[name].hosts
    # host lookup without an override still resolves to the exchange policy (first match)
    assert (
        gateway.policy_for(
            "https://www.pathofexile.com/api/trade2/exchange/poe2/X"
        ).name
        == "trade"
    )


def test_acquire_is_non_blocking_and_refuses_when_the_window_is_spent():
    p = _fresh("trade-whisper")
    ok = [
        client.post("/api/ratelimits/acquire", json={"policy": "trade-whisper"}).json()
        for _ in range(3)
    ]
    assert ok[0]["ok"] is True
    refused = [r for r in ok if not r["ok"]]
    assert refused, "the conservative default (1 per 2s) must refuse a burst"
    assert refused[0]["retry_after_s"] > 0
    assert p.requests >= 1


def test_acquire_refuses_during_a_penalty():
    p = _fresh("trade-fetch")
    p.penalize(30, "test")
    r = client.post("/api/ratelimits/acquire", json={"policy": "trade-fetch"}).json()
    assert r["ok"] is False and 25 < r["retry_after_s"] <= 31
    p.penalty_until = 0.0


def test_observe_applies_headers_and_429s():
    p = _fresh("trade-fetch")
    r = client.post(
        "/api/ratelimits/observe",
        json={
            "policy": "trade-fetch",
            "status": 200,
            "headers": {
                "X-Rate-Limit-Rules": "Ip",
                "X-Rate-Limit-Ip": "12:6:60,16:12:120",
                "X-Rate-Limit-Ip-State": "1:6:0,1:12:0",
            },
        },
    )
    assert r.status_code == 200 and r.json()["ok"] is True
    assert p.advertised == [(12, 6, 60), (16, 12, 120)]
    r = client.post(
        "/api/ratelimits/observe",
        json={"policy": "trade-fetch", "status": 429, "headers": {"Retry-After": "20"}},
    )
    assert r.json()["ok"] is True
    assert p.penalty_until - time.time() > 15
    p.penalty_until = 0.0


def test_unknown_policy_is_404():
    assert (
        client.post("/api/ratelimits/acquire", json={"policy": "nope"}).status_code
        == 404
    )
    assert (
        client.post(
            "/api/ratelimits/observe",
            json={"policy": "nope", "status": 200, "headers": {}},
        ).status_code
        == 404
    )


def test_hint_folds_an_external_request_into_the_budget_without_penalising():
    """Batch 4-B: an EE2 price check on the same account/IP spends a slot Arbiter didn't make."""
    p = _fresh("trade-fetch")
    p.rates = [
        gateway.Rate(1, gateway.Duration.SECOND)
    ]  # pin the rule: earlier tests may have re-advertised it
    p.limiter = gateway.Limiter(p.rates)
    before = p.requests
    r = client.post("/api/ratelimits/hint", json={"policy": "trade-fetch"}).json()
    assert r["ok"] is True and p.requests == before + 1
    # the slot really is gone: an immediate reservation on the 1/s rule is refused, with no penalty
    assert (
        client.post("/api/ratelimits/acquire", json={"policy": "trade-fetch"}).json()[
            "ok"
        ]
        is False
    )
    assert p.penalty_until == 0.0
    assert (
        client.post("/api/ratelimits/hint", json={"policy": "nope"}).status_code == 404
    )


def test_trade_history_policy_starts_very_conservative():
    """The history endpoint penalises for ~1 h and the budget is shared by every machine on the account."""
    p = gateway.POLICIES["trade-history"]
    assert "www.pathofexile.com" in p.hosts
    slowest = max(r.interval for r in p.rates)
    assert slowest >= gateway.Duration.MINUTE * 5, (
        "no more than one history fetch per 5 minutes by default"
    )


def test_trade_search_policy_is_slow_and_reachable_from_electron():
    """Strat Calculator's unique price floor: one item search per unique, background-only, so it starts
    slower than anything a person clicking would do; headers can only tighten or loosen it from there."""
    p = _fresh("trade-search")
    assert "www.pathofexile.com" in p.hosts
    assert min(r.interval / 1000 / r.limit for r in p.rates) >= 10, (
        "at most one search per 10 s on any rule"
    )
    assert (
        client.post("/api/ratelimits/acquire", json={"policy": "trade-search"}).json()[
            "ok"
        ]
        is True
    )
    assert (
        client.post("/api/ratelimits/acquire", json={"policy": "trade-search"}).json()[
            "ok"
        ]
        is False
    ), "the second waits"


# Headroom (owner, 2026-10-03: "we should be aware of our headroom"). Reprice's extra listing fetches are a
# nice-to-have, so they ask for spare capacity: refused unless every window the site reports has at least that
# share free. The counts come from the site's own state headers — including the user's own browsing, which the
# trade tap reports through /observe — and a window that has rolled over since it was reported counts as free.
def _observe(p, state, limits="6:4:60,12:12:120", ago=0.0):
    p.observe_headers(
        200,
        {
            "X-Rate-Limit-Rules": "Account",
            "X-Rate-Limit-Account": limits,
            "X-Rate-Limit-Account-State": state,
        },
    )
    p.penalty_until = 0.0
    p.last_states_at -= ago


def test_headroom_is_the_tightest_reported_window():
    p = _fresh("trade-fetch")
    _observe(p, "3:4:0,2:12:0")
    assert (
        abs(p.headroom() - 0.5) < 1e-9
    )  # 3 of 6 in the 4 s window; 2 of 12 in the 12 s window
    p2 = _fresh("trade-whisper")
    p2.last_states = []
    assert p2.headroom() == 1.0, "nothing reported yet"


def test_a_window_that_rolled_over_since_it_was_reported_counts_as_free():
    p = _fresh("trade-fetch")
    _observe(
        p, "3:4:0,2:12:0", ago=5
    )  # 5 s ago: the 4 s window has rolled, the 12 s one has not
    assert abs(p.headroom() - (1 - 2 / 12)) < 1e-9
    _observe(p, "3:4:0,2:12:0", ago=13)
    assert p.headroom() == 1.0


def test_a_spare_request_is_refused_without_headroom_and_takes_no_slot():
    p = _fresh("trade-fetch")
    _observe(p, "4:4:0,2:12:0")  # 4 of 6: a third free
    before = p.requests
    r = client.post(
        "/api/ratelimits/acquire", json={"policy": "trade-fetch", "spare": 0.5}
    ).json()
    assert r["ok"] is False and 1 <= r["retry_after_s"] <= 4, r
    assert p.requests == before, "a refusal spends nothing"
    assert (
        client.post("/api/ratelimits/acquire", json={"policy": "trade-fetch"}).json()[
            "ok"
        ]
        is True
    ), "ordinary requests are unaffected"


def test_a_spare_request_goes_through_with_headroom():
    p = _fresh("trade-fetch")
    _observe(p, "1:4:0,1:12:0")
    assert (
        client.post(
            "/api/ratelimits/acquire", json={"policy": "trade-fetch", "spare": 0.5}
        ).json()["ok"]
        is True
    )


def test_long_window_spare_caps_at_policy_safety_while_burst_stays_strict():
    p = _fresh("trade-fetch")
    # Burst windows (<60s) enforce full spare=0.7 (3/6 = 50% free < 70% -> refused).
    _observe(p, "3:4:0,1:12:0,20:300:0", limits="6:4:60,16:12:120,100:300:300")
    r_burst = client.post(
        "/api/ratelimits/acquire", json={"policy": "trade-fetch", "spare": 0.7}
    ).json()
    assert r_burst["ok"] is False

    # Long windows (>=60s) cap spare at policy.safety (0.5): 40/100 (60% free >= 50%) is admitted,
    # while 51/100 (49% free < 50%) is refused.
    _observe(p, "1:4:0,1:12:0,40:300:0", limits="6:4:60,16:12:120,100:300:300")
    r_long_ok = client.post(
        "/api/ratelimits/acquire", json={"policy": "trade-fetch", "spare": 0.7}
    ).json()
    assert r_long_ok["ok"] is True

    _observe(p, "1:4:0,1:12:0,51:300:0", limits="6:4:60,16:12:120,100:300:300")
    r_long_full = client.post(
        "/api/ratelimits/acquire", json={"policy": "trade-fetch", "spare": 0.7}
    ).json()
    assert r_long_full["ok"] is False


# Found measuring "Find cheapest" (2026-10-03): the site's real rules, halved, are not a rate list pyrate-limiter accepts
# (it wants longer windows to have larger limits and a lower rate), so building the limiter threw and the policy kept
# its defaults while reporting the new rules. Search: 3/5s 8/10s 15/60s 60/300s 600/3h → halved 1/5s 4/10s …; fetch has
# two 4-second rules. The derived list keeps every rule that can bind and drops only the ones a stricter rule implies.
SEARCH_HEADERS = {
    "X-Rate-Limit-Rules": "Ip",
    "X-Rate-Limit-Ip": "3:5:60,8:10:60,15:60:120,60:300:1800,600:10800:3600",
    "X-Rate-Limit-Ip-State": "1:5:0,1:10:0,1:60:0,1:300:0,1:10800:0",
}
FETCH_HEADERS = {
    "X-Rate-Limit-Rules": "Account,Ip",
    "X-Rate-Limit-Account": "6:4:10,16:12:60",
    "X-Rate-Limit-Account-State": "1:4:0,1:12:0",
    "X-Rate-Limit-Ip": "12:4:60,100:300:300,1000:10800:1800",
    "X-Rate-Limit-Ip-State": "1:4:0,1:300:0,1:10800:0",
}


def _rates(p):
    return [(r.limit, r.interval // 1000) for r in p.rates]


def test_the_sites_real_search_rules_become_a_working_limiter():
    p = _fresh("trade-search")
    p.observe_headers(200, SEARCH_HEADERS)
    p.penalty_until = 0.0
    assert _rates(p) == [
        (1, 5),
        (7, 60),
        (30, 300),
        (300, 10800),
    ]  # 4/10s is implied by 1/5s
    assert p.limiter.try_acquire("trade-search", blocking=False) is True
    assert p.limiter.try_acquire("trade-search", blocking=False) is False, (
        "the limiter really is the new one (1 per 5 s)"
    )


def test_the_sites_real_fetch_rules_become_a_working_limiter():
    p = _fresh("trade-fetch")
    p.observe_headers(200, FETCH_HEADERS)
    p.penalty_until = 0.0
    # 2026-12-14: 0.3.24-beta.1 ran listing fetches at 80% of the advertised limit; the owner was rate limited
    # "almost instantly" and an audit found 80% is exactly where the site-state hold (STATE_HOLD) penalises.
    # Back to half, as every other policy and every release before it.
    assert _rates(p) == [
        (3, 4),
        (8, 12),
        (50, 300),
        (500, 10800),
    ]  # the two 4-second rules: the stricter one
    assert [p.limiter.try_acquire("trade-fetch", blocking=False) for _ in range(4)] == [
        True,
        True,
        True,
        False,
    ]


def test_only_listing_fetches_run_above_half_of_the_advertised_limit():
    # The name is beta.1's; the rule it pinned was reverted the same day (see the test above): no policy runs
    # above half, and a policy's share always stays under the site-state hold.
    assert {p.safety for p in gateway.POLICIES.values()} == {gateway.SAFETY}
    assert gateway.SAFETY == 0.5 < gateway.STATE_HOLD
    # The trade policies answer for the new trade site's host too.
    for name in ("trade-fetch", "trade-search", "trade-whisper", "trade-history"):
        assert "pathofexile2.com" in gateway.POLICIES[name].hosts, name


def test_a_full_limiter_says_retry_after_its_shortest_window_not_thirty_seconds():
    p = _fresh("trade-search")
    p.observe_headers(200, SEARCH_HEADERS)
    p.penalty_until = 0.0
    assert (
        client.post("/api/ratelimits/acquire", json={"policy": "trade-search"}).json()[
            "ok"
        ]
        is True
    )
    r = client.post("/api/ratelimits/acquire", json={"policy": "trade-search"}).json()
    assert r["ok"] is False and r["retry_after_s"] == 5.0, r


# Review (2026-10-03): when a longer rule is the full one, "retry in" must be how long until a slot really frees — not
# the shortest window (callers came back early and were refused again). pyrate-limiter reports the exact wait.
def test_retry_after_is_the_real_wait_when_a_long_rule_is_full():
    p = _fresh("trade-search")
    p.rates = gateway._rate_chain([(1, 2), (3, 60)])
    p.limiter = gateway.Limiter(p.rates)
    p.last_states = []
    for _ in range(3):
        while p.try_acquire_now() > 0:
            time.sleep(0.2)
    time.sleep(2.2)  # the 2 s rule has room again; only the 60 s rule is full
    r = client.post("/api/ratelimits/acquire", json={"policy": "trade-search"}).json()
    assert r["ok"] is False and r["retry_after_s"] >= 25, (
        r
    )  # the 60 s rule is the full one (capped at 30)


# Review: a rule a shorter one does not imply must not be dropped. When windows don't divide, a sliding shorter rule
# can let more through than the longer allows (3/4s puts 6 inside 5 s); the shorter rule is tightened instead so the
# longer one holds, and the chain stays one pyrate-limiter accepts.
def test_rate_chain_never_loosens_a_rule_it_drops():
    assert [
        (r.limit, r.interval // 1000) for r in gateway._rate_chain([(3, 4), (4, 5)])
    ] == [(2, 4)]  # ≤4 in any 5 s
    assert [
        (r.limit, r.interval // 1000) for r in gateway._rate_chain([(7, 4), (20, 10)])
    ] == [(6, 4)]  # ≤18 ≤ 20 in 10 s
    # today's real rules are unchanged: 1 per 5 s already implies ≤ 2 in 10 s (under 4)
    assert [
        (r.limit, r.interval // 1000)
        for r in gateway._rate_chain(
            [(1, 5), (4, 10), (7, 60), (30, 300), (300, 10800)]
        )
    ] == [(1, 5), (7, 60), (30, 300), (300, 10800)]
    assert [
        (r.limit, r.interval // 1000)
        for r in gateway._rate_chain([(3, 4), (6, 4), (8, 12), (50, 300), (500, 10800)])
    ] == [(3, 4), (8, 12), (50, 300), (500, 10800)]


def test_observe_2xx_refreshes_session_last_ok_with_throttle():
    from app import secrets

    def last_ok():
        saved = secrets.load("poesessid")
        assert saved is not None
        return saved["last_ok"]

    prev = secrets.load("poesessid")
    try:
        stale_ts = time.time() - 3600
        secrets.store(
            "poesessid", {"cookie": "abc", "set_at": stale_ts, "last_ok": stale_ts}
        )
        # Non-2xx does not bump last_ok
        r429 = client.post(
            "/api/ratelimits/observe",
            json={
                "policy": "trade-fetch",
                "status": 429,
                "headers": {"Retry-After": "1"},
            },
        )
        assert r429.status_code == 200
        assert last_ok() == stale_ts
        gateway.POLICIES["trade-fetch"].penalty_until = 0.0

        # Anonymous / IP-only 200 on public trade-search or trade-fetch does NOT bump last_ok
        r_anon_empty = client.post(
            "/api/ratelimits/observe",
            json={"policy": "trade-fetch", "status": 200, "headers": {}},
        )
        assert r_anon_empty.status_code == 200
        assert last_ok() == stale_ts

        r_anon_ip = client.post(
            "/api/ratelimits/observe",
            json={"policy": "trade-search", "status": 200, "headers": SEARCH_HEADERS},
        )
        assert r_anon_ip.status_code == 200
        assert last_ok() == stale_ts

        # Non-trade policy 200 does NOT bump last_ok
        r_scout = client.post(
            "/api/ratelimits/observe",
            json={"policy": "poe2scout", "status": 200, "headers": FETCH_HEADERS},
        )
        assert r_scout.status_code == 200
        assert last_ok() == stale_ts

        # Authenticated 200 carrying X-Rate-Limit-Account headers DOES bump stale last_ok
        r200 = client.post(
            "/api/ratelimits/observe",
            json={"policy": "trade-fetch", "status": 200, "headers": FETCH_HEADERS},
        )
        assert r200.status_code == 200
        bumped = last_ok()
        assert bumped > stale_ts + 3500

        # Immediate second authenticated 200 is throttled (min_interval_s=60)
        r200b = client.post(
            "/api/ratelimits/observe",
            json={"policy": "trade-fetch", "status": 200, "headers": FETCH_HEADERS},
        )
        assert r200b.status_code == 200
        assert last_ok() == bumped

        # Auth-only policy (trade-history) 200 bumps stale last_ok even without explicit Account header
        secrets.store(
            "poesessid", {"cookie": "abc", "set_at": stale_ts, "last_ok": stale_ts}
        )
        r_hist = client.post(
            "/api/ratelimits/observe",
            json={"policy": "trade-history", "status": 200, "headers": {}},
        )
        assert r_hist.status_code == 200
        assert last_ok() > stale_ts + 3500
    finally:
        if prev is None:
            secrets.clear("poesessid")
        else:
            secrets.store("poesessid", prev)


# Owner, 2026-12-14: "add a warning on the live search page that only shows up if the app knows its pushing
# 80% of the rate limit with the live searches". The app knows from the site's own counters on listing fetches.
def test_pressure_is_the_fullest_long_window_the_site_reported():
    p = _fresh("trade-fetch")
    p.last_states = []
    assert p.pressure() == 0.0, "nothing reported yet"
    limits = "6:4:10,100:300:300,1000:10800:1800"
    _observe(p, "5:4:0,40:300:0,850:10800:0", limits=limits)
    assert abs(p.pressure() - 0.85) < 1e-9, "the three-hour window is the fullest"
    # A burst inside the 4-second window is not pressure: it is gone before anyone could act on it.
    _observe(p, "6:4:0,10:300:0,100:10800:0", limits=limits)
    assert abs(p.pressure() - 0.1) < 1e-9
    # A window that has rolled over since it was reported no longer counts.
    _observe(p, "1:4:0,90:300:0,100:10800:0", limits=limits)
    assert abs(p.pressure() - 0.9) < 1e-9
    assert abs(p.pressure(now=p.last_states_at + 301) - 0.1) < 1e-9
    assert p.to_json()["pressure"] == round(p.pressure(), 3)
    # The page is given the answer, not the arithmetic: near the limit once the site's counter reaches the
    # share this budget stops at (half): from there the app refuses listings.
    assert p.to_json()["near_limit"] is True  # 0.9 of the five-minute window
    _observe(p, "1:4:0,49:300:0,100:10800:0", limits=limits)
    assert p.to_json()["near_limit"] is False
    _observe(p, "1:4:0,50:300:0,100:10800:0", limits=limits)
    assert p.to_json()["near_limit"] is True
    # ...and in the shape the page reads it: /api/ratelimits -> policies -> trade-fetch.
    assert (
        client.get("/api/ratelimits").json()["policies"]["trade-fetch"]["near_limit"]
        is True
    )
    p.penalty_until = 0.0


def test_a_429_answers_how_long_it_refuses_for_and_reads_the_sites_own_penalty():
    """Review, 2026-12-14: the trade tap worked the wait out in JS (CLAUDE.md: the budget is the one reader of
    the site's headers). The observe answer carries it; with no Retry-After the wait is the longest penalty the
    site's counters name, not a flat minute."""
    p = _fresh("trade-search")
    r = client.post(
        "/api/ratelimits/observe",
        json={
            "policy": "trade-search",
            "status": 429,
            "headers": {"Retry-After": "42"},
        },
    )
    assert 42 < r.json()["penalty_remaining_s"] <= 43
    p.penalty_until = 0.0
    r = client.post(
        "/api/ratelimits/observe",
        json={
            "policy": "trade-search",
            "status": 429,
            "headers": {"X-Rate-Limit-Account-State": "4:5:120,1:60:0"},
        },
    )
    assert 120 < r.json()["penalty_remaining_s"] <= 121
    p.penalty_until = 0.0
    r = client.post(
        "/api/ratelimits/observe",
        json={"policy": "trade-search", "status": 429, "headers": {}},
    )
    assert 60 < r.json()["penalty_remaining_s"] <= 61
    p.penalty_until = 0.0
    r = client.post(
        "/api/ratelimits/observe",
        json={"policy": "trade-search", "status": 200, "headers": {}},
    )
    assert r.json()["penalty_remaining_s"] == 0


def test_the_new_trade_host_without_an_override_is_the_strict_exchange_policy():
    """Review, 2026-12-14: pathofexile2.com was on the fetch/whisper/search policies only, so a host lookup fell
    through to the looser listing-fetch budget."""
    assert (
        gateway.policy_for("https://pathofexile2.com/api/trade/exchange/poe2/X").name
        == "trade"
    )


def test_currency_tab_spare_07_leaves_a_live_fetch_slot_free_under_real_fetch_rules():
    """Currency tab sync runs at spare=0.7 on trade-fetch (6:4:10 advertised -> 3:4 local):
    after 2 hits, spare=0.7 refuses a 3rd background hit so a live-search ping (spare=0) still acquires."""
    p = _fresh("trade-fetch")
    p.observe_headers(
        200,
        {
            **FETCH_HEADERS,
            "X-Rate-Limit-Account-State": "2:4:0,2:12:0",
            "X-Rate-Limit-Ip-State": "2:4:0,2:300:0,2:10800:0",
        },
    )
    p.penalty_until = 0.0
    bg = client.post(
        "/api/ratelimits/acquire", json={"policy": "trade-fetch", "spare": 0.7}
    ).json()
    assert bg["ok"] is False and bg["retry_after_s"] > 0
    live = client.post("/api/ratelimits/acquire", json={"policy": "trade-fetch"}).json()
    assert live["ok"] is True
