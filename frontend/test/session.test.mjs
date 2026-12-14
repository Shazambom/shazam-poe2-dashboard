// Pins the trade-URL parser/builder in frontend/src/lib/session.js.
// Run:  node --test frontend/test/
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.window = undefined   // session.js guards every window access
const { parseTradeUrl, tradeUrl, tradeHome } = await import('../src/lib/session.js')

test('parseTradeUrl handles the poe2 realm segment', () => {
  assert.deepEqual(parseTradeUrl('https://www.pathofexile.com/trade2/search/poe2/Standard/abc123'),
    { type: 'search', slug: 'abc123', live: false })
  assert.deepEqual(parseTradeUrl('https://www.pathofexile.com/trade2/search/poe2/Rise%20of%20the%20Abyssal/xyz/live'),
    { type: 'search', slug: 'xyz', live: true })
})

test('parseTradeUrl handles the older realm-less shape and exchange type', () => {
  assert.deepEqual(parseTradeUrl('https://www.pathofexile.com/trade2/exchange/Standard/q1w2e3'),
    { type: 'exchange', slug: 'q1w2e3', live: false })
  assert.deepEqual(parseTradeUrl('/trade2/search/Standard/slug?x=1'), { type: 'search', slug: 'slug', live: false })
})

test('parseTradeUrl rejects non-trade urls', () => {
  assert.equal(parseTradeUrl('https://example.com/'), null)
  assert.equal(parseTradeUrl(''), null)
})

test('tradeUrl round-trips through parseTradeUrl and injects the league', () => {
  const u = tradeUrl({ type: 'search', slug: 'abc' }, 'My League', true)
  assert.equal(u, 'https://pathofexile2.com/trade/search/poe2/My%20League/abc/live')
  assert.deepEqual(parseTradeUrl(u), { type: 'search', slug: 'abc', live: true })
})

test('a new trade tab always opens on Instant Buyout (owner, 2026-10-01: "no matter what")', async () => {
  // Owner, 2026-12-14: pathofexile2.com ignores ?q= (the page opened an empty form on "Any"). A search's id
  // there IS its query, so the home link carries Instant Buyout as its id.
  const { queryOfSlug, isHomeSlug, slugOf } = await import('../src/lib/session.js')
  for (const [lg, path] of [['Standard', 'Standard'], [undefined, 'Standard'], ['Forbidden Rites', 'Forbidden%20Rites']]) {
    const u = tradeHome(lg)
    // The status cannot ride in the link there: ?q= is ignored and an empty search's id is refused ("The search
    // is no longer valid"). The home is the bare page; the Workspace sets the site's dropdown once it loads.
    assert.equal(u, `https://pathofexile2.com/trade/search/poe2/${path}`)
    assert.equal(parseTradeUrl(u), null, 'a fresh tab is not a saved search: nothing is captured from it')
  }
  assert.equal(queryOfSlug('abc123'), null)
  const ws = (await import('node:fs')).readFileSync(new URL('../src/components/WorkspaceView.jsx', import.meta.url), 'utf8')
  assert.match(ws, /if \(!address\.home \|\| viewUrl !== mountUrl\) return\n\s*const onReady = \(\) => ensureInstantBuyout\(el\)/, 'only a new tab gets the dropdown set: a saved search and a stored query carry their own status')
  // The site may write the home search back with empty groups: still the home's. Anything the user asked for is not.
  assert.equal(isHomeSlug(slugOf({ status: { option: 'securable' }, stats: [{ type: 'and', filters: [] }], filters: {} })), true)
  assert.equal(isHomeSlug(slugOf({ status: { option: 'securable' }, type: 'Heavy Belt' })), false)
  assert.equal(isHomeSlug(slugOf({ status: { option: 'any' }, stats: [{ type: 'and', filters: [] }] })), true, 'the blank form the site falls back to is not the user\'s search either')
  assert.equal(isHomeSlug(slugOf({ status: { option: 'any' }, name: 'Headhunter' })), false)
  assert.equal(isHomeSlug('abc123'), false)
})

// ---- Batch 1: pathname-only parsing, ?q= links, queryUrl ----
const { parseTradeQueryUrl, queryUrl } = await import('../src/lib/session.js')
const Q = JSON.stringify({ query: { status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', stats: [{ type: 'and', filters: [] }], filters: {} }, sort: { price: 'asc' } })

test('parseTradeUrl looks at the pathname only — a ?q= link is not a slug', () => {
  const u = `https://www.pathofexile.com/trade2/search/poe2/Forbidden%20Rites?q=${encodeURIComponent(Q)}`
  assert.equal(parseTradeUrl(u), null)
  assert.equal(parseTradeUrl('https://www.pathofexile.com/trade2/search/poe2/Standard?q={"a":"x/y/z"}'), null, 'garbage-slug case')
  assert.deepEqual(parseTradeUrl('https://www.pathofexile.com/trade2/search/poe2/Standard/abc123?x=1#f'), { type: 'search', slug: 'abc123', live: false })
  assert.equal(parseTradeUrl('https://www.pathofexile.com/trade2/search/poe2/Standard'), null, 'a bare league page has no slug')
})

// The name is the old one; what changed (2026-12-14): the app's own link for a stored query is an id link the
// new site reads, and a pasted ?q= link still parses to the exact q string.
test('parseTradeQueryUrl returns the exact q string and drops the league', async () => {
  const { queryOfSlug } = await import('../src/lib/session.js')
  const u = queryUrl({ q: Q }, 'Forbidden Rites')
  const p = parseTradeUrl(u)
  assert.ok(u.startsWith('https://pathofexile2.com/trade/search/poe2/Forbidden%20Rites/H4sI') && !u.includes('?'), u)
  assert.deepEqual(queryOfSlug(p.slug), JSON.parse(Q).query, 'the id carries the query (the sort is the site\'s default)')
  assert.deepEqual(queryOfSlug(parseTradeUrl(queryUrl({ q: JSON.stringify(JSON.parse(Q).query) }, 'X')).slug), JSON.parse(Q).query, 'a bare query too')
  for (const bad of ['not-json', '[]', '"x"', ''])
    assert.equal(queryUrl({ q: bad }, 'Forbidden Rites'), 'https://pathofexile2.com/trade/search/poe2/Forbidden%20Rites', `a q that is not a query opens the bare search page: ${bad}`)
  const old = `https://pathofexile2.com/trade/search/poe2/Forbidden%20Rites?q=${encodeURIComponent(Q)}`
  assert.deepEqual(parseTradeQueryUrl(old), { q: Q })
  assert.deepEqual(parseTradeQueryUrl(`https://www.pathofexile.com/trade2/search/poe2/Standard?q=${Q}`), { q: Q })
  assert.equal(parseTradeQueryUrl('https://www.pathofexile.com/trade2/search/poe2/Standard?q=not-json'), null)
  assert.equal(parseTradeQueryUrl('https://www.pathofexile.com/trade2/search/poe2/Standard/abc'), null)
  assert.equal(parseTradeQueryUrl('https://www.pathofexile.com/trade2/exchange/poe2/Standard?q=' + Q), null, 'exchange links are not searches')
})

test('Instant Buyout is defined once; a tab opened from a ?q= URL already has it, so only saved searches get the dropdown click', async () => {
  const { readFileSync } = await import('node:fs')
  const session = readFileSync(new URL('../src/lib/session.js', import.meta.url), 'utf8')
  const trade = readFileSync(new URL('../src/lib/regex/trade.js', import.meta.url), 'utf8')
  assert.ok(trade.includes("export const INSTANT_BUYOUT = { option: 'securable' }"), 'one definition, with the query builder')
  // 2026-12-14 (same test name, the rule changed with the site): pathofexile2.com ignores ?q= and refuses an
  // empty search's id, so the home page cannot carry the status. It is the bare page, and the DOM click
  // runs for a new tab and a saved search; only a stored query (which carries its own status) is left alone.
  assert.ok(!session.includes("'securable'"), 'no second definition')
  assert.ok(/export const tradeHome = \(league\) => `\$\{TRADE_BASE\}\/search\/poe2\//.test(session), 'the home page is the bare search page')
  const ws = readFileSync(new URL('../src/components/WorkspaceView.jsx', import.meta.url), 'utf8')
  assert.ok(/if \(!address\.home \|\| viewUrl !== mountUrl\) return/.test(ws), 'the DOM click runs only on a new tab: every other link carries its status')
  assert.ok(/if \(r === 'clicked'\) clicked = true/.test(ws) && /if\(CLICKED\) return 'waiting'/.test(ws) && /code\.replace\('CLICKED', String\(clicked\)\)/.test(ws), 'the option is clicked once, never again while the page catches up')
})

// Owner, 2026-12-13: PoE2 trade moved to pathofexile2.com/trade (www.pathofexile.com/trade is PoE1's, and live
// search no longer opens on the old /trade2). Links are built for the new site; a link to the old one still reads.
test('links to either site read the same, and the search reopens on pathofexile2.com', async () => {
  const { isAuthBounceUrl } = await import('../src/lib/session.js')
  for (const link of ['https://www.pathofexile.com/trade2/search/poe2/Standard/abc123/live', 'https://pathofexile2.com/trade/search/poe2/Standard/abc123/live']) {
    const p = parseTradeUrl(link)
    assert.deepEqual(p, { type: 'search', slug: 'abc123', live: true }, link)
    assert.equal(tradeUrl(p, 'Standard', p.live), 'https://pathofexile2.com/trade/search/poe2/Standard/abc123/live')
  }
  assert.deepEqual(parseTradeQueryUrl(`https://pathofexile2.com/trade/search/poe2/Standard?q=${encodeURIComponent(Q)}`), { q: Q })
  // The new site signs in by bouncing through both sites' /oauth; coming back with ?code= is the trade page again.
  assert.equal(isAuthBounceUrl('https://pathofexile2.com/oauth/authorize?client_id=internal'), true)
  assert.equal(isAuthBounceUrl('https://www.pathofexile.com/oauth/authorize?client_id=internal'), true)
  assert.equal(isAuthBounceUrl('https://www.pathofexile.com/login'), true)
  // Review, 2026-12-13: the return with ?code= is still the sign-in (the site trades the code for its session
  // next); the Workspace must not replay the row's search into that page.
  assert.equal(isAuthBounceUrl('https://pathofexile2.com/trade/search/poe2/Standard/abc123?code=xyz'), true)
  assert.equal(isAuthBounceUrl('https://pathofexile2.com/trade/search/poe2/Standard?q=%7B%7D&code=xyz'), true)
  assert.equal(isAuthBounceUrl('https://pathofexile2.com/trade/search/poe2/Standard/abc123'), false)
  assert.equal(isAuthBounceUrl('https://pathofexile2.com/trade/search/poe2/Standard?q=%7B%22code%22%3A1%7D'), false, 'a query that mentions code is not a sign-in')
  assert.equal(isAuthBounceUrl('https://pathofexile2.com.evil.io/oauth/authorize'), false)
})

// QA, 2026-12-14: opening the owner's Headhunter row rewrote its saved id. The site re-spells a search as it
// loads it (null bounds on the price, disabled:false on every group); that is the same search, so the row keeps
// the id it has. A search the user changed is a different one.
test('a search the site only re-spelled is the same search; a changed one is not', async () => {
  const { sameSearch, slugOf } = await import('../src/lib/session.js')
  const saved = slugOf({ status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', filters: { trade_filters: { filters: { price: { option: 'divine' } } } } })
  const respelt = slugOf({ name: 'Headhunter', type: 'Heavy Belt', status: { option: 'securable' }, stats: [{ type: 'and', filters: [], disabled: false }], filters: { trade_filters: { filters: { price: { min: null, max: null, option: 'divine' } }, disabled: false } } })
  const changed = slugOf({ status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', filters: { trade_filters: { filters: { price: { max: 10, option: 'divine' } } } } })
  assert.equal(sameSearch(saved, respelt), true)
  assert.equal(sameSearch(saved, saved), true)
  assert.equal(sameSearch(saved, changed), false, 'a price ceiling is a new search')
  assert.equal(sameSearch('oldShortId', 'oldShortId'), true)
  assert.equal(sameSearch('oldShortId', saved), false, 'an id that holds no query is only equal to itself')
})

// Review, 2026-12-14: an id with no status whose filters prune away to nothing made isHomeSlug throw, and it
// now runs for every armed row and in the Live page's render.
test('an id that prunes to nothing at all is an empty search, not a throw', async () => {
  const { isHomeSlug, sameSearch, slugOf } = await import('../src/lib/session.js')
  for (const q of [{ filters: {} }, { stats: [{ type: 'and', filters: [] }], filters: {} }, { status: null, filters: { trade_filters: { filters: { price: { min: null } } } } }]) {
    assert.equal(isHomeSlug(slugOf(q)), true)
  }
  assert.equal(sameSearch(slugOf({ filters: {} }), slugOf({ stats: [] })), true)
})
