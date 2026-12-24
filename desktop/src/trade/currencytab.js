// Stash -> Currency tab auto-sync: reads the player's public unpriced currency listings through
// their logged-in session under the shared rate budget at spare: 0.7 (leaving >=1 slot free for
// live search on every window), keeps complete sanitized rows in main memory, and posts them
// loopback to POST /api/capital/tab inside StashView's short apply critical section.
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

const TAB_SPARE = 0.7              // measured: 0.5 starves live pings ~3.8s on 6:4:10; 0.7 leaves 0.0s
const MAX_TAB_IDS = 200            // desc (100) U asc (100); >200 refuses as 'crowded' rather than guessing
const READ_DEADLINE_MS = 120_000   // max wall time spent waiting on our own budget per look
const WAIT_CAP_MS = 10_000
const CURSOR_TTL_MS = 5 * 60_000
const MAX_CURSORS = 4
const CURRENCY_FRAME = 5

// The ONE sanctioned query builder omitting INSTANT_BUYOUT: unpriced public stash items are
// never securable. Pinned by desktop/test/currencytab.test.mjs.
function tabQuery(account, dir = 'desc') {
  return {
    query: {
      status: { option: 'any' },
      filters: {
        type_filters: { filters: { category: { option: 'currency' } } },
        trade_filters: {
          filters: {
            account: { input: account },
            sale_type: { option: 'unpriced' },
          },
        },
      },
    },
    sort: { indexed: dir === 'asc' ? 'asc' : 'desc' },
  }
}

const str = (v) => (typeof v === 'string' ? v.trim() : '')

function validCurrencyItem(x) {
  if (!x || x.gone === true) return false
  const ls = x.listing
  const it = x.item
  if (!ls || !it || ls.price != null) return false
  if (it.frameType !== CURRENCY_FRAME || str(it.name) || it.identified === false) return false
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
  const max = Number.isFinite(Number(it.maxStackSize)) ? Math.max(0, Math.trunc(Number(it.maxStackSize))) : 0
  const qty = Number.isFinite(Number(it.stackSize)) ? Math.trunc(Number(it.stackSize)) : (max > 0 ? 1 : 0)
  return qty > 0 ? { qty, max } : null
}

function projectTabRow(x) {
  if (!validCurrencyItem(x)) return null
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
    frame: CURRENCY_FRAME,
    icon: str(x.item.icon) || null,
    at: str(x.listing.indexed) || null,
  }
}

// Keep ONLY minimal currency fields for backend tab isolation; strip account, whisper, tokens, mods.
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
  return { searchId: data?.id, ids, total }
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
  const inFlight = new Map()   // league -> Promise
  const cursors = new Map()    // `${league}|${acctLower}` -> { searchId, ids, total, rowsById, date, at }
  const completed = new Map()  // league -> { rows, serverTime, total, at, gen }

  function pruneMap(map, t) {
    for (const [k, v] of map) if (t - v.at > CURSOR_TTL_MS) map.delete(k)
    while (map.size > MAX_CURSORS) map.delete(map.keys().next().value)
  }

  async function budgetedLoop(policy, req, signal, deadline) {
    for (;;) {
      if (signal.aborted) return CANCELLED
      const r = await budgeted(bDeps, policy, req, { spare: TAB_SPARE })
      if (signal.aborted) return CANCELLED
      // Only wait out refusals from our own local budget (status == null). Never retry a real 429.
      if (!r.ok && r.error === 'rate' && r.status == null) {
        const remaining = deadline - now()
        if (remaining <= 0) return r
        const ms = Math.min(WAIT_CAP_MS, remaining, Math.max(250, (Number(r.retryAfter) || 2) * 1000))
        await wait(ms, signal)
        if (signal.aborted) return CANCELLED
        continue
      }
      return r
    }
  }

  async function searchPage(acct, dir, home, searchPath, signal, deadline) {
    const res = await budgetedLoop(SEARCH_POLICY, {
      method: 'POST', path: searchPath, body: tabQuery(acct, dir), referer: home,
    }, signal, deadline)
    if (!res.ok) {
      if (res.error === 'auth') account.reset()
      log(`look status=${res.status ?? res.error} step=search-${dir}`)
    }
    return res
  }

  async function startSearch(lg, acct, home, searchPath, signal, deadline) {
    const s1 = await searchPage(acct, 'desc', home, searchPath, signal, deadline)
    if (!s1.ok) return { done: s1 }
    const p1 = searchIdsOf(s1.data)
    if (p1.total === 0) {
      completed.delete(lg)
      log('look status=200 total=0 state=none')
      return { done: { ok: true, ready: false, state: 'none', total: 0 } }
    }
    if (p1.total > MAX_TAB_IDS) {
      completed.delete(lg)
      log(`look status=200 total=${p1.total} state=crowded`)
      return { done: { ok: true, ready: false, state: 'crowded', total: p1.total } }
    }
    if (!p1.searchId || !SEARCH_ID.test(String(p1.searchId))) {
      return { done: { ok: false, error: 'incomplete' } }
    }
    const ids = [...p1.ids]
    let dateHeader = s1.date || null
    if (p1.total > ids.length) {
      const s2 = await searchPage(acct, 'asc', home, searchPath, signal, deadline)
      if (!s2.ok) return { done: s2 }
      const seen = new Set(ids)
      for (const id of searchIdsOf(s2.data).ids) if (!seen.has(id)) { seen.add(id); ids.push(id) }
      dateHeader = s2.date || dateHeader
    }
    if (ids.length !== p1.total) {
      log(`look incomplete unique=${ids.length} total=${p1.total}`)
      return { done: { ok: false, error: 'incomplete' } }
    }
    return { cur: { searchId: p1.searchId, ids, total: p1.total, rowsById: new Map(), date: dateHeader, at: now() } }
  }

  async function fetchRemaining(cur, cursorKey, home, signal, startGen, deadline) {
    const pendingIds = cur.ids.filter((id) => !cur.rowsById.has(id))
    for (let i = 0; i < pendingIds.length; i += FETCH_MAX) {
      if (signal.aborted || sessionGen !== startGen) return CANCELLED
      const batch = pendingIds.slice(i, i + FETCH_MAX)
      const f = await budgetedLoop(FETCH_POLICY, {
        method: 'GET',
        path: `${TRADE_API}/fetch/${batch.join(',')}?query=${cur.searchId}&realm=poe2`,
        referer: `${home}/${cur.searchId}`,
      }, signal, deadline)
      if (!f.ok) {
        if (f.error === 'auth') { account.reset(); cursors.delete(cursorKey) }
        else if (f.status === 400 || f.status === 404) cursors.delete(cursorKey)
        log(`look status=${f.status ?? f.error} step=fetch fetched=${cur.rowsById.size}/${cur.total}`)
        return f
      }
      const { mapped, missingIds } = projectTabRows(f.data, batch)
      if (missingIds.length > 0) {
        cursors.delete(cursorKey)
        log(`look incomplete missing=${missingIds.length}`)
        return { ok: false, error: 'incomplete' }
      }
      for (let j = 0; j < batch.length; j++) cur.rowsById.set(batch[j], mapped[j] || null)
      if (f.date) cur.date = f.date
      cur.at = now()
    }
    return null
  }

  async function runLook(lg, signal, startGen) {
    const acctRes = await account.resolve(signal)
    if (!acctRes.ok) return acctRes
    if (signal.aborted || sessionGen !== startGen) return CANCELLED
    const acct = acctRes.account
    const cursorKey = `${lg}|${acct.toLowerCase()}`
    const home = `${TRADE_BASE}/search/poe2/${encodeURIComponent(lg)}`
    const searchPath = `${TRADE_API}/search/poe2/${encodeURIComponent(lg)}`
    const deadline = now() + READ_DEADLINE_MS

    pruneMap(cursors, now())
    let cur = cursors.get(cursorKey) || null
    if (!cur) {
      const started = await startSearch(lg, acct, home, searchPath, signal, deadline)
      if (started.done) return started.done
      cur = started.cur
      cursors.set(cursorKey, cur)
    }

    const fetchErr = await fetchRemaining(cur, cursorKey, home, signal, startGen, deadline)
    if (fetchErr) return fetchErr
    if (signal.aborted || sessionGen !== startGen) return CANCELLED

    const allRows = cur.ids.map((id) => cur.rowsById.get(id)).filter(Boolean)
    cursors.delete(cursorKey)
    completed.set(lg, {
      rows: allRows,
      serverTime: toIsoDate(cur.date),
      total: cur.total,
      at: now(),
      gen: startGen,
    })
    log(`look status=200 total=${cur.total} currency_rows=${allRows.length}`)
    return { ok: true, ready: true, state: 'ready', total: cur.total, count: allRows.length }
  }

  /** @param {{ league?: string }} [p] */
  function look(p = {}) {
    const lg = str(p.league)
    if (!lg) return Promise.resolve({ ok: false, error: 'bad request' })
    if (inFlight.has(lg)) return inFlight.get(lg)
    const signal = drop.signal
    const startGen = sessionGen
    const req = runLook(lg, signal, startGen).finally(() => {
      if (inFlight.get(lg) === req) inFlight.delete(lg)
    })
    inFlight.set(lg, req)
    return req
  }

  /** @param {{ league?: string, force?: boolean }} [p] */
  async function apply(p = {}) {
    const lg = str(p.league)
    if (!lg) return { ok: false, error: 'bad request' }
    const kept = completed.get(lg)
    if (!kept || kept.gen !== sessionGen || now() - kept.at > CURSOR_TTL_MS) {
      completed.delete(lg)
      return { ok: false, error: 'expired' }
    }
    try {
      // Advance the site Date captured at look time by elapsed time to apply so renderer wait does not inflate skew.
      const data = await postBackend(`${backendUrl()}/api/capital/tab`, {
        league: lg,
        rows: kept.rows,
        server_time: advanceIso(kept.serverTime, now() - kept.at),
        force: Boolean(p.force),
      })
      completed.delete(lg)
      log(`apply state=${data?.state || 'ok'} changed=${Object.keys(data?.changed || {}).length}`)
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
    completed.clear()
    account.reset()
  }

  return { look, apply, cancel, reset }
}

module.exports = {
  TAB_SPARE,
  MAX_TAB_IDS,
  tabQuery,
  projectTabRows,
  makeCurrencyTabReader,
}
