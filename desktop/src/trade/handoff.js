// The sign-in handoff to the PoE2 trade site (owner, 2026-12-13). pathofexile2.com keeps its own cookies: the
// session and the Cloudflare clearance exist there only once one of its pages has loaded in this app's browser
// session, which signs itself in from the pathofexile.com login. Requests from main (search, fetch, the live
// socket) would be refused before that, so the first one loads the trade page once, out of sight.
// Nothing is asked of the site: no cheap request tells a signed-in session from an anonymous one (data/leagues
// wants a token only the page holds, data/filters answers everyone), and asking while waiting got the session
// rate limited. The cookie jar says whether a session exists; the page itself says how a handoff ended.
// Pure: Electron comes in through proxy.js. hasSession() reads the jar; openPage(url, { show }) loads the page
// and answers how it ended. Nobody is shown a window they did not ask for: only a handoff the user started
// (Connect) may show the page, for the rare check that only a person can pass.
'use strict'
const { ignored } = require('../ignored.js')
const { TRADE_BASE, isPoeUrl } = require('./urls.js')

// The page a handoff loads: a league's bare search page. It signs the session in and runs no search; the
// site's /trade restores the user's last search, which cost two search requests at every launch (measured
// 2026-12-14: a page that opens a search sends GET search/<id> and POST search).
const HANDOFF_PAGE = `${TRADE_BASE}/search/poe2/Standard`
const HANDOFF_COOLDOWN_MS = 5 * 60 * 1000   // a handoff that did not sign in is not repeated on every request
const HANDOFF_RECHECK_MS = 30 * 1000        // and its answer is remembered this long before the jar is looked at again
const HANDOFF_MIN_GAP_MS = 60 * 1000        // hidden page loads are at least this far apart, whether the last one worked or not

/**
 * What is known about this session on the trade site: 'ok' it has one; 'auth' it does not (sign in);
 * 'unreachable' nobody can tell (offline, rate limited, a check in the way). Only 'auth' means "reconnect".
 * @typedef {'ok' | 'auth' | 'unreachable'} Verdict
 */
/** @param {unknown} v @returns {Verdict} */
const verdictOf = (v) => (v === 'ok' || v === 'auth' ? v : 'unreachable')

/** @param {{ hasSession: () => Promise<boolean>, openPage: (url: string, opts: { show: boolean }) => Promise<string>, now?: () => number, log?: (line: string) => void }} deps */
function makeHandoff({ hasSession, openPage, now = Date.now, log = () => {} }) {
  let ok = false            // the trade site has this session; forgotten when a request is refused
  let doubt = false         // a request was refused: the cookies in the jar are not to be believed
  let lastTry = -Infinity   // when the page was last loaded for a handoff that did not sign in
  let lastNo = -Infinity    // when a handoff last did not sign in
  let lastOpen = -Infinity  // when the page was last loaded at all (a session the site keeps refusing must not load it per request)
  /** @type {Verdict} */
  let lastVerdict = 'auth'
  let gen = 0               // bumped by a sign-in or sign-out: a run started before it no longer speaks for the session
  /** @type {{ promise: Promise<Verdict>, interactive: boolean, gen: number } | null} */
  let running = null

  const inJar = async () => { try { return Boolean(await hasSession()) } catch (e) { ignored('handoff:jar', e); return false } }

  // Load the page and remember how it ended (unless a sign-in or sign-out has outdated this run).
  /** @returns {Promise<Verdict>} */
  async function handOver(interactive, g) {
    const started = now()
    lastOpen = started
    /** @type {Verdict} */
    let v = 'unreachable'
    try { v = verdictOf(await openPage(HANDOFF_PAGE, { show: interactive })) } catch (e) { ignored('handoff:open', e) }
    // One line per handoff, for beta telemetry: never a cookie, an account or a URL.
    try { log(`handoff ${v} shown=${interactive ? 'yes' : 'no'} ms=${now() - started}`) } catch (e) { ignored('handoff:log', e) }
    if (g !== gen) return v
    if (v === 'ok') {
      // A handoff that worked leaves nothing remembered: the waits are for the ones that did not.
      doubt = false
      lastTry = -Infinity
      lastNo = -Infinity
    } else {
      lastTry = started
      lastNo = now()
      lastVerdict = v
    }
    return v
  }

  /** @returns {Promise<Verdict>} */
  async function run(interactive, g) {
    if (!interactive && now() - lastNo < HANDOFF_RECHECK_MS) return lastVerdict
    if (!doubt && await inJar()) return 'ok'
    if (!interactive && now() - lastTry < HANDOFF_COOLDOWN_MS) return lastVerdict
    if (!interactive && now() - lastOpen < HANDOFF_MIN_GAP_MS) return 'unreachable'
    return handOver(interactive, g)
  }

  // What is known about this session on the trade site, handing it over first when it has none.
  // Concurrent callers share one handoff. interactive: the user asked to connect, so the waits do not apply
  // and the page may be shown; it never settles for a hidden run, or for one a sign-in has outdated.
  /** @returns {Promise<Verdict>} */
  function ensure({ interactive = false } = {}) {
    if (ok) return Promise.resolve('ok')
    if (running) {
      const fits = running.gen === gen && (running.interactive || !interactive)
      return fits ? running.promise : running.promise.then(() => ensure({ interactive }), () => ensure({ interactive }))
    }
    const g = gen
    const promise = run(interactive, g)
      .then((v) => {
        if (g === gen) ok = v === 'ok'
        return v
      })
      .finally(() => { running = null })
    running = { promise, interactive, gen: g }
    return promise
  }
  // The trade site refused a request: whatever the jar holds, the session is not what it was.
  const refused = () => { ok = false; doubt = true }
  // The user signed in (or out): hand over again at the next request, whatever was learnt before.
  const reset = () => { gen++; ok = false; doubt = false; lastTry = -Infinity; lastNo = -Infinity; lastOpen = -Infinity }
  const isTrusted = () => !doubt

  return { ensure, refused, reset, isTrusted }
}

// --- how a handoff page ends ---------------------------------------------------------------------------
// seen: what the window showed at each look, oldest first: { url, loading, title, cookie (the trade site's
// session cookie is in the jar), failed (the page did not load), error (the site answered the page with an
// HTTP error) }. Returns a Verdict once the page has
// settled, null while it is still on its way. over: the wait has ended, so answer with what is known.
const CHALLENGE = /just a moment/i
const restsOn = (seen, n, test) => seen.length >= n && seen.slice(-n).every(test)
const settled = (t) => !t.loading && !CHALLENGE.test(t.title || '')
// Signed in: the page stays on its search (a signed-out visit is sent to /login a moment after loading).
// An error page at the search address (429, 5xx, a block) is not the search: the handoff loads that address directly.
const onSearch = (t) => settled(t) && !t.error && t.cookie && String(t.url).startsWith(`${TRADE_BASE}/search`) && !/[?&]code=/.test(t.url)
const onLogin = (t) => settled(t) && isPoeUrl(t.url) && /^\/login(\/|$)/i.test(new URL(t.url).pathname)

/**
 * @param {Array<{ url: string, loading: boolean, title: string, cookie: boolean, failed: boolean, error?: boolean }>} seen
 * @param {{ over?: boolean }} [opts]
 * @returns {Verdict | null}
 */
function pageVerdict(seen, { over = false } = {}) {
  const last = seen.at(-1)
  if (last?.failed) return 'unreachable'
  if (restsOn(seen, 2, onSearch)) return 'ok'
  if (restsOn(seen, 3, onLogin)) return 'auth'
  if (!over) return null
  // The wait ended on a page that never settled, or on Cloudflare's check: that is not a sign-out.
  return !last || !settled(last) || last.error ? 'unreachable' : 'auth'
}

module.exports = { makeHandoff, pageVerdict, HANDOFF_COOLDOWN_MS, HANDOFF_RECHECK_MS, HANDOFF_MIN_GAP_MS }
