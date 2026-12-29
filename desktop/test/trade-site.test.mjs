// Owner, 2026-12-13: PoE2 trade moved to its own site, pathofexile2.com (page at /trade, API at /api/trade).
// Live search no longer opens on www.pathofexile.com/trade2 (HTTP 401 on the socket, on GGG's own page too);
// search, fetch, live, whisper and history all answer on the new site with the same request shapes. The new
// site keeps its own cookies, handed over from the pathofexile.com sign-in the first time a page loads there.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const U = require('../src/trade/urls.js')

test('the trade page and its API live on pathofexile2.com', () => {
  assert.equal(U.TRADE_ORIGIN, 'https://pathofexile2.com')
  assert.equal(U.TRADE_BASE, 'https://pathofexile2.com/trade')
  assert.equal(U.TRADE_API, '/api/trade')
  assert.equal(U.tradeUrl({ type: 'search', slug: 'abc' }, 'My League', true), 'https://pathofexile2.com/trade/search/poe2/My%20League/abc/live')
  // The new site ignores ?q=, so main opens no query links: that is the renderer's (session.js queryLinkText, an id
  // link). Main keeps the ?q= text form for diagnostic lines only, and nothing here builds a home link.
  assert.ok(U.queryLinkText({ q: '{}' }, 'Standard').startsWith('https://pathofexile2.com/trade/search/poe2/Standard?q='))
  assert.equal('tradeHome' in U, false)
})

test('a link to the old site still reads: the same search opens on the new one', () => {
  for (const link of ['https://www.pathofexile.com/trade2/search/poe2/Standard/abc123', 'https://pathofexile2.com/trade/search/poe2/Standard/abc123']) {
    const p = U.parseTradeUrl(link)
    assert.deepEqual(p, { type: 'search', slug: 'abc123', live: false }, link)
    assert.equal(U.tradeUrl(p, 'Standard', false), 'https://pathofexile2.com/trade/search/poe2/Standard/abc123')
  }
  assert.deepEqual(U.parseTradeQueryUrl('https://pathofexile2.com/trade/search/poe2/Standard?q={"query":{}}'), { q: '{"query":{}}' })
  assert.equal(U.isExchangeUrl('https://pathofexile2.com/trade/exchange/poe2/Standard'), true)
})

test('a request goes to the site that owns its path: trade API to pathofexile2.com, the account to pathofexile.com', () => {
  assert.equal(U.originFor('/api/trade/search/poe2/Standard'), 'https://pathofexile2.com')
  assert.equal(U.originFor('/api/trade/fetch/a,b?query=x&realm=poe2'), 'https://pathofexile2.com')
  assert.equal(U.originFor('/my-account'), 'https://www.pathofexile.com')
  assert.equal(U.originFor('/api/trade2/search/poe2/Standard'), 'https://www.pathofexile.com', 'an old path is never sent to the new site')
})

test('both sites, and only they, count as the trade site for in-app navigation', () => {
  for (const ok of ['https://pathofexile2.com/trade', 'https://www.pathofexile.com/oauth/authorize?x=1', 'https://pathofexile2.com/oauth/authorize?x=1', 'https://ru.pathofexile.com/trade2'])
    assert.equal(U.isPoeUrl(ok), true, ok)
  for (const bad of ['http://pathofexile2.com/trade', 'https://pathofexile2.com.evil.io/trade', 'https://evilpathofexile2.com/', 'https://pathofexile22.com/', 'https://pathofexile3.com/', 'https://example.com/?u=https://pathofexile2.com/'])
    assert.equal(U.isPoeUrl(bad), false, bad)
})

test('isTradePageUrl matches only HTTPS pathofexile(2).com /trade pages', () => {
  for (const ok of [
    'https://pathofexile2.com/trade',
    'https://pathofexile2.com/trade/search/poe2/Standard',
    'https://pathofexile2.com/trade/exchange/poe2/Standard',
    'https://www.pathofexile.com/trade/search/Standard',
    'https://ru.pathofexile2.com/trade/search/poe2/Standard',
  ]) assert.equal(U.isTradePageUrl(ok), true, ok)
  for (const bad of [
    '',
    'about:blank',
    'http://pathofexile2.com/trade/search/poe2/Standard',
    'https://www.pathofexile.com/login',
    'https://www.pathofexile.com/my-account',
    'https://pathofexile2.com/oauth/authorize?client_id=1',
    'https://pathofexile2.com/trademark',
    'https://pathofexile2.com.evil.io/trade',
    'https://example.com/trade',
  ]) assert.equal(U.isTradePageUrl(bad), false, bad)
})

test('no request in the app is still addressed to the old trade API', () => {
  const dirs = [join(here, '../src/trade'), join(here, '../src')]
  const hits = []
  for (const dir of dirs) for (const f of readdirSync(dir)) {
    if (!f.endsWith('.js')) continue
    const src = readFileSync(join(dir, f), 'utf8')
    src.split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '')
      if (/api\/trade2\/|pathofexile\.com\/trade2|\/trade2\//.test(code) && !/trade2\?/.test(code)) hits.push(`${f}:${i + 1}`)
    })
  }
  assert.deepEqual(hits, [])
})

// --- the sign-in handoff ---------------------------------------------------------------------------
// ensure() answers 'ok' (the trade site has this session), 'auth' (it does not: sign in) or 'unreachable'
// (nobody can tell: offline, rate limited, a check in the way). Only 'auth' means "reconnect".
// Drive, 2026-12-13: there is no cheap request that tells a signed-in session from an anonymous one
// (data/leagues wants a token only the page holds; data/filters answers everyone), and asking the site while
// waiting got the session rate limited. So nothing is asked: the cookie jar says whether a session exists,
// and the page itself says how a handoff ended.
const { makeHandoff, HANDOFF_COOLDOWN_MS, HANDOFF_RECHECK_MS, HANDOFF_MIN_GAP_MS } = require('../src/trade/handoff.js')

// jar: the trade site's cookies exist. page: how a handoff ends ('ok' also puts the cookies in the jar).
function fakes({ jar = false, page = 'ok' } = {}) {
  const s = { jar, page, opened: 0, looks: 0, t: 1_000_000, lines: [], opts: null, url: '', pageGate: null }
  const h = makeHandoff({
    log: (l) => s.lines.push(l),
    hasSession: async () => { s.looks++; return s.jar },
    openPage: async (url, opts) => {
      s.opened++
      s.url = url
      s.opts = opts
      if (s.pageGate) await s.pageGate
      if (s.page === 'throws') throw new Error('no window')
      if (s.page === 'ok') s.jar = true
      return s.page
    },
    now: () => s.t,
  })
  return { s, h }
}

test('a session the trade site already has needs no handoff: no page, no request', async () => {
  const { s, h } = fakes({ jar: true })
  assert.equal(await h.ensure(), 'ok')
  assert.equal(await h.ensure(), 'ok')
  assert.equal(s.opened, 0)
  assert.equal(s.looks, 1, 'the jar is looked at once')
})

test('without a session on the new site the trade page is loaded once, out of sight, and the session then works', async () => {
  const { s, h } = fakes()
  const [a, b] = await Promise.all([h.ensure(), h.ensure()])
  assert.deepEqual([a, b], ['ok', 'ok'])
  assert.equal(s.opened, 1, 'two requests at once share one handoff')
  // The bare search page of a league: it signs the session in and runs no search (the site's /trade restores
  // the last search, which cost two search requests at every launch: measured 2026-12-14).
  assert.equal(s.url, 'https://pathofexile2.com/trade/search/poe2/Standard')
  assert.deepEqual(s.opts, { show: false }, 'a handoff nobody asked for never shows a window')
  assert.equal(await h.ensure(), 'ok')
  assert.equal(s.opened, 1)
})

test('a handoff that does not sign in is not repeated on every request, only after the cooldown or a new sign-in', async () => {
  const { s, h } = fakes({ page: 'auth' })
  assert.equal(await h.ensure(), 'auth')
  assert.equal(await h.ensure(), 'auth')
  assert.equal(s.opened, 1)
  s.t += HANDOFF_COOLDOWN_MS + 1
  assert.equal(await h.ensure(), 'auth')
  assert.equal(s.opened, 2)
  // The user signs in again: the next request hands over at once.
  h.reset()
  assert.equal(await h.ensure(), 'auth')
  assert.equal(s.opened, 3)
})

test('a failed handoff is remembered briefly, then the jar is looked at again: a session made elsewhere is noticed', async () => {
  const { s, h } = fakes({ page: 'auth' })
  await h.ensure()
  const looks = s.looks
  for (let i = 0; i < 20; i++) assert.equal(await h.ensure(), 'auth')
  assert.equal(s.looks, looks, 'twenty requests, nothing looked at')
  s.t += HANDOFF_RECHECK_MS + 1
  s.jar = true   // the embedded trade page signed in meanwhile
  assert.equal(await h.ensure(), 'ok')
  assert.equal(s.opened, 1, 'noticed without loading a page')
})

// Review, 2026-12-13: offline, a rate limit and a check in the way all read as "not signed in": every armed
// live search stopped for good with "Reconnect", and every view asked the user to connect a connected account.
test('a site nobody can reach is not a signed-out session: it is remembered as unreachable and tried again later', async () => {
  for (const page of ['unreachable', 'something-new', 'throws']) {
    const { s, h } = fakes({ page })
    assert.equal(await h.ensure(), 'unreachable', page)
    assert.equal(await h.ensure(), 'unreachable')
    assert.equal(s.opened, 1, 'not loaded again on every request')
    s.t += HANDOFF_COOLDOWN_MS + 1
    s.page = 'ok'
    assert.equal(await h.ensure(), 'ok', 'it recovers by itself')
  }
})

test('a refused request doubts the jar: the next one hands over again, cookies or not', async () => {
  const { s, h } = fakes({ jar: true })
  assert.equal(await h.ensure(), 'ok')
  h.refused()
  assert.equal(await h.ensure(), 'ok')
  assert.equal(s.opened, 1, 'the page was loaded although the cookies were there')
  // The handoff worked: nothing is remembered against the session, so a later refusal is handed over too,
  // once a minute has passed since the last page.
  s.t += HANDOFF_MIN_GAP_MS + 1
  h.refused()
  assert.equal(await h.ensure(), 'ok')
  assert.equal(s.opened, 2, 'the long cooldown is for handoffs that failed')
})

test('a handoff the user asked for (Connect) ignores the waits and may show its window, for a check only a person can pass', async () => {
  const { s, h } = fakes({ page: 'auth' })
  assert.equal(await h.ensure(), 'auth')
  assert.equal(await h.ensure({ interactive: true }), 'auth')
  assert.equal(s.opened, 2)
  assert.deepEqual(s.opts, { show: true })
  const r = fakes({ page: 'unreachable' })
  assert.equal(await r.h.ensure({ interactive: true }), 'unreachable', 'a page that could not get through is not a sign-out')
  assert.equal(await r.h.ensure(), 'unreachable')
})

// Review, 2026-12-13: Connect clicked while a hidden handoff was still waiting was handed that hidden run: its
// window never showed, and its late failure was remembered after the new sign-in.
test('Connect during a hidden handoff gets its own, shown one; a sign-in or sign-out outdates the run before it', async () => {
  const { s, h } = fakes({ page: 'auth' })
  /** @type {(v?: unknown) => void} */
  let open = () => {}
  s.pageGate = new Promise((r) => { open = r })
  const hidden = h.ensure()
  await new Promise((r) => { setImmediate(r) })
  assert.deepEqual(s.opts, { show: false })
  h.reset()                                        // the user just signed in
  const asked = h.ensure({ interactive: true })
  s.pageGate = null
  open()
  assert.equal(await hidden, 'auth')
  assert.equal(await asked, 'auth')
  assert.equal(s.opened, 2, 'a second page, for the user')
  assert.deepEqual(s.opts, { show: true })
})

test('a run outdated by a sign-out cannot mark the session as working', async () => {
  const { s, h } = fakes()
  /** @type {(v?: unknown) => void} */
  let open = () => {}
  s.pageGate = new Promise((r) => { open = r })
  const stale = h.ensure()
  await new Promise((r) => { setImmediate(r) })
  h.reset()                                        // logged out while the page was loading
  s.pageGate = null
  open()
  assert.equal(await stale, 'ok')
  s.jar = false
  s.page = 'auth'
  assert.equal(await h.ensure(), 'auth', 'the session is looked at again, not assumed')
})

// Audit, 2026-12-14: after a handoff that worked, a refusal handed over again at once, so a session the site
// keeps refusing loaded the page on every request.
test('hidden handoffs are at least a minute apart, whether the last one worked or not', async () => {
  const { s, h } = fakes()
  assert.equal(await h.ensure(), 'ok')
  for (let i = 0; i < 5; i++) { s.jar = false; h.refused(); assert.equal(await h.ensure(), 'unreachable', 'throttled refusal must not falsely sign out') }
  assert.equal(s.opened, 1, 'five refusals in a row: no new page')
  s.t += HANDOFF_MIN_GAP_MS + 1
  h.refused()
  assert.equal(await h.ensure(), 'ok')
  assert.equal(s.opened, 2)
  // The user asking (Connect) is never held back.
  h.refused()
  await h.ensure({ interactive: true })
  assert.equal(s.opened, 3)
})

test('each handoff leaves one telemetry line: how it ended, whether it was shown, how long it took', async () => {
  const good = fakes()
  await good.h.ensure()
  assert.deepEqual(good.s.lines, ['handoff ok shown=no ms=0'])
  const bad = fakes({ page: 'auth' })
  await bad.h.ensure({ interactive: true })
  await bad.h.ensure()   // inside the cooldown: no page, no line
  assert.deepEqual(bad.s.lines, ['handoff auth shown=yes ms=0'])
  const none = fakes({ jar: true })
  await none.h.ensure()
  assert.deepEqual(none.s.lines, [], 'a session that already exists says nothing')
})

// --- how a handoff page ends (pure: proxy.js feeds it what the window shows each second) -------------
const { pageVerdict } = require('../src/trade/handoff.js')
const T = 'https://pathofexile2.com/trade'
const tick = (o) => ({ loading: false, title: 'Search Listed Items', cookie: true, failed: false, ...o })

test('a trade page that stays on its search with the session cookie is signed in', () => {
  const seen = [tick({ url: `${T}/search/poe2/Standard` })]
  assert.equal(pageVerdict(seen), null, 'one look is not enough: the page redirects to sign in a moment after loading')
  seen.push(tick({ url: `${T}/search/poe2/Standard/abc` }))
  assert.equal(pageVerdict(seen), 'ok')
  assert.equal(pageVerdict([tick({ url: `${T}/search` }), tick({ url: `${T}/search`, cookie: false })]), null, 'no session cookie: not yet')
  assert.equal(pageVerdict([tick({ url: `${T}/search` }), tick({ url: `${T}/search`, loading: true })]), null)
})

test('the way back from sign-in (?code=) and Cloudflare\'s check are not a finished page', () => {
  assert.equal(pageVerdict([tick({ url: `${T}/search?code=x&state=y` }), tick({ url: `${T}/search?code=x&state=y` })]), null)
  assert.equal(pageVerdict([tick({ url: T, title: 'Just a moment...' }), tick({ url: T, title: 'Just a moment...' })]), null)
})

test('a page resting on a login form is a signed-out session; one that failed to load is unreachable', () => {
  const login = tick({ url: 'https://www.pathofexile.com/login', title: 'Login' })
  assert.equal(pageVerdict([login, login]), null)
  assert.equal(pageVerdict([login, login, login]), 'auth')
  assert.equal(pageVerdict([tick({ url: 'https://www.pathofexile.com/oauth/authorize?x=1', loading: true }), login, login]), null, 'still moving')
  assert.equal(pageVerdict([tick({ url: T, failed: true })]), 'unreachable')
})

test('when the wait ends: a check in the way or nothing loaded is unreachable; anything else did not sign in', () => {
  assert.equal(pageVerdict([tick({ url: T, title: 'Just a moment...' })], { over: true }), 'unreachable')
  assert.equal(pageVerdict([], { over: true }), 'unreachable')
  assert.equal(pageVerdict([tick({ url: T, loading: true })], { over: true }), 'unreachable')
  assert.equal(pageVerdict([tick({ url: 'https://www.pathofexile.com/login' })], { over: true }), 'auth')
  assert.equal(pageVerdict([tick({ url: `${T}/search`, cookie: false })], { over: true }), 'auth')
})

// Neon's review, 2026-12-14: the handoff now loads the search address directly, so a page the site answered
// with an error (429, 5xx, a block) sat on that address with a stale cookie in the jar and read as signed in.
test('an error page at the search address is not a session, and is not a sign-out either', () => {
  const T = 'https://pathofexile2.com/trade'
  const at = (extra = {}) => ({ url: `${T}/search/poe2/Standard`, loading: false, title: 'Trade', cookie: true, failed: false, ...extra })
  assert.equal(pageVerdict([at(), at()]), 'ok')
  assert.equal(pageVerdict([at({ error: true }), at({ error: true })]), null, 'still waiting: never ok')
  assert.equal(pageVerdict([at({ error: true }), at({ error: true })], { over: true }), 'unreachable')
  const src = readFileSync(new URL('../src/trade/proxy.js', import.meta.url), 'utf8')
  assert.match(src, /did-navigate[\s\S]{0,80}>= 400/, 'the window notes the page\'s HTTP status')
})
