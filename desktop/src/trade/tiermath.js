// Pure tier threshold math, category/base pool resolution, rolled-mod tier classification, and
// local-backend /api/mods/tiers feed for built-in trade-site tier picker and result tier badges.
// All pure helpers are self-contained so enhance.js can serialize them into Chromium world 42.
'use strict'
const { ignored } = require('../ignored.js')
const { backendFetch } = require('../local-backend.js')
const { lazyAsync } = require('./lazy.js')

const TIER_FETCH_TIMEOUT_MS = 5_000
const TIER_RETRY_BACKOFF_MS = 10_000
const FORBIDDEN_TIER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Normalize a trade stat filter title or mod template into the canonical mod_pools lookup key.
 * Strips leading "Explicit " badge, scope qualifiers like "(Local)" / "(Global)" / "(Jewel)" /
 * "(Charm)" / "(Flask)", and '+' before '#' anywhere in the line. Self-contained for world 42.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeModKey(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^explicit\s+/i, '')
    .replace(/\s*\((?:local|global|jewel|charm|flask)\)$/i, '')
    .replace(/\+(?=#)/g, '')
    .toLowerCase()
}

/**
 * Extract normalized mod template and numeric rolls from a rendered explicit item mod line.
 * Only averages 2-number lines when the template is a "# to #" range. Self-contained for world 42.
 * @param {unknown} raw
 * @returns {{ tmpl: string, roll: number | null }}
 */
function parseModRollLine(raw) {
  const cleaned = String(raw || '')
    .replace(/\[([^\]|]*)\|([^\]]*)\]/g, '$2')
    .replace(/\[([^\]]*)\]/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return { tmpl: '', roll: null }
  /** @type {number[]} */
  const nums = []
  const tmpl = cleaned
    .replace(/[+-]?\d+(?:\.\d+)?/g, (m) => {
      nums.push(Number(m))
      return '#'
    })
    .toLowerCase()
  const isRange = tmpl.includes('# to #')
  const roll = nums.length === 1
    ? nums[0]
    : (nums.length === 2 && isRange ? (nums[0] + nums[1]) / 2 : null)
  return { tmpl, roll: Number.isFinite(roll) ? roll : null }
}

/**
 * Round a tier threshold cleanly (integers stay integers, floats keep up to 2 decimals).
 * Self-contained for world-42 serialization.
 * @param {number} n
 * @returns {number}
 */
function cleanTierNum(n) {
  const r = Math.round(n * 100) / 100
  return Object.is(r, -0) ? 0 : r
}

/**
 * Compute trade-site floor and ceiling values for a compact tier tuple:
 * - [tier, loMin, loMax] -> { floor: loMin, ceil: loMax, isRange: false }
 * - [tier, loMin, loMax, hiMin, hiMax] -> { floor: (loMin+hiMin)/2, ceil: (loMax+hiMax)/2, isRange: true }
 * Self-contained for world-42 serialization.
 * @param {number[]} tuple
 * @returns {{ floor: number, ceil: number, isRange: boolean }}
 */
function tierBounds(tuple) {
  if (tuple.length >= 5) {
    const lo = Math.min(tuple[1], tuple[2]) + Math.min(tuple[3], tuple[4])
    const hi = Math.max(tuple[1], tuple[2]) + Math.max(tuple[3], tuple[4])
    return { floor: cleanTierNum(lo / 2), ceil: cleanTierNum(hi / 2), isRange: true }
  }
  const lo = Math.min(tuple[1], tuple[2])
  const hi = Math.max(tuple[1], tuple[2])
  return { floor: cleanTierNum(lo), ceil: cleanTierNum(hi), isRange: false }
}

/**
 * Format a compact range string for popover display (always low–high).
 * Self-contained for world-42 serialization.
 * @param {number[]} tuple
 * @returns {string}
 */
function formatTierTupleRange(tuple) {
  const fmtPair = (a, b) => {
    const lo = Math.min(a, b)
    const hi = Math.max(a, b)
    return lo === hi ? String(lo) : `${lo}–${hi}`
  }
  if (tuple.length >= 5) return `${fmtPair(tuple[1], tuple[2])} to ${fmtPair(tuple[3], tuple[4])}`
  return fmtPair(tuple[1], tuple[2])
}

/**
 * Determine the smallest increment step for strict thresholds based on tuple precision.
 * Self-contained for world-42 serialization.
 * @param {number[][]} sorted
 * @param {boolean} isRange
 * @returns {number}
 */
function tierStepFor(sorted, isRange) {
  if (isRange) return 0.5
  let maxDecimals = 0
  for (let i = 0; i < sorted.length; i++) {
    for (let j = 1; j < sorted[i].length; j++) {
      const s = String(sorted[i][j])
      const dot = s.indexOf('.')
      if (dot >= 0) maxDecimals = Math.max(maxDecimals, s.length - dot - 1)
    }
  }
  return maxDecimals >= 2 ? 0.01 : maxDecimals === 1 ? 0.1 : 1
}

/**
 * Build inclusive + strict tier rows for one family's tiers array (best tier first).
 * Compares against the maximum ceiling of ALL worse tiers j > i. Skips negative-only families
 * where higher-is-better MIN filters do not apply. Self-contained for world-42 serialization.
 * @param {number[][]} tiers
 * @param {string} [prefix]
 * @returns {{ options: Array<{ label: string, tier: number, min: number, strict: number | null, range: string }>, hasStrictDiff: boolean } | null}
 */
function buildSingleFamilyOptions(tiers, prefix = '') {
  const sorted = [...tiers].sort((a, b) => a[0] - b[0])
  const bounds = sorted.map((t) => tierBounds(t))
  if (bounds.every((b) => b.ceil <= 0)) return null
  let hasStrictDiff = false
  const options = sorted.map((t, i) => {
    const b = bounds[i]
    let worseCeil = -Infinity
    for (let j = i + 1; j < bounds.length; j++) {
      if (bounds[j].ceil > worseCeil) worseCeil = bounds[j].ceil
    }
    const step = tierStepFor(sorted, b.isRange)
    let strict = b.floor
    if (worseCeil >= b.floor) {
      const candidate = cleanTierNum(worseCeil + step)
      strict = candidate <= b.ceil ? candidate : null
      if (strict !== b.floor) hasStrictDiff = true
    }
    return {
      label: `${prefix}T${t[0]}`,
      tier: t[0],
      min: b.floor,
      strict,
      range: formatTierTupleRange(t),
    }
  })
  return { options, hasStrictDiff }
}

/**
 * Build percentile presets (Min / 25% / 50% / 75% / 90% / Max) for a single-tier ranged mod.
 * Always preserves Min and Max even on small integer spans (e.g. 4..6 -> Min=4, 50%=5, Max=6).
 * Self-contained for world-42 serialization.
 * @param {number[]} tuple
 * @returns {Array<{ label: string, tier: number, min: number, strict: number, range: string }>}
 */
function buildPercentileOptions(tuple) {
  const b = tierBounds(tuple)
  const isInt = !b.isRange && Number.isInteger(b.floor) && Number.isInteger(b.ceil)
  const span = b.ceil - b.floor
  const range = formatTierTupleRange(tuple)
  if (!(span > 0)) return [{ label: 'Roll', tier: tuple[0], min: b.floor, strict: b.floor, range }]

  const minVal = b.floor
  const maxVal = b.ceil
  /** @type {Array<{ label: string, tier: number, min: number, strict: number, range: string }>} */
  const out = [{ label: 'Min', tier: tuple[0], min: minVal, strict: minVal, range }]
  const seen = new Set([minVal, maxVal])
  /** @type {Array<[string, number]>} */
  const midStops = isInt && span <= 3
    ? [['50%', 0.5]]
    : [['25%', 0.25], ['50%', 0.5], ['75%', 0.75], ['90%', 0.9]]
  for (let i = 0; i < midStops.length; i++) {
    const [label, frac] = midStops[i]
    const raw = b.floor + span * frac
    const val = isInt ? Math.round(raw) : cleanTierNum(raw)
    if (seen.has(val)) continue
    seen.add(val)
    out.push({ label, tier: tuple[0], min: val, strict: val, range })
  }
  out.push({ label: 'Max', tier: tuple[0], min: maxVal, strict: maxVal, range })
  return out
}

/**
 * Build combined prefix+suffix presets generically whenever a mod has both 'p' and 's' families.
 * Self-contained for world-42 serialization.
 * @param {{ side: string, tiers: number[][] }} pref
 * @param {{ side: string, tiers: number[][] }} suff
 * @returns {Array<{ label: string, tier: number, min: number, strict: number | null, range: string }>}
 */
function buildCombinedOptions(pref, suff) {
  const ps = [...pref.tiers].sort((a, b) => a[0] - b[0])
  const ss = [...suff.tiers].sort((a, b) => a[0] - b[0])
  const count = Math.min(ps.length, ss.length, 4)
  const out = []
  for (let i = 0; i < count; i++) {
    const pb = tierBounds(ps[i])
    const sb = tierBounds(ss[i])
    const min = cleanTierNum(pb.floor + sb.floor)
    const max = cleanTierNum(pb.ceil + sb.ceil)
    out.push({
      label: `P${ps[i][0]}+S${ss[i][0]}`,
      tier: ps[i][0],
      min,
      strict: min,
      range: `${min}–${max}`,
    })
  }
  return out
}

/**
 * Compute picker options for a resolved list of explicit families on the active item category/base.
 * Handles normal multi-tier mods, single-tier ranged Jewel mods (percentiles), and generic
 * dual-family (prefix + suffix) mods. Self-contained for world-42 serialization.
 * @param {Array<{ side: string, tiers: number[][] }>} families
 */
function buildTierOptions(families) {
  const valid = Array.isArray(families) ? families.filter((f) => f && Array.isArray(f.tiers) && f.tiers.length) : []
  if (!valid.length) return null
  const pref = valid.find((f) => f.side === 'p')
  const suff = valid.find((f) => f.side === 's')
  if (pref && suff) {
    const pRes = buildSingleFamilyOptions(pref.tiers, 'P·')
    const sRes = buildSingleFamilyOptions(suff.tiers, 'S·')
    if (!pRes || !sRes) return null
    return {
      kind: 'dual',
      hasStrictDiff: pRes.hasStrictDiff || sRes.hasStrictDiff,
      prefix: pRes.options,
      suffix: sRes.options,
      combined: buildCombinedOptions(pref, suff),
    }
  }
  const fam = pref || suff || valid[0]
  if (fam.tiers.length === 1) {
    return tierBounds(fam.tiers[0]).ceil > 0
      ? { kind: 'percentiles', hasStrictDiff: false, options: buildPercentileOptions(fam.tiers[0]) }
      : null
  }
  const single = buildSingleFamilyOptions(fam.tiers)
  return single ? { kind: 'tiers', hasStrictDiff: single.hasStrictDiff, options: single.options } : null
}

/**
 * Normalize an Item Category / mod_pools class label so singular/plural, handedness, and trade
 * category names match (e.g. "Focus" <-> "Foci", "One-Handed Mace" <-> "One Hand Maces",
 * "Any Jewel" -> "jewel", "Precursor Tablet" -> "tablet", "Sanctum Relic" -> "relic").
 * Self-contained for world-42 serialization.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeCategoryKey(raw) {
  const s = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\bhanded\b/g, 'hand')
    .replace(/^any\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  const aliases = {
    quarterstaves: 'quarterstaff',
    warstaff: 'quarterstaff',
    warstaves: 'quarterstaff',
    staves: 'staff',
    foci: 'focus',
    focus: 'focus',
    boots: 'boots',
    gloves: 'gloves',
    'precursor tablet': 'tablet',
    'sanctum relic': 'relic',
  }
  if (Object.prototype.hasOwnProperty.call(aliases, s)) return aliases[s]
  if (s.endsWith('s') && s.length > 3 && !s.endsWith('ss')) return s.slice(0, -1)
  return s
}

/**
 * @param {Record<string, string[]>} map
 * @param {string} key
 * @param {string} pid
 */
function addPoolRef(map, key, pid) {
  if (!key || FORBIDDEN_TIER_KEYS.has(key)) return
  if (!Object.prototype.hasOwnProperty.call(map, key)) map[key] = []
  if (!map[key].includes(pid)) map[key].push(pid)
}

const SHIELD_CLASSES = new Set(['tower shield', 'crest shield', 'targe', 'buckler'])

/**
 * @param {string} pid
 * @param {Record<string, Array<{ side: string, tiers: number[][] }>>} rawMods
 * @param {Map<string, string[]>} modToPools
 */
function indexPoolMods(pid, rawMods, modToPools) {
  /** @type {Record<string, Array<{ side: string, tiers: number[][] }>>} */
  const cleanMods = Object.create(null)
  for (const [modKey, fams] of Object.entries(rawMods)) {
    if (!modKey || FORBIDDEN_TIER_KEYS.has(modKey) || !Array.isArray(fams)) continue
    cleanMods[modKey] = fams
    const list = modToPools.get(modKey)
    if (list) list.push(pid)
    else modToPools.set(modKey, [pid])
  }
  return cleanMods
}

/**
 * @param {Record<string, Record<string, Array<{ side: string, tiers: number[][] }>>>} pools
 * @param {Map<string, string[]>} modToPools
 */
function buildUnambiguousMap(pools, modToPools) {
  /** @type {Record<string, string>} */
  const unambiguous = Object.create(null)
  for (const [modKey, pids] of modToPools.entries()) {
    const sig = JSON.stringify(pools[pids[0]][modKey])
    if (pids.every((pid) => JSON.stringify(pools[pid][modKey]) === sig)) unambiguous[modKey] = pids[0]
  }
  return unambiguous
}

/**
 * Build a compact lookup index from /api/mods/tiers `{ pools }` for O(1) category/base/unambiguous
 * lookups with zero world-42 JSON.stringify and null-prototype safety against prototype keys.
 * @param {Record<string, { class: string, name: string, domain: string, bases: string[], mods: Record<string, Array<{ side: string, tiers: number[][] }>> }>} rawPools
 */
function buildTierIndex(rawPools) {
  /** @type {Record<string, string>} */
  const baseToPool = Object.create(null)
  /** @type {Record<string, string[]>} */
  const classToPools = Object.create(null)
  /** @type {Record<string, Record<string, Array<{ side: string, tiers: number[][] }>>>} */
  const pools = Object.create(null)
  /** @type {Map<string, string[]>} */
  const modToPools = new Map()

  for (const [pid, p] of Object.entries(rawPools || {})) {
    if (!pid || FORBIDDEN_TIER_KEYS.has(pid) || !p || !p.mods || typeof p.mods !== 'object') continue
    pools[pid] = indexPoolMods(pid, p.mods, modToPools)
    const ckey = normalizeCategoryKey(p.class)
    addPoolRef(classToPools, ckey, pid)
    if (SHIELD_CLASSES.has(ckey)) addPoolRef(classToPools, 'shield', pid)
    addPoolRef(classToPools, normalizeCategoryKey(p.name), pid)
    for (const base of Array.isArray(p.bases) ? p.bases : []) {
      const bkey = String(base || '').trim().toLowerCase()
      if (bkey && !FORBIDDEN_TIER_KEYS.has(bkey) && !Object.prototype.hasOwnProperty.call(baseToPool, bkey)) {
        baseToPool[bkey] = pid
      }
    }
  }
  return { baseToPool, classToPools, pools, unambiguous: buildUnambiguousMap(pools, modToPools) }
}

/**
 * Merge matching families across sibling pools ONLY when every carrying pool agrees on tier ranges
 * for each (side, tier) pair (zero guessing / no fabricated wide overlapping tiers).
 * Self-contained for world-42 serialization.
 * @param {Array<Array<{ side: string, tiers: number[][] }>>} famLists
 * @returns {Array<{ side: string, tiers: number[][] }> | null}
 */
function mergeFamilyLists(famLists) {
  if (!famLists.length) return null
  if (famLists.length === 1) return famLists[0]
  const ref = JSON.stringify(famLists[0])
  for (let i = 1; i < famLists.length; i++) {
    if (JSON.stringify(famLists[i]) !== ref) return null
  }
  return famLists[0]
}

/**
 * Find the pool id matching an exact item base or a Magic/Superior item typeLine containing a known
 * base name on word boundaries (longest matching base wins). Self-contained for world 42.
 * @param {Record<string, string>} baseToPool
 * @param {string} rawBase
 * @returns {string}
 */
function findPoolForBaseText(baseToPool, rawBase) {
  if (!baseToPool) return ''
  const own = Object.prototype.hasOwnProperty
  const bkey = String(rawBase || '').replace(/^~+/, '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!bkey) return ''
  if (own.call(baseToPool, bkey)) return baseToPool[bkey]
  // Magic/Superior items: e.g. "Superior Virile Breach Ring of Excavation" -> match longest known base.
  const padded = ` ${bkey} `
  let bestKey = ''
  const keys = Object.keys(baseToPool)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (k.length > bestKey.length && padded.includes(` ${k} `)) bestKey = k
  }
  return bestKey ? baseToPool[bestKey] : ''
}

/**
 * Resolve explicit tier families for a normalized mod key given active item base and/or category.
 * Falls back to O(1) precomputed unambiguous map only when every pool carrying the mod shares
 * identical tier tuples (zero guessing on ambiguous mods like "+# to maximum Life").
 * Self-contained for world-42 serialization.
 * @param {ReturnType<typeof buildTierIndex>} index
 * @param {string} rawModKey
 * @param {{ base?: string, category?: string }} [ctx]
 * @returns {Array<{ side: string, tiers: number[][] }> | null}
 */
function resolveModFamilies(index, rawModKey, ctx = {}) {
  const own = Object.prototype.hasOwnProperty
  const modKey = index && index.pools ? normalizeModKey(rawModKey) : ''
  if (!modKey) return null
  const poolMod = (pid) => {
    const pmods = pid && own.call(index.pools, pid) ? index.pools[pid] : null
    return pmods && own.call(pmods, modKey) ? pmods[modKey] : null
  }

  const basePid = findPoolForBaseText(index.baseToPool, ctx.base || '')
  if (basePid) return poolMod(basePid)

  const catKey = normalizeCategoryKey(ctx.category)
  if (catKey && own.call(index.classToPools, catKey)) {
    const hits = index.classToPools[catKey].map(poolMod).filter(Boolean)
    return mergeFamilyLists(hits)
  }

  const unambPid = index.unambiguous && own.call(index.unambiguous, modKey) ? index.unambiguous[modKey] : ''
  return poolMod(unambPid)
}

/**
 * Collect all matching tier intervals and the highest single-affix ceiling across families.
 * Self-contained for world-42 serialization.
 * @param {number} val
 * @param {Array<{ side: string, tiers: number[][] }>} families
 * @returns {{ matches: Array<{ tier: number, floor: number, ceil: number }>, maxSingleCeil: number }}
 */
function matchRollInFamilies(val, families) {
  /** @type {Array<{ tier: number, floor: number, ceil: number }>} */
  const matches = []
  let maxSingleCeil = -Infinity
  for (let i = 0; i < families.length; i++) {
    const tiers = families[i] && families[i].tiers ? families[i].tiers : []
    for (let j = 0; j < tiers.length; j++) {
      const b = tierBounds(tiers[j])
      if (b.ceil > maxSingleCeil) maxSingleCeil = b.ceil
      if (val >= b.floor && val <= b.ceil) matches.push({ tier: tiers[j][0], floor: b.floor, ceil: b.ceil })
    }
  }
  return { matches, maxSingleCeil }
}

/**
 * Classify a rolled explicit mod's numeric value against its pool's tier families.
 * Strictly range-based (never trusts GGG's inverted printed tier numbers).
 * Self-contained for world-42 serialization.
 * @param {number | null} rollVal
 * @param {Array<{ side: string, tiers: number[][] }>} families
 * @returns {{ tier: number | null, quality: string, overlap: boolean, combined: boolean, label: string } | null}
 */
function classifyModRoll(rollVal, families) {
  if (!Number.isFinite(rollVal) || !Array.isArray(families) || !families.length) return null
  const val = Number(rollVal)
  const { matches, maxSingleCeil } = matchRollInFamilies(val, families)
  if (!matches.length) {
    const hasDual = families.some((f) => f && f.side === 'p') && families.some((f) => f && f.side === 's')
    return hasDual && val > maxSingleCeil
      ? { tier: null, quality: '', overlap: false, combined: true, label: 'P+S' }
      : null
  }
  matches.sort((a, b) => a.tier - b.tier)
  const best = matches[0]
  const overlap = matches.some((m) => m.tier > best.tier)
  const span = best.ceil - best.floor
  const pct = span > 0 ? (val - best.floor) / span : 1
  const quality = val >= best.ceil ? 'MAX' : pct > 0.67 ? 'HIGH' : pct >= 0.34 ? 'MID' : 'LOW'
  const label = overlap ? `▼ ≈T${best.tier} · ${quality}` : `✓ T${best.tier} · ${quality}`
  return { tier: best.tier, quality, overlap, combined: false, label }
}

/**
 * Main-process feed loading /api/mods/tiers once from the local backend via lazyAsync.
 * Pre-serializes the world-42 push snippet once so opening N tabs does zero re-escaping.
 * @param {{
 *   getBackendUrl: () => string,
 *   fetchFn?: (url: string, init?: RequestInit) => Promise<{ ok: boolean, json: () => Promise<any> }>,
 *   now?: () => number,
 * }} opts
 */
function makeTierFeed({ getBackendUrl, fetchFn = backendFetch, now = Date.now }) {
  /** @type {{ ver: number, index: ReturnType<typeof buildTierIndex>, json: string, pushCode: string } | null} */
  let snap = null
  let failedAt = 0

  const loadOnce = lazyAsync(async () => {
    const base = String(getBackendUrl() || '').replace(/\/+$/, '')
    const init = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(TIER_FETCH_TIMEOUT_MS) }
      : undefined
    const res = await fetchFn(`${base}/api/mods/tiers`, init)
    if (!res || !res.ok) throw new Error('tiers http error')
    const data = await res.json()
    if (!data || !data.pools || !Object.keys(data.pools).length) throw new Error('tiers empty')
    const index = buildTierIndex(data.pools)
    const json = JSON.stringify(index)
    const pushCode = `Boolean(document.__arbiterEnhance&&document.__arbiterEnhance.updateTiers(JSON.parse(${JSON.stringify(json)})))`
    snap = { ver: 1, index, json, pushCode }
    failedAt = 0
    return snap
  })

  async function getSnapshot() {
    if (snap) return snap
    if (failedAt && now() - failedAt < TIER_RETRY_BACKOFF_MS) return null
    try {
      return await loadOnce()
    } catch (e) {
      failedAt = now()
      ignored('tierfill:load', e)
      return null
    }
  }

  return { getSnapshot, currentSnapshot: () => snap }
}

module.exports = {
  TIER_RETRY_BACKOFF_MS,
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
  buildTierIndex,
  mergeFamilyLists,
  findPoolForBaseText,
  resolveModFamilies,
  matchRollInFamilies,
  classifyModRoll,
  makeTierFeed,
}
