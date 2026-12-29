// Built-in trade-site fuzzy search: automatically prepends '~' in GGG's vue-multiselect inputs
// on pathofexile2.com/trade (and pathofexile.com/trade) so typing or pasting matches out-of-order
// words natively, without extra network requests. Starting a query with a space (' ') or deleting
// the leading '~' opts out for that query. Attached to every trade <webview>, open-trade pop-out,
// and child trade popup window from main.js; never to hidden session-handoff windows.
'use strict'
const { ignored } = require('../ignored.js')
const { isTradePageUrl } = require('./urls.js')

// Isolated Chromium world (distinct from 0 main world and Electron's 999 preload world) so our
// guard flag, WeakSet, and Event constructor stay invisible to third-party/Cloudflare page scripts.
const FUZZY_WORLD_ID = 42

/**
 * Self-contained DOM installer serialized into the trade page's isolated world.
 * Must reference no outer scope or browser globals so it runs cleanly in both Node tests and Chromium.
 * @param {any} doc
 * @returns {boolean}
 */
function installFuzzySearch(doc) {
  const FLAG = '__arbiterFuzzySearch'
  if (!doc || doc[FLAG]) return false
  doc[FLAG] = true

  const optedOut = new WeakSet()
  const isBox = (el) => Boolean(
    el && el.classList && el.classList.contains('multiselect__input')
    && !el.readOnly && !el.disabled && typeof el.value === 'string'
  )

  const apply = (el) => {
    const v = el.value
    if (!v || v.startsWith('~') || v.startsWith(' ')) return false
    const start = el.selectionStart
    const end = el.selectionEnd
    const tilde = v.indexOf('~')
    // If the user typed/pasted before an existing '~' (e.g. 'f~resist'), move '~' back to index 0.
    el.value = tilde > 0 ? `~${v.slice(0, tilde)}${v.slice(tilde + 1)}` : `~${v}`
    if (typeof start === 'number' && typeof end === 'number' && typeof el.setSelectionRange === 'function') {
      const ds = tilde > 0 && start > tilde ? 0 : 1
      const de = tilde > 0 && end > tilde ? 0 : 1
      el.setSelectionRange(start + ds, end + de)
    }
    return true
  }

  // A new query (empty field or full-selection insert replacement) clears any per-query opt-out.
  // Checking optedOut.has(el) first keeps the common path O(1) with zero DOM property reads.
  doc.addEventListener('beforeinput', (e) => {
    const el = e && e.target
    if (!el || !optedOut.has(el)) return
    const kind = typeof e.inputType === 'string' ? e.inputType : ''
    if (kind && (!kind.startsWith('insert') || kind === 'insertCompositionText')) return
    const v = el.value
    if (!v || (el.selectionStart === 0 && el.selectionEnd === v.length)) optedOut.delete(el)
  }, true)

  // Capture phase runs before Vue's target-phase @input listener, so Vue sees '~' in the same event.
  doc.addEventListener('input', (e) => {
    if (!e || e.isComposing) return
    const el = e.target
    if (!isBox(el)) return
    const v = el.value
    if (!v || v.startsWith('~')) { optedOut.delete(el); return }
    const kind = typeof e.inputType === 'string' ? e.inputType : ''
    if (kind.startsWith('delete')) { optedOut.add(el); return }
    if (kind && !kind.startsWith('insert')) return
    if (optedOut.has(el)) return
    apply(el)
  }, true)

  // IME input skips mid-composition edits; once non-empty text commits, prefix and notify Vue.
  doc.addEventListener('compositionend', (e) => {
    const el = e && e.target
    if (!e || !e.data || !isBox(el)) return
    if (el.value === e.data) optedOut.delete(el)
    if (optedOut.has(el) || !apply(el)) return
    const Ev = doc.defaultView && doc.defaultView.Event
    if (typeof Ev === 'function' && typeof el.dispatchEvent === 'function') {
      el.dispatchEvent(new Ev('input', { bubbles: true }))
    }
  }, true)

  return true
}

const FUZZY_SCRIPT = `(${installFuzzySearch.toString()})(document)`
const attached = new WeakSet()

/**
 * Attach fuzzy-search injection to a trade webContents (webview, open-trade window, or child popup).
 * Re-injects on each full document load (dom-ready) in an isolated world; idempotent per webContents.
 * @param {{ on: Function, getURL: () => string, isDestroyed?: () => boolean, executeJavaScriptInIsolatedWorld: (worldId: number, sources: Array<{ code: string }>) => Promise<any> }} contents
 */
function attachFuzzySearch(contents) {
  if (!contents || typeof contents.on !== 'function' || attached.has(contents)) return
  attached.add(contents)
  contents.on('dom-ready', () => {
    if (contents.isDestroyed && contents.isDestroyed()) return
    const url = contents.getURL()
    if (!isTradePageUrl(url)) return
    Promise.resolve(contents.executeJavaScriptInIsolatedWorld(FUZZY_WORLD_ID, [{ code: FUZZY_SCRIPT }]))
      .catch((e) => ignored('fuzzy:inject', e))
  })
  contents.on('did-create-window', (childWin) => {
    if (childWin && childWin.webContents) attachFuzzySearch(childWin.webContents)
  })
}

module.exports = { installFuzzySearch, FUZZY_SCRIPT, FUZZY_WORLD_ID, attachFuzzySearch }
