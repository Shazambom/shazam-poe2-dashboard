// Pins built-in trade-site fuzzy search (desktop/src/trade/fuzzy.js): URL scope, capture-phase
// input/IME behaviour on .multiselect__input, idempotency, VM serialization, and main.js wiring.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const { installFuzzySearch, FUZZY_SCRIPT, FUZZY_WORLD_ID } = require('../src/trade/fuzzy.js')
const { ENHANCE_SCRIPT, createTradeEnhancer } = require('../src/trade/enhance.js')

// Minimal DOM harness that preserves capture -> target phase ordering (so we prove Vue's target-phase
// @input listener receives the '~'-prefixed value in the same event).
function makeHarness() {
  const listeners = new Map()
  const doc = {
    defaultView: { Event: class FakeEvent { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles) } } },
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      if (!listeners.has(key)) listeners.set(key, [])
      listeners.get(key).push(fn)
    },
    listenerCount(type, capture = false) {
      return (listeners.get(`${type}:${Boolean(capture)}`) || []).length
    },
  }

  function makeInput({ classes = ['multiselect__input'], value = '', readOnly = false, disabled = false } = {}) {
    const cls = new Set(classes)
    const targetListeners = new Map()
    const el = {
      classList: { contains: (c) => cls.has(c) },
      value,
      readOnly,
      disabled,
      selectionStart: value.length,
      selectionEnd: value.length,
      setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e },
      addEventListener(type, fn) {
        if (!targetListeners.has(type)) targetListeners.set(type, [])
        targetListeners.get(type).push(fn)
      },
      dispatchEvent(ev) {
        const event = { ...ev, target: el }
        for (const fn of listeners.get(`${event.type}:true`) || []) fn(event)
        for (const fn of targetListeners.get(event.type) || []) fn(event)
        if (event.bubbles) {
          for (const fn of listeners.get(`${event.type}:false`) || []) fn(event)
        }
        return true
      },
    }
    return el
  }

  return { doc, makeInput }
}

test('typing before an existing leading ~ moves the ~ to index 0 instead of producing ~foo~bar (C1)', () => {
  const { doc, makeInput } = makeHarness()
  installFuzzySearch(doc)
  const el = makeInput()
  const seenByVue = []
  el.addEventListener('input', (e) => seenByVue.push(e.target.value))

  // User had '~resist', moved caret to 0, typed 'f' -> browser sets 'f~resist'
  el.value = 'f~resist'; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'f', isComposing: false })
  assert.equal(el.value, '~fresist')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [2, 2])
  assert.equal(seenByVue.at(-1), '~fresist')

  // Pasting 'fire ' before '~resist' -> '~fire resist', caret right after 'fire '
  el.value = 'fire ~resist'; el.selectionStart = 5; el.selectionEnd = 5
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertFromPaste' })
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertFromPaste', data: null, isComposing: false })
  assert.equal(el.value, '~fire resist')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [6, 6])
})

test('historyUndo and cancelled IME on a full selection do not drop opt-out (C4)', () => {
  const { doc, makeInput } = makeHarness()
  installFuzzySearch(doc)
  const el = makeInput()
  const seenByVue = []
  el.addEventListener('input', (e) => seenByVue.push(e.target.value))

  // Opt out by deleting '~' -> 'fire'
  el.value = 'fire'; el.selectionStart = 0; el.selectionEnd = 0
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'deleteContentBackward', isComposing: false })

  // Select all + Cmd+Z (historyUndo) must keep opt-out active
  el.selectionStart = 0; el.selectionEnd = el.value.length
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'historyUndo' })
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'historyUndo', isComposing: false })
  el.selectionStart = el.value.length; el.selectionEnd = el.value.length
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.value = 'fires'; el.selectionStart = 5; el.selectionEnd = 5
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 's', isComposing: false })
  assert.equal(el.value, 'fires', 'historyUndo after select-all must not re-enable fuzzy prefixing')

  // Select all + cancelled IME composition (e.data === '') must keep 'fires' untouched
  el.selectionStart = 0; el.selectionEnd = el.value.length
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertCompositionText' })
  const countBefore = seenByVue.length
  el.dispatchEvent({ type: 'compositionend', bubbles: true, data: '' })
  assert.equal(el.value, 'fires')
  assert.equal(seenByVue.length, countBefore, 'cancelled IME must not dispatch synthetic input')

  // Full-selection IME commit (e.data === el.value) starts a fresh fuzzy query
  el.value = 'cold'; el.selectionStart = 4; el.selectionEnd = 4
  el.dispatchEvent({ type: 'compositionend', bubbles: true, data: 'cold' })
  assert.equal(el.value, '~cold')
  assert.equal(seenByVue.at(-1), '~cold')
})

test('typing and pasting into .multiselect__input prepend ~ before Vue target-phase @input sees it', () => {
  const { doc, makeInput } = makeHarness()
  assert.equal(installFuzzySearch(doc), true)
  const el = makeInput()
  const seenByVue = []
  el.addEventListener('input', (e) => seenByVue.push(e.target.value))

  // Typing first letter 'f'
  el.value = 'f'; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'f', isComposing: false })
  assert.equal(el.value, '~f')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [2, 2])
  assert.deepEqual(seenByVue, ['~f'], 'Vue receives the ~-prefixed value on the very first input event')

  // Typing second letter 'i' does not double-prefix
  el.value = '~fi'; el.selectionStart = 3; el.selectionEnd = 3
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'i', isComposing: false })
  assert.equal(el.value, '~fi')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [3, 3])

  // Select-all + paste 'add proj'
  el.value = 'add proj'; el.selectionStart = 8; el.selectionEnd = 8
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertFromPaste', data: null, isComposing: false })
  assert.equal(el.value, '~add proj')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [9, 9])
  assert.equal(seenByVue.at(-1), '~add proj')

  // Caret in the middle of an unprefixed value shifts right by 1
  el.value = 'fire'; el.selectionStart = 2; el.selectionEnd = 2
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'r', isComposing: false })
  assert.equal(el.value, '~fire')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [3, 3])
})

test('space opt-out, existing ~, deletions, and non-matching/readonly inputs are left untouched', () => {
  const { doc, makeInput } = makeHarness()
  installFuzzySearch(doc)

  const el = makeInput()
  // Leading space opts out of fuzzy search
  el.value = ' '; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: ' ', isComposing: false })
  assert.equal(el.value, ' ')

  el.value = ' heavy belt'; el.selectionStart = 11; el.selectionEnd = 11
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 't', isComposing: false })
  assert.equal(el.value, ' heavy belt')

  // User types ~ directly
  el.value = '~'; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: '~', isComposing: false })
  assert.equal(el.value, '~')

  // Deleting ~ (or clearing to empty) never re-inserts ~
  for (const inputType of ['deleteContentBackward', 'deleteContentForward', 'deleteByCut', 'historyUndo']) {
    el.value = 'fire'; el.selectionStart = 0; el.selectionEnd = 0
    el.dispatchEvent({ type: 'input', bubbles: true, inputType, isComposing: false })
    assert.equal(el.value, 'fire', inputType)
  }
  el.value = ''; el.selectionStart = 0; el.selectionEnd = 0
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'deleteContentBackward', isComposing: false })
  assert.equal(el.value, '')

  // Plain inputs, readOnly inputs, and disabled inputs are ignored
  for (const cfg of [
    { classes: ['form-control'] },
    { classes: ['multiselect__input'], readOnly: true },
    { classes: ['multiselect__input'], disabled: true },
  ]) {
    const other = makeInput(cfg)
    other.value = '100'; other.selectionStart = 3; other.selectionEnd = 3
    other.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: '0', isComposing: false })
    assert.equal(other.value, '100')
  }
})

test('deleting leading ~ opts out for that query without fighting subsequent edits, and resets when cleared or replaced', () => {
  const { doc, makeInput } = makeHarness()
  installFuzzySearch(doc)
  const el = makeInput()

  // Type 'fire' -> '~fire'
  el.value = 'fire'; el.selectionStart = 4; el.selectionEnd = 4
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'e', isComposing: false })
  assert.equal(el.value, '~fire')

  // User deletes leading '~' (Backspace at index 1 or Delete at index 0) -> 'fire'
  el.value = 'fire'; el.selectionStart = 0; el.selectionEnd = 0
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'deleteContentBackward', isComposing: false })
  assert.equal(el.value, 'fire')

  // Subsequent typing at the end or start must NOT re-insert '~'
  el.selectionStart = 4; el.selectionEnd = 4
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.value = 'fire res'; el.selectionStart = 8; el.selectionEnd = 8
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 's', isComposing: false })
  assert.equal(el.value, 'fire res', 'typing after deleting ~ stays non-fuzzy')

  el.selectionStart = 0; el.selectionEnd = 0
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.value = 'cfire res'; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'c', isComposing: false })
  assert.equal(el.value, 'cfire res', 'prepending a char after deleting ~ stays non-fuzzy')

  // Selecting all and replacing starts a fresh fuzzy query
  el.selectionStart = 0; el.selectionEnd = el.value.length
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.value = 'c'; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'c', isComposing: false })
  assert.equal(el.value, '~c', 'replacing whole query restores fuzzy search')

  // Deleting '~' again, then Vue programmatically clears el.value = '' on option select -> next query is fuzzy again
  el.value = 'cold'; el.selectionStart = 0; el.selectionEnd = 0
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'deleteContentForward', isComposing: false })
  assert.equal(el.value, 'cold')
  el.value = ''; el.selectionStart = 0; el.selectionEnd = 0   // Vue programmatic clear (no input event)
  el.dispatchEvent({ type: 'beforeinput', bubbles: true, inputType: 'insertText' })
  el.value = 'a'; el.selectionStart = 1; el.selectionEnd = 1
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'a', isComposing: false })
  assert.equal(el.value, '~a', 'programmatic clear resets opt-out for next query')
})

test('IME composition is skipped while composing and prefixed once on compositionend with a Vue input event', () => {
  const { doc, makeInput } = makeHarness()
  installFuzzySearch(doc)
  const el = makeInput()
  const seenByVue = []
  el.addEventListener('input', (e) => seenByVue.push(e.target.value))

  el.value = 'fi'; el.selectionStart = 2; el.selectionEnd = 2
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertCompositionText', isComposing: true })
  assert.equal(el.value, 'fi', 'never mutates mid-composition')

  el.value = 'fire'; el.selectionStart = 4; el.selectionEnd = 4
  el.dispatchEvent({ type: 'compositionend', bubbles: true, data: 'fire' })
  assert.equal(el.value, '~fire')
  assert.deepEqual([el.selectionStart, el.selectionEnd], [5, 5])
  assert.equal(seenByVue.at(-1), '~fire', 'Vue receives an input event after compositionend')
})

test('installFuzzySearch is idempotent, avoids focus listener, and FUZZY_SCRIPT runs cleanly in an isolated VM context', () => {
  const { doc } = makeHarness()
  assert.equal(installFuzzySearch(doc), true)
  assert.equal(installFuzzySearch(doc), false)
  assert.equal(doc.listenerCount('beforeinput', true), 1)
  assert.equal(doc.listenerCount('input', true), 1)
  assert.equal(doc.listenerCount('compositionend', true), 1)
  assert.equal(doc.listenerCount('focus', true), 0, 'no redundant document-wide focus listener (C9)')

  const h2 = makeHarness()
  const ret = vm.runInNewContext(FUZZY_SCRIPT, { document: h2.doc })
  assert.equal(ret, true)
  const el = h2.makeInput()
  el.value = 'cold'; el.selectionStart = 4; el.selectionEnd = 4
  el.dispatchEvent({ type: 'input', bubbles: true, inputType: 'insertText', data: 'd', isComposing: false })
  assert.equal(el.value, '~cold')
})

test('attachFuzzySearch injects in an isolated world on dom-ready, propagates to did-create-window popups, and never rejects (C2, C7)', async () => {
  assert.ok(Number.isInteger(FUZZY_WORLD_ID) && FUZZY_WORLD_ID > 0, 'dedicated isolated worldId')
  assert.notEqual(Number(FUZZY_WORLD_ID), 999, 'distinct from Electron preload world')
  const makeWc = (initialUrl) => {
    let url = initialUrl
    let destroyed = false
    let rejectNext = false
    const calls = []
    const wc = Object.assign(new EventEmitter(), {
      getURL: () => url,
      isDestroyed: () => destroyed,
      executeJavaScriptInIsolatedWorld: (worldId, sources) => {
        calls.push({ worldId, sources })
        return rejectNext ? Promise.reject(new Error('guest gone')) : Promise.resolve(true)
      },
    })
    return {
      wc,
      calls,
      setUrl: (u) => { url = u },
      setDestroyed: (d) => { destroyed = d },
      setReject: (r) => { rejectNext = r },
    }
  }

  const { attachTradePage } = createTradeEnhancer({
    fetchFn: async () => ({ ok: false, json: async () => ({}) }),
  })
  const parent = makeWc('https://www.pathofexile.com/login')
  attachTradePage(parent.wc)
  // Calling attachTradePage twice on the same webContents is idempotent
  attachTradePage(parent.wc)

  // Login page: skipped
  parent.wc.emit('dom-ready')
  assert.equal(parent.calls.length, 0)

  // Bounced onto PoE2 trade: injected once in isolated world
  parent.setUrl('https://pathofexile2.com/trade/search/poe2/Standard')
  parent.wc.emit('dom-ready')
  assert.equal(parent.calls.length, 1)
  assert.deepEqual(parent.calls[0], { worldId: FUZZY_WORLD_ID, sources: [{ code: ENHANCE_SCRIPT }] })

  // Child popup window opened via window.open / target="_blank" / Cmd+Click inherits attachTradePage
  const child = makeWc('https://pathofexile2.com/trade/exchange/poe2/Standard')
  parent.wc.emit('did-create-window', { webContents: child.wc })
  child.wc.emit('dom-ready')
  assert.equal(child.calls.length, 1)
  assert.deepEqual(child.calls[0], { worldId: FUZZY_WORLD_ID, sources: [{ code: ENHANCE_SCRIPT }] })

  // Rejection does not become an unhandled rejection
  parent.setReject(true)
  parent.wc.emit('dom-ready')
  await new Promise((r) => { setImmediate(r) })
  assert.equal(parent.calls.length, 2)

  // Destroyed webContents: skipped
  parent.setDestroyed(true)
  parent.wc.emit('dom-ready')
  assert.equal(parent.calls.length, 2)
})

test('main.js attaches fuzzy search to webviews and open-trade windows, and proxy.js handoff does not', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  const wvHook = main.slice(main.indexOf("app.on('web-contents-created'"), main.indexOf("app.on('web-contents-created'") + 1500)
  assert.match(wvHook, /attachTradePage\(contents\)/, 'attached to every trade webview')

  const openTrade = main.slice(main.indexOf("ipcMain.handle('open-trade'"), main.indexOf("ipcMain.handle('open-trade'") + 700)
  assert.match(openTrade, /attachTradePage\(w\.webContents\)/, 'attached to pop-out trade windows')
  assert.ok(openTrade.indexOf('attachTradePage') < openTrade.indexOf('w.loadURL'), 'attached before loadURL')

  const proxy = readFileSync(new URL('../src/trade/proxy.js', import.meta.url), 'utf8')
  assert.ok(!proxy.includes('attachTradePage'), 'hidden handoff window stays untouched')
})
