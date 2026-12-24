import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { installApiMock } from './setup.js'
import { capitalDirty, useStatus } from '../../src/lib/statusStore.js'
import StashView from '../../src/components/StashView.jsx'

function capitalPayload(entries = { exalted: 100, divine: 50, chaos: 20 }, tab = null) {
  return {
    reference: 'exalted',
    counted_by_default: true,
    group_icons: { Currency: 'exalted' },
    tab,
    rows: Object.entries(entries).map(([currency, qty]) => ({
      currency, qty, value_ref: qty, realizable_ref: qty, arbitrage: true,
    })),
  }
}

describe('StashView Currency stash tab auto-sync lifecycle', () => {
  let capitalState
  let tabMeta

  beforeEach(async () => {
    localStorage.clear()
    capitalDirty.clear()
    capitalState = { exalted: 100, divine: 50, chaos: 20 }
    tabMeta = null
    window.poe2desktop.sales.fetch = vi.fn(async () => ({ ok: true, new: 0, total: 0, credited: 0, added: {} }))
    window.poe2desktop.connectSession = vi.fn(async () => ({ ok: true, message: 'Connected' }))
    window.poe2desktop.currencyTab = {
      look: vi.fn(async () => ({ ok: true, ready: false, state: 'none', total: 0 })),
      apply: vi.fn(async () => ({ ok: true, state: 'ok', tab: 'Vault', at: new Date().toISOString(), changed: {}, previous: {} })),
      cancel: vi.fn(async () => ({ ok: true })),
    }
    installApiMock({
      '/api/status': () => ({ league: 'TabTest', session: { connected: true } }),
      '/api/capital': (_url, init, body) => {
        if ((init?.method || 'GET').toUpperCase() === 'PUT') {
          capitalState = { ...(body?.entries || {}) }
        }
        return capitalPayload(capitalState, tabMeta)
      },
      '/api/sales': () => ({ rows: [], leagues: [] }),
    })
    useStatus.setState({ capitalSaving: false, capitalStale: false, salesFetching: false })
    await useStatus.getState().refresh()
  })

  afterEach(() => {
    cleanup()
    capitalDirty.clear()
    useStatus.setState({ capitalSaving: false, capitalStale: false, salesFetching: false })
    vi.restoreAllMocks()
  })

  it('syncs public Currency tab, reloads capital, retires strip, and renders Vault chip', async () => {
    const syncedAt = new Date().toISOString()
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 42, count: 42 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => {
      capitalState = { ...capitalState, divine: 159, exalted: 248 }
      tabMeta = { name: 'Vault', at: syncedAt }
      return { ok: true, state: 'ok', tab: 'Vault', at: syncedAt, changed: { divine: 159, exalted: 248 }, previous: { divine: 50, exalted: 100 } }
    })

    render(<StashView league="LeagueSyncOk" />)
    await waitFor(() => {
      expect(screen.getByDisplayValue('159')).toBeTruthy()
      expect(screen.getByDisplayValue('248')).toBeTruthy()
    })
    expect(screen.getByText(/Vault/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /I've made it public/i })).toBeNull()
  })

  it('does not hold autosave during slow look() and cancels on league change and unmount', async () => {
    let resolveLook
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => { resolveLook = r }))

    const { rerender, unmount } = render(<StashView league="LeagueSlowA" />)
    await waitFor(() => expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1))
    expect(useStatus.getState().salesFetching).toBe(false)

    rerender(<StashView league="LeagueSlowB" />)
    expect(window.poe2desktop.currencyTab.cancel).toHaveBeenCalled()

    if (resolveLook) resolveLook({ ok: false, error: 'cancelled' })
    unmount()
    expect(window.poe2desktop.currencyTab.cancel.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('treats auth failure as reconnectable even when session.connected is true and retries immediately after connect', async () => {
    const syncedAt = new Date().toISOString()
    let calls = 0
    window.poe2desktop.currencyTab.look = vi.fn(async () => {
      calls++
      if (calls === 1) return { ok: false, error: 'auth', status: 401 }
      return { ok: true, ready: true, state: 'ready', total: 42, count: 42 }
    })
    window.poe2desktop.currencyTab.apply = vi.fn(async () => {
      capitalState = { ...capitalState, divine: 159 }
      tabMeta = { name: 'Vault', at: syncedAt }
      return { ok: true, state: 'ok', tab: 'Vault', at: syncedAt, changed: { divine: 159 }, previous: { divine: 50 } }
    })

    render(<StashView league="LeagueAuthRetry" />)
    const btn = await screen.findByRole('button', { name: /Connect PoE account/i })
    fireEvent.click(btn)

    await waitFor(() => {
      expect(window.poe2desktop.connectSession).toHaveBeenCalledTimes(1)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
      expect(screen.getByDisplayValue('159')).toBeTruthy()
    })
  })

  it("shows setup strip on none, and 'I've made it public' retries tab only without spending trade-history", async () => {
    const syncedAt = new Date().toISOString()
    let calls = 0
    window.poe2desktop.currencyTab.look = vi.fn(async () => {
      calls++
      if (calls === 1) return { ok: true, ready: false, state: 'none', total: 0 }
      return { ok: true, ready: true, state: 'ready', total: 42, count: 42 }
    })
    window.poe2desktop.currencyTab.apply = vi.fn(async () => {
      capitalState = { ...capitalState, divine: 159 }
      tabMeta = { name: 'Vault', at: syncedAt }
      return { ok: true, state: 'ok', tab: 'Vault', at: syncedAt, changed: { divine: 159 }, previous: { divine: 50 } }
    })

    render(<StashView league="LeagueDiscover" />)
    const pubBtn = await screen.findByRole('button', { name: /I've made it public/i })
    const salesBefore = window.poe2desktop.sales.fetch.mock.calls.length
    fireEvent.click(pubBtn)

    await waitFor(() => {
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
      expect(screen.getByText(/Vault/)).toBeTruthy()
    })
    expect(window.poe2desktop.sales.fetch.mock.calls.length).toBe(salesBefore)
  })

  it('persists setup strip dismissal in localStorage across remounts', async () => {
    const { unmount } = render(<StashView league="LeagueDismiss" />)
    const dismiss = await screen.findByRole('button', { name: /Dismiss/i })
    fireEvent.click(dismiss)
    expect(screen.queryByRole('button', { name: /I've made it public/i })).toBeNull()
    expect(localStorage.getItem('arbiter:stash-tab-tip')).toBe('1')
    unmount()

    render(<StashView league="LeagueDismiss" />)
    await waitFor(() => expect(screen.getByLabelText('Divine Orb held')).toBeTruthy())
    expect(screen.queryByRole('button', { name: /I've made it public/i })).toBeNull()
  })

  it('skips automatic look on remount/reload when persisted tab syncedAt is within cooldown', async () => {
    const recentAt = new Date(Date.now() - 2 * 60_000).toISOString()
    tabMeta = { name: 'Vault', at: recentAt }
    useStatus.setState({ capital: capitalPayload(capitalState, tabMeta) })
    render(<StashView league="LeagueRecentReload" />)
    await waitFor(() => expect(screen.getByText(/Vault ·/)).toBeTruthy())
    await new Promise(r => { setTimeout(r, 30) })
    expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()
  })

  it('never hits currencyTab.look automatically when disconnected and does not retry when connectSession fails', async () => {
    useStatus.setState({ status: { league: 'LeagueDisconnected', session: { connected: false } }, capital: capitalPayload(capitalState, null) })
    window.poe2desktop.connectSession = vi.fn(async () => ({ ok: false, message: 'Cancelled' }))
    render(<StashView league="LeagueDisconnected" />)
    const connectBtn = await screen.findByRole('button', { name: /Connect PoE account/i })
    expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()

    fireEvent.click(connectBtn)
    await waitFor(() => expect(window.poe2desktop.connectSession).toHaveBeenCalledTimes(1))
    await new Promise(r => { setTimeout(r, 30) })
    expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()
  })

  it('clears stale auth state after reconnecting via another screen while StashView was unmounted', async () => {
    const { connectSession } = await import('../../src/lib/session.js')
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: false, error: 'auth', status: 401 }))
    const { unmount } = render(<StashView league="LeagueOtherConnect" />)
    await screen.findByRole('button', { name: /Connect PoE account/i })
    unmount()

    // User reconnects in Merchant or Top Bar while StashView is unmounted (connected was already true)
    window.poe2desktop.connectSession = vi.fn(async () => ({ ok: true, message: 'Connected' }))
    await connectSession()
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 1, count: 1 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', at: new Date().toISOString(), changed: {}, previous: {},
    }))

    render(<StashView league="LeagueOtherConnect" />)
    await waitFor(() => expect(screen.getByText(/Vault ·/)).toBeTruthy())
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
  })

  it('shows multi-tab chip and lets user add/remove custom tracked tab names with 0-request cached reapply', async () => {
    const syncedAt = new Date().toISOString()
    let savedPatch = null
    installApiMock({
      '/api/status': () => ({ league: 'LeagueCustomTabs', session: { connected: true } }),
      '/api/settings': (_url, init, body) => {
        if ((init?.method || 'GET').toUpperCase() === 'PUT') {
          savedPatch = body?.patch || {}
          return { league: 'LeagueCustomTabs', reference: 'exalted', stash_sync_tabs: savedPatch.stash_sync_tabs || [] }
        }
        return { league: 'LeagueCustomTabs', reference: 'exalted', stash_sync_tabs: savedPatch?.stash_sync_tabs || [] }
      },
      '/api/capital': (_url, init, body) => {
        if ((init?.method || 'GET').toUpperCase() === 'PUT') capitalState = { ...(body?.entries || {}) }
        return capitalPayload(capitalState, tabMeta)
      },
      '/api/sales': () => ({ rows: [], leagues: [] }),
    })
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 50, count: 50 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async (p) => {
      const tabs = p?.reuse ? ['Vault', '23', 'Dump'] : ['Vault', '23']
      capitalState = { ...capitalState, chaos: p?.reuse ? 90 : 50 }
      tabMeta = { name: 'Vault', tabs, at: syncedAt }
      return { ok: true, state: 'ok', tab: 'Vault', tabs, at: syncedAt, changed: { chaos: capitalState.chaos }, previous: {} }
    })

    await useStatus.getState().loadSettings()
    render(<StashView league="LeagueCustomTabs" />)
    const chip = await screen.findByRole('button', { name: /2 tabs/i })
    fireEvent.click(chip)

    const input = await screen.findByLabelText(/Custom stash tab name/i)
    fireEvent.change(input, { target: { value: 'Dump' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => {
      expect(savedPatch?.stash_sync_tabs).toEqual(['Dump'])
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledWith(expect.objectContaining({ league: 'LeagueCustomTabs', reuse: true }))
      expect(screen.getByDisplayValue('90')).toBeTruthy()
      expect(screen.getByRole('button', { name: /3 tabs/i })).toBeTruthy()
    })
    // Reapply used cached snapshot -> look() was NOT called a second time
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

    // Remove the custom tab
    const rmBtn = screen.getByRole('button', { name: /Remove Dump/i })
    fireEvent.click(rmBtn)
    await waitFor(() => {
      expect(savedPatch?.stash_sync_tabs).toEqual([])
    })
  })

  it('inline Stash refresh button triggers both sales history fetch and incremental forced stash tab sync', async () => {
    const syncedAt = new Date().toISOString()
    tabMeta = { name: 'Vault', tabs: ['Vault'], at: syncedAt }
    useStatus.setState({ capital: capitalPayload(capitalState, tabMeta) })
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 42, count: 42 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: syncedAt, changed: {}, previous: {},
    }))

    render(<StashView league="LeagueInlineRefresh" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /Vault/i })).toBeTruthy())
    const salesBefore = window.poe2desktop.sales.fetch.mock.calls.length
    const lookBefore = window.poe2desktop.currencyTab.look.mock.calls.length

    const refreshBtn = screen.getByTitle(/Refresh sales history and stash tabs/i)
    fireEvent.click(refreshBtn)

    await waitFor(() => {
      expect(window.poe2desktop.sales.fetch.mock.calls.length).toBe(salesBefore + 1)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(lookBefore + 1)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenLastCalledWith({ league: 'LeagueInlineRefresh', full: false })
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenLastCalledWith({ league: 'LeagueInlineRefresh', force: true, reuse: false })
    })
  })

  it('hides Tracked tabs chip during auth error and clears chip when cached reapply returns none', async () => {
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: false, error: 'auth', status: 401 }))
    const { unmount } = render(<StashView league="LeagueAuthHideChip" />)
    await screen.findByRole('button', { name: /Connect PoE account/i })
    expect(screen.queryByRole('button', { name: /Tracked tabs/i })).toBeNull()
    unmount()

    const syncedAt = new Date().toISOString()
    let savedTabs = ['Dump']
    installApiMock({
      '/api/status': () => ({ league: 'LeagueReapplyNone', session: { connected: true } }),
      '/api/settings': (_url, init, body) => {
        if ((init?.method || 'GET').toUpperCase() === 'PUT') savedTabs = body?.patch?.stash_sync_tabs || []
        return { league: 'LeagueReapplyNone', reference: 'exalted', stash_sync_tabs: savedTabs }
      },
      '/api/capital': () => capitalPayload(capitalState, tabMeta),
      '/api/sales': () => ({ rows: [], leagues: [] }),
    })
    tabMeta = { name: 'Dump', tabs: ['Dump'], at: syncedAt }
    useStatus.setState({ capital: capitalPayload(capitalState, tabMeta) })
    await useStatus.getState().loadSettings()
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => {
      tabMeta = null
      return { ok: true, state: 'none', tab: null, tabs: [], at: null, changed: {}, previous: {} }
    })

    render(<StashView league="LeagueReapplyNone" />)
    const chip = await screen.findByRole('button', { name: /Dump ·/i })
    fireEvent.click(chip)
    fireEvent.click(await screen.findByRole('button', { name: /Remove Dump/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /I've made it public/i })).toBeTruthy()
      expect(screen.queryByRole('button', { name: /Dump ·/i })).toBeNull()
    })
  })
})
