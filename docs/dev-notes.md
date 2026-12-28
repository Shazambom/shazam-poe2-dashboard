# Dev notes — the working loop & hard-won gotchas

Practical, load-bearing knowledge for building on Arbiter, distilled from doing the work.
This is the **glue** between the canonical docs — read those for the contracts, this for how to
actually move:

- [`../CLAUDE.md`](../CLAUDE.md) — the desktop contract, web-vs-desktop rules, DB rules, philosophy.
- [`release-runbook.md`](./release-runbook.md) — cutting a desktop release, step by step.
- [`desktop-debugging.md`](./desktop-debugging.md) — driving the real renderer over CDP.
- [`ui-styleguide.md`](./ui-styleguide.md) — the visual contract + the style linter.
- [`db-architecture.md`](./db-architecture.md) / [`db-maintenance.md`](./db-maintenance.md) — the DB split.
- [`strategy-ecosystem-plan.md`](./strategy-ecosystem-plan.md) — the Strategy-tab roadmap. Phases 1–7a
  are shipped; only Phase 7b (deploy efficiency) was never started. Read it for the locked
  cross-cutting decisions, not as a queue of work.
- [`README.md`](./README.md) — the index: what each doc is and, for the plan docs, what is actually built.

---

## The three environments (know which you're in)

| | What it is | Where | How to build/run |
|---|---|---|---|
| **Web** | TEST/staging surface | shazam Docker — backend `:8000`, frontend `:8080` | rsync + `docker compose up -d --build` (see below) |
| **Desktop dev** | representative local run | this Mac — backend `127.0.0.1:8210`, CDP `:9222` | `npx electron . --remote-debugging-port=9222` |
| **Desktop packaged** | PRODUCTION artifact | `desktop/release/mac-arm64/Arbiter.app` | `npm run dist:mac` → `open …/Arbiter.app` |

**Web = test, desktop = production. "Ship" = publish a desktop release, and only with explicit
per-change authorization** (CLAUDE.md). A desktop **user check** is always the *packaged* app
launched in place (`dist:mac` → `open …/Arbiter.app`), never the dev launch or the web env. `dist:mac` bundles
whatever `backend-bin/` holds: after any backend change run `npm run build:backend` first (or `dist:mac:all`), or the
owner checks new UI on an old backend (2026-10-08: two fixes "didn't take" for exactly this reason).

### Deploy rules — every playbook (owner, 2026-10-03)

Every deploy follows these, whatever it ships (desktop release, web test env, feedback bot, market seed):

1. **Before:** read that playbook's **"Before you run"** traps and check each one. They are the things that have
   already cost a deploy.
2. **Run it in the background and wait on the script's own lines**, matched from the start of the line (a
   `FATAL`, a "done" line, its exit). Never match loose words, never chain sleeps.
3. **Don't let it collide with other work** using the same outputs (a build folder, a running app, a container,
   a test run). Stop the other work, or wait until the deploy no longer needs them.
4. **After: audit it.** Did any gate fail, any step retry, any wait or command need a second try, anything need a
   workaround or a guess, anything take far longer than expected, anything collide? For each "yes", add one
   **condensed, general** lesson to that playbook's **"Lessons"** list: dated, one or two lines, a rule for next
   time rather than a story. If it is a check, add it to "Before you run" too. Say in the report whether the
   audit found anything.

Playbooks: desktop release → [`release-runbook.md`](./release-runbook.md); web test env and feedback bot → below;
market seed → [`db-maintenance.md`](./db-maintenance.md) → "Building / refreshing the market snapshot".

### Deploy to the web test env (fast iteration)

```bash
./ops/deploy-web.sh              # tests → rsync backend/app + sidecar + frontend + compose → rebuild both
./ops/deploy-web.sh backend      # ... rebuild only the backend container (or `frontend`)
./ops/deploy-web.sh ops          # sync the seed publisher/exporter/uploader to shazam:~/bin
```

The script runs `ops/run-tests.sh` first and aborts on a red test. Under the hood it is the
rsync + `sshshazambom sudo bash -c 'docker compose up -d --build …'` sequence (shazam is not
in the docker group, so compound commands need `sudo bash -c`).

- `sshshazambom` wrapper: `sshshazambom sudo …` roots **only the first program** — compound
  commands need `sudo bash -c '…'` (note the nested quoting above). Plain `docker` fails with a
  permission error (not in the docker group). See [[reference_sshshazambom]] in memory.
- Rebuild only the service that changed (`backend` and/or `frontend`) to save time.
- **The feedback bot also announces stable releases** in Discord `#releases`, tagging `@notifier` (owner, 2026-10-04;
  `ops/announce.sh`, `bot/announce.py`, `docs/release-notes/STYLE.md`). A change under `ops/feedback-bot/` needs
  `./ops/deploy-web.sh bot` before the next stable release: `publish-github.sh` refuses to ship stable until shazam's
  bot accepts the release's announcement. The bot needs, in `#releases`, Send Messages plus either a mentionable
  `notifier` role or "Mention @everyone, @here, and All Roles". It does today, through its VIP role (checked
  2026-10-04). Without them it holds the post and logs why.

**Before you run** (the deploy rules above apply):

- Node 22+ first on PATH: the script's test gate globs `"frontend/test/*.test.mjs"`, which Node 18 cannot expand
  (`PATH=/opt/homebrew/bin:$PATH ./ops/deploy-web.sh …`).
- The web env is the **test** surface; deploying it is not shipping, but it is shared with whoever else is
  testing there — don't redeploy under a run that is using it.
- Compound commands on shazam need `sshshazambom sudo bash -c '…'`.
- **A changed `backend/app/modpool.py` (or anything the seed publisher runs) makes `deploy-web.sh backend` a scheduled
  seed change**: the next UTC day's first cron publishes with it. Get the owner's go before that deploy
  ([`db-maintenance.md`](./db-maintenance.md) → "Before you run a publish").

**After:** audit it (deploy rule 4).

**Lessons (web test env and feedback bot)** — condensed, newest first:

- 2026-12-13: a backend deploy with a changed mod-pool builder went out before the owner's go, because that trap was
  listed only in the seed playbook. A trap belongs in the "Before you run" of every playbook whose command triggers it.

- 2026-12-12: the frontend image builds from everything in `frontend/` (`package.json`, `vite.config.js`, `index.html`), not only `src/`. The script synced `src/` alone, so the box built with a months-old `vite.config.js` and failed. It now syncs the whole directory; a new build input needs no script change.

---

## Backend gotchas (these bit me — save yourself the loop)

1. **Desktop dev runs the COMPILED backend binary, not your `.py`.** After editing anything under
   `backend/app`, you MUST rebuild it or the running app serves stale code:

   ```bash
   cd desktop && ./build-backend.sh    # PyInstaller → backend-bin/poe2arb-backend (~1–2 min)
   ```

   Symptom of forgetting: a new setting/endpoint "does nothing" in the desktop app while the
   web env (which runs the `.py` directly in Docker) works fine. `npm run build:frontend` only
   rebuilds the UI — it does NOT rebuild the backend.

2. **The board is TTL-cached AND keyed.** `arbitrage.board()` caches on
   `(league, reference, watchlist, window_h, hub_count)` + `orderbook.state["version"]`. Any new
   input that changes the board's output MUST be added to that key, **and** `invalidate_caches()`
   must clear `_board_cache` (it clears graph + route + board caches). Settings edits call
   `invalidate_caches()` via the PUT endpoint. Miss either and your change won't show until the
   30s TTL lapses — or ever. (Learned shipping `hub_count`.)

3. **Everything is priced through `arbitrage.Graph.ref_values()`** (levelled BFS from the
   reference, poe2scout fallback for unreachable currencies). The board's per-currency **display
   numeraire** is `pref_num` — the highest-**volume** readable counterpart (MIN_READABLE walk in
   `board()`). Reuse `pref_num` / the frontend `numFor(r)` whenever you show a currency's price so
   it matches the cards (e.g. Mirror shows in Divine, Divine in Chaos) — never hardcode a unit.

4. **One-time settings seeds** follow the `_liq_floor_v1` pattern in `settings.py::get_settings`
   (and `_hub_seed_v1`, applied in `board()` once real data exists). Use this when a default needs
   to be computed from live data or back-filled for existing users: guard with a boolean flag,
   run once, then leave the user in control (their later edits stick).

5. **Market-side DB changes must not silently break the snapshot exporter** — the CLAUDE.md DB
   guardrail. Centrality/hubs touch **no DB** (computed live from the in-memory graph), so they're
   exempt; anything that adds a market table/column/kv-routing is not.

---

## Frontend patterns

- **Design tokens are law.** No raw hex in `.jsx` or `styles.css` — `var(--token)` in CSS, the
  `theme.js` export in JS. `cd frontend && npm run lint:style` enforces it (and bans raw
  `<input type="checkbox">`). Run it before every commit; it's in CI.
- **Reuse these components** before writing UI: `Toggle` (the only on/off control), `RefreshButton`
  (icon-only), `CurrencyPicker` (every currency field — progressive search), `CardDetail` (+ its
  `useAssetModal` / `rangeLabel`; it **requires** a `range` prop or `"all"` and throws otherwise),
  `Cur` (canonical currency icon+name). The board's **pulse-strip** groups (Hubs/Hold/Movers) are
  the pattern for at-a-glance clusters that click into `CardDetail`.
- **New pages are the failure mode.** Prefer a sub-tab, a badge/column on an existing view, or an
  inbox entry (see CLAUDE.md "ecosystem, not dashboards"). Hubs shipped as a tile glyph + a
  pulse-strip group + a CardDetail stat — zero new pages, zero new endpoints.
- **Scale-to-fit over premature wrap:** the pulse-strip measures itself vs its container
  (`ResizeObserver`) and applies `transform: scale()` to stay on one line, only adding `.wrap`
  below a floor. `vw`-based `clamp()` alone does NOT help near normal widths (it only shrinks near
  small viewports) — measure and scale when "always fits" is the requirement.

---

## Adding a settings-driven feature (end-to-end checklist)

Threading a new user setting all the way through (as `hub_count` did):

1. **`backend/app/settings.py`** → add the key + default to `DEFAULTS` (with a comment).
2. **Consume it** in the relevant backend module; clamp/validate at the read site
   (`max(1, int(s.get("hub_count") or …))`). If it affects `board()`, add it to the **cache key**.
3. **`frontend/src/components/SettingsView.jsx`** → add the field (themed `.field` + number input,
   or `Toggle`/`CurrencyPicker`) **and** add the key to the `persist()` whitelist — that function
   only sends listed keys, so a field with no whitelist entry silently never saves.
4. `/api/settings` PUT already deep-merges arbitrary keys and calls `invalidate_caches()`.
5. Rebuild the backend binary (gotcha #1) before checking on desktop.

---

## Testing & validation

- **The one test gate:** `./ops/run-tests.sh` (lint via `ops/lint.sh`, dependency audits via `ops/audit.sh`,
  then every product test suite via `ops/tests.sh`). Never permanently ignore a CVE in `ops/audit.sh`
  (owner, 2026-12-23): an unpatched upstream CVE must be actively acknowledged per run with
  `AUDIT_ACK_UNPATCHED=<CVE-ID>`, and every audit run is appended to gitignored `ops/.audit-runs.log`
  so the previous acknowledgement stays visible (`ops/lint/audit_check.py` refuses the ack once a fix
  version ships). The deploy scripts run `ops/run-tests.sh` first; run it yourself before every commit. Setup once: `python3.12 -m venv .venv-test && source
  .venv-test/bin/activate && pip install -r backend/requirements.txt pytest Pillow hypothesis discord.py`.
  The opener fuzz runs ~70 examples per test in the gate; `cd ops/feedback-bot && pytest tests
  --hypothesis-profile=long` for a real soak (3000 each, ~90 s).
- **Backend tests** are pure over a synthetic `arbitrage.Graph` — no DB needed (see
  `test_convert.py`, `test_centrality.py`). Prefer extracting a pure helper and testing that over
  trying to test `board()`/endpoints directly. `tests/golden/*.json` pin the arbitrage core's
  full JSON output (routes, stream==direct, convert, board) — a deliberate behaviour change
  regenerates them with `UPDATE_GOLDEN=1`. A few replays check a rule against the owner's own
  market DB (`tests/_proddb.py`); they are opt-in (`ARBITER_PROD_TESTS=1`) so the gate never depends
  on whether this machine's app ran recently.
- **Drive the real renderer** for any UI/data claim (`desktop-debugging.md`): `build:frontend` →
  launch with `--remote-debugging-port=9222` → `node scripts/cdp.mjs "<js>"` / `scripts/shot.mjs`
  / `scripts/console.mjs` (reload + capture renderer exceptions — a blank page after a rebuild
  means look here). A passing `vite build` proves compilation, not that the feature renders. The
  CDP tab is hidden, so animations freeze mid-flight — assert on settled DOM, not on a frame.
  ⚠️ The dev launch shares the packaged app's data dir: probe `/api` read-only, exercise writers
  through the UI, never `PUT`/`POST` synthetic payloads at user-data endpoints.
- **`transform: scale()` and clicks:** click targets still map correctly under a scaled ancestor
  (verified with `elementFromPoint`) — scaling the pulse-strip didn't break its chip buttons.
- **Owner review on the packaged app (a REQUIRED step, before committing UI/UX changes).** After the
  automated tests + your own CDP drive-validation pass, build the app the owner actually runs and let
  them check the changes in the real production binary — don't declare a UI change reviewable off the
  web/dev drive alone:

  ```bash
  cd desktop && npm run dist:mac:all          # from-scratch: backend + sidecar + frontend + electron
  #   (use `npm run dist:mac` if backend-bin/ + sidecar-bin/ are already current — faster)
  open desktop/release/mac-arm64/Arbiter.app  # launch in place on this Mac for the owner to explore
  ```

  To also CDP-screenshot the production binary yourself, launch it with a debug port instead of `open`:
  `desktop/release/mac-arm64/Arbiter.app/Contents/MacOS/Arbiter --remote-debugging-port=9222 &`, then
  `node scripts/cdp.mjs`/`scripts/shot.mjs` against `:9222` (backend on `:8210`). Heavy sidecar jobs
  (STUMPY/DTW) need ~30–60 s of numba cold-JIT after boot before `/api/signals` + `/api/arc` fill in.
  This is a **test build, NOT a ship** (building/running/CDP ≠ delivery — see CLAUDE.md), so it needs no
  ship authorization. Sequence: implement → tests + CDP drive → **owner reviews the packaged build** →
  commit → (only on explicit "ship") publish.

---

## Verifying the packaged Windows app (telemetry)

**T0 blockers, automatic.** Any full-sync fallback (seed failed / unreadable / unseeded, digest
cold start with a seed, a league refetched wholesale, empty mod tables with a seed) is reported
by the client as `[T0]: <kind>: …` (`devtelemetry.t0`, kinds in `T0_KINDS`) on the beta channel;
`ops/t0-scan.py` classifies the log and `ops/t0-check.sh` gates every stable release on it and on a
healthy `[mods]` startup line. See the runbook's "T0 gate". Tests: `backend/tests/test_t0.py`.

The policy — *the user is not your tester; build telemetry so YOU can see behavior* — lives in
CLAUDE.md. The mechanics:

- This Mac can't run the Windows build, and native-module / install / update / OS-permission
  behavior isn't observable from dev. So: add server-reporting telemetry to the thing under test,
  cut a build, have the user just *use* it, and read the results yourself:
  `GET /api/installlog` on the shazam web app, filtered by a `?p=<tag>` marker.
- **EE2 item texts and history queries.** The EE2 diagnostic (`desktop/src/dev-ee2-telemetry.js`)
  posts every item text EE2 read (`p=ee2-item`: price checks, clipboard add, Mods paste) and the
  history search URL the worker built (`p=ee2-query`). `./ops/pull-ee2-items.sh` pulls them from
  shazam's log into `desktop/test/fixtures/ee2/live/` (gitignored): one file per item plus
  `queries.txt`. Tests: `desktop/test/ee2-item-telemetry.test.mjs`.
- Existing markers: `p=backend` (spawn/exit/bind + the analytics
  probe), `p=login` (PoE/Steam login), `p=update` (auto-updater events), `p=ee2` (EE2 hooks),
  `p=sidecar` (sidecar + supervisor lifecycle).
- This is the **one sanctioned exception** to the desktop "server-for-updates-only" contract, and it
  is **beta/dev-only in every case**: every sender goes through `desktop/src/telemetry.js`
  (`installLog(marker, body)`, gated by `diagTelemetryOn()` in `main.js`) or
  `backend/app/devtelemetry.py` (`tlog(tag, msg)`, gated by `ARBITER_TELEMETRY=1`, which
  `main.js` sets only on beta/dev). Add a marker, never a second sender or URL. Report only what
  you need (never secrets / keystrokes / raw clipboard).

## Feedback reports ("Report a problem")

The design and the threat model: [`feedback-implementation-plan.md`](feedback-implementation-plan.md).
The shape: the app packages ONE sealed file (`arbiter-report-<ID>.arb`: state + logs + a picture of
every screen, X25519→HKDF→AES-GCM to the owner's public key), the user drags it into the Discord
`#bug-reports` forum, and a listener bot on shazam opens it. No drop point, no credential in the
app, no new outbound call (the invite opens in the OS browser); nothing can bill.

- **Code:** `desktop/src/feedback/` (`seal.js`, `redact.js`, `ring.js`, `bundle.js`, `snap.js`,
  `index.js`, `dests.js`), `desktop/src/preload-snap.js`, `frontend/src/components/FeedbackDialog.jsx`,
  `frontend/src/lib/{dests,errorRing}.js`; owner side `ops/feedback-bot/` (`bot/bot.py`,
  `bot/arbseal.py`, `opener/{opener,cell,dests}.py`, two Dockerfiles, the compose block).
- **Entry points:** ⌘K → *Report a problem…*; Settings → Diagnostics → *Report a problem…*. Files
  land in `<userData>/reports/` (the last 10 kept). One packaging per minute.
- **`?snap=1` mode:** the sweep loads the UI in a hidden second window with `preload-snap.js` (no
  IPC writer reachable) and a session filter that cancels any non-GET `/api` request from it. Under
  `SNAP` the app skips polling, notifications, toasts, hotkeys, the trade `<webview>` and workspace
  persistence; `window.__arbiterSnap({section, sub})` switches the screen and resolves once status
  is loaded and the screen's own fetches have gone quiet. Drive it yourself: open the dev app with
  `?snap=1` in `scripts/console.mjs` and expect no renderer exception.
- **Three copies of the screen list must never drift** — `frontend/src/lib/dests.js` (the UI),
  `desktop/src/feedback/dests.js` (the sweep), `ops/feedback-bot/opener/dests.py` (the opener's
  allow-list): `desktop/test/feedback-dests-sync.test.mjs` + `tests/test_cell.py` pin them.
- **Keys (done 2026-09-18, key id 1):** minted on shazam INSIDE the bot image, so the private half
  never exists anywhere else and nobody on the Mac side ever reads it:
  `docker run --rm -u 10001 -w /keys -v /etc/arbiter/keys:/keys -e PYTHONPATH=/app:/app/bot
  shazam-poe2-dashboard-feedback-bot python -m arbseal keygen <keyId>` (dir `/etc/arbiter/keys`,
  0700, owned by uid 10001 = the bot). It writes `feedback-key-<id>.pem` (0600, refuses to
  overwrite) and `feedback-key-<id>.pub`. Copy ONLY the `.pub` into the repo as
  `desktop/src/feedback/owner-key.pub` — `seal.js` reads it at load, `feedback-seal.test.mjs` checks
  it is 32 bytes, differs from the test key, and appears nowhere in code. Rotation: bump `KEY_ID` in
  `seal.js` + `arbseal.py`, keygen the new id, replace the `.pub`, keep the old PEM in `/etc/arbiter/keys`.
- **Discord (once):** a server with a forum channel `#bug-reports`; an invite that targets that
  channel → `DISCORD_INVITE` in `desktop/src/feedback/index.js` (placeholder until then). A bot
  application with *View Channel*, *Read Message History*, *Send Messages in Threads*, *Add
  Reactions*, and the **Message Content** intent (needed to see attachments). It also needs *View Channel* +
  *Read Message History* on `#feature-ideas` and `#feedback` (word-only forums, read silently). Token →
  `/etc/arbiter/discord-token` (root-owned, 0600); the forum channel id → `FEEDBACK_FORUM_ID` in
  shazam's `.env`.
- **Deploy** (the deploy rules and the web env's "Before you run" apply; audit afterwards, lessons go in the web env's
  list): `./ops/deploy-web.sh bot` (test gate → rsync `ops/feedback-bot/` + compose → builds and
  starts `feedback-opener`, and `feedback-bot` too once `/etc/arbiter/discord-token` exists on the box;
  pre-creates `feedback-inbox/` owned by uid 10001). Verified 2026-09-18: a report from the Mac app
  handled by the bot container against the live opener on shazam → ✅ + all 10 screens in the inbox;
  a tampered file → ⚠️ + `quarantine/`. The opener runs with `network_mode: none`, read-only root, no
  capabilities, pids/mem/cpu limits, and spawns a fresh child per report under rlimits (RLIMIT_AS
  512 MB, CPU 20 s, FSIZE 64 MB, NPROC 0, NOFILE 16, 30 s wall clock). `RLIMIT_AS` is a Linux
  guarantee — macOS ignores it, so that one sandbox test skips on a Mac.
- **Triage, resolve, close (2026-10-03):** the `triage-bugs` skill (`.claude/skills/triage-bugs`) and
  `ops/bugs.sh` (list / pull / triage / resolve / close / resolve-shipped; through sshshazambom → host
  `ops/feedback-bot/bugs.py`). Each report/post has `status.json` (new → triaged → resolved/closed)
  and `discord.json` (the post title + the WHOLE thread, from reporter/other — text only, never the
  reporter's uploads, never the bot's own messages). Keeping a post reads its thread's history; each catch-up
  re-reads a kept thread whose newest message moved (`state.json` posts' `last`), so replies posted while the
  bot was down land too. The bot's own replies move `last` themselves and never cause a read (owner, 2026-10-03). The bot stays the inbox's only writer: owner actions are files in
  `inbox/actions/` it applies every minute; resolve/close reply in the thread with FIXED texts
  (`bot.REPLY`) and archive where permitted. A fix commit carries `Fixes-Report: <id>`; only a STABLE
  release resolves it (owner, 2026-10-03: beta is development only): `publish-github.sh` runs
  `ops/bugs.sh resolve-shipped desktop-v<ver>` once a stable release is live; betas never do.
- **Feature ideas and feedback (2026-10-03):** the bot also reads the `#feature-ideas` and `#feedback` forums
  (found by name in the bug forum's server: `bot.TEXT_FORUMS`). Their posts are words only, kept silently (no
  attachment fetched, no reaction, no reply) under `feedback-inbox/ideas/<threadId>/` and `feedback/<threadId>/`
  (`discord.json` + `status.json`). They never move the bug forum's catch-up mark, and catch-up keeps any post it
  doesn't hold yet, however old. `ops/ideas.sh` (list / pull / seen, through `bugs.py --kind`) is the interface;
  the `pull-ideas` and `pull-feedback` skills drive it. Those posts can only be marked seen: resolve/close reply
  with a bug-report text, so `bugs.py` refuses them there, and bug listings never show them.
- **Missed posts:** the starter message can 404 for seconds after its thread appears (uploads still
  processing — report XWZGZ0 was lost to a single fetch at +2 s). The bot retries with backoff
  (`RETRY_DELAYS`), keeps a still-failing thread in `state.json` `pending`, and catches up every
  5 minutes as well as at login; catch-up retries pending threads whatever their age.
- **Reading a report:** `~/feedback-inbox/<shortId>/index.html` (screens + logs + state, every
  string escaped, CSP `default-src 'none'`), `report.json`, `logs/*.txt`, `screens/NN-<screen>.jpg`
  (re-encoded pixels — never the reporter's bytes). Unreadable files → `quarantine/<threadId>.arb`,
  the raw sealed bytes; `state.json` holds the last thread id for catch-up.

## Trading workspace pieces (added 2026-09-17)

- **Vendored EE2 query port** — `desktop/src/vendor/ee2-query` (generated; never hand-edit: the drift test
  compares every file to `data/MANIFEST.json`). Refresh with `node desktop/scripts/sync-ee2.mjs`
  (`--src ~/Exiled-Exchange-2` for a local checkout, `--tag vX` to pin, `--offline` to keep the GGG snapshot,
  `--no-goldens` to skip the EE2-vitest golden run). `publish-github.sh` runs it after the initial test gate on
  every release, restores the vendored files and goldens to HEAD if the sync fails, and re-runs the test gate
  before committing when files change. EE2's vitest needs Node ≥ 20 — the script finds one (Homebrew) if the
  shell's is older.
- **Driving the history flow without EE2 installed:** in a dev launch,
  `window.poe2desktop.dev.ee2Item({ raw, origin: 'ee2' })` pushes a fixture through the real consumer +
  utilityProcess worker (main refuses it when packaged). Fixtures: `desktop/test/fixtures/ee2/items/*.txt`.
  The CLI form: `node desktop/src/ee2-history/worker.js --stdin --league "Standard" < item.txt`.
- **Telemetry markers** added: `ee2` (history-*), `ws` (workspace save/undo/flush), `sales`, `curtab`.
- **Stash tab** (since 2026-10-08 the Stash section — holdings first, then Arbitrage, Strat Calculator — replaces
  "Strategy"; Hold and Top movers (ex-"Positive movers" toggle) sit under Economy, Hold first; screen id `stash`, sub `stash`; was Trading › Sales, then Trading › Stash; the diag marker stays `sales`) — main fetches Merchant History under policy `trade-history`; the backend's `sales` table
  (user migration 5) is the ledger. Only `POST /api/sales/ingest` writes it.
  For manual (uncovered) currencies, a new sale credits `capital` directly when made after the user last
  COUNTED that currency (`db.sales_ingest`, one transaction for upsert + check + credit). For currencies
  covered by active public stash tab sync, `capital` stores pure Vault/counted base quantities and
  `db.sales_ingest` never mutates `capital`; instead, `db.get_capital(league)` (memoized on `db.tx_gen()`)
  derives uncollected Merchant proceeds at read time from `sales` against per-currency site-clock `settled`
  cutoffs and returns the combined fungible `Vault + Merchant` total invisibly. A count = typing a total or
  removing a holding: the Stash sends those as `counted` on `PUT /api/capital` (advancing `capital_counted_at`
  and `settled`), Add-bar adjustments travel as idempotent `deltas` + `delta_id` (adding onto `held` without
  baking pending sales), and untouched covered currencies echoed in `entries` preserve their stored base.
  Sale times are on the trade site's clock: fetches pass their `Date` header as `server_time`, the backend
  stores `last_skew_s` (including `0.0` when healthy) to keep all cutoffs aligned, and ingest returns `added`
  ({currency: amount}) which the Stash adds to unsaved typing (`addCredit`). On detach or full sync teardown,
  any already-derived pending sales fold into `capital` and freeze `capital_counted_at` so coverage exit stays
  order-independent. User migration #11 (`_m11_split_sales_pool`, idempotent on `_sales_pool_v1`) upgrades
  pre-split profiles (stripping baked-in credits while preserving post-sync manual recounts and healing
  untagged beta.1..3 `detached` ghosts).
  Tests: `backend/tests/test_sales_credit.py`, `backend/tests/test_sales_pool.py`, `backend/tests/test_stash_player_sim.py`.
- **Public stash tab auto-sync (2026-12-23; expanded 2026-12-24)** — `desktop/src/trade/currencytab.js` searches the
  signed-in account's unpriced public stackable items (`status: any`, `sale_type: unpriced`, `misc_filters.stack_size >= 1`,
  no category filter — captures currency and stacked fragments/boss keys in one query space while excluding gear,
  tablets, and waystones) through the shared `account.js` resolver (which persists the resolved account handle to
  `userData/trade-account.json` and trusts it via `proxy.hasTrustedTradeSession()` when `www.pathofexile.com`'s
  session-scoped cookie drops on restart, resetting on connect/disconnect/401) and `budget.js` (`spare: 0.7`, `MAX_TAB_IDS = 300`,
  50-id PoE2 page cap via `sort: stack_size` keyset pagination interleaved with 10-item fetches, incremental
  `indexed: desc` 1-search+1-fetch steady-state polling with deletion ID-diff cache reuse, 5 min resume cursor, and
  0-request cached snapshot reapply on custom tab edits), and posts minimal `{stash, x, y, qty, max, name, base, frame, icon, at}`
  rows to `POST /api/capital/tab`. `backend/app/currencytab.py` auto-detects the 8 invisible default premium specialty
  tabs (Currency, Breach, Delirium, Abyss, Fragments, Ritual, Expedition, Essences via `slot_proof` `qty > max` or
  `y == 0 and x > 23` plus game-derived `Registry.groups()`, supporting 2D specialty layouts and `frameType: 0` boss
  keys) and merges any user-named extra tabs from settings `stash_sync_tabs` (`SETTINGS_OUTSIDE_THE_GRAPH`).
  `db.capital_from_tab` upserts seen currencies into the Vault base (`capital`) and clears absent ones only
  when either (1) the item disappeared from still-synced source tab(s) (`slot_tabs` / `zero_tabs` /
  `detached_tabs` in `USER_KV` key `currency_sync_state`) or (2) it belongs to a covered stackable specialty
  subcategory in `currencytab._SUBGROUP_TABS` (matched against `gold_fees_meta` via `Registry.group_meta`,
  excluding `Metadata/Items/SoulCores/` socketables such as Abyssal Eyes and Raven-Touched Shard), never
  touching user-managed items (Lineage support gems, uncut gems, runes, soul cores, idols, waystones,
  unstackable logbooks/reliquary keys, or items from tabs made private/collided/removed). Per-currency
  site-clock `settled` cutoffs (plus `slot_at` monotonic `indexed` checks and `last_skew_s` calibration)
  keep uncollected Merchant sales intact across unrelated tab activity and settle each currency only on a
  real count change, vanish, or coverage change. Tests: `backend/tests/test_currencytab.py`,
  `backend/tests/test_capital_from_tab.py`, `backend/tests/test_sales_pool.py`, `backend/tests/test_stash_player_sim.py`,
  `desktop/test/currencytab.test.mjs`, `frontend/test/currency-tab.test.mjs`,
  `frontend/test/lifecycle/stash-currency-tab.test.jsx`.
- **Stash groups (2026-10-03)** — holdings group by the game's own Currency Exchange category:
  `currencies.Registry.groups()` reads gamedata's `gold_fees_meta` by metadata id and serves it as
  `group` on `/api/currencies`; an item the exchange doesn't list keeps the trade site's category. No
  category list or mapping lives in code (the trade-site label is wrong for this: it files every omen and
  Raven-Touched Shard under Ritual). A group's icon is its most-traded item (`liquidity.group_icons`, on
  `/api/capital` as `group_icons`). Net worth = every holding at paper; liquid net worth = `realizable_ref`
  of the holdings switched on. Switches are settings `stash_counted` {id: bool} (only choices stored);
  the default is `COUNTED_BY_DEFAULT` in `frontend/src/lib/stash.js`.
- **Arbitrage capital (2026-10-03)** — loops start only from `arbitrage.loop_currencies()`, THE rule:
  `CASH` (chaos/exalted/divine) plus the top `ARBITRAGE_HUBS` (10, never fewer than `hub_count`) PageRank
  hubs, minus any holding the user switched off on Stash (`stash_counted`, read fresh from settings — not
  the graph's copy — and part of the route cache key, so a flip needs no cache clear). `_search_setup`
  filters the capital (a notional search also starts only there); `/api/capital` rows carry `arbitrage`
  (the same rule), which the Arbitrage rail lists, and `counted_by_default` (the one default). Stash totals still count every holding. This removes
  loops that started from other holdings, so the next release's regression gate needs an acceptance.
- **Drive scripts:** target workspace rows by `data-id` (never by name — names collide with real searches).

### Regex (Trading → Regex, added 2026-09-24)

The in-game search-string builder for Waystones and Tablets. Plan, decisions and data:
[`regex-filters-plan.md`](regex-filters-plan.md). Pieces: `frontend/src/lib/regex/`
(pure generators: `number.js`, `terms.js`, `waystone.js`, `tablet.js`, `trade.js`, `shortest.js`,
`defaults.js`, `index.js`); `frontend/src/data/regex/` (the shipped tables, built by
`frontend/scripts/sync-regex-data.mjs` from the hand-authored `pools/*.txt`, `tooltip-lines.json`
and `map-names.json`, hashed in `MANIFEST.json`); `components/RegexView.jsx`, `RegexResult.jsx`,
`ModPicker.jsx`, the shared `Knob.jsx`. Settings persist under `regex_tools` in the settings blob.
**When a patch adds a mod:** add its line to the pool, run the sync, read the token it got, commit
both. The fuzz suite (`frontend/test/regex-fuzz.test.mjs`) models the tooltip and the search box;
a wrong assumption about the game is one edit there. `frontend/scripts/regex-number-goldens.mjs`
regenerates the number goldens from the reference implementation (dev only, pinned commit,
source stays in `~/.cache`); `frontend/test/regex-number-golden.test.mjs` holds `number.js` to them.

### Mods (Trading → Mods, added 2026-09-25)

The modifier pool viewer: what can roll on an item type between an orb's minimum modifier
level and the item level, and how likely each family is. Design and decisions:
[`mods-page-design.md`](mods-page-design.md); research: [`mods-page-roadmap.md`](mods-page-roadmap.md).
The tables are **market data**: `backend/app/modpool.py` derives them from the RePoE PoE2 export
and poe2db's currency pages and writes `mod_pools` / `mod_currencies` (in `SEED_TABLES`), rebuilt
on shazam by `ops/publish-market-snapshot.sh` before every seed, so a new patch's pools ship
with the next seed and no file in the repo changes. `GET /api/mods/pools` and
`GET /api/mods/pool/{id}` read them. Client pieces: `frontend/src/lib/mods/` (pure: `pool.js`
arithmetic, `orbs.js`, `defaults.js`, `format.jsx`; `index.js` the session store),
`components/ModsView.jsx`, `ModsBar.jsx`, `ModTable.jsx`, `ModFamily.jsx`, `ModSection.jsx`,
the shared `Num.jsx`. Settings persist under `mods_tools`. "Search on trade" on a family:
`lib/mods/trade.js` builds the query in the Regex frame from what main's `mods:lookup`
(`desktop/src/trade/modsearch.js`, EE2's stat + item catalogues) returns; web has no button.
`lib/mods/stash.js` (Find in stash) maps a waystone/tablet family to the Regex tab's wanted
modifiers by printed line and writes `regex_tools` before `nav.openTrading('regex')`
(tests: `frontend/test/mods-stash.test.mjs`). `lib/mods/prices.js` (`forcedBy`, `priceOf`) joins
grants to tiers by text and reads `modpool.prices(pool_id)` (`/api/mods/pool/{id}/prices`, the
value table by grant name; tests: `frontend/test/mods-prices.test.mjs`, `test_modpool.py`).
Paste item: `desktop/src/vendor/ee2-query/index.js` `parseItem` → worker `parse` message
(`ee2-history/worker.js`, host `parse()`, consumer `parseItem`) → main `mods:item` (reads the
clipboard; only the parse crosses) → preload `trade.modItem` → `lib/mods/item.js` (`poolFor`,
`matchItem`, `slotsFor`) and `atLevel(..., onItem)` (tests: `desktop/test/mods-item.test.mjs`,
`frontend/test/mods-item.test.mjs`).
Tests: `backend/tests/test_modpool.py` (derivations over `tests/fixtures/mods`, a trimmed
export), `frontend/test/mods-*.test.mjs`, `desktop/test/mods-search.test.mjs` (the real
vendored data, so an EE2 sync that renames a group fails here).
**Which tiers a pool shows** (`build_pool`): the base and bone sections follow the export's spawn weights for the
item's own tags. A section a **socketable** opens ("Can roll X modifiers": soul, destruction, …) shows its whole pool on
every item the socketable fits, whatever the base (owner 2026-10-12; poe2db lists it so). Jewels and relics carry their
own domain's **Corrupted** modifiers, and a jewel the upgrades of them (the ones weighted on no class); a pool with no
corruption of its own (tablets, waystones, flasks) shows neither. Checked pool by pool against poe2db's `ModsView`
pages 2026-10-12 (74 pages, ~11,100 tiers) and again for 1.0 on 2026-12-13 (85 pages, ~14,300 tiers).
**1.0 (2026-12-13):** a Time-Lost jewel's wording ("Small/Notable Passive Skills in Radius also grant …") is not in the
export; `radius_scopes_from` reads it off poe2db's Time-Lost Diamond page and the last good list is kept in
`kv_ops.mods_meta["radius"]`. The Bloodvials' Bloodmarks are the `conquerors` mod domain (`OPENED_DOMAINS`, a section on
the classes its mods plainly name). A lord key is "unveiled" when any of its mods carries the tag. Gear's Corrupted
upgrade leaves out the upgrades weighted on no class (the jewel's). Where poe2db and the export disagree the export
wins: poe2db lists zero-weight tiers (two Destruction mods), a life-flask mod on mana flasks, and the new shield
classes without their attribute tags; it has no page for waystones, logbooks or three-attribute armour.

**The tables are built on shazam only** (`python -m app.modpool --force`, run by the snapshot
publisher) and reach installs in the seed. A backend with a seed bundled (every desktop install,
the dev app included) refuses `POST /api/mods/refresh` (403). To rebuild locally, run the same CLI
against the data dir: `cd backend && DATA_DIR=<dir> ../.venv-test/bin/python -m app.modpool --force`.

### Crafting recipes in route search (added 2026-09-30)

Route search uses three kinds of recipe step, merged in `recipes.edges()`. The graph, lot sizing,
`traded_rate` and the route glyphs already handled recipes; only the data was missing.

| Recipe | Where it comes from |
|---|---|
| **Disenchant (orbs)** | A rule in `recipes.disenchant_recipes`, applied to the currency names. |
| **Reforge (bench)** | `modpool.refresh()` on shazam parses poe2db's `Reforging_Bench` 3-to-1 list (`bench_recipes_from`) into kv_ops `bench_recipes`, which rides the seed. |
| **The user's own `recipes.json`** | The Recipes editor. It wins over a derived recipe with the same id. |

- **⚠️ Disenchant is INTENDED behaviour, not a bug. Do not remove it.** The owner confirmed it
  in-game on 2026-09-30:
  - a Greater orb disenchants into exactly 3 of its orb, and a Perfect orb into 3 Greater;
  - it applies to orbs only. Jeweller's Orbs and runes do not disenchant; essences are untested.

  No guide or patch note documents it (they only describe gear → shards), so do not "correct" it
  against online sources.
- **⚠️ Recipes never change market data.** A recipe may take a market's pair in `Graph.edges` /
  `adj`, which is what route search and Convert walk. Everything that prices, ranks or describes a
  market reads `Graph.market_edge(a, b)` / `Graph.market_edges()` instead, which give the market
  itself:
  - the value table and `ref_values`, `direct_rate` and `traded_rate`;
  - the busiest-market ranking and centrality;
  - the Board's price cards and the Market table;
  - the deep scan, so recipe loops never take one of its runs from a market loop (recipe loops come
    from the 3-step search).

  The thin-market cull spares no recipe end. `test_recipes_never_change_the_market_data` pins this,
  and `ops/regression-diff.py` checks it on real data.
- **Reforge:** essences are left out because the bench turns 3 essences into a *random* one. An
  empty parse keeps the last good list and fails the cron.
- **The editor stays user-only** (`load`/`save`). Derived recipes never land in the user's file, and
  a new install's file is `[]`.

- **Convert** exempts a recipe's value gain from the 2% "phantom gain" cap only when the conversion
  starts by using the recipe on what you hold (Greater Aug -> Aug). A recipe met later in a path
  stays capped: that's arbitrage, and it belongs on the Arbitrage page. "Direct market" is always the
  market, never a recipe.
Tests: `backend/tests/test_crafting_recipes.py`. They parse the real bench page
(`fixtures/mods/reforging-bench.html.gz`) and include the owner's disenchant loop and a reforge loop,
run through the real `Graph.build` and route search.

### Trade tap + Reprice in the cheapest currency (Trading → Workspace, added 2026-10-02)

Design and arena record: [`reprice-design.md`](./reprice-design.md).

- **Two GGG sites** (owner, 2026-12-13; `desktop/src/trade/urls.js` holds the constants and `originFor(path)`).
  PoE2 trade lives on **`pathofexile2.com`**: the page at `/trade/search/poe2/<league>/<id>`, the API at
  `/api/trade/{search,fetch,live,whisper,history,data}` (same request shapes as the old `/api/trade2`).
  `www.pathofexile.com` keeps the account (login, `/my-account`) and its `/trade` is **PoE1's**: a PoE2 league
  there is rewritten to PoE1's current league. The old `www.pathofexile.com/trade2` still answers search and
  fetch but its live socket returns 401 for everyone, on GGG's own page too. `proxy.js` `poeRequest` sends a
  path to the site that owns it. The backend's unauthenticated `data/static` and `data/leagues` calls stay on
  the old host: the new site answers those only to a signed-in session.
  - **The sign-in handoff** (`trade/handoff.js`, wired in `proxy.js`): pathofexile2.com keeps its own cookies
    (`POESESSID`, `cf_clearance`), set only when one of its pages loads in the app's browser session and
    signs itself in through `/oauth` on both sites (about 4.5 s, measured). `ensureTradeSession()` answers one
    of three verdicts: `ok`; `auth` (nothing is sent, requests answer 401 before a budget slot is reserved, a
    live row shows "Reconnect"); `unreachable` (offline, a rate limit, Cloudflare's check in the way: **not** a
    sign-out — requests are still tried so the real error shows, a live row waits a minute and retries).
    The cookie jar says whether a session exists (no request); a refused request (401) doubts the jar, and
    the next request loads the trade page once in a hidden window. `pageVerdict` reads what that window
    shows each second: resting on `/trade/search` with the cookie = `ok`; resting on a login form = `auth`;
    failed to load, or still on Cloudflare's check when the wait ends = `unreachable`. Connect runs the
    handoff again, unawaited, and may show the page (a check only a person can pass, or the login form); a
    sign-in or sign-out outdates any run in flight. Telemetry: one `live` line per handoff
    (`handoff ok|auth|unreachable shown=… ms=…`).
  - **The site is never asked whether the session works.** There is no cheap probe: `data/leagues` wants a
    token only the page holds (401 to a signed-in cookie session), `data/filters` answers everyone. And
    asking `data/leagues` every 1.5 s during a handoff got the session rate limited by Cloudflare (429, its
    "Just a moment" page, then a "Verify you are human" box that lasted about 25 minutes). A failed handoff
    is remembered for 30 s and not repeated for 5 min. A live handshake answered 429 waits 5 min.
  - **No `?q=` links on the new site** (measured 2026-12-14): the page ignores `?q=` and opens an empty form
    on "Any". A search's id IS its query (the JSON, gzipped, base64url), and the site accepts one built
    locally, so `frontend/src/lib/session.js` `queryUrl` opens a stored query as an id link (`slugOf`, fflate;
    no request). An empty search's id is refused ("Failed to load search state. The search is no longer
    valid."), so a new tab (`tradeHome`) is the bare search page and `WorkspaceView` `ensureInstantBuyout`
    sets the dropdown: it opens on a `focus` event and an option is chosen with a `click` (the old site's
    took `mousedown`). A home tab never saves an empty search (`isHomeSlug`). Main (`trade/urls.js`
    `queryUrl`) keeps the `?q=` text form for diagnostic lines only.
  - **Listing fetches and the limit** (measured on GGG's own page, 2026-12-14): every live message costs one
    `fetch`, sent within ~10 ms, never batched (two tokens joined answer 400); a token stands for up to 5
    listings. The fetch policy is shared with ordinary result fetches: 6 per 4 s (account), 100 per 5 min
    and 1,000 per 3 h (IP). `gateway.py` runs every policy at half of that. `Policy.pressure()` is the used share of the fullest
    window of a minute or longer; Trading → Live shows a banner once it reaches the budget's share (`near_limit`)
    while a live search runs (`liveErrors.js nearFetchLimit`, read
    through `statusStore.loadRateLimits`). Refused listings raise one notice a minute, not one each.
  - **What a page load costs** (measured 2026-12-14): opening any search by its id sends `GET search/<id>` and
    `POST search`, two requests on the search policy, whose account limit is 3 per 5 s. Two rows opened
    inside five seconds reach it. The handoff therefore loads a league's bare search page
    (`handoff.js HANDOFF_PAGE`), which signs in and runs no search; the site's `/trade` restores the last
    search. Hidden handoffs are at least a minute apart. The embedded page's own 429s are one `tap` line
    (`tap 429 trade-search retry-after=…`).
  - **0.3.24-beta.1 lessons:** listing fetches ran at 80% of the limit, exactly where `STATE_HOLD` penalises,
    and the owner was rate limited at once; back to half. The Instant Buyout dropdown step is for a new tab
    only and clicks once (a saved id and a stored query carry their status). An empty search is never
    written into any row (`homeCapture` + `isHomeSlug`): the page lands on one after a sign-in bounce.
  - **QA after beta.1 (2026-12-14), the Workspace in a rate-limited state:** two saved rows opened a second
    apart are four search requests against three per five seconds: a 429, a minute's lockout, and every row
    opened in that minute shows an empty form. So (1) a page that opens a search is held until the one before
    it is 6 s old and until a lockout ends (`frontend/src/lib/tradePace.js`; the webview is not mounted
    meanwhile); (2) the tap sends `{ kind: 'limited', policy, load, retryAfterS }` for every 429 the page gets,
    and now watches the page's own `GET search/<league>/<id>` under the search budget; the Workspace shows a
    banner with the wait and reopens the row whose load was refused (`limitStore`); (3) a row's id is replaced
    only by a different search (`session.js sameSearch`: the site re-spells a search as it loads it); (4) one
    live state, `armed`: the site's own "Activate Live Search" arms the row and the window is remounted off
    `/live` (the engine runs the search; the page's own socket would fetch every listing twice), `/live` is
    never stored or mounted, and a search with no filters is never run live. A row let through is let through
    once: going back to it is a new, paced load.
  - **Neon's review of that batch (2026-12-14):** the page is taken off `/live` whatever row it is (History,
    a duplicate, no filters, none selected); the league is part of the pacing key and nothing loads before the
    league is known; `useLiveSync` matches the engine to each armed row's search, not just its id (an edited
    or repriced live row is stopped and started on the new search); one rule says what runs live
    (`session.js runsLive`: armed, has a search, has a filter), used by the engine, the rail badge, the
    Workspace chip and `armFolder`; the wait shown after a 429 is the backend's answer to `observe`
    (`penalty_remaining_s`), never headers read in JS; a handoff page the site answered with an HTTP error is
    not a session.
  - **A live row holds its connection while its search changes (0.3.24-beta.3, owner 2026-12-14).** The trade
    page changes its address twice per search, each change is saved into the row, and beta.2 reconnected on
    each: four reconnects in 31 s in the owner's Windows log. `useLiveSync` now waits `LIVE_SETTLE_MS` (5 s)
    after the last change, then switches once; a change back, or a stop, cancels the switch.
  - **A live message is one token** (`{ result: "<JWT>", count: n }`) standing for `n` new listings; it is
    fetched alone (`fetch/<token>?query=<id>&realm=poe2`), as the site's page does.
- **The trade tap** (`desktop/src/trade/tap.js`): Electron's debugger on every trade webview, attached from
  `app.on('web-contents-created')`. It may only send `Network.enable` and `Network.getResponseBody` (a test fails on
  anything else: a `Page.reload` sent to a webview reloads the whole app). It reads the page's own
  `pathofexile2.com/api/trade/search`, `fetch` and `data/filters` responses and sends `trade:tap` projections (`search` body + result
  ids, `fetch` rows `{id, amount, currency}`, `options` = the price filter's currencies). No account, stash, token,
  whisper or item data leaves main. Re-attaches when DevTools releases the slot; a remount ends it (`target closed`)
  and the new window is attached on creation. Telemetry marker `tap`.
- **Measured facts** (5 probe runs, 2026-10-02): no Cloudflare effect with the debugger attached; the site sends no
  exchange rates; the price filter's option ids are the listings' currency ids (plus `exalted_divine`, a mode); a run
  search's gzip slug decodes byte-equal to the query the page POSTs; the site re-serializes filters in its own shape
  (`{min:null, max:null, option}`), so compare decisions, never bytes, against a page's echo.
- **Found proving it (2026-10-03):** a search's id is the same gzip+base64url form as its slug (~140 chars with `-`/`_`),
  not a short code; and the window's address switches ~60 ms *before* the tap reports the new search, so the page
  counts as the row's only once its query equals the row's decoded link (`pageIsRows`). A budget "not yet" is waited
  out once inside `listings.js` (capped 10 s): the window awaits one answer, never polls.
- **Reprice** (`frontend/src/lib/reprice.js`, pure; `useReprice.js` wires it): offer when the listing shown first is
  not the cheapest loaded currency at Arbiter's rates (`/api/strategy/calc?prices=1`) by more than 5% (`TAU`). Each
  currency's first loaded row is its minimum (the site's sort is exact within a currency). Sibling evidence: the same
  search under another price filter, 10 minutes, memory only. The action writes the repriced query through
  `workspaceStore.repriceSearch` as an app-built slug (`encodeSlug`: the query gzipped, the same form the site uses),
  saved at once so nothing waits on the site. Undo: `restoreSearch`, byte-identical. No setting (CLAUDE.md → Configuration).
  Beta telemetry (`ws`): `reprice-offer lead= best= gap=`, `reprice-click`, `reprice-verify ok|mismatch`.
- **Search once, click once:** after the row's own search, `samplePlan` fetches every 10th of the ids the search
  returned (plus the last) and `gapPlan`, only if undecided, the ≤9 ids before a currency's first sampled row —
  `trade:listings` (`desktop/src/trade/listings.js`, budgeted `trade-fetch`, never a new search). 1–2 fetches a search.
- **Find cheapest** (owner, 2026-10-03): the check on demand, mainly for a page filtered to one currency (the
  automatic check never samples those). The strip shows one thing at a time (`reprice.findState`): **Find cheapest**
  → **Checking…** → **Reprice in X**, or **Already cheapest** (kept while on that search). The click sends the page's
  search without its currency filter (`equivalentQuery`) to `trade:recheck` (`listings.makeRechecker`): one budgeted
  search + two fetches (first ten, sample), ordinary priority, one wait, cancelled on moving on. Its listings become
  5-minute evidence for the search (`pageFromRecheck` → `remember`). Telemetry `reprice-find rows= ms=` (how long the
  user saw "Checking…").
- **The limiter adopts the site's real rules** (found measuring Find cheapest, 2026-10-03): pyrate-limiter rejects a
  rate list whose longer windows allow a higher rate or repeat a window, and the site's halved rules are exactly that,
  so `Limiter(...)` threw and every policy silently kept its defaults (searches 1 per 10 s). `gateway._rate_chain`
  turns the rules into a valid list without loosening any (equal windows → the stricter limit; a rule a stricter one
  implies is dropped). A full limiter now says "retry in" its shortest window, not 30 s.
- **Rate-limit safety (owner, 2026-10-03: "I'm worried about rate limits"):**
  - The tap reports the page's own `search`/`fetch` X-Rate-Limit headers to the budget (`budget.observe`), so
    `gateway.Policy` sees the user's browsing, not only the app's requests.
  - Reprice listings are low priority: `acquire(policy, { spare: 0.5 })` → `Policy.try_acquire_now(spare)` refuses
    unless every window the site last reported has half its share free (`Policy.headroom()`; a window that has
    rolled over since counts as free). A refusal spends nothing.
  - One retry: a budget "not yet" is waited out once inside `listings.js`. Moving on — another row, ↻, a hidden
    Workspace sub-tab, leaving Trading — calls `trade:listings-cancel`, which drops every fetch still waiting before
    anything is sent.
  - 5-minute cache: a search whose deeper listings were fetched in the last 5 minutes is not fetched again
    (`sampledRecently`); evidence (siblings) lives 5 minutes too.
- **The trade-window drive helper** `desktop/scripts/webview.mjs` (nav / click / type / key / wheel / shot / url): Input
  events, Page.navigate and screenshots only — never Runtime or Page.reload. nav/click/type/key take `--row <data-id>`
  and are refused unless that row is the active one (or none is): the Workspace saves every search into the active row,
  which on a dev or packaged launch is the owner's (`scripts/webview-guard.mjs`). A local permission rule allows it.
- **Driving it:** a throwaway row made with the + button, one default-sort search for a mixed-currency stackable
  (Revelatory Wombgift: vaal on top, cheaper chaos from rank ~26) → the chip appears without scrolling → click → the
  page leads with the cheapest currency. Delete the row after and diff `/api/trading/workspace` against a snapshot.

Tests: `desktop/test/tap.test.mjs`, `desktop/test/listings.test.mjs`, `desktop/test/budget.test.mjs`,
`backend/tests/test_ratelimits_api.py` (headroom, the real rules as a working limiter), `frontend/test/reprice.test.mjs`,
`frontend/test/workspace-reprice.test.mjs`, the store fuzz's reprice round trip.

### Stash → Strat Calculator (added 2026-10-01; the tab was "Strategy" until 2026-10-08)

Tracks a farming session's net divines per hour. The pure model is `frontend/src/lib/stratcalc.js`; the
view is `StratCalcView.jsx`; the strats are the user kv `strat_calc`, checked by `backend/app/stratcalc.py`
`validate` (the model clamps to the same limits, so a save is never refused).

- **Tablet setups.** A strat's tablets are lines (`{ id, base, name, slots, price, cur, link? }`), four slots
  in all. A tablet's cost is spread over its **full uses**, which come from data, never a list in code:
  `modpool.refresh_tablet_uses` (part of `modpool.refresh`, run by the seed publisher on shazam) reads
  poe2db's Tablet page (normal bases: 10) and each unique's page. For a unique it reads the **sample item**
  (`implicitMods … \n<n> uses remaining`), not the tooltip or the Stats row, which show the base's 10 for the
  5-use uniques. The result is kv_ops `tablet_uses`; it rides the seed and reaches the view as `uses` from
  `GET /api/strategy/calc`. A unique without a sample item (Forgotten By Time) is unknown: it is not offered,
  and never guessed. Local rebuild: `cd backend && DATA_DIR=<dir> ../.venv-test/bin/python -m app.modpool`.
- **Linked trade searches** (Per map and each tablet line). The 🔗 opens `TradeBuilder.jsx`, the real trade
  site in a dialog:
  - **Reading the search:** the dialog holds the search its window shows (`stratPricing.windowSearch`). It
    opens on a `?q=` link; it follows the address through `trade:webview-nav`, filtered to its own webview
    (`shouldAcceptNav`), read with `searchOfLink`; and it takes the page's own search from the trade tap
    (`trade:tap` `kind: 'search'`, matched by webContents id) — a run search can land on a short id the
    address doesn't carry (owner bug 2026-10-03: "Use this search" linked the base search). The tap only
    reads what the page received (CDP Network); the page is never scripted or navigated.
  - **Linking and pricing (`lib/stratPricing.js`, tested with a fake trade site in
    `test/stratcalc-pricing.test.mjs`):** linking a new search clears its back-off so it is priced at once;
    "Use this search" on the search the line already holds changes nothing (`sameSearch`); a price that
    arrives for a search the line no longer holds is dropped, and so is its "again in a minute". On the
    first price after linking, the line's currency follows the search (its own price currency, else the one
    most of its ten cheapest listings are in) — never over a typed price or a currency picked since.
    Unlinking keeps the found price as a typed one in the line's currency.
  - **Pasted links and saved searches:** a pasted link or a Trading-tab search is read the same way
    (`session.searchOfLink`; `workspaceStore.savedSearches` / `searchOfNode`, never History rows): a saved
    search's slug is its query, gzipped and base64'd.
  - **Pricing:** the average of the cheapest 10 listings, in divines, refreshed hourly. It goes through
    `trade:query-price` (`makeQueryPricer`) under the shared budget. That one engine prices everything:
    unique floors (`regex/trade.js` `uniqueQuery`), tablets and waystones. It sends every query Instant
    Buyout, cheapest first. A typed price wins.
  - **⚠️ Full uses:** every tablet price search is held to the tablet's full uses and to uncorrupted
    (`regex/trade.js` `fullTabletQuery`; `withFullUses` is shared with the Regex tab). Waystone searches
    are only forced to Instant Buyout.
- **⟳ per strat** (`restale`): that strat's floors and links become due now.
- **Loot "+"** (owner, 2026-10-03): each loot row's count has a small "+" (right-click: one back, never
  below 0; `stratcalc.bump`). Fixed costs have none.
- **Open in Trading** (`lib/stratTrading.js`): selects the saved search with the same filters (key order
  ignored; History skipped) or adds it to a "From strats" folder. It waits for the workspace to load.
- **Sharing:** `.arbiterstrat` files (`exportStrats` / `importStrats`).
  - **Export** carries the setup and the results, but no market prices and no running clock. It is saved to
    Downloads through `ws.exportFile`.
  - **Import** (⤓ or dropping a file on the sidebar) gives copies in an "Imported" folder, repaired like
    saved data. A file that cannot be read whole imports nothing.

Tests: `frontend/test/stratcalc*.test.mjs`, `tablet-price-query`, `trade-link`, `strat-trading`;
`backend/tests/test_stratcalc*.py` (the e2e fuzz drives the real JS through save and reload),
`test_tablet_uses.py` (poe2db fixtures in `tests/fixtures/mods/poe2db-*.html.gz`);
`desktop/test/uniqueprice.test.mjs`.

## Deploying a desktop release (mechanics)

Full runbook: [`release-runbook.md`](./release-runbook.md) — check its "Before you run" traps first and audit the
deploy after (step 8; the deploy rules above). Shape: bump `desktop/package.json`,
commit on `main`, then `cd desktop && ./publish-github.sh` — it runs the test gate, pushes `main`,
dispatches the Windows CI (no tag is pushed — publishing the draft creates it; CI builds the `.exe`s with the shared `build-*.sh` scripts), builds
the Mac app, waits on the CI run via `gh run watch`, and uploads both platforms into the same
**draft** release, which goes public in one verified step at the end
(`desktop/scripts/release-assets.mjs`: manifests last, retries, go-live check, auto-rollback). Then verify:
GitHub's "Latest" == your tag, both `latest*.yml` + installers present, and the installer URLs
resolve `200` (a 404 means the space-free-naming rule was violated — GitHub rewrites spaces to
dots and the updater can't find the asset). **Shipping requires explicit per-change authorization**
(CLAUDE.md) — do not push a `desktop-v*` tag or run `publish-github.sh` until told.

**Two channels — "deploy dev":** a **beta (dev) channel** lets us iterate on the packaged app without
testing in prod. Same mechanics, but the version is `x.y.z-beta.N` → GitHub **pre-release** (never
"Latest") → `beta.yml`/`beta-mac.yml`; diagnostics telemetry (`p=backend`/`p=sidecar`) fires **only**
on beta. Clients opt in via Settings → Diagnostics → "Beta updates". When the owner says **"deploy
dev"**, publish a `-beta.N` pre-release; "ship"/"deploy" (no "dev") means a stable `x.y.z` release.
Full table + steps: [`release-runbook.md`](./release-runbook.md) → "Two channels".

## Quick map (where things live)

- **Pricing/graph:** the `arbitrage/` package (import the facade `arbitrage`): `graph.py`
  (`Graph.build/ref_values/iter_cycles/iter_paths`, `simulate`, the graph cache), `routes.py`
  (`find_routes/stream_routes`, ranking, the route cache), `convert.py` (`convert`/`_best_conversions`),
  `board.py` (`board()`, `edge_table`); `centrality.py` alongside.
- **Analytics:** `movers.py`, `holdscore.py` (research + smoke test: `docs/hold-research.md`, `ops/hold-backtest.py`; crash diagnostics `ops/hold-diagnostics.py`; regimes `leagueregime.py`), `inflation.py`/`leaguehistory.py`, `centrality.py`.
- **Negative-cycle search (2026-09-17):** `negcycle.py` — Bellman-Ford from the Wikipedia pseudocode,
  twice: `bellman_ford_naive` (line for line; the spec) and `bellman_ford` (numpy, one array pass per
  round; what runs). Held 1:1 to each other, to a brute-force enumerator, to William Fiset's version
  (`test_negcycle_fiset.py`) and to networkx's distances (`test_negcycle_networkx.py`, sidecar venv
  only — networkx's own `find_negative_cycle` fails ~0.25% of inputs, which is why this is not a port).
  `arbitrage/deepscan.py` feeds its loops through the normal `_route_from`/`simulate` path (rows tagged
  `deep`). **numpy is now a main-backend dependency** (optional at runtime: the scan degrades to nothing).
  Beta telemetry: `[deepscan]` lines under `p=sidecar` (numpy ok/missing, loops, ms — no currency names).
- **Route sanity (2026-09-17):** `graph.credible_offers` drops live offers paying > `BAIT_FACTOR`× the
  pair's EXECUTED (digest) rate (price-fixer bait on the whisper-based trade-site exchange: Omen of
  Light "for 1 exalted"). **Do NOT cap loop margins:** a 0.2.58-beta.1 experiment hid loops claiming
  > 50% and the owner rejected it — digest rates are EXECUTED in-game Currency Exchange prices, so a
  +500% loop through a thin market (3 essences sold for 1 divine each) is a real MAKER opportunity
  (place the order, wait); `fill_hours` / volume / the liquidity filter are what qualify it, not the
  margin. The deep scan adds rows silently (no chip, no summary text — the UI speaks for itself).
- **Liquidity floor = 200 ex (owner mandate 2026-09-17):** `settings.DEFAULTS.filters.min_liquidity_ref`,
  `routes.RECOMMENDED_MIN_LIQUIDITY_REF`, and user migration 6 (`_liq_floor_v2`) which lifts SAVED filters
  once — liquidity decides whether a loop can be traded at all. **The floor is an amount for a mature league
  (owner, 2026-12-11/12):** the search scales the two market-size bars to the league: `min_volume_ref_per_h` by what
  the league trades across all pairs (`routes.volume_scale`, a share of `LEAGUE_TRADE_REFERENCE`, uncapped) and
  `min_liquidity_ref` by its median market's depth (`routes.depth_scale`, never above 1, no floor: "keep scaling it").
  A league hours old applies a few exalted; a mature league applies the figure as written. The Arbitrage legend carries no search
  statistics by design (owner: "let the UI speak for itself").
- **Fillable steps (owner mandate 2026-09-17):** (1) `digest.directed_rates` — a digest edge a->b exists only
  if the RECEIVING side had standing stock that hour (`hi_stock_*` > 0); traded volume is never a stand-in
  for stock (Esh's Radiance "for 13 chaos": zero Radiance ever listed for chaos, only bids). (2)
  `simulate()` reports `slowest_step_hours` (units in ÷ units/h of that market) and the
  `max_step_minutes` filter (default 45, 0 = off) drops loops whose worst step needs more — turnover
  judged RELATIVE to the trade, because a fixed ex/h floor passes "expensive, trades twice a day".
- **Price source (owner directive 2026-09-17):** the hourly Currency Exchange digest is the SOLE source for
  prices, valuations and loops. The trade site's Bulk Item Exchange (`orderbook.py`, whisper listings — a
  different venue) is DEPRECATED behind `orderbook.BULK_EXCHANGE_ENABLED = False`. Read
  [`market-data-sources.md`](./market-data-sources.md) before touching pricing.
- **Exchange have-cap:** GGG rejects > 10 `have` per exchange request (was ≥ 12 until 2026-09-17, when
  every live fetch started failing with a 400). `orderbook.state["have_cap"]` learns the cap down on
  "Too many items" and re-queues the same pairs; `last_error` now carries GGG's response body.
- **Data ingest:** `digest.py`, `orderbook.py`, `gamedata.py` (gold fees), `gateway.py` (rate-limited HTTP).
- **API:** `main.py` (all routes). **Settings:** `settings.py`. **DB:** `db.py`/`config.py`.
- **Frontend views:** `BoardView`, `HoldView`, `RoutesView`/`ConvertView`, `InflationView`,
  `MarketView`, `WorkspaceView`/`LiveView`, `SettingsView`; shells `EconomyView`/`StashTab`/
  `TradingView` over one `SubTabs`. **Shared client plumbing:** `lib/hooks.js` (`useApi`,
  `useAutosave`), `lib/statusStore.js` (the one status/capital/settings poll),
  `lib/icons.js` (`useCurrencies`), `lib/session.js` (`isDesktop`, trade URLs), `lib/api.js`
  (`fmt`, the toast `bus`).
- **Backend shared plumbing:** `cache.py` (the one TTL memo), `datapolicy.py` (user-vs-market
  kv, retention, seed tables), `marketseries.py` (anchors, day/window helpers, the league
  reader — sidecar-safe), `devtelemetry.py`, `diag.py`.
- **Ops:** `ops/{run-tests,deploy-web}.sh`, `ops/` (market-seed export/publish),
  `desktop/{build-backend,build-sidecar,fetch-seed,publish-github}.sh`,
  `desktop/scripts/{cdp,shot,console}.mjs`.
