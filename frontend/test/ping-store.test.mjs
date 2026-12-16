// Pins the live-search state slot in pingStore + the Live button label derived from it.
// Run:  node --test frontend/test/
import test from 'node:test'
import assert from 'node:assert/strict'

const { usePings, liveLabel } = await import('../src/lib/pingStore.js')

test('setSearchState records per-search engine state', () => {
  const st = usePings.getState()
  st.setSearchState({ itemId: 'n1', state: 'auth', message: 'Reconnect your PoE session' })
  st.setSearchState({ itemId: 'n2', state: 'live' })
  const n1 = usePings.getState().searchStates.n1
  assert.equal(n1.state, 'auth'); assert.equal(n1.message, 'Reconnect your PoE session')
  assert.ok(typeof n1.at === 'number', 'stamped with the time it was reported')
  assert.equal(usePings.getState().searchStates.n2.state, 'live')
  st.clearSearchState('n2')
  assert.equal(usePings.getState().searchStates.n2, undefined)
})

test('liveLabel reflects armed + engine state', () => {
  assert.deepEqual(liveLabel({ armed: false }, undefined), { text: 'Go live', title: '' })
  assert.deepEqual(liveLabel({ armed: true }, undefined), { text: 'Live …', title: 'Connecting' })
  assert.deepEqual(liveLabel({ armed: true }, { state: 'live' }), { text: 'Live ●', title: 'Connected' })
  assert.deepEqual(liveLabel({ armed: true }, { state: 'auth', message: 'Reconnect your PoE session' }),
    { text: 'Reconnect session', title: 'Reconnect your PoE session' })
  assert.deepEqual(liveLabel({ armed: true }, { state: 'reconnecting', message: 'closed 1006' }),
    { text: 'Reconnecting…', title: 'closed 1006' })
  assert.deepEqual(liveLabel({ armed: true }, { state: 'error', message: 'HTTP 500' }), { text: 'Error', title: 'HTTP 500' })
})

test('pingTransition resets to fresh on NEW_PING from any state', async () => {
  const { pingTransition, buttonView } = await import('../src/lib/pingMachine.js')
  for (const s of ['fresh', 'stale', 'sending', 'inDemand', 'pending', 'rateLimited', 'gone', 'expired']) {
    const next = pingTransition(s, { type: 'NEW_PING' })
    assert.equal(next, 'fresh', `from ${s}`)
    assert.equal(buttonView(next).enabled, true)
  }
})

test('pingTransition supports inDemand second click before marking gone', async () => {
  const { pingTransition, buttonView } = await import('../src/lib/pingMachine.js')
  assert.equal(pingTransition('sending', { type: 'IN_DEMAND' }), 'inDemand')
  assert.equal(buttonView('inDemand').enabled, true)
  assert.equal(buttonView('inDemand').label, 'Teleport anyway?')
  assert.equal(pingTransition('inDemand', { type: 'SEND' }), 'sending')
  assert.equal(pingTransition('inDemand', { type: 'EXPIRE' }), 'expired')
  assert.equal(pingTransition('inDemand', { type: 'GONE' }), 'gone')
})

test('LiveView keys the newest PingButton by pingId so fresh pings never inherit expired state', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/components/LiveView.jsx', import.meta.url), 'utf8')
  assert.match(src, /<PingButton\s+key=\{newest\.pingId\}\s+ping=\{newest\}\s*\/>/)
})

test('addPing returns true past the 100-ping ring cap and false on duplicates', () => {
  const st = usePings.getState()
  st.clear()
  for (let i = 0; i < 100; i++) {
    assert.equal(st.addPing({ pingId: `p${i}`, listingId: `l${i}` }), true)
  }
  assert.equal(usePings.getState().pings.length, 100)
  // 101st distinct ping still returns true (even though length stays capped at 100)
  assert.equal(st.addPing({ pingId: 'p100', listingId: 'l100' }), true)
  assert.equal(usePings.getState().pings.length, 100)
  assert.equal(usePings.getState().pings[0].listingId, 'l100')
  // Duplicate listingId returns false
  assert.equal(st.addPing({ pingId: 'p100-dup', listingId: 'l100' }), false)
  st.clear()
})
