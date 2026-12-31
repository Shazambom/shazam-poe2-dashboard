// desktop/src/trade/account.js & desktop/src/trade/currencytab.js:
// shared session account resolver, unified stack_size>=1 query, keyset stack_size pagination
// (50-id PoE2 page cap, <=4 searches for 147 items, MAX_TAB_IDS=300), interleaved search/fetch,
// exact incremental delta polling (1S+1F steady state), deletion ID-diff fetch reuse, and 0-request
// cached snapshot reapply when custom tab names change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { parseProfileAccount, makeAccountResolver } = require('../src/trade/account.js')
const {
  tabQuery,
  supportGemQuery,
  projectTabRows,
  makeCurrencyTabReader,
  TAB_SPARE,
  MAX_TAB_IDS,
  MAX_GEM_IDS,
} = require('../src/trade/currencytab.js')

const ID = (i) => i.toString(16).padStart(64, '0')
const rawItem = (id, {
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
  support = undefined,
  corrupted = undefined,
  ilvl = undefined,
  reqLvl = undefined,
  reqAttrs = undefined,
  gemLevel = undefined,
  category = undefined,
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
    ...(support !== undefined ? { support } : {}),
    ...(corrupted !== undefined ? { corrupted } : {}),
    ...(ilvl !== undefined ? { ilvl } : {}),
    ...(reqLvl !== undefined ? { reqLvl } : {}),
    ...(reqAttrs !== undefined ? { reqAttrs } : {}),
    ...(gemLevel !== undefined ? { gemLevel } : {}),
    ...(category !== undefined ? { category } : {}),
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
  assert.deepEqual(await resolver.resolve(), { ok: true, account: 'Exile#1234' })
  assert.equal(hits, 1)
  resolver.reset()
  authFail = true
  const c = await resolver.resolve()
  assert.equal(c.ok, false)
  assert.equal(c.error, 'auth')
  assert.equal(hits, 2)
})

test('account resolver persists handle and falls back when /my-account 401s while trade session cookie is still live', async () => {
  let saved = null
  const store = {
    load: () => saved,
    save: (v) => { saved = v },
    clear: () => { saved = null },
  }
  const r1 = makeAccountResolver({
    request: async () => ({ status: 200, headers: {}, body: '<a href="/account/view-profile/Exile-1234">Profile</a>' }),
    store,
    hasTradeSession: async () => true,
  })
  assert.deepEqual(await r1.resolve(), { ok: true, account: 'Exile#1234' })
  assert.equal(saved, 'Exile#1234')

  // Simulate restart: new resolver, www.pathofexile.com session cookie dropped (401), pathofexile2.com cookie still valid
  let tradeCookieLive = true
  const r2 = makeAccountResolver({
    request: async () => ({ status: 401, headers: {}, body: '' }),
    store,
    hasTradeSession: async () => tradeCookieLive,
  })
  assert.deepEqual(await r2.resolve(), { ok: true, account: 'Exile#1234' })

  // If pathofexile2.com also refuses (reset() called), persisted handle is cleared and next resolve returns auth
  r2.reset()
  assert.equal(saved, null)
  const r3 = await r2.resolve()
  assert.equal(r3.ok, false)
  assert.equal(r3.error, 'auth')

  // Even with a saved handle, if the pathofexile2.com cookie is gone, never return stale handle
  saved = 'Exile#1234'
  tradeCookieLive = false
  const r4 = makeAccountResolver({
    request: async () => ({ status: 401, headers: {}, body: '' }),
    store,
    hasTradeSession: async () => tradeCookieLive,
  })
  const res4 = await r4.resolve()
  assert.equal(res4.ok, false)
  assert.equal(res4.error, 'auth')
})

test('projectTabRows keeps unpriced currency, uncut gems, and uncorrupted support gems while stripping sensitive fields', () => {
  const { rows, missingIds } = projectTabRows(
    {
      result: [
        rawItem(ID(1)),
        // Frame 0 stacked boss key in Fragment tab (Head of the King 4/1) MUST be kept!
        rawItem(ID(8), { stash: '24', x: 4, y: 2, typeLine: 'Head of the King', baseType: 'Head of the King', frameType: 0, stackSize: 4, maxStackSize: 1 }),
        // Frame 0 single-unit pinnacle key (Breachlord Sac: stackSize/maxStackSize omitted, ilvl=0) MUST be kept!
        rawItem(ID(14), { stash: '24', x: 0, y: 2, typeLine: 'Breachlord Sac', baseType: 'Breachlord Sac', frameType: 0, stackSize: null, maxStackSize: null, ilvl: 0 }),
        // Frame 0 corrupted item (even ilvl=0) MUST be dropped (not tradable on Currency Exchange)!
        rawItem(ID(15), { stash: '24', x: 1, y: 2, typeLine: 'Breachlord Sac', baseType: 'Breachlord Sac', frameType: 0, stackSize: null, maxStackSize: null, ilvl: 0, corrupted: true }),
        // Frame 5 Uncut Gem (stackSize & maxStackSize null on wire) MUST be kept with qty=1, max=0!
        rawItem(ID(10), { stash: 'Gems', x: 1, y: 1, typeLine: 'Uncut Skill Gem (Level 20)', baseType: 'Uncut Skill Gem (Level 20)', frameType: 5, stackSize: null, maxStackSize: null }),
        // Frame 4 uncorrupted Lineage Support Gem MUST be kept with qty=1, max=0!
        rawItem(ID(11), { stash: 'Gems', x: 2, y: 1, typeLine: "Rakiata's Flow", baseType: "Rakiata's Flow", frameType: 4, stackSize: null, maxStackSize: null, support: true }),
        // Frame 4 corrupted support gem and active skill gem MUST be dropped!
        rawItem(ID(12), { stash: 'Gems', x: 3, y: 1, typeLine: "Rakiata's Flow", baseType: "Rakiata's Flow", frameType: 4, stackSize: null, maxStackSize: null, support: true, corrupted: true }),
        rawItem(ID(13), { stash: 'Gems', x: 4, y: 1, typeLine: 'Spark', baseType: 'Spark', frameType: 4, stackSize: null, maxStackSize: null, support: false }),
        // Frame 0 unstackable normal items (ilvl > 0 or omitted, maxStackSize null) MUST be dropped!
        rawItem(ID(9), { frameType: 0, typeLine: 'Lunar Amulet', baseType: 'Lunar Amulet', stackSize: null, maxStackSize: null, ilvl: 82 }),
        rawItem(ID(16), { frameType: 0, typeLine: 'Waystone (Tier 15)', baseType: 'Waystone (Tier 15)', stackSize: null, maxStackSize: null, ilvl: 79 }),
        rawItem(ID(17), { frameType: 0, typeLine: 'Synthetic Unstackable', baseType: 'Synthetic Unstackable', stackSize: null, maxStackSize: null }),
        rawItem(ID(2), { frameType: 2, name: 'Wrath Heart', typeLine: 'Lunar Amulet', baseType: 'Lunar Amulet', stackSize: null, maxStackSize: null }),
        rawItem(ID(3), { price: { type: '~b/o', amount: 5, currency: 'divine' } }),
        rawItem(ID(4), { identified: false }),
        rawItem(ID(5), { sockets: [{ group: 0 }] }),
        null,
        { id: ID(7), gone: true },
      ],
    },
    [ID(1), ID(8), ID(14), ID(15), ID(10), ID(11), ID(12), ID(13), ID(9), ID(16), ID(17), ID(2), ID(3), ID(4), ID(5), ID(6), ID(7)],
  )
  assert.equal(missingIds.length, 0, 'null and gone:true are accepted as gone, not omitted')
  assert.equal(rows.length, 5)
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
  assert.equal(rows[1].base, 'Head of the King')
  assert.equal(rows[1].frame, 0)
  assert.equal(rows[1].qty, 4)
  assert.equal(rows[1].max, 1)
  assert.equal(rows[2].base, 'Breachlord Sac')
  assert.equal(rows[2].frame, 0)
  assert.equal(rows[2].qty, 1)
  assert.equal(rows[2].max, 0)
  assert.equal(rows[3].base, 'Uncut Skill Gem (Level 20)')
  assert.equal(rows[3].frame, 5)
  assert.equal(rows[3].qty, 1)
  assert.equal(rows[3].max, 0)
  assert.equal(rows[4].base, "Rakiata's Flow")
  assert.equal(rows[4].frame, 4)
  assert.equal(rows[4].qty, 1)
  assert.equal(rows[4].max, 0)
  assert.doesNotMatch(JSON.stringify(rows), /SecretPlayer|HeroChar|WHISPER|HIDEOUT|SHOULD_NOT_PASS/)
})

test('projectTabRows flags omitted ids when fetch returns fewer entries than requested', () => {
  const { missingIds } = projectTabRows({ result: [rawItem(ID(1))] }, [ID(1), ID(2)])
  assert.deepEqual(missingIds, [ID(2)])
})

test('tabQuery builds exact verified payload and is the only query builder omitting INSTANT_BUYOUT', () => {
  const q = tabQuery('Exile#1234', { sortBy: 'stack_size', dir: 'desc', stackMin: 2, stackMax: 8 })
  assert.deepEqual(q, {
    query: {
      status: { option: 'any' },
      filters: {
        misc_filters: { filters: { stack_size: { min: 2, max: 8 } } },
        trade_filters: { filters: { account: { input: 'Exile#1234' }, sale_type: { option: 'unpriced' } } },
      },
    },
    sort: { stack_size: 'desc' },
  })
  const qDefault = tabQuery('Exile#1234')
  assert.deepEqual(qDefault.query.filters.misc_filters, { filters: { stack_size: { min: 1 } } })
  assert.equal(qDefault.query.filters.type_filters, undefined)
  assert.deepEqual(qDefault.sort, { indexed: 'desc' })

  const qGem = supportGemQuery('Exile#1234')
  assert.deepEqual(qGem, {
    query: {
      status: { option: 'any' },
      filters: {
        type_filters: { filters: { category: { option: 'gem.supportgem' } } },
        req_filters: { filters: { lvl: { min: 60 } } },
        misc_filters: { filters: { corrupted: { option: 'false' } } },
        trade_filters: { filters: { account: { input: 'Exile#1234' }, sale_type: { option: 'unpriced' } } },
      },
    },
    sort: { indexed: 'desc' },
  })
  assert.equal(MAX_GEM_IDS, 100)

  const tradeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/trade')
  const anyStatusFiles = readdirSync(tradeDir)
    .filter(f => f.endsWith('.js'))
    .filter(f => /status\s*:\s*\{\s*option\s*:\s*['"]any['"]\s*\}/.test(readFileSync(path.join(tradeDir, f), 'utf8')))
  assert.deepEqual(anyStatusFiles, ['currencytab.js'])
})

/**
 * Realistic PoE2 trade-site simulator: enforces the real 50-id search page cap, 10-id fetch cap,
 * `misc_filters.stack_size` min/max filtering, and `sort.indexed` / `sort.stack_size` sorting.
 * @param {{
 *   items?: any[],
 *   totalOverride?: number | null,
 *   totalCap?: number | null,
 *   capInexact?: boolean,
 *   searchStatus?: number,
 *   fetchStatusAt?: (n: number) => number,
 *   refuseBeforeAcquire?: (policy: string, count: number) => number | null,
 *   observeDelayMs?: number,
 *   backendResp?: Record<string, any>,
 *   clock?: { t: number },
 *   log?: (line: string) => void,
 *   onSearchResponse?: ((payload: any, body: any) => void) | null,
 * }} [o]
 */
function simHarness({
  items = Array.from({ length: 42 }, (_, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: 1 + (i % 30),
    indexed: new Date(Date.parse('2026-12-23T20:00:00Z') + i * 60_000).toISOString(),
  })),
  totalOverride = null,
  totalCap = null,
  capInexact = false,
  searchStatus = 200,
  fetchStatusAt = () => 200,
  refuseBeforeAcquire = () => null,
  observeDelayMs = 0,
  backendResp = { state: 'ok', tab: 'Vault', tabs: ['Vault'], at: '2026-12-23T22:15:00Z', changed: { exalted: 248 }, previous: { exalted: 200 } },
  clock = { t: 1700000000000 },
  log = () => {},
  onSearchResponse = null,
} = {}) {
  let store = [...items]
  let cap = totalCap
  let capFlagsInexact = capInexact
  const acquires = []
  const searchLog = []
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
      const waitS = refuseBeforeAcquire(policy, acquires.length)
      if (waitS != null) {
        throw Object.assign(new Error('rate'), { retryAfter: waitS })
      }
    },
    observe: () => {
      pendingObserve = true
      return new Promise((resolve) => {
        setTimeout(() => {
          pendingObserve = false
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
        searchLog.push(req.body)
        if (searchStatus !== 200) {
          return { status: searchStatus, headers: {}, body: '' }
        }
        const cat = req.body?.query?.filters?.type_filters?.filters?.category?.option
        const reqF = req.body?.query?.filters?.req_filters?.filters || {}
        const minLvl = reqF.lvl?.min ?? 0
        const term = req.body?.query?.term || ''
        const idxOpt = req.body?.query?.filters?.trade_filters?.filters?.indexed?.option
        const IDX_MS = {
          '1hour': 3600e3,
          '3hours': 3 * 3600e3,
          '12hours': 12 * 3600e3,
          '1day': 24 * 3600e3,
          '3days': 3 * 24 * 3600e3,
          '1week': 7 * 24 * 3600e3,
          '2weeks': 14 * 24 * 3600e3,
          '1month': 30 * 24 * 3600e3,
          '2months': 60 * 24 * 3600e3,
        }
        const simNowMs = Date.parse('2026-12-23T22:14:00Z')
        let filtered
        if (cat === 'gem.supportgem') {
          filtered = store.filter((e) => {
            if (e.item.frameType !== 4 || e.item.support !== true || e.item.corrupted === true) return false
            const lvl = e.item.reqLvl ?? 65
            if (lvl < minLvl) return false
            for (const attr of ['str', 'dex', 'int']) {
              if (reqF[attr]?.min != null && (e.item.reqAttrs?.[attr] ?? 0) < reqF[attr].min) return false
            }
            return true
          })
        } else {
          const miscF = req.body?.query?.filters?.misc_filters?.filters || {}
          const ss = miscF.stack_size || {}
          const minS = ss.min ?? 1
          const maxS = ss.max ?? Infinity
          const gl = miscF.gem_level || null
          filtered = store.filter((e) => {
            if (e.item.frameType === 4) return false
            const q = e.item.stackSize ?? (e.item.frameType === 5 || (e.item.frameType === 0 && e.item.ilvl === 0) ? 1 : NaN)
            if (!Number.isFinite(q) || q < minS || q > maxS) return false
            if (gl) {
              const gLvl = e.item.gemLevel
              if (!Number.isFinite(gLvl)) return false
              if (gl.min != null && gLvl < gl.min) return false
              if (gl.max != null && gLvl > gl.max) return false
            }
            if (cat) {
              const itemCat = e.item.category || (/^Uncut /.test(e.item.baseType || '') ? 'gem' : 'currency')
              if (itemCat !== cat && !itemCat.startsWith(`${cat}.`)) return false
            }
            if (term && !(e.item.baseType || '').includes(term)) return false
            return true
          })
        }
        if (idxOpt && IDX_MS[idxOpt]) {
          const cutoff = simNowMs - IDX_MS[idxOpt]
          filtered = filtered.filter((e) => Date.parse(e.listing.indexed) >= cutoff)
        }
        const sort = req.body?.sort || { indexed: 'desc' }
        const sorted = [...filtered].sort((a, b) => {
          if (sort.stack_size) {
            const d = a.item.stackSize - b.item.stackSize
            return sort.stack_size === 'asc' ? d : -d
          }
          const da = Date.parse(a.listing.indexed)
          const db = Date.parse(b.listing.indexed)
          return sort.indexed === 'asc' ? da - db : db - da
        })
        const capped = cap != null && sorted.length > cap
        const tot = totalOverride ?? (capped ? cap : sorted.length)
        const payload = { id: `s_${searchCount}`, result: sorted.slice(0, 50).map((e) => e.id), total: tot }
        if (capFlagsInexact && (capped || (cap != null && sorted.length === cap))) payload.inexact = true
        if (onSearchResponse) onSearchResponse(payload, req.body)
        return {
          status: 200,
          headers: { date: 'Wed, 23 Dec 2026 22:14:00 GMT' },
          body: JSON.stringify(payload),
        }
      }
      if (req.method === 'GET' && req.path.includes('/fetch/')) {
        fetchCount++
        const st = fetchStatusAt(fetchCount)
        const idPart = req.path.split('/fetch/')[1].split('?')[0]
        const batch = idPart.split(',')
        assert.ok(batch.length <= 10, 'fetch batch must never exceed 10')
        if (st !== 200) {
          return { status: st, headers: { 'retry-after': '15' }, body: '' }
        }
        const byId = new Map(store.map((e) => [e.id, e]))
        return {
          status: 200,
          headers: { date: 'Wed, 23 Dec 2026 22:14:05 GMT' },
          body: JSON.stringify({ result: batch.map((id) => byId.get(id) || null) }),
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
    log,
    wait: async () => {},
    now: () => clock.t,
    ready: async () => 'ok',
  })

  return {
    sync,
    acquires,
    searchLog,
    posted,
    account,
    setStore: (next) => { store = [...next] },
    setTotalCap: (nextCap, nextInexact = false) => { cap = nextCap; capFlagsInexact = nextInexact },
    getStore: () => store,
    stats: () => ({ searchCount, fetchCount, maxInFlight, observeRaceDetected }),
    resetCounts: () => { searchCount = 0; fetchCount = 0; searchLog.length = 0 },
  }
}

test('42-item tab uses 1 search + 5 sequential fetches at spare 0.7 and awaits budget.observe before next acquire', async () => {
  const h = simHarness({ observeDelayMs: 5 })
  const res = await h.sync.look({ league: 'Conquerors of Wraeclast' })
  assert.equal(res.ok, true)
  assert.equal(res.ready, true)
  assert.equal(res.total, 42)
  assert.equal(res.rows, undefined, 'raw rows stay in main memory and never cross IPC')
  const st = h.stats()
  assert.equal(st.searchCount, 2, '1 stackable search + 1 support-gem companion search')
  assert.equal(st.fetchCount, 5)
  assert.equal(st.maxInFlight, 1)
  assert.equal(st.observeRaceDetected, false)
  assert.ok(h.acquires.every(a => a.opts?.spare === TAB_SPARE && TAB_SPARE === 0.7))

  const applied = await h.sync.apply({ league: 'Conquerors of Wraeclast', force: false })
  assert.equal(applied.ok, true)
  assert.equal(applied.state, 'ok')
  assert.equal(h.posted.length, 1)
  assert.equal(h.posted[0].body.rows.length, 42)
})

test('101..200 items runs desc+asc union without duplicate fetches; >200 stops as crowded', async () => {
  // Realistic distribution matching the live 8-tab probe: 32x1, 42x(2..4), 41x(5..15), 32x(16..5597)
  const qtys = [
    ...Array(32).fill(1),
    ...Array.from({ length: 42 }, (_, i) => 2 + (i % 3)),
    ...Array.from({ length: 41 }, (_, i) => 5 + (i % 11)),
    ...Array.from({ length: 32 }, (_, i) => 16 + i * 10),
  ]
  const items147 = qtys.map((q, i) => rawItem(ID(i + 1), {
    stash: i < 44 ? 'Vault' : '23',
    x: i + 1,
    stackSize: q,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h = simHarness({ items: items147 })
  const r = await h.sync.look({ league: 'CoW' })
  assert.equal(r.ok, true)
  assert.equal(r.ready, true)
  assert.equal(r.total, 147)
  assert.equal(r.count, 147)
  assert.ok(h.stats().searchCount <= 5, `expected <=5 searches (<=4 stackable + 1 gem), got ${h.stats().searchCount}`)
  assert.equal(h.stats().fetchCount, 15, 'must fetch each of the 147 items exactly once (15 batches)')

  const app = await h.sync.apply({ league: 'CoW' })
  assert.equal(app.ok, true)
  assert.equal(h.posted[0].body.rows.length, 147)

  // > MAX_TAB_IDS (450) stops immediately as crowded in 1 search, 0 fetches
  assert.equal(MAX_TAB_IDS, 450)
  const hCrowded = simHarness({ items: items147, totalOverride: MAX_TAB_IDS + 10 })
  const rc = await hCrowded.sync.look({ league: 'CoW' })
  assert.equal(rc.ok, true)
  assert.equal(rc.state, 'crowded')
  assert.equal(rc.ready, false)
  assert.equal(hCrowded.stats().searchCount, 1)
  assert.equal(hCrowded.stats().fetchCount, 0)
})

test('incomplete desc+asc union refuses without exposing a ready look', async () => {
  // 120 items all with stackSize=1 cannot be split past a 50+50 keyset pair -> refuses cleanly
  const sameStack = Array.from({ length: 120 }, (_, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: 1,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h = simHarness({ items: sameStack })
  const res = await h.sync.look({ league: 'CoW' })
  assert.equal(res.ok, false)
  assert.equal(res.error, 'incomplete')
  const app = await h.sync.apply({ league: 'CoW' })
  assert.equal(app.ok, false)
})

test('incremental 10-min poll uses 1 search + 1 fetch when 0..9 stacks change (even with reused listing ID)', async () => {
  const clock = { t: 1700000000000 }
  const baseItems = Array.from({ length: 147 }, (_, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: 1 + (i % 40),
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h = simHarness({ items: baseItems, clock })
  assert.equal((await h.sync.look({ league: 'CoW' })).ready, true)
  await h.sync.apply({ league: 'CoW' })

  // 10 minutes later: item #1 keeps its SAME listing ID, stackSize changes 1 -> 99, indexed moves forward
  clock.t += 10 * 60_000
  const next = baseItems.map((it, idx) => (
    idx === 0
      ? rawItem(ID(1), { x: 1, stackSize: 99, indexed: '2026-12-23T20:10:00Z' })
      : it
  ))
  h.setStore(next)
  h.resetCounts()

  const r2 = await h.sync.look({ league: 'CoW' })
  assert.equal(r2.ok, true)
  assert.equal(r2.ready, true)
  assert.equal(r2.total, 147)
  assert.equal(h.stats().searchCount, 2, 'incremental poll costs 1 stackable search + 1 gem check')
  assert.equal(h.stats().fetchCount, 1, 'incremental poll must stop after batch 1 (1 fetch)')

  await h.sync.apply({ league: 'CoW' })
  const appliedRows = h.posted[1].body.rows
  assert.equal(appliedRows.length, 147)
  assert.equal(appliedRows.find((r) => r.x === 1).qty, 99)
})

test('stack deletion or tab made private triggers ID-set diff reusing cached rows (<=5 searches, 1 fetch)', async () => {
  const clock = { t: 1700000000000 }
  const baseItems = Array.from({ length: 147 }, (_, i) => rawItem(ID(i + 1), {
    stash: i < 44 ? 'Vault' : '23',
    x: i + 1,
    stackSize: 1 + (i % 40),
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h = simHarness({ items: baseItems, clock })
  await h.sync.look({ league: 'CoW' })
  await h.sync.apply({ league: 'CoW' })

  // 10 minutes later: tab '23' (103 items) is made private -> only 44 Vault items remain!
  clock.t += 10 * 60_000
  h.setStore(baseItems.slice(0, 44))
  h.resetCounts()

  const r2 = await h.sync.look({ league: 'CoW' })
  assert.equal(r2.ok, true)
  assert.equal(r2.ready, true)
  assert.equal(r2.total, 44)
  // Because 44 <= 50, Search 1 (indexed desc) ALREADY returned all 44 surviving IDs (+1 gem check)!
  assert.equal(h.stats().searchCount, 2)
  assert.equal(h.stats().fetchCount, 1, 'must reuse cached surviving rows without re-fetching all 5 batches')

  await h.sync.apply({ league: 'CoW' })
  assert.equal(h.posted[1].body.rows.length, 44)

  // Now test deletion that STILL leaves >100 items (147 -> 130): ID-diff runs keyset searches but still only 1 fetch!
  clock.t += 10 * 60_000
  const h2 = simHarness({ items: baseItems, clock })
  await h2.sync.look({ league: 'CoW' })
  await h2.sync.apply({ league: 'CoW' })
  clock.t += 10 * 60_000
  h2.setStore(baseItems.slice(0, 130))
  h2.resetCounts()

  const r3 = await h2.sync.look({ league: 'CoW' })
  assert.equal(r3.ok, true)
  assert.equal(r3.ready, true)
  assert.equal(r3.total, 130)
  assert.ok(h2.stats().searchCount <= 6, `expected <=6 searches for ID-diff + gem check, got ${h2.stats().searchCount}`)
  assert.equal(h2.stats().fetchCount, 1, 'ID-diff must reuse cached rows and cost only 1 prefix fetch')
  await h2.sync.apply({ league: 'CoW' })
  assert.equal(h2.posted[1].body.rows.length, 130)
})

test('apply({ reuse: true }) re-posts cached snapshot with 0 trade-site requests after custom tab edit', async () => {
  const clock = { t: 1700000000000 }
  const h = simHarness({ clock })
  await h.sync.look({ league: 'CoW' })
  await h.sync.apply({ league: 'CoW' })
  h.resetCounts()

  clock.t += 60_000
  const reapplied = await h.sync.apply({ league: 'CoW', reuse: true })
  assert.equal(reapplied.ok, true)
  assert.equal(h.stats().searchCount, 0)
  assert.equal(h.stats().fetchCount, 0)
  assert.equal(h.posted.length, 2)
  assert.equal(h.posted[0].body.reapply, false)
  assert.equal(h.posted[1].body.reapply, true)
  assert.equal(h.posted[1].body.rows.length, 42)
})

test('local budget refusals retry up to deadline; real 429 stops immediately and resumes from cursor with 0 new searches', async () => {
  let localRefusals = 2
  const hWait = simHarness({
    items: Array.from({ length: 15 }, (_, i) => rawItem(ID(i + 1), { x: i + 1, stackSize: i + 1 })),
    refuseBeforeAcquire: () => (localRefusals-- > 0 ? 1 : null),
  })
  const rw = await hWait.sync.look({ league: 'CoW' })
  assert.equal(rw.ok, true)
  assert.equal(rw.ready, true)
  assert.equal(hWait.stats().fetchCount, 2)

  let failOnce = true
  const h429 = simHarness({
    items: Array.from({ length: 25 }, (_, i) => rawItem(ID(i + 1), { x: i + 1, stackSize: i + 1 })),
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
  assert.equal(h429.stats().searchCount, 2, 'resume reuses kept stackable search and runs only the 1 gem companion search')
  assert.equal(h429.stats().fetchCount, 4, 'only the 2 remaining batches (10 + 5) were fetched')
})

test('401 clears shared account cache and returns auth; cancel aborts in-flight work', async () => {
  const hAuth = simHarness({ searchStatus: 401 })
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

test('edge boundary reuse avoids duplicate asc searches when >=50 single-stack items exist', async () => {
  // 50x1, 50x2, 50x(3..52) = 150 items: parent asc fills all 50 slots with qty=1 -> child [1, 3] must reuse asc!
  const qtys = [
    ...Array(50).fill(1),
    ...Array(50).fill(2),
    ...Array.from({ length: 50 }, (_, i) => 3 + i),
  ]
  const items = qtys.map((q, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: q,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h = simHarness({ items })
  const r = await h.sync.look({ league: 'CoW' })
  assert.equal(r.ok, true)
  assert.equal(r.count, 150)
  assert.ok(h.stats().searchCount <= 5, `expected <=5 searches with edge reuse + gem check, got ${h.stats().searchCount}`)
})

test('apply({ reuse: true }) does not expire an unconsumed apply({ reuse: false }) and 401 during prefix resets account', async () => {
  const clock = { t: 1700000000000 }
  const h = simHarness({ clock })
  await h.sync.look({ league: 'CoW' })
  // Concurrent custom-tab reapply runs before normal apply
  const reused = await h.sync.apply({ league: 'CoW', reuse: true })
  assert.equal(reused.ok, true)
  const normal = await h.sync.apply({ league: 'CoW', reuse: false })
  assert.equal(normal.ok, true, 'reuse apply must not consume completed entry needed by normal apply')

  // Next incremental poll gets 401 during prefix fetch -> must reset shared account resolver
  let fetch401 = false
  const hAuth = simHarness({
    clock,
    fetchStatusAt: () => (fetch401 ? 401 : 200),
  })
  await hAuth.sync.look({ league: 'CoW' })
  await hAuth.sync.apply({ league: 'CoW' })
  clock.t += 10 * 60_000
  fetch401 = true
  const r401 = await hAuth.sync.look({ league: 'CoW' })
  assert.equal(r401.ok, false)
  assert.equal(r401.error, 'auth')
  assert.equal(hAuth.account.resets, 1)
})

test('keyset pagination handles reuseDesc narrowed bounds, >50 identical stack sizes, and cancels chained full upgrades', async () => {
  // Exact distribution from final review: 50x10, 49x13, 52x15, 1x16, 50x20 = 202 items
  const qtys = [
    ...Array(50).fill(10),
    ...Array(49).fill(13),
    ...Array(52).fill(15),
    16,
    ...Array(50).fill(20),
  ]
  const items = qtys.map((q, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: q,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h = simHarness({ items })
  const r = await h.sync.look({ league: 'CoW' })
  assert.equal(r.ok, true)
  assert.equal(r.count, 202)
  assert.equal(r.total, 202)

  // Chained full upgrade must NOT start a second look after cancel()
  let releaseWait = () => {}
  let upgradeSearches = 0
  const hUp = makeCurrencyTabReader({
    request: async () => { upgradeSearches++; return { status: 200, headers: {}, body: JSON.stringify({ id: 's1', result: [], total: 0 }) } },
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
  const pInc = hUp.look({ league: 'CoW', full: false })
  const pFull = hUp.look({ league: 'CoW', full: true })
  await new Promise((r0) => { setTimeout(r0, 5) })
  hUp.cancel()
  releaseWait()
  const [rInc, rFull] = await Promise.all([pInc, pFull])
  assert.equal(rInc.error, 'cancelled')
  assert.equal(rFull.error, 'cancelled')
  assert.equal(upgradeSearches, 0)
})

test('telemetry log reports look mode (full/inc/del) and apply changed ids + hist flag', async () => {
  const logs = []
  const clock = { t: 1700000000000 }
  const items = [
    rawItem(ID(1), { x: 1, stackSize: 100, indexed: '2026-12-23T18:00:00Z' }),
    rawItem(ID(2), { x: 2, stackSize: 50, indexed: '2026-12-23T18:01:00Z' }),
  ]
  const h = simHarness({
    items,
    clock,
    log: (line) => logs.push(line),
    backendResp: {
      state: 'ok',
      tab: 'Vault',
      at: '2026-12-23T18:02:00Z',
      changed: { divine: 0, 'omen-of-whittling': 3 },
      previous: { divine: 50, 'omen-of-whittling': 2 },
      history: true,
    },
  })
  await h.sync.look({ league: 'CoW' })
  await h.sync.apply({ league: 'CoW' })
  assert.ok(logs.some((l) => /look status=200 total=2 rows=2 mode=full/.test(l)), `logs: ${logs.join('; ')}`)
  assert.ok(logs.some((l) => /apply state=ok changed=2 ids=divine,omen-of-whittling hist=1/.test(l)), `logs: ${logs.join('; ')}`)

  // Incremental unchanged poll logs mode=inc
  clock.t += 10 * 60_000
  await h.sync.look({ league: 'CoW' })
  assert.ok(logs.some((l) => /look status=200 total=2 rows=2 mode=inc/.test(l)), `logs: ${logs.join('; ')}`)

  // Deletion poll logs mode=del
  h.setStore([items[0]])
  clock.t += 10 * 60_000
  await h.sync.look({ league: 'CoW' })
  assert.ok(logs.some((l) => /look status=200 total=1 rows=1 mode=del/.test(l)), `logs: ${logs.join('; ')}`)
})

test('server-capped total=100 (even without inexact flag) never drops the middle stack_size band', async () => {
  // Exact live soak distribution: 46x1, 41x(2..7), 59x(8..5597) = 146 stacks.
  const qtys = [
    ...Array(46).fill(1),
    ...Array.from({ length: 41 }, (_, i) => 2 + (i % 6)),
    ...Array.from({ length: 59 }, (_, i) => 8 + i * 5),
  ]
  const items146 = qtys.map((q, i) => rawItem(ID(i + 1), {
    stash: i < 40 ? 'Vault' : '24',
    x: i + 1,
    stackSize: q,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const logs = []
  const clock = { t: 1700000000000 }
  const h = simHarness({ items: items146, clock, log: (l) => logs.push(l) })

  // Initial normal sync sees all 146 items
  const r1 = await h.sync.look({ league: 'CoW' })
  assert.equal(r1.ok, true)
  assert.equal(r1.total, 146)
  await h.sync.apply({ league: 'CoW' })

  // Next 10-min poll: GGG caps `total` at 100 WITHOUT setting `inexact: true`
  clock.t += 10 * 60_000
  h.setTotalCap(100, false)
  h.resetCounts()
  const r2 = await h.sync.look({ league: 'CoW' })
  assert.equal(r2.ok, true)
  assert.equal(r2.ready, true)
  assert.equal(r2.total, 146, 'must enumerate the 2..7 middle band instead of stopping at 50+50=100')
  assert.equal(r2.count, 146)
  assert.equal(h.stats().fetchCount, 1, 'reconcileDeleted must reuse all 146 cached rows (only 1 prefix fetch)')
  await h.sync.apply({ league: 'CoW' })
  assert.equal(h.posted[1].body.rows.length, 146)
  assert.ok(logs.some((l) => /look status=200 total=146 rows=146 mode=del apiTotal=100/.test(l)), `logs: ${logs.join('; ')}`)

  // Cold full sync while GGG caps total at 100 WITH inexact: true (including reused parent asc + 240-item 3-level nesting)
  const items240 = Array.from({ length: 240 }, (_, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: i < 50 ? 1 : 2 + Math.floor((i - 50) / 3),
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const hCold = simHarness({ items: items240, totalCap: 100, capInexact: true })
  const rCold = await hCold.sync.look({ league: 'CoW' })
  assert.equal(rCold.ok, true)
  assert.equal(rCold.total, 240)
  assert.equal(rCold.count, 240)

  // Genuinely 100 items (50x1 + 50x2) with totalCap=100 splits into [1,1] + [2,2] and succeeds cleanly
  const items100 = [...Array(50).fill(1), ...Array(50).fill(2)].map((q, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: q,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const h100 = simHarness({ items: items100, totalCap: 100, capInexact: false })
  const r100 = await h100.sync.look({ league: 'CoW' })
  assert.equal(r100.ok, true)
  assert.equal(r100.total, 100)

  // When inexact:true hides a simultaneous deletion+addition on a 100-item stash, incremental poll still reconciles
  const hInexact = simHarness({ items: items100, clock })
  await hInexact.sync.look({ league: 'CoW' })
  await hInexact.sync.apply({ league: 'CoW' })
  clock.t += 10 * 60_000
  hInexact.setStore([
    ...items100.slice(2),
    rawItem(ID(901), { x: 901, stackSize: 3, indexed: '2026-12-23T21:00:00Z' }),
    rawItem(ID(902), { x: 902, stackSize: 4, indexed: '2026-12-23T21:01:00Z' }),
  ])
  hInexact.setTotalCap(100, true)
  const rInexact = await hInexact.sync.look({ league: 'CoW' })
  assert.equal(rInexact.ok, true)
  assert.equal(rInexact.total, 100)
  await hInexact.sync.apply({ league: 'CoW' })
  const xs = new Set(hInexact.posted[1].body.rows.map((r) => r.x))
  assert.equal(xs.has(1), false, 'deleted item 1 must be removed')
  assert.equal(xs.has(901), true, 'added item 901 must be present')

  // > MAX_TAB_IDS (460 items) under totalCap=100 still aborts cleanly as crowded
  const items310 = Array.from({ length: MAX_TAB_IDS + 10 }, (_, i) => rawItem(ID(i + 1), {
    x: i + 1,
    stackSize: 1 + i,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 30_000).toISOString(),
  }))
  const hCrowd = simHarness({ items: items310, totalCap: 100, capInexact: true })
  const rCrowd = await hCrowd.sync.look({ league: 'CoW' })
  assert.equal(rCrowd.ok, true)
  assert.equal(rCrowd.ready, false)
  assert.equal(rCrowd.state, 'crowded')
})

test('companion support-gem pass syncs Lineage gems alongside stackables, handles gem-only stashes, and degrades safely > 100 gems', async () => {
  const clock = { t: 1700000000000 }
  const gemA = rawItem(ID(5001), {
    stash: 'Gems',
    x: 0,
    y: 0,
    typeLine: "Rakiata's Flow",
    baseType: "Rakiata's Flow",
    frameType: 4,
    stackSize: null,
    maxStackSize: null,
    support: true,
    indexed: '2026-12-23T20:00:00Z',
  })
  const gemB = rawItem(ID(5002), {
    stash: 'Gems',
    x: 1,
    y: 0,
    typeLine: "Uhtred's Constellation",
    baseType: "Uhtred's Constellation",
    frameType: 4,
    stackSize: null,
    maxStackSize: null,
    support: true,
    indexed: '2026-12-23T20:05:00Z',
  })
  const orb = rawItem(ID(1), { stash: 'Vault', x: 6, y: 0, stackSize: 50, indexed: '2026-12-23T19:50:00Z' })
  const uncut = rawItem(ID(2), {
    stash: 'Gems',
    x: 5,
    y: 0,
    typeLine: 'Uncut Skill Gem (Level 20)',
    baseType: 'Uncut Skill Gem (Level 20)',
    frameType: 5,
    stackSize: null,
    maxStackSize: null,
    indexed: '2026-12-23T19:55:00Z',
  })

  // 1. Combined stackables + Lineage gems + Uncut gem
  const h = simHarness({ items: [orb, uncut, gemA, gemB], clock })
  const r1 = await h.sync.look({ league: 'CoW' })
  assert.equal(r1.ok, true)
  assert.equal(r1.ready, true)
  assert.equal(r1.total, 4)
  await h.sync.apply({ league: 'CoW' })
  const bases1 = h.posted[0].body.rows.map((r) => r.base).sort()
  assert.deepEqual(bases1, ['Exalted Orb', "Rakiata's Flow", "Uhtred's Constellation", 'Uncut Skill Gem (Level 20)'])

  // 2. Unchanged incremental poll reuses cached gem rows with 0 gem fetches!
  clock.t += 10 * 60_000
  h.resetCounts()
  const r2 = await h.sync.look({ league: 'CoW' })
  assert.equal(r2.ok, true)
  assert.equal(r2.total, 4)
  assert.equal(h.stats().fetchCount, 1, 'only stackable prefix fetch; 0 fetches for unchanged gems')

  // 3. Removing one Lineage gem drops it cleanly on next poll
  clock.t += 10 * 60_000
  h.setStore([orb, uncut, gemA])
  const r3 = await h.sync.look({ league: 'CoW' })
  assert.equal(r3.ok, true)
  assert.equal(r3.total, 3)
  await h.sync.apply({ league: 'CoW' })
  const bases3 = h.posted[1].body.rows.map((r) => r.base).sort()
  assert.deepEqual(bases3, ['Exalted Orb', "Rakiata's Flow", 'Uncut Skill Gem (Level 20)'])

  // 4. Stash with ONLY Lineage gems (0 stackables) still returns ready (not none!)
  const hGemOnly = simHarness({ items: [gemA], clock })
  const rGemOnly = await hGemOnly.sync.look({ league: 'CoW' })
  assert.equal(rGemOnly.ok, true)
  assert.equal(rGemOnly.ready, true)
  assert.equal(rGemOnly.total, 1)

  // 5. >100 unpriced support gems sets gems_truncated=true without breaking stackable sync or wiping gem cache
  const manyGems = Array.from({ length: 105 }, (_, i) => rawItem(ID(6000 + i), {
    stash: 'GemDump',
    x: i % 12,
    y: Math.floor(i / 12),
    typeLine: 'Heightened Curse',
    baseType: 'Heightened Curse',
    frameType: 4,
    stackSize: null,
    maxStackSize: null,
    support: true,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 1000).toISOString(),
  }))
  const logs = []
  const hMany = simHarness({ items: [orb, ...manyGems], clock, log: (l) => logs.push(l) })
  const rMany = await hMany.sync.look({ league: 'CoW' })
  assert.equal(rMany.ok, true)
  assert.equal(rMany.ready, true)
  assert.equal(rMany.total, 1)
  await hMany.sync.apply({ league: 'CoW' })
  assert.equal(hMany.posted[0].body.gems_truncated, true, 'crowded gem pass must signal gems_truncated to preserve synced gems')
  assert.ok(logs.some((l) => /gems-crowded=105/.test(l)), `expected gems-crowded log, got: ${logs.join('; ')}`)

  // 6. Gem-only stash with >100 support gems returns state='crowded' (NOT 'none'!)
  const hGemOnlyCrowded = simHarness({ items: manyGems, clock })
  const rGemCrowd = await hGemOnlyCrowded.sync.look({ league: 'CoW' })
  assert.equal(rGemCrowd.ok, true)
  assert.equal(rGemCrowd.ready, false)
  assert.equal(rGemCrowd.state, 'crowded')

  // 7. Server-capped total=100 (disjoint 50+50) on 120 support gems detects truncation instead of dropping middle 20
  const gems120 = Array.from({ length: 120 }, (_, i) => rawItem(ID(7000 + i), {
    stash: 'GemDump',
    x: i % 12,
    y: Math.floor(i / 12),
    typeLine: "Rakiata's Flow",
    baseType: "Rakiata's Flow",
    frameType: 4,
    stackSize: null,
    maxStackSize: null,
    support: true,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 1000).toISOString(),
  }))
  const hGemCap = simHarness({ items: [orb, ...gems120], totalCap: 100, capInexact: false, clock })
  const rGemCap = await hGemCap.sync.look({ league: 'CoW' })
  assert.equal(rGemCap.ok, true)
  await hGemCap.sync.apply({ league: 'CoW' })
  assert.equal(hGemCap.posted[0].body.gems_truncated, true, 'disjoint 50+50 at total=100 must signal gems_truncated')

  // 8. Incremental poll with 60 unchanged support gems skips asc search (only 2 searches total: 1 stack + 1 gem desc)
  const gems60 = gems120.slice(0, 60)
  const h60 = simHarness({ items: [orb, ...gems60], clock })
  assert.equal((await h60.sync.look({ league: 'CoW' })).total, 61)
  await h60.sync.apply({ league: 'CoW' })
  clock.t += 10 * 60_000
  h60.resetCounts()
  const r60Inc = await h60.sync.look({ league: 'CoW' })
  assert.equal(r60Inc.ok, true)
  assert.equal(r60Inc.total, 61)
  assert.equal(h60.stats().searchCount, 2, 'unchanged 60-gem poll must skip asc gem search')
  assert.equal(h60.stats().fetchCount, 1, 'unchanged 60-gem poll must spend 0 gem fetches')

  // 9. After FULL_SYNC_MS (3h), cached gem rows expire and re-fetch (picking up a renamed stash tab)
  clock.t += 3 * 60 * 60_000 + 1000
  const renamedGem = rawItem(ID(7000), {
    stash: 'RenamedGems',
    x: 0,
    y: 0,
    typeLine: "Rakiata's Flow",
    baseType: "Rakiata's Flow",
    frameType: 4,
    stackSize: null,
    maxStackSize: null,
    support: true,
    indexed: '2026-12-23T18:00:00Z',
  })
  h60.setStore([orb, renamedGem, ...gems60.slice(1)])
  const r60Full = await h60.sync.look({ league: 'CoW' })
  assert.equal(r60Full.ok, true)
  await h60.sync.apply({ league: 'CoW' })
  assert.ok(h60.posted[1].body.rows.some((r) => r.stash === 'RenamedGems'), '3h full refresh must re-fetch gem rows')
})

test('stack_size=1 > 100 splits cleanly by category and Uncut Gem term, and supportGemQuery isolates Lineage gems via lvl>=60', async () => {
  const clock = { t: 1700000000000 }
  // 1. Live-stash shape: 38 stack-1 currencies + 95 Uncut Gems = 133 stack-1 items + 5 regular lvl-1 support gems + 4 Lineage lvl-65 gems
  const stack1Cur = Array.from({ length: 38 }, (_, i) => rawItem(ID(100 + i), {
    stash: 'Vault', x: i, y: 0, stackSize: 1, maxStackSize: 20, typeLine: `Orb ${i}`, baseType: `Orb ${i}`,
    indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 1000).toISOString(),
  }))
  const uncut95 = Array.from({ length: 95 }, (_, i) => {
    const kind = i < 52 ? 'Uncut Skill Gem (Level 18)' : i < 65 ? 'Uncut Spirit Gem (Level 18)' : 'Uncut Support Gem (Level 5)'
    return rawItem(ID(300 + i), {
      stash: 'Skill Gems', x: i, y: 0, frameType: 5, stackSize: null, maxStackSize: null, typeLine: kind, baseType: kind,
      indexed: new Date(Date.parse('2026-12-23T19:00:00Z') + i * 1000).toISOString(),
    })
  })
  const regularSup = Array.from({ length: 120 }, (_, i) => rawItem(ID(500 + i), {
    stash: 'Skill Gems', x: i % 12, y: Math.floor(i / 12), frameType: 4, stackSize: null, maxStackSize: null,
    typeLine: `Embitter ${i}`, baseType: `Embitter ${i}`, support: true, reqLvl: 1,
  }))
  const lineage4 = Array.from({ length: 4 }, (_, i) => rawItem(ID(700 + i), {
    stash: 'Skill Gems', x: i, y: 1, frameType: 4, stackSize: null, maxStackSize: null,
    typeLine: "Daresso's Passion", baseType: "Daresso's Passion", support: true, reqLvl: 65,
  }))

  const hLive = simHarness({ items: [...stack1Cur, ...uncut95, ...regularSup, ...lineage4], clock })
  const res = await hLive.sync.look({ league: 'CoW' })
  assert.equal(res.ok, true)
  assert.equal(res.ready, true)
  assert.equal(res.total, 38 + 95 + 4, 'must capture all 133 stack-1 items + 4 Lineage gems while ignoring 120 regular support gems')
  await hLive.sync.apply({ league: 'CoW' })
  assert.equal(hLive.posted[0].body.gems_truncated, false)
  assert.equal(supportGemQuery('Exile#1234').query.filters.req_filters.filters.lvl.min, 60)

  // 1b. Skewed 256-item stash (133 at stack=1 + 123 at stacks 2..117) peels stack=1 directly instead of bisecting 6x
  const stack2To117 = Array.from({ length: 123 }, (_, i) => rawItem(ID(1500 + i), {
    stash: 'Vault', x: i % 24, y: Math.floor(i / 24), stackSize: 2 + (i % 116), maxStackSize: 20,
    typeLine: `Orb ${i}`, baseType: `Orb ${i}`,
    indexed: new Date(Date.parse('2026-12-23T17:00:00Z') + i * 1000).toISOString(),
  }))
  const hSkew = simHarness({ items: [...stack1Cur, ...uncut95, ...stack2To117, ...lineage4], clock })
  const rSkew = await hSkew.sync.look({ league: 'CoW' })
  assert.equal(rSkew.ok, true)
  assert.equal(rSkew.total, 260)
  assert.ok(hSkew.stats().searchCount <= 11, `peeling stack=1 must avoid binary bisection chain (got ${hSkew.stats().searchCount} searches)`)

  // 2. >100 Uncut Gems in category:gem (70 Skill + 30 Spirit + 40 Support = 140) splits by Uncut Gem term
  const uncut140 = [
    ...Array.from({ length: 70 }, (_, i) => rawItem(ID(1000 + i), {
      stash: 'Skill Gems', x: i, y: 0, frameType: 5, stackSize: null, maxStackSize: null,
      typeLine: 'Uncut Skill Gem (Level 19)', baseType: 'Uncut Skill Gem (Level 19)',
      indexed: new Date(Date.parse('2026-12-23T18:00:00Z') + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 30 }, (_, i) => rawItem(ID(1100 + i), {
      stash: 'Skill Gems', x: i, y: 1, frameType: 5, stackSize: null, maxStackSize: null,
      typeLine: 'Uncut Spirit Gem (Level 19)', baseType: 'Uncut Spirit Gem (Level 19)',
      indexed: new Date(Date.parse('2026-12-23T19:00:00Z') + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 40 }, (_, i) => rawItem(ID(1200 + i), {
      stash: 'Skill Gems', x: i, y: 2, frameType: 5, stackSize: null, maxStackSize: null,
      typeLine: 'Uncut Support Gem (Level 5)', baseType: 'Uncut Support Gem (Level 5)',
      indexed: new Date(Date.parse('2026-12-23T20:00:00Z') + i * 1000).toISOString(),
    })),
  ]
  const h140 = simHarness({ items: [...stack1Cur.slice(0, 10), ...uncut140], clock })
  const r140 = await h140.sync.look({ league: 'CoW' })
  assert.equal(r140.ok, true)
  assert.equal(r140.total, 150, '10 stack-1 currencies + 140 Uncut Gems must enumerate cleanly via term split')
})

test('Fable #2/#3/#4: bad 200 search fails incomplete, tied gem pages mark gems_truncated, and gem errors degrade gracefully', async () => {
  const clock = { t: 1700000000000 }
  const orb = rawItem(ID(1), { stash: 'Vault', x: 1, y: 0, stackSize: 10, typeLine: 'Divine Orb', baseType: 'Divine Orb' })
  const lineage = rawItem(ID(2), {
    stash: 'Skill Gems', x: 0, y: 0, frameType: 4, stackSize: null, maxStackSize: null,
    typeLine: "Rakiata's Flow", baseType: "Rakiata's Flow", support: true,
  })

  // Fable #2: malformed 200 ({} with total=0 and missing id) on stack search returns INCOMPLETE (never state='none')
  const hBadStack = makeCurrencyTabReader({
    request: async () => ({ status: 200, headers: {}, body: '{}' }),
    budget: { acquire: async () => {}, observe: () => Promise.resolve() },
    account: { resolve: async () => ({ ok: true, account: 'Exile#1234' }), reset() {} },
    backendUrl: () => 'http://127.0.0.1:8210',
    postBackend: async () => ({}),
    wait: async () => {},
    ready: async () => 'ok',
  })
  const rBad = await hBadStack.look({ league: 'CoW' })
  assert.equal(rBad.ok, false)
  assert.equal(rBad.error, 'incomplete')

  // Fable #4 (also covers malformed 200 on gem search): gem error degrades gracefully, landing stackables with gems_truncated=true
  let reqN = 0
  const logs = []
  const posted = []
  const hDeg = makeCurrencyTabReader({
    request: async (req) => {
      reqN++
      if (req.method === 'POST' && req.body?.query?.filters?.type_filters?.filters?.category?.option === 'gem.supportgem') {
        return { status: 500, headers: {}, body: '' }
      }
      if (req.method === 'POST') {
        return { status: 200, headers: { date: 'Wed, 23 Dec 2026 22:14:00 GMT' }, body: JSON.stringify({ id: `s_${reqN}`, result: [orb.id], total: 1 }) }
      }
      return { status: 200, headers: { date: 'Wed, 23 Dec 2026 22:14:05 GMT' }, body: JSON.stringify({ result: [orb] }) }
    },
    budget: { acquire: async () => {}, observe: () => Promise.resolve() },
    account: { resolve: async () => ({ ok: true, account: 'Exile#1234' }), reset() {} },
    backendUrl: () => 'http://127.0.0.1:8210',
    postBackend: async (_u, body) => { posted.push(body); return { state: 'ok', tab: 'Vault', tabs: ['Vault'], at: '2026-12-23T22:15:00Z', changed: {}, previous: {} } },
    wait: async () => {},
    ready: async () => 'ok',
    log: (l) => logs.push(l),
  })
  const rDeg = await hDeg.look({ league: 'CoW' })
  assert.equal(rDeg.ok, true)
  assert.equal(rDeg.ready, true)
  assert.equal(rDeg.total, 1)
  await hDeg.apply({ league: 'CoW' })
  assert.equal(posted[0].gems_truncated, true, 'gem HTTP 500 must land stackables with gems_truncated=true')
  assert.ok(logs.some((l) => /gem-degraded/.test(l)), `expected gem-degraded log, got: ${logs.join('; ')}`)

  // Fable #3: 80 gems sharing one indexed timestamp where desc and asc return the same 50 IDs marks gems_truncated=true
  const tied80 = Array.from({ length: 80 }, (_, i) => rawItem(ID(8000 + i), {
    stash: 'Skill Gems', x: i % 12, y: Math.floor(i / 12), frameType: 4, stackSize: null, maxStackSize: null,
    typeLine: "Rakiata's Flow", baseType: "Rakiata's Flow", support: true,
    indexed: '2026-12-23T18:00:00Z',
  }))
  const hTied = simHarness({ items: [orb, ...tied80], clock })
  const rTied = await hTied.sync.look({ league: 'CoW' })
  assert.equal(rTied.ok, true)
  await hTied.sync.apply({ league: 'CoW' })
  assert.equal(hTied.posted[0].body.gems_truncated, true, '50 unique < 80 total on tied gem pages must signal gems_truncated=true')

  // Gem-only account reuses cached gem rows on subsequent poll (0 gem fetches)
  const hGemOnly = simHarness({ items: [lineage], clock })
  assert.equal((await hGemOnly.sync.look({ league: 'CoW' })).total, 1)
  await hGemOnly.sync.apply({ league: 'CoW' })
  clock.t += 10 * 60_000
  hGemOnly.resetCounts()
  const rGem2 = await hGemOnly.sync.look({ league: 'CoW' })
  assert.equal(rGem2.ok, true)
  assert.equal(rGem2.total, 1)
  assert.equal(hGemOnly.stats().fetchCount, 0, 'unchanged gem-only poll must spend 0 gem fetches')
})

test('stack_size=1 > 100 in map splits into Ange map subcategories while skipping waystones/tablets', async () => {
  const clock = { t: 1700000000000 }
  const t0 = Date.parse('2026-12-23T20:00:00Z')
  const items = [
    ...Array.from({ length: 70 }, (_, i) => rawItem(ID(10000 + i), {
      stash: '24', x: i % 12, y: 2, frameType: 0, ilvl: 0, stackSize: null, maxStackSize: null,
      category: 'map.fragment', typeLine: 'Breachlord Sac', baseType: 'Breachlord Sac',
      indexed: new Date(t0 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 60 }, (_, i) => rawItem(ID(10100 + i), {
      stash: '24', x: i % 12, y: 1, frameType: 0, ilvl: 0, stackSize: 1, maxStackSize: 1,
      category: 'map.bosskey', typeLine: 'Head of the King', baseType: 'Head of the King',
      indexed: new Date(t0 + 100_000 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 20 }, (_, i) => rawItem(ID(10200 + i), {
      stash: '24', x: i % 12, y: 0, frameType: 0, ilvl: 0, stackSize: 1, maxStackSize: 1,
      category: 'map.breachstone', typeLine: 'Breachstone', baseType: 'Breachstone',
      indexed: new Date(t0 + 200_000 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 25 }, (_, i) => rawItem(ID(10300 + i), {
      stash: 'Maps', x: i % 12, y: 0, frameType: 0, ilvl: 79, stackSize: 1, maxStackSize: null,
      category: 'map.waystone', typeLine: 'Waystone (Tier 15)', baseType: 'Waystone (Tier 15)',
      indexed: new Date(t0 + 300_000 + i * 1000).toISOString(),
    })),
  ]
  const h = simHarness({ items, clock })
  const res = await h.sync.look({ league: 'CoW' })
  assert.equal(res.ok, true)
  assert.equal(res.ready, true)
  assert.equal(res.count, 150, 'must enumerate all 150 Ange map items (70 fragments + 60 bosskeys + 20 breachstones)')
  await h.sync.apply({ league: 'CoW' })
  assert.equal(h.posted[0].body.rows.length, 150)
  assert.ok(h.posted[0].body.rows.every((r) => r.base !== 'Waystone (Tier 15)'))
})

test('stack_size=1 > 100 within one Uncut Gem term bisects cleanly by gem_level', async () => {
  const clock = { t: 1700000000000 }
  const t0 = Date.parse('2026-12-23T20:00:00Z')
  const items = [
    ...Array.from({ length: 70 }, (_, i) => rawItem(ID(11000 + i), {
      stash: 'Skill Gems', x: i % 24, y: 0, frameType: 5, stackSize: null, maxStackSize: null,
      category: 'gem', gemLevel: 18, typeLine: 'Uncut Skill Gem (Level 18)', baseType: 'Uncut Skill Gem (Level 18)',
      indexed: new Date(t0 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 60 }, (_, i) => rawItem(ID(11100 + i), {
      stash: 'Skill Gems', x: i % 24, y: 1, frameType: 5, stackSize: null, maxStackSize: null,
      category: 'gem', gemLevel: 19, typeLine: 'Uncut Skill Gem (Level 19)', baseType: 'Uncut Skill Gem (Level 19)',
      indexed: new Date(t0 + 100_000 + i * 1000).toISOString(),
    })),
  ]
  const h = simHarness({ items, clock })
  const res = await h.sync.look({ league: 'CoW' })
  assert.equal(res.ok, true)
  assert.equal(res.ready, true)
  assert.equal(res.total, 130, '130 Uncut Skill Gems across levels 18-19 must bisect cleanly via gem_level')
})

test('stack_size=1 > 100 in currency peels via indexed windows and fails closed when inseparable', async () => {
  const clock = { t: 1700000000000 }
  const simNow = Date.parse('2026-12-23T22:14:00Z')
  // (a) 135 stack-1 currencies deposited across 4 time bands (30 within 30m, 35 at 6h, 35 at 2d, 35 at 10d)
  const bands = [
    { count: 30, ageMs: 20 * 60_000 },
    { count: 35, ageMs: 6 * 3600_000 },
    { count: 35, ageMs: 2 * 24 * 3600_000 },
    { count: 35, ageMs: 10 * 24 * 3600_000 },
  ]
  let idx = 0
  const spreadItems = bands.flatMap(({ count, ageMs }) => Array.from({ length: count }, (_, j) => rawItem(ID(12000 + idx++), {
    stash: 'Vault', x: idx % 24, y: 0, frameType: 5, stackSize: 1, maxStackSize: 20,
    category: 'currency', typeLine: `Orb ${idx}`, baseType: `Orb ${idx}`,
    indexed: new Date(simNow - ageMs - j * 1000).toISOString(),
  })))
  const hSpread = simHarness({ items: spreadItems, clock })
  const rSpread = await hSpread.sync.look({ league: 'CoW' })
  assert.equal(rSpread.ok, true, 'indexed window peeling must recover all 135 multi-session stack-1 currencies')
  assert.equal(rSpread.ready, true)
  assert.equal(rSpread.total, 135)

  // (b) 120 stack-1 currencies ALL dumped in the last 10 minutes cannot be split by indexed windows -> fail closed!
  const burstItems = Array.from({ length: 120 }, (_, i) => rawItem(ID(12500 + i), {
    stash: 'Vault', x: i % 24, y: 0, frameType: 5, stackSize: 1, maxStackSize: 20,
    category: 'currency', typeLine: `Burst Orb ${i}`, baseType: `Burst Orb ${i}`,
    indexed: new Date(simNow - 5 * 60_000 - i * 1000).toISOString(),
  }))
  const hBurst = simHarness({ items: burstItems, clock })
  const rBurst = await hBurst.sync.look({ league: 'CoW' })
  assert.equal(rBurst.ok, false, 'inseparable >100 same-hour currency pile must fail closed, never truncate')
  assert.equal(rBurst.error, 'incomplete')
})

test('Lineage Support Gems > 100 split by str/dex/int attributes, deduplicate dual-attr, and fail safe on attr-less gems', async () => {
  const clock = { t: 1700000000000 }
  const t0 = Date.parse('2026-12-23T18:00:00Z')
  const orb = rawItem(ID(1), { stash: 'Vault', x: 1, y: 0, stackSize: 10, typeLine: 'Divine Orb', baseType: 'Divine Orb' })
  const mkGem = (id, name, reqAttrs, i) => rawItem(ID(id), {
    stash: 'Skill Gems', x: i % 12, y: Math.floor(i / 12), frameType: 4,
    stackSize: null, maxStackSize: null, support: true, reqLvl: 65, reqAttrs,
    typeLine: name, baseType: name, indexed: new Date(t0 + i * 1000).toISOString(),
  })

  // (a) 50 str + 45 dex + 30 int + 5 dual (str+dex) = 130 unique Lineage gems > 100 -> all 130 synced cleanly!
  const gems130 = [
    ...Array.from({ length: 50 }, (_, i) => mkGem(13000 + i, "Atalui's Bloodletting", { str: 100 }, i)),
    ...Array.from({ length: 45 }, (_, i) => mkGem(13100 + i, "Rakiata's Flow", { dex: 100 }, 50 + i)),
    ...Array.from({ length: 30 }, (_, i) => mkGem(13200 + i, "Dialla's Desire", { int: 100 }, 95 + i)),
    ...Array.from({ length: 5 }, (_, i) => mkGem(13300 + i, "Vorana's Siege", { str: 50, dex: 50 }, 125 + i)),
  ]
  const h130 = simHarness({ items: [orb, ...gems130], clock })
  const r130 = await h130.sync.look({ league: 'CoW' })
  assert.equal(r130.ok, true)
  assert.equal(r130.ready, true)
  assert.equal(r130.total, 131, '1 orb + 130 deduplicated Lineage gems must all sync via str/dex/int split')
  await h130.sync.apply({ league: 'CoW' })
  assert.equal(h130.posted[0].body.gems_truncated, false)

  // (b) 100 str gems + 5 attr-less gems = 105 total: str/dex/int yields only 100 < 105 -> must fail safe with gems_truncated=true!
  const gemsWithAttrless = [
    ...Array.from({ length: 100 }, (_, i) => mkGem(13400 + i, "Atalui's Bloodletting", { str: 100 }, i)),
    ...Array.from({ length: 5 }, (_, i) => mkGem(13500 + i, 'Mystery Support', {}, 100 + i)),
  ]
  const hSafe = simHarness({ items: [orb, ...gemsWithAttrless], clock })
  const rSafe = await hSafe.sync.look({ league: 'CoW' })
  assert.equal(rSafe.ok, true)
  await hSafe.sync.apply({ league: 'CoW' })
  assert.equal(hSafe.posted[0].body.gems_truncated, true, 'missing attr-less gems (100 < 105) must trigger gems_truncated=true')

  // (c) Incremental unchanged poll with 130 cached Lineage gems reuses cache in <=2 searches (0 attr searches)
  clock.t += 10 * 60_000
  h130.resetCounts()
  const r130Inc = await h130.sync.look({ league: 'CoW' })
  assert.equal(r130Inc.ok, true)
  assert.equal(r130Inc.total, 131)
  assert.equal(h130.stats().searchCount, 2, 'unchanged 130-gem poll must skip str/dex/int split via mid-range cache reuse')

  // (d) Server-capped total=100 on 115 Lineage gems (60 str + 45 dex + 10 attr-less) must fail safe with gems_truncated=true
  const gems115 = [
    ...Array.from({ length: 60 }, (_, i) => mkGem(13600 + i, "Atalui's Bloodletting", { str: 100 }, i)),
    ...Array.from({ length: 45 }, (_, i) => mkGem(13700 + i, "Rakiata's Flow", { dex: 100 }, 60 + i)),
    ...Array.from({ length: 10 }, (_, i) => mkGem(13800 + i, 'Mystery Support', {}, 105 + i)),
  ]
  const hCapGem = simHarness({ items: [orb, ...gems115], totalCap: 100, capInexact: false, clock })
  const rCapGem = await hCapGem.sync.look({ league: 'CoW' })
  assert.equal(rCapGem.ok, true)
  await hCapGem.sync.apply({ league: 'CoW' })
  assert.equal(hCapGem.posted[0].body.gems_truncated, true, 'server-capped total=100 must not claim completeness when attr-less gems could be missing')
})

test('review regressions: capped total=100 peels indexed windows, middle-timestamp waystones stay lossless, and L19-20 gems reuse desc', async () => {
  const clock = { t: 1700000000000 }
  const simNow = Date.parse('2026-12-23T22:14:00Z')

  // 1. Server-capped total=100 (inexact:false) on 135 multi-session stack-1 currencies MUST still peel indexed windows -> all 135!
  const bands = [
    { count: 30, ageMs: 20 * 60_000 },
    { count: 35, ageMs: 6 * 3600_000 },
    { count: 35, ageMs: 2 * 24 * 3600_000 },
    { count: 35, ageMs: 10 * 24 * 3600_000 },
  ]
  let idx = 0
  const spread135 = bands.flatMap(({ count, ageMs }) => Array.from({ length: count }, (_, j) => rawItem(ID(14000 + idx++), {
    stash: 'Vault', x: idx % 24, y: 0, frameType: 5, stackSize: 1, maxStackSize: 20,
    category: 'currency', typeLine: `Orb ${idx}`, baseType: `Orb ${idx}`,
    indexed: new Date(simNow - ageMs - j * 1000).toISOString(),
  })))
  const hCapCur = simHarness({ items: spread135, totalCap: 100, capInexact: false, clock })
  const rCapCur = await hCapCur.sync.look({ league: 'CoW' })
  assert.equal(rCapCur.ok, true)
  assert.equal(rCapCur.total, 135, 'server-capped total=100 on >100 leaf bucket must still peel indexed windows and recover all 135')

  // 2. Middle-timestamp waystones inside >100 stack-1 map bucket must not leave cur.ids < cur.total (INCOMPLETE)
  const t0 = Date.parse('2026-12-23T20:00:00Z')
  const midMapItems = [
    ...Array.from({ length: 60 }, (_, i) => rawItem(ID(14200 + i), {
      stash: '24', x: i % 12, y: 2, frameType: 0, ilvl: 0, stackSize: null, maxStackSize: null,
      category: 'map.fragment', typeLine: 'Breachlord Sac', baseType: 'Breachlord Sac',
      indexed: new Date(t0 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 25 }, (_, i) => rawItem(ID(14300 + i), {
      stash: 'Maps', x: i % 12, y: 0, frameType: 0, ilvl: 79, stackSize: 1, maxStackSize: null,
      category: 'map.waystone', typeLine: 'Waystone (Tier 15)', baseType: 'Waystone (Tier 15)',
      indexed: new Date(t0 + 100_000 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 60 }, (_, i) => rawItem(ID(14400 + i), {
      stash: '24', x: i % 12, y: 1, frameType: 0, ilvl: 0, stackSize: 1, maxStackSize: 1,
      category: 'map.bosskey', typeLine: 'Head of the King', baseType: 'Head of the King',
      indexed: new Date(t0 + 200_000 + i * 1000).toISOString(),
    })),
  ]
  const hMidMap = simHarness({ items: midMapItems, clock })
  const rMidMap = await hMidMap.sync.look({ league: 'CoW' })
  assert.equal(rMidMap.ok, true, 'middle-timestamp waystones in >100 map bucket must not cause INCOMPLETE')
  assert.equal(rMidMap.count, 120)

  // 3. Endgame 140 Uncut Skill Gems at Levels 19-20 (70+70) + 1 currency stack stays well within MAX_SEARCH_CALLS
  const gem140 = [
    rawItem(ID(14500), { stash: 'Vault', x: 0, y: 0, stackSize: 50, typeLine: 'Exalted Orb', baseType: 'Exalted Orb' }),
    ...Array.from({ length: 70 }, (_, i) => rawItem(ID(14600 + i), {
      stash: 'Skill Gems', x: i % 24, y: 0, frameType: 5, stackSize: null, maxStackSize: null,
      category: 'gem', gemLevel: 19, typeLine: 'Uncut Skill Gem (Level 19)', baseType: 'Uncut Skill Gem (Level 19)',
      indexed: new Date(t0 + i * 1000).toISOString(),
    })),
    ...Array.from({ length: 70 }, (_, i) => rawItem(ID(14700 + i), {
      stash: 'Skill Gems', x: i % 24, y: 1, frameType: 5, stackSize: null, maxStackSize: null,
      category: 'gem', gemLevel: 20, typeLine: 'Uncut Skill Gem (Level 20)', baseType: 'Uncut Skill Gem (Level 20)',
      indexed: new Date(t0 + 100_000 + i * 1000).toISOString(),
    })),
  ]
  const hGem140 = simHarness({ items: gem140, clock })
  const rGem140 = await hGem140.sync.look({ league: 'CoW' })
  assert.equal(rGem140.ok, true)
  assert.equal(rGem140.total, 141)
  assert.ok(hGem140.stats().searchCount <= 16, `expected <=16 searches with desc reuse & rootTotalReached, got ${hGem140.stats().searchCount}`)

  // 4. Timestamp-tied >50 items under server-capped total=100 where pDesc & pAsc overlap with <100 unique IDs
  //    MUST fail closed (INCOMPLETE), NOT silently drop items via peelCappedWindows early return!
  const tiedSameTime = [
    ...Array.from({ length: 10 }, (_, i) => rawItem(ID(15000 + i), {
      stash: 'Vault', x: i, y: 0, frameType: 5, stackSize: 2, maxStackSize: 20,
      category: 'currency', typeLine: `Pair ${i}`, baseType: `Pair ${i}`,
      indexed: new Date(simNow - 10_000 - i * 1000).toISOString(),
    })),
    ...Array.from({ length: 60 }, (_, i) => rawItem(ID(15100 + i), {
      stash: 'Vault', x: i % 24, y: 1, frameType: 5, stackSize: 1, maxStackSize: 20,
      category: 'currency', typeLine: `TiedA ${i}`, baseType: `TiedA ${i}`,
      indexed: new Date(simNow - 60_000).toISOString(),
    })),
    ...Array.from({ length: 45 }, (_, i) => rawItem(ID(15200 + i), {
      stash: 'Vault', x: i % 24, y: 2, frameType: 5, stackSize: 1, maxStackSize: 20,
      category: 'currency', typeLine: `TiedB ${i}`, baseType: `TiedB ${i}`,
      indexed: new Date(simNow - 120_000).toISOString(),
    })),
  ]
  const hTied = simHarness({ items: tiedSameTime, totalCap: 100, capInexact: false, clock })
  const rTied = await hTied.sync.look({ league: 'CoW' })
  assert.equal(rTied.ok, false, 'overlapping pDesc/pAsc under capped total=100 with missing tied items must fail closed')
  assert.equal(rTied.error, 'incomplete')

  // 5. Mid-scan gem growth where pAsc reports >100 with inexact:true must NOT trust fetchSupportGemsByAttr
  const attrGems = [
    rawItem(ID(15300), { stash: 'Vault', x: 0, y: 0, stackSize: 10, typeLine: 'Exalted Orb', baseType: 'Exalted Orb' }),
    ...Array.from({ length: 60 }, (_, i) => rawItem(ID(15400 + i), {
      stash: 'Gems', x: i % 12, y: Math.floor(i / 12), frameType: 4, support: true, reqLvl: 65,
      stackSize: null, maxStackSize: null, category: 'gem.supportgem',
      typeLine: `StrGem ${i}`, baseType: `StrGem ${i}`, reqAttrs: { str: 100 },
      indexed: new Date(simNow - 60_000 - i * 1000).toISOString(),
    })),
    ...Array.from({ length: 50 }, (_, i) => rawItem(ID(15500 + i), {
      stash: 'Gems', x: i % 12, y: 5 + Math.floor(i / 12), frameType: 4, support: true, reqLvl: 65,
      stackSize: null, maxStackSize: null, category: 'gem.supportgem',
      typeLine: `NoAttrGem ${i}`, baseType: `NoAttrGem ${i}`, reqAttrs: {},
      indexed: new Date(simNow - 300_000 - i * 1000).toISOString(),
    })),
  ]
  let gemSearchCalls = 0
  const hInexactAsc = simHarness({
    items: attrGems,
    clock,
    onSearchResponse: (payload, body) => {
      if (body?.query?.filters?.type_filters?.filters?.category?.option === 'gem.supportgem' && !body?.query?.filters?.req_filters?.filters?.str) {
        gemSearchCalls++
        if (gemSearchCalls === 1) {
          payload.total = 80
          payload.inexact = false
        } else if (gemSearchCalls === 2) {
          payload.total = 105
          payload.inexact = true
        }
      }
    },
  })
  const rInexactAsc = await hInexactAsc.sync.look({ league: 'CoW' })
  assert.equal(rInexactAsc.ok, true)
  const applyInexact = await hInexactAsc.sync.apply({ league: 'CoW' })
  assert.equal(applyInexact.ok, true)
  assert.equal(hInexactAsc.posted.at(-1).body.gems_truncated, true, 'inexact pAsc > 100 must degrade to gems_truncated instead of trusting attr split')
})
