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

const sockets = new Map()       // itemId -> { ws, slug, league, searchId, attempts, stopped }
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
  const rec = { ws: null, slug, league, type, searchId: slug, attempts: 0, stopped: false, openedAt: 0, holdMs: 0 }
  sockets.set(itemId, rec)
  say(`start live=${sockets.size}`)
  await _connect(itemId)
  emitState()
  return { ok: true }
}

// Rejected: no longer live (it leaves the count) and not retried; the renderer offers the reconnect.
function rejected(itemId, rec) {
  rec.stopped = true
  clearTimeout(rec.timer)
  if (sockets.get(itemId) === rec) sockets.delete(itemId)
  _sink('trade:search-state', { itemId, state: 'auth', message: 'Reconnect your PoE session' })
  emitState()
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
    ws = new WebSocket(url, {
      headers: {
        'Cookie': await cookieHeader(TRADE_ORIGIN),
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
    rec.attempts = 0
    rec.openedAt = Date.now()
    say(`open live=${sockets.size}`)
    dlog(`[trade] WS OPEN item=${itemId} (live, ${sockets.size}/${MAX_SOCKETS})`)
    _sink('trade:search-state', { itemId, state: 'live' })
    emitState()
  })
  ws.on('message', (buf) => {
    let msg
    try { msg = JSON.parse(buf.toString()) } catch { return }
    const ids = Array.isArray(msg.new) ? msg.new : (msg.result ? [msg.result] : [])
    if (ids.length) { dlog(`[trade] PING item=${itemId} ids=${ids.length}`); _onPingIds(itemId, ids).catch(e => console.log('[trade] fetch error:', String(e))) }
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
  ws.on('close', (code) => {
    rec.ws = null
    if (rec.stopped) return
    say(`close code=${code} up=${rec.openedAt ? Math.round((Date.now() - rec.openedAt) / 1000) : 0}s attempt=${rec.attempts + 1}`)
    rec.openedAt = 0
    dlog(`[trade] WS close item=${itemId} code=${code}`)
    if (code === 1013) { _sink('trade:search-state', { itemId, state: 'error', message: 'Too many live searches' }); _scheduleReconnect(itemId, '1013', 30000); return }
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

async function _onPingIds(itemId, ids) {
  const rec = sockets.get(itemId)
  if (!rec) return
  for (const chunk of fetchChunks(ids)) {
    if (await ensureTradeSession() === 'auth') return   // nothing would be sent: nothing is reserved
    try { await budget.acquire('trade-fetch') } catch (e) { _sink('trade:engine-error', { itemId, reason: 'rate', message: e.message }); return }
    const path = `${TRADE_API}/fetch/${chunk.join(',')}?query=${rec.searchId}&realm=poe2`
    const resp = await poeRequest({ path, referer: searchPage(rec) })
    budget.observe('trade-fetch', resp.status, resp.headers)
    if (resp.status === 429) { _sink('trade:engine-error', { itemId, reason: 'rate', message: 'fetch 429' }); return }
    emitPings(itemId, rec, poeJson(resp))
  }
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
  clearTimeout(rec.timer)
  try { rec.ws?.close() } catch (e) { ignored('live-search:close', e) }
  sockets.delete(itemId)
  dlog(`[trade] stopSearch item=${itemId} (live ${sockets.size}/${MAX_SOCKETS})`)
  emitState()
}

function stopAll() { for (const id of [...sockets.keys()]) stopSearch(id) }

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
