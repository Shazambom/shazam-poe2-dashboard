// QA, 2026-12-14: two saved rows opened a second apart cost four search requests against an account limit of
// three per five seconds; the site answered 429 and locked the account out for a minute, and every row opened
// in that minute showed an empty form. The window paces its own page loads and waits out a lockout.
import test from 'node:test'
import assert from 'node:assert/strict'
const P = await import('../src/lib/tradePace.js')

test('a page that opens a search waits until the one before it is older than the site\'s window', () => {
  P._resetPaceForTests()
  assert.equal(P.openDelay(1000), 0, 'the first opens at once')
  P.noteOpen(1000)
  assert.equal(P.openDelay(1700), P.OPEN_GAP_MS - 700, 'a second row 0.7 s later is held')
  assert.ok(P.OPEN_GAP_MS > 5000, 'longer than the three-per-five-seconds window')
  assert.equal(P.openDelay(1000 + P.OPEN_GAP_MS), 0)
})

test('a refusal says how long to wait and whether the row has to be opened again', () => {
  assert.equal(P.limitOf({ kind: 'search' }, 0), null)
  assert.deepEqual(P.limitOf({ kind: 'limited', wcId: 7, policy: 'trade-search', load: true, retryAfterS: 60 }, 5000), { until: 5000 + 60000 + P.LIMIT_MARGIN_MS, reload: 7 })
  assert.deepEqual(P.limitOf({ kind: 'limited', wcId: 7, policy: 'trade-fetch', load: false }, 0), { until: 60000 + P.LIMIT_MARGIN_MS, reload: null }, 'no wait given: a minute')
  const a = { until: 60000, reload: 7 }
  assert.deepEqual(P.mergeLimit(a, { until: 20000, reload: null }, 1000), { until: 60000, reload: 7 }, 'a later refusal never shortens the wait or forgets the refused load')
  assert.deepEqual(P.mergeLimit(a, { until: 20000, reload: 9 }, 1000), { until: 60000, reload: 9 }, 'the window to reopen is the last one refused')
  assert.deepEqual(P.mergeLimit(a, { until: 90000, reload: null }, 70000), { until: 90000, reload: null }, 'a wait that has ended is replaced')
  assert.equal(P.secondsLeft(a, 18500), 42)
  assert.equal(P.secondsLeft(a, 60000), 0)
  assert.equal(P.secondsLeft(null, 0), 0)
})

test('the lockout in force is one fact for the whole app, and ends when cleared', () => {
  P._resetPaceForTests()
  let n = 0
  const off = P.limitStore.subscribe(() => { n++ })
  P.limitStore.report({ kind: 'search', wcId: 7 }, 0)
  assert.equal(P.limitStore.get(), null)
  P.limitStore.report({ kind: 'limited', wcId: 7, load: true, retryAfterS: 10 }, 0)
  assert.deepEqual(P.limitStore.get(), { until: 10000 + P.LIMIT_MARGIN_MS, reload: 7 })
  P.limitStore.clear()
  assert.equal(P.limitStore.get(), null)
  assert.equal(n, 2)
  off()
})
