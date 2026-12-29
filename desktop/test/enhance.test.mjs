// Tests for desktop/src/trade/enhance.js: unified world-42 trade-page enhancer host lifecycle,
// TAP event routing, popup propagation, live-tab rate refresh broadcast, and main.js/index.js wiring.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const {
  ENHANCE_WORLD_ID,
  ENHANCE_SCRIPT,
  createTradeEnhancer,
} = require('../src/trade/enhance.js')

const RATES = {
  divine: 1.0,
  chaos: 0.06,
  exalted: 0.0025,
}
const CURRENCIES = [
  { id: 'divine', name: 'Divine Orb' },
  { id: 'chaos', name: 'Chaos Orb' },
  { id: 'exalted', name: 'Exalted Orb' },
]

function makeWc(id, initialUrl) {
  let url = initialUrl
  let destroyed = false
  let rejectNext = false
  let throwSync = false
  const calls = []
  const wc = Object.assign(new EventEmitter(), {
    get id() {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return id
    },
    getURL: () => url,
    isDestroyed: () => destroyed,
    executeJavaScriptInIsolatedWorld: (worldId, sources) => {
      if (throwSync) throw new Error('sync destroyed')
      calls.push({ worldId, code: sources?.[0]?.code || '' })
      return rejectNext ? Promise.reject(new Error('guest gone')) : Promise.resolve(true)
    },
  })
  return {
    wc,
    calls,
    setUrl: (u) => { url = u },
    setDestroyed: (d) => { destroyed = d },
    setReject: (r) => { rejectNext = r },
    setThrowSync: (t) => { throwSync = t },
  }
}

const tick = () => new Promise((r) => { setImmediate(r) })

test('createTradeEnhancer injects world-42 host + prices on trade pages, propagates popups, routes TAP rows per wcId, and cleans up on destroy', async () => {
  assert.equal(ENHANCE_WORLD_ID, 42)
  assert.ok(ENHANCE_SCRIPT.includes('installFuzzySearch') || ENHANCE_SCRIPT.includes('__arbiterEnhance'))
  assert.ok(ENHANCE_SCRIPT.includes('installCopyItem') && ENHANCE_SCRIPT.includes('formatItemCardText'))

  const tapListeners = new Set()
  const emitTap = (ev) => { for (const fn of tapListeners) fn(ev) }
  const fetchFn = async (url) => {
    if (url.endsWith('/api/currencies')) return { ok: true, json: async () => ({ currencies: CURRENCIES }) }
    if (url.endsWith('/api/strategy/calc?prices=1')) return { ok: true, json: async () => ({ prices: RATES }) }
    if (url.endsWith('/api/mods/tiers')) {
      return {
        ok: true,
        json: async () => ({
          pools: {
            ring: { class: 'Rings', name: 'Rings', domain: 'item', bases: ['Breach Ring'], mods: { '# to maximum life': [{ side: 'p', tiers: [[1, 120, 139]] }] } },
          },
        }),
      }
    }
    throw new Error(`unexpected ${url}`)
  }

  const enhancer = createTradeEnhancer({
    getBackendUrl: () => 'http://127.0.0.1:8210',
    onTapEvent: (fn) => { tapListeners.add(fn); return () => tapListeners.delete(fn) },
    fetchFn,
  })

  const tabA = makeWc(101, 'https://www.pathofexile.com/login')
  enhancer.attachTradePage(tabA.wc)
  enhancer.attachTradePage(tabA.wc) // idempotent

  // Login page skipped
  tabA.wc.emit('dom-ready')
  await tick()
  assert.equal(tabA.calls.length, 0)

  // Trade page injected in world 42 + receives prices and tiers snapshots
  tabA.setUrl('https://pathofexile2.com/trade/search/poe2/Standard')
  tabA.wc.emit('dom-ready')
  await tick()
  await tick()
  assert.ok(tabA.calls.length >= 3, 'host script + price and tier updates pushed')
  assert.equal(tabA.calls[0].worldId, ENHANCE_WORLD_ID)
  assert.equal(tabA.calls[0].code, ENHANCE_SCRIPT)
  assert.ok(tabA.calls.some((c) => c.code.includes('updatePrices(')), 'price snapshot pushed')
  assert.ok(tabA.calls.some((c) => c.code.includes('updateTiers(')), 'tier snapshot pushed')

  // Child popup inherits attachment
  const popup = makeWc(202, 'https://pathofexile2.com/trade/search/poe2/Standard/abc')
  tabA.wc.emit('did-create-window', { webContents: popup.wc })
  popup.wc.emit('dom-ready')
  await tick()
  await tick()
  assert.equal(popup.calls[0].code, ENHANCE_SCRIPT)

  // TAP fetch rows route ONLY to the matching wcId
  const beforeA = tabA.calls.length
  const beforePopup = popup.calls.length
  emitTap({ kind: 'fetch', wcId: 101, searchId: 'S1', rows: [{ id: 'row1', amount: 5, currency: 'chaos' }] })
  await tick()
  assert.equal(tabA.calls.length, beforeA + 1)
  assert.ok(tabA.calls.at(-1).code.includes('mergeListings('))
  assert.equal(popup.calls.length, beforePopup, 'popup does not receive tabA listings')

  // TAP options update broadcasts updated aliases to live trade tabs
  const beforeOptsPopup = popup.calls.length
  emitTap({ kind: 'options', wcId: 101, price: [{ id: 'fresh-orb', text: 'Fresh Orb' }] })
  await tick()
  await tick()
  assert.ok(popup.calls.length > beforeOptsPopup, 'options alias update pushed to live tabs')

  // did-navigate clears stale cached TAP rows so a reload/new saved search never replays old prices
  tabA.wc.emit('did-navigate')
  const beforeReload = tabA.calls.length
  tabA.wc.emit('dom-ready')
  await tick()
  await tick()
  const reloadCalls = tabA.calls.slice(beforeReload).map((c) => c.code)
  assert.ok(!reloadCalls.some((c) => c.includes('mergeListings(')), 'stale TAP rows cleared on did-navigate')

  // Sync throw during broadcast on one tab never aborts pushes to other tabs
  tabA.setThrowSync(true)
  const beforeBroadcastPopup = popup.calls.length
  emitTap({ kind: 'options', wcId: 101, price: [{ id: 'another-orb', text: 'Another Orb' }] })
  await tick()
  await tick()
  assert.ok(popup.calls.length > beforeBroadcastPopup, 'broadcast reaches healthy tabs even if one throws synchronously')
  tabA.setThrowSync(false)

  // Navigating a previously-attached tab off /trade blocks late TAP pushes
  tabA.setUrl('https://www.pathofexile.com/my-account')
  const beforeOffTrade = tabA.calls.length
  emitTap({ kind: 'fetch', wcId: 101, searchId: 'S1', rows: [{ id: 'row-off', amount: 5, currency: 'chaos' }] })
  await tick()
  assert.equal(tabA.calls.length, beforeOffTrade, 'execWorld blocks late pushes once tab leaves /trade')

  // Destroyed tab (whose contents.id getter throws in real Electron) cleans up cleanly without throwing
  tabA.setDestroyed(true)
  assert.doesNotThrow(() => tabA.wc.emit('destroyed'))
  const afterDestroy = tabA.calls.length
  emitTap({ kind: 'fetch', wcId: 101, searchId: 'S1', rows: [{ id: 'row2', amount: 10, currency: 'chaos' }] })
  await tick()
  assert.equal(tabA.calls.length, afterDestroy)
})

test('main.js, trade/index.js, and proxy.js wire attachTradePage cleanly without touching hidden handoff', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const wvHook = main.slice(main.indexOf("app.on('web-contents-created'"), main.indexOf("app.on('web-contents-created'") + 1500)
  assert.match(wvHook, /attachTradePage\(contents\)/, 'attached to every trade webview')

  const openTrade = main.slice(main.indexOf("ipcMain.handle('open-trade'"), main.indexOf("ipcMain.handle('open-trade'") + 700)
  assert.match(openTrade, /attachTradePage\(w\.webContents\)/, 'attached to pop-out trade windows')
  assert.ok(openTrade.indexOf('attachTradePage') < openTrade.indexOf('w.loadURL'), 'attached before loadURL')

  const idx = readFileSync(new URL('../src/trade/index.js', import.meta.url), 'utf8')
  assert.match(idx, /configureEnhance/, 'registerTrade configures the enhancer host with getBackendUrl')

  const proxy = readFileSync(new URL('../src/trade/proxy.js', import.meta.url), 'utf8')
  assert.ok(!proxy.includes('attachTradePage'), 'hidden handoff window stays untouched')
})
