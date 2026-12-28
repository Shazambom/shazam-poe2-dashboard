// PoE2 trade API access from the Electron MAIN process. This is the ONLY path that can
// reach GGG's Cloudflare-gated internal trade API: net.request on the defaultSession sends
// both POESESSID and cf_clearance with the matching User-Agent. The backend (bare POESESSID)
// would be 403'd. Pattern from Exiled-Exchange-2's main/src/proxy.ts. Contract-clean: it's
// the user's own session hitting GGG's sites, never our server.
// Two sites (urls.js): the trade API lives on pathofexile2.com, which has its own cookies, handed
// over from the pathofexile.com sign-in (handoff.js); the account pages stay on pathofexile.com.
'use strict'
const { app, net, session, BrowserWindow } = require('electron')
const { ignored } = require('../ignored.js')
const { POE_ORIGIN: POE, TRADE_ORIGIN, TRADE_BASE, originFor } = require('./urls.js')
const { makeHandoff, pageVerdict } = require('./handoff.js')

let _cfHookInstalled = false
// Cloudflare marks cf_clearance `Partitioned`; net.request won't persist a partitioned
// cookie back into the jar, so strip the attribute on the way in (EE2's exact fix).
function installCloudflareCookieFix() {
  if (_cfHookInstalled) return
  _cfHookInstalled = true
  try {
    session.defaultSession.webRequest.onHeadersReceived({ urls: ['https://*.pathofexile.com/*', 'https://pathofexile2.com/*', 'https://*.pathofexile2.com/*'] }, (details, cb) => {
      const h = details.responseHeaders || {}
      const key = Object.keys(h).find(k => k.toLowerCase() === 'set-cookie')
      if (key && Array.isArray(h[key])) h[key] = h[key].map(c => c.replace(/;\s*Partitioned/ig, ''))
      cb({ responseHeaders: h })
    })
  } catch (e) { console.log('[trade] cf cookie hook failed:', String(e)) }
}

function userAgent() {
  // The UA cf_clearance is bound to. app.userAgentFallback is the app-wide default all
  // sessions use unless overridden, i.e. what the login window presented.
  return app.userAgentFallback || session.defaultSession.getUserAgent?.() || ''
}

// The cookies a site gets, as a header (the live socket is opened outside the browser session).
async function cookieHeader(url) {
  const cs = await session.defaultSession.cookies.get({ url })
  return cs.filter(c => c.value).map(c => `${c.name}=${c.value}`).join('; ')
}

// One request through the user's session, to the site that owns the path. Returns { status, headers, body }.
function send({ method = 'GET', path, body = null, referer = null, accept = 'application/json', xhr = true }) {
  const origin = originFor(path)
  return new Promise((resolve, reject) => {
    const request = net.request({ method, url: origin + path, session: session.defaultSession, useSessionCookies: true })
    request.setHeader('User-Agent', userAgent())
    request.setHeader('Accept', accept)
    request.setHeader('Origin', origin)
    request.setHeader('Referer', referer || (origin === TRADE_ORIGIN ? TRADE_BASE : `${POE}/`))
    if (xhr) request.setHeader('X-Requested-With', 'XMLHttpRequest')   // omitting -> 403 code 6 on whisper
    if (body != null) request.setHeader('Content-Type', 'application/json')
    const chunks = []
    request.on('response', (res) => {
      res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    request.on('error', reject)
    if (body != null) request.write(JSON.stringify(body))
    request.end()
  })
}

// --- the sign-in handoff to the trade site (handoff.js) ---
const HANDOFF_WAIT_MS = 30000          // a handoff nobody sees
const HANDOFF_SHOWN_WAIT_MS = 180000   // one the user is looking at (a check only a person can pass, or a login)
const HANDOFF_SHOW_AFTER_MS = 8000     // a connect the user started shows its page when it has not finished by then
const HANDOFF_TICK_MS = 1000
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms) })
// The trade site's session cookie is in the jar. Free to read: nothing is sent.
async function hasTradeSession() {
  const cs = await session.defaultSession.cookies.get({ url: TRADE_ORIGIN, name: 'POESESSID' })
  return cs.some(c => c.value)
}
// The wait is over: the window was closed, the app's own window is gone (this one must not keep the app
// alive), or the time is up (longer for a page the user is looking at).
const handoffOver = (w, waited) => w.isDestroyed() || BrowserWindow.getAllWindows().length === 1
  || waited > (w.isVisible() ? HANDOFF_SHOWN_WAIT_MS : HANDOFF_WAIT_MS)
// Load the trade page and answer how it ended (handoff.js pageVerdict reads what the window shows each
// second; the site is never asked). Hidden, unless the user started it (show): then it appears once it is
// clearly not finishing by itself, and closing it ends the wait.
async function openTradePage(url, { show = false } = {}) {
  // sandbox and contextIsolation are Electron 45's defaults for a window without nodeIntegration, stated.
  const w = new BrowserWindow({ show: false, width: 1100, height: 800, title: 'Path of Exile 2 Trade',
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
  const wc = w.webContents
  wc.setAudioMuted(true)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  let failed = false
  wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => { if (isMainFrame && code !== -3) failed = true })   // -3: a navigation replaced by the next one
  let error = false   // the page now showing was answered with an HTTP error (not a sign-in, not the search)
  wc.on('did-navigate', (_e, _url, code) => { error = Number(code) >= 400 })
  const started = Date.now()
  const seen = []
  try {
    w.loadURL(url).catch((e) => ignored('handoff:load', e))
    for (;;) {
      await sleep(HANDOFF_TICK_MS)
      const waited = Date.now() - started
      const over = handoffOver(w, waited)
      if (!w.isDestroyed()) seen.push({ url: wc.getURL(), loading: wc.isLoading(), title: wc.getTitle(), cookie: await hasTradeSession().catch(() => false), failed, error })
      // A page the user is looking at may rest on the login form: they can sign in there.
      const verdict = pageVerdict(seen, { over })
      if (over || verdict === 'ok' || (verdict && !w.isVisible())) return verdict
      if (show && !w.isVisible() && waited > HANDOFF_SHOW_AFTER_MS) w.show()
    }
  } finally {
    if (!w.isDestroyed()) w.destroy()
  }
}
const handoff = makeHandoff({ hasSession: hasTradeSession, openPage: openTradePage, log: (line) => require('../telemetry.js').installLog('live', line) })
/**
 * What is known about this session on the trade site ('ok' | 'auth' | 'unreachable'), handing it over first if needed.
 * @param {{ interactive?: boolean }} [opts]
 */
const ensureTradeSession = (opts) => handoff.ensure(opts)
// The user signed in or out: the next trade request hands the session over again.
const resetTradeSession = () => handoff.reset()
// The trade site refused this session (a request or the live socket): hand it over again before the next request.
const tradeSessionRefused = () => handoff.refused()
// Whether the trade site cookie is present AND not currently doubted by handoff (respects handoff.refused()).
const hasTrustedTradeSession = async () => handoff.isTrusted() && await hasTradeSession()

// Perform a request through the user's session. `path` is an absolute path like "/api/trade/search/poe2/Standard";
// a trade-API path goes to the trade site, after the sign-in handoff. Returns { status, headers, body }.
async function poeRequest(req) {
  const trade = originFor(req.path) === TRADE_ORIGIN
  // Without a session on the trade site nothing is sent: the caller gets the refusal it would have got.
  // A site nobody can reach is still tried, so the caller sees the real error or status, as it always did.
  if (trade && await ensureTradeSession() === 'auth') return { status: 401, headers: {}, body: '' }
  const resp = await send(req)
  if (trade && (resp.status === 401 || resp.status === 403)) handoff.refused()
  return resp
}

function poeJson(resp) {
  try { return JSON.parse(resp.body) } catch { return null }
}

module.exports = { installCloudflareCookieFix, poeRequest, poeJson, cookieHeader, userAgent, ensureTradeSession, hasTrustedTradeSession, resetTradeSession, tradeSessionRefused }
