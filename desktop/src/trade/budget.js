// Client for the backend-owned pathofexile.com rate budget.
//
// Electron (live-search fetch + whisper) and the bundled backend (exchange sweeps) hit the same
// account/IP limits, so ONE process must own the budget: the backend's gateway.Policy does. Before
// each trade request the engine reserves a slot here (a loopback POST that answers in ~1ms, ahead
// of a request to pathofexile.com that takes hundreds), and afterwards reports the response's
// X-Rate-Limit headers so the backend's view stays exact. If the local backend is unreachable we
// fail OPEN (same as having no budget) — the app never blocks the user on its own diagnostics.
'use strict'
const { ignored } = require('../ignored.js')
const { backendFetch } = require('../local-backend.js')

class RateLimitError extends Error {
  constructor(retryAfter) { super(`rate-limited, retry in ${retryAfter}s`); this.retryAfter = retryAfter; this.code = 'RATE_LIMITED' }
}

let _backendUrl = () => 'http://127.0.0.1:8210'
/** @type {(() => Promise<string>) | null} what the trade site says about this session, asked before a slot is reserved */
let _ready = null
/** @param {{ backendUrl?: () => string, ready?: () => Promise<string> }} opts */
function configure({ backendUrl, ready }) {
  if (backendUrl) _backendUrl = backendUrl
  if (ready) _ready = ready
}

// opts.spare (0–1): a low-priority request — only with that share of every window free (gateway.Policy.headroom).
async function acquire(policy, opts = {}) {
  let r
  try {
    const resp = await backendFetch(`${_backendUrl()}/api/ratelimits/acquire`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.spare ? { policy, spare: opts.spare } : { policy }),
      signal: AbortSignal.timeout(3000),
    })
    r = await resp.json()
  } catch { return }                       // backend down → fail open
  if (r && r.ok === false) throw new RateLimitError(Math.max(1, Math.ceil(r.retry_after_s || 1)))
}

// Only the rate-limit family + Retry-After are reported (never cookies or bodies).
function observe(policy, status, headers) {
  const h = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const key = k.toLowerCase()
    if (key.startsWith('x-rate-limit') || key === 'retry-after') h[key] = Array.isArray(v) ? v[0] : String(v)
  }
  // Fire-and-forget for most callers. The answer (never a rejection) is what the budget now holds:
  // { penalty_remaining_s } after a 429, or null when the backend could not be asked.
  try {
    return backendFetch(`${_backendUrl()}/api/ratelimits/observe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy, status, headers: h }), signal: AbortSignal.timeout(3000),
    }).then((r) => r.json()).catch((e) => { ignored('budget:observe', e); return null })
  } catch (e) { ignored('budget:observe', e); return Promise.resolve(null) }
}

// Tell the backend a request it didn't make just spent a slot (an EE2 price check on the same
// account/IP — batch 4-B). Fire-and-forget; the backend folds it in without penalising.
function hint(policy) {
  try {
    backendFetch(`${_backendUrl()}/api/ratelimits/hint`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ policy }), signal: AbortSignal.timeout(3000),
    }).catch((e) => ignored('budget:hint', e))
  } catch (e) { ignored('budget:hint', e) }
}

// One trade-site request under the shared budget: reserve a slot, send, report the headers, classify.
// Every caller (Sales, the unique pricer) reads the same answer: { ok: true, status, data, date? } (date:
// the site's clock, its Date header — Sales compares sale times with it) or
// { ok: false, error: 'rate' | 'auth' | 'HTTP n' | message, status?, retryAfter? }.
// deps: { request(req) → { status, headers, body }, budget: { acquire, observe } } (injectable for tests).
/**
 * @typedef {{ status: number, headers?: Record<string, any>, body?: string }} TradeResponse
 * @typedef {{ acquire: (policy: string, opts?: { spare?: number }) => Promise<unknown>, observe: (policy: string, status: number, headers?: Record<string, any>) => void }} Budget
 * @typedef {{ request: (req: any) => Promise<TradeResponse>, budget: Budget, ready?: () => Promise<string> }} BudgetDeps
 * @typedef {{ ok: boolean, error?: string, status?: number, retryAfter?: number, data?: any, date?: string }} Budgeted
 */
/**
 * @param {BudgetDeps} deps
 * @param {string} policy
 * @param {any} req
 * @param {{ spare?: number }} [opts]
 * @returns {Promise<Budgeted>}
 */
async function budgeted({ request, budget, ready = _ready }, policy, req, opts) {
  // No session on the trade site (handoff.js): nothing would be sent, so nothing is reserved either.
  if (ready && await ready() === 'auth') return { ok: false, error: 'auth', status: 401 }
  try { await (opts ? budget.acquire(policy, opts) : budget.acquire(policy)) } catch (e) { return { ok: false, error: 'rate', retryAfter: e.retryAfter } }
  let resp
  try { resp = await request(req) } catch (e) { return { ok: false, error: String(e && e.message || e) } }
  budget.observe(policy, resp.status, resp.headers)
  return answered(resp)
}

/** What the site answered, as every caller reads it. @param {TradeResponse} resp @returns {Budgeted} */
function answered(resp) {
  if (resp.status === 429) return { ok: false, error: 'rate', status: 429, retryAfter: Number(resp.headers?.['retry-after'] || 60) }
  if (resp.status === 401 || resp.status === 403) return { ok: false, error: 'auth', status: resp.status }
  if (resp.status !== 200) return { ok: false, error: `HTTP ${resp.status}`, status: resp.status }
  let data = null
  try { data = JSON.parse(resp.body) } catch (e) { ignored('budget:parse-body', e) }
  const date = resp.headers?.date
  return { ok: true, status: 200, data, ...(date ? { date } : {}) }
}

module.exports = { RateLimitError, configure, acquire, observe, hint, budgeted }
