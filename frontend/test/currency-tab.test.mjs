import test from 'node:test'
import assert from 'node:assert/strict'
import {
  tabNotice,
  canManageTabs,
  nextReadIn,
  tabAutoCooldown,
  bgSyncDelay,
  hiddenTabWait,
  addCustomTab,
  removeCustomTab,
  TAB_POLL_MS,
  BG_TAB_POLL_MS,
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
  assert.match(n.text, /Currency or league stash tabs/i)
  assert.match(n.text, /other players can see/i)
  assert.doesNotMatch(n.text, /Other tabs stay manual/i)

  // Dismissing hides the invitation completely (no lingering chip)
  assert.equal(tabNotice({ desktop: true, connected: true, tab: null, status: 'none', dismissed: true }, NOW), null)
})

test('tabNotice handles looking, notFound, shared, crowded, and auth states', () => {
  const looking = tabNotice({ desktop: true, connected: true, tab: null, status: 'looking' }, NOW)
  assert.equal(looking.kind, 'strip')
  assert.equal(looking.busy, true)

  const nf = tabNotice({ desktop: true, connected: true, tab: null, status: 'not-found' }, NOW)
  assert.equal(nf.kind, 'strip')
  assert.equal(nf.action, 'discover')
  assert.equal(nf.actionLabel, 'Look again')

  const sh = tabNotice({ desktop: true, connected: true, tab: null, status: 'shared' }, NOW)
  assert.equal(sh.kind, 'strip')
  assert.match(sh.text, /name no other public tab uses/i)

  const cr = tabNotice({ desktop: true, connected: true, tab: null, status: 'crowded' }, NOW)
  assert.equal(cr.kind, 'strip')
  assert.match(cr.text, /other unpriced tabs private/i)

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
})

test('addCustomTab and removeCustomTab trim, dedupe case-insensitively, and preserve order', () => {
  assert.deepEqual(addCustomTab([], '  Dump  '), ['Dump'])
  assert.deepEqual(addCustomTab(['Dump'], 'dump'), ['Dump'])
  assert.deepEqual(addCustomTab(['Dump'], '   '), ['Dump'])
  assert.deepEqual(addCustomTab(['Dump'], 'Runes'), ['Dump', 'Runes'])
  assert.deepEqual(removeCustomTab(['Dump', 'Runes'], 'dump'), ['Runes'])
})

test('tabNotice replaces synced chip with private/setup strip when a previously synced tab is made private', () => {
  const priv = tabNotice({ desktop: true, connected: true, tab: { name: 'Vault', at: RECENT }, status: 'none', dismissed: false }, NOW)
  assert.equal(priv.kind, 'strip')
  assert.equal(priv.action, 'discover')
  assert.equal(priv.actionLabel, "I've made it public")
  assert.equal(priv.dismissible, true)
  assert.doesNotMatch(priv.text, /Vault/)
  assert.match(priv.text, /Currency or league stash tabs aren't public/i)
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
  assert.equal(nextReadIn({ state: 'shared' }), null)
  assert.equal(nextReadIn({ state: 'crowded' }), null)
  assert.equal(nextReadIn({ error: 'auth' }), null)
  assert.equal(DISCOVER_MAX_TRIES, 5)
})

test('tabAutoCooldown honors persisted syncedAt across reloads and in-memory prevCheck', () => {
  // Reload 3m after last sync -> defers look and schedules remaining 7m
  const threeMinAgo = new Date(NOW - 3 * 60_000).toISOString()
  const recent = tabAutoCooldown({ syncedAt: threeMinAgo }, NOW)
  assert.deepEqual(recent, { defer: true, status: 'ok', delay: TAB_POLL_MS - 3 * 60_000 })

  // Reload 12m after last sync -> expired, allow auto look
  const twelveMinAgo = new Date(NOW - 12 * 60_000).toISOString()
  assert.equal(tabAutoCooldown({ syncedAt: twelveMinAgo }, NOW), null)

  // In-memory terminal check -> defers without polling again in the same session
  const terminal = tabAutoCooldown({ prevCheck: { at: NOW - 10_000, nextMs: null, status: 'none' } }, NOW)
  assert.deepEqual(terminal, { defer: true, status: 'none', delay: null })
})

test('canManageTabs hides manager outside desktop and during auth/looking states', () => {
  assert.equal(canManageTabs({ desktop: false, connected: true }), false)
  assert.equal(canManageTabs({ desktop: true, connected: true, status: 'auth', customTabs: ['Dump'] }), false)
  assert.equal(canManageTabs({ desktop: true, connected: true, status: 'looking', customTabs: ['Dump'] }), false)
  assert.equal(canManageTabs({ desktop: true, connected: true, status: 'none' }), true)
  assert.equal(canManageTabs({ desktop: true, connected: false, status: 'idle', customTabs: ['Dump'] }), true)
  assert.equal(canManageTabs({ desktop: true, connected: false, status: 'idle', customTabs: [] }), false)
})

test('hiddenTabWait falls back to hourly cadence while hidden and bgSyncDelay honors recent prevCheck.at', () => {
  // 10m since last sync while hidden -> wait remaining 50m until 1h
  const tenMinAgo = new Date(NOW - 10 * 60_000).toISOString()
  assert.equal(hiddenTabWait({ syncedAt: tenMinAgo }, NOW), BG_TAB_POLL_MS - 10 * 60_000)

  // 65m since last sync while hidden -> due immediately (0)
  const overHourAgo = new Date(NOW - 65 * 60_000).toISOString()
  assert.equal(hiddenTabWait({ syncedAt: overHourAgo }, NOW), 0)

  // In-memory prevCheck 20m ago overrides older persisted tabAt (e.g. unchanged bg sync)
  assert.equal(
    bgSyncDelay(
      { connected: true, tabAt: overHourAgo, prevCheck: { at: NOW - 20 * 60_000, nextMs: TAB_POLL_MS, status: 'ok' } },
      NOW,
    ),
    BG_TAB_POLL_MS - 20 * 60_000,
  )
})
