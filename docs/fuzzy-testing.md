# Fuzzy testing — policy and methodology (owner, 2027-01-01)

Every non-trivial stateful flow in Arbiter — sync coordinators, schedulers, caches, autosave/reconciliation loops, multi-tab UI lifecycles, and backend state machines — must be backed by a **story-driven, model-based fuzzy testing suite** before shipping.

Canonical reference implementation: `frontend/test/lifecycle/stash-sync-fuzz.test.jsx`.

---

## 1. Policy

1. **Mandatory pipeline step.** Fuzzy testing is a required step in the feature flow (`docs/feature-flow.md`) between **TDD** and **QA** for any change that touches stateful coordination, timers, async races, caching, persistence, or multi-step user workflows. Pure cosmetic/copy edits may skip it when explicitly noted.
2. **Pin every reproducing seed forever.** Whenever a fuzz run catches a real bug, fix the bug and **permanently pin the exact reproducing seed** in the checked-in test suite so that exact sequence runs on every `ops/run-tests.sh` invocation and the bug can never regress.
3. **Keep running fresh seeds in the future.** Never turn a fuzz suite into a purely static set of fixed seeds. Every checked-in fuzz suite must run:
   - **All pinned regression seeds** (deterministic, always executed first), **plus**
   - **Additional fresh randomized seeds on every run** (generated at runtime and printed in any failure diagnostic so a future failure can be reproduced and pinned immediately).
4. **Run extensive seeds before sign-off.** During development (Step 3 of `docs/feature-flow.md`), run an extensive campaign (hundreds to thousands of stateful seeds + thousands of pure oracle vectors) before moving to QA, while keeping the default checked-in run fast enough for `ops/run-tests.sh` (a few seconds).
5. **Verify the simulator before blaming the app.** When a fuzz test fails, verify that the test harness / boundary simulator faithfully matches production semantics (for example, per-league vs global maps, TTLs, lock ordering) before filing a defect. Fix simulator mismatches immediately and re-run.

---

## 2. Methodology — Story → Fuzzed Start State → Expected End State

Every fuzz case must be built from four explicit parts:

### A. Stated user story

Describe what a real player is doing in plain human language — never generic unit-test phrasing.

- Good: *"Player opens the Stash section and works on Merchant, Arbitrage, or Strat Calc for 30 minutes while running maps (with zone transitions). Expects background stash sync to keep updating just like on Board/Trading."*
- Bad: *"Test hook with random props."*

Write **multiple distinct story archetypes** covering normal workflows, interruption races (tab/league switching mid-flight, slow network calls), edge modes (AFK, hidden window, offline/expired auth, rate backoffs, dirty unsaved edits), plus at least one **adversarial chaos walk** that randomly combines all actions and injected faults.

### B. Fuzzed start state (deterministic PRNG)

Drive all randomization through a tiny deterministic seeded PRNG (e.g. `mulberry32(seed)`) so any seed replays the exact same start state and event sequence bit-for-bit.

Fuzz realistic dimensions of the start state:

- **Clocks & ages:** fresh, near-boundary, stale, overnight, negative clock skew, corrupt timestamps.
- **Navigation & visibility:** active tab, sub-tab, league, `document.visibilityState` (`visible` / `hidden`), prior dismissal flags.
- **Latencies & ordering:** fast vs slow network reads, slow sibling operations holding shared queues, apply delays.
- **Data & fault state:** hand-edited holdings, dirty unsaved edits, multi-tab rosters, `401` auth expiry, `429` rate limits (`retryAfter`), `500` backend failures, transient network errors.

### C. Real app seams + faithful boundary simulator

- Run the **real production components, hooks, stores, and pure modules** (not re-implemented copies).
- Simulate only the external boundary (IPC bridge, HTTP `/api/*`, `Client.txt` stream, fake clock) with stateful fidelity: single-use snapshots, TTLs, cancellation semantics, server DB persistence, and failure injection.
- Reset all module singletons and stores cleanly between seeds so one seed can never leak state into the next.

### D. Oracle-generated expected end state & continuous invariants

Generate expected outcomes from an **independent model/oracle** derived from the start state and action stream — never by snapshotting app output.

Assert both:

1. **Expected end state** after draining pending work (exact server/UI holdings, active tab metadata, chip/strip state, zero stuck busy/syncing flags, expected request counts).
2. **Continuous invariants** checked after every step or across the full event log:
   - Safety invariants (e.g. zero double-applies on single-use snapshots, zero cross-league contamination, zero overwrites of unsaved dirty edits).
   - Policy/budget invariants (e.g. strict cooldown and `retryAfter` spacing, zero background/hidden polling while AFK or auth-expired).
   - State-truth invariants (e.g. tracked AFK state matches the `Client.txt` stream at every step).

---

## 3. Diagnostics & Failure Bucketing

1. **Actionable failure output.** Every assertion failure must print:
   - `Story` (plain-English user story)
   - `Seed` (exact integer to replay)
   - `Start state` (JSON of fuzzed inputs)
   - `Expected end state` vs `Actual end state`
   - Chronological `Trace` of actions and bridge events around the violation.
2. **Bucket failures in chaos campaigns.** Multi-hundred/thousand-seed chaos suites should bucket distinct failure signatures (`Map<signature, { count, sample }>`) across the whole run instead of aborting on the first seed, so a high-frequency bug never hides a rarer race condition.

---

## 4. Workflow Checklist (Per Feature)

1. Identify all user stories and invariants the feature introduces or touches.
2. Build or extend a `*-fuzz.test.*` suite with deterministic PRNG, stated stories, fuzzed start states, faithful boundary world, and oracle expectations.
3. Run an extensive seed campaign (e.g. 500–1,000+ stateful seeds and 10,000+ pure vectors where applicable) with bucketed failure reporting.
4. For every catch: confirm simulator fidelity, fix real bugs test-first, and add the exact reproducing seed to the suite's `PINNED_REGRESSION_SEEDS`.
5. Keep the checked-in suite running **all pinned regression seeds + fresh random seeds** on every run, verify it passes ESLint (`--max-warnings 0`) and `ops/run-tests.sh`, then move on to QA.
