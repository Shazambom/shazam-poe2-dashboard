// Which loops the Arbitrage page shows. A long list is cut to its standouts (1σ better than the mean on the sorted
// column); a short one is shown whole. Owner, 2026-12-12 (Conquerors of Wraeclast, day one): the search returned 4
// loops and the page showed 1 ("I only see one tho"): four values are too few to call three of them ordinary.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MIN_LOOPS_TO_BAND, standouts } from '../src/lib/loopBands.js'

const loops = (vals) => vals.map((v, i) => ({ id: `l${i}`, v }))
const acc = (r) => r.v

test('a short list is shown whole', () => {
  assert.equal(standouts(loops([9, 1, 1, 1]), acc, true), null)
  assert.equal(standouts(loops(Array(MIN_LOOPS_TO_BAND - 1).fill(1).with(0, 50)), acc, true), null)
})

test('a long list is cut to the loops 1σ better than the mean, banded by how far', () => {
  const rows = loops([...Array(MIN_LOOPS_TO_BAND + 10).fill(1), 100])
  const kept = standouts(rows, acc, true)
  assert.deepEqual(kept.map(k => k.r.v), [100])
  assert.equal(kept[0].band, 4)
})

test('lower-is-better columns keep the low standouts; an unbounded value is top tier', () => {
  const low = standouts(loops([...Array(MIN_LOOPS_TO_BAND + 10).fill(50), 1]), acc, false)
  assert.deepEqual(low.map(k => k.r.v), [1])
  const inf = standouts(loops([...Array(MIN_LOOPS_TO_BAND + 10).fill(1), 5, Infinity]), acc, true)
  assert.ok(inf.some(k => k.r.v === Infinity && k.band === 4))
})

test('no spread, or nothing clearing 1σ, shows everything', () => {
  assert.equal(standouts(loops(Array(MIN_LOOPS_TO_BAND + 5).fill(3)), acc, true), null)
})
