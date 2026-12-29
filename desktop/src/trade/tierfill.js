// World-42 DOM plugin for built-in trade-site Stat-Filter Tier Picker and Result Tier Badges.
// Serialized into Chromium isolated world 42 by enhance.js alongside tiermath.js pure helpers.
// Zero external calls, zero extra GGG requests, zero auto-submit, zero toggles.
'use strict'
const {
  parseModRollLine,
  resolveModFamilies,
  buildTierOptions,
  classifyModRoll,
} = require('./tiermath.js')

const TIERFILL_CSS = [
  '.arb-tier-btn{',
  'display:table-cell;width:1%;white-space:nowrap;vertical-align:middle;',
  'padding:0 6px;height:28px;cursor:pointer;user-select:none;',
  'font-size:11px;font-weight:600;letter-spacing:.02em;',
  'color:#c8aa6e;background:rgba(200,170,110,0.1);',
  'border:1px solid rgba(200,170,110,0.3);border-right:0;',
  'text-align:center;',
  '}',
  '.arb-tier-btn:hover{background:rgba(200,170,110,0.2);color:#f0d699;}',
  '.arb-tier-btn[data-active="1"]{color:#f0d699;background:rgba(200,170,110,0.22);}',
  '.arb-tier-pop{',
  'position:fixed;z-index:2147483000;min-width:210px;max-width:270px;max-height:320px;overflow-y:auto;',
  'background:#141418;border:1px solid rgba(200,170,110,0.45);border-radius:4px;',
  'box-shadow:0 8px 24px rgba(0,0,0,0.75);padding:6px;font-family:inherit;color:#e5e1d8;',
  '}',
  '.arb-tier-hdr{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:2px 4px 6px;border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:4px;font-size:11px;color:#b8b0a0;}',
  '.arb-tier-mode{cursor:pointer;padding:2px 6px;border-radius:3px;font-size:10px;font-weight:600;color:#e5c988;background:rgba(200,170,110,0.14);border:1px solid rgba(200,170,110,0.35);}',
  '.arb-tier-mode:hover{background:rgba(200,170,110,0.26);}',
  '.arb-tier-sec{font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:#8c8578;padding:4px 6px 2px;}',
  '.arb-tier-opt{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:4px 6px;border:0;border-radius:3px;background:transparent;color:#e5e1d8;font-size:12px;cursor:pointer;text-align:left;}',
  '.arb-tier-opt:hover:not(:disabled){background:rgba(200,170,110,0.18);}',
  '.arb-tier-opt:disabled{opacity:0.45;cursor:not-allowed;}',
  '.arb-tier-opt-lbl{font-weight:600;color:#e5c988;}',
  '.arb-tier-opt-rng{color:#9b9486;font-size:11px;margin-left:auto;}',
  '.arb-tier-opt-min{color:#d4b982;font-size:11px;min-width:34px;text-align:right;}',
  '.arb-tier-clr{margin-top:4px;border-top:1px solid rgba(255,255,255,0.08);padding-top:4px;color:#c98080;}',
  '.arb-tier-badge{display:inline-block;margin-left:6px;padding:0 5px;border-radius:3px;font-size:10px;line-height:1.45;font-weight:600;vertical-align:middle;white-space:nowrap;pointer-events:none;}',
  '.arb-tier-ok{color:#8dd69b;background:rgba(82,179,104,0.15);border:1px solid rgba(82,179,104,0.35);}',
  '.arb-tier-warn{color:#e6bc6a;background:rgba(230,188,106,0.15);border:1px solid rgba(230,188,106,0.38);}',
  '.arb-tier-ps{color:#b8a7e8;background:rgba(155,134,219,0.15);border:1px solid rgba(155,134,219,0.35);}',
].join('')

/**
 * Self-contained world-42 plugin installing both:
 * 1. Stat-filter `≈ TIER ▾` pickers inside GGG's Stat Filters pane (never auto-clicks Search).
 * 2. Result explicit-mod tier badges sharing enhance.js's `.results` MutationObserver.
 * Reuses host.readOwnText, host.isExchangePage, host.isExchangeRow, host.isOwnMutationList, host.raf.
 * @param {any} doc
 * @param {any} host
 */
function installTierFill(doc, host) {
  let tierIndex = null
  let tierVer = 0
  let strictMode = false
  let openPopover = null
  let openAnchor = null
  let paneScheduled = false
  const statStamp = new WeakMap()
  const modStamp = new WeakMap()

  const win = doc.defaultView || {}
  const MO = win.MutationObserver

  function closePopover() {
    if (openPopover && typeof openPopover.remove === 'function') openPopover.remove()
    openPopover = null
    openAnchor = null
  }

  function setInputValue(input, nextVal) {
    const proto = win.HTMLInputElement && win.HTMLInputElement.prototype
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null
    if (desc && typeof desc.set === 'function') desc.set.call(input, String(nextVal))
    else input.value = String(nextVal)
    const Ev = win.Event
    if (typeof Ev === 'function' && typeof input.dispatchEvent === 'function') {
      input.dispatchEvent(new Ev('input', { bubbles: true }))
      input.dispatchEvent(new Ev('change', { bubbles: true }))
    }
  }

  function readTopBase() {
    if (typeof doc.querySelector !== 'function') return ''
    const tag = doc.querySelector('.search-left .multiselect__tag')
      || doc.querySelector('.search-left .multiselect__single')
    const raw = tag && tag.textContent ? tag.textContent.trim() : ''
    if (!raw || /^search items/i.test(raw)) return ''
    return raw.replace(/^~+/, '').trim()
  }

  function readItemCategory() {
    if (typeof doc.querySelectorAll !== 'function') return ''
    const scope = (typeof doc.querySelector === 'function' && doc.querySelector('.search-advanced-pane.blue')) || doc
    const rows = typeof scope.querySelectorAll === 'function' ? scope.querySelectorAll('.filter') : []
    for (let i = 0; i < rows.length; i++) {
      const title = typeof rows[i].querySelector === 'function' ? rows[i].querySelector('.filter-title') : null
      const t = title && title.textContent ? title.textContent.trim().toLowerCase() : ''
      if (t !== 'item category') continue
      const single = rows[i].querySelector('.multiselect__single')
      const val = single && single.textContent ? single.textContent.trim().replace(/^~+/, '') : ''
      return val && val.toLowerCase() !== 'any' ? val : ''
    }
    return ''
  }

  function readSearchContext() {
    return { base: readTopBase(), category: readItemCategory() }
  }

  function findMinInput(row) {
    if (typeof row.querySelectorAll !== 'function') return null
    const inputs = row.querySelectorAll('input.form-control.minmax')
    for (let i = 0; i < inputs.length; i++) {
      const ph = String(inputs[i].placeholder || inputs[i].getAttribute('placeholder') || '').trim().toLowerCase()
      if (ph === 'min') return inputs[i]
    }
    for (let i = 0; i < inputs.length; i++) {
      const ph = String(inputs[i].placeholder || inputs[i].getAttribute('placeholder') || '').trim().toLowerCase()
      if (ph !== 'weight' && ph !== 'max') return inputs[i]
    }
    return null
  }

  const NON_EXPLICIT_RE = /^(?:implicit|pseudo|enchant|crafted|fractured|desecrated|scourge|sanctum|monster|skill)\s+/i

  function extractExplicitStatText(titleEl) {
    const propEl = typeof titleEl.querySelector === 'function' ? titleEl.querySelector('.mutate-type, .filter-property') : null
    const badge = propEl ? String(propEl.textContent || '').trim().toLowerCase() : ''
    if (badge && badge !== 'explicit') return ''
    const raw = String(titleEl.textContent || '').trim()
    if (!badge && NON_EXPLICIT_RE.test(raw)) return ''
    return badge ? raw.slice(raw.toLowerCase().indexOf(badge) + badge.length).trim() : raw
  }

  function readStatRowInfo(row) {
    if (!row || typeof row.querySelector !== 'function') return null
    const titleEl = row.querySelector('.filter-title')
    const filterBody = row.querySelector('.filter-body')
    const minInput = findMinInput(row)
    if (!titleEl || !filterBody || !minInput) return null
    const statText = extractExplicitStatText(titleEl)
    return statText.includes('#') ? { statText, minInput, filterBody } : null
  }

  function isStrictApplied(opt) {
    return Boolean(strictMode && opt.strict != null && opt.strict !== opt.min)
  }

  function appendOptionRow(pop, opt, minInput, btn) {
    const strictBlocked = strictMode && opt.strict === null
    const val = strictMode && opt.strict != null ? opt.strict : opt.min
    const strictTag = isStrictApplied(opt)
    const rowBtn = doc.createElement('button')
    rowBtn.className = 'arb-tier-opt arb-ui'
    rowBtn.setAttribute('type', 'button')
    rowBtn.setAttribute('data-arb-tier', '1')
    rowBtn.setAttribute('data-arb-tier-opt', '1')
    if (strictBlocked) rowBtn.setAttribute('disabled', 'disabled')
    const lbl = doc.createElement('span')
    lbl.className = 'arb-tier-opt-lbl'
    lbl.textContent = strictTag ? `${opt.label}+` : opt.label
    const rng = doc.createElement('span')
    rng.className = 'arb-tier-opt-rng'
    rng.textContent = opt.range
    const mv = doc.createElement('span')
    mv.className = 'arb-tier-opt-min'
    mv.textContent = strictBlocked ? 'overlap' : `≥ ${val}`
    rowBtn.appendChild(lbl)
    rowBtn.appendChild(rng)
    rowBtn.appendChild(mv)
    rowBtn.addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
      if (strictBlocked) return
      setInputValue(minInput, val)
      btn.textContent = `${strictTag ? `${opt.label}+` : `≈ ${opt.label}`} ▾`
      btn.setAttribute('data-active', '1')
      closePopover()
    })
    pop.appendChild(rowBtn)
  }

  function appendSection(pop, heading, list, minInput, btn) {
    if (!list || !list.length) return
    if (heading) {
      const sec = doc.createElement('div')
      sec.className = 'arb-tier-sec'
      sec.textContent = heading
      pop.appendChild(sec)
    }
    for (let i = 0; i < list.length; i++) appendOptionRow(pop, list[i], minInput, btn)
  }

  function positionPopover(pop, btn) {
    const rect = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : { left: 80, top: 80, bottom: 104 }
    const vw = win.innerWidth || 1280
    const vh = win.innerHeight || 900
    const pw = pop.offsetWidth || 270
    const ph = pop.offsetHeight || 260
    const left = Math.max(8, Math.min(rect.left, vw - pw - 8))
    const belowTop = rect.bottom + 4
    const top = belowTop + ph <= vh - 8 ? belowTop : Math.max(8, Math.min(rect.top - ph - 4, vh - ph - 8))
    pop.style.left = `${left}px`
    pop.style.top = `${top}px`
  }

  function renderPopover(btn, minInput, model) {
    closePopover()
    const pop = doc.createElement('div')
    pop.className = 'arb-tier-pop arb-ui'
    pop.setAttribute('data-arb-tier', '1')
    pop.setAttribute('data-arb-tier-pop', '1')

    const hdr = doc.createElement('div')
    hdr.className = 'arb-tier-hdr'
    const title = doc.createElement('span')
    title.textContent = model.kind === 'percentiles' ? 'Roll Quality' : 'Min Tier'
    hdr.appendChild(title)
    if (model.hasStrictDiff) {
      const modeBtn = doc.createElement('button')
      modeBtn.className = 'arb-tier-mode arb-ui'
      modeBtn.setAttribute('type', 'button')
      modeBtn.setAttribute('data-arb-tier', '1')
      modeBtn.setAttribute('data-arb-tier-mode', '1')
      modeBtn.textContent = strictMode ? 'Strict' : 'Inclusive'
      modeBtn.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
        strictMode = !strictMode
        renderPopover(btn, minInput, model)
      })
      hdr.appendChild(modeBtn)
    }
    pop.appendChild(hdr)

    if (model.kind === 'dual') {
      appendSection(pop, 'Combined (Prefix + Suffix)', model.combined, minInput, btn)
      appendSection(pop, 'Prefix', model.prefix, minInput, btn)
      appendSection(pop, 'Suffix', model.suffix, minInput, btn)
    } else {
      appendSection(pop, '', model.options, minInput, btn)
    }

    if (minInput.value) {
      const clr = doc.createElement('button')
      clr.className = 'arb-tier-opt arb-tier-clr arb-ui'
      clr.setAttribute('type', 'button')
      clr.setAttribute('data-arb-tier', '1')
      clr.setAttribute('data-arb-tier-clear', '1')
      clr.textContent = 'Clear MIN'
      clr.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
        setInputValue(minInput, '')
        btn.textContent = '≈ TIER ▾'
        btn.setAttribute('data-active', '0')
        closePopover()
      })
      pop.appendChild(clr)
    }

    ;(doc.body || doc.documentElement).appendChild(pop)
    positionPopover(pop, btn)
    openPopover = pop
    openAnchor = btn
  }

  function removeBtn(existing) {
    if (!existing) return
    if (openAnchor === existing) closePopover()
    if (typeof existing.remove === 'function') existing.remove()
  }

  function toggleRowPopover(row, btn) {
    if (openAnchor === btn && openPopover) { closePopover(); return }
    const fresh = readStatRowInfo(row)
    if (!fresh || !tierIndex) return
    const fams = resolveModFamilies(tierIndex, fresh.statText, readSearchContext())
    const model = fams ? buildTierOptions(fams) : null
    if (model) renderPopover(btn, fresh.minInput, model)
  }

  function syncStatRow(row, ctx) {
    const info = readStatRowInfo(row)
    const existing = row && typeof row.querySelector === 'function' ? row.querySelector('[data-arb-tier-btn]') : null
    if (!info || !tierIndex) {
      removeBtn(existing)
      statStamp.delete(row)
      return
    }
    const sig = `${tierVer}|${ctx.base}|${ctx.category}|${info.statText}`
    if (existing && statStamp.get(row) === sig) {
      if (!info.minInput.value && existing.getAttribute('data-active') === '1') {
        existing.textContent = '≈ TIER ▾'
        existing.setAttribute('data-active', '0')
      }
      return
    }
    const fams = resolveModFamilies(tierIndex, info.statText, ctx)
    if (!fams || !buildTierOptions(fams)) {
      removeBtn(existing)
      statStamp.set(row, sig)
      return
    }
    if (existing) {
      existing.textContent = '≈ TIER ▾'
      existing.setAttribute('data-active', '0')
      statStamp.set(row, sig)
      return
    }
    const btn = doc.createElement('span')
    btn.className = 'arb-tier-btn arb-ui'
    btn.setAttribute('role', 'button')
    btn.setAttribute('tabindex', '0')
    btn.setAttribute('data-arb-tier', '1')
    btn.setAttribute('data-arb-tier-btn', '1')
    btn.textContent = '≈ TIER ▾'
    const activate = (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
      toggleRowPopover(row, btn)
    }
    btn.addEventListener('click', activate)
    btn.addEventListener('keydown', (e) => {
      if (e && (e.key === 'Enter' || e.key === ' ')) {
        if (typeof e.preventDefault === 'function') e.preventDefault()
        activate(e)
      }
    })
    const parent = info.minInput.parentNode || info.filterBody
    if (typeof parent.insertBefore === 'function') parent.insertBefore(btn, info.minInput)
    statStamp.set(row, sig)
  }

  function scanStatFilters() {
    paneScheduled = false
    if (!tierIndex || host.isExchangePage() || typeof doc.querySelector !== 'function') return
    const pane = doc.querySelector('.search-advanced-pane.brown')
    if (!pane || typeof pane.querySelectorAll !== 'function') return
    const ctx = readSearchContext()
    const rows = pane.querySelectorAll('.filter.full-span')
    for (let i = 0; i < rows.length; i++) syncStatRow(rows[i], ctx)
  }

  function schedulePaneScan() {
    if (paneScheduled || host.isExchangePage()) return
    paneScheduled = true
    host.raf(scanStatFilters)
  }

  function skipModChild(n, hasTextHost) {
    if (!n) return true
    if (n.nodeType !== 1) return false
    if (typeof n.hasAttribute === 'function' && n.hasAttribute('data-arb-tier')) return true
    const cl = n.classList
    if (!cl) return false
    return cl.contains('d') || (!hasTextHost && cl.contains('lc') && !cl.contains('s'))
  }

  // On live pathofexile2.com/trade, .explicitMod wraps text in <span class="lc s"> alongside
  // <span class="lc l">P1</span> and <span class="lc r">Life</span>, with optional nested .d ranges.
  function readExplicitModText(modEl) {
    const textHost = typeof modEl.querySelector === 'function' ? modEl.querySelector('.lc.s') : null
    const target = textHost || modEl
    const nodes = target.childNodes || target.children || []
    if (!nodes.length) return String(target.textContent || '').trim()
    const parts = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (skipModChild(n, Boolean(textHost))) continue
      const t = n.nodeType === 3 ? (n.nodeValue ?? n.textContent) : n.textContent
      if (t) parts.push(String(t))
    }
    return parts.join(' ').trim()
  }

  function applyResultBadge(modEl, cls) {
    const existing = typeof modEl.querySelector === 'function' ? modEl.querySelector('[data-arb-tier-badge]') : null
    if (!cls) {
      if (existing && typeof existing.remove === 'function') existing.remove()
      return
    }
    if (existing && existing.getAttribute('data-arb-key') === cls.label) return
    const badge = existing || doc.createElement('span')
    const tone = cls.combined ? 'arb-tier-ps' : cls.overlap ? 'arb-tier-warn' : 'arb-tier-ok'
    badge.className = `arb-tier-badge ${tone} arb-ui`
    badge.setAttribute('data-arb-tier', '1')
    badge.setAttribute('data-arb-tier-badge', '1')
    badge.setAttribute('data-arb-key', cls.label)
    badge.textContent = cls.label
    if (!existing) modEl.appendChild(badge)
  }

  function isUniqueRow(row) {
    return Boolean(typeof row.querySelector === 'function'
      && (row.querySelector('.item-popup--unique') || row.querySelector('.uniquePopup') || row.querySelector('.uniqueName')))
  }

  function clearRowBadges(row) {
    if (typeof row.querySelectorAll !== 'function') return
    const badges = row.querySelectorAll('[data-arb-tier-badge]')
    for (let i = 0; i < badges.length; i++) {
      if (typeof badges[i].remove === 'function') badges[i].remove()
    }
  }

  function readRowBase(row) {
    if (typeof row.querySelectorAll === 'function') {
      const lines = row.querySelectorAll('.item-popup__header-line')
      if (lines && lines.length) {
        const last = lines[lines.length - 1]
        if (last && last.textContent) return last.textContent.trim()
      }
    }
    if (typeof row.querySelector !== 'function') return ''
    const el = row.querySelector('.itemName.typeLine') || row.querySelector('.typeLine')
    return el && el.textContent ? el.textContent.trim() : ''
  }

  function readModAffixTag(modEl) {
    if (!modEl || typeof modEl.querySelector !== 'function') return null
    const tagEl = modEl.querySelector('.lc.l')
    if (!tagEl || !tagEl.textContent) return null
    const raw = String(tagEl.textContent).replace(/\[[^\]]*\]/g, '').trim()
    if (raw.includes('+')) return null
    const m = raw.match(/^([PS])(\d+)\b/)
    return m ? { tag: `${m[1]}${m[2]}`, side: m[1].toLowerCase(), tier: Number(m[2]) } : null
  }

  function classifyExplicitModEl(modEl, base, fallbackCategory) {
    const ownText = readExplicitModText(modEl)
    const tagInfo = readModAffixTag(modEl)
    const sig = `${tierVer}|${base}|${fallbackCategory}|${tagInfo ? tagInfo.tag : ''}|${ownText}`
    if (modStamp.get(modEl) === sig) return
    const { tmpl, roll } = parseModRollLine(ownText)
    let fams = tmpl ? resolveModFamilies(tierIndex, tmpl, { base, category: fallbackCategory }) : null
    if (fams && tagInfo) fams = fams.filter((f) => f && f.side === tagInfo.side)
    let cls = fams && fams.length && roll != null ? classifyModRoll(roll, fams) : null
    // When GGG prints a single-affix tier (e.g. S1 on a hybrid Mana Regen + Light Radius line) that
    // contradicts a non-overlapping standalone tier (T5), omit the misleading standalone badge.
    if (cls && !cls.combined && !cls.overlap && tagInfo && cls.tier !== tagInfo.tier) cls = null
    applyResultBadge(modEl, cls)
    modStamp.set(modEl, sig)
  }

  function scanResultRow(row, root, fallbackCategory) {
    if (!tierIndex || host.isExchangeRow(row, root)) return
    if (isUniqueRow(row)) { clearRowBadges(row); return }
    const base = readRowBase(row)
    if (!base && !fallbackCategory) return
    const modEls = typeof row.querySelectorAll === 'function' ? row.querySelectorAll('.explicitMod, .item-mod--explicit') : []
    for (let i = 0; i < modEls.length; i++) classifyExplicitModEl(modEls[i], base, fallbackCategory)
  }

  host.registerResultsPlugin((root) => {
    if (!tierIndex || host.isExchangePage() || !root || typeof root.querySelectorAll !== 'function') return
    const fallbackCategory = readItemCategory()
    const rows = root.querySelectorAll('.row')
    for (let i = 0; i < rows.length; i++) scanResultRow(rows[i], root, fallbackCategory)
  })

  host.updateTiers = (index) => {
    if (!index || typeof index !== 'object' || !index.pools) return false
    tierIndex = index
    tierVer += 1
    schedulePaneScan()
    host.scheduleScan()
    return true
  }

  function isInResults(node) {
    return Boolean(node && typeof node.closest === 'function' && node.closest('.results, .resultset'))
  }

  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('click', (e) => {
      if (!openPopover) return
      const t = e && e.target
      if (t && ((typeof t.hasAttribute === 'function' && t.hasAttribute('data-arb-tier')) || openPopover.contains(t) || (openAnchor && openAnchor.contains(t)))) return
      closePopover()
    }, true)
    doc.addEventListener('keydown', (e) => {
      if (e && e.key === 'Escape' && openPopover) closePopover()
    })
    doc.addEventListener('scroll', (e) => {
      if (!openPopover) return
      const t = e && e.target
      if (t && openPopover.contains(t)) return
      closePopover()
    }, true)
  }
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('resize', () => { if (openPopover) closePopover() })
  }

  if (typeof MO === 'function') {
    const body = doc.body || doc.documentElement
    if (body) {
      const paneObs = new MO((records) => {
        if (host.isExchangePage() || host.isOwnMutationList(records)) return
        for (let i = 0; i < records.length; i++) {
          if (!isInResults(records[i].target)) { schedulePaneScan(); return }
        }
      })
      paneObs.observe(body, { childList: true, subtree: true })
    }
  }
}

module.exports = { TIERFILL_CSS, installTierFill }
