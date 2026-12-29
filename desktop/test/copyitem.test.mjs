import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  COPYITEM_CSS,
  formatItemCardText,
  installCopyItem,
} = require('../src/trade/copyitem.js')
const { looksLikeItem } = require('../src/integrations/exiled-exchange/clipboard-watcher.js')
const ee2Port = require('../src/vendor/ee2-query')

// Minimal DOM helper matching tierfill.test.mjs / priceconv.test.mjs conventions.
function makeEl(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}))
  const classes = new Set((opts.className || '').split(/\s+/).filter(Boolean))
  const listeners = new Map()
  const style = Object.assign({}, opts.style || {})
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    children: [],
    childNodes: [],
    parentElement: null,
    parentNode: null,
    style,
    _text: opts.text != null ? String(opts.text) : null,
    classList: {
      add(...cs) { for (const c of cs) if (c) classes.add(c) },
      remove(...cs) { for (const c of cs) classes.delete(c) },
      contains(c) { return classes.has(c) },
      [Symbol.iterator]() { return classes[Symbol.iterator]() },
    },
    get className() { return Array.from(classes).join(' ') },
    set className(v) {
      classes.clear()
      for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c)
    },
    get textContent() {
      if (el.childNodes.length) return el.childNodes.map((c) => c.textContent).join('')
      return el._text || ''
    },
    set textContent(v) {
      el.children = []
      el.childNodes = []
      el._text = String(v == null ? '' : v)
    },
    getAttribute(k) {
      if (k === 'style') {
        if (attrs.has('style')) return attrs.get('style')
        return Object.entries(style).map(([sk, sv]) => `${sk}: ${sv}`).join('; ')
      }
      return attrs.has(k) ? attrs.get(k) : null
    },
    setAttribute(k, v) { attrs.set(k, String(v)) },
    hasAttribute(k) { return attrs.has(k) },
    appendChild(child) {
      if (typeof child === 'string') child = { nodeType: 3, nodeValue: child, textContent: child }
      child.parentNode = el
      child.parentElement = el
      el.childNodes.push(child)
      if (child.nodeType === 1) el.children.push(child)
      return child
    },
    remove() {
      if (!el.parentNode) return
      el.parentNode.children = el.parentNode.children.filter((c) => c !== el)
      el.parentNode.childNodes = el.parentNode.childNodes.filter((c) => c !== el)
      el.parentNode = null
      el.parentElement = null
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    click() {
      const ev = { currentTarget: el, target: el, preventDefault() {}, stopPropagation() {} }
      for (const fn of (listeners.get('click') || [])) fn(ev)
    },
    select() {},
    focus() {},
    closest(sel) {
      let cur = el
      while (cur) {
        if (matches(cur, sel)) return cur
        cur = cur.parentElement
      }
      return null
    },
    matches(sel) { return matches(el, sel) },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null },
    querySelectorAll(sel) {
      const out = []
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
      const walk = (node) => {
        for (const ch of node.children) {
          if (parts.some((p) => matchesDesc(ch, p, el))) out.push(ch)
          walk(ch)
        }
      }
      walk(el)
      return out
    },
  }
  for (const ch of (opts.children || [])) el.appendChild(ch)
  return el
}

function matchesSimple(el, part) {
  if (!el || el.nodeType !== 1) return false
  let s = part.trim()
  // Handle :not(...)
  const nots = []
  s = s.replace(/:not\(([^)]+)\)/g, (_, inner) => { nots.push(inner.trim()); return '' })
  for (const n of nots) if (matchesSimple(el, n)) return false
  // Handle :first-child / :last-child
  if (s.includes(':first-child')) {
    s = s.replace(':first-child', '')
    if (!el.parentElement || el.parentElement.children[0] !== el) return false
  }
  if (s.includes(':last-child')) {
    s = s.replace(':last-child', '')
    if (!el.parentElement || el.parentElement.children[el.parentElement.children.length - 1] !== el) return false
  }
  // Handle [attr], [attr="val"], [attr*="val"]
  const attrRe = /\[([^\]*=]+)(?:(\*?=)"([^"]*)")?\]/g
  let m
  while ((m = attrRe.exec(s)) !== null) {
    const [, name, op, val] = m
    const actual = el.getAttribute(name)
    if (!op) { if (actual == null) return false }
    else if (op === '=') { if (actual !== val) return false }
    else if (op === '*=') { if (actual == null || !actual.includes(val)) return false }
  }
  s = s.replace(attrRe, '')
  const tagMatch = s.match(/^([a-zA-Z0-9_-]+)/)
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false
    s = s.slice(tagMatch[0].length)
  }
  const classMatches = s.match(/\.([a-zA-Z0-9_-]+)/g) || []
  for (const cm of classMatches) {
    if (!el.classList.contains(cm.slice(1))) return false
  }
  return true
}

function matches(el, sel) {
  return sel.split(',').some((p) => matchesSimple(el, p.trim()))
}

function matchesDesc(el, chain, root) {
  const tokens = chain.trim().split(/\s+/)
  if (!matchesSimple(el, tokens[tokens.length - 1])) return false
  if (tokens.length === 1) return true
  let idx = tokens.length - 2
  let cur = el.parentElement
  while (cur && cur !== root.parentElement && idx >= 0) {
    if (matchesSimple(cur, tokens[idx])) idx -= 1
    cur = cur.parentElement
  }
  return idx < 0
}

function makeProp(text, opts = {}) {
  const children = opts.dataField
    ? [makeEl('span', { className: 's lc', attrs: { 'data-field': opts.dataField }, text })]
    : [makeEl('span', { className: 'lc', children: [makeEl('span', { text })] })]
  return makeEl('div', {
    className: `item-property item-popup__property${opts.extraClass ? ` ${opts.extraClass}` : ''}`,
    children,
  })
}

function makeReq({ lvl, str, dex, int }) {
  const inner = []
  if (lvl) {
    inner.push(makeEl('span', {
      className: 's',
      attrs: { 'data-field': 'lvl' },
      children: [makeEl('span', { text: 'Level' }), makeEl('span', { text: String(lvl) })],
    }))
  }
  for (const [k, label, v] of [['str', 'Str', str], ['dex', 'Dex', dex], ['int', 'Int', int]]) {
    if (v) {
      inner.push(makeEl('span', {
        className: 's',
        attrs: { 'data-field': k },
        children: [makeEl('span', { text: String(v) }), makeEl('span', { text: label })],
      }))
    }
  }
  return makeEl('div', {
    className: 'item-property item-popup__property item-popup__property--requirements',
    children: [makeEl('span', { className: 'lc', children: inner })],
  })
}

function makeMod(type, text, opts = {}) {
  const kids = []
  if (type === 'mutated') {
    kids.push(makeEl('span', { className: 'lc', text }))
  } else {
    const s = makeEl('span', { className: 's lc', text })
    if (opts.rangeInsideS) s.appendChild(makeEl('span', { className: 'd', text: ' [2—5]' }))
    kids.push(s)
  }
  if (opts.affixTag) kids.push(makeEl('span', { className: 'lc l pr', text: opts.affixTag }))
  if (opts.tierName) kids.push(makeEl('span', { className: 'lc r pr', text: opts.tierName }))
  if (opts.arbBadge) {
    kids.push(makeEl('span', {
      className: 'arb-tier-badge arb-ui',
      attrs: { 'data-arb-tier': 'badge' },
      text: opts.arbBadge,
    }))
  }
  return makeEl('div', { className: `item-mod item-mod--${type}`, children: kids })
}

function makeCard({
  rarityClass = 'item-popup--rare',
  headers = ['Doom Implement', 'Lead Trap'],
  itemClass = 'Trap',
  props = [],
  req = null,
  ilvl = 53,
  sockets = [],
  mods = [],
  statuses = [],
  nativeCopyVisible = false,
} = {}) {
  const left = makeEl('div', { className: 'left' })
  left.appendChild(makeEl('button', { className: 'refresh', attrs: { title: 'Refresh' } }))
  left.appendChild(makeEl('button', {
    className: nativeCopyVisible ? 'copy' : 'copy hidden',
    attrs: { title: 'Copy Item' },
    style: nativeCopyVisible ? {} : { display: 'none' },
  }))
  for (const sc of sockets) left.appendChild(makeEl('div', { className: sc }))

  const content = makeEl('div', { className: 'item-popup__content' })
  if (itemClass) content.appendChild(makeProp(itemClass))
  for (const p of props) content.appendChild(p)
  if (ilvl != null) {
    content.appendChild(makeEl('div', {
      className: 'item-property item-popup__property',
      children: [makeEl('span', {
        className: 's lc',
        attrs: { 'data-field': 'ilvl' },
        children: [makeEl('span', { text: 'Item Level' }), makeEl('span', { text: String(ilvl) })],
      })],
    }))
  }
  if (req) content.appendChild(makeReq(req))
  for (const m of mods) content.appendChild(m)
  for (const st of statuses) content.appendChild(st)

  const headerEl = makeEl('div', {
    className: 'item-popup__header',
    children: headers.map((h) => makeEl('div', { className: 'item-popup__header-line', text: h })),
  })
  const popup = makeEl('div', {
    className: `item-popup ${rarityClass} item-popup--poe2`,
    children: [headerEl, content],
  })
  const middle = makeEl('div', { className: 'middle', children: [popup] })
  return makeEl('div', { className: 'row', attrs: { 'data-id': 'abc123' }, children: [left, middle] })
}

test('COPYITEM_CSS defines button styling', () => {
  assert.match(COPYITEM_CSS, /\.arb-copy-btn/)
  assert.match(COPYITEM_CSS, /\.arb-copy-btn--ok/)
})

test('formatItemCardText formats a rare item with item class, props, reqs, sockets, ilvl, and mods without leaking Arbiter badges or GGG tier tags', async () => {
  const card = makeCard({
    rarityClass: 'item-popup--rare',
    headers: ['Storm Core', 'Gemini Crossbow'],
    itemClass: 'Crossbows',
    props: [
      makeProp('Quality: +20%', { dataField: 'quality' }),
      makeProp('Physical Damage: 74-231', { dataField: 'pdamage' }),
      makeProp('Attacks per Second: 1.89', { dataField: 'aps' }),
    ],
    req: { lvl: 78, str: 89, dex: 89 },
    ilvl: 80,
    sockets: ['socket socket--rune', 'socket socket--rune'],
    mods: [
      makeMod('enchant', '45% increased Elemental Damage with Attacks'),
      makeMod('rune', '18% increased Physical Damage'),
      makeMod('implicit', 'Loads an additional bolt'),
      makeMod('fractured', 'Adds 10 to 273 Lightning Damage', { affixTag: 'P2 [1—16 to 239—300]', tierName: 'Electrocuting' }),
      makeMod('explicit', '109% increased Elemental Damage with Attacks', {
        affixTag: 'P2 [100—119]',
        tierName: 'Overpowering',
        arbBadge: '✓ T2 · MID',
      }),
      makeMod('crafted', '+18% to Fire Resistance'),
      makeMod('mutated', '12% increased Skill Speed'),
      makeMod('desecrated', 'Gain 21 Mana per enemy killed'),
    ],
    statuses: [
      makeEl('span', { className: 'lc', attrs: { style: 'color: var(--colour-unmet)' }, text: 'Corrupted' }),
    ],
  })

  const text = formatItemCardText(card)
  const expected = [
    'Item Class: Crossbows',
    'Rarity: Rare',
    'Storm Core',
    'Gemini Crossbow',
    '--------',
    'Quality: +20%',
    'Physical Damage: 74-231',
    'Attacks per Second: 1.89',
    '--------',
    'Requires: Level 78, 89 Str, 89 Dex',
    '--------',
    'Sockets: S S',
    '--------',
    'Item Level: 80',
    '--------',
    '45% increased Elemental Damage with Attacks (enchant)',
    '--------',
    '18% increased Physical Damage (rune)',
    '--------',
    'Loads an additional bolt (implicit)',
    '--------',
    'Adds 10 to 273 Lightning Damage (fractured)',
    '109% increased Elemental Damage with Attacks',
    '+18% to Fire Resistance (crafted)',
    '12% increased Skill Speed (vaal)',
    'Gain 21 Mana per enemy killed (desecrated)',
    '--------',
    'Corrupted',
  ].join('\n')

  assert.equal(text, expected)
  assert.equal(looksLikeItem(text), true)
  await ee2Port.init()
  const parsed = ee2Port.parseItem(text)
  assert.ok(parsed, 'Arbiter ee2-query parser must accept formatted trade item text')
  assert.equal(parsed.baseType, 'Gemini Crossbow')
  assert.equal(parsed.rarity, 'Rare')
  assert.equal(parsed.itemLevel, 80)
  assert.equal(parsed.corrupted, true)
})

test('formatItemCardText handles Magic, Normal, and Runic-Unique items with Grants Skill and Mirrored status', () => {
  const magic = makeCard({
    rarityClass: 'item-popup--magic',
    headers: ['Humming Spiral Wraps of Regrowth'],
    itemClass: 'Gloves',
    props: [makeProp('Evasion Rating: 43', { dataField: 'ev' })],
    req: { lvl: 33, dex: 24, int: 24 },
    ilvl: 53,
    mods: [
      makeMod('explicit', 'Adds 1 to 5 Lightning damage to Attacks', { arbBadge: '✓ T9 · MID', rangeInsideS: true }),
    ],
  })
  const magicText = formatItemCardText(magic)
  assert.match(magicText, /^Item Class: Gloves\nRarity: Magic\nHumming Spiral Wraps of Regrowth\n--------/)
  assert.ok(!magicText.includes('✓ T9'), 'Arbiter tier badge must never appear in copied text')
  assert.ok(!magicText.includes('[2—5]'), 'Range annotation span .d must never appear in copied text')

  const unique = makeCard({
    rarityClass: 'item-popup--runic-unique',
    headers: ['Heartbound Loop', 'Pearl Ring'],
    itemClass: 'Ring',
    props: [
      makeEl('div', {
        className: 'item-property item-popup__property item-popup__property--skill',
        text: 'Grants Skill: Level 18 Cackling Companions',
      }),
      // Augmented property value inside .item-popup__property must NOT be mistaken for Mirrored status
      makeEl('div', {
        className: 'item-property item-popup__property',
        children: [makeEl('span', {
          className: 's lc',
          attrs: { 'data-field': 'es' },
          children: [
            makeEl('span', { text: 'Energy Shield: ' }),
            makeEl('span', { className: 'lc', attrs: { style: 'color: var(--colour-augmented)' }, text: '120' }),
          ],
        })],
      }),
    ],
    ilvl: 60,
    mods: [makeMod('implicit', '8% increased Cast Speed')],
    statuses: [
      makeEl('span', { className: 'lc', attrs: { style: 'color: var(--colour-augmented)' }, text: 'Mirrored' }),
    ],
  })
  const uniqueText = formatItemCardText(unique)
  assert.match(uniqueText, /Rarity: Unique\nHeartbound Loop\nPearl Ring/)
  assert.match(uniqueText, /Grants Skill: Level 18 Cackling Companions/)
  assert.match(uniqueText, /--------\nMirrored$/)
  assert.ok(!uniqueText.includes('\n120\n'), 'augmented property span must not leak into status block')
})

test('formatItemCardText returns empty string for non-item rows or missing popup', () => {
  const emptyRow = makeEl('div', { className: 'row' })
  assert.equal(formatItemCardText(emptyRow), '')
})

test('installCopyItem injects one Copy Item button per row, skips exchange/native-visible copy, and copies via clipboard with fallback', async () => {
  const copied = []
  let shouldReject = false
  let execCopied = 0
  let scheduledTimers = []

  const results = makeEl('div', { className: 'results' })
  const row1 = makeCard({ headers: ['Dusk Turn', 'Sapphire Ring'], itemClass: 'Ring', ilvl: 66 })
  const row2 = makeCard({ headers: ['Visible Native', 'Gold Ring'], itemClass: 'Ring', nativeCopyVisible: true })
  const exchRow = makeCard({ headers: ['Chaos Orb'], itemClass: 'Currency' })
  exchRow.classList.add('exchange')
  results.appendChild(row1)
  results.appendChild(row2)
  results.appendChild(exchRow)

  const body = makeEl('body', { children: [results] })
  const doc = {
    body,
    createElement: (t) => makeEl(t),
    execCommand(cmd) {
      if (cmd === 'copy') { execCopied += 1; return true }
      return false
    },
    defaultView: {
      navigator: {
        clipboard: {
          writeText(text) {
            if (shouldReject) return Promise.reject(new Error('denied'))
            copied.push(text)
            return Promise.resolve()
          },
        },
      },
      setTimeout(fn) { scheduledTimers.push(fn); return scheduledTimers.length },
      clearTimeout() {},
    },
  }

  /** @type {((root: any) => void) | null} */
  let plugin = null
  const host = {
    registerResultsPlugin(fn) { plugin = fn },
    isExchangePage: () => false,
    isExchangeRow: (row) => row.classList.contains('exchange'),
    isOwnNode: (n) => Boolean(n && n.classList && n.classList.contains('arb-ui')),
  }

  installCopyItem(doc, host)
  assert.equal(typeof plugin, 'function')
  const runPlugin = /** @type {(root: any) => void} */ (plugin)

  // First scan + idempotent second scan
  runPlugin(results)
  runPlugin(results)

  const row1Btns = row1.querySelectorAll('.arb-copy-btn')
  assert.equal(row1Btns.length, 1, 'injects exactly one button per eligible row')
  assert.equal(row1Btns[0].textContent, 'Copy Item')
  assert.equal(row1Btns[0].getAttribute('data-arb-copy'), '1')
  assert.equal(row2.querySelectorAll('.arb-copy-btn').length, 0, 'skips row when native Copy Item button is visible')
  assert.equal(exchRow.querySelectorAll('.arb-copy-btn').length, 0, 'skips Bulk Exchange rows')

  // Click -> copies via navigator.clipboard
  row1Btns[0].click()
  await new Promise((r) => { setImmediate(r) })
  assert.equal(copied.length, 1)
  assert.match(copied[0], /Item Class: Ring\nRarity: Rare\nDusk Turn\nSapphire Ring/)
  assert.equal(row1Btns[0].textContent, '✓ Copied')
  assert.equal(row1Btns[0].classList.contains('arb-copy-btn--ok'), true)

  // Timer resets label
  for (const fn of scheduledTimers) fn()
  scheduledTimers = []
  assert.equal(row1Btns[0].textContent, 'Copy Item')
  assert.equal(row1Btns[0].classList.contains('arb-copy-btn--ok'), false)

  // Fallback path when navigator.clipboard.writeText rejects (e.g. embedded <webview>)
  shouldReject = true
  row1Btns[0].click()
  await new Promise((r) => { setImmediate(r) })
  assert.equal(execCopied, 1, 'falls back to document.execCommand("copy") when Clipboard API rejects')
  assert.equal(row1Btns[0].textContent, '✓ Copied')
})
