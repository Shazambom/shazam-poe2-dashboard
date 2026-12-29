// The trade tap: Electron's debugger listening to an embedded trade window (owner, 2026-10-02), CDP
// Network domain only. It reads the responses the page already received — its search, its listings'
// prices, the site's price-filter options — and passes on a projection over `trade:tap`. No account,
// stash, token, whisper or item data ever leaves main. It sends nothing to the site and nothing to the
// page: only Network.enable and Network.getResponseBody (a Page.reload sent to a webview reloads the whole
// app). Any failure is silence; consumers show nothing. Attached to every trade webview from
// app.on('web-contents-created'); consumers filter by wcId, as the navigation events already are.
'use strict'
const { ignored } = require('../ignored.js')
const { projectRows } = require('./listings.js')

const CHANNEL = 'trade:tap'
const ALLOWED = new Set(['Network.enable', 'Network.getResponseBody'])
const { TRADE_ORIGIN, TRADE_API } = require('./urls.js')
const HOST = `${TRADE_ORIGIN}${TRADE_API}/`
const SEARCH = /^search\/poe2\/([^/?#]+)$/
const LOAD = /^search\/poe2\/[^/?#]+\/[^/?#]+(?:\?.*)?$/   // the page opening a saved search by its id
const FETCH = /^fetch\/[^?]+\?(.*)$/

let _options = null   // the site's price options, replayed to windows attached later (data/filters may be cached)
const _listeners = new Set()

function onTapEvent(fn) {
  if (typeof fn !== 'function') return () => {}
  _listeners.add(fn)
  return () => { _listeners.delete(fn) }
}

function _send(dbg, method, params) {
  if (!ALLOWED.has(method)) throw new Error(`${method} not allowed`)
  return dbg.sendCommand(method, params)
}

const parse = (s) => { try { return JSON.parse(s) } catch { return null } }

function kindOf(url) {
  if (!String(url).startsWith(HOST)) return null
  const rest = url.slice(HOST.length)
  const s = rest.match(SEARCH)
  if (s) { try { return { kind: 'search', league: decodeURIComponent(s[1]) } } catch { return null } }   // a malformed escape: ignored
  if (LOAD.test(rest)) return { kind: 'load' }
  const f = rest.match(FETCH)
  if (f) return { kind: 'fetch', searchId: new URLSearchParams(f[1]).get('query') }
  if (rest === 'data/filters') return { kind: 'options' }
  return null
}

// The projections: only what the consumers need.
function projectSearch(k, req, res, wcId) {
  const body = parse(req.postData)
  if (!body?.query || typeof res?.id !== 'string' || !Array.isArray(res.result)) return null
  return { kind: 'search', wcId, league: k.league, id: res.id, body, ids: res.result, total: Number(res.total) || 0 }
}
function projectFetch(k, res, wcId) {
  if (!k.searchId || !Array.isArray(res?.result)) return null
  return { kind: 'fetch', wcId, searchId: k.searchId, rows: projectRows(res) }
}
function projectOptions(res, wcId) {
  const price = (res?.result || []).find(g => g?.id === 'trade_filters')?.filters?.find(f => f?.id === 'price')?.option?.options
  if (!Array.isArray(price)) return null
  _options = price.filter(o => typeof o?.id === 'string' && o.id).map(o => ({ id: o.id, text: String(o.text ?? o.id) }))
  return { kind: 'options', wcId, price: _options }
}
function project(k, req, res, wcId) {
  if (k.kind === 'search') return projectSearch(k, req, res, wcId)
  if (k.kind === 'fetch') return projectFetch(k, res, wcId)
  return projectOptions(res, wcId)
}

// The page itself was rate limited: one line for beta telemetry (the budget's name, never the search).
const header = (h, name) => Object.entries(h || {}).find(([k]) => k.toLowerCase() === name)?.[1]
function note429(policy, response, log) {
  if (response?.status !== 429) return
  log(`tap 429 ${policy} retry-after=${header(response.headers, 'retry-after') ?? '-'}`)
}
// The wait shown to the user when the budget could not say (the backend is the one reader of the site's
// rate-limit headers: CLAUDE.md, budget.js observe).
const DEFAULT_PENALTY_S = 60
const POLICY_OF = { search: 'trade-search', load: 'trade-search', fetch: 'trade-fetch' }

// contents: a webview's webContents. send(channel, payload) reaches the window; log(line) is beta telemetry.
// observe(policy, status, headers): the page's own search/fetch rate-limit headers, into the shared budget.
/**
 * @param {{ id: number, debugger: Electron.Debugger, once?: Electron.WebContents['once'] }} contents
 * @param {(channel: string, payload: any) => void} send
 * @param {(line: string) => void} [log]
 * @param {(policy: string, status: number, headers: Record<string, any>) => any} [observe]
 */
function attachTap(contents, send, log = () => {}, observe = () => {}) {
  const dbg = contents.debugger
  const wcId = contents.id
  const pending = new Map()   // requestId → { kind…, postData }
  const emit = (p) => {
    try { send(CHANNEL, p) } catch (e) { ignored('tap:send', e) }
    for (const fn of _listeners) {
      try { fn(p) } catch (e) { ignored('tap:listener', e) }
    }
  }

  const onRequest = (p) => {
    const k = kindOf(p?.request?.url)
    if (k) pending.set(p.requestId, { k, postData: p.request.postData })
  }
  const onResponse = (p) => {
    const r = pending.get(p?.requestId)
    const policy = r && POLICY_OF[r.k.kind]
    if (!policy) return
    const res = p.response || {}
    note429(policy, res, log)
    // A cached response carries an old rate-limit reading: only what the site just answered is current.
    if (res.fromDiskCache || res.fromPrefetchCache || res.fromServiceWorker) return
    let held = null
    try { held = observe(policy, res.status, res.headers || {}) } catch (e) { ignored('tap:observe', e) }
    if (res.status !== 429) return
    // The window says so and waits (WorkspaceView): the page itself only shows an empty form. The wait is the
    // budget's answer to the report just made.
    const load = r.k.kind === 'load'
    Promise.resolve(held).catch(() => null).then((a) => {
      const s = Math.ceil(Number(a?.penalty_remaining_s))
      emit({ kind: 'limited', wcId, policy, load, retryAfterS: s > 0 ? s : DEFAULT_PENALTY_S })
    }).catch((e) => ignored('tap:limited', e))
  }
  let closed = false
  const onFinished = (p) => {
    const r = pending.get(p?.requestId)
    if (!r) return
    pending.delete(p.requestId)
    if (r.k.kind === 'load') return   // watched for its rate-limit answer only: the body is the search the row already holds
    _send(dbg, 'Network.getResponseBody', { requestId: p.requestId }).then((b) => {
      if (closed) return
      const text = b?.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b?.body
      const out = project(r.k, r, parse(text), wcId)
      if (out) emit(out)
    }, (e) => ignored('tap:response-body', e)).catch((e) => ignored('tap:project', e))
  }
  const onMessage = (_e, method, p) => {
    if (method === 'Network.requestWillBeSent') onRequest(p)
    else if (method === 'Network.responseReceived') onResponse(p)
    else if (method === 'Network.loadingFailed') pending.delete(p?.requestId)
    else if (method === 'Network.loadingFinished') onFinished(p)
  }

  const attach = () => {
    try {
      dbg.attach('1.3')
      _send(dbg, 'Network.enable', { maxResourceBufferSize: 4e6, maxTotalBufferSize: 2e7 }).catch((e) => ignored('tap:network-enable', e))
      log(`tap attach wc=${wcId}`)
      if (_options) emit({ kind: 'options', wcId, price: _options })
      return true
    } catch (e) { log(`tap attach-fail wc=${wcId} ${String(e?.message || e).slice(0, 80)}`); return false }
  }

  dbg.on('message', onMessage)
  dbg.on('detach', (_e, reason) => {
    pending.clear()
    log(`tap detach wc=${wcId} reason=${reason}`)
    if (reason === 'target closed') { closed = true; emit({ kind: 'closed', wcId }); return }     // a remount/eviction: drop TAP state cleanly
    contents.once?.('devtools-closed', () => { if (!dbg.isAttached?.()) attach() })
  })
  attach()
}

module.exports = { attachTap, onTapEvent, CHANNEL, _send, _resetForTests: () => { _options = null; _listeners.clear() } }
