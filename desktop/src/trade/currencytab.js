// Stash -> public specialty + custom tab auto-sync: reads the player's public unpriced stackable
// listings through their logged-in session under the shared rate budget at spare: 0.7 (leaving >=1
// slot free for live search on every window), uses stack_size keyset pagination (50-id PoE2 cap)
// with incremental indexed-desc delta polling and deletion ID-diff reuse, keeps complete sanitized
// rows in main memory, and posts them loopback to POST /api/capital/tab inside StashView's short
// apply critical section.
'use strict'
const { backendFetch } = require('../local-backend.js')
const { budgeted } = require('./budget.js')
const {
  defaultWait,
  CANCELLED,
  LISTING_ID,
  SEARCH_ID,
  SEARCH_POLICY,
  FETCH_POLICY,
} = require('./listings.js')
const { TRADE_BASE, TRADE_API, FETCH_MAX } = require('./urls.js')

const TAB_SPARE = 0.7              // measured: 0.5 starves live pings ~3.8s on 6:4:10; 0.7 leaves 0.0s (long windows cap at policy safety 0.5)
const PAGE_MAX = 50                // measured live on pathofexile2.com: search returns at most 50 ids
const MAX_TAB_IDS = 450            // fits inside one 5m fetch burst (50 fetches at safety 0.5), leaving 5 for Lineage gems + pings
const MAX_GEM_IDS = 2 * PAGE_MAX   // exact desc+asc union ceiling for non-stackable Lineage support gems
const MAX_SEARCH_CALLS = 24        // hard cap on searches per look (inside 30/5m search budget at safety 0.5)
const LINEAGE_MIN_LVL = 60         // Lineage Support Gems require level 65; regular support gems have no >=60 level requirement
const STACK_CATEGORIES = Object.freeze(['currency', 'gem', 'map'])
// All 8 PoE2 map.* subcategories, Ange-relevant first so rootTotalReached() short-circuits before
// non-Ange categories when none match stack_size>=1, while keeping the partition 100% lossless.
const MAP_SUBCATEGORIES = Object.freeze([
  'map.fragment', 'map.bosskey', 'map.breachstone', 'map.logbook',
  'map.waystone', 'map.tablet', 'map.barya', 'map.ultimatum',
])
const UNCUT_GEM_TERMS = Object.freeze(['Uncut Skill Gem', 'Uncut Spirit Gem', 'Uncut Support Gem'])
const GEM_LEVEL_MIN = 1
const GEM_LEVEL_MAX = 20
const GEM_ATTRS = Object.freeze(['str', 'dex', 'int'])
const MAX_ATTR_GEM_IDS = GEM_ATTRS.length * MAX_GEM_IDS
const INDEXED_WINDOWS = Object.freeze([
  '1hour', '3hours', '12hours', '1day', '3days', '1week', '2weeks', '1month', '2months',
])
const READ_DEADLINE_MS = 180_000   // max wall time waiting on our own budget per look
const WAIT_CAP_MS = 10_000
const CURSOR_TTL_MS = 5 * 60_000
const SNAPSHOT_REUSE_MS = 15 * 60_000
const FULL_SYNC_MS = 3 * 60 * 60_000
const DELTA_OVERLAP_MS = 60_000
const MAX_CURSORS = 4
const CURRENCY_FRAME = 5
const GEM_FRAME = 4
const NORMAL_FRAME = 0
const ALLOWED_FRAMES = new Set([CURRENCY_FRAME, NORMAL_FRAME, GEM_FRAME])

/** @type {import('./budget.js').Budgeted} */
const INCOMPLETE = Object.freeze({ ok: false, error: 'incomplete' })

function stackSizeFilter(stackMin, stackMax) {
  const min = Math.max(1, Math.trunc(Number(stackMin) || 1))
  const f = { min }
  if (stackMax != null && Number.isFinite(Number(stackMax))) {
    f.max = Math.max(min, Math.trunc(Number(stackMax)))
  }
  return f
}

// Sanctioned public stash query builders omitting INSTANT_BUYOUT: unpriced public stash items
// are never securable. `tabQuery` uses misc_filters.stack_size >= 1 (with optional category/term
// splits when a fixed stack_size bucket exceeds 100) to capture currency, uncut gems, and stacked
// fragments/boss keys while excluding gear, tablets, and waystones. Pinned by currencytab.test.mjs.
function tabQuery(account, opts = {}) {
  const o = typeof opts === 'string' ? { dir: opts } : (opts || {})
  const sortKey = o.sortBy === 'stack_size' ? 'stack_size' : 'indexed'
  const sortDir = o.dir === 'asc' ? 'asc' : 'desc'
  const miscFilters = { stack_size: stackSizeFilter(o.stackMin, o.stackMax) }
  if (o.gemMin != null || o.gemMax != null) {
    miscFilters.gem_level = {
      ...(o.gemMin != null ? { min: o.gemMin } : {}),
      ...(o.gemMax != null ? { max: o.gemMax } : {}),
    }
  }
  const tradeFilters = {
    account: { input: account },
    sale_type: { option: 'unpriced' },
  }
  if (o.indexed) tradeFilters.indexed = { option: o.indexed }
  const filters = {
    misc_filters: { filters: miscFilters },
    trade_filters: { filters: tradeFilters },
  }
  if (o.category) filters.type_filters = { filters: { category: { option: o.category } } }
  const query = { status: { option: 'any' }, filters }
  if (o.term) query.term = o.term
  return { query, sort: { [sortKey]: sortDir } }
}

// Companion query for unpriced, uncorrupted Lineage Support Gems (req_filters.lvl >= 60 excludes
// ordinary support gems so a full Skill Gems tab never crowds out Lineage gems).
function supportGemQuery(account, { dir = 'desc', attr = null } = {}) {
  const sortDir = dir === 'asc' ? 'asc' : 'desc'
  const reqFilters = { lvl: { min: LINEAGE_MIN_LVL } }
  if (attr && GEM_ATTRS.includes(attr)) reqFilters[attr] = { min: 1 }
  return {
    query: {
      status: { option: 'any' },
      filters: {
        type_filters: { filters: { category: { option: 'gem.supportgem' } } },
        req_filters: { filters: reqFilters },
        misc_filters: { filters: { corrupted: { option: 'false' } } },
        trade_filters: {
          filters: {
            account: { input: account },
            sale_type: { option: 'unpriced' },
          },
        },
      },
    },
    sort: { indexed: sortDir },
  }
}

const str = (v) => (typeof v === 'string' ? v.trim() : '')
const nonNegInt = (v) =>
  v != null && Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0

function validFrameItem(it) {
  if (!ALLOWED_FRAMES.has(it.frameType)) return false
  if (it.frameType === GEM_FRAME && !it.support) return false
  if (it.frameType !== CURRENCY_FRAME && it.corrupted === true) return false
  // Single-unit (qty=1) normal-frame boss keys / pinnacle fragments / reliquary keys (e.g.
  // Breachlord Sac) omit stackSize/maxStackSize on GGG's wire and carry ilvl === 0; white gear
  // and waystones carry ilvl > 0 (or lack ilvl in synthetic non-exchange fixtures).
  if (it.frameType === NORMAL_FRAME && nonNegInt(it.maxStackSize) === 0 && it.ilvl !== 0) return false
  return true
}

function validExchangeItem(x) {
  if (!x || x.gone === true) return false
  const { listing: ls, item: it } = x
  if (!ls || !it || ls.price != null) return false
  if (str(it.name) || it.identified === false || !validFrameItem(it)) return false
  return !(Array.isArray(it.sockets) && it.sockets.length > 0)
}

function validStashCoords(stashObj) {
  const stash = str(stashObj?.name)
  const sx = Number(stashObj?.x)
  const sy = Number(stashObj?.y)
  if (!stash || !Number.isInteger(sx) || !Number.isInteger(sy) || sx < 0 || sy < 0) return null
  return { stash, x: sx, y: sy }
}

function itemQuantities(it) {
  const max = nonNegInt(it.maxStackSize)
  const rawQty = it.stackSize
  const qty = rawQty != null && Number.isFinite(Number(rawQty)) ? Math.trunc(Number(rawQty)) : 1
  return qty > 0 ? { qty, max } : null
}

function projectTabRow(x) {
  if (!validExchangeItem(x)) return null
  const coords = validStashCoords(x.listing.stash)
  const counts = itemQuantities(x.item)
  if (!coords || !counts) return null
  const typeLine = str(x.item.typeLine)
  const baseType = str(x.item.baseType) || typeLine
  if (!baseType && !typeLine) return null
  return {
    ...coords,
    ...counts,
    name: typeLine || baseType,
    base: baseType,
    frame: x.item.frameType,
    icon: str(x.item.icon) || null,
    at: str(x.listing.indexed) || null,
  }
}

// Keep ONLY minimal currency/fragment fields for backend tab isolation; strip account, whisper, tokens, mods.
function projectTabRows(json, expectedIds = []) {
  const raw = Array.isArray(json?.result) ? json.result : null
  if (!raw) return { rows: [], mapped: [], missingIds: [...expectedIds] }
  const missingIds = raw.length < expectedIds.length ? expectedIds.slice(raw.length) : []
  const mapped = raw.map(projectTabRow)
  return { rows: mapped.filter(Boolean), mapped, missingIds }
}

function searchIdsOf(data) {
  const ids = Array.isArray(data?.result) ? data.result.filter((i) => LISTING_ID.test(String(i))) : []
  const rawTot = Number(data?.total)
  const total = Number.isFinite(rawTot) && rawTot >= 0 ? Math.trunc(rawTot) : ids.length
  return { searchId: data?.id, ids, total, inexact: Boolean(data?.inexact) }
}

function toIsoDate(dateHeader) {
  if (!dateHeader) return null
  const d = new Date(dateHeader)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function advanceIso(iso, elapsedMs) {
  if (!iso) return null
  const baseMs = Date.parse(iso)
  return Number.isFinite(baseMs) ? new Date(baseMs + Math.max(0, elapsedMs)).toISOString() : iso
}

function maxIndexedMsOf(rowsById) {
  let maxMs = 0
  for (const row of rowsById.values()) {
    const ms = row?.at ? Date.parse(row.at) : NaN
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms
  }
  return maxMs
}

function minBatchIndexedMs(mapped) {
  let minMs = Infinity
  for (const row of mapped) {
    const ms = row?.at ? Date.parse(row.at) : NaN
    if (Number.isFinite(ms) && ms < minMs) minMs = ms
  }
  return minMs
}

// Wrap budget so every acquire awaits the previous observe() promise before judging headroom.
// Closes the async loopback race in budget.js where observe() is fire-and-forget.
function makeOrderedBudget(budget) {
  let lastObserve = Promise.resolve()
  return {
    async acquire(policy, opts) {
      await lastObserve
      return budget.acquire(policy, opts)
    },
    observe(policy, status, headers) {
      const p = Promise.resolve(budget.observe(policy, status, headers)).catch(() => null)
      lastObserve = p
      return p
    },
  }
}

async function defaultPostBackend(url, body) {
  const r = await backendFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })
  if (!r.ok) {
    const err = /** @type {Error & { httpStatus?: number }} */ (new Error(`HTTP ${r.status}`))
    err.httpStatus = r.status
    throw err
  }
  return r.json()
}

function nextPendingBatch(ids, rowsById, rootSearchId) {
  const batch = []
  for (const id of ids) {
    if (rowsById.has(id)) continue
    batch.push(id)
    if (batch.length >= FETCH_MAX) break
  }
  return batch.length ? { searchId: rootSearchId, ids: batch } : null
}

function addPageIds(cur, ids) {
  for (const id of ids) cur.ids.add(id)
}

function findCachedPivot(ids, rowsById, knownRows) {
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i]
    if (!rowsById.has(id) && !knownRows?.has(id)) return null
    const row = rowsById.get(id) || knownRows?.get(id)
    if (row?.qty > 0) return row.qty
  }
  return null
}

function isRangeNarrowed(lo, hi, pLo, pHi) {
  if (pLo == null || pHi == null || pLo > pHi) return false
  return pLo > lo || hi == null || pHi < hi
}

function formatApplyLog(data) {
  const changedIds = Object.keys(data?.changed || {})
  const idSuffix = changedIds.length ? ` ids=${changedIds.slice(0, 5).join(',')}` : ''
  return `apply state=${data?.state || 'ok'} changed=${changedIds.length}${idSuffix} hist=${data?.history ? 1 : 0}`
}

function validSearchId(id) {
  return Boolean(id) && SEARCH_ID.test(String(id))
}

/**
 * @param {{
 *   request: (req: any) => Promise<any>,
 *   budget: { acquire: (p: string, o?: any) => Promise<any>, observe: (p: string, s: number, h?: any) => any },
 *   account: { resolve: (signal?: AbortSignal) => Promise<any>, reset: () => void },
 *   backendUrl: () => string,
 *   postBackend?: (url: string, body: any) => Promise<any>,
 *   log?: (line: string) => void,
 *   wait?: (ms: number, signal?: AbortSignal) => Promise<unknown>,
 *   now?: () => number,
 *   ready?: () => Promise<string>,
 * }} deps
 */
function makeCurrencyTabReader({
  request,
  budget,
  account,
  backendUrl,
  postBackend = defaultPostBackend,
  log = () => {},
  wait = defaultWait,
  now = Date.now,
  ready,
}) {
  const orderedBudget = makeOrderedBudget(budget)
  const bDeps = { request, budget: orderedBudget, ready }
  let drop = new AbortController()
  let sessionGen = 1
  const inFlight = new Map()  // league -> { promise, full }
  const cursors = new Map()   // `${league}|${acctLower}` -> { ids, rootSearchId, total, rowsById, date, at }
  const snapshots = new Map() // `${league}|${acctLower}` -> { rowsById, total, maxIndexedMs, date, fullAt, at, gen }
  const completed = new Map() // league -> { rows, serverTime, total, at, gen, consumed }

  function pruneMap(map, t, ttl = CURSOR_TTL_MS) {
    for (const [k, v] of map) if (t - v.at > ttl) map.delete(k)
    while (map.size > MAX_CURSORS) map.delete(map.keys().next().value)
  }

  function clearLeagueCache(lg, cursorKey) {
    completed.delete(lg)
    if (cursorKey) {
      cursors.delete(cursorKey)
      snapshots.delete(cursorKey)
    }
  }

  function noteAuthFailure(cursorKey) {
    account.reset()
    if (cursorKey) {
      cursors.delete(cursorKey)
      snapshots.delete(cursorKey)
    }
  }

  function checkRootTotal(total, lg, cursorKey) {
    if (total === 0) {
      return { ok: true, ready: false, state: 'none', total: 0 }
    }
    if (total > MAX_TAB_IDS) {
      clearLeagueCache(lg, cursorKey)
      log(`look status=200 total=${total} state=crowded`)
      return { ok: true, ready: false, state: 'crowded', total }
    }
    return null
  }

  async function waitLocalRate(r, signal, deadline, onLocalWait) {
    if (onLocalWait) {
      const w = await onLocalWait()
      if (signal.aborted) return CANCELLED
      if (w?.err) return w.err
      if (w?.worked) return null
    }
    const remaining = deadline - now()
    if (remaining <= 0) return r
    const ms = Math.min(WAIT_CAP_MS, remaining, Math.max(250, (Number(r.retryAfter) || 2) * 1000))
    await wait(ms, signal)
    return signal.aborted ? CANCELLED : null
  }

  async function budgetedLoop(policy, req, signal, deadline, onLocalWait = null) {
    for (;;) {
      if (signal.aborted) return CANCELLED
      const r = await budgeted(bDeps, policy, req, { spare: TAB_SPARE })
      if (signal.aborted) return CANCELLED
      // Only wait out refusals from our own local budget (status == null). Never retry a real 429.
      if (!r.ok && r.error === 'rate' && r.status == null) {
        const stop = await waitLocalRate(r, signal, deadline, onLocalWait)
        if (stop) return stop
        continue
      }
      return r
    }
  }

  async function runTradeSearch(body, stepLabel, ctx, onLocalWait = null) {
    if (ctx.searchState.count >= MAX_SEARCH_CALLS) return INCOMPLETE
    ctx.searchState.count++
    const res = await budgetedLoop(SEARCH_POLICY, {
      method: 'POST', path: ctx.searchPath, body, referer: ctx.home,
    }, ctx.signal, ctx.deadline, onLocalWait)
    if (!res.ok) {
      if (res.error === 'auth') noteAuthFailure(ctx.cursorKey)
      log(`look status=${res.status ?? res.error} step=${stepLabel}`)
    }
    return res
  }

  function runSearch(acct, qOpts, ctx, onLocalWait = null) {
    return runTradeSearch(tabQuery(acct, qOpts), 'search', ctx, onLocalWait)
  }

  function handleFetchFailure(f, allowLocalWait, cursorKey, clearCursor) {
    if (!allowLocalWait && f.error === 'rate' && f.status == null) return { skipped: true }
    if (f.error === 'auth') noteAuthFailure(cursorKey)
    else if (clearCursor && (f.status === 400 || f.status === 404)) cursors.delete(cursorKey)
    return { err: f }
  }

  async function fetchOneBatch(batch, searchId, rowsById, ctx, allowLocalWait = true, clearCursor = true) {
    if (ctx.signal.aborted || sessionGen !== ctx.startGen) return { err: CANCELLED }
    const req = {
      method: 'GET',
      path: `${TRADE_API}/fetch/${batch.join(',')}?query=${searchId}&realm=poe2`,
      referer: `${ctx.home}/${searchId}`,
    }
    const f = allowLocalWait
      ? await budgetedLoop(FETCH_POLICY, req, ctx.signal, ctx.deadline)
      : await budgeted(bDeps, FETCH_POLICY, req, { spare: TAB_SPARE })
    if (ctx.signal.aborted || sessionGen !== ctx.startGen) return { err: CANCELLED }
    if (!f.ok) return handleFetchFailure(f, allowLocalWait, ctx.cursorKey, clearCursor)
    const { mapped, missingIds } = projectTabRows(f.data, batch)
    if (missingIds.length > 0) {
      if (clearCursor) cursors.delete(ctx.cursorKey)
      return { err: INCOMPLETE }
    }
    for (let j = 0; j < batch.length; j++) rowsById.set(batch[j], mapped[j] || null)
    return { date: f.date || null, mapped }
  }

  async function fetchPending(cur, ctx) {
    for (;;) {
      const next = nextPendingBatch(cur.ids, cur.rowsById, cur.rootSearchId)
      if (!next) return null
      const res = await fetchOneBatch(next.ids, next.searchId, cur.rowsById, ctx, true)
      if (res.err) {
        log(`look status=${res.err.status ?? res.err.error} step=fetch fetched=${cur.rowsById.size}/${cur.total}`)
        return res.err
      }
      if (res.date) cur.date = res.date
      cur.at = now()
    }
  }

  async function resolvePivot(ids, searchId, cur, knownRows, ctx) {
    if (!ids.length) return { pivot: null }
    const cached = findCachedPivot(ids, cur.rowsById, knownRows)
    if (cached != null) return { pivot: cached }
    const tailBatch = ids.slice(-FETCH_MAX).filter((id) => !cur.rowsById.has(id) && !knownRows?.has(id))
    if (tailBatch.length) {
      const r = await fetchOneBatch(tailBatch, searchId, cur.rowsById, ctx, true)
      if (r.err) return { err: r.err }
      if (r.date) cur.date = r.date
      cur.at = now()
    }
    return { pivot: findCachedPivot(ids, cur.rowsById, knownRows) }
  }

  function makeCooldownDrainer(ctx) {
    if (ctx.knownRows) return null
    return async () => {
      const next = nextPendingBatch(ctx.cur.ids, ctx.cur.rowsById, ctx.cur.rootSearchId)
      if (!next) return { worked: false }
      const r = await fetchOneBatch(next.ids, next.searchId, ctx.cur.rowsById, ctx, false)
      if (r.err) return { err: r.err }
      if (r.skipped) return { worked: false }
      if (r.date) ctx.cur.date = r.date
      ctx.cur.at = now()
      return { worked: true }
    }
  }

  async function searchBucketSide(lo, hi, dir, ctx, onCooldown, reusedPage = null, bucket = null) {
    if (reusedPage) return { page: reusedPage }
    // When lo === hi every matching item has identical stack_size, so sort by indexed to cover up to 100 ties.
    const sortBy = hi != null && lo === hi ? 'indexed' : 'stack_size'
    const res = await runSearch(
      ctx.acct,
      { sortBy, dir, stackMin: lo, stackMax: hi, ...(bucket || {}) },
      ctx, onCooldown,
    )
    if (!res.ok) return { done: res }
    if (res.date) ctx.cur.date = res.date
    return { page: searchIdsOf(res.data) }
  }

  function nextFixedSubBuckets(bucket) {
    if (!bucket?.category) return STACK_CATEGORIES.map((category) => ({ category }))
    if (bucket.category === 'map') return MAP_SUBCATEGORIES.map((category) => ({ category }))
    if (bucket.category !== 'gem') return null
    if (!bucket.term) return UNCUT_GEM_TERMS.map((term) => ({ category: 'gem', term }))
    const gMin = bucket.gemMin ?? GEM_LEVEL_MIN
    const gMax = bucket.gemMax ?? GEM_LEVEL_MAX
    if (bucket.gemMin != null && gMin >= gMax) return null
    const mid = Math.floor((gMin + gMax) / 2)
    return [
      { ...bucket, gemMin: gMin, gemMax: mid },
      { ...bucket, gemMin: mid + 1, gemMax: gMax },
    ]
  }

  async function fetchBucketAscPage(lo, ctx, onCooldown, bucket) {
    const res = await searchBucketSide(lo, lo, 'asc', ctx, onCooldown, null, bucket)
    if (res.done) return res
    if (!validSearchId(res.page.searchId)) return { done: INCOMPLETE }
    addPageIds(ctx.cur, res.page.ids)
    if (ctx.cur.ids.size > MAX_TAB_IDS) {
      return { done: checkRootTotal(ctx.cur.ids.size, ctx.lg, ctx.cursorKey) }
    }
    return { page: res.page }
  }

  // Binary-pruned indexed window peel when targetTotal > 100 is exact and trusted (1-3 searches).
  async function peelTrustedWindows(lo, ctx, onCooldown, bucket, bucketSeen, targetTotal) {
    const isComplete = () => rootTotalReached(ctx.cur) || bucketSeen.size >= targetTotal
    const walk = async (wLo, wHi) => {
      if (wLo > wHi || isComplete()) return { ok: true }
      const mid = Math.floor((wLo + wHi) / 2)
      const wRes = await fetchBucketAscPage(lo, ctx, onCooldown, { ...(bucket || {}), indexed: INDEXED_WINDOWS[mid] })
      if (wRes.done) return wRes
      const wPage = wRes.page
      for (const id of wPage.ids) bucketSeen.add(id)
      if (isComplete()) return { ok: true }
      if (!wPage.inexact && wPage.total <= PAGE_MAX) return walk(mid + 1, wHi)
      if (!wPage.inexact && wPage.total >= targetTotal) return walk(wLo, mid - 1)
      const left = await walk(wLo, mid - 1)
      return left.done ? left : walk(mid + 1, wHi)
    }
    const r = await walk(0, INDEXED_WINDOWS.length - 1)
    if (r.done) return r
    return isComplete() ? { ok: true } : { done: INCOMPLETE }
  }

  // Overlap-bridged peel when total is server-capped at 100 or inexact: proves zero gaps from pDesc to pAsc.
  async function peelCappedWindows(lo, ctx, onCooldown, bucket, pDesc, ascPage, targetTotal) {
    const covered = new Set(pDesc.ids)
    const seen = new Set([...pDesc.ids, ...ascPage.ids])
    const bridged = () => ascPage.ids.some((id) => covered.has(id))
    // If pDesc and pAsc already overlapped before any window peel yet failed recordAscPage
    // (e.g. >50 timestamp-tied items under server-capped total=100, or inexact), indexed
    // windows cannot separate tied items — fail closed immediately.
    if (bridged()) return { done: INCOMPLETE }
    for (const win of INDEXED_WINDOWS) {
      const wRes = await fetchBucketAscPage(lo, ctx, onCooldown, { ...(bucket || {}), indexed: win })
      if (wRes.done) return wRes
      const wIds = wRes.page.ids
      for (const id of wIds) seen.add(id)
      if (wIds.length > 0 && wIds.some((id) => covered.has(id))) {
        for (const id of wIds) covered.add(id)
      }
      if (bridged() && seen.size >= targetTotal) return { ok: true }
    }
    return { done: INCOMPLETE }
  }

  // Peel >100 leaf buckets (e.g. stack_size=1 currencies deposited across sessions/days) using
  // GGG's 9 cumulative `indexed` time windows sorted oldest-first; fail closed unless complete.
  async function peelIndexedWindows(lo, ctx, bucket, pDesc, pAsc) {
    if (!pDesc) return { done: INCOMPLETE }
    const onCooldown = makeCooldownDrainer(ctx)
    const asc = pAsc ? { page: pAsc } : await fetchBucketAscPage(lo, ctx, onCooldown, bucket)
    if (asc.done) return asc
    const bucketSeen = new Set([...pDesc.ids, ...asc.page.ids])
    const targetTotal = Math.min(pDesc.total, asc.page.total)
    const inexact = Boolean(pDesc.inexact || asc.page.inexact)
    const trusted = !inexact && targetTotal > 2 * PAGE_MAX
    if (trusted) return peelTrustedWindows(lo, ctx, onCooldown, bucket, bucketSeen, targetTotal)
    return peelCappedWindows(lo, ctx, onCooldown, bucket, pDesc, asc.page, targetTotal)
  }

  function isGemLevelSplit(bucket, subBuckets) {
    return bucket?.category === 'gem' && Boolean(bucket?.term) && subBuckets.length === 2
  }

  async function splitFixedStack(lo, ctx, bucket, pDesc = null, pAsc = null) {
    const subBuckets = nextFixedSubBuckets(bucket)
    if (!subBuckets) return peelIndexedWindows(lo, ctx, bucket, pDesc, pAsc)
    const gemBisect = isGemLevelSplit(bucket, subBuckets)
    let reuseNext = null
    for (const sub of subBuckets) {
      if (rootTotalReached(ctx.cur)) return { ok: true }
      const r = await enumerateRange(lo, lo, false, ctx, reuseNext, sub)
      if (r.done) return r
      reuseNext = gemBisect && r.empty && pDesc ? { desc: pDesc, asc: null } : null
    }
    return { ok: true }
  }

  function pickSplitMid(lo, hi, pLo) {
    if (hi == null) return Math.max(lo + 1, (pLo || lo) * 2)
    return pLo != null && pLo === lo ? lo : Math.floor((lo + hi) / 2)
  }

  async function splitSubRange(lo, hi, pLo, pHi, pDesc, pAsc, ctx, bucket) {
    if (isRangeNarrowed(lo, hi, pLo, pHi)) {
      const canReuse = pLo < pHi
      const reuseDesc = canReuse && hi != null && pHi === hi ? pDesc : null
      const reuseAsc = canReuse && pLo === lo ? pAsc : null
      return enumerateRange(pLo, pHi, false, ctx, { desc: reuseDesc, asc: reuseAsc }, bucket)
    }
    const mid = pickSplitMid(lo, hi, pLo)
    const left = await enumerateRange(lo, mid, false, ctx, null, bucket)
    if (left.done) return left
    const rightReuse = hi != null && mid === lo && mid + 1 < hi ? { desc: pDesc, asc: null } : null
    return enumerateRange(mid + 1, hi, false, ctx, rightReuse, bucket)
  }

  function rootTotalReached(cur) {
    return Boolean(cur.totalTrusted) && cur.total > 0 && cur.ids.size >= cur.total
  }

  function recordDescRoot(pDesc, isRoot, cur, lg, cursorKey, descReused) {
    if (!validSearchId(pDesc.searchId)) return { done: INCOMPLETE }
    if (isRoot) {
      const term = checkRootTotal(pDesc.total, lg, cursorKey)
      if (term) return { done: term }
      cur.total = pDesc.total
      // PoE2's trade API can cap `total` at 100 (= 2 * PAGE_MAX) under load (with or without
      // `inexact: true`). Never let a capped root total short-circuit child buckets early.
      cur.totalTrusted = !pDesc.inexact && pDesc.total > 2 * PAGE_MAX
    }
    if (pDesc.total === 0) return { skip: true }
    if (isRoot && !cur.rootSearchId) cur.rootSearchId = pDesc.searchId
    addPageIds(cur, pDesc.ids)
    if (cur.ids.size > MAX_TAB_IDS) return { done: checkRootTotal(cur.ids.size, lg, cursorKey) }
    const shortExact = !descReused && !pDesc.inexact && pDesc.ids.length < PAGE_MAX && pDesc.ids.length >= pDesc.total
    return { skip: shortExact || rootTotalReached(cur) }
  }

  function bucketMeta(pDesc, pAsc, reused) {
    if (reused?.asc) return { total: pDesc.total, inexact: pDesc.inexact }
    if (reused?.desc) return { total: pAsc.total, inexact: pAsc.inexact }
    return { total: Math.min(pDesc.total, pAsc.total), inexact: pDesc.inexact || pAsc.inexact }
  }

  function recordAscPage(pAsc, pDesc, cur, lg, cursorKey, reused) {
    if (!validSearchId(pAsc.searchId)) return { done: INCOMPLETE }
    addPageIds(cur, pAsc.ids)
    if (cur.ids.size > MAX_TAB_IDS) return { done: checkRootTotal(cur.ids.size, lg, cursorKey) }
    const bucketSeen = new Set([...pDesc.ids, ...pAsc.ids])
    const { total: bucketTotal, inexact } = bucketMeta(pDesc, pAsc, reused)
    const shortPage = pDesc.ids.length < PAGE_MAX || pAsc.ids.length < PAGE_MAX
    const hasOverlap = bucketSeen.size < pDesc.ids.length + pAsc.ids.length
    // Two disjoint full 50-id pages (bucketSeen === 100) with total === 100 are indistinguishable
    // from a server-capped total; require a short page or real ID overlap before stopping.
    const exactBucket = !inexact && bucketSeen.size >= bucketTotal && (shortPage || hasOverlap)
    return { skip: exactBucket || rootTotalReached(cur) }
  }

  async function resolveAndSplit(lo, hi, pDesc, pAsc, ctx, bucket) {
    if (hi != null && lo >= hi) return splitFixedStack(lo, ctx, bucket, pDesc, pAsc)
    const { cur, knownRows } = ctx
    const hiRes = await resolvePivot(pDesc.ids, pDesc.searchId, cur, knownRows, ctx)
    if (hiRes.err) return { done: hiRes.err }
    const loRes = await resolvePivot(pAsc.ids, pAsc.searchId, cur, knownRows, ctx)
    if (loRes.err) return { done: loRes.err }
    return splitSubRange(lo, hi, loRes.pivot, hiRes.pivot, pDesc, pAsc, ctx, bucket)
  }

  function fixedBucketOverflows(lo, hi, total) {
    return hi != null && lo >= hi && total > 2 * PAGE_MAX
  }

  function isExactEmpty(page) {
    return page.total === 0 && !page.inexact
  }

  // Enumerate all IDs in [lo, hi] using keyset stack_size pagination (<=4 searches for 147 items),
  // falling back to category, map subcategory, gem_level, and indexed-window splits past 100.
  async function enumerateRange(lo, hi, isRoot, ctx, reused = null, bucket = null) {
    const { cur, lg, cursorKey } = ctx
    const onCooldown = makeCooldownDrainer(ctx)
    const reuse = reused || {}

    const desc = await searchBucketSide(lo, hi, 'desc', ctx, onCooldown, reuse.desc, bucket)
    if (desc.done) return desc
    const dStep = recordDescRoot(desc.page, isRoot, cur, lg, cursorKey, Boolean(reuse.desc))
    if (dStep.done) return { done: dStep.done }
    if (dStep.skip) return { ok: true, empty: isExactEmpty(desc.page) }
    if (fixedBucketOverflows(lo, hi, desc.page.total)) return splitFixedStack(lo, ctx, bucket, desc.page, null)

    const asc = await searchBucketSide(lo, hi, 'asc', ctx, onCooldown, reuse.asc, bucket)
    if (asc.done) return asc
    const aStep = recordAscPage(asc.page, desc.page, cur, lg, cursorKey, reused)
    if (aStep.done) return { done: aStep.done }
    if (aStep.skip) return { ok: true }

    return resolveAndSplit(lo, hi, desc.page, asc.page, ctx, bucket)
  }

  function runGemSearch(acct, dir, ctx, attr = null) {
    return runTradeSearch(supportGemQuery(acct, { dir, attr }), 'gem-search', ctx)
  }

  async function fetchGemBatches(ids, searchId, gemRowsById, ctx) {
    let dateHeader = null
    for (let i = 0; i < ids.length; i += FETCH_MAX) {
      const batch = ids.slice(i, i + FETCH_MAX)
      const r = await fetchOneBatch(batch, searchId, gemRowsById, ctx, true, false)
      if (r.err) return { err: r.err }
      if (r.date) dateHeader = r.date
    }
    return { date: dateHeader }
  }

  function emptyGems(dateHeader, crowded = false, total = 0) {
    return { ok: true, crowded, total, ids: [], rowsById: new Map(), date: dateHeader }
  }

  function canReuseMidRangeGems(pDesc, cachedGemRows, full) {
    if (full || !cachedGemRows || pDesc.inexact) return false
    if (pDesc.total <= PAGE_MAX || pDesc.total > MAX_ATTR_GEM_IDS) return false
    for (const row of cachedGemRows.values()) if (row == null) return false
    let newIds = 0
    for (const id of pDesc.ids) if (!cachedGemRows.has(id)) newIds++
    return newIds < PAGE_MAX && cachedGemRows.size + newIds === pDesc.total
  }

  async function appendAscGemIds(idToSearch, pDesc, ctx, dateHeader, attr = null) {
    const sAsc = await runGemSearch(ctx.acct, 'asc', ctx, attr)
    if (!sAsc.ok) return { err: sAsc }
    const nextDate = sAsc.date || dateHeader
    const pAsc = searchIdsOf(sAsc.data)
    if (!validSearchId(pAsc.searchId)) return { err: INCOMPLETE }
    if (pAsc.total > MAX_GEM_IDS) {
      return { crowded: true, total: pAsc.total, inexact: pAsc.inexact, date: nextDate }
    }
    const bucketSeen = new Set([...pDesc.ids, ...pAsc.ids])
    for (const id of pAsc.ids) if (!idToSearch.has(id)) idToSearch.set(id, pAsc.searchId)
    const expectedTotal = Math.min(pDesc.total, pAsc.total)
    const shortPage = pDesc.ids.length < PAGE_MAX || pAsc.ids.length < PAGE_MAX
    const hasOverlap = bucketSeen.size < pDesc.ids.length + pAsc.ids.length
    const complete = !pDesc.inexact && !pAsc.inexact && bucketSeen.size >= expectedTotal && (shortPage || hasOverlap)
    if (!complete) {
      const tot = Math.max(pDesc.total, pAsc.total, bucketSeen.size)
      return { crowded: true, total: tot, inexact: pDesc.inexact || pAsc.inexact, date: nextDate }
    }
    return { date: nextDate }
  }

  async function fetchMissingGems(idToSearch, cachedGemRows, full, ctx, dateHeader) {
    const gemRowsById = new Map()
    const missingBySearch = new Map()
    for (const [id, sid] of idToSearch) {
      const cached = !full ? cachedGemRows?.get(id) : null
      if (cached != null) {
        gemRowsById.set(id, cached)
      } else {
        const list = missingBySearch.get(sid) || []
        list.push(id)
        missingBySearch.set(sid, list)
      }
    }
    let nextDate = dateHeader
    for (const [sid, ids] of missingBySearch) {
      const r = await fetchGemBatches(ids, sid, gemRowsById, ctx)
      if (r.err) return { err: r.err }
      if (r.date) nextDate = r.date
    }
    return { ok: true, crowded: false, total: idToSearch.size, ids: [...idToSearch.keys()], rowsById: gemRowsById, date: nextDate }
  }

  function crowdedGems(dateHeader, total) {
    log(`look gems-crowded=${total}`)
    return emptyGems(dateHeader, true, total)
  }

  function needsAscGemPage(page) {
    return (page.total > PAGE_MAX || page.inexact) && page.ids.length >= PAGE_MAX
  }

  async function collectAttrGems(attr, idToSearch, ctx, dateIn) {
    const sD = await runGemSearch(ctx.acct, 'desc', ctx, attr)
    if (!sD.ok) return { err: sD }
    let dateHeader = sD.date || dateIn
    const pD = searchIdsOf(sD.data)
    if (!validSearchId(pD.searchId)) return { err: INCOMPLETE }
    if (pD.total === 0) return { date: dateHeader }
    if (pD.total > MAX_GEM_IDS) return { crowded: true, date: dateHeader }
    for (const id of pD.ids) if (!idToSearch.has(id)) idToSearch.set(id, pD.searchId)
    if (needsAscGemPage(pD)) {
      const asc = await appendAscGemIds(idToSearch, pD, ctx, dateHeader, attr)
      if (asc.err) return { err: asc.err }
      dateHeader = asc.date
      if (asc.crowded) return { crowded: true, date: dateHeader }
    }
    return { date: dateHeader }
  }

  async function fetchSupportGemsByAttr(rootTotal, rootExact, ctx, cachedGemRows, full, dateIn) {
    // Only trust str/dex/int union when rootTotal is exact and > MAX_GEM_IDS (so idToSearch.size < rootTotal
    // mathematically catches any attribute-less gems; server-capped 100 or inexact roots fail safe).
    if (!rootExact) return crowdedGems(dateIn, rootTotal)
    const idToSearch = new Map()
    let dateHeader = dateIn
    for (const attr of GEM_ATTRS) {
      const r = await collectAttrGems(attr, idToSearch, ctx, dateHeader)
      if (r.err) return { err: r.err }
      dateHeader = r.date
      if (r.crowded) return crowdedGems(dateHeader, rootTotal)
    }
    if (idToSearch.size < rootTotal) return crowdedGems(dateHeader, rootTotal)
    return fetchMissingGems(idToSearch, cachedGemRows, full, ctx, dateHeader)
  }

  async function fetchSupportGems(ctx, cachedGemRows, full) {
    const sDesc = await runGemSearch(ctx.acct, 'desc', ctx)
    if (!sDesc.ok) return { err: sDesc }
    const pDesc = searchIdsOf(sDesc.data)
    let dateHeader = sDesc.date || null
    if (!validSearchId(pDesc.searchId)) return { err: INCOMPLETE }
    if (pDesc.total === 0) return emptyGems(dateHeader)
    const idToSearch = new Map(pDesc.ids.map((id) => [id, pDesc.searchId]))
    if (canReuseMidRangeGems(pDesc, cachedGemRows, full)) {
      for (const id of cachedGemRows.keys()) if (!idToSearch.has(id)) idToSearch.set(id, pDesc.searchId)
      return fetchMissingGems(idToSearch, cachedGemRows, full, ctx, dateHeader)
    }
    if (pDesc.total > MAX_GEM_IDS) {
      return fetchSupportGemsByAttr(pDesc.total, !pDesc.inexact, ctx, cachedGemRows, full, dateHeader)
    }
    if (needsAscGemPage(pDesc)) {
      const asc = await appendAscGemIds(idToSearch, pDesc, ctx, dateHeader)
      if (asc.err) return { err: asc.err }
      if (asc.crowded) {
        const rootExact = !pDesc.inexact && !asc.inexact && asc.total > MAX_GEM_IDS
        return fetchSupportGemsByAttr(asc.total, rootExact, ctx, cachedGemRows, full, asc.date)
      }
      dateHeader = asc.date
    }
    return fetchMissingGems(idToSearch, cachedGemRows, full, ctx, dateHeader)
  }

  function finishReady(
    lg,
    cursorKey,
    stackRowsById,
    stackIds,
    gemRowsById,
    gemIds,
    dateHeader,
    startGen,
    fullAt,
    mode = 'full',
    apiTotal = null,
    gemsTruncated = false,
    keepGemCache = null,
  ) {
    const allRows = []
    const seen = new Set()
    for (const id of stackIds) {
      seen.add(id)
      const row = stackRowsById.get(id)
      if (row) allRows.push(row)
    }
    let addedGems = 0
    for (const id of gemIds) {
      if (seen.has(id)) continue
      seen.add(id)
      addedGems++
      const row = gemRowsById.get(id)
      if (row) allRows.push(row)
    }
    const t = now()
    const stackTotal = stackIds.length
    const total = stackTotal + addedGems
    const payload = {
      rows: allRows,
      serverTime: toIsoDate(dateHeader),
      total,
      gemsTruncated: Boolean(gemsTruncated),
      at: t,
      gen: startGen,
      consumed: false,
    }
    cursors.delete(cursorKey)
    completed.set(lg, payload)
    const nextGemCache = gemsTruncated && keepGemCache
      ? new Map(keepGemCache)
      : new Map(gemIds.map((id) => [id, gemRowsById.get(id) ?? null]))
    snapshots.set(cursorKey, {
      rowsById: new Map(stackIds.map((id) => [id, stackRowsById.get(id) ?? null])),
      gemRowsById: nextGemCache,
      total: stackTotal,
      maxIndexedMs: maxIndexedMsOf(stackRowsById),
      date: dateHeader,
      fullAt,
      at: t,
      gen: startGen,
    })
    const apiSuffix = apiTotal != null && apiTotal !== stackTotal ? ` apiTotal=${apiTotal}` : ''
    log(`look status=200 total=${total} rows=${allRows.length} mode=${mode}${apiSuffix}`)
    return { ok: true, ready: true, state: 'ready', total, count: allRows.length }
  }

  async function fetchFreshPrefix(p1, snap, dateIn, ctx) {
    const freshRowsById = new Map()
    let dateHeader = dateIn
    const cutoffMs = snap.maxIndexedMs - DELTA_OVERLAP_MS
    for (let i = 0; i < p1.ids.length; i += FETCH_MAX) {
      const batch = p1.ids.slice(i, i + FETCH_MAX)
      const r = await fetchOneBatch(batch, p1.searchId, freshRowsById, ctx, true)
      if (r.err) return { err: r.err }
      if (r.date) dateHeader = r.date
      const allShort = !p1.inexact && p1.ids.length < PAGE_MAX && freshRowsById.size >= p1.total
      if (allShort || minBatchIndexedMs(r.mapped) < cutoffMs) {
        return { freshRowsById, dateHeader, complete: true }
      }
    }
    return { freshRowsById, dateHeader, complete: false }
  }

  async function reconcileDeleted(p1, snap, freshRowsById, dateHeader, ctx) {
    const knownRows = new Map(snap.rowsById)
    for (const [id, row] of freshRowsById) knownRows.set(id, row)
    const diffCur = {
      ids: new Set(),
      rootSearchId: null,
      total: p1.total,
      totalTrusted: false,
      rowsById: new Map(),
      date: dateHeader,
      at: now(),
    }
    if (!p1.inexact && p1.total < PAGE_MAX && p1.ids.length === p1.total) {
      diffCur.rootSearchId = p1.searchId
      addPageIds(diffCur, p1.ids)
    } else {
      const enumRes = await enumerateRange(1, null, true, { ...ctx, cur: diffCur, knownRows })
      if (enumRes.done) return { done: enumRes.done }
      if (diffCur.ids.size < diffCur.total) return { done: INCOMPLETE }
    }
    for (const id of diffCur.ids) {
      if (diffCur.rowsById.has(id)) continue
      if (freshRowsById.has(id)) diffCur.rowsById.set(id, freshRowsById.get(id))
      else if (snap.rowsById.has(id)) diffCur.rowsById.set(id, snap.rowsById.get(id))
    }
    cursors.set(ctx.cursorKey, diffCur)
    const fetchErr = await fetchPending(diffCur, ctx)
    if (fetchErr) return { done: fetchErr }
    return {
      stack: {
        rowsById: diffCur.rowsById,
        ids: [...diffCur.ids],
        date: diffCur.date || dateHeader,
        fullAt: snap.fullAt,
        mode: 'del',
        apiTotal: diffCur.total,
      },
    }
  }

  async function tryIncremental(snap, ctx) {
    const s1 = await runSearch(ctx.acct, { sortBy: 'indexed', dir: 'desc', stackMin: 1 }, ctx)
    if (!s1.ok) return { done: s1 }
    const p1 = searchIdsOf(s1.data)
    if (!validSearchId(p1.searchId)) return { done: INCOMPLETE }
    const term = checkRootTotal(p1.total, ctx.lg, ctx.cursorKey)
    if (term) return { done: term }

    const pref = await fetchFreshPrefix(p1, snap, s1.date || snap.date, ctx)
    if (pref.err) return { done: pref.err }
    if (!pref.complete) return { fallback: pref.freshRowsById }

    if (p1.inexact) return reconcileDeleted(p1, snap, pref.freshRowsById, pref.dateHeader, ctx)
    let newIds = 0
    for (const id of pref.freshRowsById.keys()) if (!snap.rowsById.has(id)) newIds++
    const deleted = snap.total + newIds - p1.total
    if (deleted < 0) return { fallback: pref.freshRowsById }
    if (deleted === 0) {
      const merged = new Map(snap.rowsById)
      for (const [id, row] of pref.freshRowsById) merged.set(id, row)
      return {
        stack: {
          rowsById: merged,
          ids: [...merged.keys()],
          date: pref.dateHeader,
          fullAt: snap.fullAt,
          mode: 'inc',
          apiTotal: p1.total,
        },
      }
    }
    return reconcileDeleted(p1, snap, pref.freshRowsById, pref.dateHeader, ctx)
  }

  function freshSnapshotFor(cursorKey, startGen) {
    const snap = snapshots.get(cursorKey)
    const hasCache = snap && (snap.maxIndexedMs > 0 || (snap.gemRowsById && snap.gemRowsById.size > 0))
    if (!hasCache || snap.gen !== startGen) return null
    return now() - snap.fullAt < FULL_SYNC_MS ? snap : null
  }

  async function buildFullCursor(ctx, seededRows) {
    const cur = {
      ids: new Set(),
      rootSearchId: null,
      total: 0,
      totalTrusted: false,
      rowsById: new Map(seededRows || undefined),
      date: null,
      at: now(),
    }
    const enumRes = await enumerateRange(1, null, true, { ...ctx, cur, knownRows: null, searchState: { count: 0 } })
    if (enumRes.done) return { done: enumRes.done }
    if (cur.ids.size < cur.total) {
      log(`look incomplete unique=${cur.ids.size} total=${cur.total}`)
      return { done: INCOMPLETE }
    }
    cursors.set(ctx.cursorKey, cur)
    return { cur }
  }

  async function resolveCursor(ctx, full) {
    const existing = full ? null : cursors.get(ctx.cursorKey)
    if (existing) return { cur: existing }
    let seededRows = null
    const snap = full ? null : freshSnapshotFor(ctx.cursorKey, ctx.startGen)
    if (snap && snap.maxIndexedMs > 0) {
      const inc = await tryIncremental(snap, ctx)
      if (inc.done || inc.stack) return inc
      seededRows = inc.fallback || null
    }
    return buildFullCursor(ctx, seededRows)
  }

  async function resolveStackables(ctx, full) {
    const resolved = await resolveCursor(ctx, full)
    if (resolved.stack) return { stack: resolved.stack }
    if (resolved.done) {
      if (resolved.done.state !== 'none') return { done: resolved.done }
      // 0 stackables: still check for public unpriced Lineage Support Gems before reporting none.
      return { stack: { rowsById: new Map(), ids: [], date: null, fullAt: now(), mode: 'full', apiTotal: 0 } }
    }
    const cur = resolved.cur
    const fetchErr = await fetchPending(cur, ctx)
    if (fetchErr) return { done: fetchErr }
    if (ctx.signal.aborted || sessionGen !== ctx.startGen) return { done: CANCELLED }
    return { stack: { rowsById: cur.rowsById, ids: [...cur.ids], date: cur.date, fullAt: now(), mode: 'full', apiTotal: cur.total } }
  }

  function finishEmptyLook(lg, cursorKey, gems) {
    clearLeagueCache(lg, cursorKey)
    if (gems.crowded) {
      log(`look status=200 total=${gems.total} state=crowded`)
      return { ok: true, ready: false, state: 'crowded', total: gems.total }
    }
    log('look status=200 total=0 state=none')
    return { ok: true, ready: false, state: 'none', total: 0 }
  }

  function degradeGemFailure(gems, stack, cachedGemRows) {
    if (!gems.err) return { gems }
    if (gems.err.error === 'auth' || gems.err.error === 'cancelled' || stack.ids.length === 0) {
      return { done: gems.err }
    }
    log(`look gem-degraded err=${gems.err.status ?? gems.err.error}`)
    return { gems: emptyGems(stack.date, true, 0), keepGemCache: cachedGemRows }
  }

  function buildLookContext(lg, acct, signal, startGen) {
    const t = now()
    pruneMap(cursors, t)
    pruneMap(snapshots, t, FULL_SYNC_MS)
    pruneMap(completed, t, SNAPSHOT_REUSE_MS)
    return {
      lg,
      acct,
      cursorKey: `${lg}|${acct.toLowerCase()}`,
      signal,
      startGen,
      home: `${TRADE_BASE}/search/poe2/${encodeURIComponent(lg)}`,
      searchPath: `${TRADE_API}/search/poe2/${encodeURIComponent(lg)}`,
      deadline: t + READ_DEADLINE_MS,
      searchState: { count: 0 },
    }
  }

  function cachedGemRowsFor(cursorKey, startGen, full) {
    if (full) return null
    const snap = freshSnapshotFor(cursorKey, startGen)
    return snap ? snap.gemRowsById || null : null
  }

  async function runLook(lg, signal, startGen, full = false) {
    const acctRes = await account.resolve(signal)
    if (!acctRes.ok) return acctRes
    if (signal.aborted || sessionGen !== startGen) return CANCELLED
    const ctx = buildLookContext(lg, acctRes.account, signal, startGen)
    const cachedGemRows = cachedGemRowsFor(ctx.cursorKey, startGen, full)
    const stackRes = await resolveStackables(ctx, full)
    if (stackRes.done) return stackRes.done
    const { stack } = stackRes

    const gemRaw = await fetchSupportGems(ctx, cachedGemRows, full)
    if (signal.aborted || sessionGen !== startGen) return CANCELLED
    const gemStep = degradeGemFailure(gemRaw, stack, cachedGemRows)
    if (gemStep.done) return gemStep.done
    const { gems } = gemStep
    if (stack.ids.length === 0 && gems.ids.length === 0) {
      return finishEmptyLook(lg, ctx.cursorKey, gems)
    }
    return finishReady(
      lg,
      ctx.cursorKey,
      stack.rowsById,
      stack.ids,
      gems.rowsById,
      gems.ids,
      gems.date || stack.date,
      startGen,
      stack.fullAt,
      stack.mode,
      stack.apiTotal,
      Boolean(gems.crowded),
      gemStep.keepGemCache ?? cachedGemRows,
    )
  }

  /** @param {{ league?: string, full?: boolean }} [p] */
  function look(p = {}) {
    const lg = str(p.league)
    if (!lg) return Promise.resolve({ ok: false, error: 'bad request' })
    const full = Boolean(p.full)
    const signal = drop.signal
    const startGen = sessionGen
    const active = inFlight.get(lg)
    if (active) {
      if (!full || active.full) return active.promise
      return active.promise.then((r) => {
        if (signal.aborted || sessionGen !== startGen) return CANCELLED
        if (!r?.ok && (r?.error === 'auth' || r?.error === 'rate')) return r
        return look({ league: lg, full: true })
      })
    }
    const entry = { full, promise: null }
    entry.promise = runLook(lg, signal, startGen, full).finally(() => {
      if (inFlight.get(lg) === entry) inFlight.delete(lg)
    })
    inFlight.set(lg, entry)
    return entry.promise
  }

  function takeKept(lg, reuse) {
    const kept = completed.get(lg)
    const ttl = reuse ? SNAPSHOT_REUSE_MS : CURSOR_TTL_MS
    if (!kept || kept.gen !== sessionGen || now() - kept.at > ttl) {
      completed.delete(lg)
      return null
    }
    if (!reuse && kept.consumed) return null
    return kept
  }

  /** @param {{ league?: string, force?: boolean, reuse?: boolean }} [p] */
  async function apply(p = {}) {
    const lg = str(p.league)
    if (!lg) return { ok: false, error: 'bad request' }
    const reuse = Boolean(p.reuse)
    const kept = takeKept(lg, reuse)
    if (!kept) return { ok: false, error: 'expired' }
    try {
      // Advance the site Date captured at look time by elapsed time to apply so renderer wait does not inflate skew.
      const data = await postBackend(`${backendUrl()}/api/capital/tab`, {
        league: lg,
        rows: kept.rows,
        server_time: advanceIso(kept.serverTime, now() - kept.at),
        force: Boolean(p.force),
        reapply: reuse,
        gems_truncated: Boolean(kept.gemsTruncated),
      })
      if (!reuse) kept.consumed = true
      log(formatApplyLog(data))
      return { ok: true, ...data }
    } catch (e) {
      const httpStatus = /** @type {any} */ (e)?.httpStatus
      return { ok: false, error: 'backend: ' + String(e?.message || e), unknownCommit: !httpStatus }
    }
  }

  function cancel() {
    drop.abort()
    drop = new AbortController()
    inFlight.clear()
  }

  function reset() {
    sessionGen++
    cancel()
    cursors.clear()
    snapshots.clear()
    completed.clear()
    account.reset()
  }

  return { look, apply, cancel, reset }
}

module.exports = {
  TAB_SPARE,
  MAX_TAB_IDS,
  MAX_GEM_IDS,
  tabQuery,
  supportGemQuery,
  projectTabRows,
  makeCurrencyTabReader,
}
