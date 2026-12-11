// WCAG 2.2 AA contrast regressions for the Divinity light theme (and all presets / derived light themes):
//   1. Hold `.conf-lo` warning badge on `--bg` and `--panel`
//   2. Inflation chart `<Legend>` label text (using `--ink-2` instead of unthemed dark-only SERIES hexes)
//   3. Board pulse-strip `.pulse-group.holds` & `.pulse-group.movers` `.pulse-group-label` on `.pulse-group`
// Run:  node --test frontend/test/divinity-contrast.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const css = readFileSync(join(SRC, 'styles.css'), 'utf8')
const inflJsx = readFileSync(join(SRC, 'components', 'InflationView.jsx'), 'utf8')

const { isNeverThemed, parseThemeBlocks, presetTables } = await import('../src/lib/themeCss.js')
const { contrast, deltaE, hexToRgb, mix, normHex, rgbToHex } = await import('../src/lib/color.js')
const { blendHex, derive, isLightTheme, primariesOf } = await import('../src/lib/themeDerive.js')
const { series: SERIES } = await import('../src/theme.js')

const { root } = parseThemeBlocks(css)
const { tables } = presetTables(css)
const cssRules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, rawSel, body]) => ({ sels: rawSel.split(',').map(s => s.replace(/\s+/g, ' ').trim()), body }))

// Full token lookup for a preset table (themed tokens + unthemed :root tokens like --afk).
const fullTokens = (table) => ({ ...Object.fromEntries(root), ...table })

// Extract the last matching declaration value for a CSS selector + property.
// Supports exact selector or comma-separated selector lists in styles.css,
// resolving `:root[data-theme="<themeId>"]` and (when `isLight`) `:root[data-light="1"]`.
function cssDecl(selector, prop, themeId = null, isLight = false) {
  let baseVal = null
  let lightVal = null
  let themeVal = null
  const want = selector.replace(/\s+/g, ' ').trim()
  const wantLight = isLight ? `:root[data-light="1"] ${want}` : null
  const wantTheme = themeId ? `:root[data-theme="${themeId}"] ${want}` : null
  const propRe = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i')
  for (const { sels, body } of cssRules) {
    const propMatch = body.match(propRe)
    if (!propMatch) continue
    const val = propMatch[1].trim()
    if (sels.includes(want)) baseVal = val
    if (wantLight && sels.includes(wantLight)) lightVal = val
    if (wantTheme && sels.includes(wantTheme)) themeVal = val
  }
  return themeVal ?? lightVal ?? baseVal
}

// Split a CSS function argument list on top-level commas (preserving nested var(..., fallback)).
function splitTopLevel(str) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '(') depth++
    else if (str[i] === ')') depth--
    else if (str[i] === ',' && depth === 0) {
      out.push(str.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(str.slice(start).trim())
  return out
}

// Split a color-mix stop like `var(--mod-desecrated) var(--rarity-mix, 100%)` on its top-level space.
function splitColorStop(stop) {
  let depth = 0
  let splitAt = -1
  for (let i = 0; i < stop.length; i++) {
    if (stop[i] === '(') depth++
    else if (stop[i] === ')') depth--
    else if (/\s/.test(stop[i]) && depth === 0) {
      splitAt = i
      break
    }
  }
  assert.ok(splitAt > 0, `unsupported color-mix stop: ${stop}`)
  return [stop.slice(0, splitAt).trim(), stop.slice(splitAt).trim()]
}

// Read theme-scoped custom properties declared on `html[data-theme="..."]` / `html[data-light="1"]` (e.g. --rarity-mix).
function htmlThemeProp(prop, themeId = null, isLight = false) {
  let lightVal = null
  let themeVal = null
  const wantLight = isLight ? 'html[data-light="1"]' : null
  const wantTheme = themeId ? `html[data-theme="${themeId}"]` : null
  const propRe = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i')
  for (const { sels, body } of cssRules) {
    const m = body.match(propRe)
    if (!m) continue
    const val = m[1].trim()
    if (wantLight && sels.includes(wantLight)) lightVal = val
    if (wantTheme && sels.includes(wantTheme)) themeVal = val
  }
  return themeVal ?? lightVal
}

// Resolve a CSS percentage literal or `var(--tok, 100%)` expression to a 0..1 fraction.
function resolvePct(expr, tokens) {
  let raw = expr.trim()
  const v = raw.match(/^var\(\s*(--[a-z0-9-]+)(?:,([^)]+))?\)$/i)
  if (v) raw = (tokens[v[1]] ?? v[2] ?? '').trim()
  assert.ok(/^\d+(?:\.\d+)?%$/.test(raw), `unsupported color-mix percentage: ${expr}`)
  return Number(raw.slice(0, -1)) / 100
}

// Resolve a CSS color expression (var(--x), #hex, rgba(...), color-mix(in srgb|oklab, ...))
// to a concrete #rrggbb color, compositing any translucency over `underHex`.
function resolveColor(expr, tokens, underHex = null) {
  if (!expr) throw new Error('missing CSS color expression')
  const s = expr.trim()
  if (s === 'transparent') {
    if (!underHex) throw new Error('transparent requires underHex')
    return normHex(underHex)
  }
  const v = s.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/i)
  if (v) {
    const raw = tokens[v[1]]
    assert.ok(raw, `unknown CSS token ${v[1]}`)
    return resolveColor(raw, tokens, underHex)
  }
  if (/^#[0-9a-f]{3,6}$/i.test(s)) return normHex(s)

  const rgbaVar = s.match(/^rgba\(\s*var\(\s*(--[a-z0-9-]+)\s*\)\s*,\s*([0-9.]+)\s*\)$/i)
  if (rgbaVar) {
    const trip = tokens[rgbaVar[1]]
    assert.ok(trip, `unknown triplet token ${rgbaVar[1]}`)
    const fg = rgbToHex(trip.split(',').map(Number))
    return blendHex(fg, underHex, Number(rgbaVar[2]))
  }
  const rgbaLit = s.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/i)
  if (rgbaLit) {
    const fg = rgbToHex([Number(rgbaLit[1]), Number(rgbaLit[2]), Number(rgbaLit[3])])
    return blendHex(fg, underHex, Number(rgbaLit[4]))
  }
  if (/^color-mix\(/i.test(s) && s.endsWith(')')) {
    const parts = splitTopLevel(s.slice(s.indexOf('(') + 1, -1))
    const spaceMatch = parts[0]?.match(/^in\s+(srgb|oklab)$/i)
    assert.ok(parts.length === 3 && spaceMatch, `unsupported color-mix: ${expr}`)
    const [aExpr, pctExpr] = splitColorStop(parts[1])
    const p = resolvePct(pctExpr, tokens)
    const a = resolveColor(aExpr, tokens, underHex)
    const b = resolveColor(parts[2], tokens, underHex)
    return spaceMatch[1].toLowerCase() === 'oklab' ? mix(b, a, p) : blendHex(a, b, p)
  }
  throw new Error(`unsupported CSS color expression: ${expr}`)
}

const derivedDivinity = derive(primariesOf(tables.divinity))
const ALL_THEMES = [
  ...Object.entries(tables).map(([id, table]) => ({ id, table, isLight: isLightTheme(table) })),
  { id: 'divinity-derived', table: derivedDivinity, isLight: isLightTheme(derivedDivinity) },
]

test('Hold .conf-hi, .conf-mid, and .conf-lo badges meet WCAG AA (>= 4.5:1) across all themes without borrowing --recipe/--loss or shifting dark themes', () => {
  for (const cls of ['.conf-hi', '.conf-mid', '.conf-lo']) {
    const rawBg = cssDecl(cls, 'background', 'divinity', true)
    const rawFg = cssDecl(cls, 'color', 'divinity', true)
    assert.ok(rawBg && rawFg, `${cls} must declare background and color`)
    if (cls === '.conf-lo') {
      const baseBg = cssDecl(cls, 'background')
      const baseFg = cssDecl(cls, 'color')
      const combined = `${baseBg} ${baseFg} ${rawBg} ${rawFg}`
      assert.doesNotMatch(combined, /--loss/, 'low confidence is caution, not red (--loss)')
      assert.doesNotMatch(combined, /--recipe/, 'low confidence must not borrow the --recipe provenance token (styleguide §4)')
    }

    for (const { id, table, isLight } of ALL_THEMES) {
      const tok = fullTokens(table)
      const bgExpr = cssDecl(cls, 'background', id, isLight)
      const fgExpr = cssDecl(cls, 'color', id, isLight)
      for (const surface of isLight ? ['--bg', '--panel'] : ['--bg']) {
        const badgeBg = resolveColor(bgExpr, tok, tok[surface])
        const badgeFg = resolveColor(fgExpr, tok, badgeBg)
        const ratio = contrast(badgeFg, badgeBg)
        assert.ok(
          ratio >= 4.5,
          `${id} ${cls} on ${surface} (${tok[surface]} → tinted ${badgeBg}): fg ${badgeFg} is ${ratio.toFixed(2)}:1, needs >= 4.5:1`,
        )
      }
    }
  }

  // Divinity .conf-mid and .conf-lo text colors remain visually distinct (RGB Euclidean distance >= 30)
  const divTok = fullTokens(tables.divinity)
  const midFg = resolveColor(cssDecl('.conf-mid', 'color', 'divinity', true), divTok, divTok['--bg'])
  const loFg = resolveColor(cssDecl('.conf-lo', 'color', 'divinity', true), divTok, divTok['--bg'])
  const [mr, mg, mb] = hexToRgb(midFg)
  const [lr, lg, lb] = hexToRgb(loFg)
  const dist = Math.hypot(mr - lr, mg - lg, mb - lb)
  assert.ok(
    dist >= 30,
    `Divinity .conf-mid (${midFg}) vs .conf-lo (${loFg}) RGB distance is ${dist.toFixed(1)}, needs >= 30`,
  )

  // Dark themes stay un-blended on their exact pre-change base rules
  for (const { id, isLight } of ALL_THEMES) {
    if (isLight) continue
    assert.equal(cssDecl('.conf-mid', 'color', id, false), 'var(--gold)', `${id} .conf-mid color must remain var(--gold)`)
    assert.equal(cssDecl('.conf-lo', 'color', id, false), 'var(--afk)', `${id} .conf-lo color must remain var(--afk)`)
    assert.equal(cssDecl('.pulse-group.holds .pulse-group-label', 'color', id, false), 'var(--gold-2)', `${id} holds label must remain var(--gold-2)`)
    assert.equal(cssDecl('.pulse-group.movers .pulse-group-label', 'color', id, false), 'var(--live)', `${id} movers label must remain var(--live)`)
  }
})

test('Board card title .pt-name truncates inner .cur-name with ellipsis and CardDetail modal fits 847px viewports', () => {
  assert.equal(cssDecl('.pt-name', 'min-width'), '0')
  assert.equal(cssDecl('.pt-name .cur', 'max-width'), '100%')
  assert.equal(cssDecl('.pt-name .cur', 'min-width'), '0')
  assert.equal(cssDecl('.pt-name .cur', 'overflow'), 'hidden')
  assert.equal(cssDecl('.pt-name .cur-name', 'overflow'), 'hidden')
  assert.equal(cssDecl('.pt-name .cur-name', 'text-overflow'), 'ellipsis')
  assert.equal(cssDecl('.pt-name .cur-name', 'white-space'), 'nowrap')

  assert.equal(cssDecl('.detail-backdrop', 'padding'), '16px')
  assert.equal(cssDecl('.card-detail', 'max-height'), '92vh')
})

test('Inflation chart <Legend> labels use var(--ink-2) (>= 4.5:1 on Divinity --panel) while preserving series strokes', () => {
  const legends = [...inflJsx.matchAll(/<Legend\b[^>]*>/g)].map(m => m[0])
  assert.ok(legends.length >= 2, 'expected legends in both InflationView and LeagueAgeChart')

  // Check each <Legend> explicitly sets a neutral ink label color instead of Recharts' series hex default.
  // Recharts defaults legend text to entry.color (SERIES[i]), which is 2.47–2.83:1 on Divinity --panel (#f7e9cf).
  const hasLegendLabelConst = /const\s+LEGEND_LABEL\s*=\s*\{\s*color:\s*color\.ink2\s*\}/.test(inflJsx)

  for (const tag of legends) {
    const usesInk2 = (hasLegendLabelConst && /labelStyle=\{LEGEND_LABEL\}/.test(tag))
      || /labelStyle=\{\{\s*color:\s*color\.ink2\s*\}\}/.test(tag)
    const resolvedExpr = usesInk2 ? 'var(--ink-2)' : null

    for (const { id, table, isLight } of ALL_THEMES) {
      const tok = fullTokens(table)
      const surfaces = isLight ? ['--panel', '--panel-hi'] : ['--panel']
      for (const surface of surfaces) {
        if (!resolvedExpr) {
          const worstSeries = SERIES.reduce((m, hex) => Math.min(m, contrast(hex, tok[surface])), Infinity)
          assert.ok(
            worstSeries >= 4.5,
            `${id} ${tag}: unstyled Recharts <Legend> falls back to SERIES hexes (min ${worstSeries.toFixed(2)}:1 on ${surface} ${tok[surface]}), needs >= 4.5:1 via var(--ink-2)`,
          )
        } else {
          const fg = resolveColor(resolvedExpr, tok, tok[surface])
          const ratio = contrast(fg, tok[surface])
          assert.ok(
            ratio >= 4.5,
            `${id} <Legend> label (${fg}) on ${surface} (${tok[surface]}) is ${ratio.toFixed(2)}:1, needs >= 4.5:1`,
          )
        }
      }
    }
  }

  // Colored line/icon swatches remain intact via SERIES / colorOf
  assert.match(inflJsx, /stroke=\{SERIES\[i % SERIES\.length\]\}/)
  assert.match(inflJsx, /stroke=\{colorOf\(k\.id\)\}/)
})

test('Board pulse-strip Hold and Movers labels meet WCAG AA (>= 4.5:1) on Divinity .pulse-group (#e3ceaf) and all presets', () => {
  for (const { id, table, isLight } of ALL_THEMES) {
    const tok = fullTokens(table)
    const pgBgExpr = cssDecl('.pulse-group', 'background-color', id, isLight)
      || cssDecl('.pulse-group', 'background', id, isLight)
    const pgBg = resolveColor(pgBgExpr, tok, tok['--bg'])
    if (id === 'divinity') {
      assert.equal(pgBg, '#e3ceaf', 'Divinity .pulse-group composites rgba(0,0,0,.05) over #efd9b8 to #e3ceaf')
    }

    for (const group of ['holds', 'movers']) {
      const fgExpr = cssDecl(`.pulse-group.${group} .pulse-group-label`, 'color', id, isLight)
      assert.ok(fgExpr, `missing color rule for .pulse-group.${group} .pulse-group-label`)
      const fg = resolveColor(fgExpr, tok, pgBg)
      const ratio = contrast(fg, pgBg)
      assert.ok(
        ratio >= 4.5,
        `${id} .pulse-group.${group} .pulse-group-label (${fg}) on .pulse-group (${pgBg}) is ${ratio.toFixed(2)}:1, needs >= 4.5:1`,
      )
    }
  }
})

test('ItemCard .ic-desecrated and .ic-mutated use dedicated never-themed --mod-* tokens, meet WCAG AA (>= 4.5:1) on all presets, and stay distinct from --ink on Azmeri', () => {
  const desDecl = cssDecl('.ic-desecrated .ic-line', 'color')
  const mutDecl = cssDecl('.ic-mutated .ic-line', 'color')
  assert.ok(desDecl && mutDecl, '.ic-desecrated .ic-line and .ic-mutated .ic-line must declare color')

  // Provenance guard: item-card mod groups must not borrow unrelated P&L (--gain) or digest (--digest) tokens.
  assert.doesNotMatch(desDecl, /--gain/, '.ic-desecrated must not borrow --gain (styleguide §4)')
  assert.doesNotMatch(mutDecl, /--digest/, '.ic-mutated must not borrow --digest (styleguide §4)')
  assert.match(desDecl, /--mod-desecrated/, '.ic-desecrated must reference dedicated --mod-desecrated token')
  assert.match(mutDecl, /--mod-mutated/, '.ic-mutated must reference dedicated --mod-mutated token')
  assert.match(desDecl, /--rarity-mix/, '.ic-desecrated must blend with --rarity-mix like .ic-explicit')
  assert.match(mutDecl, /--rarity-mix/, '.ic-mutated must blend with --rarity-mix like .ic-explicit')

  // Dedicated --mod-* tokens are game-semantic and never overwritten by presets / ThemeBuilder.
  assert.equal(isNeverThemed('--mod-desecrated'), true, '--mod-desecrated must be never-themed')
  assert.equal(isNeverThemed('--mod-mutated'), true, '--mod-mutated must be never-themed')
  assert.ok(root.has('--mod-desecrated'), ':root must declare --mod-desecrated')
  assert.ok(root.has('--mod-mutated'), ':root must declare --mod-mutated')

  for (const { id, table, isLight } of ALL_THEMES) {
    const rarityMix = htmlThemeProp('--rarity-mix', id, isLight)
    const tok = { ...fullTokens(table), ...(rarityMix ? { '--rarity-mix': rarityMix } : {}) }
    for (const [sel, decl] of [['.ic-desecrated .ic-line', desDecl], ['.ic-mutated .ic-line', mutDecl]]) {
      const fg = resolveColor(decl, tok, tok['--panel'])
      const ratio = contrast(fg, tok['--panel'])
      assert.ok(
        ratio >= 4.5,
        `${id} ${sel} (${fg}) on --panel (${tok['--panel']}) is ${ratio.toFixed(2)}:1, needs >= 4.5:1`,
      )
      if (id === 'azmeri') {
        const ink = normHex(tok['--ink'])
        const [fr, fgC, fb] = hexToRgb(fg)
        const [ir, ig, ib] = hexToRgb(ink)
        const rgbDist = Math.hypot(fr - ir, fgC - ig, fb - ib)
        const de = deltaE(fg, ink)
        assert.ok(
          rgbDist >= 30 && de >= 0.05,
          `azmeri ${sel} (${fg}) must remain visually distinct from --ink (${ink}): rgbDist=${rgbDist.toFixed(1)}, dE=${de.toFixed(3)}`,
        )
      }
    }
  }
})
