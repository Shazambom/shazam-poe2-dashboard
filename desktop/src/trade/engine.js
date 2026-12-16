// Live-search engine (Electron main). For each enabled watch: open GGG's live-search
// WebSocket, and on each ping fetch the listing details and emit an enriched ping to the
// renderer. Read-only discovery + the manual teleport POST — strictly human-triggered, no
// auto-buy. See docs/trading-rework-research.md for the locked design decisions.
'use strict'
const { ignored } = require('../ignored.js')
const WebSocket = require('ws')
const { poeRequest, poeJson, cookieHeader, userAgent, ensureTradeSession, tradeSessionRefused } = require('./proxy.js')
const budget = require('./budget.js')

const MAX_SOCKETS = 20          // GGG closes excess live searches with code 1013
const { FETCH_MAX: FETCH_CHUNK, TRADE_ORIGIN, TRADE_BASE, TRADE_API, tradeUrl } = require('./urls.js')   // /fetch takes at most 10 ids per call
const BACKOFF_BASE = 2000
const BACKOFF_MAX = 60000
const UNREACHABLE_WAIT = 60000        // the trade site cannot be reached (offline, a server error): try again in a minute
const RATE_LIMITED_WAIT = 5 * 60000   // it rate limited the handshake: retrying sooner only feeds the limit
const TCP_KEEPALIVE_MS = 30000        // OS-level TCP keepalive (never send ws.ping frames: GGG closes them with 1008)
const LIVE_CONFIRM_MS = 1500          // defer 'live' state until first server frame ({"auth":true}) or 1.5s open so immediate 1013 closes never flash green
const RETRY_1013_JITTER_MS = 5000     // stagger 1013 reconnects so multiple watches don't burst in the same millisecond
const FETCH_RETRY_MS = 1500           // single retry wait on transient 5xx or network error during ping fetch
const MAX_QUEUE_PER_SEARCH = 6        // per-search cap so a noisy watch drops its own oldest excess without starving rare ones
const MAX_CHUNK_AGE_MS = 60000        // discard queued chunks older than a minute (e.g. after a long 429 penalty)
const RATE_LOG_GAP_MS = 30000         // throttle budget/429 telemetry and toasts so bursts never flood telemetry
const sleep = (ms) => new Promise((r) => { setTimeout(() => { r(undefined) }, ms) })

const sockets = new Map()       // itemId -> { itemId, ws, slug, league, searchId, attempts, stopped, queue }
let drainTimer = null
let draining = false
let rrIndex = 0
let lastRateLogAt = 0
let drainBlockedUntil = 0
/** @type {(channel: string, payload: any) => void} */
let _sink = () => {}            // set by index.js: (channel, payload) => webContents.send

// Verbose per-event trace (startSearch / WS open / ping / stop / teleport). Off so production is
// quiet; flip this constant in a dev build to diagnose (no environment switch: CLAUDE.md
// "Configuration"). Failures still log.
const DBG = false
const dlog = (...a) => { if (DBG) console.log(...a) }

// One line per connection event, for beta telemetry (index.js wires it). Never a search id or a cookie.
/** @type {(line: string) => void} */
let _log = () => {}
function setLog(fn) { _log = fn }
const say = (line) => { try { _log(line) } catch (e) { ignored('live-search:log', e) } }

function setSink(fn) { _sink = fn }
function activeCount() { return sockets.size }

function emitState(extra = {}) {
  _sink('trade:engine-state', { active: sockets.size, activeIds: [...sockets.keys()], budgetMax: MAX_SOCKETS, ...extra })
}

async function startSearch(itemId, league, slug, type = 'search') {
  if (sockets.has(itemId)) return { ok: true, already: true }
  if (sockets.size >= MAX_SOCKETS) {
    _sink('trade:engine-error', { itemId, reason: 'budget', message: `Live-search cap reached (${MAX_SOCKETS}/${MAX_SOCKETS}). Stop one first.` })
    return { ok: false, reason: 'budget' }
  }
  dlog(`[trade] startSearch item=${itemId} league="${league}" type=${type} slug=${String(slug).slice(0, 12)}…`)
  const rec = { itemId, ws: null, slug, league, type, searchId: slug, attempts: 0, stopped: false, openedAt: 0, holdMs: 0, confirmTimer: null, liveEmitted: false, pingOkLogged: false, wsMsgLogged: false, queue: [] }
  sockets.set(itemId, rec)
  say(`start live=${sockets.size}`)
  await _connect(itemId)
  emitState()
  return { ok: true }
}

const isLive = (itemId, rec) => !rec.stopped && sockets.get(itemId) === rec

function confirmLive(itemId, rec, ws) {
  clearTimeout(rec.confirmTimer)
  rec.confirmTimer = null
  if (rec.liveEmitted || rec.stopped || rec.ws !== ws) return
  rec.liveEmitted = true
  rec.attempts = 0
  _sink('trade:search-state', { itemId, state: 'live' })
  emitState()
}

// Rejected: no longer live (it leaves the count) and not retried; the renderer offers the reconnect.
function rejected(itemId, rec, closeWs = false) {
  if (!isLive(itemId, rec)) return
  rec.stopped = true
  rec.queue.length = 0
  clearTimeout(rec.timer)
  clearTimeout(rec.confirmTimer)
  rec.confirmTimer = null
  if (closeWs && rec.ws) {
    const ws = rec.ws
    rec.ws = null
    try { ws.terminate() } catch (e) { ignored('live-search:reject-terminate', e) }
  }
  sockets.delete(itemId)
  _sink('trade:search-state', { itemId, state: 'auth', message: 'Reconnect your PoE session' })
  emitState()
}

function parsePingIds(msg) {
  if (!msg || typeof msg !== 'object') return []
  const src = Array.isArray(msg.new) ? msg.new : msg.result
  return (Array.isArray(src) ? src : [src]).filter((id) => typeof id === 'string' && id.length > 0)
}

async function _connect(itemId) {
  const rec = sockets.get(itemId)
  if (!rec || rec.stopped) return
  const url = `${TRADE_ORIGIN.replace(/^https/, 'wss')}${TRADE_API}/live/poe2/${encodeURIComponent(rec.league)}/${rec.searchId}`
  const referer = searchPage(rec)
  let ws
  try {
    // The trade site's own cookies (handoff.js). Without a session nothing is sent and the row asks to
    // reconnect; a site nobody can reach (offline, rate limited) is not a sign-out: the search waits.
    const session = await ensureTradeSession()
    if (rec.stopped || sockets.get(itemId) !== rec) return
    if (session === 'auth') { say('no trade session'); rejected(itemId, rec); return }
    if (session !== 'ok') { say('trade site unreachable'); _scheduleReconnect(itemId, 'trade site unreachable', UNREACHABLE_WAIT); return }
    const cookie = await cookieHeader(TRADE_ORIGIN)
    if (rec.stopped || sockets.get(itemId) !== rec) return
    ws = new WebSocket(url, {
      headers: {
        'Cookie': cookie,
        'User-Agent': userAgent(),
        'Origin': TRADE_ORIGIN,
        'Referer': referer,
      },
      handshakeTimeout: 15000,
    })
  } catch (e) {
    _scheduleReconnect(itemId, `connect failed: ${e.message}`)
    return
  }
  rec.ws = ws

  ws.on('open', () => {
    if (rec.stopped || rec.ws !== ws) return
    rec.openedAt = Date.now()
    rec.liveEmitted = false
    rec.pingOkLogged = false
    rec.wsMsgLogged = false
    try { ws._socket?.setKeepAlive?.(true, TCP_KEEPALIVE_MS) } catch (e) { ignored('live-search:keepalive', e) }
    say(`open live=${sockets.size}`)
    dlog(`[trade] WS OPEN item=${itemId} (live, ${sockets.size}/${MAX_SOCKETS})`)
    clearTimeout(rec.confirmTimer)
    rec.confirmTimer = setTimeout(() => confirmLive(itemId, rec, ws), LIVE_CONFIRM_MS)
  })
  ws.on('message', (buf) => {
    if (rec.stopped || rec.ws !== ws) return
    confirmLive(itemId, rec, ws)
    let msg
    try { msg = JSON.parse(buf.toString()) } catch { return }
    const ids = parsePingIds(msg)
    if (ids.length) {
      dlog(`[trade] PING item=${itemId} ids=${ids.length}`)
      _enqueueChunks(rec, ids)
    } else if (msg && typeof msg === 'object' && msg.auth !== true && !rec.wsMsgLogged) {
      rec.wsMsgLogged = true
      say(`ws-msg keys=${Object.keys(msg).slice(0, 6).join(',')}`)
    }
  })
  ws.on('unexpected-response', (_req, res) => {
    const code = res.statusCode
    console.log(`[trade] WS unexpected-response item=${itemId} HTTP ${code}`)
    if (code === 401 || code === 403) { tradeSessionRefused(); rejected(itemId, rec) }
    else {
      if (code === 429) rec.holdMs = RATE_LIMITED_WAIT   // the close that follows waits this long before the next try
      _sink('trade:search-state', { itemId, state: 'error', message: code === 429 ? 'Rate limited' : `HTTP ${code}` })
    }
    logRejection(res, () => { try { ws.terminate() } catch (e) { ignored('live-search:terminate', e) } })
  })
  ws.on('close', (code, reason) => {
    if (rec.ws !== ws) return
    clearTimeout(rec.confirmTimer)
    rec.confirmTimer = null
    rec.ws = null
    if (rec.stopped) return
    const up = rec.openedAt ? Math.round((Date.now() - rec.openedAt) / 1000) : 0
    if (up >= 10) rec.attempts = 0
    const why = reason ? String(reason).slice(0, 80).replace(/\s+/g, ' ').trim() : ''
    say(`close code=${code} up=${up}s attempt=${rec.attempts + 1}${why ? ` reason=${why}` : ''}`)
    rec.openedAt = 0
    dlog(`[trade] WS close item=${itemId} code=${code}`)
    if (code === 1013) {
      const msg = 'Trade site limited live connections; retrying automatically'
      const wait = Math.min(30000 * 2 ** rec.attempts, RATE_LIMITED_WAIT) + Math.floor(Math.random() * RETRY_1013_JITTER_MS)
      _scheduleReconnect(itemId, msg, wait)
      return
    }
    const hold = rec.holdMs || 0
    rec.holdMs = 0
    _scheduleReconnect(itemId, `closed ${code}`, hold)
  })
  ws.on('error', (e) => {
    console.log(`[trade] WS error item=${itemId}: ${String(e.message || e)}`)
    say(`error ${String(e.message || e).slice(0, 120)}`)
    if (rec.stopped) return   // after an auth rejection or a stop: that state stands
    _sink('trade:search-state', { itemId, state: 'error', message: String(e.message || e) })
  })
}

// Case-insensitive single-header reader (net.request headers can vary in casing or be arrays).
function hdr(headers, name) {
  if (!headers) return null
  const key = Object.keys(headers).find(k => k.toLowerCase() === name)
  const val = key ? headers[key] : null
  return (Array.isArray(val) ? val[0] : val) || null
}

const httpMeta = (headers) => `server=${hdr(headers, 'server') || '-'} cf=${hdr(headers, 'cf-mitigated') || '-'} type=${hdr(headers, 'content-type') || '-'}`

// What the server answered instead of upgrading the socket: status, who answered, and the start of its body.
// `then` runs once the body is read (or after REJECTION_READ_MS), so closing the socket cannot cut it short.
const REJECTION_READ_MS = 1500
function logRejection(res, then) {
  const head = `http ${res.statusCode} ${httpMeta(res.headers)}`
  let body = ''
  let done = false
  let timer = null
  const finish = () => {
    if (done) return
    done = true
    clearTimeout(timer)
    say(`${head} body=${body.slice(0, 200).replace(/\s+/g, ' ')}`)
    then()
  }
  if (typeof res.on !== 'function') { finish(); return }
  timer = setTimeout(finish, REJECTION_READ_MS)
  res.on('data', (chunk) => { if (body.length < 200) body += chunk.toString() })
  res.on('end', finish)
  res.on('close', finish)
  res.on('error', finish)
}

function _scheduleReconnect(itemId, why, minDelay = 0) {
  const rec = sockets.get(itemId)
  if (!rec || rec.stopped) return
  rec.attempts += 1
  const delay = Math.max(minDelay, Math.min(BACKOFF_BASE * 2 ** (rec.attempts - 1), BACKOFF_MAX))
  _sink('trade:search-state', { itemId, state: 'reconnecting', message: why, inMs: delay })
  rec.timer = setTimeout(() => _connect(itemId), delay)
}

const searchPage = (rec) => tradeUrl({ type: 'search', slug: rec.searchId }, rec.league, false)

// What one fetch call asks for. The site's live message is one token (a JWT) standing for its new listings,
// fetched by itself, as the site's own page does; plain listing ids go ten to a call.
function fetchChunks(ids) {
  const out = []
  let plain = []
  for (const id of ids) {
    if (String(id).includes('.')) { out.push([id]); continue }
    if (!plain.length) out.push(plain)
    plain.push(id)
    if (plain.length === FETCH_CHUNK) plain = []
  }
  return out
}

function noteRateLimit(itemId, line, message) {
  const now = Date.now()
  if (lastRateLogAt && now - lastRateLogAt < RATE_LOG_GAP_MS) return
  lastRateLogAt = now
  say(line)
  _sink('trade:engine-error', { itemId, reason: 'rate', message })
}

// Returns 'retry' | 'ok' | 'auth' | { waitMs: number }
async function _handleFetchFailure(itemId, rec, resp, retried, obs) {
  if (resp.status === 429) {
    const secs = Math.max(1, Number(obs?.penalty_remaining_s || hdr(resp.headers, 'retry-after')) || 10)
    noteRateLimit(itemId, `ping http 429 ${httpMeta(resp.headers)} retry=${secs}s`, 'fetch 429')
    return { waitMs: secs * 1000 }
  }
  say(`ping http ${resp.status} ${httpMeta(resp.headers)}`)
  if (resp.status === 401 || resp.status === 403) {
    if (retried.auth) return 'ok'
    retried.auth = true
    if (resp.status === 403) tradeSessionRefused()
    const next = await ensureTradeSession()
    if (!isLive(itemId, rec)) return 'ok'
    if (next === 'ok') return 'retry'
    if (next === 'auth') { rejected(itemId, rec, true); return 'auth' }
    return 'ok'
  }
  if (!retried.transient && resp.status >= 500) {
    retried.transient = true
    await sleep(FETCH_RETRY_MS)
    return isLive(itemId, rec) ? 'retry' : 'ok'
  }
  return 'ok'
}

async function _acquireFetch(itemId, rec) {
  try { await budget.acquire('trade-fetch'); return 0 } catch (e) {
    if (!isLive(itemId, rec)) return 0
    const secs = Math.max(1, Number(e?.retryAfter) || 1)
    noteRateLimit(itemId, `ping budget retry=${secs}s`, e.message)
    return secs * 1000
  }
}

async function _sendFetch(itemId, rec, path, retried) {
  try { return { resp: await poeRequest({ path, referer: searchPage(rec) }), retry: false } } catch (e) {
    say(`ping error ${String(e?.message || e).slice(0, 120)}`)
    if (!retried.transient && isLive(itemId, rec)) {
      retried.transient = true
      await sleep(FETCH_RETRY_MS)
      return { resp: null, retry: isLive(itemId, rec) }
    }
    return { resp: null, retry: false }
  }
}

function _emitFetchResult(itemId, rec, resp) {
  const data = poeJson(resp)
  const emitted = emitPings(itemId, rec, data)
  const raw = data?.result?.length ?? 0
  if (!rec.pingOkLogged || (raw > 0 && emitted === 0)) {
    rec.pingOkLogged = true
    say(`ping ok n=${emitted} raw=${raw}`)
  }
}

// Fetches one chunk (with at most one auth retry and one transient 5xx/network retry).
// Returns 'ok', 'auth', or { waitMs } when rate-limited so the round-robin drainer can re-queue and wait.
async function _fetchChunk(itemId, rec, chunk) {
  const path = `${TRADE_API}/fetch/${chunk.join(',')}?query=${rec.searchId}&realm=poe2`
  const retried = { auth: false, transient: false }
  for (;;) {
    if (!isLive(itemId, rec)) return 'ok'
    const session = await ensureTradeSession()
    if (!isLive(itemId, rec)) return 'ok'
    if (session === 'auth') { say('ping auth'); return 'auth' }   // nothing would be sent: nothing is reserved
    const waitMs = await _acquireFetch(itemId, rec)
    if (!isLive(itemId, rec)) return 'ok'
    if (waitMs > 0) return { waitMs }
    const { resp, retry } = await _sendFetch(itemId, rec, path, retried)
    if (!resp) {
      if (retry) continue
      return 'ok'
    }
    const observed = budget.observe('trade-fetch', resp.status, resp.headers)
    const obs = resp.status === 429 ? await observed : null
    if (!isLive(itemId, rec)) return 'ok'
    if (resp.status < 200 || resp.status >= 300) {
      const outcome = await _handleFetchFailure(itemId, rec, resp, retried, obs)
      if (outcome === 'retry') continue
      return outcome
    }
    _emitFetchResult(itemId, rec, resp)
    return 'ok'
  }
}

function _nextQueued() {
  const list = [...sockets.values()]
  if (!list.length) return null
  const now = Date.now()
  for (let i = 0; i < list.length; i++) {
    const idx = (rrIndex + i) % list.length
    const rec = list[idx]
    while (rec.queue.length && now - rec.queue[0].at > MAX_CHUNK_AGE_MS) rec.queue.shift()
    if (!rec.stopped && rec.queue.length) {
      rrIndex = (idx + 1) % list.length
      return { rec, entry: rec.queue.shift() }
    }
  }
  return null
}

function _scheduleDrain(ms) {
  clearTimeout(drainTimer)
  drainBlockedUntil = Date.now() + ms
  drainTimer = setTimeout(() => {
    drainTimer = null
    drainBlockedUntil = 0
    _drain().catch((e) => {
      say(`ping error ${String(e?.message || e).slice(0, 120)}`)
      console.log('[trade] fetch error:', String(e))
    })
  }, ms)
}

function _kickDrain() {
  if (draining || drainTimer) return
  const wait = drainBlockedUntil - Date.now()
  if (wait > 0) { _scheduleDrain(wait); return }
  _drain().catch((e) => {
    say(`ping error ${String(e?.message || e).slice(0, 120)}`)
    console.log('[trade] fetch error:', String(e))
  })
}

async function _drain() {
  if (draining) return
  draining = true
  try {
    for (;;) {
      const next = _nextQueued()
      if (!next) return
      const { rec, entry } = next
      const outcome = await _fetchChunk(rec.itemId, rec, entry.chunk)
      if (outcome && typeof outcome === 'object' && outcome.waitMs) {
        if (isLive(rec.itemId, rec) && Date.now() - entry.at <= MAX_CHUNK_AGE_MS && rec.queue.length < MAX_QUEUE_PER_SEARCH) {
          rec.queue.unshift(entry)
        }
        if (sockets.size > 0) _scheduleDrain(outcome.waitMs)
        return
      }
      if (outcome === 'auth') return
    }
  } finally {
    draining = false
  }
}

function _enqueueChunks(rec, ids) {
  const now = Date.now()
  for (const chunk of fetchChunks(ids)) {
    rec.queue.push({ chunk, at: now })
    if (rec.queue.length > MAX_QUEUE_PER_SEARCH) rec.queue.shift()
  }
  _kickDrain()
}

// One ping per fetched listing.
function emitPings(itemId, rec, data) {
  let n = 0
  for (const r of (data?.result || [])) {
    const ping = _normalize(itemId, rec, r)
    if (!ping) continue
    _sink('trade:ping', ping)
    n++
    if (n === 1) dlog(`[trade] fetched ${data.result.length}; ping="${ping.item?.name || ping.item?.typeLine}" ${ping.price ? ping.price.amount + ' ' + ping.price.currency : ''} ${ping.online} token=${ping.token ? 'yes' : 'NO'}`)
  }
  return n
}

// A whisper/hideout token's expiry (its JWT exp, in ms), 0 when absent or unreadable.
function tokenExpiry(token) {
  let tokenExp = 0
  try { if (token) tokenExp = (JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).exp || 0) * 1000 } catch (e) { ignored('live-search:token-exp', e) }
  return tokenExp
}

const pingItem = (item) => ({ name: item.name || '', typeLine: item.typeLine || item.baseType || '', icon: item.icon || '' })

// Shape the fetch result into the renderer Ping.
function _normalize(itemId, rec, r) {
  if (!r || !r.listing) return null
  const L = r.listing
  const price = L.price ? { amount: L.price.amount, currency: L.price.currency } : null
  const acct = L.account || {}
  const online = acct.online ? (acct.online.status === 'afk' ? 'afk' : 'online') : 'offline'
  const item = r.item || {}
  const token = L.hideout_token || L.whisper_token || null
  const tokenExp = tokenExpiry(token)
  return {
    pingId: `p_${itemId}_${r.id}`,
    itemId, searchId: rec.searchId, listingId: r.id,
    item: pingItem(item),
    price,
    account: acct.name || acct.lastCharacterName || '',
    online,
    indexedAt: L.indexed ? Date.parse(L.indexed) : Date.now(),
    receivedAt: Date.now(),
    token, tokenExp,
    flags: { gone: Boolean(r.gone), inDemand: Boolean(L.in_demand) },
  }
}

function stopSearch(itemId) {
  const rec = sockets.get(itemId)
  if (!rec) return
  rec.stopped = true
  rec.queue.length = 0
  clearTimeout(rec.timer)
  clearTimeout(rec.confirmTimer)
  rec.confirmTimer = null
  try { rec.ws?.close() } catch (e) { ignored('live-search:close', e) }
  sockets.delete(itemId)
  if (sockets.size === 0) { clearTimeout(drainTimer); drainTimer = null }
  dlog(`[trade] stopSearch item=${itemId} (live ${sockets.size}/${MAX_SOCKETS})`)
  emitState()
}

function stopAll() {
  for (const id of [...sockets.keys()]) stopSearch(id)
  clearTimeout(drainTimer)
  drainTimer = null
  drainBlockedUntil = 0
  rrIndex = 0
  lastRateLogAt = 0
}

function teleportResult(resp, parsed) {
  if (!parsed) {
    return { success: false, status: resp.status, error: 'bad-response', message: `Unexpected response (HTTP ${resp.status})` }
  }
  const out = { success: Boolean(parsed.success), status: resp.status }
  if (typeof parsed.continue === 'string' && parsed.continue) out.continue = parsed.continue
  if (typeof parsed.error?.message === 'string' && parsed.error.message) out.message = parsed.error.message
  if (typeof parsed.error?.code === 'number') out.errorCode = parsed.error.code
  return out
}

function logTeleportFailure(resp, parsed) {
  if (resp.status >= 200 && resp.status < 300 && parsed && !parsed.error) return
  // For JSON responses log only structured error code/message so response tokens (e.g. `continue`) never enter telemetry.
  const detail = parsed
    ? `code=${parsed.error?.code ?? '-'} msg=${String(parsed.error?.message || '').slice(0, 160).replace(/\s+/g, ' ')}`
    : `body=${String(resp.body || '').slice(0, 160).replace(/\s+/g, ' ')}`
  say(`teleport http ${resp.status} ${httpMeta(resp.headers)} ${detail}`)
}

// The manual teleport (the PingButton's one click). One call per human click; POST the
// hideout_token (and optional in-demand `continue` token on a second click) to travel to the
// seller's hideout. Logs failures to beta telemetry (never tokens or cookies).
async function teleport(token, cont) {
  if (await ensureTradeSession() === 'auth') {
    say('teleport auth status=401')
    return { success: false, status: 401 }   // nothing would be sent: nothing is reserved
  }
  try { await budget.acquire('trade-whisper') } catch (e) { say(`teleport budget retry=${e?.retryAfter || 30}s`); throw e }
  let resp
  try {
    resp = await poeRequest({
      method: 'POST', path: `${TRADE_API}/whisper`,
      body: cont ? { token, continue: cont } : { token }, referer: TRADE_BASE,
    })
  } catch (e) {
    say(`teleport error ${String(e?.message || e).slice(0, 120)}`)
    throw e
  }
  if (resp.status === 429) {
    const obs = await budget.observe('trade-whisper', resp.status, resp.headers)
    const retryAfter = Math.max(1, Math.ceil(obs?.penalty_remaining_s || 30))
    say(`teleport http 429 ${httpMeta(resp.headers)} retry=${retryAfter}`)
    throw new budget.RateLimitError(retryAfter)
  }
  budget.observe('trade-whisper', resp.status, resp.headers)
  const parsed = poeJson(resp)
  logTeleportFailure(resp, parsed)
  dlog(`[trade] teleport -> HTTP ${resp.status} success=${Boolean(parsed?.success)}`)
  return teleportResult(resp, parsed)
}

module.exports = { setSink, setLog, startSearch, stopSearch, stopAll, teleport, activeCount, emitState }
