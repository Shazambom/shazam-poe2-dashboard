// Owner, 2026-12-14: "The app is running against a shitload of rate limits". Every listing the live-search
// budget refused raised its own "rate-limited, retry in 30s" toast, four deep on screen. One notice says it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeErrorNotice, RATE_NOTICE_EVERY_MS, nearFetchLimit } from '../src/lib/liveErrors.js'

test('a burst of rate-limit errors is one notice; the next one comes only after a pause', () => {
  const shown = []
  let t = 1000
  const notice = makeErrorNotice((m) => shown.push(m), () => t)
  for (let i = 0; i < 12; i++) { notice({ reason: 'rate', message: 'rate-limited, retry in 30s' }); t += 500 }
  assert.deepEqual(shown, ['rate-limited, retry in 30s'])
  t += RATE_NOTICE_EVERY_MS
  notice({ reason: 'rate', message: 'fetch 429' })
  assert.deepEqual(shown, ['rate-limited, retry in 30s', 'fetch 429'])
})

test('other engine errors are each shown; an error without a message shows nothing', () => {
  const shown = []
  const notice = makeErrorNotice((m) => shown.push(m), () => 0)
  notice({ reason: 'budget', message: 'Live-search cap reached (20/20). Stop one first.' })
  notice({ reason: 'budget', message: 'Live-search cap reached (20/20). Stop one first.' })
  notice({ reason: 'rate' })
  notice(null)
  assert.equal(shown.length, 2)
})

// Owner, 2026-12-14: "add a warning on the live search page that only shows up if the app knows its pushing
// 80% of the rate limit with the live searches".
test('the Live page warns only when live searches are running and the backend says the listing limit is near', () => {
  // The shape /api/ratelimits really answers in: { policies: { 'trade-fetch': { near_limit } } } (review,
  // 2026-12-14: the first version read a flat object and could never have shown).
  const at = (near_limit) => ({ policies: { 'trade-fetch': { near_limit }, 'trade-search': { near_limit: true } } })
  assert.equal(nearFetchLimit(at(true), 3), true)
  assert.equal(nearFetchLimit(at(false), 3), false)
  assert.equal(nearFetchLimit(at(true), 0), false, 'no live search running: nothing of ours to stop')
  assert.equal(nearFetchLimit({ policies: { 'trade-search': { near_limit: true } } }, 3), false, 'searches are not live-search traffic')
  for (const unknown of [null, undefined, {}, { policies: {} }, { 'trade-fetch': { near_limit: true } }, { policies: { 'trade-fetch': { near_limit: 'yes' } } }]) assert.equal(nearFetchLimit(unknown, 3), false, 'unknown is never a warning')
})
