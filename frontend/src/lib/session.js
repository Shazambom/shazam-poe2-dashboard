/// <reference path="./desktop-bridge.d.ts" />
// One place that knows how to connect the PoE trade session, whichever shell
// we're running in. Both the top-bar button and the Settings panel use it.
//
//   * desktop app  → window.poe2desktop.connectSession() (Electron opens the
//                    login window and reads the HttpOnly cookie natively)
//   * plain browser → no bridge; caller falls back to paste / tools/connect.py
import { toast } from './api.js'
import { gzipSync, gunzipSync, strToU8, strFromU8 } from 'fflate'
import { canon } from './canon.js'

// The ONE "are we in the desktop app" predicate (and its trade-engine refinement).
export const isDesktop = typeof window !== 'undefined' && !!window.poe2desktop
export const hasTradeEngine = typeof window !== 'undefined' && !!window.poe2desktop?.trade
export const hasMerchant = () => typeof window !== 'undefined' && !!window.poe2desktop?.merchant
export const hasCurrencyTab = () => typeof window !== 'undefined' && !!window.poe2desktop?.currencyTab?.look

export const connectBridge = () => (isDesktop ? 'desktop' : null)   // 'desktop' | null

let sessionEpoch = 0
const sessionListeners = new Set()
export const getSessionEpoch = () => sessionEpoch
export const onSessionEpoch = (fn) => {
  sessionListeners.add(fn)
  return () => sessionListeners.delete(fn)
}

// Returns a promise resolving to { ok, message }. Never rejects.
export function connectSession() {
  const bridge = connectBridge()
  if (bridge === 'desktop') {
    return window.poe2desktop.connectSession()
      .then((r) => {
        const res = r || { ok: false, message: 'no response' }
        if (res.ok) {
          sessionEpoch++
          for (const fn of sessionListeners) fn(sessionEpoch)
        }
        return res
      })
      .catch(e => ({ ok: false, message: String(e.message || e) }))
  }
  return Promise.resolve({ ok: false, message: 'no bridge' })
}

// --- trade searches -------------------------------------------------------
// PoE2 trade has its own site since 1.0 (owner, 2026-12-13); www.pathofexile.com/trade is PoE1's.
const TRADE_BASE = 'https://pathofexile2.com/trade'

export const uid = () => Math.random().toString(36).slice(2, 9)

// A search's id on the trade site IS its query: the JSON gzipped and base64url'd (measured 2026-10-01; the site
// accepts one built here, 2026-12-14). So a link to any search is built without asking the site.
export function slugOf(query) {
  const gz = gzipSync(strToU8(JSON.stringify(query)), { mtime: 0 })   // mtime 0: the same query is always the same link
  let bin = ''
  for (const b of gz) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
// The query an id carries, or null (a short id from the old site holds none).
export function queryOfSlug(slug) {
  if (!String(slug).startsWith('H4sI')) return null
  try {
    const b64 = String(slug).replace(/-/g, '+').replace(/_/g, '/')
    const bytes = Uint8Array.from(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)), c => c.charCodeAt(0))
    const j = JSON.parse(strFromU8(gunzipSync(bytes)))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null
  } catch { return null }
}

// The trade search page for a league (the Trade tab's home). PoE2 URLs carry a `poe2`
// realm segment: /trade/search/poe2/{league}[/{slug}]. A new tab always opens on Instant Buyout
// (owner, 2026-10-01: "no matter what"). On pathofexile2.com the status cannot ride in the link: ?q= is
// ignored and an empty search's id is refused ("Failed to load search state. The search is no longer valid.",
// measured 2026-12-14). So the home is the bare page, and the Workspace sets the site's delivery dropdown
// to Instant Buyout once it has loaded (WorkspaceView ensureInstantBuyout), as it does for a saved search.
export const tradeHome = (league) => `${TRADE_BASE}/search/poe2/${encodeURIComponent(league || 'Standard')}`
// Is this id an empty search (a status and nothing else: the home's own, or the blank form the site falls back
// to)? Empty filter groups are ignored. A home tab never saves one as the user's search.
const pruned = (v) => {
  if (Array.isArray(v)) return v.map(pruned).filter(x => x !== undefined)
  if (v === null) return undefined
  if (typeof v !== 'object') return v
  const o = {}
  for (const [k, x] of Object.entries(v)) {
    if (k === 'disabled' && x === false) continue   // the site's default, written back on every group
    const y = pruned(x)
    if (y !== undefined && !(typeof y === 'object' && y !== null && !Object.keys(y).length)) o[k] = y
  }
  // A stat group with no filters left ({ type: 'and', filters: [] }) asks for nothing.
  if ('filters' in v && !('filters' in o) && Object.keys(o).every(k => k === 'type')) return undefined
  return o
}
// Remembered per id: it is asked for every armed row on each store change and for every row the Live page draws.
const homeMemo = new Map()
export const isHomeSlug = (slug) => {
  let v = homeMemo.get(slug)
  if (v === undefined) {
    const q = queryOfSlug(slug)
    v = !!q && Object.keys(pruned(q) || {}).every(k => k === 'status')   // pruned to nothing at all is empty too
    if (homeMemo.size > 2000) homeMemo.clear()
    homeMemo.set(slug, v)
  }
  return v
}
// Is this row's live search one the engine runs? Armed, with a search, and the search has a filter: one with
// none matches every new listing in the league, so it is never run and never shown as live.
export const runsLive = (n) => !!n && n.kind === 'search' && !!n.armed && !!n.slug && !isHomeSlug(n.slug)

// Do two ids ask for the same search? The site re-spells a search as it loads it (null bounds, disabled:false,
// empty stat groups, its own key order), so a row's id is only replaced by one that asks for something else.
export const sameSearch = (a, b) => {
  if (a === b) return true
  const qa = queryOfSlug(a), qb = queryOfSlug(b)
  return !!qa && !!qb && canon(pruned(qa) || {}) === canon(pruned(qb) || {})
}

// Reconstruct a trade-search URL from a stored {type, slug}, injecting the league
// at open time (never stored). live=true → GGG's native live search.
export function tradeUrl({ type, slug }, league, live) {
  const u = `${TRADE_BASE}/${type || 'search'}/poe2/${encodeURIComponent(league)}/${slug}`
  return live ? `${u}/live` : u
}

// Parse a trade URL into { type, slug, live } (league is read but dropped). Looks at the
// PATHNAME only — a `?q=<json>` link has no slug and must never yield one (the JSON can
// contain '/'). Handles the PoE2 realm segment /trade/{type}/poe2/{league}/{slug}[/live], the
// older realm-less /trade/{type}/{league}/{slug}, and links to the old site's /trade2/…. Mirrored byte-for-byte in
// desktop/src/trade/urls.js (main classifies the clipboard); a desktop test pins parity.
export function parseTradeUrl(url) {
  let pathname
  try { pathname = new URL(String(url), TRADE_BASE).pathname } catch { return null }
  // With the realm segment the league AND slug must both follow it; without it, league + slug.
  const m = pathname.match(/\/trade2?\/([a-z]+)\/poe2\/[^/]+\/([^/]+?)(\/live)?\/?$/i)
    || pathname.match(/\/trade2?\/([a-z]+)\/(?!poe2\/)[^/]+\/([^/]+?)(\/live)?\/?$/i)
  if (!m) return null
  return { type: m[1], slug: m[2], live: !!m[3] }
}

// Detect auth redirects on GGG's two sites (/login, /oauth/...) that drop the search
// when bouncing back to /trade/search/..., so Workspace never saves the empty fallback slug.
export function isAuthBounceUrl(url) {
  try {
    const u = new URL(String(url), TRADE_BASE)
    if (!/(^|\.)pathofexile2?\.com$/i.test(u.hostname)) return false
    // The trade site comes back from /oauth with ?code=…, which it then trades for its session: still the bounce.
    return /^\/(?:login|oauth)(?:\/|$)/i.test(u.pathname) || u.searchParams.has('code')
  } catch { return false }
}

// Parse an EE2-style query link — /trade/search/poe2/{league}?q=<json> — into { q } where q is
// the exact JSON string (validated, never re-serialised). Exchange links and non-JSON → null.
export function parseTradeQueryUrl(url) {
  let u
  try { u = new URL(String(url), TRADE_BASE) } catch { return null }
  if (!/\/trade2?\/search\/(?:poe2\/)?[^/]+\/?$/i.test(u.pathname)) return null
  const q = u.searchParams.get('q')
  if (!q) return null
  try { const j = JSON.parse(q); if (!j || typeof j !== 'object') return null } catch { return null }
  return { q }
}

// The search a trade link carries, read from the link itself — no request: a saved search's slug is
// its query gzipped and base64'd (measured 2026-10-01); a ?q= link carries the JSON. Returns the
// site's search body ({ query, sort? }), or null for anything else (an exchange link, a short id).
export async function searchOfLink(url) {
  const q = parseTradeQueryUrl(url)
  if (q) { const j = JSON.parse(q.q); return j.query && typeof j.query === 'object' ? j : { query: j } }
  const p = parseTradeUrl(url)
  if (!p || p.type !== 'search') return null
  const query = queryOfSlug(p.slug)
  return query ? { query } : null
}

// The link for a stored { q } (a search body or a bare query, as JSON), league injected at open time (never
// stored). The trade site (pathofexile2.com) ignores the old ?q= form, so the query rides as the search id.
// A q that is not a query opens the league's bare search page.
export function queryUrl({ q }, league) {
  let query = null
  try {
    const j = JSON.parse(q)
    if (j && typeof j === 'object' && !Array.isArray(j)) query = j.query && typeof j.query === 'object' ? j.query : j
  } catch { query = null }
  const page = tradeHome(league)
  return query ? `${page}/${slugOf(query)}` : page
}

// Open a trade search — a real logged-in window in the desktop app, a new tab in a
// browser. Human then reads results and whispers manually.
export function openTrade(url) {
  if (typeof window !== 'undefined' && window.poe2desktop?.openTrade) window.poe2desktop.openTrade(url)
  else window.open(url, '_blank', 'noopener')
}

// Convenience for the top bar: connect, toast the result, run onDone on success.
export async function connectSessionWithToast(onDone) {
  const r = await connectSession()
  toast(r.message, r.ok !== false)
  if (r.ok) onDone?.()
  return r
}
