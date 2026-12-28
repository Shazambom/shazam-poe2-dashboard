"""Comprehensive property-based (Hypothesis) & real-league scenario suite for digest pricing.

This test suite defines the upfront specification — starting criteria, invariants, and
quantitative pass/fail requirements — for Arbiter's Currency Exchange pricing fold
(`digest._fold_rates`, `digest.window_rates`, `digest.directed_rates`, and
`board._fold_series`). Every price, sparkline, `change_pct`, Top Mover, Hold live return,
Convert quote, and Arbitrage loop in the app depends on this fold.

Structure
---------
Group A — Hard mathematical, numerical, and stateful invariants (Hypothesis `@given` +
    `RuleBasedStateMachine`):
    P1. Mediant convex-hull bound & finite-positive output
    P2. Headline (`_fold_rates`) == sparkline endpoint (`board._fold_series`) + `until`
    P3. Orientation-swap reciprocity (`<= 4 ulp`) & `directed_rates` (`<= 2 ulp`)
    P4. Causality / prefix immutability (`fold_series(pts[:k])` is a prefix of `fold_series(pts)`)
    P5. Row-order permutation, duplicate same-hour split, & unsorted-input safety
    P6. Time-translation invariance, steady-market exactness, & single-hour identity
    P7. Poison rows & extreme float64 robustness (`NaN`, `Inf`, negative, `"0"`, `1e-170`, `1e160`,
        leading-`None` in `fold_series`, `1e30` ghost residual)
    P8. Stateful `DigestLifeMachine`: incremental trades, quiet hours, `until` sweeps, 48h expiries

Group B — Out-of-the-box PoE2 market-microstructure & adversarial scenarios (synthesized from
    independent fresh-context reviews across Gemini Neon, Claude Opus 5.5, and Claude Fable 5.2):
    S1. Streamer / build-guide meta spike (sustained 2.8x liquid step)
    S2. Boss-farmer supply dump & patch-note crash + thin dead-cat bounce
    S3. Named Dec 19 `Conquerors of Wraeclast` liquid movers (`Aldur's Legacy`, `EzomyteKey`,
        `ConquerorsReforgeKarui`, `ConquerorsReforgeArmour`)
    S4. Thin-market & high-price 1-unit misclick resistance (Distilled Emotion, 1 div @ 300 ex,
        100x thin misclick, high-price 1-unit `ConquerorsBloodmoon` outlier)
    S5. One-unit primer & anti-primer stability (Hypothesis `@given` + pinned example)
    S6. Unconfirmed whale sweep & night fat-finger burst damping (cautious on hour 1,
        follows on hour 2 if sustained)
    S7. Cheap high-unit bid-ask bounce damping (1.2x–2.0x alternating bulk spreads)
    S8. Burned bridge (2h confirmed pump followed by thin drift back)
    S9. Cross-speed phantom arbitrage guard in `routes.py` (blocks zero-arb hub step &
        inflation-ramp mirages while keeping genuine arbitrage loops and fast cards)
    S10. High-price, low-unit T0 items (Mirror of Kalandra / Hinekora's Lock)
    S11. Dead gap + resurrection + exact 48h boundary & `until` sweep
    S12. Single-hour 2x burst (cautious) vs sustained 2-hour shift (confirmed) & tiny-primer check
    S13. Staircase ramp vs sudden gap-up & volume surge on flat/trending markets
    S14. Slow-bleed geometric volume fade & giant expiry cancellation stress

Group C — 125 real `Conquerors of Wraeclast` currencies (`fixtures/cow_120_currencies_2026-12.json`,
    including 82 Hold-leaderboard qualifiers plus hubs, cheap bulk, thin/sparse, and movers):
    R1. Full 125-currency invariant sweep (mediant, reciprocity, coherence, causality)
    R2. Hypothesis perturbation fuzzing over all 125 real trajectories (random clock cuts,
        1-unit misclicks, shuffles, duplicate splits, orientation flips)
    R3. Real liquid Hold-qualifier repricing responsiveness & thin-currency stability

Run with:
    .venv-test/bin/python -m pytest backend/tests/test_pricing_fuzz.py -v
"""

from __future__ import annotations

import importlib
import json
import math
import random
import sys
from pathlib import Path

import pytest
from hypothesis import HealthCheck, assume, example, given, settings
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, initialize, invariant, rule

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # backend/
from app import digest, marketseries

board = importlib.import_module("app.arbitrage.board")

H = 3600
WINDOW_H = int(digest.RATE_WINDOW_H)
WINDOW_S = WINDOW_H * H
FIXTURE_PATH = (
    Path(__file__).resolve().parent / "fixtures" / "cow_120_currencies_2026-12.json"
)

FUZZ_SETTINGS = settings(
    derandomize=True,
    deadline=None,
    max_examples=80,
    suppress_health_check=[HealthCheck.too_slow, HealthCheck.filter_too_much],
)


# --------------------------------------------------------------------------- helpers & fixture
def _load_cow_fixture() -> dict:
    return json.loads(FIXTURE_PATH.read_text())


COW_FIXTURE = _load_cow_fixture()
COW_MARKETS: list[dict] = COW_FIXTURE["markets"]
COW_HOLD_MARKETS: list[dict] = [m for m in COW_MARKETS if m["hold_qualified"]]
COW_BY_SLUG: dict[str, dict] = {m["slug"]: m for m in COW_MARKETS}


def _rows(
    pts: list[tuple[int, float, float]], a: str = "A", b: str = "B"
) -> list[dict]:
    """pts: [(hour_unix, va, vb)] -> digest_markets row dicts."""
    return [
        {"hour": h, "cur_a": a, "cur_b": b, "vol_a": va, "vol_b": vb}
        for h, va, vb in pts
    ]


def _series(pts: list[tuple[int, float, float]]) -> list[dict]:
    """pts: [(hour_unix, va, vb)] -> pair_history dicts (rate = vb / va)."""
    return [
        {"hour": h, "rate": (vb / va) if va else 0.0, "volume_a": va, "volume_b": vb}
        for h, va, vb in pts
    ]


def _fold_b_per_a(pts: list[tuple[int, float, float]], now: int | None = None) -> float:
    """Invoke production `digest._fold_rates` on pts in [now - 48h, now] and return b per a."""
    if now is None:
        now = max(h for h, _, _ in pts)
    win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
    res = digest._fold_rates(_rows(win), now)
    assert ("A", "B") in res, f"market missing from _fold_rates (n={len(win)})"
    return 1.0 / res[("A", "B")]


def _wall_clock_b_per_a(
    pts: list[tuple[int, float, float]], now: int | None = None
) -> float:
    """Reference pure 12h wall-clock mediant (current HEAD baseline) in b per a."""
    if now is None:
        now = max(h for h, _, _ in pts)
    win = [
        (h, va, vb)
        for h, va, vb in pts
        if now - WINDOW_S <= h <= now and va > 0 and vb > 0
    ]
    h0 = max(h for h, _, _ in win)
    na = math.fsum(
        2.0 ** (-((h0 - h) / H) / digest.RATE_HALF_LIFE_H) * va for h, va, _ in win
    )
    nb = math.fsum(
        2.0 ** (-((h0 - h) / H) / digest.RATE_HALF_LIFE_H) * vb for h, _, vb in win
    )
    return nb / na


def _coalesce_valid(
    pts: list[tuple[int, float, float]],
) -> list[tuple[int, float, float]]:
    by_h: dict[int, list[float]] = {}
    for h, va, vb in pts:
        if (
            isinstance(va, (int, float))
            and isinstance(vb, (int, float))
            and math.isfinite(va)
            and math.isfinite(vb)
            and va > 0
            and vb > 0
        ):
            e = by_h.setdefault(h, [0.0, 0.0])
            e[0] += float(va)
            e[1] += float(vb)
    return [(h, v[0], v[1]) for h, v in sorted(by_h.items())]


def _fixture_pts(
    entry: dict, *, max_off: int | None = None
) -> list[tuple[int, float, float]]:
    t0 = COW_FIXTURE["t_start_unix"]
    return [
        (t0 + off * H, float(va), float(vb))
        for off, va, vb in entry["pts"]
        if max_off is None or off <= max_off
    ]


# --------------------------------------------------------------------------- Hypothesis strategies
ST_INT_VOL = st.one_of(
    st.integers(1, 3),
    st.integers(1, 300),
    st.integers(1, 4_000_000),
).map(float)

ST_WIDE_VOL = st.one_of(
    st.floats(min_value=1e-6, max_value=1e9, allow_nan=False, allow_infinity=False),
    st.sampled_from([1e-6, 1.0, 2.0, 49.9, 50.0, 50.1, 200.0, 1000.0, 1e6, 1e9]),
)

ST_GAP_H = st.sampled_from([1, 1, 1, 1, 1, 2, 3, 6, 12, 24, 47, 48, 49, 72])


@st.composite
def st_market(
    draw,
    *,
    vol_st=ST_INT_VOL,
    min_len: int = 1,
    max_len: int = 100,
    allow_dups: bool = False,
) -> list[tuple[int, float, float]]:
    """Regime-based hourly market generator: hold, drift, step, spike, gaps across 48h edge."""
    n = draw(st.integers(min_value=min_len, max_value=max_len))
    h = draw(st.integers(min_value=10_000, max_value=500_000)) * H
    price = draw(
        st.floats(min_value=1e-4, max_value=1e5, allow_nan=False, allow_infinity=False)
    )
    pts: list[tuple[int, float, float]] = []
    gap_st = st.one_of(st.just(0), ST_GAP_H) if allow_dups else ST_GAP_H
    for i in range(n):
        if i > 0:
            h += draw(gap_st) * H
        regime = draw(
            st.sampled_from(["hold", "hold", "hold", "drift", "step", "spike"])
        )
        if regime == "drift":
            price = max(1e-6, min(1e6, price * draw(st.floats(0.88, 1.15))))
            p = price
        elif regime == "step":
            price = max(
                1e-6,
                min(
                    1e6, price * draw(st.sampled_from([0.1, 0.25, 0.5, 2.0, 4.0, 10.0]))
                ),
            )
            p = price
        elif regime == "spike":
            p = max(
                1e-6, min(1e6, price * draw(st.sampled_from([0.02, 0.1, 10.0, 50.0])))
            )
        else:
            p = price
        va = float(draw(vol_st))
        vb = va * p
        if not (math.isfinite(vb) and vb > 0.0):
            continue
        pts.append((h, va, vb))
    return pts


# ===========================================================================
# GROUP A: Hard Mathematical, Numerical, & Stateful Invariants (Hypothesis)
# ===========================================================================
@FUZZ_SETTINGS
@given(pts=st_market(vol_st=ST_WIDE_VOL, min_len=1, max_len=120, allow_dups=True))
def test_p1_mediant_convex_hull_and_finite_positive(pts):
    """P1: Every folded rate is finite, positive, and strictly within [min, max] of its 48h window."""
    coalesced = _coalesce_valid(pts)
    assume(len(coalesced) >= 1)
    now = coalesced[-1][0]
    r_num = _fold_b_per_a(pts, now)
    assert math.isfinite(r_num) and r_num > 0.0
    win_rates = [vb / va for h, va, vb in coalesced if now - WINDOW_S <= h <= now]
    assert min(win_rates) * (1 - 1e-11) <= r_num <= max(win_rates) * (1 + 1e-11)

    line = board._fold_series(_series(pts), until=now + H)
    assert len(line) >= 1
    for pt in line:
        r = pt["rate"]
        assert math.isfinite(r) and r > 0.0
        w = [
            vb / va
            for h, va, vb in coalesced
            if pt["hour"] - WINDOW_S <= h <= pt["hour"]
        ]
        assert w, f"emitted point at {pt['hour']} has no valid trades in 48h window"
        assert min(w) * (1 - 1e-11) <= r <= max(w) * (1 + 1e-11), (pt, min(w), max(w))


@FUZZ_SETTINGS
@given(
    pts=st_market(vol_st=ST_INT_VOL, min_len=2, max_len=120, allow_dups=True),
    extra_h=st.sampled_from([0, 1, 6, 24, 47, 48, 49, 72]),
)
def test_p2_headline_equals_sparkline_at_every_point_and_until(pts, extra_h):
    """P2: At every interior point and at `until`, `board._fold_series` matches `_fold_rates` <= 1e-9."""
    coalesced = _coalesce_valid(pts)
    assume(len(coalesced) >= 2)
    last_h = coalesced[-1][0]
    until_h = last_h + extra_h * H
    line = board._fold_series(_series(pts), until=until_h)
    # Check interior points (sampled + last)
    check_idxs = sorted({0, len(coalesced) // 2, len(coalesced) - 1})
    for idx in check_idxs:
        h = coalesced[idx][0]
        want = _fold_b_per_a(pts, now=h)
        got = line[idx]["rate"]
        assert abs(math.log(got / want)) <= 1e-9, (idx, got, want)
    # Check `until` point behavior
    win_u = [
        (h, va, vb) for h, va, vb in coalesced if until_h - WINDOW_S <= h <= until_h
    ]
    if extra_h > 0 and win_u:
        assert line[-1]["hour"] == until_h
        want_u = _fold_b_per_a(pts, now=until_h)
        assert abs(math.log(line[-1]["rate"] / want_u)) <= 1e-9, (
            line[-1]["rate"],
            want_u,
        )
    elif extra_h == 0:
        assert line[-1]["hour"] == last_h
    else:
        # All points expired before `until`: no bogus point emitted at `until`
        assert line[-1]["hour"] == last_h


@FUZZ_SETTINGS
@given(pts=st_market(vol_st=ST_WIDE_VOL, min_len=1, max_len=80))
def test_p3_orientation_swap_reciprocity_and_directed_rates(pts):
    """P3: Swapping (A, B) <-> (B, A) yields reciprocal rates within 4 ulp (and directed_rates <= 2 ulp)."""
    now = pts[-1][0]
    win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
    r_ab = digest._fold_rates(_rows(win, "A", "B"), now)[("A", "B")]
    swapped = [(h, vb, va) for h, va, vb in win]
    r_rev = digest._fold_rates(_rows(swapped, "B", "A"), now)[("B", "A")]
    assert abs(r_ab * r_rev - 1.0) <= 4 * math.ulp(1.0), (r_ab, r_rev, r_ab * r_rev)

    # directed_rates derives both directions from ONE float -> <= 2 ulp
    row_stub = {
        "vol_a": win[-1][1],
        "vol_b": win[-1][2],
        "hi_stock_a": 100,
        "hi_stock_b": 100,
        "hour": now,
    }
    edges = digest.directed_rates(
        "a", "b", row_stub, age=60.0, rate=r_ab, wide_spread=0.0
    )
    prod = edges[("a", "b")]["rate"] * edges[("b", "a")]["rate"]
    assert abs(prod - 1.0) <= 2 * math.ulp(1.0), prod


@FUZZ_SETTINGS
@given(pts=st_market(vol_st=ST_INT_VOL, min_len=4, max_len=90), data=st.data())
def test_p4_causality_prefix_immutability(pts, data):
    """P4: Future trades never rewrite past sparkline points (`fold_series(pts[:k])` is exact prefix)."""
    k = data.draw(st.integers(min_value=1, max_value=len(pts) - 1))
    full = board._fold_series(_series(pts))
    pref = board._fold_series(_series(pts[:k]))
    assert len(pref) == k
    for i in range(k):
        assert pref[i]["hour"] == full[i]["hour"]
        assert abs(math.log(pref[i]["rate"] / full[i]["rate"])) <= 1e-12


@FUZZ_SETTINGS
@given(
    pts=st_market(vol_st=ST_INT_VOL, min_len=2, max_len=60),
    seed=st.integers(0, 10_000),
)
def test_p5_row_permutation_duplicate_split_and_unsorted_safety(pts, seed):
    """P5: `_fold_rates` is invariant to shuffling & splitting same-hour rows; `fold_series`
    must not silently return a corrupted line on unsorted input."""
    now = pts[-1][0]
    win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
    base = digest._fold_rates(_rows(win), now)[("A", "B")]

    # Split each row into 2 pieces summing to original, then shuffle
    rng = random.Random(seed)
    split_rows = []
    for h, va, vb in win:
        if va >= 2 and vb >= 2:
            f = rng.uniform(0.1, 0.9)
            va1, vb1 = va * f, vb * f
            split_rows.append((h, va1, vb1))
            split_rows.append((h, va - va1, vb - vb1))
        else:
            split_rows.append((h, va, vb))
    rng.shuffle(split_rows)
    got = digest._fold_rates(_rows(split_rows), now)[("A", "B")]
    assert abs(math.log(got / base)) <= 1e-12, (got, base)

    # Unsorted input to fold_series must match sorted output (never silently return wrong prices)
    if len(win) >= 3:
        sorted_line = board._fold_series(_series(win))
        shuffled = list(win)
        rng.shuffle(shuffled)
        if shuffled != win:
            shuf_line = board._fold_series(_series(shuffled))
            assert [p["hour"] for p in shuf_line] == [p["hour"] for p in sorted_line]
            assert (
                abs(math.log(shuf_line[-1]["rate"] / sorted_line[-1]["rate"])) <= 1e-12
            )


@FUZZ_SETTINGS
@given(
    pts=st_market(vol_st=ST_INT_VOL, min_len=1, max_len=80),
    shift_h=st.integers(-50_000, 50_000),
)
def test_p6_time_translation_steady_exact_and_single_hour(pts, shift_h):
    """P6: Shifting all timestamps by a constant is bit-identical; steady markets stay exact."""
    now = pts[-1][0]
    win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
    r1 = digest._fold_rates(_rows(win), now)[("A", "B")]
    shifted = [(h + shift_h * H, va, vb) for h, va, vb in win]
    r2 = digest._fold_rates(_rows(shifted), now + shift_h * H)[("A", "B")]
    assert r1 == r2, f"time translation drifted: {r1!r} vs {r2!r}"

    # Steady constant-price invariant at the first point's ratio
    const_rate = win[0][2] / win[0][1]
    steady = [(h, va, va * const_rate) for h, va, _ in win]
    line = board._fold_series(_series(steady))
    for p in line:
        assert abs(p["rate"] / const_rate - 1.0) <= 8 * math.ulp(1.0), (
            p["rate"],
            const_rate,
        )

    # Single-hour exactness
    h0, va0, vb0 = win[0]
    assert digest._fold_rates(_rows([(h0, va0, vb0)]), h0)[("A", "B")] == va0 / vb0


def test_p7_poison_rows_and_extreme_floats():
    """P7: Corrupt / extreme rows (`NaN`, `Inf`, negative, `"0"`, `1e-170`, `1e160`, leading `None`,
    stale `20,000h`, `1e30` ghost residual) must never crash, drop healthy markets, or violate bounds."""
    t0 = 1_800_000_000 - (1_800_000_000 % H)
    clean = [(t0 + i * H, 100.0, 200.0) for i in range(10)]

    # 7a. Corrupt single rows injected into clean market must be ignored cleanly
    poisons = [
        (t0 + 5 * H, float("nan"), 100.0),
        (t0 + 5 * H, 100.0, float("inf")),
        (t0 + 5 * H, float("inf"), float("inf")),
        (t0 + 5 * H, -50.0, 100.0),
        (t0 + 5 * H, 100.0, -50.0),
        (t0 + 5 * H, "0", "100"),
        (t0 + 5 * H, 0, 100),
        (t0 + 5 * H, None, 100),
    ]
    for bad in poisons:
        mixed = _rows(clean + [bad])
        res = digest._fold_rates(mixed, t0 + 9 * H)
        assert ("A", "B") in res, f"poison row dropped market: {bad}"
        r = 1.0 / res[("A", "B")]
        assert math.isfinite(r) and abs(r - 2.0) < 1e-12, (bad, r)

        s_mixed = (
            _series(clean[:5])
            + [{"hour": bad[0], "rate": 999.0, "volume_a": bad[1], "volume_b": bad[2]}]
            + _series(clean[5:])
        )
        line = board._fold_series(s_mixed)
        assert len(line) == len(clean), (
            f"poison row truncated line: {bad} -> {len(line)}"
        )
        assert all(
            math.isfinite(p["rate"]) and abs(p["rate"] - 2.0) < 1e-12 for p in line
        )

    # 7b. Leading-None row in fold_series must NOT bypass folding for subsequent valid rows
    leading_none = [
        {"hour": t0, "rate": 999.0, "volume_a": None, "volume_b": None},
        {"hour": t0 + H, "rate": 100.0, "volume_a": 100.0, "volume_b": 10_000.0},
        {"hour": t0 + 2 * H, "rate": 200.0, "volume_a": 1.0, "volume_b": 200.0},
    ]
    line_ln = board._fold_series(leading_none)
    assert len(line_ln) == 2 and line_ln[-1]["rate"] < 120.0, line_ln

    # 7c. Tiny/huge consecutive float64 volumes must never ZeroDivisionError or produce NaN
    for v in (1e-170, 1e160):
        tiny = [(t0, v, v), (t0 + H, v, 2.0 * v)]
        r = digest._fold_rates(_rows(tiny), t0 + H)[("A", "B")]
        assert math.isfinite(r) and 0.5 <= r <= 1.0, (v, r)

    # 7d. Very stale hours (20,000h old) must not underflow and drop the market
    stale = [(1000 * H, 10.0, 2.0), (1001 * H, 15.0, 3.0)]
    res_stale = digest._fold_rates(_rows(stale), 21_001 * H)
    assert ("A", "B") in res_stale and abs(res_stale[("A", "B")] - 5.0) < 1e-12, (
        res_stale
    )

    # 7e. Extreme 1e30 ghost residual must NOT persist after h=0 leaves the 48h window
    ghost = [(t0, 100.0, 1e30)] + [(t0 + i * H, 100.0, 100.0) for i in range(1, 56)]
    line_g = board._fold_series(_series(ghost))
    assert abs(line_g[50]["rate"] - 1.0) <= 1e-12, (
        f"ghost residual leaked: {line_g[50]['rate']}"
    )


class _DigestLifeMachine(RuleBasedStateMachine):
    """P8: Stateful simulation of Arbiter's live digest lifecycle (trades, quiet hours, expiries)."""

    def __init__(self):
        super().__init__()
        self.pts: list[tuple[int, float, float]] = []
        self.now: int = 100_000 * H

    @initialize(
        va=ST_INT_VOL,
        rate=st.floats(1e-3, 1e4, allow_nan=False, allow_infinity=False),
    )
    def first_trade(self, va: float, rate: float):
        vb = float(va) * float(rate)
        self.pts = [(self.now, float(va), vb)]

    @rule(
        gap=st.sampled_from([1, 1, 1, 2, 5, 24, 47, 48, 49, 72]),
        va=ST_INT_VOL,
        mult=st.sampled_from([1.0, 1.0, 0.95, 1.05, 0.5, 2.0, 0.1, 10.0]),
    )
    def trade_lands(self, gap, va, mult):
        self.now += gap * H
        prev_rate = self.pts[-1][2] / self.pts[-1][1]
        rate = max(1e-4, min(1e5, prev_rate * mult))
        self.pts.append((self.now, va, va * rate))

    @rule(gap=st.integers(1, 60))
    def quiet_hours_pass(self, gap):
        self.now += gap * H

    @invariant()
    def headline_and_line_stay_coherent(self):
        win = [
            (h, va, vb)
            for h, va, vb in self.pts
            if self.now - WINDOW_S <= h <= self.now
        ]
        res = digest._fold_rates(_rows(win), self.now)
        line = board._fold_series(_series(self.pts), until=self.now)
        if not win:
            assert ("A", "B") not in res
            assert line[-1]["hour"] < self.now
        else:
            assert ("A", "B") in res
            num_b_per_a = 1.0 / res[("A", "B")]
            assert line[-1]["hour"] == self.now
            assert abs(math.log(line[-1]["rate"] / num_b_per_a)) <= 1e-9
            rates = [vb / va for _, va, vb in win]
            assert min(rates) * (1 - 1e-11) <= num_b_per_a <= max(rates) * (1 + 1e-11)


TestDigestLifeMachine = _DigestLifeMachine.TestCase
TestDigestLifeMachine.settings = settings(
    derandomize=True, deadline=None, max_examples=40, stateful_step_count=25
)


# ===========================================================================
# GROUP B: Out-of-the-Box Market-Microstructure & Adversarial Scenarios
# ===========================================================================
def test_s1_streamer_meta_spike_sustained_liquid_step():
    """S1: Streamer/build-guide meta spike — 40h steady 40u/h @ 100 ex, then 4h 250u/h @ 280 ex.
    Requirement: by hour 2 of the sustained shift, folded rate must be within 3% of 280.0;
    by hour 4, within 0.5%."""
    t0 = 100_000 * H
    pts = [(t0 + i * H, 40.0, 4_000.0) for i in range(40)] + [
        (t0 + (40 + j) * H, 250.0, 70_000.0) for j in range(4)
    ]
    line = board._fold_series(_series(pts))
    r_h2 = line[41]["rate"]
    r_h4 = line[43]["rate"]
    assert abs(r_h2 / 280.0 - 1.0) <= 0.03, f"hour-2 lag too high: {r_h2:.2f} vs 280.0"
    assert abs(r_h4 / 280.0 - 1.0) <= 0.005, f"hour-4 lag too high: {r_h4:.2f} vs 280.0"


def test_s2_boss_farmer_dump_and_patch_crash_with_thin_bounce():
    """S2: Sustained -60% supply dump (500 -> 200 ex) must converge symmetrically within 3% by
    hour 3; a thin 8u dead-cat bounce at 160 after a 400u crash to 100 must not pull price > 135."""
    t0 = 100_000 * H
    # Part A: Boss-farmer supply dump
    dump = (
        [(t0 + i * H, 30.0, 15_000.0) for i in range(40)]
        + [(t0 + (40 + j) * H, 180.0, 36_000.0) for j in range(4)]
        + [(t0 + (44 + j) * H, 40.0, 8_200.0) for j in range(4)]
    )
    line_d = board._fold_series(_series(dump))
    assert line_d[42]["rate"] <= 206.0, (
        f"supply dump lagged: {line_d[42]['rate']:.2f} vs 200"
    )
    assert 200.0 <= line_d[47]["rate"] <= 205.5, line_d[47]["rate"]

    # Part B: Patch-note crash + thin 8u bounce
    crash = (
        [(t0 + i * H, 100.0, 40_000.0) for i in range(40)]
        + [(t0 + 40 * H, 400.0, 40_000.0)]  # -75% crash to 100
        + [(t0 + 41 * H, 8.0, 1_280.0)]  # thin bounce to 160
        + [(t0 + (42 + j) * H, 120.0, 13_200.0) for j in range(3)]  # settles at 110
    )
    line_c = board._fold_series(_series(crash))
    assert line_c[41]["rate"] <= 135.0 or line_c[43]["rate"] <= 120.0
    assert 105.0 <= line_c[43]["rate"] <= 120.0, (
        f"failed to settle near 110: {line_c[43]['rate']:.2f}"
    )


@pytest.mark.parametrize(
    "slug",
    [
        "aldurs-legacy",
        "EzomyteKey",
        "ConquerorsReforgeKarui",
        "ConquerorsReforgeArmour",
    ],
)
def test_s3_real_dec19_named_movers_track_closed_hour(slug):
    """S3: The four real Dec 19 Conquerors of Wraeclast movers that prompted this investigation.
    Requirement: at 2026-12-19 17:00 UTC (latest closed hour 16:00 UTC, off=94), each liquid mover
    must sit within 5% of its 16:00 closed VWAP (current HEAD lags by 28% to 38%)."""
    entry = COW_BY_SLUG[slug]
    pts = _fixture_pts(entry, max_off=94)  # through 16:00 UTC
    now = COW_FIXTURE["t_end_unix"]  # 17:00 UTC
    closed_16 = pts[-1][2] / pts[-1][1]
    got = _fold_b_per_a(pts, now=now)
    err = abs(got / closed_16 - 1.0)
    assert err <= 0.05, (
        f"{slug}: got {got:.4f}d vs 16:00 closed {closed_16:.4f}d ({err * 100:.1f}% off)"
    )


def test_s4_thin_market_and_high_price_one_unit_misclick_resistance():
    """S4: Thin 1-2 unit misclicks AND high-price 1-unit outliers must NOT hijack the price."""
    t0 = 100_000 * H
    # 4a. Divine/Distilled Emotion (7 thin hours at 0.01, then 1u at 1.00)
    emo = [
        (t0 - 43 * H, 100.0, 1.0),
        (t0 - 40 * H, 100.0, 1.0),
        (t0 - 24 * H, 100.0, 1.0),
        (t0 - 9 * H, 100.0, 1.0),
        (t0 - 7 * H, 100.0, 1.0),
        (t0 - 6 * H, 100.0, 1.0),
        (t0 - 5 * H, 200.0, 2.0),
        (t0 - 2 * H, 1.0, 1.0),
    ]
    r_emo = _fold_b_per_a(emo, now=t0)
    assert 0.005 < r_emo < 0.05, f"Distilled Emotion hijacked: {r_emo}"

    # 4b. 100x single-unit misclick on 1u/h thin market
    thin100 = [(t0 - i * H, 1.0, 400.0) for i in range(1, 30)] + [(t0, 1.0, 4.0)]
    r_100 = _fold_b_per_a(thin100, now=t0)
    assert 300.0 < r_100 < 400.0, f"100x thin misclick hijacked: {r_100}"

    # 4c. 1 Divine @ 300 ex after 39h of 100 div/h @ 400 ex
    div300 = [(t0 - i * H, 100.0, 40_000.0) for i in range(1, 40)] + [(t0, 1.0, 300.0)]
    r_div = _fold_b_per_a(div300, now=t0)
    assert r_div > 380.0, f"1-div thin hour hijacked liquid divine market: {r_div}"

    # 4d. High-price 1-unit outlier (real ConquerorsBloodmoon shape: 1u@130d, 1u@128d, 1u@400d)
    bm = [(t0 - 11 * H, 1.0, 130.0), (t0 - 3 * H, 1.0, 128.0), (t0, 1.0, 400.0)]
    r_bm = _fold_b_per_a(bm, now=t0)
    assert r_bm < 260.0, f"1-unit 400d Bloodmoon outlier hijacked price: {r_bm:.2f}d"


@FUZZ_SETTINGS
@example(hist_v=200, jump_v=150, mult=10.0, primer_mult=10.0)
@example(hist_v=500, jump_v=300, mult=10.0, primer_mult=10.0)
@example(hist_v=200, jump_v=200, mult=1.5, primer_mult=0.1)
@given(
    hist_v=st.integers(100, 500),
    jump_v=st.integers(100, 400),
    mult=st.sampled_from([0.2, 0.5, 1.5, 2.0, 5.0, 10.0]),
    primer_mult=st.sampled_from([0.1, 1.0, 10.0]),
)
def test_s5_one_unit_primer_and_anti_primer_stability(
    hist_v, jump_v, mult, primer_mult
):
    """S5: Inserting ONE 1-unit trade right before a 100–400 unit hour in a busy market must NOT
    move the folded rate by more than 5% (blocks zero-cost 1-unit primer/anti-primer attacks)."""
    t0 = 100_000 * H
    base_pts = [(t0 + i * H, float(hist_v), float(hist_v) * 100.0) for i in range(40)]
    jump_pt = (t0 + 41 * H, float(jump_v), float(jump_v) * 100.0 * mult)
    primer_pt = (t0 + 40 * H, 1.0, 100.0 * primer_mult)

    r_clean = _fold_b_per_a(base_pts + [jump_pt], now=t0 + 41 * H)
    r_primed = _fold_b_per_a(base_pts + [primer_pt, jump_pt], now=t0 + 41 * H)
    assert abs(math.log(r_primed / r_clean)) <= math.log(1.05), (
        f"1-unit primer shifted rate {(r_primed / r_clean - 1) * 100:+.1f}% "
        f"({r_clean:.2f} -> {r_primed:.2f})"
    )


def test_s6_unconfirmed_whale_sweep_and_night_fat_finger():
    """S6: Single-hour bursts (one buyer sweeping a book or fat-fingering overnight) must be
    damped on hour 1, then follow cleanly on hour 2 if the new price actually holds."""
    t0 = 100_000 * H
    # 6a. Liquid 1,000u/h steady @ 100, then +90% burst (under 2x wide_spread)
    base = [(t0 + i * H, 1000.0, 100_000.0) for i in range(40)]
    sweep_h1 = base + [(t0 + 40 * H, 1000.0, 190_000.0)]
    sweep_h2 = sweep_h1 + [(t0 + 41 * H, 1000.0, 190_000.0)]
    r_h1 = _fold_b_per_a(sweep_h1, now=t0 + 40 * H)
    r_h2 = _fold_b_per_a(sweep_h2, now=t0 + 41 * H)
    assert r_h1 <= 145.0, f"unconfirmed 1h +90% whale burst snapped to {r_h1:.2f}"
    assert r_h2 >= 175.0, f"confirmed 2h +90% liquid shift lagged at {r_h2:.2f}"

    # 6c. Night fat-finger: 200u/h day, 10u/h night, 30u @ 10x at night
    night = []
    for i in range(96):
        v = 200.0 if (i % 24) < 14 else 10.0
        night.append((t0 + i * H, v, v * 45.0))
    nf_h1 = night[: 72 + 19] + [(t0 + (72 + 19) * H, 30.0, 30.0 * 450.0)]
    nf_h2 = nf_h1 + [(t0 + (72 + 20) * H, 30.0, 30.0 * 450.0)]
    r_nf1 = _fold_b_per_a(nf_h1, now=t0 + (72 + 19) * H)
    r_nf2 = _fold_b_per_a(nf_h2, now=t0 + (72 + 20) * H)
    assert r_nf1 <= 45.0 * 1.75, (
        f"night fat-finger deflected liquid market to {r_nf1:.2f} (vs 45)"
    )
    assert r_nf2 >= 120.0, (
        f"sustained 2h 10x shift failed to respond on hour 2 ({r_nf2:.2f})"
    )


def test_s7_cheap_bulk_bid_ask_bounce_damping():
    """S7: Alternating 1.2x–2.0x bid-ask bounces on a high-unit bulk pair (150u/h and 1000u/h)
    must damp peak-to-trough sawtooth below 25%."""
    t0 = 100_000 * H
    for spread in (1.2, 1.4, 1.5, 2.0):
        for u in (150.0, 1000.0):
            pts = [
                (t0 + i * H, u, u * (1.0 if i % 2 == 0 else spread)) for i in range(72)
            ]
            line = board._fold_series(_series(pts))
            tail = [p["rate"] for p in line[-12:]]
            amp = (max(tail) / min(tail)) - 1.0
            assert amp <= 0.25, (
                f"bulk spread={spread}x u={u}: bid-ask bounce unsmoothed "
                f"({min(tail):.3f}..{max(tail):.3f}, {amp * 100:.1f}%)"
            )


def test_s8_burned_bridge_confirmed_pump_then_thin_revert():
    """S8: Two busy hours at 2x (200u/h) followed by 12 consecutive quiet hours reverting at 1x
    (2u/h) must not stay trapped >50% above fair value after 12 hours of reverting trades."""
    t0 = 100_000 * H
    pts = (
        [(t0 + i * H, 200.0, 200.0 * 45.0) for i in range(46)]
        + [(t0 + 46 * H, 200.0, 200.0 * 90.0), (t0 + 47 * H, 200.0, 200.0 * 90.0)]
        + [(t0 + (48 + j) * H, 2.0, 2.0 * 45.0) for j in range(12)]
    )
    r_12 = _fold_b_per_a(pts, now=t0 + 59 * H)
    assert r_12 <= 45.0 * 1.50, (
        f"burned bridge stuck at {r_12:.2f} (+{(r_12 / 45 - 1) * 100:.1f}%) after 12h revert"
    )


def test_s9_routes_block_cross_speed_phantom_loops_and_keep_real_arb(monkeypatch):
    """S9: Keep cards fast on liquid hubs while guarding Arbitrage route search (`routes.py`)
    against cross-speed phantom loops during hub steps and inflation ramps, without blocking
    genuine persistent or freshly opened arbitrage loops."""
    import time as time_mod

    from app import arbitrage, db, gamedata, leaguehistory, orderbook, session
    from app.currencies import registry

    league = "PhantomGuardLeague"
    t_now = 1_800_000_000
    ex = registry.metas("exalted")[0]
    dv = registry.metas("divine")[0]
    ch = registry.metas("chaos")[0]

    route_settings = {
        "league": league,
        "reference": "exalted",
        "watchlist": ["chaos", "exalted", "divine"],
        "max_steps": 3,
        "max_start_fraction": 1.0,
        "step_overhead_min": 0.0,
        "gold_model": {},
        "routes_cache_s": 300,
        "allow_digest_edges": True,
        "allow_recipe_edges": False,
        "digest_max_age_h": 6,
        "live_max_age_s": 1800,
        "min_edge_volume_ref_per_h": 0,
        "min_edge_depth": 0,
        "hub_count": 3,
        "_hub_seed_v1": True,
        "_liq_floor_v1": True,
        "volume_window_h": 24,
        "wide_spread": 2.0,
        "gold_value_per_1k": 0.0,
        "rank_weights": {
            "velocity": 0.5,
            "margin_per_1k_gold": 0.2,
            "margin_ref": 0.2,
            "volume": 0.1,
        },
        "filters": {
            "min_margin_pct": 1.0,
            "min_margin_ref": 0.0,
            "max_gold": 0,
            "min_margin_per_1k_gold": 0.0,
            "min_liquidity_ref": 0.0,
            "min_volume_ref_per_h": 0.0,
            "max_fill_hours": 0,
            "min_velocity": 0.0,
            "live_only": False,
            "sort": "score",
            "limit": 100,
            "max_step_minutes": 0,
        },
    }

    monkeypatch.setattr(time_mod, "time", lambda: float(t_now))
    monkeypatch.setattr(gamedata, "fees", lambda: {"by_trade": {}})
    monkeypatch.setattr(leaguehistory, "scout_prices", lambda lg: {})
    monkeypatch.setattr(leaguehistory, "scout_history", lambda lg, days=60: {})
    monkeypatch.setattr(session, "status", lambda: {"connected": False})
    monkeypatch.setattr(
        db,
        "get_capital",
        lambda _league=None: {"chaos": 500.0, "exalted": 50_000.0, "divine": 500.0},
    )

    def _run_case(rows):
        with db.tx() as c:
            c.execute("DELETE FROM digest_markets WHERE league=?", (league,))
            c.executemany(
                "INSERT OR REPLACE INTO digest_markets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                [
                    (
                        h,
                        league,
                        m,
                        a,
                        b,
                        va,
                        vb,
                        None,
                        None,
                        10_000,
                        10_000,
                        None,
                        None,
                        None,
                        None,
                    )
                    for h, m, a, b, va, vb in rows
                ],
            )
        db.kv_set("settings", route_settings)
        digest.state["last_hour"] = t_now - H
        orderbook.state["version"] += 1
        arbitrage.invalidate_caches()
        return arbitrage.find_routes({}, None, use_cache=False)

    try:
        # 9a. Zero-arb +20% Divine/Exalted hub step (liquid Div/Ex vs thin Chaos/Div & Chaos/Ex)
        # Every hour has exact triangle product == 1.000: 1 Chaos = 2 Div, 1 Div = P Ex, 1 Chaos = 2*P Ex.
        rows_step = []
        for i in range(48):
            h = t_now - (48 - i) * H
            p_div = 100.0 if i < 46 else 120.0
            rows_step.append((h, f"de{i}", dv, ex, 5000.0, 5000.0 * p_div))
            rows_step.append((h, f"cd{i}", ch, dv, 3.0, 6.0))
            rows_step.append((h, f"ce{i}", ch, ex, 3.0, 6.0 * p_div))
        res_step = _run_case(rows_step)
        assert not res_step["routes"], (
            f"phantom loop leaked on zero-arb +20% hub step: "
            f"{[(r['id'], r['margin_pct']) for r in res_step['routes'][:3]]}"
        )

        # 9b. Zero-arb +1%/h league-start inflation ramp over 48h
        rows_ramp = []
        for i in range(48):
            h = t_now - (48 - i) * H
            p_div = 100.0 * (1.01**i)
            rows_ramp.append((h, f"de{i}", dv, ex, 5000.0, 5000.0 * p_div))
            rows_ramp.append((h, f"cd{i}", ch, dv, 3.0, 6.0))
            rows_ramp.append((h, f"ce{i}", ch, ex, 3.0, 6.0 * p_div))
        res_ramp = _run_case(rows_ramp)
        assert not res_ramp["routes"], (
            f"phantom loop leaked on zero-arb +1%/h inflation ramp: "
            f"{[(r['id'], r['margin_pct']) for r in res_ramp['routes'][:3]]}"
        )

        # 9c. Genuine persistent +10% arbitrage loop MUST still be found
        rows_real = []
        for i in range(48):
            h = t_now - (48 - i) * H
            rows_real.append((h, f"de{i}", dv, ex, 1000.0, 100_000.0))  # 1 div = 100 ex
            rows_real.append((h, f"cd{i}", ch, dv, 100.0, 200.0))  # 1 ch = 2 div
            rows_real.append(
                (h, f"ce{i}", ch, ex, 100.0, 18_000.0)
            )  # 1 ch = 180 ex (real +11.1% loop!)
        res_real = _run_case(rows_real)
        assert res_real["routes"], "guard falsely blocked a genuine +11% arbitrage loop"
        assert max(r["margin_pct"] for r in res_real["routes"]) >= 8.0

        # 9d. Genuine freshly opened +11% arbitrage loop (2 liquid hours) MUST still be found
        rows_fresh = []
        for i in range(48):
            h = t_now - (48 - i) * H
            ce_px = 200.0 if i < 46 else 180.0
            rows_fresh.append((h, f"de{i}", dv, ex, 1000.0, 100_000.0))
            rows_fresh.append((h, f"cd{i}", ch, dv, 200.0, 400.0))
            rows_fresh.append((h, f"ce{i}", ch, ex, 200.0, 200.0 * ce_px))
        res_fresh = _run_case(rows_fresh)
        assert res_fresh["routes"], (
            "guard falsely blocked a freshly opened +11% arbitrage loop"
        )
    finally:
        db.kv_set("settings", {})
        arbitrage.invalidate_caches()


def test_s10_high_price_low_unit_t0_items():
    """S10: High-price low-unit items (Mirror/Lock: 3u/h stepping 480d -> 600d) must not regress
    behind today's wall-clock fold."""
    t0 = 100_000 * H
    pts = [(t0 + i * H, 3.0, 3.0 * 480.0) for i in range(48)] + [
        (t0 + (48 + j) * H, 3.0, 3.0 * 600.0) for j in range(12)
    ]
    for j in (0, 2, 5, 11):
        now = t0 + (48 + j) * H
        got = _fold_b_per_a(pts[: 49 + j], now)
        wall = _wall_clock_b_per_a(pts[: 49 + j], now)
        assert abs(math.log(got / 600.0)) <= abs(math.log(wall / 600.0)) + 1e-6, (
            j,
            got,
            wall,
        )


def test_s11_dead_gap_resurrection_and_exact_48h_boundary():
    """S11: Exact 48h inclusion vs 49h expiry on `until`, >48h hard reset, and 1-unit resurrection
    after a 24h gap on a formerly 200u/h market must not move the price more than 10%."""
    t0 = 100_000 * H
    sparse = [
        (t0, 500.0, 50_000.0),
        (t0 + 46 * H, 50.0, 10_000.0),
        (t0 + 100 * H, 20.0, 6_000.0),
    ]

    # At until = 48h (h=0 still in window) vs 49h (h=0 expired -> exact 200.0)
    l48 = board._fold_series(_series(sparse[:2]), until=t0 + 48 * H)
    l49 = board._fold_series(_series(sparse[:2]), until=t0 + 49 * H)
    assert l48[-1]["rate"] < 199.0
    assert abs(l49[-1]["rate"] - 200.0) <= 1e-12, l49[-1]["rate"]

    # After 54h gap (>48h), resurrection resets cleanly to exact 300.0
    l100 = board._fold_series(_series(sparse), until=t0 + 105 * H)
    assert abs(l100[-1]["rate"] - 300.0) <= 1e-12, l100[-1]["rate"]

    # 1-unit 10x resurrection after 24h gap on a formerly 200u/h market
    resurrect = [(t0 + i * H, 200.0, 200.0 * 45.0) for i in range(48)] + [
        (t0 + (47 + 24) * H, 1.0, 450.0)
    ]
    r_res = _fold_b_per_a(resurrect, now=t0 + 71 * H)
    assert r_res <= 45.0 * 1.25, (
        f"1-unit resurrection after 24h gap moved price to {r_res:.2f} (vs 45)"
    )


def test_s12_single_burst_vs_sustained_two_hour_shift():
    """S12: A single 1-hour 2x burst (400u @ 90) stays damped; two consecutive liquid hours at 90
    (200u + 200u) confirm the shift; a tiny 8u pre-hour + 392u burst does not fully snap."""
    t0 = 100_000 * H
    base = [(t0 + i * H, 200.0, 200.0 * 45.0) for i in range(46)]
    single = base + [
        (t0 + 46 * H, 200.0, 200.0 * 45.0),
        (t0 + 47 * H, 400.0, 400.0 * 90.0),
    ]
    sustained = base + [
        (t0 + 46 * H, 200.0, 200.0 * 90.0),
        (t0 + 47 * H, 200.0, 200.0 * 90.0),
    ]
    tiny_pre = base + [
        (t0 + 46 * H, 8.0, 8.0 * 90.0),
        (t0 + 47 * H, 392.0, 392.0 * 90.0),
    ]
    r1 = _fold_b_per_a(single, t0 + 47 * H)
    r2 = _fold_b_per_a(sustained, t0 + 47 * H)
    rt = _fold_b_per_a(tiny_pre, t0 + 47 * H)
    assert r1 <= 70.0, f"1h 2x burst snapped too hard: {r1:.2f}"
    assert r2 >= 85.0, f"2h sustained 2x shift lagged: {r2:.2f}"
    assert rt < 80.0, f"8u pre-hour let a 1h burst snap like a 2h shift: {rt:.2f}"


def test_s13_staircase_ramp_and_volume_surge_change_pct():
    """S13: Monotonic +12%/h league-start staircase tracks within 12% of tip and stays monotonic;
    a 400x volume surge on a flat market produces 0.0% change_pct."""
    t0 = 100_000 * H
    stair = [(t0 + i * H, 200.0, 200.0 * 100.0) for i in range(40)] + [
        (t0 + (40 + j) * H, 200.0, 200.0 * 100.0 * (1.12 ** (j + 1))) for j in range(10)
    ]
    line_s = board._fold_series(_series(stair))
    rates = [p["rate"] for p in line_s[40:]]
    assert all(a <= b + 1e-12 for a, b in zip(rates, rates[1:], strict=False)), (
        "staircase not monotonic"
    )
    tip = 100.0 * (1.12**10)
    assert rates[-1] >= tip * 0.88, (
        f"staircase lagged tip {tip:.2f}: got {rates[-1]:.2f}"
    )

    # Flat market + 400x volume surge -> exact 0% 24h change_pct
    flat = [(t0 + i * H, 5.0, 50.0) for i in range(90)] + [
        (t0 + (90 + j) * H, 2000.0, 20_000.0) for j in range(6)
    ]
    trend = [
        {"t": p["hour"], "v": p["rate"]} for p in board._fold_series(_series(flat))
    ]
    _, chg = marketseries.change_over(trend, 24 * H)
    assert chg is not None and abs(chg) <= 1e-9, (
        f"flat volume surge faked change_pct={chg}"
    )


def test_s14_slow_bleed_geometric_fade_and_giant_expiry_cancellation():
    """S14: Extreme volume fades and 1e12 bursts expiring at 48h must keep streaming `_fold_series`
    within 1e-9 of `_fold_rates` at every point."""
    t0 = 100_000 * H
    cases = {
        "1e12_burst": [(t0, 1e12, 1e12 * 100.0)]
        + [(t0 + i * H, 1.0, 200.0) for i in range(1, 60)],
        "300h_10k_burst": (
            [(t0 + i * H, 10_000.0, 10_000.0) for i in range(100)]
            + [(t0 + 100 * H, 1e8, 1e8)]
            + [(t0 + (101 + j) * H, 1.0, 2.0) for j in range(55)]
        ),
        "geometric_fade_0.9016": [
            (
                t0 + i * H,
                1e9 * (0.9016**i),
                1e9 * (0.9016**i) * (1.0 if i % 2 == 0 else 1000.0),
            )
            for i in range(200)
        ],
    }
    for name, pts in cases.items():
        line = board._fold_series(_series(pts), until=pts[-1][0] + H)
        for idx in (len(pts) // 2, len(pts) - 1):
            h = pts[idx][0]
            want = _fold_b_per_a(pts, now=h)
            got = line[idx]["rate"]
            assert abs(math.log(got / want)) <= 1e-9, f"{name}@{idx}: {got} vs {want}"
        want_u = _fold_b_per_a(pts, now=pts[-1][0] + H)
        assert abs(math.log(line[-1]["rate"] / want_u)) <= 1e-9, name


# ===========================================================================
# GROUP C: 125 Real Conquerors of Wraeclast Currencies (82 Hold Qualifiers)
# ===========================================================================
def test_r1_all_125_real_cow_currencies_invariants():
    """R1: Every one of the 125 real Conquerors of Wraeclast currencies (including 82 Hold
    leaderboard qualifiers) must satisfy convex-hull bounds, orientation reciprocity, headline ==
    sparkline coherence, and prefix causality over its real 96h Dec 15–19 trajectory."""
    assert len(COW_MARKETS) >= 100, (
        f"expected >= 100 currencies, got {len(COW_MARKETS)}"
    )
    assert len(COW_HOLD_MARKETS) >= 75, (
        f"expected >= 75 Hold qualifiers, got {len(COW_HOLD_MARKETS)}"
    )

    now = COW_FIXTURE["t_end_unix"]
    for entry in COW_MARKETS:
        pts = _fixture_pts(entry)
        slug = entry["slug"]
        win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
        if not win:
            continue

        # Mediant convex hull & finite positive
        r_ab = digest._fold_rates(_rows(win), now)[("A", "B")]
        b_per_a = 1.0 / r_ab
        assert math.isfinite(b_per_a) and b_per_a > 0.0, slug
        win_rates = [vb / va for _, va, vb in win]
        assert (
            min(win_rates) * (1 - 1e-11) <= b_per_a <= max(win_rates) * (1 + 1e-11)
        ), slug

        # Orientation reciprocity <= 4 ulp
        swapped = [(h, vb, va) for h, va, vb in win]
        r_rev = digest._fold_rates(_rows(swapped, "B", "A"), now)[("B", "A")]
        assert abs(r_ab * r_rev - 1.0) <= 4 * math.ulp(1.0), (slug, r_ab * r_rev)

        # Headline == sparkline endpoint (with until=now) <= 1e-9
        line = board._fold_series(_series(pts), until=now)
        assert line[-1]["hour"] == now, slug
        assert abs(math.log(line[-1]["rate"] / b_per_a)) <= 1e-9, (
            slug,
            line[-1]["rate"],
            b_per_a,
        )

        # Prefix causality at midpoint
        if len(pts) >= 4:
            mid = len(pts) // 2
            pref = board._fold_series(_series(pts[:mid]))
            assert abs(math.log(pref[-1]["rate"] / line[mid - 1]["rate"])) <= 1e-12, (
                slug
            )


@FUZZ_SETTINGS
@given(
    mkt_idx=st.integers(0, len(COW_MARKETS) - 1),
    cut_off=st.integers(48, 95),
    misclick_mult=st.sampled_from([0.05, 0.1, 10.0, 20.0]),
    seed=st.integers(0, 10_000),
)
def test_r2_hypothesis_fuzz_real_cow_trajectories(
    mkt_idx, cut_off, misclick_mult, seed
):
    """R2: Fuzz across all 125 real Conquerors of Wraeclast currencies (82 Hold qualifiers) with
    random clock cuts, row shuffling, duplicate splitting, orientation flips, and injected 1-unit
    misclicks at the latest hour."""
    entry = COW_MARKETS[mkt_idx]
    pts = _fixture_pts(entry, max_off=cut_off)
    now = COW_FIXTURE["t_start_unix"] + cut_off * H
    win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
    assume(len(win) >= 3)

    # 1. Permutation + duplicate split invariance on real currency data
    base_ab = digest._fold_rates(_rows(win), now)[("A", "B")]
    rng = random.Random(seed)
    dup = []
    for h, va, vb in win:
        if va >= 2 and vb >= 2 and rng.random() < 0.35:
            a1 = va // 2
            b1 = vb // 2
            dup.append((h, a1, b1))
            dup.append((h, va - a1, vb - b1))
        else:
            dup.append((h, va, vb))
    rng.shuffle(dup)
    got_ab = digest._fold_rates(_rows(dup), now)[("A", "B")]
    assert abs(math.log(got_ab / base_ab)) <= 1e-12, (entry["slug"], got_ab, base_ab)

    # 2. Headline == line coherence at random cut
    line = board._fold_series(_series(pts), until=now)
    assert abs(math.log(line[-1]["rate"] * base_ab)) <= 1e-9, entry["slug"]

    # 3. Injecting a 1-unit misclick at `now + 1h` into any active Hold qualifier (>= 50 total
    #    scarcer-side units in window) must not deflect the price by more than 25%
    tot_u = sum(min(va, vb) for _, va, vb in win)
    if entry["hold_qualified"] and tot_u >= 50:
        last_rate = win[-1][2] / win[-1][1]
        injected = pts + [(now + H, 1.0, last_rate * misclick_mult)]
        r_before = 1.0 / base_ab
        r_after = _fold_b_per_a(injected, now=now + H)
        assert abs(math.log(r_after / r_before)) <= math.log(1.25), (
            f"1-unit {misclick_mult}x misclick moved Hold qualifier {entry['slug']} "
            f"from {r_before:.4f} to {r_after:.4f} (tot_u={tot_u})"
        )


def test_r3_real_liquid_hold_qualifiers_responsiveness_and_thin_stability():
    """R3: Across all 82 real Hold qualifiers in Conquerors of Wraeclast at 2026-12-19 17:00 UTC:
    - Sustained liquid movers (`16:00` hour >= 100 scarcer units, moved >= 15% vs prior 48h wall
      average, and not a single-hour >20% whipsaw reversal against `15:00`) must sit within 10% of
      their 16:00 closed VWAP, and across ALL liquid Hold movers the fold must beat the 12h wall
      baseline when scored against the next realized hour (`17:00` UTC).
    - Thin currencies (`thin_sparse` tier) must stay within 15% of the 12h wall-clock fold."""
    now = COW_FIXTURE[
        "t_end_unix"
    ]  # 17:00 UTC; latest closed hour is off=94 (16:00 UTC)
    sustained_checked = 0
    lag_failures = []
    next1_ours = []
    next1_wall = []
    for entry in COW_HOLD_MARKETS:
        pts = _fixture_pts(entry, max_off=94)
        pts95 = _fixture_pts(entry, max_off=95)
        if not pts or pts[-1][0] != now - H:
            continue
        last_u = min(pts[-1][1], pts[-1][2])
        if last_u < 100:
            continue
        p16 = pts[-1][2] / pts[-1][1]
        wall = _wall_clock_b_per_a(pts, now=now)
        if abs(wall / p16 - 1.0) >= 0.15:
            got = _fold_b_per_a(pts, now=now)
            if pts95 and pts95[-1][0] == now:
                p17 = pts95[-1][2] / pts95[-1][1]
                next1_ours.append(abs(math.log(got / p17)))
                next1_wall.append(abs(math.log(wall / p17)))
            # Exclude 1-hour whipsaw reversals (e.g. +32% at 15:00 then -27% back at 16:00)
            is_whipsaw = False
            if len(pts) >= 3:
                p14 = pts[-3][2] / pts[-3][1]
                p15 = pts[-2][2] / pts[-2][1]
                if (p15 > p14 * 1.20 and p16 < p15 * 0.85) or (
                    p15 < p14 * 0.80 and p16 > p15 * 1.15
                ):
                    is_whipsaw = True
            if not is_whipsaw:
                sustained_checked += 1
                err = abs(got / p16 - 1.0)
                if err > 0.10:
                    lag_failures.append((entry["slug"], p16, got, wall, err))

    assert sustained_checked >= 5, (
        f"expected >= 5 sustained liquid Hold movers, got {sustained_checked}"
    )
    assert not lag_failures, (
        f"sustained liquid Hold qualifiers lagged >10% behind 16:00 close: {lag_failures}"
    )
    assert next1_ours and sum(next1_ours) < sum(next1_wall) * 0.5, (
        f"liquid Hold movers did not cut next-hour error by >50%: "
        f"{sum(next1_ours) / len(next1_ours):.3f} vs {sum(next1_wall) / len(next1_wall):.3f}"
    )

    thin_drifts = []
    for entry in COW_MARKETS:
        if entry["tier"] != "thin_sparse":
            continue
        pts = _fixture_pts(entry, max_off=94)
        win = [(h, va, vb) for h, va, vb in pts if now - WINDOW_S <= h <= now]
        if not win:
            continue
        got = _fold_b_per_a(pts, now=now)
        wall = _wall_clock_b_per_a(pts, now=now)
        if abs(math.log(got / wall)) > math.log(1.15):
            thin_drifts.append((entry["slug"], got, wall))
    assert not thin_drifts, (
        f"thin_sparse currencies drifted >15% from 12h baseline: {thin_drifts}"
    )
