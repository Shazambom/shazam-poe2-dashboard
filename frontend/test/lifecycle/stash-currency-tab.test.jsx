import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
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
    let resolveSecondLook
    let calls = 0
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => {
      calls++
      if (calls === 1) resolveLook = r
      else resolveSecondLook = r
    }))
    const syncedAt = new Date().toISOString()
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: syncedAt, changed: {}, previous: {},
    }))
    useStatus.setState({ status: { league: 'LeagueSlowB', session: { connected: true } } })

    const { rerender, unmount } = render(<StashView league="LeagueSlowA" />)
    await waitFor(() => expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1))
    expect(useStatus.getState().salesFetching).toBe(false)

    // Switching leagues MUST cancel LeagueSlowA's look
    rerender(<StashView league="LeagueSlowB" />)
    expect(window.poe2desktop.currencyTab.cancel).toHaveBeenCalledTimes(1)
    if (resolveLook) resolveLook({ ok: false, error: 'cancelled' })

    await waitFor(() => expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2))

    // Unmounting on the same league (e.g. switching to Board) MUST NOT cancel the in-flight sync;
    // when look() finishes, it applies in the background and updates store tab.at.
    unmount()
    expect(window.poe2desktop.currencyTab.cancel).toHaveBeenCalledTimes(1)

    if (resolveSecondLook) resolveSecondLook({ ok: true, ready: true, state: 'ready', total: 10, count: 10 })
    await waitFor(() => expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledWith({
      league: 'LeagueSlowB', force: false, reuse: false,
    }))
    await waitFor(() => expect(useStatus.getState().capital?.tab?.at).toBe(syncedAt))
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

  it('shows read-only multi-tab roster popover with no manual tab input and emits no undo toast on automatic sync', async () => {
    const syncedAt = new Date().toISOString()
    const { bus } = await import('../../src/lib/api.js')
    const toasts = []
    const off = bus.on((t) => toasts.push(t))
    try {
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 50, count: 50 }))
      window.poe2desktop.currencyTab.apply = vi.fn(async () => {
        const tabs = ['Vault', '23', 'Dump']
        capitalState = { ...capitalState, chaos: 90 }
        tabMeta = { name: 'Vault', tabs, at: syncedAt }
        return { ok: true, state: 'ok', tab: 'Vault', tabs, at: syncedAt, changed: { chaos: 90 }, previous: { chaos: 20 } }
      })

      render(<StashView league="LeagueReadOnlyRoster" />)
      const chip = await screen.findByRole('button', { name: /3 tabs/i })
      fireEvent.click(chip)

      const dialog = await screen.findByRole('dialog', { name: /Synced stash tabs/i })
      expect(chip.getAttribute('aria-controls')).toBe(dialog.id)
      expect(dialog.textContent).toMatch(/Synced tabs \(3\)/)
      expect(dialog.textContent).toMatch(/Vault/)
      expect(dialog.textContent).toMatch(/23/)
      expect(dialog.textContent).toMatch(/Dump/)
      expect(dialog.textContent).toMatch(/Currency Exchange items/)
      expect(dialog.textContent).toMatch(/private or set a tab price/i)
      expect(screen.queryByLabelText(/Custom stash tab name/i)).toBeNull()
      expect(screen.queryByRole('button', { name: /Remove/i })).toBeNull()
      expect(toasts.some((t) => t.id === 'stash-tab-sync')).toBe(false)

      // Escape closes the popover and restores focus to the trigger button
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /Synced stash tabs/i })).toBeNull())
      expect(document.activeElement).toBe(chip)

      // Re-open and press / to focus Find in stash; popover must dismiss
      fireEvent.click(chip)
      await screen.findByRole('dialog', { name: /Synced stash tabs/i })
      fireEvent.keyDown(window, { key: '/' })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /Synced stash tabs/i })).toBeNull())
    } finally {
      off()
    }
  })

  it('keeps looking strip active during discovery when apply returns none (e.g. non-Ange support gems only)', async () => {
    window.poe2desktop.currencyTab.look = vi.fn()
      .mockResolvedValueOnce({ ok: true, ready: false, state: 'none', total: 0 })
      .mockResolvedValueOnce({ ok: true, ready: true, state: 'ready', total: 2, count: 2 })
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'none', tab: null, tabs: [], at: null, changed: {}, previous: {},
    }))

    render(<StashView league="LeagueDiscoverNonAnge" />)
    const pubBtn = await screen.findByRole('button', { name: /I've made it public/i })
    fireEvent.click(pubBtn)

    await waitFor(() => expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1))
    expect(screen.getByText(/Looking for your public stash tabs/i)).toBeTruthy()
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

  it('hides tab chip during auth error and when no public tab is synced', async () => {
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: false, error: 'auth', status: 401 }))
    const { unmount } = render(<StashView league="LeagueAuthHideChip" />)
    await screen.findByRole('button', { name: /Connect PoE account/i })
    expect(screen.queryByRole('button', { name: /Tracked tabs/i })).toBeNull()
    unmount()

    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: false, state: 'none', total: 0 }))
    render(<StashView league="LeagueNoneHideChip" />)
    await screen.findByRole('button', { name: /I've made it public/i })
    expect(screen.queryByRole('button', { name: /Tracked tabs/i })).toBeNull()
  })

  it('shows Syncing state on the tab chip while an automatic look is in flight and surfaces failed sync state', async () => {
    const oldAt = new Date(Date.now() - 30 * 60_000).toISOString()
    tabMeta = { name: 'Vault', tabs: ['Vault'], at: oldAt }
    useStatus.setState({ capital: capitalPayload(capitalState, tabMeta) })

    let resolveLook
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => { resolveLook = r }))

    render(<StashView league="LeagueSyncState" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /Vault · Syncing/i })).toBeTruthy())

    resolveLook({ ok: false, error: 'incomplete' })
    await waitFor(() => {
      const chip = screen.getByRole('button', { name: /Vault · Sync failed/i })
      expect(chip.textContent).not.toMatch(/Syncing/)
      expect(chip.textContent).not.toMatch(/30m ago/)
      expect(chip.querySelector('.dot.stale')).toBeTruthy()
    })

    // Opening the popover shows the tracked tabs list without redundant failure prose
    fireEvent.click(screen.getByRole('button', { name: /Vault · Sync failed/i }))
    const dialog = await screen.findByRole('dialog', { name: /Synced stash tabs/i })
    expect(dialog.textContent).toMatch(/Vault/)
    expect(dialog.textContent).not.toMatch(/Last sync failed/i)
  })

  it('cancels abandoned league look across key={league} remounts (C1)', async () => {
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise(() => {}))
    useStatus.setState({ status: { league: 'KeyLeagueA', session: { connected: true } } })
    const { unmount } = render(<StashView key="KeyLeagueA" league="KeyLeagueA" />)
    await waitFor(() => expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1))

    // App.jsx renders <StashTab key={league} /> which unmounts LeagueA and mounts a fresh StashView for LeagueB
    unmount()
    useStatus.setState({ status: { league: 'KeyLeagueB', session: { connected: true } } })
    render(<StashView key="KeyLeagueB" league="KeyLeagueB" />)
    await waitFor(() => expect(window.poe2desktop.currencyTab.cancel).toHaveBeenCalledTimes(1))
  })

  it('shares one apply when switching Stash -> Board -> Stash mid-look without double-apply or expired error (C2)', async () => {
    let resolveLook
    const sharedPromise = new Promise((r) => { resolveLook = r })
    window.poe2desktop.currencyTab.look = vi.fn(() => sharedPromise)
    const syncedAt = new Date().toISOString()
    let applyCount = 0
    window.poe2desktop.currencyTab.apply = vi.fn(async () => {
      applyCount++
      if (applyCount > 1) return { ok: false, error: 'expired' }
      return { ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: syncedAt, changed: {}, previous: {} }
    })
    useStatus.setState({ status: { league: 'RoundTripLeague', session: { connected: true } } })

    const m1 = render(<StashView league="RoundTripLeague" />)
    await waitFor(() => expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1))

    // User switches away and right back to Stash while look() is still in flight
    m1.unmount()
    render(<StashView league="RoundTripLeague" />)

    resolveLook({ ok: true, ready: true, state: 'ready', total: 10, count: 10 })
    await waitFor(() => expect(screen.getByRole('button', { name: /Vault ·/i })).toBeTruthy())
    await new Promise((r) => { setTimeout(r, 30) })
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)
  })

  it('fires syncTab once (not twice) when reconnecting from disconnected with an existing tab (C7/C8)', async () => {
    const oldAt = new Date(Date.now() - 30 * 60_000).toISOString()
    tabMeta = { name: 'Vault', tabs: ['Vault'], at: oldAt }
    let connected = false
    installApiMock({
      '/api/status': () => ({ league: 'ReconnectOnce', session: { connected } }),
      '/api/capital': () => capitalPayload(capitalState, tabMeta),
      '/api/sales': () => ({ rows: [], leagues: [] }),
    })
    useStatus.setState({
      status: { league: 'ReconnectOnce', session: { connected: false } },
      capital: capitalPayload(capitalState, tabMeta),
    })
    window.poe2desktop.connectSession = vi.fn(async () => {
      connected = true
      return { ok: true, message: 'Connected' }
    })
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: false, error: 'auth', status: 401 }))

    render(<StashView league="ReconnectOnce" />)
    const connectBtn = await screen.findByRole('button', { name: /Connect PoE account/i })
    window.poe2desktop.currencyTab.look.mockClear()
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 5, count: 5 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {},
    }))

    fireEvent.click(connectBtn)
    await waitFor(() => expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1))
    await new Promise((r) => { setTimeout(r, 40) })
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
  })

  it('reactively clears failed chip status when a background apply succeeds (C9)', async () => {
    const { landBackgroundApply } = await import('../../src/lib/stashTabSync.js')
    const oldAt = new Date(Date.now() - 30 * 60_000).toISOString()
    const freshAt = new Date().toISOString()
    tabMeta = { name: 'Vault', tabs: ['Vault'], at: oldAt }
    useStatus.setState({
      status: { league: 'ReactiveClear', session: { connected: true } },
      capital: capitalPayload(capitalState, tabMeta),
    })
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: false, error: 'incomplete' }))

    render(<StashView league="ReactiveClear" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /Vault · Sync failed/i })).toBeTruthy())

    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: freshAt, changed: {}, previous: {},
    }))
    await landBackgroundApply('ReactiveClear', () => false)

    await waitFor(() => {
      const chip = screen.getByRole('button', { name: /Vault ·/i })
      expect(chip.textContent).not.toMatch(/Sync failed/)
      expect(chip.querySelector('.dot.ok')).toBeTruthy()
    })
  })

  it('arms StashView polling timer when joining an in-flight sync already in the apply stage (Final-review #2)', async () => {
    vi.useFakeTimers()
    try {
      const { runCoordinatedTabSync } = await import('../../src/lib/stashTabSync.js')
      let resolveApply
      const freshAt = new Date().toISOString()
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 5, count: 5 }))
      window.poe2desktop.currencyTab.apply = vi.fn(() => new Promise((r) => { resolveApply = r }))
      useStatus.setState({
        status: { league: 'JoinMidApply', session: { connected: true } },
        capital: capitalPayload(capitalState, { name: 'Vault', tabs: ['Vault'], at: new Date(Date.now() - 25 * 60_000).toISOString() }),
      })

      // Background sync finishes look() and enters apply()
      const bgPromise = runCoordinatedTabSync('JoinMidApply', { full: false, force: false })
      await vi.advanceTimersByTimeAsync(20)
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)

      // StashView mounts mid-apply and joins existing.promise
      render(<StashView league="JoinMidApply" />)
      await vi.advanceTimersByTimeAsync(20)
      resolveApply({ ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: freshAt, changed: {}, previous: {} })
      await bgPromise
      await vi.advanceTimersByTimeAsync(20)

      // After 10m + 1s, the armed timer MUST fire a second look!
      window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
        ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {},
      }))
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 2_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let discover not-found shadow a subsequent auth failure on manual refresh (Final-review #3)', async () => {
    vi.useFakeTimers()
    try {
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: false, state: 'none', total: 0 }))
      render(<StashView league="DiscoverNotFoundAuth" />)
      await vi.advanceTimersByTimeAsync(50)
      const pubBtn = screen.getByRole('button', { name: /I've made it public/i })
      fireEvent.click(pubBtn)
      // Exhaust all 5 discover attempts (4 x 60s polls) -> reaches not-found
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(61_000)
      expect(screen.getByRole('button', { name: /Look again/i })).toBeTruthy()

      // Manual refresh now hits auth expiry -> must show Connect PoE account strip, not stay stuck on not-found
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: false, error: 'auth', status: 401 }))
      fireEvent.click(screen.getByTitle(/Refresh sales history and stash tabs/i))
      await vi.advanceTimersByTimeAsync(50)
      expect(screen.getByRole('button', { name: /Connect PoE account/i })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-triggers stash sync immediately when reconnected via Top Bar while StashView is mounted and session.connected stayed true', async () => {
    const { connectSession } = await import('../../src/lib/session.js')
    const syncedAt = new Date().toISOString()
    let calls = 0
    window.poe2desktop.currencyTab.look = vi.fn(async () => {
      calls++
      if (calls === 1) return { ok: false, error: 'auth', status: 401 }
      return { ok: true, ready: true, state: 'ready', total: 10, count: 10 }
    })
    window.poe2desktop.currencyTab.apply = vi.fn(async () => {
      capitalState = { ...capitalState, divine: 77 }
      tabMeta = { name: 'Vault', tabs: ['Vault'], at: syncedAt }
      return { ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: syncedAt, changed: { divine: 77 }, previous: { divine: 50 } }
    })

    render(<StashView league="LeagueTopbarReconnect" />)
    await screen.findByRole('button', { name: /Connect PoE account/i })
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

    // Reconnect from Top Bar (status.session.connected was already true the entire time)
    await connectSession()
    await waitFor(() => {
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
      expect(screen.getByDisplayValue('77')).toBeTruthy()
    })
  })

  it('hands off apply to background when StashView unmounts while apply is queued behind sales fetch (Fable-CR C2)', async () => {
    const { activeTabCheck } = await import('../../src/lib/stashTabSync.js')
    let resolveSales
    window.poe2desktop.sales.fetch = vi.fn(() => new Promise((r) => { resolveSales = r }))
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 5, count: 5 }))
    const freshAt = new Date().toISOString()
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: freshAt, changed: {}, previous: {},
    }))
    useStatus.setState({
      status: { league: 'MidQueueUnmount', session: { connected: true } },
      capital: capitalPayload(capitalState, { name: 'Vault', tabs: ['Vault'], at: new Date(Date.now() - 25 * 60_000).toISOString() }),
    })

    const { unmount } = render(<StashView league="MidQueueUnmount" />)
    await waitFor(() => {
      expect(window.poe2desktop.sales.fetch).toHaveBeenCalledTimes(1)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    })
    // Allow applyTabSnapshot to enqueue behind the pending sales fetch
    await new Promise((r) => { setTimeout(r, 20) })
    expect(window.poe2desktop.currencyTab.apply).not.toHaveBeenCalled()

    // User switches away to Board while applyTabSnapshot is queued
    unmount()
    resolveSales({ ok: true, credited: 0, added: {} })

    await waitFor(() => {
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)
      expect(activeTabCheck('MidQueueUnmount')?.status).toBe('ok')
      expect(useStatus.getState().capital?.tab?.at).toBe(freshAt)
    })
  })

  it('preserves force:true when a manual refresh joins an in-flight sync already in its apply stage (Fable-CR C4)', async () => {
    const { runCoordinatedTabSync } = await import('../../src/lib/stashTabSync.js')
    const { useSync } = await import('../../src/lib/syncStore.js')
    let resolveFirstApply
    let applyCalls = 0
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 5, count: 5 }))
    window.poe2desktop.currencyTab.apply = vi.fn((opts) => {
      applyCalls++
      if (applyCalls === 1) return new Promise((r) => { resolveFirstApply = r })
      return Promise.resolve({
        ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {}, echoedForce: opts.force,
      })
    })
    useStatus.setState({
      status: { league: 'ForcedMidApply', session: { connected: true } },
      capital: capitalPayload(capitalState, { name: 'Vault', tabs: ['Vault'], at: new Date().toISOString() }),
    })

    // Start an auto sync and let it enter apply()
    const autoPromise = runCoordinatedTabSync('ForcedMidApply', { full: false, force: false })
    await waitFor(() => expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1))
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenLastCalledWith({ league: 'ForcedMidApply', force: false, reuse: false })

    // User triggers topbar refresh (useSync.tick) while apply() is in flight
    render(<StashView league="ForcedMidApply" />)
    act(() => { useSync.setState((s) => ({ tick: s.tick + 1 })) })
    await new Promise((r) => { setTimeout(r, 20) })

    resolveFirstApply({ ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {} })
    await autoPromise

    await waitFor(() => {
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(2)
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenLastCalledWith({ league: 'ForcedMidApply', force: true, reuse: false })
    })

    // Switching leagues before the first apply settles must NOT fire the chained forced run for the abandoned league
    let resolveOldApply
    const lookCalls = []
    window.poe2desktop.currencyTab.look = vi.fn(async ({ league }) => {
      lookCalls.push(league)
      return { ok: true, ready: true, state: 'ready', total: 5, count: 5 }
    })
    window.poe2desktop.currencyTab.apply = vi.fn(() => new Promise((r) => { resolveOldApply = r }))
    useStatus.setState({ status: { league: 'AbandonedForceA', session: { connected: true } } })
    const pA = runCoordinatedTabSync('AbandonedForceA', { full: false, force: false })
    await waitFor(() => expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1))
    const chained = runCoordinatedTabSync('AbandonedForceA', { full: false, force: true })
    useStatus.setState({ status: { league: 'ActiveLeagueB', session: { connected: true } } })
    resolveOldApply({ ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {} })
    await Promise.all([pA, chained])
    expect(lookCalls).toEqual(['AbandonedForceA'])
    expect(window.poe2desktop.currencyTab.cancel).not.toHaveBeenCalled()
  })
})
