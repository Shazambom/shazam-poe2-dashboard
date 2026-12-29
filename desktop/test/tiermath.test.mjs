// Tests for desktop/src/trade/tiermath.js: inclusive/strict tier thresholds, averaged dual-range
// mods, Jewel percentile presets, generic dual-family (prefix+suffix) ladders, category/base pool
// resolution, rolled-mod tier classification, and local-backend tier feed caching.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  TIER_RETRY_BACKOFF_MS,
  normalizeModKey,
  parseModRollLine,
  normalizeCategoryKey,
  tierBounds,
  buildTierOptions,
  buildTierIndex,
  resolveModFamilies,
  classifyModRoll,
  makeTierFeed,
} = require('../src/trade/tiermath.js')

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
      '#% increased rarity of items found': [
        { side: 'p', tiers: [[1, 21, 25], [2, 16, 20]] },
        { side: 's', tiers: [[1, 21, 25], [2, 16, 20]] },
      ],
    },
  },
  bow: {
    class: 'Bows',
    name: 'Bows',
    domain: 'item',
    bases: ['Dualstring Bow'],
    mods: {
      'adds # to # fire damage': [
        // Notice overlap: T2 max avg = (85+129)/2 = 107; T1 min avg = (88+133)/2 = 110.5 (disjoint)
        // Overlap case on T3/T2: T3 max avg = (59+97)/2 = 78 vs T2 min avg = (62+101)/2 = 81.5
        // Let's also include an overlapping tier pair in another mod below
        { side: 'p', tiers: [[1, 88, 101, 133, 154], [2, 62, 85, 101, 129], [3, 47, 59, 74, 97]] },
      ],
      'adds # to # lightning damage': [
        // T1: avg (1+202)/2 = 101.5 .. (12+234)/2 = 123
        // T2: avg (1+157)/2 = 79 .. (10+210)/2 = 110 (overlaps T1 floor 101.5!)
        { side: 'p', tiers: [[1, 1, 12, 202, 234], [2, 1, 10, 157, 210]] },
      ],
      '# to maximum life': [
        { side: 'p', tiers: [[1, 10, 20]] },
      ],
    },
  },
  body_armour_str: {
    class: 'Body Armours',
    name: 'Body Armours · Str',
    domain: 'item',
    bases: ['Full Plate'],
    mods: {
      '# to maximum life': [
        { side: 'p', tiers: [[1, 160, 179], [2, 140, 159]] },
      ],
    },
  },
  body_armour_int: {
    class: 'Body Armours',
    name: 'Body Armours · Int',
    domain: 'item',
    bases: ['Altar Robe'],
    mods: {
      '# to maximum life': [
        { side: 'p', tiers: [[1, 160, 179], [2, 140, 159]] },
      ],
      '# to maximum energy shield': [
        { side: 'p', tiers: [[1, 100, 120], [2, 80, 99]] },
      ],
    },
  },
  jewel_ruby: {
    class: 'Jewels',
    name: 'Ruby',
    domain: 'misc',
    bases: ['Ruby'],
    mods: {
      '#% increased area of effect': [
        { side: 'p', tiers: [[1, 4, 6]] },
      ],
      '#% increased attack damage': [
        { side: 'p', tiers: [[1, 8, 16]] },
      ],
    },
  },
}

test('tierBounds and buildTierOptions compute inclusive and strict thresholds for single and averaged dual-range mods', () => {
  assert.deepEqual(tierBounds([1, 120, 139]), { floor: 120, ceil: 139, isRange: false })
  assert.deepEqual(tierBounds([1, 88, 101, 133, 154]), { floor: 110.5, ceil: 127.5, isRange: true })

  // Disjoint single-range mod: strict equals inclusive
  const life = buildTierOptions(SAMPLE_POOLS.ring.mods['# to maximum life'])
  assert.equal(life.kind, 'tiers')
  assert.equal(life.hasStrictDiff, false)
  assert.deepEqual(
    life.options.map((o) => ({ label: o.label, min: o.min, strict: o.strict })),
    [
      { label: 'T1', min: 120, strict: 120 },
      { label: 'T2', min: 100, strict: 100 },
      { label: 'T3', min: 80, strict: 80 },
    ],
  )

  // Overlapping averaged dual-range mod: strict rises above T2 ceiling (110 -> 110.5)
  const light = buildTierOptions(SAMPLE_POOLS.bow.mods['adds # to # lightning damage'])
  assert.equal(light.kind, 'tiers')
  assert.equal(light.hasStrictDiff, true)
  assert.equal(light.options[0].min, 101.5)
  assert.equal(light.options[0].strict, 110.5)
  assert.equal(light.options[1].min, 79)
  assert.equal(light.options[1].strict, 79)
})

test('buildTierOptions builds percentile presets for single-tier Jewel mods and combined P+S options for generic dual-family mods', () => {
  // Small integer span (4..6): always preserves Min and Max (never drops Max)
  const aoe = buildTierOptions(SAMPLE_POOLS.jewel_ruby.mods['#% increased area of effect'])
  assert.equal(aoe.kind, 'percentiles')
  assert.deepEqual(aoe.options.map((o) => [o.label, o.min]), [
    ['Min', 4],
    ['50%', 5],
    ['Max', 6],
  ])

  // Span=5 (10..15): preserves Max instead of letting 90% steal 15
  const span5 = buildTierOptions([{ side: 'p', tiers: [[1, 10, 15]] }])
  assert.equal(span5.options.at(-1).label, 'Max')
  assert.equal(span5.options.at(-1).min, 15)

  // Wider span (8..16): Min / 25% / 50% / 75% / 90% / Max
  const atk = buildTierOptions(SAMPLE_POOLS.jewel_ruby.mods['#% increased attack damage'])
  assert.equal(atk.kind, 'percentiles')
  assert.deepEqual(atk.options.map((o) => [o.label, o.min]), [
    ['Min', 8],
    ['25%', 10],
    ['50%', 12],
    ['75%', 14],
    ['90%', 15],
    ['Max', 16],
  ])

  // Negative-only tiers skip MIN picker cleanly
  assert.equal(buildTierOptions([{ side: 's', tiers: [[1, -15, -12], [2, -10, -6]] }]), null)

  // Dual-family mod (generic prefix + suffix, no hardcoded Rarity check)
  const rarity = buildTierOptions(SAMPLE_POOLS.ring.mods['#% increased rarity of items found'])
  assert.equal(rarity.kind, 'dual')
  assert.ok(rarity.combined.length >= 2)
  assert.equal(rarity.combined[0].label, 'P1+S1')
  assert.equal(rarity.combined[0].min, 42)
  assert.equal(rarity.combined[1].label, 'P2+S2')
  assert.equal(rarity.combined[1].min, 32)
})

test('buildTierIndex and resolveModFamilies match exact bases, Magic bases, scope qualifiers, handed categories, and refuse mismatched sibling scales', () => {
  const index = buildTierIndex(SAMPLE_POOLS)
  assert.equal(normalizeModKey('+# to maximum Life'), '# to maximum life')
  assert.equal(normalizeModKey('Explicit +# to maximum Life'), '# to maximum life')
  assert.equal(normalizeModKey('# to maximum Energy Shield (Local)'), '# to maximum energy shield')
  assert.equal(normalizeModKey('Bow Attacks have +#% Surpassing chance'), 'bow attacks have #% surpassing chance')
  assert.equal(normalizeCategoryKey('Focus'), 'focus')
  assert.equal(normalizeCategoryKey('Foci'), 'focus')
  assert.equal(normalizeCategoryKey('One-Handed Sword'), 'one hand sword')
  assert.equal(normalizeCategoryKey('Two-Handed Mace'), 'two hand mace')
  assert.equal(normalizeCategoryKey('Any Jewel'), 'jewel')
  assert.equal(normalizeCategoryKey('Precursor Tablet'), 'tablet')
  assert.equal(normalizeCategoryKey('Sanctum Relic'), 'relic')

  // parseModRollLine averages only '# to #' ranges, never non-range 2-number lines
  assert.deepEqual(parseModRollLine('+135 to maximum Life'), { tmpl: '# to maximum life', roll: 135 })
  assert.deepEqual(parseModRollLine('Adds 10 to 20 Fire Damage'), { tmpl: 'adds # to # fire damage', roll: 15 })
  assert.equal(parseModRollLine('18% chance to fire 2 additional Projectiles').roll, null)

  // Exact base name AND Magic/Superior typeLine resolve exact attribute-split pool
  const esOnRobe = resolveModFamilies(index, '# to maximum energy shield (Local)', { base: 'Altar Robe', category: '' })
  assert.ok(esOnRobe && esOnRobe[0].tiers[0][1] === 100)
  const magicRobe = resolveModFamilies(index, '# to maximum energy shield', { base: 'Superior Virile Altar Robe of the Fox', category: '' })
  assert.ok(magicRobe && magicRobe[0].tiers[0][1] === 100)
  assert.equal(resolveModFamilies(index, '# to maximum energy shield', { base: 'Full Plate', category: '' }), null)

  // Broad category ("Body Armour") resolves when sibling pools agree on tier scales
  const lifeOnBody = resolveModFamilies(index, '# to maximum life', { base: '', category: 'Body Armour' })
  assert.ok(lifeOnBody && lifeOnBody[0].tiers[0][1] === 160)

  // Sibling pools with incompatible tier scales refuse to fabricate merged overlapping tiers
  const mismatchIndex = buildTierIndex({
    relic_a: { class: 'Relics', name: 'A', domain: 'sanctum_relic', bases: ['Urn'], mods: { '#% to honour resistance': [{ side: 's', tiers: [[1, 20, 22]] }] } },
    relic_b: { class: 'Relics', name: 'B', domain: 'sanctum_relic', bases: ['Tapestry'], mods: { '#% to honour resistance': [{ side: 's', tiers: [[1, 36, 40]] }] } },
  })
  assert.equal(resolveModFamilies(mismatchIndex, '#% to honour resistance', { base: '', category: 'Sanctum Relic' }), null)

  // Broad category ("Ring") matches Rings pool
  const lifeOnRing = resolveModFamilies(index, '# to maximum life', { base: '', category: 'Ring' })
  assert.ok(lifeOnRing && lifeOnRing[0].tiers[0][1] === 120)

  // No category or base: ambiguous mod (# to maximum life differs across Ring/Bow/Body) -> null
  assert.equal(resolveModFamilies(index, '# to maximum life', { base: '', category: '' }), null)
  // No category or base: unique mod resolves in O(1) via precomputed index.unambiguous
  assert.equal(index.unambiguous['adds # to # fire damage'], 'bow')
  const bowOnly = resolveModFamilies(index, 'adds # to # fire damage', { base: '', category: '' })
  assert.ok(bowOnly && bowOnly[0].tiers[0][1] === 88)

  // Prototype-key safety in buildTierIndex
  const protoIndex = buildTierIndex({
    __proto__: { class: 'Rings', name: 'Rings', domain: 'item', bases: ['__proto__'], mods: { constructor: [{ side: 'p', tiers: [[1, 1, 2]] }] } },
    ring: SAMPLE_POOLS.ring,
  })
  assert.equal(resolveModFamilies(protoIndex, 'constructor', { base: '__proto__', category: 'toString' }), null)
})

test('classifyModRoll classifies single, averaged overlapping, and dual-family rolls without trusting printed tier numbers', () => {
  // Clean in-tier roll
  const life = SAMPLE_POOLS.ring.mods['# to maximum life']
  assert.deepEqual(classifyModRoll(139, life), { tier: 1, quality: 'MAX', overlap: false, combined: false, label: '✓ T1 · MAX' })
  assert.deepEqual(classifyModRoll(130, life), { tier: 1, quality: 'MID', overlap: false, combined: false, label: '✓ T1 · MID' })
  assert.deepEqual(classifyModRoll(102, life), { tier: 2, quality: 'LOW', overlap: false, combined: false, label: '✓ T2 · LOW' })

  // Overlapping averaged roll: 105 sits inside BOTH T1 (101.5..123) and T2 (79..110) -> amber overlap badge
  const light = SAMPLE_POOLS.bow.mods['adds # to # lightning damage']
  const ambig = classifyModRoll(105, light)
  assert.equal(ambig.tier, 1)
  assert.equal(ambig.overlap, true)
  assert.match(ambig.label, /^▼ ≈T1/)
  // Cleanly above T2 ceiling (115 > 110) -> green confirmed T1
  const clean = classifyModRoll(115, light)
  assert.equal(clean.tier, 1)
  assert.equal(clean.overlap, false)
  assert.match(clean.label, /^✓ T1/)

  // Dual-family roll exceeding single-affix max (44% rarity > 25%) -> P+S
  const rarity = SAMPLE_POOLS.ring.mods['#% increased rarity of items found']
  const ps = classifyModRoll(44, rarity)
  assert.equal(ps.combined, true)
  assert.equal(ps.label, 'P+S')
})

test('makeTierFeed loads /api/mods/tiers once via local backend with in-flight coalescing and retry backoff', async () => {
  let clock = 50_000
  let calls = 0
  let fail = true
  const feed = makeTierFeed({
    getBackendUrl: () => 'http://127.0.0.1:8210',
    now: () => clock,
    fetchFn: async (url) => {
      calls++
      assert.equal(url, 'http://127.0.0.1:8210/api/mods/tiers')
      if (fail) return { ok: false, json: async () => ({}) }
      return { ok: true, json: async () => ({ pools: SAMPLE_POOLS }) }
    },
  })
  // First failure backs off for TIER_RETRY_BACKOFF_MS
  assert.equal(await feed.getSnapshot(), null)
  assert.equal(calls, 1)
  clock += TIER_RETRY_BACKOFF_MS - 100
  assert.equal(await feed.getSnapshot(), null)
  assert.equal(calls, 1)

  // After backoff expires, concurrent callers coalesce onto one load and cache pushCode
  clock += 200
  fail = false
  const [a, b] = await Promise.all([feed.getSnapshot(), feed.getSnapshot()])
  assert.equal(calls, 2)
  assert.equal(a, b)
  assert.ok(a && typeof a.json === 'string' && typeof a.pushCode === 'string' && a.index.pools.ring)
})
