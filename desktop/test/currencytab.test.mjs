// desktop/src/trade/account.js & desktop/src/trade/currencytab.js:
// shared session account resolver, Currency stash tab look/apply with spare: 0.7 headroom,
// awaited budget.observe(), 101..200 desc+asc union, >200 crowded refusal, 5-min resume cursor.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { parseProfileAccount, makeAccountResolver } = require('../src/trade/account.js')
const {
  tabQuery,
  projectTabRows,
  makeCurrencyTabReader,
  TAB_SPARE,
  MAX_TAB_IDS,
} = require('../src/trade/currencytab.js')

const ID = (i) => i.toString(16).padStart(64, '0')
const rawCurr = (id, {
  stash = 'Vault',
  x = 6,
  y = 0,
  typeLine = 'Exalted Orb',
  baseType = 'Exalted Orb',
  name = '',
  frameType = 5,
  stackSize = 248,
  maxStackSize = 20,
  price = null,
  identified = true,
  sockets = undefined,
  indexed = '2026-12-23T22:10:03Z',
  icon = 'https://web.poecdn.com/gen/image/abc/Exalt.png',
} = {}) => ({
  id,
  listing: {
    indexed,
    price,
    stash: { name: stash, x, y },
    account: { name: 'SecretPlayer#9999', lastCharacterName: 'HeroChar' },
    whisper: '@HeroChar secret',
    whisper_token: 'WHISPER_SECRET',
    hideout_token: 'HIDEOUT_SECRET',
  },
  item: {
    name,
    typeLine,
    baseType,
    frameType,
    stackSize,
    maxStackSize,
    identified,
    ...(sockets !== undefined ? { sockets } : {}),
    icon,
    explicitMods: ['SHOULD_NOT_PASS'],
  },
})

test('account resolver parses /my-account, caches, dedupes in-flight, and resets cleanly', async () => {
  let hits = 0
  let authFail = false
  const resolver = makeAccountResolver({
    request: async (req) => {
      hits++
      assert.equal(req.path, '/my-account')
      assert.equal(req.xhr, false)
      if (authFail) return { status: 401, headers: {}, body: '' }
      return { status: 200, headers: {}, body: '<a href="/account/view-profile/Exile-1234">Profile</a>' }
    },
  })
  assert.equal(parseProfileAccount('/account/view-profile/Exile-1234'), 'Exile#1234')
  const [a, b] = await Promise.all([resolver.resolve(), resolver.resolve()])
  assert.deepEqual(a, { ok: true, account: 'Exile#1234' })
  assert.deepEqual(b, { ok: true, account: 'Exile#1234' })
  assert.equal(hits, 1)
  // Cached hit
  assert.deepEqual(await resolver.resolve(), { ok: true, account: 'Exile#1234' })
  assert.equal(hits, 1)
  // Reset clears cache; 401 returns auth
  resolver.reset()
  authFail = true
  const c = await resolver.resolve()
  assert.equal(c.ok, false)
  assert.equal(c.error, 'auth')
  assert.equal(hits, 2)
})

test('projectTabRows keeps only unpriced currency items and strips all sensitive fields', () => {
  const { rows, missingIds } = projectTabRows(
    {
      result: [
        rawCurr(ID(1)),
        rawCurr(ID(2), { frameType: 2, name: 'Wrath Heart', typeLine: 'Lunar Amulet', baseType: 'Lunar Amulet', stackSize: undefined, maxStackSize: undefined }),
        rawCurr(ID(3), { price: { type: '~b/o', amount: 5, currency: 'divine' } }),
        rawCurr(ID(4), { identified: false }),
        rawCurr(ID(5), { sockets: [{ group: 0 }] }),
        null,
        { id: ID(7), gone: true },
      ],
    },
    [ID(1), ID(2), ID(3), ID(4), ID(5), ID(6), ID(7)],
  )
  assert.equal(missingIds.length, 0, 'null and gone:true are accepted as gone, not omitted')
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0], {
    stash: 'Vault',
    x: 6,
    y: 0,
    name: 'Exalted Orb',
    base: 'Exalted Orb',
    frame: 5,
    qty: 248,
    max: 20,
    icon: 'https://web.poecdn.com/gen/image/abc/Exalt.png',
    at: '2026-12-23T22:10:03Z',
  })
  assert.doesNotMatch(JSON.stringify(rows), /SecretPlayer|HeroChar|WHISPER|HIDEOUT|SHOULD_NOT_PASS/)
})

test('projectTabRows flags omitted ids when fetch returns fewer entries than requested', () => {
  const { missingIds } = projectTabRows({ result: [rawCurr(ID(1))] }, [ID(1), ID(2)])
  assert.deepEqual(missingIds, [ID(2)])
})

test('tabQuery builds exact verified payload and is the only query builder omitting INSTANT_BUYOUT', () => {
  const q = tabQuery('Exile#1234', 'desc')
  assert.deepEqual(q, {
    query: {
      status: { option: 'any' },
      filters: {
        type_filters: { filters: { category: { option: 'currency' } } },
        trade_filters: { filters: { account: { input: 'Exile#1234' }, sale_type: { option: 'unpriced' } } },
      },
    },
    sort: { indexed: 'desc' },
  })
  const tradeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/trade')
  const anyStatusFiles = readdirSync(tradeDir)
    .filter(f => f.endsWith('.js'))
    .filter(f => /status\s*:\s*\{\s*option\s*:\s*['"]any['"]\s*\}/.test(readFileSync(path.join(tradeDir, f), 'utf8')))
  assert.deepEqual(anyStatusFiles, ['currencytab.js'])
})

/**
 * @param {{
 *   descIds?: string[],
 *   ascIds?: string[] | null,
 *   total?: number | null,
 *   searchStatus?: number,
 *   fetchStatusAt?: (n: number) => number,
 *   refuseBeforeAcquire?: (policy: string, count: number) => number | null,
 *   observeDelayMs?: number,
 *   backendResp?: Record<string, any>,
 *   now?: () => number,
 * }} [o]
 */
function harness({
  descIds = Array.from({ length: 42 }, (_, i) => ID(i + 1)),
  ascIds = null,
  total = null,
  searchStatus = 200,
  fetchStatusAt = () => 200,
  refuseBeforeAcquire = () => null,
  observeDelayMs = 0,
  backendResp = { state: 'ok', tab: 'Vault', at: '2026-12-23T22:15:00Z', changed: { exalted: 248 }, previous: { exalted: 200 } },
  now = () => 1700000000000,
} = {}) {
  const allIds = [...new Set([...descIds, ...(ascIds || [])])]
  const byId = new Map(allIds.map((id, i) => [id, rawCurr(id, { x: i + 1, stackSize: 10 + i })]))
  const events = []
  const acquires = []
  let inFlight = 0
  let maxInFlight = 0
  let fetchCount = 0
  let searchCount = 0
  let pendingObserve = false
  let observeRaceDetected = false
  const posted = []

  const budget = {
    acquire: async (policy, opts) => {
      if (pendingObserve) observeRaceDetected = true
      acquires.push({ policy, opts })
      events.push(`acquire:${policy}`)
      const waitS = refuseBeforeAcquire(policy, acquires.length)
      if (waitS != null) {
        throw Object.assign(new Error('rate'), { retryAfter: waitS })
      }
    },
    observe: (policy, status) => {
      pendingObserve = true
      events.push(`observe-start:${policy}:${status}`)
      return new Promise((resolve) => {
        setTimeout(() => {
          pendingObserve = false
          events.push(`observe-end:${policy}:${status}`)
          resolve({ ok: true })
        }, observeDelayMs)
      })
    },
  }

  const request = async (req) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      if (req.method === 'POST' && req.path.includes('/search/')) {
        searchCount++
        const dir = req.body?.sort?.indexed || 'desc'
        const ids = dir === 'asc' && ascIds ? ascIds : descIds
        const tot = total ?? ids.length
        return {
          status: searchStatus,
          headers: { date: 'Wed, 23 Dec 2026 22:14:00 GMT' },
          body: searchStatus === 200 ? JSON.stringify({ id: `s_${dir}`, result: ids.slice(0, 100), total: tot }) : '',
        }
      }
      if (req.method === 'GET' && req.path.includes('/fetch/')) {
        fetchCount++
        const st = fetchStatusAt(fetchCount)
        const idPart = req.path.split('/fetch/')[1].split('?')[0]
        const batch = idPart.split(',')
        if (st !== 200) {
          return { status: st, headers: { 'retry-after': '15' }, body: '' }
        }
        return {
          status: 200,
          headers: { date: 'Wed, 23 Dec 2026 22:14:05 GMT' },
          body: JSON.stringify({ result: batch.map(id => byId.get(id) || null) }),
        }
      }
      throw new Error(`unexpected request ${req.method} ${req.path}`)
    } finally {
      inFlight--
    }
  }

  const account = {
    resets: 0,
    resolve: async () => ({ ok: true, account: 'Exile#1234' }),
    reset() { this.resets++ },
  }

  const postBackend = async (url, body) => {
    posted.push({ url, body })
    return backendResp
  }

  const sync = makeCurrencyTabReader({
    request,
    budget,
    account,
    backendUrl: () => 'http://127.0.0.1:8210',
    postBackend,
    wait: async () => {},
    now,
    ready: async () => 'ok',
  })

  return {
    sync,
    acquires,
    events,
    posted,
    account,
    stats: () => ({ searchCount, fetchCount, maxInFlight, observeRaceDetected }),
  }
}

test('42-item tab uses 1 search + 5 sequential fetches at spare 0.7 and awaits budget.observe before next acquire', async () => {
  const h = harness({ observeDelayMs: 5 })
  const res = await h.sync.look({ league: 'Conquerors of Wraeclast' })
  assert.equal(res.ok, true)
  assert.equal(res.ready, true)
  assert.equal(res.total, 42)
  assert.equal(res.rows, undefined, 'raw rows stay in main memory and never cross IPC')
  const st = h.stats()
  assert.equal(st.searchCount, 1)
  assert.equal(st.fetchCount, 5)
  assert.equal(st.maxInFlight, 1)
  assert.equal(st.observeRaceDetected, false, 'next acquire must wait for prior observe() to settle')
  assert.ok(h.acquires.every(a => a.opts?.spare === TAB_SPARE && TAB_SPARE === 0.7))

  const applied = await h.sync.apply({ league: 'Conquerors of Wraeclast', force: false })
  assert.equal(applied.ok, true)
  assert.equal(applied.state, 'ok')
  assert.equal(h.posted.length, 1)
  assert.equal(h.posted[0].url, 'http://127.0.0.1:8210/api/capital/tab')
  assert.equal(h.posted[0].body.rows.length, 42)
  assert.equal(h.posted[0].body.server_time, '2026-12-23T22:14:05.000Z')
})

test('101..200 items runs desc+asc union without duplicate fetches; >200 stops as crowded', async () => {
  const all150 = Array.from({ length: 150 }, (_, i) => ID(i + 1))
  const h = harness({
    descIds: all150.slice(0, 100),
    ascIds: all150.slice(50, 150).reverse(),
    total: 150,
  })
  const r150 = await h.sync.look({ league: 'CoW' })
  assert.equal(r150.ok, true)
  assert.equal(r150.ready, true)
  assert.equal(h.stats().searchCount, 2)
  assert.equal(h.stats().fetchCount, 15)

  const h250 = harness({ descIds: all150.slice(0, 100), total: MAX_TAB_IDS + 50 })
  const r250 = await h250.sync.look({ league: 'CoW' })
  assert.equal(r250.ok, true)
  assert.equal(r250.state, 'crowded')
  assert.equal(r250.ready, false)
  assert.equal(h250.stats().searchCount, 1)
  assert.equal(h250.stats().fetchCount, 0)
})

test('incomplete desc+asc union refuses without exposing a ready look', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => ID(i + 1))
  // Suppose total reports 150 but union only yields 120 unique ids
  const h = harness({ descIds: ids.slice(0, 100), ascIds: ids.slice(20, 120), total: 150 })
  const res = await h.sync.look({ league: 'CoW' })
  assert.equal(res.ok, false)
  assert.equal(res.error, 'incomplete')
  const app = await h.sync.apply({ league: 'CoW' })
  assert.equal(app.ok, false)
})

test('local budget refusals retry up to deadline; real 429 stops immediately and resumes from cursor with 0 new searches', async () => {
  // 2 local budget refusals then succeed
  let localRefusals = 2
  const hWait = harness({
    descIds: Array.from({ length: 15 }, (_, i) => ID(i + 1)),
    refuseBeforeAcquire: () => (localRefusals-- > 0 ? 1 : null),
  })
  const rw = await hWait.sync.look({ league: 'CoW' })
  assert.equal(rw.ok, true)
  assert.equal(rw.ready, true)
  assert.equal(hWait.stats().fetchCount, 2)

  // Real HTTP 429 on fetch #2 stops immediately; retry resumes at fetch #2 with 0 new searches
  let failOnce = true
  const h429 = harness({
    descIds: Array.from({ length: 25 }, (_, i) => ID(i + 1)),
    fetchStatusAt: (n) => (n === 2 && failOnce ? 429 : 200),
  })
  const r1 = await h429.sync.look({ league: 'CoW' })
  assert.equal(r1.ok, false)
  assert.equal(r1.error, 'rate')
  assert.equal(r1.status, 429)
  assert.equal(h429.stats().searchCount, 1)
  assert.equal(h429.stats().fetchCount, 2)

  failOnce = false
  const r2 = await h429.sync.look({ league: 'CoW' })
  assert.equal(r2.ok, true)
  assert.equal(r2.ready, true)
  assert.equal(h429.stats().searchCount, 1, 'resume must reuse kept search without spending another search')
  assert.equal(h429.stats().fetchCount, 4, 'only the 2 remaining batches (10 + 5) were fetched')
})

test('401 clears shared account cache and returns auth; cancel aborts in-flight work', async () => {
  const hAuth = harness({ searchStatus: 401 })
  const r = await hAuth.sync.look({ league: 'CoW' })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'auth')
  assert.equal(hAuth.account.resets, 1)

  let releaseWait = () => {}
  const hCancel = makeCurrencyTabReader({
    request: async () => ({ status: 200, headers: {}, body: JSON.stringify({ id: 's1', result: [ID(1)], total: 1 }) }),
    budget: {
      acquire: async () => { throw Object.assign(new Error('rate'), { retryAfter: 5 }) },
      observe: () => Promise.resolve(),
    },
    account: { resolve: async () => ({ ok: true, account: 'Exile#1234' }), reset() {} },
    backendUrl: () => 'http://127.0.0.1:8210',
    wait: (_ms, signal) => new Promise((resolve) => {
      releaseWait = () => resolve()
      signal?.addEventListener('abort', () => resolve(), { once: true })
    }),
    ready: async () => 'ok',
  })
  const p = hCancel.look({ league: 'CoW' })
  await new Promise((r0) => { setTimeout(r0, 5) })
  hCancel.cancel()
  releaseWait()
  const rc = await p
  assert.equal(rc.ok, false)
  assert.equal(rc.error, 'cancelled')
})
