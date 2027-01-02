import test from 'node:test'
import assert from 'node:assert/strict'
import {
  tabNotice,
  nextReadIn,
  tabAutoCooldown,
  bgSyncDelay,
  hiddenTabWait,
  zoneSyncDelay,
  TAB_POLL_MS,
  BG_TAB_POLL_MS,
  ZONE_SYNC_DELAY_MS,
  DISCOVER_MAX_TRIES,
  STALE_MS,
} from '../src/lib/currencyTab.js'

const NOW = Date.parse('2026-12-23T22:20:00Z')
const RECENT = '2026-12-23T22:18:00Z'
const OLD = '2026-12-23T21:40:00Z'

test('tabNotice returns null outside desktop or while initial look has not settled', () => {
  assert.equal(tabNotice({ desktop: false, connected: true, tab: null, status: 'none' }, NOW), null)
  assert.equal(tabNotice({ desktop: true, connected: true, tab: null, status: 'idle' }, NOW), null)
})

test('tabNotice renders setup strip with privacy note when no public tab is found', () => {
  const n = tabNotice({ desktop: true, connected: true, tab: null, status: 'none', dismissed: false }, NOW)
  assert.equal(n.kind, 'strip')
  assert.equal(n.action, 'discover')
  assert.equal(n.actionLabel, "I've made it public")
  assert.equal(n.dismissible, true)
  assert.match(n.text, /stash tab.*public/i)
  assert.match(n.text, /other players can see/i)
  assert.doesNotMatch(n.text, /Other tabs stay manual/i)

  // Dismissing hides the invitation completely (no lingering chip)
  assert.equal(tabNotice({ desktop: true, connected: true, tab: null, status: 'none', dismissed: true }, NOW), null)
})

test('tabNotice handles looking, notFound, crowded, and auth states', () => {
  const looking = tabNotice({ desktop: true, connected: true, tab: null, status: 'looking' }, NOW)
  assert.equal(looking.kind, 'strip')
  assert.equal(looking.busy, true)

  const nf = tabNotice({ desktop: true, connected: true, tab: null, status: 'not-found' }, NOW)
  assert.equal(nf.kind, 'strip')
  assert.equal(nf.action, 'discover')
  assert.equal(nf.actionLabel, 'Look again')

  const cr = tabNotice({ desktop: true, connected: true, tab: null, status: 'crowded' }, NOW)
  assert.equal(cr.kind, 'strip')
  assert.match(cr.text, /private or priced/i)
  assert.doesNotMatch(cr.text, /limit 300/i)

  // Expired auth on a previously synced tab bypasses dismissal so the user is never stuck
  const auth = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'auth', dismissed: true }, NOW)
  assert.equal(auth.kind, 'strip')
  assert.equal(auth.action, 'connect')
  assert.equal(auth.error, true)
})

test('tabNotice retires strip once synced and renders fresh or stale chip with tab name', () => {
  const ok = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', tabs: ['Vault'], at: RECENT }, status: 'ok', dismissed: false }, NOW)
  assert.equal(ok.kind, 'chip')
  assert.equal(ok.name, 'Vault')
  assert.deepEqual(ok.tabs, ['Vault'])
  assert.equal(ok.label, 'Vault')
  assert.equal(ok.stale, false)
  assert.equal(ok.busy, false)

  const multi = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', tabs: ['Vault', '23', 'Delirium'], at: RECENT }, status: 'ok', dismissed: false }, NOW)
  assert.equal(multi.kind, 'chip')
  assert.deepEqual(multi.tabs, ['Vault', '23', 'Delirium'])
  assert.equal(multi.label, '3 tabs')

  const stale = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: OLD }, status: 'ok' }, NOW)
  assert.equal(stale.kind, 'chip')
  assert.equal(stale.stale, true)
  assert.ok(NOW - Date.parse(OLD) > STALE_MS)

  const rate = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'rate' }, NOW)
  assert.equal(rate.kind, 'chip')
  assert.equal(rate.stale, true)
  assert.equal(rate.busy, true)
  assert.equal(rate.failed, false)

  const syncing = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'ok', syncing: true }, NOW)
  assert.equal(syncing.kind, 'chip')
  assert.equal(syncing.syncing, true)
  assert.equal(syncing.failed, false)

  const failed = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'error', syncing: false }, NOW)
  assert.equal(failed.kind, 'chip')
  assert.equal(failed.stale, true)
  assert.equal(failed.failed, true)
  assert.equal(failed.syncing, false)

  // Retrying after a failure clears the failed dot while syncing is in flight
  const retrying = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'error', syncing: true }, NOW)
  assert.equal(retrying.kind, 'chip')
  assert.equal(retrying.syncing, true)
  assert.equal(retrying.failed, false)
})

test('tabNotice replaces synced chip with private/setup strip when all public tabs disappear', () => {
  const priv = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'none', dismissed: false }, NOW)
  assert.equal(priv.kind, 'strip')
  assert.equal(priv.action, 'discover')
  assert.equal(priv.actionLabel, "I've made it public")
  assert.equal(priv.dismissible, true)
  assert.doesNotMatch(priv.text, /Vault/)
  assert.match(priv.text, /public unpriced stash tabs/i)
  assert.match(priv.text, /auto-sync/i)

  const looking = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'looking', dismissed: false }, NOW)
  assert.equal(looking.kind, 'strip')
  assert.equal(looking.busy, true)

  const nf = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'not-found', dismissed: false }, NOW)
  assert.equal(nf.kind, 'strip')
  assert.equal(nf.actionLabel, 'Look again')

  // Dismissing still hides the strip
  assert.equal(tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'none', dismissed: true }, NOW), null)
})

test('nextReadIn schedules 10m for ok, retryAfter for rate, 60s for busy, and null for terminal non-user states', () => {
  assert.equal(nextReadIn({ state: 'ok' }), TAB_POLL_MS)
  assert.equal(nextReadIn({ state: 'busy' }), 60_000)
  assert.equal(nextReadIn({ error: 'rate', retryAfter: 12 }), 60_000)
  assert.equal(nextReadIn({ error: 'rate', retryAfter: 90 }), 90_000)
  assert.equal(nextReadIn({ state: 'none' }), null)
  assert.equal(nextReadIn({ state: 'crowded' }), null)
  assert.equal(nextReadIn({ error: 'auth' }), null)
  assert.equal(DISCOVER_MAX_TRIES, 5)
})

test('tabAutoCooldown honors persisted syncedAt across reloads and in-memory prevCheck', () => {
  // Reload 3m after last sync -> defers look and schedules remaining 7m
  const threeMinAgo = new Date(NOW - 3 * 60_000).toISOString()
  const recent = tabAutoCooldown({ syncedAt: threeMinAgo }, NOW)
  assert.deepEqual(recent, { defer: true, delay: TAB_POLL_MS - 3 * 60_000 })

  // Reload 12m after last sync -> expired, allow auto look
  const twelveMinAgo = new Date(NOW - 12 * 60_000).toISOString()
  assert.equal(tabAutoCooldown({ syncedAt: twelveMinAgo }, NOW), null)

  // In-memory terminal check -> defers without polling again in the same session
  const terminal = tabAutoCooldown({ prevCheck: { at: NOW - 10_000, nextMs: null, status: 'none' } }, NOW)
  assert.deepEqual(terminal, { defer: true, delay: null })
})

test('hiddenTabWait falls back to hourly cadence while hidden and bgSyncDelay honors recent prevCheck.at', () => {
  assert.equal(BG_TAB_POLL_MS, 20 * 60_000)

  // 10m since last sync while hidden -> wait remaining 10m until 20m
  const tenMinAgo = new Date(NOW - 10 * 60_000).toISOString()
  assert.equal(hiddenTabWait({ syncedAt: tenMinAgo }, NOW), BG_TAB_POLL_MS - 10 * 60_000)

  // 25m since last sync while hidden -> due immediately (0)
  const overBgAgo = new Date(NOW - 25 * 60_000).toISOString()
  assert.equal(hiddenTabWait({ syncedAt: overBgAgo }, NOW), 0)

  // In-memory prevCheck 12m ago overrides older persisted tabAt (e.g. unchanged bg sync)
  assert.equal(
    bgSyncDelay(
      { connected: true, tabAt: overBgAgo, prevCheck: { at: NOW - 12 * 60_000, nextMs: TAB_POLL_MS, status: 'ok' } },
      NOW,
    ),
    BG_TAB_POLL_MS - 12 * 60_000,
  )
})

test('zoneSyncDelay schedules 90s after a zone transition while strictly enforcing 10m cooldown and rate backoffs', () => {
  assert.equal(ZONE_SYNC_DELAY_MS, 90_000)

  const staleAt = new Date(NOW - 12 * 60_000).toISOString()
  const recentAt = new Date(NOW - 4 * 60_000).toISOString()

  // Skips disconnected, never-synced, or terminal-stopped sessions
  assert.equal(zoneSyncDelay({ connected: false, syncedAt: staleAt }, NOW), null)
  assert.equal(zoneSyncDelay({ connected: true, syncedAt: null }, NOW), null)
  assert.equal(
    zoneSyncDelay({ connected: true, syncedAt: staleAt, prevCheck: { at: NOW - 1000, nextMs: null, status: 'auth' } }, NOW),
    null,
  )

  // Cooldown already elapsed (>10m since last sync) -> wait 90s for GGG trade indexer
  assert.equal(zoneSyncDelay({ connected: true, syncedAt: staleAt }, NOW), ZONE_SYNC_DELAY_MS)

  // Within 10m cooldown (4m ago) -> wait full remaining 6m (never faster than TAB_POLL_MS)
  assert.equal(zoneSyncDelay({ connected: true, syncedAt: recentAt }, NOW), 6 * 60_000)

  // Active rate-limit backoff > 90s -> honor full remaining backoff
  assert.equal(
    zoneSyncDelay(
      { connected: true, syncedAt: staleAt, prevCheck: { at: NOW - 10_000, nextMs: 120_000, status: 'rate' } },
      NOW,
    ),
    110_000,
  )
})
