// Trading → Sales (roadmap batch 6): fetch the trade site's Merchant History through the user's own
// logged-in session (proxy.js) under the shared rate budget (policy trade-history), then hand the rows
// to the bundled backend's ledger (POST /api/sales/ingest on loopback). Nothing is written to the
// trade site. Dependencies are injectable for tests.
'use strict'
const { backendFetch } = require('../local-backend.js')
const { budgeted } = require('./budget.js')
const { TRADE_BASE, TRADE_API } = require('./urls.js')

const POLICY = 'trade-history'

// A history request the site never answered (the budget refused it, or it failed): logged, passed back.
/**
 * @param {import('./budget.js').Budgeted} res
 * @param {(line: string) => void} log
 */
function unanswered(res, log) {
  log(`sales-fetch status=${res.error === 'rate' ? 'budget' : 'error'} n=0 policy="${POLICY}"${res.error === 'rate' ? ` retry=${res.retryAfter || '?'}` : ''}`)
  return res.error === 'rate' ? { ok: false, error: 'rate', retryAfter: res.retryAfter } : { ok: false, error: res.error }
}

const SALE_ITEM_KEYS = [
  'name', 'typeLine', 'baseType', 'rarity', 'frameType', 'icon', 'ilvl',
  'corrupted', 'mirrored', 'identified', 'properties', 'requirements',
  'enchantMods', 'runeMods', 'implicitMods', 'explicitMods',
  'desecratedMods', 'mutatedMods', 'craftedMods', 'fracturedMods',
]

function compactSaleItem(it) {
  if (!it || typeof it !== 'object') return {}
  const out = {}
  for (const k of SALE_ITEM_KEYS) if (it[k] !== undefined) out[k] = it[k]
  return out
}

// Only the fields the ledger and ItemCard render cross to the backend (never the account block
// or heavy unused GGG blobs like socketedItems / grantedSkills).
function ledgerRows(rows) {
  return rows.filter(r => r && r.item_id && r.time).map(r => ({ item_id: String(r.item_id), time: String(r.time), item: compactSaleItem(r.item), price: r.price ? { amount: r.price.amount, currency: r.price.currency } : null }))
}

// The site's clock (its Date header) lets the backend compare sale times with the user's last count.
function ingestBody(lg, result, date) {
  const siteTime = date ? new Date(date) : null
  return { league: lg, result, ...(siteTime && !isNaN(/** @type {any} isNaN coerces the Date to its time value */ (siteTime)) ? { server_time: siteTime.toISOString() } : {}) }
}

/** @param {import('./listings.js').TradeDeps & { backendUrl: () => string }} deps */
function makeSalesFetcher({ request, budget, backendUrl, log = () => {} }) {
  // request({ path, referer }) → { status, headers, body }   budget: { acquire, observe }   backendUrl(): string
  /**
   * @param {string} league
   * @returns {Promise<import('./budget.js').Budgeted & Record<string, any>>}
   */
  return async function fetchSales(league) {
    const lg = String(league || '').trim()
    if (!lg) return { ok: false, error: 'no league' }
    const res = await budgeted({ request, budget }, POLICY, { path: `${TRADE_API}/history/poe2/${encodeURIComponent(lg)}`, referer: `${TRADE_BASE}/history` })
    if (!res.ok && res.status == null) return unanswered(res, log)   // refused by the budget, or the request never got an answer
    const rows = res.ok && Array.isArray(res.data?.result) ? res.data.result : []
    log(`sales-fetch status=${res.status} n=${rows.length} policy="${POLICY}"`)
    if (!res.ok) return res
    const result = ledgerRows(rows)
    const body = ingestBody(lg, result, res.date)
    let ingest
    try {
      const r = await backendFetch(`${backendUrl()}/api/sales/ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
      ingest = await r.json()
    } catch (e) { return { ok: false, error: 'backend: ' + String(e && e.message || e), fetched: result.length } }
    const { new: n, total, credited = 0, added = {} } = ingest
    log(`sales-ingest new=${n} credited=${credited} total=${total}`)
    return { ok: true, status: 200, fetched: result.length, new: n, total, credited, added }
  }
}

module.exports = { makeSalesFetcher, POLICY }
