// Tests for desktop/src/trade/tierfill.js (wired into world-42 enhance.js): stat-filter tier
// picker injection, MIN input write + Vue event dispatch, category switching, and result tier badges.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const { buildTierIndex } = require('../src/trade/tiermath.js')
const { ENHANCE_SCRIPT } = require('../src/trade/enhance.js')

const SAMPLE_POOLS = {
  ring: {
    class: 'Rings',
    name: 'Rings',
    domain: 'item',
    bases: ['Breach Ring', 'Iron Ring'],
    mods: {
      '# to maximum life': [
        { side: 'p', tiers: [[1, 120, 139], [2, 100, 119], [3, 80, 99]] },
      ],
      'adds # to # lightning damage': [
        { side: 'p', tiers: [[1, 1, 12, 202, 234], [2, 1, 10, 157, 210]] },
      ],
    },
  },
}

function makeTierDomHarness() {
  const observers = []
  let rafQueue = []
  const docListeners = new Map()

  class FakeEl {
    constructor(tag, { classes = [], attrs = {}, text = '', value = '' } = {}) {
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
      this.style = {}
      this._value = value
      this._listeners = new Map()
      this._text = text
      if (text) this.childNodes.push({ nodeType: 3, nodeValue: text, textContent: text, parentNode: this })
    }
    get id() { return this._attrs.id || '' }
    set id(v) { this._attrs.id = v }
    get placeholder() { return this._attrs.placeholder || '' }
    get value() { return this._value }
    set value(v) { this._value = String(v) }
    get className() { return Array.from(this._classes).join(' ') }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)) }
    get textContent() {
      if (!this.childNodes.length) return this._text
      return this.childNodes.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      const s = String(v)
      const prev = this.childNodes
      this._text = s
      this.children = []
      this.childNodes = s ? [{ nodeType: 3, nodeValue: s, textContent: s, parentNode: this }] : []
      notifyObservers(this, this.childNodes, prev)
    }
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null }
    setAttribute(k, v) { this._attrs[k] = String(v) }
    hasAttribute(k) { return k in this._attrs }
    getBoundingClientRect() { return { left: 100, top: 200, bottom: 224, right: 180, width: 80, height: 24 } }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, [])
      this._listeners.get(type).push(fn)
    }
    dispatchEvent(ev) {
      let stopped = false
      const e = { ...ev, target: this, stopPropagation() { stopped = true }, preventDefault() {} }
      for (const fn of this._listeners.get(e.type) || []) fn(e)
      if (e.bubbles && !stopped) {
        for (const fn of docListeners.get(e.type) || []) fn(e)
      }
      return true
    }
    click() { this.dispatchEvent({ type: 'click', bubbles: true }) }
    appendChild(child) {
      child.parentNode = this
      this.childNodes.push(child)
      if (child.nodeType === 1) this.children.push(child)
      notifyObservers(this, [child], [])
      return child
    }
    insertBefore(child, ref) {
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      if (idx >= 0) this.childNodes.splice(idx, 0, child)
      else this.childNodes.push(child)
      if (child.nodeType === 1) {
        const cidx = ref ? this.children.indexOf(ref) : -1
        if (cidx >= 0) this.children.splice(cidx, 0, child)
        else this.children.push(child)
      }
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
    contains(node) {
      let cur = node
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (cur._matches(sel)) return cur
        cur = cur.parentNode
      }
      return null
    }
    _all() {
      const out = []
      for (const c of this.children) { out.push(c); out.push(...c._all()) }
      return out
    }
    _matches(sel) {
      const parts = sel.split(',').map((s) => s.trim())
      if (parts.length > 1) return parts.some((p) => this._matches(p))
      if (sel === '.filter') return this._classes.has('filter')
      if (sel === '.search-advanced-pane.blue') return this._classes.has('search-advanced-pane') && this._classes.has('blue')
      if (sel === '.search-advanced-pane.brown') return this._classes.has('search-advanced-pane') && this._classes.has('brown')
      if (sel === '.filter.full-span') return this._classes.has('filter') && this._classes.has('full-span')
      if (sel === '.filter-group') return this._classes.has('filter-group')
      if (sel === '.filter-body') return this._classes.has('filter-body')
      if (sel === '.filter-title') return this._classes.has('filter-title')
      if (sel === '.mutate-type') return this._classes.has('mutate-type')
      if (sel === '.filter-property') return this._classes.has('filter-property')
      if (sel === '.item-popup__header-line') return this._classes.has('item-popup__header-line')
      if (sel === '.item-popup--unique') return this._classes.has('item-popup--unique')
      if (sel === 'input.form-control.minmax') return this.tagName === 'INPUT' && this._classes.has('form-control') && this._classes.has('minmax')
      if (sel === '.multiselect__single') return this._classes.has('multiselect__single')
      if (sel === '.multiselect__tag') return this._classes.has('multiselect__tag')
      if (sel === '.search-left .multiselect__tag') return this._classes.has('multiselect__tag') && Boolean(this.closest('.search-left'))
      if (sel === '.search-left .multiselect__single') return this._classes.has('multiselect__single') && Boolean(this.closest('.search-left'))
      if (sel === '.search-left') return this._classes.has('search-left')
      if (sel === '.results') return this._classes.has('results')
      if (sel === '.resultset') return this._classes.has('resultset')
      if (sel === '.row') return this._classes.has('row')
      if (sel === '.explicitMod') return this._classes.has('explicitMod')
      if (sel === '.item-mod--explicit') return this._classes.has('item-mod--explicit')
      if (sel === '.lc.l') return this._classes.has('lc') && this._classes.has('l')
      if (sel === '.lc.s') return this._classes.has('lc') && this._classes.has('s')
      if (sel === '.itemName.typeLine') return this._classes.has('itemName') && this._classes.has('typeLine')
      if (sel === '.typeLine') return this._classes.has('typeLine')
      if (sel === '.uniquePopup') return this._classes.has('uniquePopup')
      if (sel === '.uniqueName') return this._classes.has('uniqueName')
      if (sel === '[data-arb-tier]') return this.hasAttribute('data-arb-tier')
      if (sel === '[data-arb-tier-btn]') return this.hasAttribute('data-arb-tier-btn')
      if (sel === '[data-arb-tier-pop]') return this.hasAttribute('data-arb-tier-pop')
      if (sel === '[data-arb-tier-opt]') return this.hasAttribute('data-arb-tier-opt')
      if (sel === '[data-arb-tier-mode]') return this.hasAttribute('data-arb-tier-mode')
      if (sel === '[data-arb-tier-clear]') return this.hasAttribute('data-arb-tier-clear')
      if (sel === '[data-arb-tier-badge]') return this.hasAttribute('data-arb-tier-badge')
      if (sel === '[data-arb-conv]') return this.hasAttribute('data-arb-conv')
      if (sel.startsWith('#')) return this.id === sel.slice(1)
      return false
    }
    querySelector(sel) { return this._all().find((el) => el._matches(sel)) || null }
    querySelectorAll(sel) { return this._all().filter((el) => el._matches(sel)) }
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
    observe(target, opts = {}) { this.target = target; this.subtree = Boolean(opts.subtree); if (!observers.includes(this)) observers.push(this) }
    disconnect() { this.target = null }
  }

  const head = new FakeEl('head')
  const body = new FakeEl('body')

  // Item Category filter box
  const typeGroup = new FakeEl('div', { classes: ['filter-group'] })
  const catRow = new FakeEl('div', { classes: ['filter', 'full-span'] })
  const catTitle = new FakeEl('div', { classes: ['filter-title'], text: 'Item Category' })
  const catSingle = new FakeEl('span', { classes: ['multiselect__single'], text: 'Ring' })
  catRow.appendChild(catTitle)
  catRow.appendChild(catSingle)
  typeGroup.appendChild(catRow)
  body.appendChild(typeGroup)

  // Stat Filters pane
  const statPane = new FakeEl('div', { classes: ['search-advanced-pane', 'brown'] })
  const statGroup = new FakeEl('div', { classes: ['filter-group'] })
  statPane.appendChild(statGroup)
  body.appendChild(statPane)

  // Results container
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
      Event: class FakeEvent { constructor(t, init = {}) { this.type = t; this.bubbles = Boolean(init.bubbles) } },
      innerWidth: 1280,
      innerHeight: 900,
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    createElement: (tag) => new FakeEl(tag),
    getElementById: (id) => [...head._all(), ...body._all()].find((e) => e.id === id) || null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  }

  function addStatRow({ badge = 'explicit', statText, weighted = false }) {
    const row = new FakeEl('div', { classes: ['filter', 'full-span'] })
    const filterBody = new FakeEl('span', { classes: ['filter-body'] })
    const title = new FakeEl('div', { classes: ['filter-title'] })
    if (badge) title.appendChild(new FakeEl('i', { classes: ['filter-property'], text: badge }))
    title.appendChild(new FakeEl('span', { text: statText }))
    const weightInput = weighted ? new FakeEl('input', { classes: ['form-control', 'minmax'], attrs: { placeholder: 'weight' } }) : null
    const minInput = new FakeEl('input', { classes: ['form-control', 'minmax'], attrs: { placeholder: 'min' } })
    const maxInput = new FakeEl('input', { classes: ['form-control', 'minmax'], attrs: { placeholder: 'max' } })
    filterBody.appendChild(title)
    if (weightInput) filterBody.appendChild(weightInput)
    filterBody.appendChild(minInput)
    filterBody.appendChild(maxInput)
    row.appendChild(filterBody)
    statGroup.appendChild(row)
    return { row, filterBody, weightInput, minInput, maxInput }
  }

  function addResultItem({ id, base, unique = false, mods = [], gggSpans = false }) {
    const row = new FakeEl('div', { classes: ['row'], attrs: { 'data-id': id } })
    const box = new FakeEl('div', { classes: unique ? ['uniquePopup'] : ['rarePopup'] })
    box.appendChild(new FakeEl('div', { classes: ['itemName', 'typeLine'], text: base }))
    const modEls = []
    for (const m of mods) {
      const el = new FakeEl('div', { classes: ['explicitMod'], text: gggSpans ? '' : m })
      if (gggSpans) {
        el.appendChild(new FakeEl('span', { classes: ['lc', 'l'], text: 'P1' }))
        const s = new FakeEl('span', { classes: ['lc', 's'], text: m })
        s.appendChild(new FakeEl('span', { classes: ['d'], text: '(120–139)' }))
        el.appendChild(s)
        el.appendChild(new FakeEl('span', { classes: ['lc', 'r'], text: 'Life' }))
      }
      box.appendChild(el)
      modEls.push(el)
    }
    row.appendChild(box)
    results.appendChild(row)
    return { row, modEls }
  }

  function flushRaf() {
    const q = rafQueue
    rafQueue = []
    for (const fn of q) fn()
  }

  return { doc, catSingle, addStatRow, addResultItem, flushRaf }
}

test('tierfill injects tier picker on explicit stat rows, writes MIN via events without auto-searching, and badges explicit result mods', () => {
  const h = makeTierDomHarness()
  const lifeRow = h.addStatRow({ badge: 'explicit', statText: '# to maximum Life' })
  const lightRow = h.addStatRow({ badge: 'explicit', statText: 'Adds # to # Lightning Damage' })
  const impRow = h.addStatRow({ badge: 'implicit', statText: '# to maximum Life' })

  const rareItem = h.addResultItem({
    id: 'r-rare',
    base: 'Breach Ring',
    mods: ['+139 to maximum Life', 'Adds 5 to 205 Lightning Damage'],
  })
  const uniqueItem = h.addResultItem({
    id: 'r-unique',
    base: 'Breach Ring',
    unique: true,
    mods: ['+139 to maximum Life'],
  })

  vm.runInNewContext(ENHANCE_SCRIPT, { document: h.doc })
  const host = h.doc.__arbiterEnhance
  assert.ok(host && typeof host.updateTiers === 'function', 'tierfill hooks into world-42 enhance host')

  host.updateTiers(buildTierIndex(SAMPLE_POOLS))
  h.flushRaf()

  // Explicit rows with matching Ring tiers get the tier picker; implicit row does not
  const lifeBtn = lifeRow.filterBody.querySelector('[data-arb-tier-btn]')
  assert.ok(lifeBtn, 'explicit Life row gets tier picker button')
  assert.ok(lightRow.filterBody.querySelector('[data-arb-tier-btn]'), 'explicit Lightning row gets tier picker button')
  assert.equal(impRow.filterBody.querySelector('[data-arb-tier-btn]'), null, 'implicit row skipped')

  // Clicking the tier button opens popover; clicking T2 writes MIN=100 and fires input + change
  const events = []
  lifeRow.minInput.addEventListener('input', () => events.push(`input:${lifeRow.minInput.value}`))
  lifeRow.minInput.addEventListener('change', () => events.push(`change:${lifeRow.minInput.value}`))

  lifeBtn.click()
  const pop = h.doc.querySelector('[data-arb-tier-pop]')
  assert.ok(pop, 'popover opens on button click')
  const opts = pop.querySelectorAll('[data-arb-tier-opt]')
  assert.equal(opts.length, 3, 'T1, T2, T3 options shown')
  opts[1].click()
  assert.equal(lifeRow.minInput.value, '100')
  assert.deepEqual(events, ['input:100', 'change:100'])
  assert.equal(h.doc.querySelector('[data-arb-tier-pop]'), null, 'popover closes after pick')

  // Overlapping Lightning mod supports Strict mode toggle (101.5 -> 110.5)
  const lightBtn = lightRow.filterBody.querySelector('[data-arb-tier-btn]')
  lightBtn.click()
  const lightPop = h.doc.querySelector('[data-arb-tier-pop]')
  const strictBtn = lightPop.querySelector('[data-arb-tier-mode]')
  assert.ok(strictBtn, 'strict mode toggle shown when tiers overlap')
  strictBtn.click()
  const strictOpts = h.doc.querySelector('[data-arb-tier-pop]').querySelectorAll('[data-arb-tier-opt]')
  strictOpts[0].click()
  assert.equal(lightRow.minInput.value, '110.5', 'strict T1 clears T2 ceiling')

  // Result tier badges: Rare Breach Ring mods badged; Unique item skipped
  const lifeBadge = rareItem.modEls[0].querySelector('[data-arb-tier-badge]')
  const lightBadge = rareItem.modEls[1].querySelector('[data-arb-tier-badge]')
  assert.equal(lifeBadge?.textContent, '✓ T1 · MAX')
  assert.ok(lightBadge && lightBadge.textContent.startsWith('▼ ≈T1'), 'overlapping averaged roll gets amber ≈T1 badge')
  assert.equal(uniqueItem.modEls[0].querySelector('[data-arb-tier-badge]'), null, 'Unique items are not badged')

  // Live GGG .lc.s / .lc.l / .lc.r + nested .d markup AND Magic item base matching
  const gggLiveItem = h.addResultItem({
    id: 'r-ggg-magic',
    base: 'Superior Virile Breach Ring of the Fox',
    mods: ['+139 to maximum Life'],
    gggSpans: true,
  })
  h.flushRaf()
  assert.equal(gggLiveItem.modEls[0].querySelector('[data-arb-tier-badge]')?.textContent, '✓ T1 · MAX', 'live .lc.s + Magic base matched cleanly')

  // Weighted Sum row writes MIN, NEVER weight!
  const weightedRow = h.addStatRow({ badge: 'explicit', statText: '# to maximum Life', weighted: true })
  h.flushRaf()
  const wBtn = weightedRow.filterBody.querySelector('[data-arb-tier-btn]')
  assert.ok(wBtn)
  wBtn.click()
  h.doc.querySelector('[data-arb-tier-pop]').querySelectorAll('[data-arb-tier-opt]')[0].click()
  assert.equal(weightedRow.weightInput.value, '', 'weight input untouched')
  assert.equal(weightedRow.minInput.value, '120', 'min input written on Weighted Sum row')

  // Clear MIN button resets input and button text
  wBtn.click()
  const clearBtn = h.doc.querySelector('[data-arb-tier-clear]')
  assert.ok(clearBtn)
  clearBtn.click()
  assert.equal(weightedRow.minInput.value, '')
  assert.equal(wBtn.textContent, '≈ TIER ▾')

  // Live PoE 2 BEM .item-popup__header-line (double header without Item Category filter) & .item-popup--unique
  h.catSingle.textContent = 'Any'
  const bemRare = h.addResultItem({ id: 'r-bem-rare', base: '', mods: ['+139 to maximum Life'], gggSpans: true })
  const headerName = bemRare.row.querySelector('.itemName.typeLine')
  headerName.className = 'item-popup__header-line'
  headerName.textContent = 'Eagle Loop'
  const baseLine = h.doc.createElement('div')
  baseLine.className = 'item-popup__header-line'
  baseLine.textContent = 'Breach Ring'
  bemRare.row.children[0].insertBefore(baseLine, bemRare.modEls[0])

  const bemUnique = h.addResultItem({ id: 'r-bem-uniq', base: 'Breach Ring', mods: ['+139 to maximum Life'], gggSpans: true })
  bemUnique.row.children[0].className = 'item-popup item-popup--unique'
  h.flushRaf()
  assert.equal(bemRare.modEls[0].querySelector('[data-arb-tier-badge]')?.textContent, '✓ T1 · MAX', 'live BEM double header resolves base without Item Category')
  assert.equal(bemUnique.modEls[0].querySelector('[data-arb-tier-badge]'), null, 'live BEM .item-popup--unique skipped')

  // Hybrid affix line whose GGG tier (P1) contradicts standalone tier (T3 for +85 Life) skips standalone badge,
  // while two independent standalone mods sharing P1 keep their badges, and suffix S1 never matches prefix Life.
  const hybridItem = h.addResultItem({
    id: 'r-hybrid',
    base: 'Breach Ring',
    mods: ['+85 to maximum Life', '+139 to maximum Life'],
    gggSpans: true,
  })
  // First line has P1 on +85 Life (standalone T3 != P1 -> hybrid mismatch -> skipped); second line has P1 on +139 Life (T1 === P1 -> kept)
  const sideMismatch = h.addResultItem({
    id: 'r-side-mismatch',
    base: 'Breach Ring',
    mods: ['+139 to maximum Life'],
    gggSpans: true,
  })
  sideMismatch.modEls[0].querySelector('.lc.l').textContent = 'S1'
  h.flushRaf()
  assert.equal(hybridItem.modEls[0].querySelector('[data-arb-tier-badge]'), null, 'hybrid line (P1 vs standalone T3) skips misleading standalone badge')
  assert.equal(hybridItem.modEls[1].querySelector('[data-arb-tier-badge]')?.textContent, '✓ T1 · MAX', 'matching standalone P1 mod keeps its badge')
  assert.equal(sideMismatch.modEls[0].querySelector('[data-arb-tier-badge]'), null, 'suffix S1 never matches prefix-only Life table')
})
