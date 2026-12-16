// QA, 2026-12-14 (the owner's beta report, reproduced in a rate-limited state):
//  1. two saved rows opened a second apart got the account locked out, and the app said nothing;
//  2. during the lockout every row showed an empty form and stayed empty until Reload;
//  3. opening a row rewrote its saved id with the site's re-spelling of the same search;
//  4. the site's own "Activate Live Search" and the Live page's Go live were two states with two indicators.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { installApiMock } from './setup.js'
import WorkspaceView from '../../src/components/WorkspaceView.jsx'
import { useWorkspace } from '../../src/lib/workspaceStore.js'
import { slugOf, queryOfSlug, tradeUrl } from '../../src/lib/session.js'
import { _resetPaceForTests, OPEN_GAP_MS } from '../../src/lib/tradePace.js'

const LEAGUE = 'Test League'
const A = slugOf({ status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', filters: { trade_filters: { filters: { price: { option: 'divine' } } } } })
const A_RESPELT = slugOf({ name: 'Headhunter', type: 'Heavy Belt', status: { option: 'securable' }, stats: [{ type: 'and', filters: [], disabled: false }], filters: { trade_filters: { filters: { price: { min: null, max: null, option: 'divine' } }, disabled: false } } })
const A_CHANGED = slugOf({ status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', filters: { trade_filters: { filters: { price: { max: 10, option: 'divine' } } } } })
const B = slugOf({ status: { option: 'securable' }, type: 'Sapphire Ring' })
const row = (id, name, slug, extra = {}) => ({ id, kind: 'search', name, type: 'search', slug, live: false, auto: false, ...extra })
const guest = () => document.querySelector('webview:not([hidden])')
const allGuests = () => [...document.querySelectorAll('webview')]
const node = (id) => useWorkspace.getState().nodeById(id)

describe('the Workspace paces the trade page, waits out a lockout, and keeps one live state', () => {
  // The app registers its one tap listener once per module load (useReprice listen): keep it across tests.
  let tapHandler = null
  let navHandler, sessionReloadHandler, contents
  const tap = (e) => act(() => tapHandler(e))
  const nav = (url) => act(async () => navHandler({ wcId: 79, phase: 'nav', url }))
  const open = (tree, activeId) => {
    useWorkspace.getState().hydrate({ version: 2, activeId, layout: { collapsed: true }, openTabs: [], tree })
    return render(<WorkspaceView league={LEAGUE} visible />)
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    installApiMock({ '/api/strategy/calc': { calc: null, prices: {}, uses: [] } })
    if (!tapHandler) window.poe2desktop.trade.onTap = vi.fn((cb) => { tapHandler = cb; return () => {} })
    window.poe2desktop.trade.onWebviewNav = vi.fn((cb) => { navHandler = cb; return () => {} })
    window.poe2desktop.trade.onSessionReload = vi.fn((cb) => { sessionReloadHandler = cb; return () => {} })
    window.poe2desktop.trade.listingsCancel = vi.fn(async () => ({ ok: true }))
    contents = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getWebContentsId')
    Object.defineProperty(HTMLElement.prototype, 'getWebContentsId', { configurable: true, value: () => 79 })
    _resetPaceForTests(OPEN_GAP_MS)
  })
  afterEach(() => {
    vi.useRealTimers()
    if (contents) Object.defineProperty(HTMLElement.prototype, 'getWebContentsId', contents)
    else Reflect.deleteProperty(HTMLElement.prototype, 'getWebContentsId')
  })

  it('holds a second saved row opened straight after the first, then opens it', async () => {
    open([row('a', 'Headhunter', A), row('b', 'Ring', B), row('c', 'Ring 2', A_CHANGED)], 'a')
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))
    await act(async () => { vi.advanceTimersByTime(700) })
    act(() => useWorkspace.getState().setActive('b'))
    expect(guest()).toBeNull()
    expect(screen.getByText('Opening…')).toBeTruthy()
    act(() => useWorkspace.getState().setActive('c'))   // a row passed over while waiting is never loaded
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS - 800) })
    expect(guest()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(200) })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A_CHANGED }, LEAGUE, false))
    expect(screen.queryByText('Opening…')).toBeNull()
  })

  it('says the site is limiting requests, with the wait, and reopens the row it refused when the wait ends', async () => {
    open([row('a', 'Headhunter', A), row('b', 'Ring', B)], 'a')
    const first = guest()
    await tap({ kind: 'limited', wcId: 79, policy: 'trade-search', load: true, retryAfterS: 60 })
    expect(screen.getByRole('status').textContent).toMatch(/The trade site is limiting requests.*This search opens in 61 s\./)
    await act(async () => { vi.advanceTimersByTime(20000) })
    expect(screen.getByRole('status').textContent).toMatch(/in 41 s\./)
    act(() => useWorkspace.getState().setActive('b'))    // another row during the lockout waits too
    expect(guest()).toBeNull()
    act(() => useWorkspace.getState().setActive('a'))
    await act(async () => { vi.advanceTimersByTime(42000) })
    expect(screen.queryByText(/limiting requests/)).toBeNull()
    expect(guest()).not.toBe(first)
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))
  })

  it('leaves the page alone when a search the user ran was the one refused', async () => {
    open([row('a', 'Headhunter', A)], 'a')
    const first = guest()
    await tap({ kind: 'limited', wcId: 79, policy: 'trade-search', load: false, retryAfterS: 5 })
    expect(screen.getByRole('status').textContent).toMatch(/Search again in 6 s\./)
    await act(async () => { vi.advanceTimersByTime(7000) })
    expect(screen.queryByText(/limiting requests/)).toBeNull()
    expect(guest()).toBe(first)
  })

  it('keeps a row\'s saved id when the site only re-spells its search; a changed search is saved', async () => {
    open([row('a', 'Headhunter', A)], 'a')
    await nav(tradeUrl({ type: 'search', slug: A_RESPELT }, LEAGUE, false))
    expect(node('a').slug).toBe(A)
    await nav(tradeUrl({ type: 'search', slug: A_CHANGED }, LEAGUE, false))
    expect(node('a').slug).toBe(A_CHANGED)
  })

  it('going back to the row just left is a new load, held like any other, in a lockout too', async () => {
    open([row('a', 'Headhunter', A), row('b', 'Ring', B)], 'a')
    const first = guest()
    await act(async () => { vi.advanceTimersByTime(700) })
    act(() => useWorkspace.getState().setActive('b'))
    expect(guest()).toBeNull()
    // Healthy opened rows stay cached (last 10): returning to `a` is instant with the same webview and 0 wait.
    act(() => useWorkspace.getState().setActive('a'))
    expect(guest()).toBe(first)
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))
    expect(screen.queryByText('Opening…')).toBeNull()
    // If `a`'s load was refused in a lockout, leaving and coming back evicts the broken page and holds it.
    await tap({ kind: 'limited', wcId: 79, policy: 'trade-search', load: true, retryAfterS: 60 })
    act(() => useWorkspace.getState().setActive('b'))
    act(() => useWorkspace.getState().setActive('a'))
    expect(guest()).toBeNull()
    expect(screen.getByRole('status').textContent).toMatch(/This search opens in/)
  })

  it('the site\'s own live button arms the row like Go live and leaves one search running; no separate live flag', async () => {
    // A row stored with the old page-address flag: it is not a state any more, so nothing shows or mounts live.
    open([row('a', 'Headhunter', A, { live: true }), row('b', 'Ring', B)], 'a')
    const first = guest()
    expect(first.getAttribute('src')).not.toMatch(/\/live$/)
    expect(document.querySelector('.ws-chip.live')).toBeNull()
    await nav(tradeUrl({ type: 'search', slug: A }, LEAGUE, true))   // the user pressed the site's Activate Live Search
    expect(node('a')).toMatchObject({ armed: true, live: false, slug: A })
    expect(document.querySelector('.ws-chip.live')).toBeTruthy()
    // The page is taken off /live (the app's engine runs the search): it would fetch every listing a second time.
    expect(guest()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    expect(guest()).not.toBe(first)
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))
    // Ordinary searches in the page never stop a live row.
    await nav(tradeUrl({ type: 'search', slug: A_CHANGED }, LEAGUE, false))
    expect(node('a')).toMatchObject({ armed: true, slug: A_CHANGED })
  })

  // Neon's review, 2026-12-14.
  it('is never left on the site\'s live page: an EE2 History row, a search with no filters, a duplicate', async () => {
    const EMPTY = slugOf({ status: { option: 'securable' }, stats: [{ type: 'and', filters: [] }] })
    open([
      { id: 'hist', kind: 'folder', name: 'ExiledExchange2 History', sys: 'ee2-history', open: false, children: [row('h1', 'Doom Band', '', { q: JSON.stringify({ query: { status: { option: 'securable' }, type: 'Sapphire Ring' } }), ts: Date.now() })] },
      row('a', 'Headhunter', A), row('dup', 'Headhunter copy', A), row('blank', 'New search', ''),
    ], 'h1')
    for (const [id, url] of [['h1', tradeUrl({ type: 'search', slug: B }, LEAGUE, true)], ['dup', tradeUrl({ type: 'search', slug: A }, LEAGUE, true)], ['blank', tradeUrl({ type: 'search', slug: EMPTY }, LEAGUE, true)]]) {
      act(() => useWorkspace.getState().setActive(id))
      await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
      const before = guest()
      expect(before).toBeTruthy()
      await nav(url)
      await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
      expect(guest()).not.toBe(before)
      expect(guest().getAttribute('src')).not.toMatch(/\/live$/)
    }
    expect(node('blank').armed).toBeFalsy()
    expect(node('h1').armed).toBeFalsy()
  })

  it('a league change is a paced load like any other, and nothing loads before the league is known', async () => {
    useWorkspace.getState().hydrate({ version: 2, activeId: 'a', layout: { collapsed: true }, openTabs: [], tree: [row('a', 'Headhunter', A)] })
    const view = render(<WorkspaceView league="" visible />)
    expect(guest()).toBeNull()                                   // the status has not arrived: no address to load
    view.rerender(<WorkspaceView league={LEAGUE} visible />)
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))
    await act(async () => { vi.advanceTimersByTime(1000) })
    view.rerender(<WorkspaceView league="Standard" visible />)
    expect(guest()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, 'Standard', false))
  })

  it('shows live only on a row whose search runs; the banner never promises a reopen for another tab', async () => {
    const EMPTY = slugOf({ status: { option: 'securable' }, stats: [{ type: 'and', filters: [] }] })
    open([row('e', 'New search', EMPTY, { armed: true }), row('a', 'Headhunter', A), row('blank', 'Blank', '')], 'e')
    expect(document.querySelector('.ws-chip.live')).toBeNull()
    act(() => useWorkspace.getState().setActive('a'))
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    await tap({ kind: 'limited', wcId: 79, policy: 'trade-search', load: true, retryAfterS: 60 })
    expect(screen.getByRole('status').textContent).toMatch(/This search opens in/)
    Object.defineProperty(HTMLElement.prototype, 'getWebContentsId', { configurable: true, value: () => 80 })
    act(() => useWorkspace.getState().setActive('blank'))        // a new tab: it loads at once and is not the refused one
    expect(guest()).toBeTruthy()
    expect(screen.getByRole('status').textContent).toMatch(/Search again in/)
  })

  it('shows a live pace countdown for an uncached row and switches instantly back to a cached row without waiting', async () => {
    const gapS = Math.ceil(OPEN_GAP_MS / 1000)
    open([row('a', 'Headhunter', A), row('b', 'Ring', B)], 'a')
    const first = guest()
    // Simulate sitting idle for 1 hour before switching: countdown must never flash 3600+ s.
    await act(async () => { vi.advanceTimersByTime(3_600_000) })
    await act(async () => { useWorkspace.getState().setActive('b') })
    const second = guest()
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
    await act(async () => { vi.advanceTimersByTime(1000) })
    await act(async () => { useWorkspace.getState().addSearch(null, { type: 'search', slug: A_CHANGED, live: false }, 'Third') })
    const thirdId = useWorkspace.getState().tree.at(-1).id
    await act(async () => { useWorkspace.getState().setActive(thirdId) })
    expect(guest()).toBeNull()
    expect(screen.getByText(new RegExp(`Opening in ${gapS - 1} s`))).toBeTruthy()
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(screen.getByText(new RegExp(`Opening in ${gapS - 3} s`))).toBeTruthy()
    // Switching back to cached `a` is immediate and does not reset the cooldown clock.
    await act(async () => { useWorkspace.getState().setActive('a') })
    expect(guest()).toBe(first)
    expect(screen.queryByText(/Opening in/)).toBeNull()
    // Returning to `thirdId` after the remaining cooldown opens it immediately while keeping `a` and `b` cached.
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS - 2900) })
    await act(async () => { useWorkspace.getState().setActive(thirdId) })
    expect(guest()).toBeTruthy()
    expect(allGuests().length).toBe(3)
    await act(async () => { useWorkspace.getState().setActive('a') })
    expect(guest()).toBe(first)
  })

  it('keeps up to 10 opened searches cached in stable DOM order and evicts the least recently used on the 11th', async () => {
    const rows = Array.from({ length: 11 }, (_, i) => row(`r${i + 1}`, `Search ${i + 1}`, slugOf({ status: { option: 'securable' }, type: `Item ${i + 1}` })))
    open(rows, 'r1')
    const domByRow = new Map([['r1', guest()]])
    for (let i = 2; i <= 10; i++) {
      await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
      act(() => useWorkspace.getState().setActive(`r${i}`))
      domByRow.set(`r${i}`, guest())
    }
    expect(allGuests().length).toBe(10)
    // Touch r1 so it becomes MRU; DOM order must stay identical (no node re-insertion).
    act(() => useWorkspace.getState().setActive('r1'))
    expect(guest()).toBe(domByRow.get('r1'))
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'])
    // Opening the 11th search evicts r2 (LRU), keeping r1 and preserving existing DOM nodes.
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    act(() => useWorkspace.getState().setActive('r11'))
    expect(allGuests().length).toBe(10)
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['r1', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11'])
    expect(allGuests()[0]).toBe(domByRow.get('r1'))
  })

  it('evicts a cached search on delete, league change, or reload without evicting other cached searches', async () => {
    const view = open([row('a', 'Headhunter', A), row('b', 'Ring', B)], 'a')
    const firstA = guest()
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    act(() => useWorkspace.getState().setActive('b'))
    const firstB = guest()
    expect(allGuests().length).toBe(2)

    // Reloading `b` evicts only `b`, leaving `a` cached and instant.
    const reloadBtn = screen.getByRole('button', { name: 'Reload' })
    act(() => { reloadBtn.click() })
    expect(guest()).toBeNull()
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['a'])
    act(() => useWorkspace.getState().setActive('a'))
    expect(guest()).toBe(firstA)
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    act(() => useWorkspace.getState().setActive('b'))
    expect(guest()).not.toBe(firstB)

    // Deleting `a` immediately evicts `a` from the pool.
    act(() => useWorkspace.getState().remove('a'))
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['b'])

    // Switching league evicts cached entries from the old league.
    view.rerender(<WorkspaceView league="Standard" visible />)
    expect(allGuests().length).toBe(0)
  })

  it('preserves TAP evidence across cached row switches and drops it when the webview is evicted', async () => {
    installApiMock({ '/api/strategy/calc': { calc: null, prices: { divine: 1, chaos: 0.05 }, uses: [] } })
    const setWcId = (el, id) => Object.defineProperty(el, 'getWebContentsId', { configurable: true, value: () => id })
    open([row('a', 'Headhunter', A), row('b', 'Ring', B)], 'a')
    const wvA = guest()
    setWcId(wvA, 501)
    const urlA = tradeUrl({ type: 'search', slug: A }, LEAGUE, false)
    await act(async () => navHandler({ wcId: 501, phase: 'stop', url: urlA }))
    await tap({ kind: 'options', wcId: 501, price: [{ id: 'divine', text: 'Divine Orb' }, { id: 'chaos', text: 'Chaos Orb' }] })
    await tap({ kind: 'search', wcId: 501, league: LEAGUE, id: 'S501', body: { query: queryOfSlug(A), sort: { price: 'asc' } }, ids: [] })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByRole('button', { name: 'Find cheapest' })).toBeTruthy()

    // Switch to `b`, advance past the 5-min recentFor TTL, and switch back to cached `a`:
    // `Find cheapest` returns immediately from wvA's live TAP page (not dropped on row switch).
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    act(() => useWorkspace.getState().setActive('b'))
    setWcId(guest(), 502)
    expect(screen.queryByRole('button', { name: 'Find cheapest' })).toBeNull()
    await act(async () => { vi.advanceTimersByTime(6 * 60_000) })
    act(() => useWorkspace.getState().setActive('a'))
    expect(guest()).toBe(wvA)
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByRole('button', { name: 'Find cheapest' })).toBeTruthy()

    // Reloading `a` unmounts wvA and calls dropTapPage(501), so even with the same wcId + navUrl, old TAP state is gone.
    act(() => { screen.getByRole('button', { name: 'Reload' }).click() })
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    setWcId(guest(), 501)
    await act(async () => navHandler({ wcId: 501, phase: 'stop', url: urlA }))
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.queryByRole('button', { name: 'Find cheapest' })).toBeNull()
  })

  it('loads the real saved search when transitioning from home/blank/unloaded and survives dangling activeId without looping', async () => {
    // Cold load: mounted while loaded=false, then loadWorkspace() fetches and hydrates a saved activeId (C1).
    installApiMock({
      '/api/strategy/calc': { calc: null, prices: {}, uses: [] },
      '/api/trading/workspace': {
        workspace: {
          version: 2,
          activeId: 'a',
          layout: { collapsed: true },
          openTabs: [],
          tree: [row('a', 'Headhunter', A), row('b', 'Ring', B), row('blank', 'New search', '')],
        },
      },
    })
    useWorkspace.setState({ loaded: false, loadError: null, tree: [], activeId: null, nodeTicks: {} })
    render(<WorkspaceView league={LEAGUE} visible />)
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))

    // Switching from blank home tab to uncached saved search `b` during cooldown must hold `b` (never cache tradeHome under `b`).
    await act(async () => { useWorkspace.getState().setActive('blank') })
    expect(guest().getAttribute('src')).toBe(`https://pathofexile2.com/trade/search/poe2/${encodeURIComponent(LEAGUE)}`)
    await act(async () => { useWorkspace.getState().setActive('b') })
    expect(guest()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: B }, LEAGUE, false))

    // Dangling activeId (e.g. expired/replaced EE2 history row) must normalize cleanly with no infinite render loop (C2).
    await act(async () => { useWorkspace.getState().setActive('does-not-exist') })
    expect(guest().getAttribute('src')).toBe(`https://pathofexile2.com/trade/search/poe2/${encodeURIComponent(LEAGUE)}`)
  })

  it('evicts background /live tabs immediately, handles session reload without bursting, and isolates per-node reprice/undo', async () => {
    const setWcId = (el, id) => Object.defineProperty(el, 'getWebContentsId', { configurable: true, value: () => id })
    open([row('a', 'Headhunter', A), row('b', 'Ring', B), row('c', 'Belt 2', A_CHANGED)], 'a')
    const wvA = guest()
    setWcId(wvA, 601)
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    await act(async () => { useWorkspace.getState().setActive('b') })
    const wvB = guest()
    setWcId(wvB, 602)
    expect(allGuests().length).toBe(2)

    // C4: Background tab `a` navigating to /live is evicted immediately without disturbing active `b`.
    await act(async () => navHandler({ wcId: 601, phase: 'nav', url: tradeUrl({ type: 'search', slug: A }, LEAGUE, true) }))
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['b'])
    expect(guest()).toBe(wvB)

    // Re-cache `a`, then test C5: repricing `b` and clicking Undo on `b` while on `a` evicts `b` without evicting `a`.
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    await act(async () => { useWorkspace.getState().setActive('a') })
    const wvA2 = guest()
    setWcId(wvA2, 603)
    const prevB = useWorkspace.getState().repriceSearch('b', { slug: A_CHANGED })
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A_CHANGED }, LEAGUE, false))
    // Switch back to `a` — still the exact same cached DOM node (reprice on `b` did NOT invalidate `a`!).
    await act(async () => { useWorkspace.getState().setActive('a') })
    expect(guest()).toBe(wvA2)
    // Undo reprice on inactive `b`: `b` is immediately evicted from the pool while `a` stays cached.
    await act(async () => { useWorkspace.getState().restoreSearch('b', prevB) })
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['a'])
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    await act(async () => { useWorkspace.getState().setActive('b') })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: B }, LEAGUE, false))

    // C3: Session reconnect evicts all cached tabs and only reloads the 1 active visible tab (never bursts 2+ tabs).
    expect(allGuests().length).toBe(2)
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    await act(async () => { sessionReloadHandler() })
    expect(allGuests().map(el => el.dataset.nodeId)).toEqual(['b'])
  })

  it('keeps Reprice / Find cheapest working when switching directly between two cached duplicate rows with the same URL (C6)', async () => {
    installApiMock({ '/api/strategy/calc': { calc: null, prices: { divine: 1, chaos: 0.05 }, uses: [] } })
    const setWcId = (el, id) => Object.defineProperty(el, 'getWebContentsId', { configurable: true, value: () => id })
    const urlA = tradeUrl({ type: 'search', slug: A }, LEAGUE, false)
    open([row('a', 'Headhunter', A), row('a2', 'Headhunter copy', A)], 'a')
    setWcId(guest(), 701)
    await act(async () => navHandler({ wcId: 701, phase: 'stop', url: urlA }))
    await tap({ kind: 'options', wcId: 701, price: [{ id: 'divine', text: 'Divine Orb' }, { id: 'chaos', text: 'Chaos Orb' }] })
    await tap({ kind: 'search', wcId: 701, league: LEAGUE, id: 'S701', body: { query: queryOfSlug(A), sort: { price: 'asc' } }, ids: [] })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByRole('button', { name: 'Find cheapest' })).toBeTruthy()

    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    await act(async () => { useWorkspace.getState().setActive('a2') })
    setWcId(guest(), 702)
    await act(async () => navHandler({ wcId: 702, phase: 'stop', url: urlA }))
    await tap({ kind: 'search', wcId: 702, league: LEAGUE, id: 'S702', body: { query: queryOfSlug(A), sort: { price: 'asc' } }, ids: [] })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByRole('button', { name: 'Find cheapest' })).toBeTruthy()

    // Switch directly from `a2` back to `a` (identical navUrl string!) -> Find cheapest must remain active.
    await act(async () => { useWorkspace.getState().setActive('a') })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByRole('button', { name: 'Find cheapest' })).toBeTruthy()
  })
})
