import test from 'node:test'
import assert from 'node:assert/strict'
import { BG_TAB_POLL_MS, bgSyncDelay } from '../src/lib/currencyTab.js'
import { rangeLabel } from '../src/lib/horizonStore.js'
import {
  STASH_HISTORY_RANGES,
  axisNumber,
  chartPoints,
  deltaTone,
  formatSigned,
  intervalLabel,
  nextFallbackRange,
  unitIndex,
} from '../src/lib/stashHistory.js'

const NOW = Date.parse('2026-12-26T20:00:00Z')

test('STASH_HISTORY_RANGES covers 24h, 7d, and 60d (2-month TTL)', () => {
  assert.deepEqual(STASH_HISTORY_RANGES, [
    ['1h', 1],
    ['6h', 6],
    ['12h', 12],
    ['24h', 24],
    ['3d', 72],
    ['7d', 168],
    ['60d', 1440],
  ])
  assert.equal(rangeLabel(1), '1h')
  assert.equal(rangeLabel(6), '6h')
  assert.equal(rangeLabel(12), '12h')
  assert.equal(rangeLabel(24), '24h')
  assert.equal(rangeLabel(72), '3d')
  assert.equal(rangeLabel(168), '7d')
  assert.equal(rangeLabel(1440), '60d')
  assert.equal(BG_TAB_POLL_MS, 60 * 60 * 1000)
})

test('formatSigned and deltaTone treat sub-epsilon residuals as neutral zero', () => {
  assert.equal(formatSigned(null), '–')
  assert.equal(formatSigned(1e-12), '0')
  assert.equal(formatSigned(-1e-12), '0')
  assert.equal(deltaTone(1e-12), 'muted')
  assert.equal(deltaTone(-1e-12), 'muted')
  assert.equal(formatSigned(5), '+5')
  assert.equal(deltaTone(5), 'gain')
  assert.equal(formatSigned(-2.5), '-2.5')
  assert.equal(deltaTone(-2.5), 'loss')
})

test('unitIndex and chartPoints extract numeric series per unit and drop null points', () => {
  assert.equal(unitIndex('exalted'), 0)
  assert.equal(unitIndex('divine'), 2)
  assert.equal(unitIndex('mirror'), 4)
  assert.equal(unitIndex('unknown'), 2)

  const pts = [
    { id: 1, t: 1000, v: [400, 40, 1, 0.01, null] },
    { id: 2, t: 2000, v: [800, 80, 2, 0.02, 0.002] },
  ]
  assert.deepEqual(chartPoints(pts, 'divine'), [
    { id: 1, t: 1000, v: 1 },
    { id: 2, t: 2000, v: 2 },
  ])
  assert.deepEqual(chartPoints(pts, 'mirror'), [
    { id: 2, t: 2000, v: 0.002 },
  ])
})

test('nextFallbackRange steps up only when active range has fewer than 2 points and 60d has at least 2', () => {
  assert.equal(nextFallbackRange(1, 1, 5), 6)
  assert.equal(nextFallbackRange(24, 1, 5), 72)
  assert.equal(nextFallbackRange(72, 1, 5), 168)
  assert.equal(nextFallbackRange(168, 1, 5), 1440)
  assert.equal(nextFallbackRange(1440, 1, 5), null)
  assert.equal(nextFallbackRange(24, 2, 5), null)
  assert.equal(nextFallbackRange(24, 1, 1), null)
})

test('bgSyncDelay enforces 1-hour cadence, skips disconnected or never-synced users, and honors terminal/rate checks', () => {
  const freshAt = new Date(NOW - 15 * 60_000).toISOString()
  const staleAt = new Date(NOW - 75 * 60_000).toISOString()

  assert.equal(bgSyncDelay({ connected: false, tabAt: staleAt }, NOW), null)
  assert.equal(bgSyncDelay({ connected: true, tabAt: null }, NOW), null)
  assert.equal(bgSyncDelay({ connected: true, tabAt: staleAt, prevCheck: { at: NOW - 1000, nextMs: null, status: 'auth' } }, NOW), null)

  assert.equal(bgSyncDelay({ connected: true, tabAt: freshAt }, NOW), 45 * 60_000)
  assert.equal(bgSyncDelay({ connected: true, tabAt: staleAt }, NOW), 5000)

  const rateWait = bgSyncDelay({
    connected: true,
    tabAt: staleAt,
    prevCheck: { at: NOW - 10_000, nextMs: 120_000, status: 'rate' },
  }, NOW)
  assert.equal(rateWait, 110_000)
})

test('axisNumber preserves distinct ticks on narrow fractional spans and intervalLabel dates both ends across days', () => {
  assert.equal(axisNumber(1.4, 0.2), '1.40')
  assert.equal(axisNumber(1.45, 0.2), '1.45')
  assert.equal(axisNumber(1.5, 0.2), '1.50')
  assert.equal(axisNumber(0.012, 0.02), '0.012')
  assert.equal(axisNumber(650, 100), '650')

  const day1 = Math.floor(Date.parse('2026-12-23T20:00:00Z') / 1000)
  const day2 = Math.floor(Date.parse('2026-12-26T02:00:00Z') / 1000)
  const lbl = intervalLabel(day1, day2, day2 * 1000)
  const [left, right] = lbl.split(' → ')
  assert.match(left, /Dec/)
  assert.match(right, /Dec/)
})
