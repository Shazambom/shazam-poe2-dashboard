// Built-in inline trade-site listing price converter: converts non-whole-divine listings using the
// bundled local backend's live rates (/api/strategy/calc?prices=1 + /api/currencies) along a
// div -> chaos -> exalt display ladder. Zero external calls, zero extra GGG requests, zero toggles.
'use strict'
const { ignored } = require('../ignored.js')
const { backendFetch } = require('../local-backend.js')
const { lazyAsync } = require('./lazy.js')

const PRICE_TTL_MS = 5 * 60_000
const RETRY_BACKOFF_MS = 10_000
const FETCH_TIMEOUT_MS = 5_000

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const SHORTHAND_ALIASES = Object.freeze({
  div: 'divine',
  divs: 'divine',
  ex: 'exalted',
  exalt: 'exalted',
  exalts: 'exalted',
  c: 'chaos',
  alch: 'alch',
  annul: 'annul',
  mirror: 'mirror',
  mirrors: 'mirror',
})

/**
 * Normalize a currency name/id from trade DOM text or GGG metadata into a lookup key.
 * Self-contained so it can be serialized into Chromium's isolated world without outer references.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeCurrencyKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[×:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * @param {Record<string, string>} out
 * @param {(k: string, id: string) => void} setExact
 * @param {(k: string, id: string) => void} setIfFree
 * @param {{ id?: string, name?: string }} c
 */
function addCurrencyEntry(out, setExact, setIfFree, c) {
  if (!c || typeof c.id !== 'string' || !c.id || FORBIDDEN_KEYS.has(c.id)) return
  const id = c.id
  setExact(id, id)
  if (typeof c.name !== 'string' || !c.name) return
  const n = normalizeCurrencyKey(c.name)
  setExact(n, id)
  if (n.endsWith(' orb')) setIfFree(n.slice(0, -4), id)
  if (n.startsWith('orb of ')) setIfFree(n.slice(7), id)
}

/**
 * Build a compact lowercase alias -> canonical currency id map from /api/currencies and TAP options.
 * Uses a null-prototype object and rejects prototype keys so untrusted DOM strings can never hit
 * Object.prototype properties.
 * @param {Array<{ id?: string, name?: string }>} [currencies]
 * @param {Iterable<{ id?: string, text?: string }>} [options]
 * @returns {Record<string, string>}
 */
function buildCurrencyAliases(currencies = [], options = []) {
  /** @type {Record<string, string>} */
  const out = Object.create(null)
  const setExact = (k, id) => {
    const nk = normalizeCurrencyKey(k)
    if (nk && !FORBIDDEN_KEYS.has(nk)) out[nk] = id
  }
  const setIfFree = (k, id) => {
    const nk = normalizeCurrencyKey(k)
    if (nk && !FORBIDDEN_KEYS.has(nk) && !(nk in out)) out[nk] = id
  }
  for (const c of Array.isArray(currencies) ? currencies : []) addCurrencyEntry(out, setExact, setIfFree, c)
  for (const o of options || []) {
    if (!o || typeof o.id !== 'string' || !o.id || FORBIDDEN_KEYS.has(o.id)) continue
    setIfFree(o.id, o.id)
    if (typeof o.text === 'string' && o.text) setIfFree(o.text, o.id)
  }
  for (const [shortKey, targetId] of Object.entries(SHORTHAND_ALIASES)) setIfFree(shortKey, targetId)
  return out
}

/**
 * Read a finite positive own-property rate from a rate map, else 0.
 * Self-contained for world-42 serialization.
 * @param {Record<string, number> | null | undefined} rates
 * @param {string} key
 * @returns {number}
 */
function ownPosRate(rates, key) {
  if (!rates || typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(rates, key)) return 0
  const v = rates[key]
  return Number.isFinite(v) && v > 0 ? v : 0
}

/**
 * Convert a listing price into the first useful target on the div -> chaos -> exalt ladder.
 * Self-contained for world-42 serialization (depends only on ownPosRate).
 * @param {number} amount
 * @param {string} currencyId
 * @param {Record<string, number>} rates divine-normalized prices (rates.divine === 1)
 * @returns {{ value: number, unit: string, suffix: string } | null}
 */
function convertListingPrice(amount, currencyId, rates) {
  const fromRate = Number.isFinite(amount) && amount > 0 ? ownPosRate(rates, currencyId) : 0
  if (!fromRate || (currencyId === 'divine' && amount >= 1 && Number.isInteger(amount))) return null
  const divVal = amount * fromRate
  if (!Number.isFinite(divVal)) return null
  const chaosPx = ownPosRate(rates, 'chaos') || Infinity
  /** @type {Array<[string, string, number]>} */
  const steps = [['divine', 'div', 0.5], ['chaos', 'c', chaosPx], ['exalted', 'ex', 0]]
  for (let i = 0; i < steps.length; i++) {
    const [unit, suffix, floor] = steps[i]
    const px = currencyId !== unit ? ownPosRate(rates, unit) : 0
    if (px && divVal >= floor && Number.isFinite(divVal / px)) {
      return { value: divVal / px, unit, suffix }
    }
  }
  return null
}

/**
 * Format a converted price matching frontend/src/lib/wealth.js rounding rules.
 * Skips sub-0.001 dust so scientific notation (e.g. 5e-7) never appears.
 * Self-contained for world-42 serialization.
 * @param {{ value: number, suffix: string } | null} conv
 * @returns {string}
 */
function formatConvertedPrice(conv) {
  if (!conv || !Number.isFinite(conv.value) || conv.value < 0.001) return ''
  const v = conv.value
  let num
  if (v >= 100) {
    num = Math.round(v).toLocaleString('en-US')
  } else if (v >= 1) {
    num = Number(v.toFixed(1)).toLocaleString('en-US', { maximumFractionDigits: 1 })
  } else {
    num = String(Number(v.toPrecision(3)))
  }
  return conv.suffix === 'c' ? `≈ ${num}c` : `≈ ${num} ${conv.suffix}`
}

/**
 * Parse a trade DOM .price fallback string + optional img alt/title hint into { amount, currency }.
 * Rejects ranges (10-20), fractions (1/2), negatives (-1,500), malformed commas (1,5), and
 * Bulk Item Exchange ratios (⇐ / ⇒). Self-contained for world-42 serialization.
 * @param {string} text
 * @param {string} currencyHint
 * @param {Record<string, string>} aliases
 * @returns {{ amount: number, currency: string } | null}
 */
function parsePriceText(text, currencyHint, aliases) {
  if (!aliases || typeof aliases !== 'object') return null
  const raw = String(text || '').replace(/\s+/g, ' ').trim()
  if (!raw || /[⇐⇒/]/.test(raw) || /\d\s*[-–—]\s*\d/.test(raw)) return null
  const match = raw.match(/(?:^|[^0-9.,/-])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?=\s|[×x]|$)/i)
  if (!match) return null
  const numStart = (match.index || 0) + match[0].length - match[1].length
  if (numStart > 0 && /[-.,/]/.test(raw[numStart - 1])) return null
  const amount = Number(match[1].replace(/,/g, ''))
  if (!(amount > 0)) return null
  const lookup = (s) => {
    const k = normalizeCurrencyKey(s)
    return k && Object.prototype.hasOwnProperty.call(aliases, k) && typeof aliases[k] === 'string' ? aliases[k] : ''
  }
  const tail = raw.slice((match.index || 0) + match[0].length).replace(/^\s*[×x]\s*/i, '')
  const currency = lookup(currencyHint) || lookup(tail)
  return currency ? { amount, currency } : null
}

/**
 * Filter /api/strategy/calc?prices=1 down to finite positive numeric divine rates.
 * @param {unknown} raw
 * @returns {Record<string, number>}
 */
function sanitizeRates(raw) {
  /** @type {Record<string, number>} */
  const out = Object.create(null)
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v)
    if (typeof k === 'string' && k && !FORBIDDEN_KEYS.has(k) && Number.isFinite(n) && n > 0) out[k] = n
  }
  return out
}

/**
 * Main-process rate & currency alias feed backed strictly by the local backend.
 * Loads /api/currencies once via lazyAsync, TTL-caches /api/strategy/calc?prices=1 with in-flight
 * coalescing, timeouts, and pre-serialized JSON payloads.
 * @param {{
 *   getBackendUrl: () => string,
 *   fetchFn?: (url: string, init?: RequestInit) => Promise<{ ok: boolean, json: () => Promise<any> }>,
 *   now?: () => number,
 *   ttlMs?: number,
 * }} opts
 */
function makePriceFeed({ getBackendUrl, fetchFn = backendFetch, now = Date.now, ttlMs = PRICE_TTL_MS }) {
  /** @type {Array<{ id?: string, name?: string }>} */
  let currencies = []
  /** @type {Map<string, { id: string, text: string }>} */
  const tapOptions = new Map()
  /** @type {Record<string, string>} */
  let aliases = buildCurrencyAliases([], [])
  /** @type {{ ver: number, rates: Record<string, number>, aliases: Record<string, string>, json: string } | null} */
  let snap = null
  let ver = 0
  let fetchedAt = 0
  let failedAt = 0
  let curFailedAt = 0
  /** @type {Promise<typeof snap> | null} */
  let inFlight = null

  const timedFetch = (url) => {
    const init = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
      : undefined
    return fetchFn(url, init)
  }

  const loadCurrencies = lazyAsync(async () => {
    const base = String(getBackendUrl() || '').replace(/\/+$/, '')
    const res = await timedFetch(`${base}/api/currencies`)
    if (!res || !res.ok) throw new Error('currencies http error')
    const data = await res.json()
    const list = Array.isArray(data?.currencies) ? data.currencies : []
    if (!list.length) throw new Error('currencies empty')
    currencies = list
    aliases = buildCurrencyAliases(currencies, tapOptions.values())
    curFailedAt = 0
    return list
  })

  function rebuildSnapshot(rates) {
    ver += 1
    const payload = { ver, rates, aliases }
    snap = { ver, rates, aliases, json: JSON.stringify(payload) }
    return snap
  }

  async function tryCurrencies() {
    if (currencies.length) return true
    if (curFailedAt && now() - curFailedAt < RETRY_BACKOFF_MS) return false
    try {
      await loadCurrencies()
      return true
    } catch (e) {
      curFailedAt = now()
      ignored('priceconv:currencies', e)
      return false
    }
  }

  async function fetchRates() {
    const base = String(getBackendUrl() || '').replace(/\/+$/, '')
    const res = await timedFetch(`${base}/api/strategy/calc?prices=1`)
    if (!res || !res.ok) return null
    const data = await res.json()
    const rates = sanitizeRates(data?.prices)
    return Object.keys(rates).length ? rates : null
  }

  async function refresh() {
    try {
      const needRates = !snap || now() - fetchedAt >= ttlMs
      const [gotCur, rates] = await Promise.all([
        tryCurrencies(),
        needRates ? fetchRates() : Promise.resolve(snap ? snap.rates : null),
      ])
      if (!rates) { failedAt = now(); return snap }
      if (needRates) { fetchedAt = now(); failedAt = 0 }
      return (needRates || gotCur || !snap) ? rebuildSnapshot(rates) : snap
    } catch (e) {
      ignored('priceconv:prices', e)
      failedAt = now()
      return snap
    }
  }

  /**
   * @returns {Promise<{ ver: number, rates: Record<string, number>, aliases: Record<string, string>, json: string } | null>}
   */
  function getSnapshot() {
    const t = now()
    const ratesFresh = Boolean(snap && t - fetchedAt < ttlMs)
    const curNeedRetry = !currencies.length && (!curFailedAt || t - curFailedAt >= RETRY_BACKOFF_MS)
    if (ratesFresh && !curNeedRetry) return Promise.resolve(snap)
    if (!ratesFresh && failedAt && t - failedAt < RETRY_BACKOFF_MS && !curNeedRetry) return Promise.resolve(snap)
    if (!inFlight) {
      const p = refresh().finally(() => { if (inFlight === p) inFlight = null })
      inFlight = p
    }
    return inFlight
  }

  function recordTapOptions(opts) {
    let dirty = false
    for (const o of opts) {
      if (!o || typeof o.id !== 'string' || !o.id || FORBIDDEN_KEYS.has(o.id)) continue
      const text = typeof o.text === 'string' ? o.text : ''
      const prev = tapOptions.get(o.id)
      if (!prev || prev.text !== text) {
        tapOptions.set(o.id, { id: o.id, text })
        dirty = true
      }
    }
    return dirty
  }

  /**
   * Merge GGG TAP price-filter options into the alias table; returns true iff any alias changed.
   * Deduplicates by id in a Map so repeated webview option replays do O(k) no-ops with zero growth.
   * @param {Array<{ id?: string, text?: string }>} opts
   * @returns {boolean}
   */
  function mergeOptions(opts) {
    if (!Array.isArray(opts) || !opts.length || !recordTapOptions(opts)) return false
    const next = buildCurrencyAliases(currencies, tapOptions.values())
    const changed = Object.entries(next).some(([k, v]) => aliases[k] !== v)
    if (!changed) return false
    aliases = next
    if (snap) rebuildSnapshot(snap.rates)
    return true
  }

  return {
    getSnapshot,
    mergeOptions,
    currentSnapshot: () => snap,
  }
}

/**
 * Self-contained world-42 DOM plugin for inline listing price conversion.
 * Serialized into isolated world 42 alongside normalizeCurrencyKey, convertListingPrice,
 * formatConvertedPrice, and parsePriceText. Uses no Node/browser globals outside `doc`.
 * @param {any} doc
 * @param {any} host
 * @param {number} maxListings
 */
function installPriceConv(doc, host, maxListings) {
  const listings = new Map()
  const rowStamp = new WeakMap()
  let rates = null
  let aliases = null
  let rateVer = 0

  function hintFromPriceEl(priceEl) {
    if (typeof priceEl.querySelector !== 'function') return ''
    const curNode = priceEl.querySelector('.currency-text')
    if (curNode && curNode.textContent) return curNode.textContent
    const img = priceEl.querySelector('img[alt], img[title]')
    return img ? (img.getAttribute('alt') || img.getAttribute('title') || '') : ''
  }

  function applyBadge(priceEl, label) {
    const existing = typeof priceEl.querySelector === 'function' ? priceEl.querySelector('[data-arb-conv]') : null
    if (!label) {
      if (existing && typeof existing.remove === 'function') existing.remove()
      return
    }
    if (existing && existing.getAttribute('data-arb-key') === label) return
    const badge = existing || doc.createElement('div')
    if (!existing) {
      badge.className = 'arb-conv'
      badge.setAttribute('data-arb-conv', '1')
    }
    badge.setAttribute('data-arb-key', label)
    badge.textContent = label
    if (!existing) priceEl.appendChild(badge)
  }

  function updateRow(row, root) {
    if (host.isExchangeRow(row, root)) return
    const priceEl = row && typeof row.querySelector === 'function' ? row.querySelector('.price') : null
    if (!priceEl) return
    const id = typeof row.getAttribute === 'function' ? row.getAttribute('data-id') : null
    const tapRow = id ? listings.get(id) : null
    const rawText = tapRow ? '' : host.readOwnText(priceEl)
    const hint = tapRow ? '' : hintFromPriceEl(priceEl)
    const sig = tapRow
      ? `${rateVer}|t|${tapRow.amount}|${tapRow.currency}`
      : `${rateVer}|d|${rawText}|${hint}`
    if (rowStamp.get(row) === sig) return
    const parsed = tapRow || (aliases ? parsePriceText(rawText, hint, aliases) : null)
    const conv = parsed && rates ? convertListingPrice(parsed.amount, parsed.currency, rates) : null
    applyBadge(priceEl, formatConvertedPrice(conv))
    rowStamp.set(row, sig)
  }

  host.registerResultsPlugin((root) => {
    if (!rates || host.isExchangePage() || !root || typeof root.querySelectorAll !== 'function') return
    const rows = root.querySelectorAll('.row')
    for (let i = 0; i < rows.length; i++) updateRow(rows[i], root)
  })

  host.updatePrices = (payload) => {
    if (!payload || typeof payload !== 'object') return false
    if (payload.rates && typeof payload.rates === 'object') rates = payload.rates
    if (payload.aliases && typeof payload.aliases === 'object') aliases = payload.aliases
    rateVer = Number(payload.ver) || (rateVer + 1)
    host.scheduleScan()
    return true
  }

  host.mergeListings = (rows) => {
    if (!Array.isArray(rows) || !rows.length) return false
    const cap = maxListings > 0 ? maxListings : 500
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      if (r && typeof r.id === 'string' && Number.isFinite(r.amount) && typeof r.currency === 'string') {
        listings.set(r.id, { amount: r.amount, currency: r.currency })
      }
    }
    while (listings.size > cap) {
      const firstKey = listings.keys().next().value
      listings.delete(firstKey)
    }
    host.scheduleScan()
    return true
  }

  host.clearListings = () => {
    listings.clear()
    return true
  }
}

module.exports = {
  PRICE_TTL_MS,
  RETRY_BACKOFF_MS,
  normalizeCurrencyKey,
  buildCurrencyAliases,
  ownPosRate,
  convertListingPrice,
  formatConvertedPrice,
  parsePriceText,
  makePriceFeed,
  installPriceConv,
}
