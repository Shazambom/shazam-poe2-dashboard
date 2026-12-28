/**
 * Packaged Windows Arbiter.exe end-to-end upgrade + UI smoke test (for GitHub Actions windows-latest).
 *
 * Exercises the real Windows release artifacts on a real Windows runner:
 *   1. Silent NSIS install of the previous release (--from-installer) into %LOCALAPPDATA%\Programs.
 *   2. Seed %APPDATA%\poe2-dashboard-desktop\data\user.sqlite with a pre-upgrade DB fixture.
 *   3. Launch old Arbiter.exe, let real electron-updater download --to-version from GitHub Releases,
 *      click the real "Install update" button (update-install.js -> quitAndInstall(true, true) ->
 *      NSIS /S silent upgrade + installer.nsh stopArbiterGracefully -> auto-relaunch).
 *   4. Verify upgraded ProductVersion, schema migration + backup, zero API holdings drift, full CDP
 *      tab/subtab/icon/theme walk, zero console/page/API/T0 errors, and clean WM_CLOSE quit.
 *   5. Wipe %APPDATA%\poe2-dashboard-desktop and verify fresh market-seed bootstrap on --to-version.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { ignored } from '../src/ignored.js'

/** @typedef {{ fromInstaller: string, fromVersion: string, toVersion: string, seedDb: string, logDir: string }} CliArgs */

/**
 * @param {string[]} argv
 * @returns {CliArgs}
 */
function parseArgs(argv) {
  const out = { fromInstaller: '', fromVersion: '', toVersion: '', seedDb: '', logDir: '' }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const v = argv[i + 1] || ''
    if (k === '--from-installer') { out.fromInstaller = path.resolve(v); i++ }
    else if (k === '--from-version') { out.fromVersion = v; i++ }
    else if (k === '--to-version') { out.toVersion = v; i++ }
    else if (k === '--seed-db') { out.seedDb = path.resolve(v); i++ }
    else if (k === '--log-dir') { out.logDir = path.resolve(v); i++ }
  }
  if (!out.toVersion) throw new Error('Missing required --to-version')
  return out
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => { setTimeout(r, ms) })

function installedExePath() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(localAppData, 'Programs', 'poe2-dashboard-desktop', 'Arbiter.exe')
}

function appDataDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Arbiter')
}

/** @returns {Promise<number>} */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = /** @type {import('node:net').AddressInfo} */ (srv.address())
      srv.close(() => resolve(addr.port))
    })
  })
}

/** @param {number} port */
function isPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port })
    sock.once('connect', () => { sock.destroy(); resolve(true) })
    sock.once('error', () => resolve(false))
  })
}

/** @param {string} url @param {number} [timeoutMs] */
async function waitForHttp(url, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return res
      lastErr = new Error(`HTTP ${res.status} from ${url}`)
    } catch (err) {
      lastErr = err
    }
    await sleep(300)
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`)
}

/** Read full semver version from installed resources/app.asar (Windows PE ProductVersion strips -beta.N). */
/** @param {string} exePath */
function readExeVersion(exePath) {
  const asarPath = path.join(path.dirname(exePath), 'resources', 'app.asar')
  if (!fs.existsSync(exePath) || !fs.existsSync(asarPath)) return ''
  let fd = -1
  try {
    fd = fs.openSync(asarPath, 'r')
    const pre = Buffer.alloc(16)
    fs.readSync(fd, pre, 0, 16, 0)
    const hdrSize = pre.readUInt32LE(12)
    const hdrBuf = Buffer.alloc(hdrSize)
    fs.readSync(fd, hdrBuf, 0, hdrSize, 16)
    const hdr = JSON.parse(hdrBuf.toString('utf8').replace(/\0+$/, ''))
    const entry = hdr?.files?.['package.json']
    if (!entry) return ''
    const baseOffset = 8 + pre.readUInt32LE(4)
    const pkgBuf = Buffer.alloc(entry.size)
    fs.readSync(fd, pkgBuf, 0, entry.size, baseOffset + Number(entry.offset))
    return String(JSON.parse(pkgBuf.toString('utf8')).version || '')
  } catch (e) {
    ignored('smoke-win:asar-version', e)
    return ''
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd) } catch (e) { ignored('smoke-win:asar-close', e) }
    }
  }
}

/** @param {string} imageName */
function isProcessRunning(imageName) {
  try {
    const procName = imageName.replace(/\.exe$/i, '')
    const ps = `if (Get-Process -Name '${procName}' -ErrorAction SilentlyContinue) { 'YES' } else { 'NO' }`
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim()
    return out === 'YES'
  } catch (e) {
    ignored('smoke-win:get-process', e)
    return false
  }
}

/** Gracefully close Arbiter.exe (WM_CLOSE) and verify both Arbiter.exe and poe2arb-backend.exe exit. */
async function gracefulStopArbiter(timeoutMs = 20000) {
  if (isProcessRunning('Arbiter.exe')) {
    try { execFileSync('taskkill', ['/IM', 'Arbiter.exe'], { stdio: 'ignore' }) } catch (e) { ignored('smoke-win:wm-close', e) }
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessRunning('Arbiter.exe') && !isProcessRunning('poe2arb-backend.exe') && !(await isPortOpen(8210))) {
      return
    }
    await sleep(300)
  }
  const stillApp = isProcessRunning('Arbiter.exe')
  const stillBackend = isProcessRunning('poe2arb-backend.exe')
  const stillPort = await isPortOpen(8210)
  throw new Error(`Arbiter did not stop cleanly within ${timeoutMs}ms (app=${stillApp}, backend=${stillBackend}, port8210=${stillPort})`)
}

/** Force-clean stray processes only in error teardown. */
function forceCleanup() {
  for (const img of ['Arbiter.exe', 'poe2arb-backend.exe']) {
    try { execFileSync('taskkill', ['/F', '/T', '/IM', img], { stdio: 'ignore' }) } catch (e) { ignored('smoke-win:force-kill', e) }
  }
}

/** @param {string} installerPath @param {string} expectedVersion */
async function runSilentInstall(installerPath, expectedVersion) {
  console.log(`==> Silent NSIS install: ${path.basename(installerPath)}`)
  execFileSync(installerPath, ['/S'], { stdio: 'inherit', timeout: 120000 })
  const exe = installedExePath()
  const deadline = Date.now() + 60000
  let ver = ''
  while (Date.now() < deadline) {
    ver = readExeVersion(exe)
    if (ver === expectedVersion) break
    await sleep(500)
  }
  if (ver !== expectedVersion) {
    throw new Error(`Installed Arbiter.exe version mismatch after /S: expected=${expectedVersion}, got=${ver || '(missing)'}`)
  }
  console.log(`  [ok] Installed ${exe} (ProductVersion=${ver})`)
  // Wait briefly in case NSIS launched anything, then ensure clean state before we spawn with CDP.
  await sleep(1500)
  if (isProcessRunning('Arbiter.exe') || isProcessRunning('poe2arb-backend.exe')) {
    await gracefulStopArbiter(20000)
  }
}

class CdpClient {
  /** @param {string} wsUrl */
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
    this.pending = new Map()
    /** @type {Map<string, Array<(p: any) => void>>} */
    this.listeners = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve)
      this.ws.once('error', reject)
    })
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (msg.id && this.pending.has(msg.id)) {
        const pair = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (!pair) return
        if (msg.error) pair.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else pair.resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params)
      }
    })
  }
  /** @param {string} method @param {(p: any) => void} fn */
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method)?.push(fn)
  }
  /** @param {string} method @param {Record<string, any>} [params] */
  async send(method, params = {}) {
    await this.ready
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  /** @param {string} expression */
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`CDP eval error: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`)
    }
    return res.result?.value
  }
  close() {
    try { this.ws.close() } catch (e) { ignored('smoke-win:cdp-close', e) }
  }
}

/** @param {number} cdpPort @param {number} [timeoutMs] */
async function waitForPageTarget(cdpPort, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
      if (res.ok) {
        /** @type {Array<{ type?: string, webSocketDebuggerUrl?: string, url?: string }>} */
        const list = await res.json()
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url).startsWith('devtools://'))
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
      }
    } catch (e) { ignored('smoke-win:cdp-targets', e) }
    await sleep(300)
  }
  throw new Error(`No Electron renderer page target found on CDP port ${cdpPort}`)
}

/**
 * Wait until /api/status reports digest.state === 'ok' and not backfilling.
 * @param {number} [timeoutMs]
 */
async function waitForDigestReady(timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  /** @type {any} */
  let status = null
  while (Date.now() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:8210/api/status')
      if (r.ok) {
        status = await r.json()
        if (status?.digest?.state === 'ok' && !status?.digest?.backfilling) return status
      }
    } catch (e) { ignored('smoke-win:status-poll', e) }
    await sleep(500)
  }
  throw new Error(`Digest did not settle within ${timeoutMs}ms: ${JSON.stringify(status?.digest)}`)
}

/** @param {string} dbPath */
function inspectUserDb(dbPath) {
  const py = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)',
    'sv = con.execute("SELECT value FROM user_meta WHERE key=\'schema_version\'").fetchone()[0]',
    'cap = dict(con.execute("SELECT currency, qty FROM capital").fetchall())',
    'sales = con.execute("SELECT COUNT(*) FROM sales").fetchone()[0]',
    'has_snaps = con.execute("SELECT 1 FROM sqlite_master WHERE type=\'table\' AND name=\'stash_snapshots\'").fetchone()',
    'snaps = con.execute("SELECT COUNT(*) FROM stash_snapshots").fetchone()[0] if has_snaps else 0',
    'con.close()',
    'print(json.dumps({"schema_version": sv, "capital_rows": len(cap), "sales": sales, "snapshots": snaps}))',
  ].join('\n')
  return JSON.parse(execFileSync('python', ['-c', py, dbPath], { encoding: 'utf8' }))
}

/**
 * Launch installed Arbiter.exe with CDP enabled and wire up log + error collectors.
 * @param {string} label
 * @param {string} logDir
 * @param {{ requireDigestReady?: boolean }} [opts]
 */
async function launchAppWithCdp(label, logDir, opts = {}) {
  const { requireDigestReady = true } = opts
  if (await isPortOpen(8210)) throw new Error(`Port 8210 already open before ${label}`)
  const cdpPort = await freePort()
  const exe = installedExePath()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  /** @type {string[]} */
  const logs = []
  const proc = spawn(exe, [`--remote-debugging-port=${cdpPort}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  proc.stdout.on('data', (d) => logs.push(String(d)))
  proc.stderr.on('data', (d) => logs.push(String(d)))

  await waitForHttp('http://127.0.0.1:8210/api/health', 45000)
  const status = requireDigestReady
    ? await waitForDigestReady(120000)
    : await (await waitForHttp('http://127.0.0.1:8210/api/status', 30000)).json()
  const wsUrl = await waitForPageTarget(cdpPort, 30000)
  const cdp = new CdpClient(wsUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Network.enable')

  /** @type {string[]} */
  const pageErrors = []
  /** @type {string[]} */
  const consoleErrors = []
  /** @type {string[]} */
  const apiErrors = []

  cdp.on('Runtime.exceptionThrown', (p) => {
    pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Runtime exception')
  })
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      const text = (p.args || []).map((/** @type {any} */ a) => a.value ?? a.description ?? '').join(' ')
      consoleErrors.push(text)
    }
  })
  cdp.on('Network.responseReceived', (p) => {
    const url = p.response?.url || ''
    const code = p.response?.status || 0
    if (url.startsWith('http://127.0.0.1:8210/api/') && code >= 400) {
      apiErrors.push(`${code} ${url}`)
    }
  })

  const tabDeadline = Date.now() + 25000
  let tabsReady = false
  while (Date.now() < tabDeadline) {
    const count = await cdp.eval(`document.querySelectorAll('[role="tab"]').length`)
    if (count >= 5) { tabsReady = true; break }
    await sleep(300)
  }
  if (!tabsReady) throw new Error(`${label}: top-level tabs did not mount within 25s`)

  const flushLogs = () => {
    if (!logDir) return
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(path.join(logDir, `${label}.log`), logs.join(''), 'utf8')
  }

  return { proc, cdp, logs, status, pageErrors, consoleErrors, apiErrors, flushLogs }
}

/** @param {CdpClient} cdp */
async function walkAllTabs(cdp) {
  const clickTab = async (/** @type {string} */ name, timeoutMs = 12000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const ok = await cdp.eval(`(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
        const t = tabs.find(el => new RegExp('^' + ${JSON.stringify(name)}, 'i').test((el.textContent || '').trim()))
        if (!t) return false
        t.click()
        return true
      })()`)
      if (ok) { await sleep(450); return }
      await sleep(150)
    }
    throw new Error(`Tab not found within ${timeoutMs}ms: ${name}`)
  }

  await clickTab('Board')
  const imgDeadline = Date.now() + 25000
  let imgStats = { total: 0, loaded: 0, broken: 0 }
  while (Date.now() < imgDeadline) {
    imgStats = await cdp.eval(`(() => {
      const imgs = Array.from(document.querySelectorAll('.price-tile img.cur-img'))
      const broken = imgs.filter(i => i.complete && i.naturalWidth === 0).length
      const loaded = imgs.filter(i => i.complete && i.naturalWidth > 0).length
      return { total: imgs.length, loaded, broken }
    })()`)
    if (imgStats.total >= 5 && imgStats.loaded === imgStats.total) break
    await sleep(300)
  }
  if (imgStats.total === 0 || imgStats.broken > 0) {
    throw new Error(`Board currency images failed check: ${JSON.stringify(imgStats)}`)
  }
  console.log(`  [ok] Board rendered ${imgStats.loaded}/${imgStats.total} tile icons`)

  await clickTab('Stash')
  for (const sub of ['Stash', 'Arbitrage', 'Strat Calculator']) await clickTab(sub)
  console.log('  [ok] Stash + Arbitrage + Strat Calculator rendered')

  await clickTab('Trading')
  for (const sub of ['Workspace', 'Live', 'Regex', 'Mods']) await clickTab(sub)
  console.log('  [ok] Trading Workspace + Live + Regex + Mods rendered')

  await clickTab('Economy')
  for (const sub of ['Hold', 'Inflation', 'Top movers', 'Market']) await clickTab(sub)
  console.log('  [ok] Economy Hold + Inflation + Top movers + Market rendered')

  await clickTab('Settings')
  const presetCheck = await cdp.eval(`(async () => {
    let clicked = false
    for (let i = 0; i < 60; i++) {
      const sum = Array.from(document.querySelectorAll('summary')).find(s => /Custom themes/i.test(s.textContent || ''))
      if (sum && !clicked) { sum.click(); clicked = true }
      const opts = document.querySelectorAll('details.adv select option').length
      const btn = Array.from(document.querySelectorAll('details.adv button')).find(b => (b.textContent || '').trim() === 'Create')
      if (opts >= 5 && btn && !btn.disabled) return { ok: true, opts }
      await new Promise(r => setTimeout(r, 200))
    }
    return { ok: false, clicked, opts: document.querySelectorAll('details.adv select option').length }
  })()`)
  if (!presetCheck?.ok) throw new Error(`Theme Builder presets failed: ${JSON.stringify(presetCheck)}`)
  console.log(`  [ok] Settings + Theme Builder loaded ${presetCheck.opts} presets`)
}

/** @param {string[]} logs @param {string[]} pageErrors @param {string[]} consoleErrors @param {string[]} apiErrors @param {string} label */
function assertCleanSession(logs, pageErrors, consoleErrors, apiErrors, label) {
  const t0 = logs.join('').split(/\r?\n/).filter((l) => /\[T0\]|poe2arb\.t0|\bT0 /i.test(l))
  if (t0.length) throw new Error(`${label}: T0 lines detected:\n${t0.join('\n')}`)
  if (pageErrors.length) throw new Error(`${label}: uncaught page errors:\n${pageErrors.join('\n')}`)
  if (consoleErrors.length) throw new Error(`${label}: console errors:\n${consoleErrors.join('\n')}`)
  if (apiErrors.length) throw new Error(`${label}: local API 4xx/5xx responses:\n${apiErrors.join('\n')}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const exe = installedExePath()
  const profileDir = appDataDir()
  const dataDir = path.join(profileDir, 'data')

  try {
    // ── Stage 1: Real Windows electron-updater + NSIS quitAndInstall upgrade ──
    if (args.fromInstaller) {
      if (!args.fromVersion) throw new Error('--from-version is required with --from-installer')
      fs.rmSync(profileDir, { recursive: true, force: true })
      await runSilentInstall(args.fromInstaller, args.fromVersion)

      fs.mkdirSync(dataDir, { recursive: true })
      if (args.seedDb) {
        fs.copyFileSync(args.seedDb, path.join(dataDir, 'user.sqlite'))
        console.log(`  [ok] Seeded pre-upgrade DB: ${JSON.stringify(inspectUserDb(path.join(dataDir, 'user.sqlite')))}`)
      }
      if (args.toVersion.includes('-beta')) {
        fs.writeFileSync(path.join(profileDir, 'desktop-settings.json'), JSON.stringify({ betaChannel: true }), 'utf8')
      }

      console.log(`==> Stage 1a: Launching ${args.fromVersion} to test live electron-updater -> ${args.toVersion}`)
      const oldRun = await launchAppWithCdp('stage1-old', args.logDir, { requireDigestReady: false })
      /** @type {Record<string, number>} */
      const preCapQty = {}
      try {
        const preCap = await (await fetch('http://127.0.0.1:8210/api/capital')).json()
        for (const r of preCap.rows || []) preCapQty[r.currency] = r.qty
        console.log(`  [ok] ${args.fromVersion} healthy (digest=${oldRun.status?.digest?.state}, holdings=${Object.keys(preCapQty).length})`)
        if (args.seedDb && Object.keys(preCapQty).length === 0) {
          throw new Error(`Seeded DB was not loaded by ${args.fromVersion} (expected holdings > 0 in ${dataDir})`)
        }

        // Wait for electron-updater to download args.toVersion and render "Install update <toVersion>".
        // Click .ver-chip once if startup IPC raced ahead of React mount.
        const dlDeadline = Date.now() + 240000
        let clickedRecheck = false
        let readyBtnText = ''
        const startWait = Date.now()
        while (Date.now() < dlDeadline) {
          readyBtnText = await oldRun.cdp.eval(`(() => {
            const btn = document.querySelector('.update-chip.ready')
            return btn ? (btn.textContent || '').trim() : ''
          })()`)
          if (readyBtnText.includes(args.toVersion)) break
          if (!clickedRecheck && Date.now() - startWait > 10000) {
            const chip = await oldRun.cdp.eval(`(() => {
              const b = document.querySelector('.ver-chip')
              if (b) { b.click(); return true }
              return false
            })()`)
            if (chip) {
              clickedRecheck = true
              console.log('  [info] Clicked version chip after 10s (re-triggering update check post-mount)')
            }
          }
          await sleep(1000)
        }
        oldRun.flushLogs()
        if (!readyBtnText.includes(args.toVersion)) {
          const updLines = oldRun.logs.join('').split(/\r?\n/).filter((l) => /update|download|version|error/i.test(l))
          throw new Error(`Updater never reached ready for ${args.toVersion}. Last button=${JSON.stringify(readyBtnText)}\nLogs:\n${updLines.slice(-25).join('\n')}`)
        }
        console.log(`  [ok] electron-updater downloaded & verified ${args.toVersion} (button=${JSON.stringify(readyBtnText)})`)

        assertCleanSession(oldRun.logs, oldRun.pageErrors, oldRun.consoleErrors, oldRun.apiErrors, 'stage1-old')

        // Click the REAL in-app Install Update button (triggers update-install.js -> quitAndInstall(true, true) -> NSIS /S).
        console.log('==> Stage 1b: Clicking real "Install update" button (quitAndInstall + NSIS /S)')
        const clicked = await oldRun.cdp.eval(`(() => {
          const btn = document.querySelector('.update-chip.ready')
          if (!btn) return false
          btn.click()
          return true
        })()`)
        if (!clicked) throw new Error('Could not click .update-chip.ready')
        oldRun.cdp.close()
      } finally {
        oldRun.flushLogs()
      }

      // Wait for old process to exit, NSIS /S to swap Arbiter.exe -> toVersion, and auto-relaunch to come up healthy.
      const swapDeadline = Date.now() + 180000
      let swappedVer = ''
      let oldExited = false
      oldRun.proc.once('exit', () => { oldExited = true })
      while (Date.now() < swapDeadline) {
        if (oldRun.proc.exitCode !== null) oldExited = true
        swappedVer = readExeVersion(exe)
        if (oldExited && swappedVer === args.toVersion) {
          try {
            const h = await fetch('http://127.0.0.1:8210/api/health')
            if (h.ok) break
          } catch (e) { ignored('smoke-win:relaunch-poll', e) }
        }
        await sleep(1000)
      }
      if (!oldExited || swappedVer !== args.toVersion) {
        throw new Error(`NSIS quitAndInstall did not finish cleanly (oldExited=${oldExited}, installedVer=${swappedVer}, expected=${args.toVersion})`)
      }
      await waitForDigestReady(90000)
      console.log(`  [ok] quitAndInstall + NSIS /S swapped Arbiter.exe -> ${swappedVer} and auto-relaunched healthy`)

      // Gracefully stop the auto-relaunched instance so we can re-launch with CDP and run the full UI + DB checks.
      await gracefulStopArbiter(20000)
      console.log('  [ok] Auto-relaunched instance exited cleanly on WM_CLOSE')

      console.log(`==> Stage 1c: Full CDP UI, DB migration & updater verification on upgraded ${args.toVersion}`)
      const upRun = await launchAppWithCdp('stage1-upgraded', args.logDir)
      try {
        const postDb = inspectUserDb(path.join(dataDir, 'user.sqlite'))
        const backups = fs.readdirSync(dataDir).filter((f) => f.includes('.bak-')).sort()
        console.log(`  [ok] Upgraded DB: ${JSON.stringify(postDb)} backups=${JSON.stringify(backups)}`)
        if (String(postDb.schema_version) !== '11') {
          throw new Error(`Expected schema_version=11 after upgrade, got ${postDb.schema_version}`)
        }
        if (args.seedDb && backups.length === 0) {
          throw new Error('Expected pre-migration user.sqlite.bak-* backup file')
        }

        const postCap = await (await fetch('http://127.0.0.1:8210/api/capital')).json()
        /** @type {Record<string, number>} */
        const postCapQty = {}
        for (const r of postCap.rows || []) postCapQty[r.currency] = r.qty
        /** @type {Record<string, [number | null, number | null]>} */
        const diffs = {}
        for (const k of new Set([...Object.keys(preCapQty), ...Object.keys(postCapQty)])) {
          if (preCapQty[k] !== postCapQty[k]) diffs[k] = [preCapQty[k] ?? null, postCapQty[k] ?? null]
        }
        console.log(`  [ok] Holdings diff ${args.fromVersion} -> ${args.toVersion}: ${JSON.stringify(diffs)}`)
        if (Object.keys(diffs).length > 0) {
          throw new Error(`Holdings drifted across upgrade: ${JSON.stringify(diffs)}`)
        }

        // Verify updater settles on "up to date" for toVersion
        const upDeadline = Date.now() + 20000
        let verText = ''
        let clickedUp = false
        const tStart = Date.now()
        while (Date.now() < upDeadline) {
          verText = await upRun.cdp.eval(`(document.querySelector('.ver-chip')?.textContent || '').trim()`)
          if (verText.includes(args.toVersion) && verText.includes('✓')) break
          if (!clickedUp && Date.now() - tStart > 6000) {
            await upRun.cdp.eval(`document.querySelector('.ver-chip')?.click()`)
            clickedUp = true
          }
          await sleep(400)
        }
        if (!verText.includes(args.toVersion) || !verText.includes('✓')) {
          throw new Error(`Upgraded app version chip did not settle on current: ${JSON.stringify(verText)}`)
        }
        console.log(`  [ok] Upgraded updater settled: ${verText}`)

        await walkAllTabs(upRun.cdp)
        assertCleanSession(upRun.logs, upRun.pageErrors, upRun.consoleErrors, upRun.apiErrors, 'stage1-upgraded')
      } finally {
        upRun.cdp.close()
        upRun.flushLogs()
        await gracefulStopArbiter(20000)
      }
      console.log('  [ok] Stage 1 (live electron-updater + NSIS upgrade) PASSED')
    }

    // ── Stage 2: Clean-profile fresh market-seed bootstrap on installed toVersion ──
    console.log(`==> Stage 2: Fresh clean-profile market-seed bootstrap on ${args.toVersion}`)
    fs.rmSync(profileDir, { recursive: true, force: true })
    const freshRun = await launchAppWithCdp('stage2-fresh', args.logDir)
    try {
      const diag = await (await fetch('http://127.0.0.1:8210/api/diag')).json()
      const board = await (await fetch('http://127.0.0.1:8210/api/board')).json()
      const hold = await (await fetch('http://127.0.0.1:8210/api/hold')).json()
      const freshDb = inspectUserDb(path.join(dataDir, 'user.sqlite'))
      const digestMarkets = diag?.db_counts?.digest_markets || 0
      console.log(`  [ok] Fresh seed bootstrap: schema=${freshDb.schema_version} digest_markets=${digestMarkets} board=${board?.rows?.length} hold=${hold?.assets?.length}`)
      if (String(freshDb.schema_version) !== '11') throw new Error(`Expected fresh schema_version=11, got ${freshDb.schema_version}`)
      if (digestMarkets < 1000000) throw new Error(`Bundled market seed did not populate digest_markets (${digestMarkets})`)
      if (!board?.rows?.length) throw new Error('Fresh install /api/board returned empty rows')
      if (!hold?.assets?.length) throw new Error('Fresh install /api/hold returned empty assets')

      await walkAllTabs(freshRun.cdp)
      assertCleanSession(freshRun.logs, freshRun.pageErrors, freshRun.consoleErrors, freshRun.apiErrors, 'stage2-fresh')
    } finally {
      freshRun.cdp.close()
      freshRun.flushLogs()
      await gracefulStopArbiter(20000)
    }
    console.log('==> PASS: All Windows upgrade & fresh-install smoke checks succeeded!')
  } catch (err) {
    forceCleanup()
    throw err
  }
}

main().catch((err) => {
  console.error('FAIL:', err?.stack || err)
  process.exitCode = 1
})
