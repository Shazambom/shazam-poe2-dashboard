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
import { slugOf, tradeUrl } from '../../src/lib/session.js'
import { _resetPaceForTests, OPEN_GAP_MS } from '../../src/lib/tradePace.js'

const LEAGUE = 'Test League'
const A = slugOf({ status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', filters: { trade_filters: { filters: { price: { option: 'divine' } } } } })
const A_RESPELT = slugOf({ name: 'Headhunter', type: 'Heavy Belt', status: { option: 'securable' }, stats: [{ type: 'and', filters: [], disabled: false }], filters: { trade_filters: { filters: { price: { min: null, max: null, option: 'divine' } }, disabled: false } } })
const A_CHANGED = slugOf({ status: { option: 'securable' }, name: 'Headhunter', type: 'Heavy Belt', filters: { trade_filters: { filters: { price: { max: 10, option: 'divine' } } } } })
const B = slugOf({ status: { option: 'securable' }, type: 'Sapphire Ring' })
const row = (id, name, slug, extra = {}) => ({ id, kind: 'search', name, type: 'search', slug, live: false, auto: false, ...extra })
const guest = () => document.querySelector('webview')
const node = (id) => useWorkspace.getState().nodeById(id)

describe('the Workspace paces the trade page, waits out a lockout, and keeps one live state', () => {
  // The app registers its one tap listener once per module load (useReprice listen): keep it across tests.
  let tapHandler = null
  let navHandler, contents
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
    await act(async () => { vi.advanceTimersByTime(700) })
    act(() => useWorkspace.getState().setActive('b'))
    act(() => useWorkspace.getState().setActive('a'))
    expect(guest()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(OPEN_GAP_MS) })
    expect(guest().getAttribute('src')).toBe(tradeUrl({ type: 'search', slug: A }, LEAGUE, false))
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
})
