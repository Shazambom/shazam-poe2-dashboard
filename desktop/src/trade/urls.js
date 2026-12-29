// Trade-URL helpers for the MAIN process (clipboard classification). tradeUrl, parseTradeUrl,
// parseTradeQueryUrl and isExchangeUrl are the CommonJS twins of frontend/src/lib/session.js — Electron's
// main cannot require that ES module, so the copies are pinned by desktop/test/clipboard-add.test.mjs;
// change both together. Opening a stored query is the renderer's alone (session.js queryUrl).
'use strict'
// PoE2 trade has its own site since 1.0 (owner, 2026-12-13): the page at pathofexile2.com/trade, its API at
// /api/trade. The account (sign-in, /my-account) stays on www.pathofexile.com, whose /trade is PoE1's.
const POE_ORIGIN = 'https://www.pathofexile.com'
const TRADE_ORIGIN = 'https://pathofexile2.com'
const TRADE_BASE = `${TRADE_ORIGIN}/trade`
const TRADE_API = '/api/trade'
const FETCH_MAX = 10   // the fetch call takes at most ten listing ids
// The site a request path belongs to: the trade API to the trade site, everything else to the account site.
const originFor = (path) => (String(path).startsWith(`${TRADE_API}/`) ? TRADE_ORIGIN : POE_ORIGIN)
// One trust-boundary check for "is this one of GGG's two sites", shared by the open-trade handler and the
// webview navigation guards so they can't diverge. The trade site signs in by bouncing through the account site.
const isPoeUrl = (url) => /^https:\/\/([a-z0-9-]+\.)*pathofexile2?\.com\//i.test(String(url))
const isTradePageUrl = (url) => {
  if (!isPoeUrl(url)) return false
  try { return /^\/trade2?(?:\/|$)/i.test(new URL(String(url)).pathname) } catch { return false }
}

const INSTANT_BUYOUT = { option: 'securable' }   // a price is what a buyer can pay now
function tradeUrl({ type, slug }, league, live) {
  const u = `${TRADE_BASE}/${type || 'search'}/poe2/${encodeURIComponent(league)}/${slug}`
  return live ? `${u}/live` : u
}

function parseTradeUrl(url) {
  let pathname
  try { pathname = new URL(String(url), TRADE_BASE).pathname } catch { return null }
  // With the realm segment the league AND slug must both follow it; without it, league + slug.
  const m = pathname.match(/\/trade2?\/([a-z]+)\/poe2\/[^/]+\/([^/]+?)(\/live)?\/?$/i)
    || pathname.match(/\/trade2?\/([a-z]+)\/(?!poe2\/)[^/]+\/([^/]+?)(\/live)?\/?$/i)
  if (!m) return null
  return { type: m[1], slug: m[2], live: Boolean(m[3]) }
}

function parseTradeQueryUrl(url) {
  let u
  try { u = new URL(String(url), TRADE_BASE) } catch { return null }
  if (!/\/trade2?\/search\/(?:poe2\/)?[^/]+\/?$/i.test(u.pathname)) return null
  const q = u.searchParams.get('q')
  if (!q) return null
  try { const j = JSON.parse(q); if (!j || typeof j !== 'object') return null } catch { return null }
  return { q }
}

// A stored { q } written out as a ?q= link: the text form a diagnostic line carries (dev-ee2-telemetry.js) and
// that parseTradeQueryUrl reads back. It is NOT how a search is opened: pathofexile2.com ignores ?q=, so the
// renderer opens a query as an id link (frontend session.js queryUrl, which gzips the query into the id).
const queryLinkText = ({ q }, league) => `${TRADE_BASE}/search/poe2/${encodeURIComponent(league || 'Standard')}?q=${encodeURIComponent(q)}`

const isExchangeUrl = (url) => { try { return /\/trade2?\/exchange\//i.test(new URL(String(url), TRADE_BASE).pathname) } catch { return false } }

module.exports = { POE_ORIGIN, TRADE_ORIGIN, TRADE_BASE, TRADE_API, originFor, isPoeUrl, isTradePageUrl, FETCH_MAX, INSTANT_BUYOUT, tradeUrl, parseTradeUrl, parseTradeQueryUrl, queryLinkText, isExchangeUrl }
