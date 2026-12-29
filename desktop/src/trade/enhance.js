// Shared world-42 trade-page enhancer host: attaches built-in, always-on trade enhancements
// (fuzzy search, inline price converter, stat-filter tier picker, and result tier badges) to
// every trade <webview>, open-trade pop-out window, and child trade popup. Runs strictly in
// isolated Chromium world 42 so nothing leaks into GGG's main JS world, and reads exclusively
// from the bundled local backend.
'use strict'
const { ignored } = require('../ignored.js')
const { isTradePageUrl, isExchangeUrl } = require('./urls.js')
const { installFuzzySearch, FUZZY_WORLD_ID } = require('./fuzzy.js')
const {
  normalizeCurrencyKey,
  ownPosRate,
  convertListingPrice,
  formatConvertedPrice,
  parsePriceText,
  makePriceFeed,
  installPriceConv,
} = require('./priceconv.js')
const {
  normalizeModKey,
  parseModRollLine,
  cleanTierNum,
  tierBounds,
  formatTierTupleRange,
  tierStepFor,
  buildSingleFamilyOptions,
  buildPercentileOptions,
  buildCombinedOptions,
  buildTierOptions,
  normalizeCategoryKey,
  mergeFamilyLists,
  findPoolForBaseText,
  resolveModFamilies,
  matchRollInFamilies,
  classifyModRoll,
  makeTierFeed,
} = require('./tiermath.js')
const { TIERFILL_CSS, installTierFill } = require('./tierfill.js')
const { COPYITEM_CSS, formatItemCardText, installCopyItem } = require('./copyitem.js')

const ENHANCE_WORLD_ID = FUZZY_WORLD_ID
const MAX_LISTINGS_PER_TAB = 500

const ENHANCE_CSS = [
  '.arb-conv{',
  'display:table;',
  'width:fit-content;',
  'align-self:center;',
  'margin:4px auto 0;',
  'padding:1px 8px;',
  'border-radius:3px;',
  'font-size:11px;',
  'line-height:1.35;',
  'font-weight:500;',
  'color:#d4b982;',
  'background:rgba(212,185,130,0.12);',
  'border:1px solid rgba(212,185,130,0.3);',
  'vertical-align:middle;',
  'white-space:nowrap;',
  'pointer-events:none;',
  '}',
  TIERFILL_CSS,
  COPYITEM_CSS,
].join('')

/**
 * Self-contained world-42 trade-page host installer.
 * Serialized into isolated world 42 alongside its plugin functions; must not reference outer Node
 * or browser globals directly (always derive MutationObserver / rAF from doc.defaultView).
 * @param {any} doc
 * @param {string} cssText
 * @param {number} maxListings
 * @returns {boolean}
 */
function installEnhanceHost(doc, cssText, maxListings) {
  const FLAG = '__arbiterEnhance'
  if (!doc || doc[FLAG]) return false

  const styleId = 'arb-enhance-css'
  if (typeof doc.getElementById === 'function' && !doc.getElementById(styleId)) {
    const styleHost = doc.head || doc.documentElement
    if (styleHost && typeof doc.createElement === 'function') {
      const style = doc.createElement('style')
      style.id = styleId
      style.textContent = cssText
      styleHost.appendChild(style)
    }
  }

  installFuzzySearch(doc)

  const resultsPlugins = []
  let scheduled = false
  let observedResults = null
  let resultsObserver = null
  let parentObserver = null
  let bodyObserver = null

  const win = doc.defaultView || {}
  const MO = win.MutationObserver
  const raf = typeof win.requestAnimationFrame === 'function'
    ? (fn) => win.requestAnimationFrame(fn)
    : (fn) => (typeof win.setTimeout === 'function' ? win.setTimeout(fn, 16) : fn())

  function isOwnNode(node) {
    if (!node || node.nodeType !== 1) return false
    if (node.id === styleId) return true
    if (typeof node.hasAttribute === 'function' && (node.hasAttribute('data-arb-conv') || node.hasAttribute('data-arb-tier') || node.hasAttribute('data-arb-copy'))) return true
    return Boolean(node.classList && node.classList.contains('arb-ui'))
  }

  function isOwnMutationList(records) {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (isOwnNode(rec.target)) continue
      const added = rec.addedNodes || []
      const removed = rec.removedNodes || []
      for (let j = 0; j < added.length; j++) if (!isOwnNode(added[j])) return false
      for (let j = 0; j < removed.length; j++) if (!isOwnNode(removed[j])) return false
    }
    return true
  }

  function findResults() {
    if (typeof doc.querySelector !== 'function') return null
    return doc.querySelector('.results') || doc.querySelector('.resultset')
  }

  function disconnectResultsObservers() {
    if (resultsObserver) { resultsObserver.disconnect(); resultsObserver = null }
    if (parentObserver) { parentObserver.disconnect(); parentObserver = null }
    observedResults = null
  }

  function watchForMount() {
    const body = doc.body || doc.documentElement
    if (!body || bodyObserver || typeof MO !== 'function') return
    bodyObserver = new MO((records) => {
      if (isOwnMutationList(records)) return
      if (findResults()) scheduleScan()
    })
    bodyObserver.observe(body, { childList: true, subtree: true })
  }

  function bindObservers(root) {
    if (typeof MO !== 'function') return
    if (root && root === observedResults && root.isConnected !== false) return
    disconnectResultsObservers()
    if (!root || root.isConnected === false) {
      watchForMount()
      return
    }
    if (bodyObserver) { bodyObserver.disconnect(); bodyObserver = null }
    observedResults = root
    resultsObserver = new MO((records) => {
      if (!isOwnMutationList(records)) scheduleScan()
    })
    resultsObserver.observe(root, { childList: true, subtree: true })
    // Shallow non-subtree watch on root.parentNode detects Vue replacing .results without firing on unrelated keystrokes.
    if (root.parentNode) {
      parentObserver = new MO(() => {
        if (!observedResults || observedResults.isConnected === false || findResults() !== observedResults) {
          disconnectResultsObservers()
          scheduleScan()
        }
      })
      parentObserver.observe(root.parentNode, { childList: true })
    }
  }

  function scanNow() {
    scheduled = false
    const root = findResults()
    bindObservers(root)
    if (!root) return
    for (let i = 0; i < resultsPlugins.length; i++) {
      try { resultsPlugins[i](root) } catch (e) { host.lastError = String(e) }
    }
  }

  function scheduleScan() {
    if (scheduled) return
    scheduled = true
    raf(scanNow)
  }

  function isExchangePage() {
    const path = doc && doc.location && typeof doc.location.pathname === 'string' ? doc.location.pathname : ''
    return /\/trade2?\/exchange(?:\/|$)/i.test(path)
  }

  function isExchangeRow(row, root) {
    if (row && row.classList && row.classList.contains('exchange')) return true
    return Boolean(root && root.classList && root.classList.contains('exchange'))
  }

  function readOwnText(el) {
    const nodes = el.childNodes || el.children || []
    if (!nodes.length) return String(el.textContent || '')
    const parts = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (!n || isOwnNode(n)) continue
      const t = n.nodeType === 3 ? (n.nodeValue ?? n.textContent) : n.textContent
      if (t) parts.push(String(t))
    }
    return parts.join(' ')
  }

  const host = {
    registerResultsPlugin(fn) { resultsPlugins.push(fn) },
    scheduleScan,
    scanNow,
    raf,
    isOwnNode,
    isOwnMutationList,
    isExchangePage,
    isExchangeRow,
    readOwnText,
    lastError: null,
    updatePrices: () => false,
    updateTiers: () => false,
    mergeListings: () => false,
    clearListings: () => false,
  }
  doc[FLAG] = host

  installPriceConv(doc, host, maxListings)
  installTierFill(doc, host)
  installCopyItem(doc, host)
  bindObservers(findResults())
  return true
}

const ENHANCE_SCRIPT = `(function(doc){${[
  installFuzzySearch.toString(),
  normalizeCurrencyKey.toString(),
  ownPosRate.toString(),
  convertListingPrice.toString(),
  formatConvertedPrice.toString(),
  parsePriceText.toString(),
  installPriceConv.toString(),
  normalizeModKey.toString(),
  parseModRollLine.toString(),
  cleanTierNum.toString(),
  tierBounds.toString(),
  formatTierTupleRange.toString(),
  tierStepFor.toString(),
  buildSingleFamilyOptions.toString(),
  buildPercentileOptions.toString(),
  buildCombinedOptions.toString(),
  buildTierOptions.toString(),
  normalizeCategoryKey.toString(),
  mergeFamilyLists.toString(),
  findPoolForBaseText.toString(),
  resolveModFamilies.toString(),
  matchRollInFamilies.toString(),
  classifyModRoll.toString(),
  installTierFill.toString(),
  formatItemCardText.toString(),
  installCopyItem.toString(),
  installEnhanceHost.toString(),
].join('\n')}\nreturn installEnhanceHost(doc,${JSON.stringify(ENHANCE_CSS)},${MAX_LISTINGS_PER_TAB});})(document)`

/**
 * Create a trade-page enhancer controller managing world-42 injection, rate caching, and TAP routing.
 * @param {{
 *   getBackendUrl?: () => string,
 *   onTapEvent?: (fn: (ev: any) => void) => () => void,
 *   fetchFn?: (url: string, init?: RequestInit) => Promise<any>,
 *   now?: () => number,
 * }} [opts]
 */
function createTradeEnhancer(opts = {}) {
  let getBackendUrl = opts.getBackendUrl || (() => 'http://127.0.0.1:8210')
  let feed = makePriceFeed({ getBackendUrl, fetchFn: opts.fetchFn, now: opts.now })
  let tierFeed = makeTierFeed({ getBackendUrl, fetchFn: opts.fetchFn, now: opts.now })
  const attached = new WeakSet()
  /** @type {Map<number, any>} */
  const live = new Map()
  /** @type {Map<number, Map<string, { id: string, amount: number, currency: string }>>} */
  const listingsByWc = new Map()
  /** @type {WeakMap<object, number>} */
  let pushedVer = new WeakMap()
  /** @type {WeakMap<object, number>} */
  let pushedTierVer = new WeakMap()
  /** @type {WeakMap<object, number>} */
  const navGen = new WeakMap()
  /** @type {(() => void) | null} */
  let unsubTap = null

  const bumpGen = (contents) => {
    const next = (navGen.get(contents) || 0) + 1
    navGen.set(contents, next)
    pushedVer.delete(contents)
    pushedTierVer.delete(contents)
    return next
  }

  async function execWorld(contents, code, tag) {
    try {
      if (!contents || (contents.isDestroyed && contents.isDestroyed())) return false
      if (!isTradePageUrl(contents.getURL())) return false
      return Boolean(await contents.executeJavaScriptInIsolatedWorld(ENHANCE_WORLD_ID, [{ code }]))
    } catch (e) {
      ignored(tag, e)
      return false
    }
  }

  async function pushSnapshotTo(contents, snap) {
    if (!snap || pushedVer.get(contents) === snap.ver) return false
    const gen = navGen.get(contents) || 0
    const ok = await execWorld(
      contents,
      `Boolean(document.__arbiterEnhance&&document.__arbiterEnhance.updatePrices(JSON.parse(${JSON.stringify(snap.json)})))`,
      'enhance:prices',
    )
    if (ok && (navGen.get(contents) || 0) === gen) pushedVer.set(contents, snap.ver)
    return ok
  }

  async function pushTiersTo(contents, snap) {
    if (!snap || pushedTierVer.get(contents) === snap.ver) return false
    try { if (isExchangeUrl(contents.getURL())) return false } catch (e) { ignored('enhance:tier-url', e); return false }
    const gen = navGen.get(contents) || 0
    const ok = await execWorld(contents, snap.pushCode, 'enhance:tiers')
    if (ok && (navGen.get(contents) || 0) === gen) pushedTierVer.set(contents, snap.ver)
    return ok
  }

  function broadcastSnapshot(snap) {
    if (!snap) return
    for (const wc of live.values()) pushSnapshotTo(wc, snap)
  }

  function broadcastTiers(snap) {
    if (!snap) return
    for (const wc of live.values()) pushTiersTo(wc, snap)
  }

  function storeListings(wcId, rows) {
    let bucket = listingsByWc.get(wcId)
    if (!bucket) { bucket = new Map(); listingsByWc.set(wcId, bucket) }
    const clean = []
    for (const r of rows) {
      if (r && typeof r.id === 'string' && Number.isFinite(r.amount) && typeof r.currency === 'string') {
        const entry = { id: r.id, amount: r.amount, currency: r.currency }
        bucket.set(r.id, entry)
        clean.push(entry)
      }
    }
    while (bucket.size > MAX_LISTINGS_PER_TAB) bucket.delete(bucket.keys().next().value)
    return clean.slice(-MAX_LISTINGS_PER_TAB)
  }

  function handleTap(ev) {
    if (!ev || typeof ev !== 'object') return
    if (ev.kind === 'options' && Array.isArray(ev.price)) {
      if (feed.mergeOptions(ev.price)) broadcastSnapshot(feed.currentSnapshot())
      return
    }
    const wcId = ev.wcId
    if (wcId == null) return
    if (ev.kind === 'closed') { listingsByWc.delete(wcId); return }
    const wc = live.get(wcId)
    if (!wc) return
    if (ev.kind === 'search') {
      listingsByWc.delete(wcId)
      execWorld(wc, 'Boolean(document.__arbiterEnhance&&document.__arbiterEnhance.clearListings())', 'enhance:clear')
      feed.getSnapshot().then((snap) => broadcastSnapshot(snap)).catch((e) => ignored('enhance:refresh', e))
      if (!tierFeed.currentSnapshot()) {
        tierFeed.getSnapshot().then((tsnap) => broadcastTiers(tsnap)).catch((e) => ignored('enhance:tiers-retry', e))
      }
      return
    }
    if (ev.kind === 'fetch' && Array.isArray(ev.rows) && ev.rows.length) {
      const clean = storeListings(wcId, ev.rows)
      if (clean.length) {
        execWorld(
          wc,
          `Boolean(document.__arbiterEnhance&&document.__arbiterEnhance.mergeListings(JSON.parse(${JSON.stringify(JSON.stringify(clean))})))`,
          'enhance:rows',
        )
      }
    }
  }

  function subscribeTap(onTapEvent) {
    if (unsubTap) { unsubTap(); unsubTap = null }
    if (typeof onTapEvent === 'function') unsubTap = onTapEvent(handleTap)
  }

  if (opts.onTapEvent) subscribeTap(opts.onTapEvent)

  function onDomReady(contents, wcId) {
    if (contents.isDestroyed && contents.isDestroyed()) return
    if (!isTradePageUrl(contents.getURL())) return
    const gen = bumpGen(contents)
    execWorld(contents, ENHANCE_SCRIPT, 'enhance:inject').then((ok) => {
      if (!ok || (contents.isDestroyed && contents.isDestroyed()) || (navGen.get(contents) || 0) !== gen) return
      const prevVer = feed.currentSnapshot()?.ver ?? 0
      feed.getSnapshot().then((snap) => {
        if (!snap) return
        if (snap.ver !== prevVer) broadcastSnapshot(snap)
        else pushSnapshotTo(contents, snap)
      }).catch((e) => ignored('enhance:prices-load', e))
      const hadTiers = Boolean(tierFeed.currentSnapshot())
      tierFeed.getSnapshot().then((tsnap) => {
        if (!tsnap) return
        if (!hadTiers) broadcastTiers(tsnap)
        else pushTiersTo(contents, tsnap)
      }).catch((e) => ignored('enhance:tiers-load', e))
      const cached = wcId != null ? listingsByWc.get(wcId) : null
      if (cached && cached.size) {
        const json = JSON.stringify(Array.from(cached.values()))
        execWorld(
          contents,
          `Boolean(document.__arbiterEnhance&&document.__arbiterEnhance.mergeListings(JSON.parse(${JSON.stringify(json)})))`,
          'enhance:replay',
        )
      }
    }).catch((e) => ignored('enhance:ready', e))
  }

  function attachTradePage(contents) {
    if (!contents || typeof contents.on !== 'function' || attached.has(contents)) return
    attached.add(contents)
    // Capture wcId up front: reading contents.id inside Electron's 'destroyed' handler throws.
    const wcId = contents.id != null ? contents.id : null
    if (wcId != null) live.set(wcId, contents)
    contents.on('did-navigate', () => {
      if (wcId != null) listingsByWc.delete(wcId)
      bumpGen(contents)
    })
    contents.on('dom-ready', () => onDomReady(contents, wcId))
    contents.on('did-create-window', (childWin) => {
      if (childWin && childWin.webContents) attachTradePage(childWin.webContents)
    })
    const cleanup = () => {
      if (wcId != null) {
        if (live.get(wcId) === contents) live.delete(wcId)
        listingsByWc.delete(wcId)
      }
    }
    if (typeof contents.once === 'function') contents.once('destroyed', cleanup)
    else contents.on('destroyed', cleanup)
  }

  function configure(next = {}) {
    if (typeof next.getBackendUrl === 'function') {
      getBackendUrl = next.getBackendUrl
      feed = makePriceFeed({ getBackendUrl, fetchFn: next.fetchFn || opts.fetchFn, now: next.now || opts.now })
      tierFeed = makeTierFeed({ getBackendUrl, fetchFn: next.fetchFn || opts.fetchFn, now: next.now || opts.now })
      pushedVer = new WeakMap()
      pushedTierVer = new WeakMap()
      if (live.size) {
        feed.getSnapshot().then((snap) => broadcastSnapshot(snap)).catch((e) => ignored('enhance:cfg-prices', e))
        tierFeed.getSnapshot().then((tsnap) => broadcastTiers(tsnap)).catch((e) => ignored('enhance:cfg-tiers', e))
      }
    }
    if (typeof next.onTapEvent === 'function') subscribeTap(next.onTapEvent)
  }

  return { attachTradePage, configure }
}

const defaultEnhancer = createTradeEnhancer()

module.exports = {
  ENHANCE_WORLD_ID,
  ENHANCE_CSS,
  ENHANCE_SCRIPT,
  installEnhanceHost,
  createTradeEnhancer,
  configureEnhance: (opts) => defaultEnhancer.configure(opts),
  attachTradePage: (contents) => defaultEnhancer.attachTradePage(contents),
}
