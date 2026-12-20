// Trading → Mods → "Search on trade": one family of one pool → what the trade site needs to
// find items of that kind carrying that mod. Nothing is hand-listed: the stat ids come from the
// trade site's stat catalogue and an item kind's category from its bases, both in EE2's data
// (desktop/src/vendor/ee2-query/data, synced every release by scripts/sync-ee2.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const MODSEARCH_PATH = require.resolve('../src/trade/modsearch.js')
const { lookup, lookupItemMods, groupsFor, parseCategoryTable } = require('../src/trade/modsearch.js')

test('a prefix or suffix is listed on trade as explicit or desecrated; a corrupted mod or its upgrade as enchant (measured 2026-09-25 on every pool)', () => {
  assert.deepEqual(groupsFor('prefix'), ['explicit', 'desecrated'])
  assert.deepEqual(groupsFor('suffix'), ['explicit', 'desecrated'])
  assert.deepEqual(groupsFor('corrupted'), ['enchant'])
  assert.deepEqual(groupsFor('enchant'), ['enchant'])
})

test('a family text finds its stat ids in each group, the leading plus dropped as the site prints it', async () => {
  const r = await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Gold Ring', 'Iron Ring'] })
  assert.deepEqual(r.stats, [['explicit.stat_3299347043', 'desecrated.stat_3299347043']])
  assert.equal(r.category, 'accessory.ring')
  const c = await lookup({ text: '+# to maximum Mana', affix: 'corrupted', bases: ['Gold Ring'] })
  const explicitMana = (await lookup({ text: '+# to maximum Mana', affix: 'prefix', bases: [] })).stats[0][0]
  assert.deepEqual(c.stats, [[explicitMana.replace('explicit.', 'enchant.')]], 'the same stat hash under the enchant group')
})

test('a hybrid family is one stat per line: an item must carry both', async () => {
  const r = await lookup({ text: '#% increased Evasion Rating\n+# to maximum Life', affix: 'prefix', bases: ['Iron Ring'] })
  assert.equal(r.stats.length, 2)
  assert.ok(r.stats[0].some(id => id.startsWith('explicit.')) && r.stats[1].includes('explicit.stat_3299347043'))
})

test('a text the site does not list is reported, not searched', async () => {
  const r = await lookup({ text: 'Charms gain # charges per Second', affix: 'prefix', bases: ['Iron Ring'] })
  assert.equal(r.stats, null)
  assert.equal(r.category, 'accessory.ring')
})

test("an item kind's category is the one most of its bases fall under; bases the catalogue lacks leave it unset", async () => {
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Gold Ring'] })).category, 'accessory.ring')
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Leather Vest', 'Not A Base'] })).category, 'armour.chest')
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Splintered Tower Shield'] })).category, 'armour.towershield')
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Blazon Crest Shield'] })).category, 'armour.crestshield')
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Hardwood Targe'] })).category, 'armour.targe')
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Leather Buckler'] })).category, 'armour.buckler')
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Not A Base'] })).category, null)
  assert.equal((await lookup({ text: '+# to maximum Life', affix: 'prefix', bases: [] })).category, null)
})

test('parseCategoryTable parses bundles without @__PURE__, handles suffixed vars, and throws on missing or empty tables', () => {
  assert.throws(() => parseCategoryTable('const OTHER = new Map([["Ring", "accessory.ring"]]);'), /CATEGORY_TO_TRADE_ID/)
  assert.throws(() => parseCategoryTable(''), /CATEGORY_TO_TRADE_ID/)
  assert.throws(() => parseCategoryTable('const CATEGORY_TO_TRADE_ID = new Map([]);'), /CATEGORY_TO_TRADE_ID/)
  assert.throws(() => parseCategoryTable('const CATEGORY_TO_TRADE_ID = /* @__PURE__ */ new Map([ ]);'), /CATEGORY_TO_TRADE_ID/)

  const m = parseCategoryTable(`
    const CATEGORY_TO_TRADE_ID2 = new Map([
      ["Ring", "accessory.ring"],
      ["Belt" /* Belt */, "accessory.belt"]
    ]);
  `)
  assert.equal(m.size, 2)
  assert.equal(m.get('Ring'), 'accessory.ring')
  assert.equal(m.get('Belt'), 'accessory.belt')
})

test('loadCatalogue rejects when items.ndjson yields zero base categories and does not cache the failure', async (t) => {
  const realRead = fs.promises.readFile
  let emptyItems = true
  t.mock.method(fs.promises, 'readFile', function (p, ...rest) {
    if (emptyItems && String(p).endsWith('items.ndjson')) {
      emptyItems = false
      return Promise.resolve('')
    }
    return realRead.call(this, p, ...rest)
  })
  const saved = require.cache[MODSEARCH_PATH]
  delete require.cache[MODSEARCH_PATH]
  try {
    const freshModsearch = require(MODSEARCH_PATH)
    await assert.rejects(() => freshModsearch.lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Gold Ring'] }), /no base categories/)
    const recovered = await freshModsearch.lookup({ text: '+# to maximum Life', affix: 'prefix', bases: ['Gold Ring'] })
    assert.equal(recovered.category, 'accessory.ring')
  } finally {
    require.cache[MODSEARCH_PATH] = saved
  }
})

test('lookupItemMods resolves desecratedMods (string and object forms) and mutatedMods ahead of implicitMods', async () => {
  const res = await lookupItemMods({
    baseType: 'Gold Ring',
    desecratedMods: [
      '+60 to maximum Life',
      { description: '20% increased [Melee|Melee Damage]' },
    ],
    mutatedMods: ['+35 to maximum Mana'],
  })
  assert.ok(res)
  assert.equal(res.category, 'accessory.ring')
  assert.equal(res.mods.length, 3)
  assert.deepEqual(res.mods[0], { ids: ['desecrated.stat_3299347043'], value: 60 })
  assert.deepEqual(res.mods[1], { ids: ['desecrated.stat_1002362373'], value: 20 })
  assert.ok(res.mods[2].ids.some(id => id.startsWith('explicit.') || id.startsWith('mutated.')))
  assert.equal(res.mods[2].value, 35)

  // Prioritization under 8-mod cap: desecratedMods & mutatedMods come after explicitMods and before implicitMods.
  const capped = await lookupItemMods({
    baseType: 'Gold Ring',
    explicitMods: [
      '+10 to Strength',
      '+10 to Dexterity',
      '+10 to Intelligence',
      '+10% to Fire Resistance',
      '+10% to Cold Resistance',
      '+10% to Lightning Resistance',
    ],
    desecratedMods: ['+60 to maximum Life'],
    mutatedMods: ['+35 to maximum Mana'],
    implicitMods: ['+20 to Spirit'],
  })
  assert.equal(capped.mods.length, 8)
  assert.ok(capped.mods.some(m => m.ids.includes('desecrated.stat_3299347043') && m.value === 60))
  assert.ok(capped.mods.some(m => m.value === 35))
  assert.ok(!capped.mods.some(m => m.ids.some(id => id.startsWith('implicit.'))), 'implicitMods yielded to desecrated/mutated under 8-mod cap')
})

test('a Time-Lost jewel family finds its own radius stat, a plus after "also grant" dropped as the site prints it', async () => {
  const plain = await lookup({ text: 'Small Passive Skills in Radius also grant #% increased Armour', affix: 'prefix', bases: [] })
  assert.ok(plain.stats && plain.stats[0].length, 'the radius stat, not the plain jewel one')
  const signed = await lookup({ text: 'Notable Passive Skills in Radius also grant +# to Maximum Rage', affix: 'prefix', bases: [] })
  assert.ok(signed.stats && signed.stats[0].length)
  const jewel = await lookup({ text: '#% increased Armour', affix: 'prefix', bases: [] })
  assert.notDeepEqual(plain.stats, jewel.stats)
})
