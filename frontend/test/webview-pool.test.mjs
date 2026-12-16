// Pure unit tests for the Workspace LRU <webview> pool (last 10 opened searches).
// Run: node --test frontend/test/webview-pool.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  MAX_CACHED_WEBVIEWS,
  poolTouch,
  poolPrune,
  poolDropKey,
  poolHas,
} = await import('../src/lib/webviewPool.js')

const make = (n, extra = {}) => ({
  key: `n${n}:0:0:|League`,
  nodeId: `n${n}`,
  url: `https://pathofexile2.com/trade/search/poe2/League/slug${n}`,
  league: 'League',
  relaxed: false,
  nodeTick: 0,
  ...extra,
})

test('MAX_CACHED_WEBVIEWS is 10 and touching an existing key preserves DOM order while updating LRU recency', () => {
  assert.equal(MAX_CACHED_WEBVIEWS, 10)
  let pool = []
  for (let i = 1; i <= 10; i++) pool = poolTouch(pool, make(i), i)
  assert.equal(pool.length, 10)
  assert.deepEqual(pool.map(e => e.nodeId), ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10'])

  // Touch n1 so it becomes MRU — DOM array order MUST NOT change (moving a <webview> in DOM reloads it in Electron)
  pool = poolTouch(pool, make(1), 11)
  assert.deepEqual(pool.map(e => e.nodeId), ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10'])
  assert.equal(poolHas(pool, make(1).key), true)

  // Adding an 11th entry evicts n2 (the least recently used), keeping n1 and preserving stable order for kept entries
  pool = poolTouch(pool, make(11), 12)
  assert.equal(pool.length, 10)
  assert.deepEqual(pool.map(e => e.nodeId), ['n1', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10', 'n11'])
})

test('same nodeId with a new key (reload / rerun / relax) replaces the stale entry immediately', () => {
  let pool = []
  pool = poolTouch(pool, make(1), 1)
  pool = poolTouch(pool, make(2), 2)
  const reloaded = make(1, { key: 'n1:1:0:0|League', url: 'https://pathofexile2.com/trade/search/poe2/League/newslug' })
  pool = poolTouch(pool, reloaded, 3)
  assert.equal(pool.length, 2)
  assert.deepEqual(pool.map(e => e.key), [make(2).key, reloaded.key])
})

test('poolPrune drops old leagues, deleted nodes, inactive relaxed/home, nodeTick mismatches, dropKeys, and preserves reference when unchanged', () => {
  let pool = []
  pool = poolTouch(pool, make(1), 1)
  pool = poolTouch(pool, make(2, { league: 'OldLeague', key: 'n2:0:0:|OldLeague' }), 2)
  pool = poolTouch(pool, make(3), 3)
  pool = poolTouch(pool, make(4, { relaxed: true }), 4)
  pool = poolTouch(pool, make(5, { nodeId: 'home', key: 'null:0:0:|League' }), 5)
  pool = poolTouch(pool, make(6, { nodeTick: 1 }), 6)
  pool = poolTouch(pool, make(7), 7)

  const pruned = poolPrune(pool, {
    league: 'League',
    liveNodeIds: new Set(['n1', 'n2', 'n4', 'n6', 'n7']), // n3 deleted
    activeNodeId: 'n1',
    activeKey: make(1).key,
    nodeTicks: { n6: 2 },                                 // n6 undone/repriced
    dropKeys: new Set([make(7).key]),                     // n7 refused in lockout
  })
  assert.deepEqual(pruned.map(e => e.nodeId), ['n1'])

  // Reference identity MUST be preserved when nothing is pruned (prevents React render loops).
  const again = poolPrune(pruned, {
    league: 'League',
    liveNodeIds: new Set(['n1']),
    activeNodeId: 'n1',
    activeKey: make(1).key,
    nodeTicks: {},
    dropKeys: new Set([make(1).key]), // active refused tab stays visible until left
  })
  assert.equal(again, pruned)
})

test('poolDropKey evicts a specific refused/bounced key without disturbing other entries', () => {
  let pool = []
  pool = poolTouch(pool, make(1), 1)
  pool = poolTouch(pool, make(2), 2)
  pool = poolDropKey(pool, make(1).key)
  assert.deepEqual(pool.map(e => e.nodeId), ['n2'])
})
