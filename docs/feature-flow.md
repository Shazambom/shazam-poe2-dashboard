# Building a feature — the flow (owner, 2026-10-03; updated 2027-01-01)

**Dependabot check → Plan → TDD → Fuzzy testing → QA → code review → blast radius → linter audit → send to the owner to review locally.** One step at a
time: each finishes, and its findings are fixed, before the next begins. The skills hold the method; this
page holds the order and what each step must produce.

0. **Dependabot check (prioritize over feature work).** Before starting feature work, inspect all open
   Dependabot security alerts and PRs:

   ```bash
   gh api "repos/:owner/:repo/dependabot/alerts?state=open"
   gh pr list --state open --author "app/dependabot"
   ```

   Resolve open vulnerability alerts and merge or consolidate actionable dependency updates first (with
   `ops/run-tests.sh` green and a live CDP drive for UI/Electron majors). If a vulnerability has **no
   upstream patch yet**, never add a permanent ignore to `ops/audit.sh` or any config file (owner,
   2026-12-23): actively acknowledge it for that exact run with `AUDIT_ACK_UNPATCHED=<CVE-ID>` after
   confirming no fix exists and checking `ops/.audit-runs.log` (every run logs there; `audit_check.py`
   refuses the acknowledgement as soon as a fix version ships). If a major upgrade is blocked upstream,
   explain why and record what is needed before proceeding to feature work.
1. **Plan.** It varies from session to session, so decide together what this feature needs. Options
   include:
   - parallel subagents exploring the parts of the app it touches;
   - online research;
   - an arena (the `/arena` skill) to compare competing designs;
   - an interactive mockup (an Artifact on the app's real tokens and data) for the owner to critique.

   None of these is required. Whatever the plan, reuse data the app already has (KISS) and classify game
   things only from game data. The plan ends when the owner says to implement it.
2. **TDD.** Use the `/tdd` skill.
   - Write each test first and watch it fail for the right reason.
   - Mutation-check the key tests.
   - `ops/run-tests.sh` must be green.
   - Drive the real app over CDP (`desktop-debugging.md`): snapshot the owner's data before, diff it
     after.
3. **Fuzzy testing.** Follow `docs/fuzzy-testing.md` for any stateful flow, scheduler, coordinator, cache,
   persistence loop, or multi-step UI lifecycle:
   - Write story-driven fuzz cases, each with a stated plain-English user story, a deterministic seeded
     fuzzed start state, a faithful boundary simulator over the real app modules, and an oracle-generated
     expected end state plus continuous invariants.
   - Run an extensive seed campaign (hundreds–thousands of stateful seeds and thousands of pure vectors,
     bucketing distinct failure signatures) to surface races and state-machine bugs before QA.
   - Fix every confirmed catch test-first, **permanently pin its exact reproducing seed** in the suite so
     the bug cannot regress, and keep fresh randomized seeds running on every future `ops/run-tests.sh`
     execution.
4. **QA.** Use the `/qa-eng` skill: one tester who knows only the behaviour spec drives the running app.
   Reproduce each defect yourself, fix the confirmed ones test-first, and re-verify in the app.
5. **Code review.** Use the `/code-review high` skill. Fix what it confirms, test-first, and keep the gate
   green.
6. **Blast radius.** Use the `/blast-radius` skill on the final diff after review fixes land. Identify the
   one or two facts the change's safety depends on, check risks beyond grep (cross-layer callers, wire
   formats, caches, persistence, platform differences), and prove them by running real code rather than
   writing them up. Fix any confirmed risk test-first and keep the gate green.
7. **Linter audit.** Keep `ops/lint/` current with the code you just wrote and look for ways to make the
   linters catch the next bug earlier:
   - Check whether the change added blocking `db.*` helpers (`ops/lint/python-steps.sh`
     `async200-blocking-calls`), new paths or file types (`ops/lint/files.mjs`), or new network, IPC,
     rate-limit, or telemetry boundaries (`ops/lint/arbiter-plugin.mjs`).
   - Ask whether any defect QA, code review, or blast radius caught belongs in a lint rule or guard
     check so it stays caught automatically.
   - `ops/lint/` is guard-protected on `main` (it fails `guard` until approved and pushed to
     `origin/main`, or reviewed on a branch): get the owner's go before editing lint rules, and run
     `ops/lint/step.sh self-tests` after any linter change.
8. **Send to the owner to review locally.**
   - Build the packaged app: `cd desktop && npm run dist:mac`, then
     `open desktop/release/mac-arm64/Arbiter.app`.
   - Report plainly: what was built, what fuzzy testing, QA, the review, blast-radius proofs, and the
     linter audit found and fixed, what wasn't covered, and any user data the run touched.
   - Shipping waits for an explicit "ship" (CLAUDE.md → "Web vs desktop"). Never commit unasked.

A request that arrives mid-flow waits until step 8 is handed over.
