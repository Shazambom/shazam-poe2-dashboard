// PoE2 Dashboard desktop shell.
//
// Architecture (borrowed from Exiled Exchange 2 / awakened-poe-trade):
//   * a tiny local HTTP server serves the built frontend and proxies /api + /callback
//     to whichever backend is active, so the web app runs completely unmodified;
//   * the backend is the bundled local binary (PyInstaller, data in the user's app-data
//     dir); only an unpackaged dev launch without a binary points at a dev server;
//   * being Chromium, we ARE the browser: the PoE login happens in our own window and
//     the HttpOnly POESESSID is read from our session and handed to the backend.
'use strict'
const { ignored } = require('./ignored.js')
const { backendFetch, allowDevBackend, localBackendTarget } = require('./local-backend.js')
const { loadSettings, updateSettings } = require('./settings-store.js')
const { windowBackdrop, applyWindowTheme } = require('./window-theme.js')
const { app, BrowserWindow, Menu, Notification, clipboard, dialog, ipcMain, session, shell, nativeTheme } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const telemetry = require('./telemetry.js')
const { loginConfirmedAt, SIGNED_IN_PROBE, LOGIN_POLL_MS } = require('./poelogin.js')
const { postItemText, postQuery } = require('./dev-ee2-telemetry.js')   // beta/dev-gated inside installLog
const { makeRing } = require('./feedback/ring.js')
const { applyChannel } = require('./updater-channel.js')
const { runGracefulUpdateInstall } = require('./update-install.js')
const { createRespawner, onceGone } = require('./respawn.js')
const { boot } = require('./startup.js')
const { serveStatic } = require('./ui-files.js')
const { makeExporter } = require('./export-file.js')

// Log rings for "Report a problem" (local only — a report is a file the user drags into Discord):
// every console.log line of this process, the updater's lines, and the backend's output tail.
const mainRing = makeRing(200)
const updRing = makeRing(40)
let bkBuf = ''   // rolling tail of backend stdout/stderr (crash telemetry posts the last 3000 chars)
{ const orig = console.log; console.log = (...a) => { mainRing.push(a.map(x => (typeof x === 'string' ? x : String(x))).join(' ')); orig(...a) } }
const feedbackSources = () => ({ main: mainRing.lines(), backend: bkBuf, updater: updRing.lines() })

// GGG's two sites (trade/urls.js): the account on pathofexile.com, PoE2 trade on pathofexile2.com.
const { POE_ORIGIN: POE, TRADE_ORIGIN, isPoeUrl } = require('./trade/urls.js')
// Keep the whole login redirect chain in-app: pathofexile.com AND the Steam OpenID
// hosts it bounces through (steamcommunity.com / steampowered.com). Modeled on how
// ExiledExchange2 lets the Steam redirect complete in-window on the shared session.
const isAuthUrl = (url) =>
  isPoeUrl(url) || /^https:\/\/([a-z0-9-]+\.)*(steamcommunity|steampowered)\.com\//i.test(String(url))
const LOCAL_BACKEND_PORT = 8210
const DEFAULTS = { betaChannel: false, theme: 'vault' }
// DEV ONLY: where an unpackaged launch without a bundled binary finds a backend.
const DEV_BACKEND_URL = process.env.ARBITER_DEV_BACKEND_URL || telemetry.SHAZAM
// The window backdrop is painted before any CSS loads, keyed by the UI theme preset the renderer last
// chose (mirrored into desktop-settings.json); `trade` (behind the embedded trade site) is shared.
const BACKDROP = { get window() { return windowBackdrop(settings) }, trade: '#0c0d10' }

const settingsPath = () => path.join(app.getPath('userData'), 'desktop-settings.json')
/** @type {{ betaChannel: boolean, theme: string, customBackdrop?: string, focusHotkey?: string }} */
const settings = loadSettings(settingsPath, DEFAULTS)
// Changes and saves settings now (synchronous: a change made just before quit is kept). False when the
// write failed; the settings then keep their old values, so memory never claims what the disk does not hold.
const changeSettings = (patch) => updateSettings(settingsPath, settings, patch)

let win = null
let backendProc = null
let backendUrl = null          // where /api actually lives
let backendKind = 'local'      // 'local' | 'dev' (unpackaged launch against a dev server)
let uiUrl = null

// ---------------------------------------------------------------- backend
// What startup reads from disk (the backend binary, its data dir, the market seed, the sidecar, the UI
// bundle) and the order it needs, in startup.js. Resources are packed under process.resourcesPath
// (extraResources) or, in dev, beside src/. `stopped`: a quit that began while startup was reading the
// disk keeps the backend from being spawned after it.
const startupEnv = {
  fs: fs.promises, resourcesPath: process.resourcesPath, appRoot: path.join(__dirname, '..'), platform: process.platform,
  dataDir: () => path.join(app.getPath('userData'), 'data'), log: (...a) => console.log(...a),
  stopped: () => backendStopping,
}

async function waitFor(url, tries = 240) {
  for (let i = 0; i < tries; i++) {
    try { const r = await backendFetch(url, { signal: AbortSignal.timeout(1500) }); if (r.ok) return true } catch (e) { ignored('backend:wait', e) }
    await new Promise(r => { setTimeout(r, i < 10 ? 100 : i < 25 ? 250 : 500) })
  }
  return false
}

// Are we on the beta (dev) channel? Beta builds carry a `-beta.N` prerelease tag AND the user opted
// in via Settings. ALL diagnostics telemetry is GATED on this (owner directive 2026-09-16): live on
// beta / in dev, silent in a stable packaged build — including the updater's own lines. There is
// one sender (telemetry.installLog) and this is its one gate.
const isBetaVersion = () => /-beta\./.test(app.getVersion())
const onBetaChannel = () => Boolean(settings.betaChannel) || isBetaVersion()
const diagTelemetryOn = () => !app.isPackaged || onBetaChannel()
telemetry.configure({ enabled: diagTelemetryOn, version: () => app.getVersion() })

// Beta-only diagnostics: the bundled backend's spawn/exit/first-bind on machines we can't touch
// (Windows). Posts only backend stdout/stderr (no secrets/keystrokes/clipboard).
const bkLog = (m) => telemetry.installLog('backend', m)

// The desktop app is FULLY SELF-CONTAINED: it runs its own bundled backend + local
// DB and NEVER calls the server for data. The ONLY permitted outbound calls are the
// auto-updater (electron-updater → GitHub Releases) and update telemetry (installlog).
// The bundled market snapshot it seeds from (startup.js findMarketSeed) is build-time only — the
// desktop contract (server only for updates) is unaffected.

// DEV DIAGNOSTIC (beta/dev only): probe the heavy-analytics pipeline REPEATEDLY so we see
// job progression on Windows — whether 'done' appears or jobs stay wedged at 'running'.
function probeAnalytics(localUrl) {
  for (const delay of [60000, 150000, 300000]) {
    const t = setTimeout(async () => {
      try {
        const r = await backendFetch(`${localUrl}/api/diag`, { signal: AbortSignal.timeout(8000) })
        const d = await r.json()
        bkLog(`analytics@${Math.round(delay / 1000)}s ${JSON.stringify(d.analytics || {})}`)
      } catch (e) { bkLog(`analytics-probe-failed ${String(e && e.message || e)}`) }
    }, delay)
    if (t.unref) t.unref()
  }
}

// See DESKTOP_CONTRACT in the docs.
// Spawn the bundled backend from the plan startup.js found (binary, data dir, seed, sidecar).
function launchBackend({ bin, dataDir, marketSeed, sidecarBin }) {
  // Restarted when it dies on its own (respawn.js); never after stopBackend().
  const respawner = backendRespawner = createRespawner({ start: () => startOnce() })
  const gone = (why) => {
    backendProc = null
    const wait = respawner.exited({ requested: backendStopping })
    if (wait != null) bkLog(`restarting in ${wait / 1000}s (${why})`)
  }
  // A spawn that throws (a bad path, EACCES) is a failed start: retried like a crash, never an
  // uncaught exception in the main process.
  const startOnce = () => {
    respawner.started()
    try { launch() } catch (e) { bkLog(`spawn-threw ${String(e && e.message || e)}`); gone('spawn threw') }
  }
  const launch = () => {
    backendProc = spawn(bin, [], {
      // ARBITER_PARENT_PID lets the backend die with us if Electron hard-crashes (parent-pid
      // watchdog); the web/server env never sets it, so servers are unaffected.
      env: { ...process.env, DATA_DIR: dataDir, PORT: String(LOCAL_BACKEND_PORT), MARKET_SEED: marketSeed,
             SIDECAR_BIN: sidecarBin, ARBITER_PARENT_PID: String(process.pid),
             ARBITER_VERSION: app.getVersion(),
             // Diagnostics telemetry (backend + sidecar) fires only on the beta/dev channel.
             ARBITER_TELEMETRY: diagTelemetryOn() ? '1' : '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // DEV DIAGNOSTIC: keep a rolling tail of backend output so a crash/hang on Windows is visible.
    const capture = (d) => { bkBuf = (bkBuf + String(d)).slice(-65536); console.log('[backend]', String(d).trimEnd()) }
    backendProc.stdout.on('data', capture)
    backendProc.stderr.on('data', capture)
    backendProc.on('error', e => bkLog(`proc-error ${String(e && e.message || e)}`))
    // Gone = exited, or never started (a spawn error emits no 'exit').
    onceGone(backendProc, ({ code, signal, error }) => {
      console.log('[backend] exited', code, signal, error || '')
      // The output tail is for crashes. On an exit we asked for (quit / update install) it is only
      // access-log noise — it was half of every telemetry window — so post the one line without it.
      if (backendStopping) bkLog(`EXITED code=${code} signal=${signal} (requested)`)
      else bkLog(`EXITED code=${code} signal=${signal}${error ? ` error=${error}` : ''}\n--- output tail ---\n${bkBuf.slice(-3000)}`)
      gone(error ? `spawn failed: ${error}` : 'exited')
    })
  }
  startOnce()
}

// Wait for the spawned backend and settle backendUrl; with no plan (no bundled binary), a dev
// launch points at the dev server and a packaged one stays local.
async function backendReady(plan) {
  const localUrl = `http://127.0.0.1:${LOCAL_BACKEND_PORT}`
  if (plan) {
    const { bin } = plan
    const t0 = Date.now()
    if (await waitFor(`${localUrl}/api/health`, 240)) {   // ~2min: cover a slow first-boot re-seed before declaring failure
      bkLog(`bound after ${Math.round((Date.now() - t0) / 1000)}s`)
      if (diagTelemetryOn()) probeAnalytics(localUrl)
      backendUrl = localUrl
      backendKind = 'local'
      return
    }
    // Never bound within the wait window: report whether it's still alive (hung) or gone (crashed),
    // with the output tail showing where it stalled — this is the data we were missing.
    bkLog(`NOT-BOUND after ${Math.round((Date.now() - t0) / 1000)}s proc=${backendProc ? 'alive' : 'exited'} bin=${bin}\n--- output tail ---\n${bkBuf.slice(-3000)}`)
    console.log('[backend] bundled backend failed to come up')
  } else if (!app.isPackaged) {
    // DEV ONLY (never a shipped build): no bundled binary present, so point at the
    // dev server for convenience. Packaged apps must never reach here.
    backendUrl = DEV_BACKEND_URL
    backendKind = 'dev'
    allowDevBackend(DEV_BACKEND_URL, { isPackaged: app.isPackaged })
    return
  }
  // Shipped app stays local even if the backend is down — we never fall back to the
  // server. Requests will fail visibly rather than silently phone home.
  backendUrl = localUrl
  backendKind = 'local'
}

let backendStopping = false    // set by stopBackend(): an exit that follows is expected, not a crash; startup spawns nothing after it
let backendRespawner = null    // restarts a backend that dies on its own (respawn.js)
function stopBackend() {
  backendRespawner?.stop()
  backendStopping = true
  if (!backendProc) return
  const pid = backendProc.pid
  // Kill the whole backend tree. On Windows a plain .kill() can leave the child
  // running, which then locks the install dir and breaks the next update — so force
  // the tree down with taskkill /T /F.
  try {
    if (process.platform === 'win32' && pid) {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      backendProc.kill()
    }
  } catch (e) { ignored('backend:kill', e) }
  backendProc = null
}

// ------------------------------------------------------- local UI server
function startUiServer(dist) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname.startsWith('/api/') || u.pathname === '/callback') {
      // Only ever the local backend (or the dev one an unpackaged run registered): local-backend.js decides.
      const target = localBackendTarget(backendUrl)
      if (!target) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'not the local backend' }))
        return
      }
      const opts = {
        hostname: target.hostname, port: target.port || 80,
        path: u.pathname + u.search, method: req.method,
        headers: { ...req.headers, host: target.host },
      }
      const p = http.request(opts, r => {
        res.writeHead(r.statusCode, r.headers)
        r.pipe(res)                       // streams SSE chunk-by-chunk
      })
      p.on('error', e => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ detail: `backend unreachable: ${e.message}` })) })
      req.pipe(p)
      return
    }
    // A file of the bundle: looked up without blocking main; the /api proxy above never waits on it.
    // A file that cannot be sent is answered (404/500) and logged, never thrown (ui-files.js).
    void serveStatic(fs, dist, u.pathname, res, (e) => ignored('ui:serve-file', e))
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      uiUrl = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`
      console.log(`[ui] serving ${dist} at ${uiUrl} -> backend ${backendUrl} (${backendKind})`)
      resolve()
    })
  })
}

// ------------------------------------------------------------ PoE session
async function getPoeCookie() {
  const cs = await session.defaultSession.cookies.get({ url: POE, name: 'POESESSID' })
  return cs.length && cs[0].value ? cs[0].value : null
}

async function postSession(cookie) {
  try {
    const r = await backendFetch(`${backendUrl}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie, label: `desktop app (${backendKind})` }),
    })
    const body = await r.json().catch(() => ({}))
    return { ok: r.ok, message: body.message || body.detail || `HTTP ${r.status}` }
  } catch (e) { return { ok: false, message: String(e.message || e) } }
}

// Full connect flow as a promise: load the site's /login in our own window and finish only when
// the site lands on a signed-in page (poelogin.js). A session that is already good redirects at
// once, so the window never shows; otherwise the form appears and the user signs in. Never
// short-circuit on a cookie: anonymous visitors get a POESESSID too (owner, 2026-10-07).
// Resolves with the backend's verdict so callers (menu OR the in-page button
// via IPC) can show it however they like.
// Beta-only login diagnostics, so we can see WHY a login (e.g. Steam SSO) fails on a machine we
// can't touch: the login window's navigation chain + console (never the cookie).
const reportLogin = (lines) => telemetry.installLog('login', lines, { max: 20000 })

function connectPoeFlow() {
  return new Promise((resolve) => {
    // sandbox and contextIsolation are Electron 45's defaults for this window (no nodeIntegration), stated.
    const login = new BrowserWindow({ width: 1100, height: 800, parent: win, show: false, title: 'Log in to Path of Exile',
      webPreferences: { sandbox: true, contextIsolation: true } })
    const buf = [`ua=${login.webContents.getUserAgent()}`]
    const wc = login.webContents
    // Keep the GGG/Steam login redirect chain inside the app (child popups inherit
    // this window's session, so cookies still land in defaultSession); only send
    // genuinely-external links out. This is what stops Steam opening in Firefox.
    wc.setWindowOpenHandler(({ url }) => {
      log(`popup ${url}`)
      if (isAuthUrl(url)) return { action: 'allow' }
      shell.openExternal(url); return { action: 'deny' }
    })
    const log = (m) => { const t = new Date().toISOString().slice(11, 19); buf.push(`${t} ${m}`) }
    wc.on('did-start-navigation', (_e, u, inPage, isMain) => { if (isMain) log(`nav-start ${u}`) })
    wc.on('did-redirect-navigation', (_e, u) => log(`redirect ${u}`))
    wc.on('did-navigate-in-page', (_e, u, isMain) => { if (isMain) log(`in-page ${u}`) })
    wc.on('did-fail-load', (_e, code, desc, u) => { log(`FAIL-LOAD ${code} ${desc} ${u}`); if (!login.isDestroyed()) login.show() })
    wc.on('console-message', ({ level, message }) => log(`console[${level}] ${String(message).slice(0, 300)}`))
    let settled = false, confirmed = false
    const finish = (result) => { if (!settled) { settled = true; reportLogin(buf); resolve(result) } }
    const show = () => { if (!login.isDestroyed() && !login.isVisible()) login.show() }
    // The page says whether it is signed in (its log-out link / "Logged in as"): "not /login" is not proof — Forgot
    // password, Register and the logo all leave /login signed out. Probed when the DOM is ready and then every
    // LOGIN_POLL_MS (a login ends with a redirect, a Steam hop or an in-page change; one probe at navigation time
    // ran before the page existed). Claim first, so two overlapping probes cannot both post.
    let probing = false
    const probe = async (why) => {
      if (confirmed || probing || login.isDestroyed()) return
      const u = wc.getURL()
      if (!loginConfirmedAt(u)) { show(); return }
      probing = true
      try {
        const signedIn = await wc.executeJavaScript(SIGNED_IN_PROBE, true).catch(() => false)
        const cookie = signedIn ? await getPoeCookie() : null
        if (!cookie) { log(`${why}: ${signedIn ? 'signed-in page without a session cookie' : 'not signed in'} at ${u}`); show(); return }
        confirmed = true
        clearInterval(poll)
        log('login confirmed -> posting to backend')
        const r = await postSession(cookie)
        if (!login.isDestroyed()) login.close()
        finish(r)
      } finally { probing = false }
    }
    wc.on('did-navigate', (_e, u) => { log(`navigated ${u}`); if (!loginConfirmedAt(u)) show() })
    wc.on('dom-ready', () => probe('dom-ready'))
    const poll = setInterval(() => probe('poll'), LOGIN_POLL_MS)
    login.on('closed', () => {
      clearInterval(poll)
      log('login window closed')
      if (!confirmed) finish({ ok: false, message: 'Login window closed before signing in.' })
    })
    login.loadURL(`${POE}/login`)
  })
}

// The PoE sign-in changed: forget whose shop this is, and hand the session over to the trade site again.
function sessionChanged() {
  try { require('./trade').resetMerchantAccount() } catch (e) { ignored('trade:reset-merchant-account', e) }
  try { require('./trade/proxy.js').resetTradeSession() } catch (e) { ignored('trade:reset-session', e) }
}

// The user just connected: hand the session to the trade site now, where they can see it if it needs them.
// Not awaited: Connect answers as soon as the sign-in is known, and the requests that follow wait on this handoff.
function connected() {
  sessionChanged()
  try { require('./trade/proxy.js').ensureTradeSession({ interactive: true }).catch((e) => ignored('trade:handoff', e)) } catch (e) { ignored('trade:handoff', e) }
  reloadTradeWebviews()
}

async function connectPoeSession() {   // menu entry point: adds dialogs
  const r = await connectPoeFlow()
  if (r.ok) connected()
  dialog.showMessageBox(win, { message: r.ok ? `✓ ${r.message}` : `Failed: ${r.message}` })
  if (r.ok) win?.webContents.reload()
}

ipcMain.handle('app-version', () => app.getVersion())

// OS notifications from the MAIN process: on macOS a renderer (HTML5) Notification carries no app
// identity and is easy for the system to suppress; a main-process one shows as "Arbiter" in
// Notification Center (and triggers the one-time allow prompt), and a click raises the window.
// The renderer picks the family/channel rules (lib/notifications.js); this only delivers.
ipcMain.handle('notify', (_e, { title, body, tag } = {}) => {
  if (!Notification.isSupported()) { console.log('[notify] not supported on this OS'); return false }
  try {
    const n = new Notification({ title: String(title || 'Arbiter'), body: String(body || ''), silent: true })
    n.on('click', () => { try { if (win) { if (win.isMinimized()) { win.restore() } win.show(); win.focus(); win.webContents.send('notify:click', tag) } } catch (e) { ignored('notify:click', e) } })
    n.on('show', () => console.log('[notify] shown:', title))
    n.on('failed', (_ev, err) => console.log('[notify] failed:', err))
    n.show()
    return true
  } catch (e) { console.log('[notify] error:', String(e)); return false }
})

ipcMain.handle('open-login', () => shell.openExternal(`${POE}/login`))

ipcMain.handle('poe-connect', async () => {
  const r = await connectPoeFlow()
  if (r.ok) connected()   // native login lands in defaultSession; refresh an open Trade tab
  return r
})

// Reload every embedded Trade <webview> so it picks up a freshly-connected session.
function reloadTradeWebviews() {
  try {
    require('electron').webContents.getAllWebContents()
      .filter(c => c.getType() === 'webview')
      .forEach(c => { try { c.reload() } catch (e) { ignored('trade-webviews:reload', e) } })
  } catch (e) { ignored('trade-webviews:reload-all', e) }
}

// A pasted POESESSID reaches only the backend; mirror it into the Electron session
// so the embedded Trade site (which uses defaultSession) is logged in too.
ipcMain.handle('poe-set-cookie', async (_e, cookie) => {
  if (!cookie) return { ok: false, message: 'empty cookie' }
  try {
    await session.defaultSession.cookies.set({
      url: POE, name: 'POESESSID', value: String(cookie).trim(),
      domain: '.pathofexile.com', path: '/', secure: true, httpOnly: true,
      sameSite: 'lax', expirationDate: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
    })
    connected()
    return { ok: true }
  } catch (e) { return { ok: false, message: String(e.message || e) } }
})

// Open a trade-site search in its own window, sharing the app's PoE session so
// you're already logged in and GGG's live search just works. Human-driven only.
ipcMain.handle('open-trade', (_e, url) => {
  if (!isPoeUrl(url)) return false
  const w = new BrowserWindow({ width: 1280, height: 900, title: 'Path of Exile — Trade',
    backgroundColor: BACKDROP.trade, webPreferences: { sandbox: true, contextIsolation: true, zoomFactor: 1 } })   // contextIsolation: Electron's default, stated
  w.loadURL(url)
  return true
})

// ---------------------------------------------------------------- updates
// Renderer-driven, seamless: auto-download in the background with progress, then the
// in-app Update button installs in place (quitAndInstall) — no download page, no
// manual binary. Fully in-place on Windows; unsigned macOS can't hot-swap (Squirrel
// requires a signed+notarized app), so mac reports the state but the swap needs a
// Developer ID cert — drop `identity: null` in package.json once one exists.
let _autoUpdater = null
let _flushedForQuit = false   // set once the workspace flush ran — or when an update is installing
let _installingUpdate = false // true while update:install is closing windows before quitAndInstall
let _updateDownloaded = false // stops the 30-min poll from re-triggering available/downloaded
let _latestVersion = null
const IS_MAC = process.platform === 'darwin'

function _emitUpdate(state) {
  try { win?.webContents.send('update:status', state) } catch (e) { ignored('update:send-status', e) }
}

const updLog = (m) => { updRing.push(m); telemetry.installLog('update', m) }   // updater diagnostics (beta/dev only, like all telemetry)

// Unsigned macOS builds can't hot-swap via Squirrel.Mac (it requires a signed+notarized
// app), so quitAndInstall would just quit WITHOUT installing — which read as "the app
// closed and nothing happened". On macOS we therefore skip the in-place flow entirely and
// open the DMG for a manual drag-install; Windows (NSIS) installs in place fine.
// Updates now come from GitHub Releases (electron-updater `github` provider). The Mac
// manual-install flow opens the DMG asset attached to that release's `desktop-v<v>` tag.
const GH_RELEASES = 'https://github.com/Shazambom/shazam-poe2-dashboard/releases/download'
// Stable releases are tagged `desktop-v<ver>`; beta releases use the bare semver `<ver>` tag (so
// electron-updater's prerelease channel path can parse it — the desktop-v prefix fails semver.valid).
function relTag(v) { return /-beta\./.test(v) ? v : `desktop-v${v}` }
function macDmgUrl(v) { return `${GH_RELEASES}/${relTag(v)}/Arbiter-${v}-arm64.dmg` }

function _applyChannel(au) {
  _updateDownloaded = false
  const beta = onBetaChannel()
  try { applyChannel(au, beta) } catch (e) { ignored('update:apply-channel', e) }
  return beta
}

function setupUpdates() {
  if (!app.isPackaged) return
  try {
    const { autoUpdater } = require('electron-updater')
    _autoUpdater = autoUpdater
    autoUpdater.autoDownload = !IS_MAC          // Win: pull in background. Mac: no Squirrel apply, so skip.
    autoUpdater.autoInstallOnAppQuit = !IS_MAC
    // Channel: stable reads latest.yml; beta (dev) reads beta.yml + accepts GitHub pre-releases. The
    // beta releases are `x.y.z-beta.N` prereleases so stable users (allowPrerelease=false) never see them.
    _applyChannel(autoUpdater)
    autoUpdater.on('checking-for-update', () => { updLog('checking'); _emitUpdate({ phase: 'checking' }) })
    autoUpdater.on('update-not-available', (info) => { updLog(`not-available (latest=${info?.version})`); _emitUpdate({ phase: 'none' }) })
    autoUpdater.on('update-available', (info) => {
      _latestVersion = info?.version
      updLog(`available ${info?.version}`)
      // Mac: offer a manual DMG install immediately (no background download). Win: downloading.
      _emitUpdate(IS_MAC ? { phase: 'manual', version: info?.version } : { phase: 'downloading', version: info?.version, percent: 0 })
    })
    autoUpdater.on('download-progress', (p) => _emitUpdate({ phase: 'downloading', percent: Math.round(p.percent) }))
    autoUpdater.on('update-downloaded', (info) => {
      _updateDownloaded = true
      _latestVersion = info?.version
      updLog(`downloaded ${info?.version}`)
      _emitUpdate({ phase: 'ready', version: info?.version })
    })
    autoUpdater.on('error', (e) => {
      const msg = String(e?.message || e)
      updLog(`ERROR ${msg}`); console.log('[updater]', String(e))
      // An empty channel is not a failure: on the beta channel before the first beta is published,
      // GitHub has no beta.yml → "No published versions" / 404. Treat as "up to date", not an error,
      // so opting into beta never shows a scary error when the channel is simply empty.
      const benign = /No published versions|404|Cannot find (channel|latest)|ENOTFOUND|net::/i.test(msg)
      _emitUpdate(benign ? { phase: 'none' } : { phase: 'error', message: msg })
    })
    updLog('startup check')
    autoUpdater.checkForUpdates().catch((e) => updLog(`check-threw ${String(e.message || e)}`))
    setInterval(() => {
      if (!_updateDownloaded) autoUpdater.checkForUpdates().catch((e) => ignored('update:check', e))
    }, 30 * 60 * 1000)
  } catch (e) { console.log('[updater] disabled:', String(e)) }
}

ipcMain.handle('update:check', () => { try { _autoUpdater?.checkForUpdates() } catch (e) { ignored('update:check', e) } })
// Beta/dev channel opt-in (persisted). `locked` = the running build is itself a -beta build, so the
// toggle can't be turned off from here (you'd need to reinstall a stable build); we surface that.
// `tweaks` = the one beta-or-dev gate (diagTelemetryOn): the renderer shows tweakers' knobs by it (lib/tweaks.js).
ipcMain.handle('update:getChannel', () => ({ beta: onBetaChannel(), locked: isBetaVersion(), tweaks: diagTelemetryOn() }))
ipcMain.handle('update:setChannel', (_e, beta) => {
  // A switch that could not be saved did not happen: the renderer, on this rejection, re-reads the channel.
  if (!changeSettings({ betaChannel: Boolean(beta) })) throw new Error('the release channel could not be saved')
  if (_autoUpdater) { _applyChannel(_autoUpdater); _autoUpdater.checkForUpdates().catch((e) => ignored('update:check', e)) }
  return { beta: onBetaChannel(), locked: isBetaVersion(), tweaks: diagTelemetryOn() }
})
// UI theme (colour only): remember it so the next launch paints the right backdrop before CSS, and
// recolour the current window's gutter now. Presets and custom hexes are handled in window-theme.js.
ipcMain.handle('ui:setTheme', (_e, id, backdrop) => applyWindowTheme(id, backdrop, changeSettings, win))
function flushWorkspaceForUpdate() {
  if (!win || win.isDestroyed()) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ipcMain.removeListener('ws:flushed', finish)
      resolve()
    }
    const timer = setTimeout(finish, 400)
    ipcMain.once('ws:flushed', finish)
    try { win.webContents.send('ws:flush') } catch (e) { ignored('quit:flush-workspace', e); finish() }
  })
}

ipcMain.handle('update:install', async () => {
  if (IS_MAC) {
    // Can't hot-swap unsigned — open the DMG in the browser for a manual install; keep the
    // app running so the user isn't left staring at a closed window.
    const url = macDmgUrl(_latestVersion || app.getVersion())
    try { require('electron').shell.openExternal(url) } catch (e) { _emitUpdate({ phase: 'error', message: String(e) }) }
    updLog(`mac-manual-open ${url}`)
    _emitUpdate({ phase: 'manual', version: _latestVersion })
    return
  }
  if (_installingUpdate) return
  _installingUpdate = true
  // Windows: flush workspace, stop uiohook/trade/diag/backend, and close every BrowserWindow
  // cleanly BEFORE calling quitAndInstall so Chromium releases its GPU process cleanly instead of
  // getting hit by NSIS preInit mid-teardown. Silent (isSilent=true) keeps NSIS self-heal off.
  updLog('install-clicked (win silent quitAndInstall)')
  _flushedForQuit = true
  await runGracefulUpdateInstall({
    flushWorkspace: flushWorkspaceForUpdate,
    stopAll,
    getWindows: () => BrowserWindow.getAllWindows(),
    quitAndInstall: () => { _autoUpdater?.quitAndInstall(true, true) },
    onError: (e) => {
      _installingUpdate = false
      updLog(`quitAndInstall-threw ${String(e)}`)
      _emitUpdate({ phase: 'error', message: String(e) })
      if (!BrowserWindow.getAllWindows().length) app.quit()
    },
  })
})

// ------------------------------------------------------------------- menu
// Zoom is pinned to 1 everywhere (menu.js explains the bug); this resets any guest that drifted.
function resetTradeZoom() {
  try {
    require('electron').webContents.getAllWebContents().forEach(c => { try { c.setZoomLevel(0); c.setZoomFactor(1) } catch (e) { ignored('zoom:reset-contents', e) } })
  } catch (e) { ignored('zoom:reset-all', e) }
}

function buildMenu() {
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const arbiter = [
    { label: 'Connect PoE trade session…', click: connectPoeSession },
    { label: 'Log out of pathofexile.com', click: async () => {
        await session.defaultSession.clearStorageData({ origin: POE })
        await session.defaultSession.clearStorageData({ origin: TRADE_ORIGIN })
        sessionChanged()
        dialog.showMessageBox(win, { message: 'Cleared the pathofexile.com login.' })
      } },
    { type: 'separator' },
    { label: `Backend: ${backendKind === 'local' ? 'local (this machine)' : 'dev server'}`, enabled: false },
    { type: 'separator' },
    { label: 'Open data folder', click: () => shell.openPath(path.join(app.getPath('userData'), 'data')) },
    { label: 'Check for updates', click: () => { try { _autoUpdater?.checkForUpdates() } catch (e) { ignored('update:check', e) } } },
  ]
  const { buildMenuTemplate } = require('./menu.js')
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate({ arbiter, resetTradeZoom })))
}

// ------------------------------------------- EE2 integration (presence-driven)
// Self-contained LISTENING layer for Exiled-Exchange-2. NO settings toggle:
// presence IS the switch. The manager self-gates — if EE2 isn't installed it
// stays dormant (and re-checks periodically); if EE2 is present it aligns to
// EE2's own hotkeys via a passive uiohook hook, with a clipboard fallback.
// Best-effort: any failure here is swallowed and the rest of the app is
// unaffected. Local-only (no network) by construction.
let _ee2 = null
let _history = null          // the ExiledExchange2 History consumer (ee2-history/index.js)
let _unwatchEe2Config = null
async function startEe2Integration() {
  if (_ee2) return
  try {
    const { ExiledExchangeIntegration } = require('./integrations/exiled-exchange')
    const { attachEe2Telemetry } = require('./dev-ee2-telemetry')   // DEV diagnostic (see CLAUDE.md)
    _ee2 = new ExiledExchangeIntegration()
    attachEe2Telemetry(_ee2)  // beta/dev only (gated in telemetry.js): report hooks so we can verify remotely
    // The actions layer (roadmap §9): every item-checked → worker → one IngestIntent to the renderer.
    // The package is untouched; this attaches beside it. Telemetry goes through the one gated sender.
    try {
      const { createHistoryConsumer } = require('./ee2-history')
      const { spawnWorker } = require('./ee2-history/worker-host.js')
      const { readPrefs } = require('./ee2-history/prefs.js')
      _history = createHistoryConsumer({
        manager: _ee2, worker: { spawn: spawnWorker }, prefs: readPrefs,
        send: win && !win.isDestroyed() && !win.webContents.isLoading() ? (ch, p) => { try { win.webContents.send(ch, p) } catch (e) { ignored('ee2-history:send', e) } } : null,
        log: (line) => telemetry.installLog('ee2', line),
        hint: (policy) => { try { require('./trade/budget.js').hint(policy) } catch (e) { ignored('ee2-history:budget-hint', e) } },   // 4-B shared GGG budget
        onBuilt: postQuery,
      })
      try { _unwatchEe2Config = require('./integrations/exiled-exchange/ee2-config.js').watchConfig(() => _history?.invalidatePrefs()) } catch (e) { ignored('ee2-config:watch', e) }
    } catch (e) { console.log('[ee2-history] disabled:', String(e)); _history = null }
    await _ee2.start()
  } catch (e) { console.log('[ee2] integration disabled:', String(e)); _ee2 = null }
}
function stopEe2Integration() {
  try { _unwatchEe2Config?.() } catch (e) { ignored('ee2-config:unwatch', e) }; _unwatchEe2Config = null
  try { _history?.stop() } catch (e) { ignored('ee2-history:stop', e) }; _history = null
  try { _ee2?.stop() } catch (e) { ignored('ee2:stop', e) }
  _ee2 = null
}

// Renderer ↔ history consumer (batch 3). The renderer owns the setting; main only skips builds.
ipcMain.on('ee2:set-enabled', (_e, p) => { _history?.setEnabled(p?.enabled !== false) })
ipcMain.on('ee2:set-search', (_e, p) => { _history?.setSearchPrefs(p) })
ipcMain.handle('ee2:status', () => (_history ? _history.status() : { present: false, running: false, configRead: false, leagueId: null, warm: false, enabled: true }))
ipcMain.on('trade:ingest-ack', (_e, ack) => { if (ack && ack.result === 'dropped') telemetry.installLog('ee2', `ingest-drop reason=${ack.reason || '?'}`) })
// Settings → Trading → Export searches: main writes the file into Downloads (export-file.js).
const exportFile = makeExporter({ fsp: fs.promises, downloads: () => app.getPath('downloads') })
ipcMain.handle('ws:export-file', (_e, p) => exportFile(p))
// DIAGNOSTIC (dev launch or the beta channel — never a stable build): feed an item's text through the
// real consumer + worker without EE2 running, so the packaged worker path can be proven over CDP.
ipcMain.handle('dev:ee2-item', (_e, item) => {
  if (!diagTelemetryOn() || !_history) return false
  _history.onItem({ name: '', baseType: '', rarity: '', itemClass: '', origin: 'clipboard', ts: Date.now(), ...(item || {}) })
  return true
})

// ------------------------------------------- Client.txt log watcher
// Passively tails PoE 2's local Client.txt to drive Strat Calculator's auto-timer
// and map counter. Only safe zone/area-gen/afk events cross IPC (never whisper text).
let _clientLog = null
let _clientLogPath = null
let _clientLogStartPromise = null
const { parseLine: parseClientLogLine, toRendererEvent } = require('./integrations/exiled-exchange/client-log-parser.js')
function handleClientLogLine(line) {
  const ev = toRendererEvent(parseClientLogLine(line))
  if (!ev) return null
  try { win?.webContents.send('client-log:event', ev) } catch (e) { ignored('client-log:send-event', e) }
  return ev
}
function startClientLogWatcher() {
  if (_clientLogStartPromise) return _clientLogStartPromise
  if (_clientLog) return Promise.resolve(_clientLogPath)
  const p = (async () => {
    try {
      const { LogWatcher } = require('./integrations/exiled-exchange/log-watcher.js')
      const watcher = new LogWatcher({ onLine: handleClientLogLine })
      _clientLog = watcher
      const found = await watcher.start()
      if (_clientLog !== watcher) { watcher.stop(); return null }
      _clientLogPath = found
      if (_clientLogPath) {
        console.log('[client-log] watching:', path.basename(_clientLogPath))
        try { win?.webContents.send('client-log:status', { watching: true }) } catch (e) { ignored('client-log:send-status', e) }
      }
      return _clientLogPath
    } catch (e) {
      console.log('[client-log] disabled:', String(e))
      _clientLog = null
      _clientLogPath = null
      return null
    } finally {
      if (_clientLogStartPromise === p) _clientLogStartPromise = null
    }
  })()
  _clientLogStartPromise = p
  return p
}
function stopClientLogWatcher() {
  try { _clientLog?.stop() } catch (e) { ignored('client-log:stop', e) }
  _clientLog = null
  _clientLogPath = null
  _clientLogStartPromise = null
}
ipcMain.handle('client-log:status', async () => {
  if (_clientLogStartPromise) await _clientLogStartPromise.catch((e) => ignored('client-log:start', e))
  return { watching: Boolean(_clientLogPath) }
})
// DIAGNOSTIC (dev launch or the beta channel — never a stable build): inject a Client.txt line for deterministic QA.
ipcMain.handle('dev:client-log-line', (_e, line) => {
  if (!diagTelemetryOn()) return null
  return handleClientLogLine(line)
})

// ------------------------------------------------------------------- boot
// Single-instance lock: a second launch (or the installer relaunching us) hands
// focus to the existing window instead of spawning a duplicate process. Without
// this, a lingering copy can block the NSIS installer ("cannot be closed").
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) { win.restore() } win.focus() }
  })
}

app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark'
  if (!await boot(startupEnv, { launch: launchBackend, ready: backendReady, serve: startUiServer })) return   // quitting
  buildMenu()
  win = new BrowserWindow({
    width: 1500, height: 950, minWidth: 900, minHeight: 600,
    title: 'Arbiter',
    backgroundColor: BACKDROP.window,
    autoHideMenuBar: true,   // hide the Dashboard/Edit/View/Window bar by default (Win/Linux); tap Alt to reveal
    webPreferences: {
      contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,   // the Trade tab embeds the PoE2 trade site in a <webview>
      zoomFactor: 1,      // never inherit a persisted per-origin zoom (see menu.js)
    },
  })
  startClientLogWatcher() // tails PoE 2 Client.txt if present; starts before loadURL so client-log:status awaits it
  win.loadURL(uiUrl)
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' } })
  win.webContents.on('did-finish-load', () => { _history?.setSender((ch, p) => { try { win?.webContents.send(ch, p) } catch (e) { ignored('ee2-history:send', e) } }) })
  win.on('closed', () => { _history?.setSender(null) })
  // TEMPORARY DEV DIAGNOSTIC (beta/dev only): which link of the icon chain broke — see icondiag.js.
  if (diagTelemetryOn()) {
    try {
      const stopIcons = require('./icondiag.js').install({ win: () => win, session: win.webContents.session,
        backendUrl: () => backendUrl, log: (m) => telemetry.installLog('icons', m) })
      if (typeof stopIcons === 'function') _stopDiag.push(stopIcons)
    } catch (e) { console.log('[icondiag] failed:', String(e)) }
  }
  // TEMPORARY DEV DIAGNOSTIC (beta/dev only): what the seed left for the Mods tab and what the
  // league crawl is doing, as the backend and the renderer see it — see modsdiag.js.
  if (diagTelemetryOn()) {
    try {
      const stopMods = require('./modsdiag.js').install({ win: () => win, backendUrl: () => backendUrl, log: (m) => telemetry.installLog('mods', m) })
      if (typeof stopMods === 'function') _stopDiag.push(stopMods)
    } catch (e) { console.log('[modsdiag] failed:', String(e)) }
  }
  setupUpdates()
  startEe2Integration()   // self-gates on EE2 presence; dormant if EE2 isn't installed
  try { require('./trade').registerTrade(() => win, () => backendUrl) } catch (e) { console.log('[trade] register failed:', String(e)) }
  // "Report a problem": one sealed file on disk the user drags into Discord. No new outbound call.
  try {
    const fb = require('./feedback')
    fb.registerFeedback({
      ipcMain, BrowserWindow, session: win.webContents.session, win, uiUrl, backendUrl, userData: app.getPath('userData'),
      version: app.getVersion(), channel: onBetaChannel() ? 'beta' : 'stable', theme: () => settings.theme,
      sources: feedbackSources, shell, icon: require('electron').nativeImage.createFromPath(path.join(__dirname, 'feedback', 'drag-icon.png')),
      sweep: (o) => require('./feedback/snap.js').sweepScreens({ ...o, backgroundColor: BACKDROP.window }),
      bundle: require('./feedback/bundle.js').buildBundle, sealFn: require('./feedback/seal.js').seal,
    })
  } catch (e) { console.log('[feedback] register failed:', String(e)) }
  try {
    const { DEFAULT_HOTKEY, registerHotkey, registeredHotkey, hotkeyState } = require('./trade/hotkey.js')
    const combo = settings.focusHotkey || DEFAULT_HOTKEY
    const r = registerHotkey(() => win, combo)
    if (!r.ok) console.log('[hotkey] combo unavailable:', combo)
    ipcMain.handle('hotkey:get', () => hotkeyState(settings.focusHotkey))
    ipcMain.handle('hotkey:set', (_e, next) => {
      const previous = registeredHotkey()
      const res = registerHotkey(() => win, next)
      if (!res.ok || changeSettings({ focusHotkey: next })) return res
      // Registered but not saved: the next launch would not have it, so the previous combo stays.
      registerHotkey(() => win, previous)
      return { ok: false, combo: next, saved: false }   // not "taken": the renderer says nothing
    })
  } catch (e) { console.log('[hotkey] register failed:', String(e)) }
}).catch((e) => {
  // Startup failed: put it in the log ring, then let it surface exactly as an unhandled rejection did.
  console.log('[startup] failed:', String(e && e.stack || e))
  throw e
})

// The embedded Trade <webview> shares the default session (so it's logged in). Keep
// pathofexile.com AND the Steam login hosts in-app (so Steam sign-in works from the
// Trade tab too); anything else (forum links, wiki, etc.) opens externally.
app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() !== 'webview') return
  // The trade tap (trade/tap.js): passively reads the page's own search and listings (CDP Network only).
  try { require('./trade/tap.js').attachTap(contents, (ch, p) => win?.webContents.send(ch, p), (l) => telemetry.installLog('tap', l), require('./trade/budget.js').observe) } catch (e) { console.log('[tap]', String(e)) }
  // Pin the guest's zoom: Chromium persists zoom per origin on the shared session and syncs the
  // guest to the embedder on navigation, which is how a stray ⌘+ used to stick across restarts.
  try { contents.setZoomFactor(1); Promise.resolve(contents.setVisualZoomLevelLimits(1, 1)).catch(e => ignored('zoom:lock-webview', e)) } catch (e) { ignored('zoom:lock-webview', e) }
  contents.setWindowOpenHandler(({ url }) => {
    if (isAuthUrl(url)) return { action: 'allow' }
    shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (ev, url) => {
    if (!isAuthUrl(url)) { ev.preventDefault(); shell.openExternal(url) }
  })
  // The trade SPA updates the URL without firing <webview> DOM events, but the guest
  // webContents DOES fire did-navigate/did-navigate-in-page. Forward those to the renderer
  // so the workspace can capture a run search into the active entry (event-driven, no poll).
  // The payload names the guest (wcId) so the renderer can ignore the open-trade pop-out, and
  // the loading phases drive the workspace's progress hairline.
  const fwd = (url, phase) => { if (isPoeUrl(url)) try { win?.webContents.send('trade:webview-nav', { url, wcId: contents.id, phase }) } catch (e) { ignored('trade:webview-nav', e) } }
  contents.on('did-navigate', (_ev, url) => { try { contents.setZoomLevel(0) } catch (e) { ignored('zoom:reset-webview', e) }; fwd(url, 'nav') })
  contents.on('did-navigate-in-page', (_ev, url) => fwd(url, 'nav'))
  contents.on('did-start-loading', () => fwd(contents.getURL(), 'start'))
  contents.on('did-stop-loading', () => fwd(contents.getURL(), 'stop'))
})

// ---------------------------------------------------- renderer bridges (batch 1)
// Diagnostics: the renderer's one narrow path to installLog (allow-list, clamp, budget — see
// diag-bridge.js); the gate stays telemetry.configure's diagTelemetryOn().
const diagLog = require('./diag-bridge.js').makeDiagBridge({ installLog: telemetry.installLog })
ipcMain.handle('diag:log', (_e, p) => diagLog(p?.marker, p?.line))
// Clipboard-add: MAIN reads and classifies; only the classification crosses (never the text).
ipcMain.handle('clipboard:classify', async () => {
  const { classify, MAX_CLIP } = require('./clipboard-add.js')
  let text
  try { text = String((await clipboard.readText()) || '').slice(0, MAX_CLIP) } catch { text = '' }   // read once: classify and build see one text
  const cls = classify(text)
  if (cls.kind !== 'item') return cls
  // 4-A: the item rung — the history consumer's worker builds the query here; the text stays in main.
  if (!_history) return { kind: 'none', len: 0 }
  postItemText('clipboard', text)
  const intent = await _history.buildIntent(text, 'clipboard')
  return intent ? { kind: 'item', intent } : { kind: 'none', len: 0, currency: true }
})

// Trading → Mods → "Paste item": main reads the clipboard; only the compact parse crosses (never the
// text). { item } when the clipboard holds an item, { item: null, reason } otherwise.
ipcMain.handle('mods:item', async () => {
  const { classify, MAX_CLIP } = require('./clipboard-add.js')
  let text
  try { text = String((await clipboard.readText()) || '').slice(0, MAX_CLIP) } catch { text = '' }   // read once: classify and parse see one text
  const cls = classify(text)
  if (cls.kind !== 'item') return { item: null, reason: cls.kind === 'none' && !cls.len ? 'empty' : 'not-item' }
  if (!_history) return { item: null, reason: 'worker' }
  postItemText('mods', text)
  return _history.parseItem(text)
})

// Give the renderer a beat to flush its debounced workspace save before we go: send ws:flush,
// wait for ws:flushed (or 1 s), then quit for real. Stop backend/trade/ee2 only once the flush
// has finished (previously a second before-quit listener killed the backend while ws:flush was
// still trying to PUT /api/workspace).
// (`_flushedForQuit` is declared up top so the update handler can set it before quitAndInstall.)
/** @type {Array<() => void>} */
const _stopDiag = []
const stopDiag = () => { for (const fn of _stopDiag.splice(0)) { try { fn() } catch (e) { ignored('quit:stop-diag', e) } } }
const stopTrade = () => { try { require('./trade').engine.stopAll() } catch (e) { ignored('quit:stop-live-search', e) }; try { require('./trade/hotkey.js').unregisterAll() } catch (e) { ignored('quit:unregister-hotkeys', e) } }
const stopAll = () => { stopDiag(); stopTrade(); stopEe2Integration(); stopClientLogWatcher(); stopBackend() }
app.on('before-quit', (e) => {
  if (!_flushedForQuit && win && !win.isDestroyed()) {
    e.preventDefault()
    const done = () => { if (_flushedForQuit) { return } _flushedForQuit = true; app.quit() }
    ipcMain.once('ws:flushed', done)
    setTimeout(done, 1000)
    try { win.webContents.send('ws:flush') } catch { done() }
    return
  }
  stopAll()
})
app.on('window-all-closed', () => {
  if (_installingUpdate) return
  stopAll()
  app.quit()
})
