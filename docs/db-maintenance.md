# Database maintenance guide

> Read [`db-architecture.md`](./db-architecture.md) first. This doc is the day-to-day rulebook
> for changing the schema once the split is implemented. **The core rule:** decide whether the
> thing you're adding is **user data** (persist + migrate) or **market data** (disposable +
> ship in the snapshot). Get that wrong and you either lose user data or force needless
> re-crawls.

## Decision tree: where does my new data go?

```text
Is it something the USER created/owns and would be upset to lose on update?
  (settings, capital, saved searches, login, personal overrides)
      → USER data → user.sqlite → REQUIRES A MIGRATION (see below)
  else it's derived from the market / crawlable / a cache
      → MARKET data → market.sqlite → NO migration; ships in the snapshot; bump snapshot_version
```

When unsure, put it in **user.sqlite** — worst case it persists and is never blown away
(safe). The only cost is it won't ship in the snapshot.

## USER data (`user.sqlite`) — the migration system

User data is **migrated forward, never dropped.** Migrations are **numbered, ordered,
forward-only, idempotent, and data-preserving.**

- The current schema version is stored in `user.sqlite` (table `user_meta(key,value)`, key
  `schema_version`, integer).
- On startup, `db.py` runs every migration with `id > schema_version` in order, each in a
  transaction, then sets `schema_version` to the highest applied. A failed migration rolls back
  and aborts startup (loud failure > silent corruption).
- Migrations live in `backend/app/migrations_user.py` as an ordered list:

```python
# backend/app/migrations_user.py
USER_MIGRATIONS = [
    (1, "initial split", _m1_split_from_legacy),   # see handoff: one-time split of poe2arb.sqlite
    (2, "add capital.note column", lambda c: c.execute(
        "ALTER TABLE capital ADD COLUMN note TEXT")),
    # (3, "…", fn),
]
```

### How to add a user migration

1. Append a new `(id, description, fn)` with `id = last + 1`. **Never renumber or edit a shipped
   migration** — users may already be past it.
2. `fn(conn)` receives the write connection. Use `ALTER TABLE`/`CREATE TABLE`/data backfill.
   Make it **idempotent where cheap** (`CREATE TABLE IF NOT EXISTS`, guard `ALTER` with a
   `PRAGMA table_info` check) so a half-applied migration re-runs safely.
3. Before a risky migration (data transform), `db.py` copies `user.sqlite` →
   `user.sqlite.bak-<from_version>` so a botched upgrade is recoverable.
4. Test the upgrade path: take a `user.sqlite` from the previous release, run the new backend,
   confirm data survives and `schema_version` advanced. See the handoff test plan.

### Rules

- User migrations must run **before** anything reads user data.
- Adding a **new user kv key**: add it to `USER_KV` in `backend/app/datapolicy.py` (see below).
  No migration needed for a new kv key (the `kv` table already exists) — just the routing entry.
- Never store market/derived data in `user.sqlite` to "avoid a migration" — it'll go stale and
  won't get snapshot refreshes.

## MARKET data (`market.sqlite`) — no migrations, ship the snapshot

Market data has **no migration system**. The schema rides with the code + snapshot, which ship
together. To change it:

1. Edit the market schema (`CREATE TABLE …`) in `db.py` (the `MARKET_SCHEMA` block).
2. Publish a new snapshot (below): its `snapshot_version` is the epoch second of the export, so
   every publish is "newer" and **replaces** every client's `market.sqlite` on update. The
   exporter copies each shipped table's DDL from the live DB, so the new schema rides along
   with no exporter edit.
3. Ship the backend that matches it in the same release.

> ⚠️ **The backend version and the snapshot are a matched pair.** If you change a market table,
> you MUST ship a new snapshot with a bumped version in the SAME release. Otherwise a client on
> the new code could keep an old-schema `market.sqlite` (seed not newer) and break.
> Backstop: the backend runs `CREATE TABLE IF NOT EXISTS` for market tables at startup, so a
> *missing* table self-heals, but a *changed* column shape does not — rely on the version bump.

### Classifying a new `kv` key

`db.py` routes `kv_get/kv_set` by key through the ONE allow-list, `USER_KV` /
`is_user_kv()` in `backend/app/datapolicy.py` (dependency-free; `migrations_user.py` and the
seed exporter import the same module, so there are no hand-mirrored copies to drift):

```python
USER_KV = {...}            # the user-owned keys — read the file, don't copy the list here
# + prefix "secret:"; everything else → market.sqlite.kv_ops (operational: cursors, caches)
```

- User-owned key → add it to `USER_KV` (or a `secret:`-style prefix rule).
- Operational/derived key → do nothing; it lands in `kv_ops` and ships in the snapshot.
- **A new operational cursor/watermark MUST be operational** (in `kv_ops`) so it ships in the
  snapshot and drives catch-up. If you add a new crawl cursor and forget this, new installs
  re-crawl from zero.

## Building / refreshing the market snapshot

The snapshot is an **export of shazam's already-crawled market tables** — we do not re-crawl at
build time. It ships **gzipped** (`market-seed.sqlite.gz`, ~43 MB vs ~366 MB raw; the backend
decompresses it once during `seed_market()`), with a plaintext `market-seed.sqlite.gz.version`
sidecar so the client can compare `snapshot_version` without decompressing on every launch.

- Script: `ops/export-market-snapshot.py` (runs inside the backend container so it can import
  `app.datapolicy`). It:
  1. Opens the live `market.sqlite` read-only (the legacy single-file DB is not supported).
  2. Copies `datapolicy.SEED_TABLES` — `digest_markets` (windowed to `MARKET_RETENTION_DAYS`,
     **public leagues only** by default; private "(PLxxxxx)" leagues are dropped), `league_daily`
     and `item_meta` in full, and `kv_ops` (the crawl watermarks + `meta_bridge`) — copying each
     table's DDL and indices from the source's `sqlite_master`. `orderbook*` (session-bound,
     re-accrues live in minutes) and the `analytics_*` runtime tables never ship.
  3. Writes `market_meta.snapshot_version` = current epoch seconds (monotonic).
  4. `VACUUM`s, then gzips (`--no-gzip` to skip) and writes the `.version` sidecar.
  Flags: `--all-leagues` (keep private leagues), `--no-gzip`, `--version N`, `--force` (skip the
  digest-freshness guard), `--only-if-newer <published .cut>` (the hourly retry: exit 3 unless it is a
  new UTC day or a league verified a newer day).
- **Only verified days ship** (docs/bugs/2026-09-28-partial-sync-data.md). Each current league ends on
  the day the server's **seed poll** (`app/seedready.py`, hourly at :05 so the :17 publish reads a fresh answer, on only when `ARBITER_SEED_POLL=1`,
  set in `docker-compose.yml`) verified final for every tracked item: poe2scout's category listing
  carries each item's last week of daily Price/Quantity (= our average/volume), a day is final once
  most of the items that traded it report a later day, and an item's row is final when it matches
  the listing (or was fetched after that and poe2scout has not changed it since). The poll fetches
  only the items holding a league back (kv `seed_fp:*`, never shipped) and records the cut in kv
  `seed_cut:<league>`. The exporter drops rows after the cut, refuses a current league with no
  `seed_cut` (the poll is not running), and writes `<seed>.cut`. Clients check the promise on seeding
  (T0 `seed-partial`).
- **Publishing:** `ops/publish-market-snapshot.sh` runs on shazam from **root's cron, hourly at
  :17** (root's crontab; it writes `poe2-snapshot.log` on shazam). The first run of a UTC day always
  publishes (and rebuilds the mod pools); later runs publish only a newer verified day, so the seed
  follows poe2scout as it catches up without ever shipping a half-finished day. A publish is recorded
  (`data/market-seed.published-cut`) only after its upload succeeds. Run it on demand
  through `sshshazambom sudo` (do this after any market-side
  change — see CLAUDE.md). It exports inside the backend container and uploads the seed +
  sidecar to the rolling `market-seed-latest` GitHub prerelease via `ops/upload-seed-github.sh`;
  the token comes from `shazam:~/.poe2-gh-token` (fine-grained PAT, **Contents: Read and write**;
  placed/rotated by `ops/refresh-gh-token.sh`). **It fails hard without a token** — there is no
  LAN copy any more, so a frozen seed can't be silent. `./ops/deploy-web.sh ops` syncs the three
  scripts to `shazam:~/bin`.
  - **Place / rotate the token:** run `ops/refresh-gh-token.sh` from the Mac (paste a scoped PAT;
    input is hidden and piped straight to the server — never printed). Rotating = create a new PAT,
    re-run the script. Editing an existing fine-grained PAT's permissions keeps the same value, so
    no re-run is needed for a permission fix.

### Before you run a publish (and after)

The deploy rules in [`dev-notes.md`](./dev-notes.md) → "Deploy rules — every playbook" apply.

- Run it through `sshshazambom sudo` (never raw ssh); it is also root's hourly cron at :17, so a manual run near
  :17 can overlap the scheduled one — check `poe2-snapshot.log` first.
- A pipeline change is proven side by side first (copy the DB, archive, don't publish; see memory
  "prove in a side-by-side test env"), then published with the owner's approval.
- Success is the `market-seed-latest` asset's version advancing (`gh release view market-seed-latest`), not the
  script's exit code alone.
- **After:** audit it (deploy rule 4) and record any lesson below.

**Lessons (market seed)** — condensed, newest first:

- **2026-10-12 (mod pool builder change):** the cron rebuilds the mod tables with the code in the backend container on
  each UTC day's first publish, so `deploy-web.sh backend` with a changed `modpool.py` IS a scheduled seed change:
  prove it side by side and get the owner's go before that deploy, not after. A one-off container proves it without
  touching production (`docker run --rm -e DATA_DIR=/data -e PYTHONPATH=/app -v <copy>:/data -v <new app>:/app/app:ro
  shazam-poe2-dashboard-backend python -m app.modpool`, then the exporter the same way; copy the DB with sqlite's
  backup, never `cp` a WAL database). A second publish on the same day is the publisher's own steps by hand (modpool,
  the exporter without `--only-if-newer`, the uploader, copy the `.cut`), away from :17. Through `sshshazambom sudo`,
  stdin reaches a plain command but not `sudo python3 -`: write the script to a file first.

### Consuming the snapshot in builds

- **Mac** (local): `desktop/fetch-seed.sh` pulls `market-seed.sqlite.gz` (+ `.version`) from
  the `market-seed-latest` GitHub release → `desktop/market-seed/` (`publish-github.sh` runs it
  before `electron-builder --mac`). Same asset as Windows CI — one seed channel.
- **Windows CI** (`.github/workflows/release-desktop-win.yml`): a `gh release download
  market-seed-latest` step pulls the seed asset → `desktop/market-seed/`.
- `desktop/package.json` `build.extraResources` bundles `desktop/market-seed/` so the backend
  finds it at `MARKET_SEED` at runtime (`desktop/src/main.js` prefers `market-seed.sqlite.gz`,
  falls back to a plain `.sqlite`).
- `desktop/market-seed/` is **git-ignored** (large, fetched per build) — never commit the seed.

## Quick reference

| Task | Action |
|---|---|
| Add a user column/table | New numbered migration in `migrations_user.py` |
| Add a user kv key | Add to `USER_KV` in `datapolicy.py` (no migration) |
| Add/change a market table | Edit `MARKET_SCHEMA` (+ `datapolicy.SEED_TABLES` if it should ship) + publish a snapshot |
| Add a market kv/cursor | Nothing (lands in `kv_ops`); ensure it's a watermark for catch-up |
| Refresh users' market data | Publish a newer snapshot (bumped version) — clients replace on update |
| Reset a user's market data | Delete `DATA_DIR/market.sqlite`; it re-seeds on next launch |
| Never | Put market data in `user.sqlite`, or user data in `market.sqlite` |

## Mod-pool tables (added 2026-09-25)

`mod_pools` and `mod_currencies` are market tables produced by `backend/app/modpool.py` from the
RePoE PoE2 export and poe2db's currency pages, rebuilt on shazam as the first step of
`ops/publish-market-snapshot.sh` and shipped in the seed (`datapolicy.SEED_TABLES`). Clients only
read them (`/api/mods/*`). Their schema is a JSON payload per item type, so a change in what the
Mods tab needs is a change in the producer and a new seed, no migration. `kv_ops.mods_meta` holds
the source hashes of the last rebuild and, under `radius`, the Time-Lost jewel wording that build used (the
next build falls back on it when poe2db's page cannot be read).
