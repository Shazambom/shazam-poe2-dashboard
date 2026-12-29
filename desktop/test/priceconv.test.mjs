// Tests for desktop/src/trade/priceconv.js: currency alias normalization, div/chaos/exalt conversion
// ladder, DOM .price fallback parser, local-backend rate feed caching, and world-42 DOM badge plugin.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const {
  normalizeCurrencyKey,
  buildCurrencyAliases,
  convertListingPrice,
  formatConvertedPrice,
  parsePriceText,
  makePriceFeed,
  PRICE_TTL_MS,
  RETRY_BACKOFF_MS,
} = require('../src/trade/priceconv.js')
const { ENHANCE_SCRIPT } = require('../src/trade/enhance.js')

// Real live PoE 2 snapshot ratios (divine = 1.0, ~16.3c/div, ~378ex/div, ~23.2ex/c).
const RATES = {
  divine: 1.0,
  chaos: 0.06126134766447198,
  exalted: 0.002645651466347471,
  annul: 0.4601656007006183,
  vaal: 0.008917928960180834,
  alch: 0.0028727589294453067,
  mirror: 3389.8968451184687,
  'perfect-exalted-orb': 2.361034704659287,
}

const CURRENCIES = [
  { id: 'divine', name: 'Divine Orb' },
  { id: 'chaos', name: 'Chaos Orb' },
  { id: 'exalted', name: 'Exalted Orb' },
  { id: 'annul', name: 'Orb of Annulment' },
  { id: 'alch', name: 'Orb of Alchemy' },
  { id: 'vaal', name: 'Vaal Orb' },
  { id: 'mirror', name: 'Mirror of Kalandra' },
  { id: 'perfect-exalted-orb', name: 'Perfect Exalted Orb' },
]

test('buildCurrencyAliases maps canonical ids, names, orb stems, shorthands, and TAP options', () => {
  const aliases = buildCurrencyAliases(CURRENCIES, [
    { id: 'exalted', text: 'Exalted Orb' },
    { id: 'custom-shard', text: 'Custom Shard' },
  ])
  assert.equal(aliases[normalizeCurrencyKey('Divine Orb')], 'divine')
  assert.equal(aliases[normalizeCurrencyKey('divine')], 'divine')
  assert.equal(aliases[normalizeCurrencyKey('div')], 'divine')
  assert.equal(aliases[normalizeCurrencyKey('Exalted Orb')], 'exalted')
  assert.equal(aliases[normalizeCurrencyKey('exalt')], 'exalted')
  assert.equal(aliases[normalizeCurrencyKey('ex')], 'exalted')
  assert.equal(aliases[normalizeCurrencyKey('Chaos Orb')], 'chaos')
  assert.equal(aliases[normalizeCurrencyKey('Orb of Annulment')], 'annul')
  assert.equal(aliases[normalizeCurrencyKey('annulment')], 'annul')
  assert.equal(aliases[normalizeCurrencyKey('Orb of Alchemy')], 'alch')
  assert.equal(aliases[normalizeCurrencyKey('alchemy')], 'alch')
  assert.equal(aliases[normalizeCurrencyKey('Perfect Exalted Orb')], 'perfect-exalted-orb')
  assert.equal(aliases[normalizeCurrencyKey('Custom Shard')], 'custom-shard')
  assert.equal(normalizeCurrencyKey('  Exalted   Orb × '), 'exalted orb')
})

test('convertListingPrice follows the div -> chaos -> exalt ladder and skips noisy whole divines and <1c exalts', () => {
  /** @type {(amt: number, cur: string, rates?: Record<string, number>) => string} */
  const show = (amt, cur, rates = RATES) => formatConvertedPrice(convertListingPrice(amt, cur, rates))

  // Whole divines >= 1: skipped (zero clutter)
  assert.equal(convertListingPrice(1, 'divine', RATES), null)
  assert.equal(convertListingPrice(5, 'divine', RATES), null)
  assert.equal(convertListingPrice(100, 'divine', RATES), null)

  // Fractional divines: converted to chaos
  assert.equal(show(0.5, 'divine'), '≈ 8.2c')
  assert.equal(show(1.5, 'divine'), '≈ 24.5c')

  // Exalts: >= 0.5 div -> div; >= 1c -> chaos; < 1c -> skipped (no clutter on cheap exalt rows)
  assert.equal(show(400, 'exalted'), '≈ 1.1 div')
  assert.equal(show(200, 'exalted'), '≈ 0.529 div')
  assert.equal(show(100, 'exalted'), '≈ 4.3c')
  assert.equal(show(30, 'exalted'), '≈ 1.3c')
  assert.equal(convertListingPrice(10, 'exalted', RATES), null)
  assert.equal(convertListingPrice(1, 'exalted', RATES), null)

  // Chaos: >= 0.5 div -> div; < 0.5 div -> exalt
  assert.equal(show(20, 'chaos'), '≈ 1.2 div')
  assert.equal(show(10, 'chaos'), '≈ 0.613 div')
  assert.equal(show(5, 'chaos'), '≈ 116 ex')
  assert.equal(show(1, 'chaos'), '≈ 23.2 ex')

  // Exotic currencies: auto-picked into div, c, or ex by value
  assert.equal(show(1, 'annul'), '≈ 7.5c')
  assert.equal(show(2, 'annul'), '≈ 0.92 div')
  assert.equal(show(5, 'vaal'), '≈ 16.9 ex')
  assert.equal(show(1, 'perfect-exalted-orb'), '≈ 2.4 div')
  assert.equal(show(1, 'mirror'), '≈ 3,390 div')

  // Invalid / unknown / missing rates -> null
  assert.equal(convertListingPrice(0, 'chaos', RATES), null)
  assert.equal(convertListingPrice(-5, 'chaos', RATES), null)
  assert.equal(convertListingPrice(NaN, 'chaos', RATES), null)
  assert.equal(convertListingPrice(1e308, 'mirror', RATES), null, 'overflowing divVal returns null')
  assert.equal(convertListingPrice(1, 'unknown-orb', RATES), null)
  assert.equal(convertListingPrice(1, 'constructor', RATES), null, 'prototype key rejected')
  assert.equal(convertListingPrice(1, 'chaos', {}), null)
  assert.equal(formatConvertedPrice({ value: 5e-7, suffix: 'ex' }), '', 'sub-0.001 dust never emits scientific notation')
  // Missing chaos rate still falls back cleanly to exalted for sub-0.5-div exotic currency
  assert.equal(show(1, 'annul', { divine: 1, exalted: 0.0025, annul: 0.4 }), '≈ 160 ex')
})

test('parsePriceText parses trade DOM price text and img alt/title hints cleanly', () => {
  const aliases = buildCurrencyAliases(CURRENCIES)
  assert.deepEqual(parsePriceText('30 × Exalted Orb', '', aliases), { amount: 30, currency: 'exalted' })
  assert.deepEqual(parsePriceText('1,200×', 'Exalted Orb', aliases), { amount: 1200, currency: 'exalted' })
  assert.deepEqual(parsePriceText('1,200.5 × Exalted Orb', '', aliases), { amount: 1200.5, currency: 'exalted' })
  assert.deepEqual(parsePriceText('1.5 × Divine Orb', '', aliases), { amount: 1.5, currency: 'divine' })
  assert.deepEqual(parsePriceText('Exact Price:\n5×\nChaos Orb', 'Chaos Orb', aliases), { amount: 5, currency: 'chaos' })
  assert.deepEqual(parsePriceText('Asking Price: 2 × Orb of Annulment', '', aliases), { amount: 2, currency: 'annul' })

  assert.equal(parsePriceText('No Price Set', '', aliases), null)
  assert.equal(parsePriceText('10-20 Exalted Orb', '', aliases), null)
  assert.equal(parsePriceText('10-20', 'Exalted Orb', aliases), null)
  assert.equal(parsePriceText('10 - 20', 'Exalted Orb', aliases), null)
  assert.equal(parsePriceText('-1,500 × Chaos Orb', '', aliases), null)
  assert.equal(parsePriceText('1/2 × Divine Orb', '', aliases), null)
  assert.equal(parsePriceText('1,5 × Divine Orb', '', aliases), null)
  assert.equal(parsePriceText('10 × Chaos Orb ⇐ 1 × Divine Orb', 'Chaos Orb', aliases), null)
  assert.equal(parsePriceText('5 × constructor', '', aliases), null)
  assert.equal(parsePriceText('5 × __proto__', '', aliases), null)
  assert.equal(parsePriceText('0 × Exalted Orb', '', aliases), null)
  assert.equal(parsePriceText('5 × Mystery Widget', '', aliases), null)
})

test('makePriceFeed caches currencies once, TTL-caches prices with in-flight coalescing, and recovers from errors', async () => {
  let clock = 100_000
  let curCalls = 0
  let priceCalls = 0
  let failPrices = false
  let currentPrices = { ...RATES }

  const fetchFn = async (url) => {
    if (url.endsWith('/api/currencies')) {
      curCalls++
      return { ok: true, json: async () => ({ currencies: CURRENCIES }) }
    }
    if (url.endsWith('/api/strategy/calc?prices=1')) {
      priceCalls++
      if (failPrices) throw new Error('backend warming')
      return { ok: true, json: async () => ({ prices: currentPrices }) }
    }
    throw new Error(`unexpected url ${url}`)
  }

  const feed = makePriceFeed({
    getBackendUrl: () => 'http://127.0.0.1:8210',
    fetchFn,
    now: () => clock,
  })

  // Concurrent calls share ONE /api/currencies and ONE /api/strategy/calc?prices=1 request
  const [a, b] = await Promise.all([feed.getSnapshot(), feed.getSnapshot()])
  assert.equal(curCalls, 1)
  assert.equal(priceCalls, 1)
  assert.equal(a.ver, 1)
  assert.equal(a, b)
  assert.equal(a.rates.chaos, RATES.chaos)
  assert.equal(a.aliases['divine orb'], 'divine')
  assert.equal(typeof a.json, 'string')

  // Inside TTL: zero new fetches
  clock += PRICE_TTL_MS - 1000
  const c = await feed.getSnapshot()
  assert.equal(priceCalls, 1)
  assert.equal(c.ver, 1)

  // Merging new TAP options bumps version and updates pre-serialized JSON
  assert.equal(feed.mergeOptions([{ id: 'new-orb', text: 'New Orb' }]), true)
  assert.equal(feed.mergeOptions([{ id: 'new-orb', text: 'New Orb' }]), false, 'identical options are a no-op')
  const d = await feed.getSnapshot()
  assert.equal(d.ver, 2)
  assert.equal(d.aliases['new orb'], 'new-orb')

  // After TTL expires, refreshes rates; failure keeps last good snapshot and retries after RETRY_BACKOFF_MS
  clock += 2000
  failPrices = true
  const staleOk = await feed.getSnapshot()
  assert.equal(priceCalls, 2)
  assert.equal(staleOk.ver, 2, 'keeps last good snapshot on transient failure')

  // Inside retry backoff: does not hammer backend
  clock += RETRY_BACKOFF_MS - 100
  await feed.getSnapshot()
  assert.equal(priceCalls, 2)

  // After retry backoff: recovers with fresh rates
  clock += 200
  failPrices = false
  currentPrices = { ...RATES, chaos: 0.05 }
  const fresh = await feed.getSnapshot()
  assert.equal(priceCalls, 3)
  assert.equal(curCalls, 1, 'currencies still fetched only once')
  assert.equal(fresh.ver, 3)
  assert.equal(fresh.rates.chaos, 0.05)
})

// Minimal DOM tree harness for verifying the serialized world-42 enhancer host + priceconv plugin in VM.
function makeDomHarness() {
  const observers = []
  let rafQueue = []

  class FakeEl {
    constructor(tag, { classes = [], attrs = {}, text = '' } = {}) {
      this.nodeType = 1
      this.tagName = tag.toUpperCase()
      this._classes = new Set(classes)
      this.classList = {
        contains: (c) => this._classes.has(c),
        add: (c) => this._classes.add(c),
        remove: (c) => this._classes.delete(c),
      }
      /** @type {Record<string, string>} */
      this._attrs = { ...attrs }
      this.children = []
      this.childNodes = []
      this.parentNode = null
      this.isConnected = true
      this._text = text
      if (text) this.childNodes.push({ nodeType: 3, nodeValue: text, textContent: text, parentNode: this })
    }
    get id() { return this._attrs.id || '' }
    set id(v) { this._attrs.id = v }
    get className() { return Array.from(this._classes).join(' ') }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)) }
    get textContent() {
      if (!this.childNodes.length) return this._text
      return this.childNodes.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      const s = String(v)
      const prev = this.childNodes
      const txt = { nodeType: 3, nodeValue: s, textContent: s, parentNode: this }
      this._text = s
      this.children = []
      this.childNodes = s ? [txt] : []
      notifyObservers(this, this.childNodes, prev)
    }
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null }
    setAttribute(k, v) { this._attrs[k] = String(v) }
    hasAttribute(k) { return k in this._attrs }
    appendChild(child) {
      child.parentNode = this
      this.childNodes.push(child)
      if (child.nodeType === 1) this.children.push(child)
      notifyObservers(this, [child], [])
      return child
    }
    remove() {
      if (!this.parentNode) return
      const p = this.parentNode
      p.children = p.children.filter((c) => c !== this)
      p.childNodes = p.childNodes.filter((c) => c !== this)
      this.parentNode = null
      this.isConnected = false
      notifyObservers(p, [], [this])
    }
    _all() {
      const out = []
      for (const c of this.children) { out.push(c); out.push(...c._all()) }
      return out
    }
    _matches(sel) {
      if (sel === '[data-arb-conv]') return this.hasAttribute('data-arb-conv')
      if (sel === '.row[data-id]') return this._classes.has('row') && this.hasAttribute('data-id')
      if (sel === '.row') return this._classes.has('row')
      if (sel === '.price') return this._classes.has('price')
      if (sel === '.results') return this._classes.has('results')
      if (sel === '.resultset') return this._classes.has('resultset')
      if (sel === '.currency-text') return this._classes.has('currency-text')
      if (sel === 'img[alt], img[title]') return this.tagName === 'IMG' && (this.hasAttribute('alt') || this.hasAttribute('title'))
      if (sel.startsWith('#')) return this.id === sel.slice(1)
      return false
    }
    querySelector(sel) {
      return this._all().find((el) => el._matches(sel)) || null
    }
    querySelectorAll(sel) {
      return this._all().filter((el) => el._matches(sel))
    }
  }

  function isAncestor(ancestor, node) {
    let cur = node
    while (cur) {
      if (cur === ancestor) return true
      cur = cur.parentNode
    }
    return false
  }
  function notifyObservers(target, addedNodes, removedNodes) {
    for (const obs of observers) {
      if (!obs.target) continue
      const hit = obs.subtree ? isAncestor(obs.target, target) : obs.target === target
      if (hit) obs.cb([{ target, addedNodes, removedNodes }])
    }
  }

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.target = null; this.subtree = false }
    observe(target, opts = {}) {
      this.target = target
      this.subtree = Boolean(opts.subtree)
      if (!observers.includes(this)) observers.push(this)
    }
    disconnect() { this.target = null }
  }

  const head = new FakeEl('head')
  const body = new FakeEl('body')
  const results = new FakeEl('div', { classes: ['results'] })
  body.appendChild(results)

  const doc = {
    head,
    body,
    documentElement: body,
    location: { pathname: '/trade/search/poe2/Standard' },
    defaultView: {
      MutationObserver: FakeMutationObserver,
      requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length },
      Event: class FakeEvent { constructor(t) { this.type = t } },
    },
    addEventListener: () => {},
    createElement: (tag) => new FakeEl(tag),
    getElementById: (id) => [...head._all(), ...body._all()].find((e) => e.id === id) || null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  }

  function addRow({ id, text, imgAlt = '' }) {
    const row = new FakeEl('div', { classes: ['row'], attrs: id ? { 'data-id': id } : {} })
    const price = new FakeEl('div', { classes: ['price'] })
    const label = new FakeEl('span', { text })
    price.appendChild(label)
    if (imgAlt) price.appendChild(new FakeEl('img', { attrs: { alt: imgAlt } }))
    row.appendChild(price)
    results.appendChild(row)
    return { row, price }
  }

  function flushRaf() {
    const q = rafQueue
    rafQueue = []
    for (const fn of q) fn()
  }

  return { doc, head, body, results, addRow, flushRaf, FakeEl }
}

test('world-42 host + priceconv plugin renders inline badges from TAP and DOM fallback, stays idempotent, and updates on rate refresh', () => {
  const h = makeDomHarness()
  const r1 = h.addRow({ id: 'id-ex-high', text: '400 × ', imgAlt: 'Exalted Orb' })
  const r2 = h.addRow({ id: 'id-ex-mid', text: '100 × ', imgAlt: 'Exalted Orb' })
  const r3 = h.addRow({ id: 'id-ex-low', text: '5 × ', imgAlt: 'Exalted Orb' })
  const r4 = h.addRow({ id: 'id-div-whole', text: '2 × ', imgAlt: 'Divine Orb' })
  const r5 = h.addRow({ id: 'id-tap-override', text: 'unreadable local text', imgAlt: '' })

  vm.runInNewContext(ENHANCE_SCRIPT, { document: h.doc })
  const host = h.doc.__arbiterEnhance
  assert.ok(host, 'host registered in isolated world')
  assert.ok(h.doc.getElementById('arb-enhance-css'), 'injects shared stylesheet once')

  const aliases = buildCurrencyAliases(CURRENCIES)
  host.updatePrices({ ver: 1, rates: RATES, aliases })
  host.mergeListings([{ id: 'id-tap-override', amount: 5, currency: 'chaos' }])
  h.flushRaf()

  const badgeOf = (p) => p.querySelector('[data-arb-conv]')?.textContent ?? null
  assert.equal(badgeOf(r1.price), '≈ 1.1 div')
  assert.equal(badgeOf(r2.price), '≈ 4.3c')
  assert.equal(badgeOf(r3.price), null, 'cheap <1c exalt row stays uncluttered')
  assert.equal(badgeOf(r4.price), null, 'whole divine row stays uncluttered')
  assert.equal(badgeOf(r5.price), '≈ 116 ex', 'TAP canonical price works even when DOM text is unreadable')

  // Repeated scan does not duplicate badges
  host.scanNow()
  assert.equal(r1.price.querySelectorAll('[data-arb-conv]').length, 1)

  // Dynamically appended row (e.g. infinite scroll / live search) is badged automatically via MutationObserver
  const r6 = h.addRow({ id: 'id-annul', text: '1 × ', imgAlt: 'Orb of Annulment' })
  h.flushRaf()
  assert.equal(badgeOf(r6.price), '≈ 7.5c')

  // Refreshing rates updates existing badges in place without scheduling a redundant second rAF
  host.updatePrices({ ver: 2, rates: { ...RATES, chaos: 0.1 }, aliases })
  h.flushRaf()
  assert.equal(badgeOf(r2.price), '≈ 2.6c')
  assert.equal(badgeOf(r5.price), '≈ 0.5 div')

  // Direct text node inside .price and mixed text + child span survive repeated rescans without self-destructing
  const directRow = new h.FakeEl('div', { classes: ['row'], attrs: { 'data-id': 'id-direct' } })
  const directPrice = new h.FakeEl('div', { classes: ['price'], text: '100 × Exalted Orb' })
  directRow.appendChild(directPrice)
  h.results.appendChild(directRow)

  const mixedRow = new h.FakeEl('div', { classes: ['row'], attrs: { 'data-id': 'id-mixed' } })
  const mixedPrice = new h.FakeEl('div', { classes: ['price'], text: '100 × ' })
  mixedPrice.appendChild(new h.FakeEl('span', { classes: ['currency-text'], text: 'Exalted Orb' }))
  mixedRow.appendChild(mixedPrice)
  h.results.appendChild(mixedRow)

  h.flushRaf()
  assert.equal(badgeOf(directPrice), '≈ 2.6c')
  assert.equal(badgeOf(mixedPrice), '≈ 2.6c')
  host.updatePrices({ ver: 3, rates: { ...RATES, chaos: 0.1 }, aliases })
  h.flushRaf()
  assert.equal(badgeOf(directPrice), '≈ 2.6c', 'direct text-node .price survives rescan')
  assert.equal(badgeOf(mixedPrice), '≈ 2.6c', 'mixed text+span .price survives rescan')

  // Bulk Item Exchange rows are never badged
  const exRow = new h.FakeEl('div', { classes: ['row', 'exchange'], attrs: { 'data-id': 'id-exch' } })
  const exPrice = new h.FakeEl('div', { classes: ['price'], text: '10 × Chaos Orb ⇐ 1 × Divine Orb' })
  exRow.appendChild(exPrice)
  h.results.appendChild(exRow)
  h.flushRaf()
  assert.equal(badgeOf(exPrice), null, 'exchange row skipped')

  // Vue replacing .results rebinds MutationObserver automatically
  h.results.remove()
  const results2 = new h.FakeEl('div', { classes: ['results'] })
  h.body.appendChild(results2)
  h.flushRaf()
  const newRow = new h.FakeEl('div', { classes: ['row'], attrs: { 'data-id': 'id-swapped' } })
  const newPrice = new h.FakeEl('div', { classes: ['price'], text: '400 × Exalted Orb' })
  newRow.appendChild(newPrice)
  results2.appendChild(newRow)
  h.flushRaf()
  assert.equal(badgeOf(newPrice), '≈ 1.1 div', 'observer rebinds after Vue swaps .results')
})
