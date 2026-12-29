// Copy Item trade-page plugin: adds a compact "Copy Item" button under each PoE 2 trade listing
// icon whenever GGG's native Copy Item button is hidden, exporting clean PoE 2 clipboard text
// compatible with Path of Building 2 and Arbiter's own item parser.
// Runs inside Chromium isolated world 42 via enhance.js; zero network calls, zero config.
'use strict'

const COPYITEM_CSS = [
  '.left>.arb-copy-btn{',
  'display:block;',
  'width:fit-content;',
  'margin:4px auto 2px;',
  '}',
  '.arb-copy-btn{',
  'display:inline-flex;',
  'align-items:center;',
  'justify-content:center;',
  'padding:2px 7px;',
  'border-radius:3px;',
  'font-size:10px;',
  'line-height:1.35;',
  'font-weight:600;',
  'letter-spacing:0.03em;',
  'color:#d4b982;',
  'background:rgba(20,21,26,0.9);',
  'border:1px solid rgba(212,185,130,0.34);',
  'cursor:pointer;',
  'white-space:nowrap;',
  'transition:background 0.14s ease,border-color 0.14s ease,color 0.14s ease;',
  '}',
  '.arb-copy-btn:hover{',
  'background:rgba(212,185,130,0.16);',
  'border-color:rgba(212,185,130,0.65);',
  'color:#f1dfc0;',
  '}',
  '.arb-copy-btn.arb-copy-btn--ok{',
  'color:#74c69d;',
  'border-color:rgba(116,198,157,0.55);',
  'background:rgba(24,52,38,0.85);',
  '}',
  '.arb-copy-btn.arb-copy-btn--err{',
  'color:#e58b8b;',
  'border-color:rgba(229,139,139,0.55);',
  'background:rgba(58,24,24,0.85);',
  '}',
].join('')

/**
 * Self-contained DOM-to-PoE2 clipboard text formatter for a trade result row.
 * Serialized into isolated world 42, so all helpers stay inside this function.
 * @param {any} card
 * @returns {string}
 */
function formatItemCardText(card) {
  if (!card || typeof card.querySelector !== 'function') return ''
  const content = card.querySelector('.item-popup__content') || card.querySelector('.itemPopupContainer')
  if (!content) return ''

  const rarityMap = {
    'item-popup--rare': 'Rare',
    'item-popup--magic': 'Magic',
    'item-popup--normal': 'Normal',
    'item-popup--unique': 'Unique',
    'item-popup--runic-unique': 'Unique',
    'item-popup--runic-rare': 'Rare',
    'item-popup--gem': 'Gem',
    'item-popup--currency': 'Currency',
    rarePopup: 'Rare',
    magicPopup: 'Magic',
    normalPopup: 'Normal',
    uniquePopup: 'Unique',
    gemPopup: 'Gem',
    currencyPopup: 'Currency',
  }

  const normLine = (s) => String(s || '').replace(/\s+/g, ' ').trim()

  function isSkippedNode(node) {
    const cl = node.classList
    if (cl && (cl.contains('arb-ui') || cl.contains('d'))) return true
    if (typeof node.hasAttribute !== 'function') return false
    return node.hasAttribute('data-arb-tier') || node.hasAttribute('data-arb-copy') || node.hasAttribute('data-arb-conv')
  }

  function cleanText(node) {
    if (!node) return ''
    if (node.nodeType === 3) return String(node.nodeValue ?? node.textContent ?? '')
    if (node.nodeType !== 1 || isSkippedNode(node)) return ''
    const kids = node.childNodes || node.children || []
    if (!kids.length) return String(node.textContent || '')
    let out = ''
    for (let i = 0; i < kids.length; i++) out += cleanText(kids[i])
    return out
  }

  function detectRarity() {
    let cur = content
    while (cur) {
      if (cur.classList) {
        const hit = Array.from(cur.classList).find((c) => Object.prototype.hasOwnProperty.call(rarityMap, c))
        if (hit) return rarityMap[hit]
      }
      if (cur === card) break
      cur = cur.parentElement
    }
    return 'Normal'
  }

  function readHeaders() {
    const popup = (typeof content.closest === 'function' && content.closest('.item-popup'))
      || card.querySelector('.item-popup')
      || content.parentElement
      || content
    if (!popup || typeof popup.querySelectorAll !== 'function') return []
    const els = Array.from(popup.querySelectorAll('.item-popup__header-line, .itemHeader .itemName'))
    const headers = []
    for (let i = 0; i < els.length; i++) {
      const t = normLine(cleanText(els[i]))
      if (t && !headers.includes(t)) headers.push(t)
    }
    return headers
  }

  function isReqProp(p) {
    return Boolean(p.classList && (p.classList.contains('item-popup__property--requirements') || p.classList.contains('requirements')))
  }

  function isSkillProp(p) {
    return Boolean(p.classList && p.classList.contains('item-popup__property--skill'))
  }

  function findItemClass(allProps) {
    const typedClass = content.querySelector('.item-popup__property span[type]:not([data-field])')
    if (typedClass) return { itemClass: normLine(cleanText(typedClass)), classPropEl: null }
    for (let i = 0; i < allProps.length; i++) {
      const p = allProps[i]
      if (isReqProp(p) || isSkillProp(p) || (p.querySelector && p.querySelector('[data-field]'))) continue
      const t = normLine(cleanText(p))
      if (t && !t.includes(':')) return { itemClass: t, classPropEl: p }
    }
    return { itemClass: '', classPropEl: null }
  }

  function readProps(allProps, classPropEl) {
    const propLines = []
    for (let i = 0; i < allProps.length; i++) {
      const p = allProps[i]
      if (p === classPropEl || isReqProp(p)) continue
      const fieldEl = p.querySelector ? p.querySelector('.s[data-field], [data-field]') : null
      if (!isSkillProp(p) && (!fieldEl || fieldEl.getAttribute?.('data-field') === 'ilvl')) continue
      const line = normLine(cleanText(p))
      if (line) propLines.push(line)
    }
    return propLines
  }

  function readReqField(reqEl, field, childSel, stripRe) {
    const el = reqEl.querySelector(`[data-field="${field}"]`)
    if (!el) return ''
    return normLine(cleanText(el.querySelector(childSel) || el)).replace(stripRe, '')
  }

  function readRequirements() {
    const reqEl = content.querySelector('.item-popup__property--requirements, .requirements')
    if (!reqEl) return ''
    const parts = []
    const lvl = readReqField(reqEl, 'lvl', 'span:last-child', /^Level\s*/i)
    const str = readReqField(reqEl, 'str', 'span:first-child', /\s*Str$/i)
    const dex = readReqField(reqEl, 'dex', 'span:first-child', /\s*Dex$/i)
    const intVal = readReqField(reqEl, 'int', 'span:first-child', /\s*Int$/i)
    if (lvl) parts.push(`Level ${lvl}`)
    if (str) parts.push(`${str} Str`)
    if (dex) parts.push(`${dex} Dex`)
    if (intVal) parts.push(`${intVal} Int`)
    if (parts.length) return `Requires: ${parts.join(', ')}`
    const fallbackReq = normLine(cleanText(reqEl))
    return /^Requires\b/i.test(fallbackReq) ? fallbackReq : ''
  }

  function readItemLevel() {
    const ilvlEl = content.querySelector('[data-field="ilvl"]')
    const target = ilvlEl ? (ilvlEl.querySelector('span:last-child') || ilvlEl) : content.querySelector('.itemLevel')
    if (!target) return ''
    const m = normLine(cleanText(target)).match(/(\d+)/)
    return m ? m[1] : ''
  }

  function pickModSource(mod, useLcFallback) {
    const s = mod.querySelector ? mod.querySelector('.s') : null
    if (s) return s
    if (useLcFallback && mod.querySelectorAll) {
      const lcs = Array.from(mod.querySelectorAll('.lc'))
      const mainLc = lcs.find((el) => !el.classList || (!el.classList.contains('l') && !el.classList.contains('r')))
      if (mainLc) return mainLc
    }
    return mod
  }

  function readModLines(selector, tagSuffix, useLcFallback) {
    const els = Array.from(content.querySelectorAll(selector))
    const lines = []
    for (let i = 0; i < els.length; i++) {
      const text = normLine(cleanText(pickModSource(els[i], useLcFallback)))
      if (!text) continue
      const needsTag = tagSuffix && !text.toLowerCase().endsWith(tagSuffix.toLowerCase())
      lines.push(needsTag ? `${text} ${tagSuffix}` : text)
    }
    return lines
  }

  function readStatuses() {
    const lines = []
    const els = Array.from(content.querySelectorAll('span.lc[style*="colour-unmet"], span.lc[style*="colour-augmented"], .unmet'))
    for (let i = 0; i < els.length; i++) {
      const s = els[i]
      if (typeof s.closest === 'function' && s.closest('.item-popup__property, .property, .item-mod')) continue
      const t = normLine(cleanText(s))
      if (t && !/^Requires\b/i.test(t) && !lines.includes(t)) lines.push(t)
    }
    return lines
  }

  const headers = readHeaders()
  if (!headers.length) return ''

  const allProps = Array.from(content.querySelectorAll('.item-popup__property, .property'))
  const { itemClass, classPropEl } = findItemClass(allProps)
  const propLines = readProps(allProps, classPropEl)
  const reqLine = readRequirements()
  const sockets = Array.from(card.querySelectorAll('.left .socket, .sockets .socket'))
    .map((s) => (s.classList && (s.classList.contains('socket--rune') || s.classList.contains('socketRune')) ? 'S' : '-'))
    .join(' ')
  const itemLevel = readItemLevel()

  const enchantMods = readModLines('.item-mod--enchant, .enchantMod', '(enchant)', false)
  const runeMods = readModLines('.item-mod--rune, .runeMod', '(rune)', false)
  const implicitMods = readModLines('.item-mod--implicit, .implicitMod', '(implicit)', false)
  const mainMods = [].concat(
    readModLines('.item-mod--fractured, .fracturedMod', '(fractured)', false),
    readModLines('.item-mod--explicit, .explicitMod', '', false),
    readModLines('.item-mod--crafted, .craftedMod', '(crafted)', false),
    readModLines('.item-mod--mutated, .mutatedMod', '(vaal)', true),
    readModLines('.item-mod--desecrated, .desecratedMod, .item-mod--corrupted', '(desecrated)', false),
  )
  const statusLines = readStatuses()

  const blocks = [
    [itemClass ? `Item Class: ${itemClass}` : '', `Rarity: ${detectRarity()}`, headers[0], headers[1] || ''].filter(Boolean).join('\n'),
    propLines.join('\n'),
    reqLine,
    sockets ? `Sockets: ${sockets}` : '',
    itemLevel ? `Item Level: ${itemLevel}` : '',
    enchantMods.join('\n'),
    runeMods.join('\n'),
    implicitMods.join('\n'),
    mainMods.join('\n'),
    statusLines.join('\n'),
  ].filter(Boolean)

  return blocks.join('\n--------\n')
}

/**
 * World-42 Copy Item plugin installer registered on the shared trade enhancer host.
 * @param {any} doc
 * @param {any} host
 */
function installCopyItem(doc, host) {
  const win = doc.defaultView || {}
  const setTimer = typeof win.setTimeout === 'function' ? (fn, ms) => win.setTimeout(fn, ms) : null
  const clearTimer = typeof win.clearTimeout === 'function' ? (id) => win.clearTimeout(id) : null
  const timers = new WeakMap()

  function fallbackExecCopy(text) {
    try {
      const hostEl = doc.body || doc.documentElement
      if (!hostEl || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') return false
      const ta = doc.createElement('textarea')
      ta.className = 'arb-ui'
      ta.setAttribute('data-arb-copy', '1')
      ta.setAttribute('readonly', '')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.top = '-9999px'
      ta.style.left = '-9999px'
      ta.style.opacity = '0'
      hostEl.appendChild(ta)
      if (typeof ta.focus === 'function') ta.focus()
      if (typeof ta.select === 'function') ta.select()
      const ok = Boolean(doc.execCommand('copy'))
      ta.remove()
      return ok
    } catch {
      return false
    }
  }

  function writeClipboard(text) {
    const clip = win.navigator && win.navigator.clipboard
    if (clip && typeof clip.writeText === 'function') {
      return Promise.resolve()
        .then(() => clip.writeText(text))
        .then(() => true, () => fallbackExecCopy(text))
    }
    return Promise.resolve(fallbackExecCopy(text))
  }

  function flashButton(btn, ok) {
    const prev = timers.get(btn)
    if (prev && clearTimer) clearTimer(prev)
    btn.textContent = ok ? '✓ Copied' : 'Copy Failed'
    btn.classList.remove('arb-copy-btn--ok', 'arb-copy-btn--err')
    btn.classList.add(ok ? 'arb-copy-btn--ok' : 'arb-copy-btn--err')
    if (setTimer) {
      const id = setTimer(() => {
        timers.delete(btn)
        btn.textContent = 'Copy Item'
        btn.classList.remove('arb-copy-btn--ok', 'arb-copy-btn--err')
      }, 1500)
      timers.set(btn, id)
    }
  }

  function hasVisibleNativeCopy(left) {
    if (!left || typeof left.querySelector !== 'function') return false
    const btn = left.querySelector('button.copy')
    if (!btn) return false
    if (btn.classList && btn.classList.contains('hidden')) return false
    if (btn.style && btn.style.display === 'none') return false
    if (typeof win.getComputedStyle === 'function') {
      try { if (win.getComputedStyle(btn).display === 'none') return false } catch { return false }
    }
    return true
  }

  function attachButton(row, root) {
    if (!row || host.isExchangeRow(row, root)) return
    const left = typeof row.querySelector === 'function' ? row.querySelector('.left') : null
    if (!left) return
    if (!row.querySelector('.item-popup__content, .itemPopupContainer')) return
    if (hasVisibleNativeCopy(left)) {
      const stale = left.querySelector('[data-arb-copy="1"]')
      if (stale) stale.remove()
      return
    }
    if (left.querySelector('[data-arb-copy="1"]')) return

    const tag = 'button'
    const btn = doc.createElement(tag)
    btn.type = 'button'
    btn.className = 'arb-copy-btn arb-ui'
    btn.setAttribute('data-arb-copy', '1')
    btn.setAttribute('title', 'Copy item text for Path of Building 2 / Arbiter')
    btn.textContent = 'Copy Item'
    btn.addEventListener('click', (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault()
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
      const text = formatItemCardText(row)
      if (!text) { flashButton(btn, false); return }
      writeClipboard(text).then((ok) => flashButton(btn, ok)).catch(() => flashButton(btn, false))
    })
    left.appendChild(btn)
  }

  host.registerResultsPlugin((root) => {
    if (host.isExchangePage() || !root || typeof root.querySelectorAll !== 'function') return
    const rows = root.querySelectorAll('.row')
    for (let i = 0; i < rows.length; i++) attachButton(rows[i], root)
  })
}

module.exports = {
  COPYITEM_CSS,
  formatItemCardText,
  installCopyItem,
}
