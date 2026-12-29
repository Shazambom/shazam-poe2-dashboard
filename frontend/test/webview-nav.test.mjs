// Pins the webview-nav guard: only events from the embedded webview drive the workspace.
import test from 'node:test'
import assert from 'node:assert/strict'
const { shouldAcceptNav } = await import('../src/lib/webview.js')

test('shouldAcceptNav matches the embedded webview id and tolerates the legacy bare-url payload', () => {
  assert.equal(shouldAcceptNav({ url: 'x', wcId: 7, phase: 'nav' }, 7), true)
  assert.equal(shouldAcceptNav({ url: 'x', wcId: 9, phase: 'nav' }, 7), false, 'the pop-out window')
  assert.equal(shouldAcceptNav({ url: 'x', wcId: 7 }, null), false, 'no mounted webview yet')
  assert.equal(shouldAcceptNav('https://…', 7), false, 'legacy payloads are ignored')
})

// Repro (review #3): a new tab opens the Instant Buyout home (?q=), the site runs that empty search and
// lands on its slug, and the workspace saved it into the blank row as an "everything" search.
test('a new tab\'s own landing slug is never saved; the next search the user runs is', async () => {
  const { homeCapture } = await import('../src/lib/webview.js')
  const { isHomeSlug, slugOf, tradeHome, parseTradeUrl } = await import('../src/lib/session.js')
  assert.equal(parseTradeUrl(tradeHome('Standard')), null, 'the home is the bare page')
  const home = slugOf({ status: { option: 'securable' } })   // setting the dropdown can make the page write its empty search
  const mine = slugOf({ status: { option: 'securable' }, type: 'Heavy Belt' })
  const s = homeCapture.start(true)                       // mounted on the Instant Buyout home
  let r = homeCapture.next(s, home, isHomeSlug)
  assert.equal(r.capture, false, 'the home page\'s own search')
  r = homeCapture.next(r.state, slugOf({ status: { option: 'securable' }, stats: [{ type: 'and', filters: [] }] }), isHomeSlug)
  assert.equal(r.capture, false, 'the same search as the site writes it back')
  r = homeCapture.next(r.state, mine, isHomeSlug)
  assert.equal(r.capture, true, 'a search the user ran from the tab')
  r = homeCapture.next(homeCapture.start(true), mine, isHomeSlug)
  assert.equal(r.capture, true, 'the user\'s first search is saved even when the home page reported nothing before it')
  // Audit, 2026-12-14: an empty search the page lands on (a sign-in bounce, an id the site refused) was saved
  // over a saved row's own search. No row is ever given an empty search; a real one captures as before.
  r = homeCapture.next(homeCapture.start(false), home, isHomeSlug)
  assert.equal(r.capture, false, 'an empty search is never written into a saved row either')
  r = homeCapture.next(homeCapture.start(false), slugOf({ status: { option: 'any' }, stats: [{ type: 'and', filters: [], disabled: false }], filters: { trade_filters: { filters: { price: { min: null, max: null } }, disabled: false } } }), isHomeSlug)
  assert.equal(r.capture, false, 'empty as the site writes it: null bounds and disabled:false flags')
  r = homeCapture.next(homeCapture.start(false), mine, isHomeSlug)
  assert.equal(r.capture, true, 'a saved search or an EE2 query mount captures a real search as before')
  const ws = (await import('node:fs')).readFileSync(new URL('../src/components/WorkspaceView.jsx', import.meta.url), 'utf8')
  assert.ok(ws.includes('homeCapture.next('), 'the workspace asks before saving a slug')
})

test('READ_SEARCH_NAME_SCRIPT is a static DOM reader and formatSearchName strips leading fuzzy ~ without naming a row "~"', async () => {
  const vm = await import('node:vm')
  const { formatSearchName, READ_SEARCH_NAME_SCRIPT } = await import('../src/lib/webview.js')
  const makeDoc = ({ placeholder = 'Search Items...', inputValue = '', single = '', tag = '', category = '', ilvl = '' } = {}) => {
    let starScans = 0
    const searchInput = { value: inputValue, getAttribute: (k) => (k === 'placeholder' ? placeholder : null) }
    const searchBox = {
      querySelector: (sel) => {
        if (sel === 'input') return searchInput
        if (sel === '.multiselect__single') return single ? { textContent: single } : null
        if (sel === '.multiselect__tag') return tag ? { textContent: tag } : null
        return null
      },
    }
    const makeRow = (label, val) => {
      const inp = { value: val }
      const row = { querySelector: () => inp, parentElement: null }
      return { children: [], textContent: label, parentElement: row }
    }
    const allEls = [makeRow('Item Category', category), makeRow('Item Level', ilvl)]
    return {
      get starScans() { return starScans },
      querySelectorAll: (sel) => {
        if (sel === '.search-bar .multiselect') return [searchBox]
        if (sel === '*') { starScans++; return allEls }
        return []
      },
    }
  }

  const read = (opts) => {
    const doc = makeDoc(opts)
    return { name: formatSearchName(vm.runInNewContext(READ_SEARCH_NAME_SCRIPT, { document: doc })), starScans: doc.starScans }
  }

  assert.equal(read({ inputValue: '~Heavy Belt' }).name, 'Heavy Belt')
  const catRes = read({ inputValue: '~', category: '~Ring', ilvl: '82' })
  assert.equal(catRes.name, 'Ring i82')
  assert.equal(catRes.starScans, 1, 'single DOM scan finds both Item Category and Item Level (C10)')
  assert.equal(read({ inputValue: '~Search Items...', category: '~One-Handed Sword' }).name, 'One-Handed Sword')
  const tagRes = read({ tag: 'Headhunter Heavy Belt', inputValue: '~head' })
  assert.equal(tagRes.name, 'Headhunter Heavy Belt')
  assert.equal(tagRes.starScans, 0, 'skips full DOM scan when an item tag is selected')
  // First-match semantics: an empty first "Item Category" must not fall through to a later duplicate label
  const dupDoc = {
    querySelectorAll: (sel) => {
      if (sel === '.search-bar .multiselect') return []
      if (sel === '*') return [
        { children: [], textContent: 'Item Category', parentElement: { querySelector: () => ({ value: '' }), parentElement: null } },
        { children: [], textContent: 'Item Category', parentElement: { querySelector: () => ({ value: 'Later Label' }), parentElement: null } },
      ]
      return []
    },
  }
  assert.equal(formatSearchName(vm.runInNewContext(READ_SEARCH_NAME_SCRIPT, { document: dupDoc })), '')
  assert.equal(formatSearchName(null), '')
  const webviewSrc = (await import('node:fs')).readFileSync(new URL('../src/lib/webview.js', import.meta.url), 'utf8')
  assert.ok(!webviewSrc.includes('.toString()'), 'guest script is a static literal, never serialized through Vite (C5)')
})
