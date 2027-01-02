import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { installApiMock } from './setup.js'
import { capitalDirty, useStatus } from '../../src/lib/statusStore.js'
import { connectSession } from '../../src/lib/session.js'
import StashView from '../../src/components/StashView.jsx'
import { useStashBgSync, clearTabCheckState } from '../../src/lib/stashTabSync.js'

function BgHarness({ tab, league, connected, tabAt }) {
  useStashBgSync({
    active: tab !== 'Stash',
    league,
    connected,
    tabAt,
  })
  return null
}

function capitalPayload(entries = { exalted: 200, divine: 15, chaos: 50 }, tab = null) {
  return {
    reference: 'exalted',
    counted_by_default: true,
    group_icons: { Currency: 'exalted' },
    tab,
    rows: Object.entries(entries).map(([currency, qty]) => ({
      currency,
      qty,
      value_ref: currency === 'divine' ? qty * 400 : currency === 'chaos' ? qty * 10 : qty,
      realizable_ref: currency === 'divine' ? qty * 400 : currency === 'chaos' ? qty * 10 : qty,
      arbitrage: true,
    })),
  }
}

describe('Stash Sync History UI and background sync lifecycle', () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const historyByHours = {
    24: {
      league: 'HistTest',
      hours: 24,
      units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
      total_points_60d: 3,
      points: [
        { id: 10, t: nowSec - 7200, v: [44000, 4400, 110, 1.1, 0.11] },
        { id: 11, t: nowSec - 3600, v: [47200, 4720, 118, 1.18, 0.118] },
        { id: 12, t: nowSec, v: [48000, 4800, 120, 1.2, 0.12] },
      ],
      last: {
        from_id: 11,
        to_id: 12,
        from_at: nowSec - 3600,
        to_at: nowSec,
        delta: [800, 80, 2, 0.02, 0.002],
      },
      window: {
        first_at: nowSec - 7200,
        last_at: nowSec,
        span_s: 7200,
        count: 3,
        delta: [4000, 400, 10, 0.1, 0.01],
        per_hour: [2000, 200, 5, 0.05, 0.005],
      },
    },
    168: {
      league: 'HistTest',
      hours: 168,
      units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
      total_points_60d: 3,
      points: [
        { id: 9, t: nowSec - 86400, v: [40000, 4000, 100, 1.0, 0.1] },
        { id: 11, t: nowSec - 3600, v: [47200, 4720, 118, 1.18, 0.118] },
        { id: 12, t: nowSec, v: [48000, 4800, 120, 1.2, 0.12] },
      ],
      last: {
        from_id: 11,
        to_id: 12,
        from_at: nowSec - 3600,
        to_at: nowSec,
        delta: [800, 80, 2, 0.02, 0.002],
      },
      window: {
        first_at: nowSec - 86400,
        last_at: nowSec,
        span_s: 86400,
        count: 3,
        delta: [8000, 800, 20, 0.2, 0.02],
        per_hour: [333.3, 33.3, 0.833, 0.008, 0.0008],
      },
    },
  }

  const diffPayload = {
    from_id: 11,
    to_id: 12,
    from_at: nowSec - 3600,
    to_at: nowSec,
    units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
    from_total: [47200, 4720, 118, 1.18, 0.118],
    to_total: [48000, 4800, 120, 1.2, 0.12],
    delta: [800, 80, 2, 0.02, 0.002],
    rows: [
      {
        currency: 'hinekoras-lock',
        from_qty: 1,
        to_qty: 1,
        delta_qty: 0,
        from_px: [40000, 4000, 100, 1, 0.1],
        to_px: [40400, 4040, 101, 1.01, 0.101],
        delta: [400, 40, 1, 0.01, 0.001],
      },
      {
        currency: 'divine',
        from_qty: 14,
        to_qty: 15,
        delta_qty: 1,
        from_px: [400, 40, 1, 0.01, 0.001],
        to_px: [400, 40, 1, 0.01, 0.001],
        delta: [400, 40, 1, 0.01, 0.001],
      },
    ],
  }

  beforeEach(async () => {
    localStorage.clear()
    capitalDirty.clear()
    clearTabCheckState()
    window.poe2desktop.sales.fetch = vi.fn(async () => ({ ok: true, new: 0, total: 0, credited: 0, added: {} }))
    window.poe2desktop.connectSession = vi.fn(async () => ({ ok: true, message: 'Connected' }))
    window.poe2desktop.currencyTab = {
      look: vi.fn(async () => ({ ok: true, ready: false, state: 'none', total: 0 })),
      apply: vi.fn(async () => ({ ok: true, state: 'ok', tab: 'Vault', at: new Date().toISOString(), changed: {}, previous: {}, history: false })),
      cancel: vi.fn(async () => ({ ok: true })),
    }
    installApiMock({
      '/api/status': () => ({
        league: 'HistTest',
        reference: 'exalted',
        wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
        session: { connected: true },
      }),
      '/api/capital': () => capitalPayload(undefined, { name: 'Vault', at: new Date().toISOString() }),
      '/api/sales': () => ({ rows: [], leagues: [] }),
      '/api/stash/history': (url) => {
        const h = Number(new URL(url, 'http://localhost').searchParams.get('hours') || 24)
        return historyByHours[h] || historyByHours[24]
      },
      '/api/stash/history/diff': () => diffPayload,
    })
    useStatus.setState({ capitalSaving: false, capitalStale: false, salesFetching: false, stashHistoryRev: 0, capitalCreditRev: 0 })
    await useStatus.getState().refresh()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('hides history rate and sparkline when fewer than 2 snapshots exist', async () => {
    installApiMock({
      '/api/status': () => ({ league: 'HistTest', reference: 'exalted', wealth_prices: { exalted: 1, divine: 400 }, session: { connected: true } }),
      '/api/capital': () => capitalPayload(),
      '/api/sales': () => ({ rows: [], leagues: [] }),
      '/api/stash/history': () => ({
        league: 'HistTest', hours: 24, units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
        total_points_60d: 1, points: [{ id: 1, t: nowSec, v: [4000, 400, 10, 0.1, 0.01] }], last: null, window: null,
      }),
    })
    await useStatus.getState().refresh()
    render(<StashView league="HistTest" />)
    await waitFor(() => expect(screen.getByText('Net worth')).toBeTruthy())
    expect(screen.queryByRole('button', { name: /stash value history/i })).toBeNull()
  })

  it('renders headline delta, window rate, opens trend panel, shows price+count diff, and updates headline rate when changing range', async () => {
    const diffCalls = []
    installApiMock({
      '/api/status': () => ({
        league: 'HistTest',
        reference: 'exalted',
        wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
        session: { connected: true },
      }),
      '/api/capital': () => capitalPayload(undefined, { name: 'Vault', at: new Date().toISOString() }),
      '/api/sales': () => ({ rows: [], leagues: [] }),
      '/api/stash/history': (url) => {
        const h = Number(new URL(url, 'http://localhost').searchParams.get('hours') || 24)
        return historyByHours[h] || historyByHours[24]
      },
      '/api/stash/history/diff': (url) => {
        const u = new URL(url, 'http://localhost')
        diffCalls.push([Number(u.searchParams.get('from_id')), Number(u.searchParams.get('to_id'))])
        return diffPayload
      },
    })
    render(<StashView league="HistTest" />)
    const trigger = await screen.findByRole('button', { name: /stash value history/i })
    expect(screen.getByText(/24h rate/i)).toBeTruthy()
    expect(screen.getByText(/\+5/)).toBeTruthy()

    fireEvent.click(trigger)
    // Default expanded view compares the full selected period (first -> latest snapshot: 10 -> 12).
    await waitFor(() => expect(diffCalls[0]).toEqual([10, 12]))
    await waitFor(() => expect(screen.getAllByText('+1').length).toBe(3))
    expect(screen.getByText('Total change')).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: 'Qty' })).toBeNull()

    // Clicking `<` drills into the newest single sync step (11 -> 12) and shows the All reset button.
    fireEvent.click(screen.getByRole('button', { name: /previous snapshot/i }))
    await waitFor(() => expect(diffCalls[1]).toEqual([11, 12]))
    const allBtn = await screen.findByRole('button', { name: 'All' })
    fireEvent.click(allBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'All' })).toBeNull())

    // All requested time periods are selectable; switching to 7d updates headline rate (+0.833 /h).
    for (const lbl of ['1h', '6h', '12h', '24h', '3d', '7d', '60d']) {
      expect(screen.getByRole('button', { name: lbl })).toBeTruthy()
    }
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    await waitFor(() => expect(screen.getByText(/7d rate/i)).toBeTruthy())
    expect(screen.getByText(/\+0\.833/)).toBeTruthy()
  })

  it('auto-falls back across 24h -> 7d -> 60d and keeps panel open if user picks an empty narrower range', async () => {
    const oldA = nowSec - 12 * 86400
    const oldB = nowSec - 10 * 86400
    installApiMock({
      '/api/status': () => ({
        league: 'HistFallback',
        reference: 'exalted',
        wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
        session: { connected: true },
      }),
      '/api/capital': () => capitalPayload(),
      '/api/sales': () => ({ rows: [], leagues: [] }),
      '/api/stash/history': (url) => {
        const h = Number(new URL(url, 'http://localhost').searchParams.get('hours') || 24)
        if (h < 1440) {
          return {
            league: 'HistFallback', hours: h, units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
            total_points_60d: 2, points: [], last: { from_id: 1, to_id: 2, from_at: oldA, to_at: oldB, delta: [400, 40, 1, 0.01, 0.001] }, window: null,
          }
        }
        return {
          league: 'HistFallback', hours: 1440, units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
          total_points_60d: 2,
          points: [{ id: 1, t: oldA, v: [4000, 400, 10, 0.1, 0.01] }, { id: 2, t: oldB, v: [4400, 440, 11, 0.11, 0.011] }],
          last: { from_id: 1, to_id: 2, from_at: oldA, to_at: oldB, delta: [400, 40, 1, 0.01, 0.001] },
          window: { first_at: oldA, last_at: oldB, span_s: 2 * 86400, count: 2, delta: [400, 40, 1, 0.01, 0.001], per_hour: [8.33, 0.83, 0.02, 0.0002, 0.00002] },
        }
      },
      '/api/stash/history/diff': () => diffPayload,
    })
    await useStatus.getState().refresh()
    render(<StashView league="HistFallback" />)
    // Must step 24h -> 7d -> 60d automatically!
    await waitFor(() => expect(screen.getByText(/60d rate/i)).toBeTruthy())

    // Opening the panel and clicking 24h (empty) must keep the selector visible so the user is never trapped!
    fireEvent.click(screen.getByRole('button', { name: /stash value history/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: '24h' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '24h' }))
    await waitFor(() => expect(screen.getByText(/Not enough snapshots in the last 24h/i)).toBeTruthy())
    expect(screen.getByRole('button', { name: '60d' })).toBeTruthy()
  })

  it('runs background sync outside Stash, reconciles capitalCreditRev + stashHistoryRev, and resumes after auth expiry + reconnect', async () => {
    vi.useFakeTimers()
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString()
    let lookCalls = 0
    window.poe2desktop.currencyTab.look = vi.fn(async () => {
      lookCalls++
      if (lookCalls === 1) return { ok: false, error: 'auth', status: 401 }
      return { ok: true, ready: true, state: 'ready', total: 10, count: 10 }
    })
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', at: new Date().toISOString(), changed: { divine: 20 }, previous: { divine: 15 }, history: true,
    }))

    // On Stash tab -> background sync must not run.
    const { rerender } = render(<BgHarness tab="Stash" league="HistTest" connected tabAt={twoHoursAgo} />)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()

    // Leave Stash -> first look hits auth while connected === true, pausing bg sync.
    rerender(<BgHarness tab="Board" league="HistTest" connected tabAt={twoHoursAgo} />)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    expect(window.poe2desktop.currencyTab.apply).not.toHaveBeenCalled()

    // User reconnects session (connected stays true; sessionEpoch increments) -> bg sync resumes automatically!
    await act(async () => { await connectSession() })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)
    expect(useStatus.getState().stashHistoryRev).toBe(1)
    expect(useStatus.getState().capitalCreditRev).toBe(1)
    expect(useStatus.getState().salesFetching).toBe(false)
  })

  it('continues hourly background sync while window is hidden and catches up on visibility restore', async () => {
    vi.useFakeTimers()
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    const setVis = (v) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
    try {
      setVis('hidden')
      const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString()
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
      window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
        ok: true, state: 'ok', tab: 'Vault', at: new Date().toISOString(), changed: {}, previous: {}, history: false,
      }))

      // Outside Stash while hidden -> hourly bg sync must still run (never stall overnight when minimized)
      const { unmount } = render(<BgHarness tab="Board" league="HistTest" connected tabAt={twoHoursAgo} />)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
      expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)
      unmount()

      // Mounted StashView while hidden -> skips 10m ticks until 1h has elapsed, then runs hourly;
      // restoring visibility after >=10m catches up immediately.
      clearTabCheckState()
      window.poe2desktop.currencyTab.look.mockClear()
      window.poe2desktop.currencyTab.apply.mockClear()
      const recentSyncedAt = new Date(Date.now() - 5 * 60_000).toISOString()
      installApiMock({
        '/api/status': () => ({
          league: 'HistHidden',
          reference: 'exalted',
          wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
          session: { connected: true },
        }),
        '/api/capital': () => capitalPayload(undefined, { name: 'Vault', at: recentSyncedAt }),
        '/api/sales': () => ({ rows: [], leagues: [] }),
        '/api/stash/history': () => historyByHours[24],
      })
      await useStatus.getState().refresh()
      render(<StashView league="HistHidden" />)
      await vi.advanceTimersByTimeAsync(100)
      expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()

      // At +5m (10m after syncedAt) window is still hidden -> defers to 20m instead of polling every 10m
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000)
      expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()

      // At +15m (20m after syncedAt) still hidden -> 20m background sync fires!
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

      // Advance 12m while hidden (under 20m -> no sync yet), then bring window to visible -> catches up immediately!
      await vi.advanceTimersByTimeAsync(12 * 60_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
      setVis('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(500)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete document.visibilityState
    }
  })

  it('triggers background sync 90s after a PoE 2 zone transition (respecting 10m cooldown) and pauses while AFK', async () => {
    vi.useFakeTimers()
    let emitClientLog = null
    window.poe2desktop.clientLog = {
      onEvent: vi.fn((cb) => { emitClientLog = cb; return () => { emitClientLog = null } }),
    }
    const twelveMinAgo = new Date(Date.now() - 12 * 60_000).toISOString()
    const freshAt = new Date(Date.now() + 90_000).toISOString()
    useStatus.setState({ status: { ...useStatus.getState().status, league: 'HistZone' } })
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: freshAt, changed: {}, previous: {}, history: false,
    }))

    render(<BgHarness tab="Board" league="HistZone" connected tabAt={twelveMinAgo} />)
    // Regular 20m background timer is still 8m away -> no sync yet at +30s
    await vi.advanceTimersByTimeAsync(30_000)
    expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()

    // Player enters hideout / changes zone -> schedules sync in 90s (since 12m > 10m cooldown)
    act(() => { emitClientLog?.({ type: 'zone', zone: 'Hideout' }) })
    await vi.advanceTimersByTimeAsync(85_000)
    expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)
    // Unchanged apply still refreshes store capital.tab.at immediately
    expect(useStatus.getState().capital?.tab?.at).toBe(freshAt)

    // Another zone change 2m later must respect the 10m cooldown (must NOT fire after 90s)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    act(() => { emitClientLog?.({ type: 'zone', zone: 'MapCrypt' }) })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

    // Going AFK pauses background polls even past 20m
    act(() => { emitClientLog?.({ type: 'afk-on' }) })
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

    // Coming back from AFK resumes background sync
    act(() => { emitClientLog?.({ type: 'afk-off' }) })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
  })

  it('runs zone-triggered sync at 90s even when StashView is mounted and hidden behind the game', async () => {
    vi.useFakeTimers()
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    const setVis = (v) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
    let emitClientLog = null
    window.poe2desktop.clientLog = {
      onEvent: vi.fn((cb) => { emitClientLog = cb; return () => { emitClientLog = null } }),
    }
    try {
      setVis('hidden')
      const twelveMinAgo = new Date(Date.now() - 12 * 60_000).toISOString()
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
      window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
        ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {}, history: false,
      }))
      installApiMock({
        '/api/status': () => ({
          league: 'HistHiddenZone',
          reference: 'exalted',
          wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
          session: { connected: true },
        }),
        '/api/capital': () => capitalPayload(undefined, { name: 'Vault', at: twelveMinAgo }),
        '/api/sales': () => ({ rows: [], leagues: [] }),
        '/api/stash/history': () => historyByHours[24],
      })
      await useStatus.getState().refresh()
      render(<StashView league="HistHiddenZone" />)
      // Initial mount triggers look immediately because 12m > 10m; settle it so syncedAt is now ~0m ago
      await vi.advanceTimersByTimeAsync(100)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

      // Advance 11m while hidden (past 10m cooldown, still under 20m hidden cadence -> no second sync yet)
      await vi.advanceTimersByTimeAsync(11 * 60_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

      // Zone transition arrives while hidden -> MUST fire at 90s (not defer to 20m!)
      act(() => { emitClientLog?.({ type: 'zone', zone: 'Hideout' }) })
      await vi.advanceTimersByTimeAsync(85_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)

      // C3: Zone transition at t=9m (while non-bypass 10m timer is armed) MUST still fire at t=10m30s, not defer to 20m!
      await vi.advanceTimersByTimeAsync(9 * 60_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(2)
      act(() => { emitClientLog?.({ type: 'zone', zone: 'MapCrypt' }) })
      await vi.advanceTimersByTimeAsync(95_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(3)

      // C4: AFK while hidden on StashView pauses the 20m hidden timer until afk-off
      act(() => { emitClientLog?.({ type: 'afk-on' }) })
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(3)
      act(() => { emitClientLog?.({ type: 'afk-off' }) })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(4)
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete document.visibilityState
    }
  })

  it('preserves AFK pause across tabAt updates, clears timers on terminal stop, and never stamps stale league metadata (C4/C5/C6)', async () => {
    vi.useFakeTimers()
    let emitClientLog = null
    window.poe2desktop.clientLog = {
      onEvent: vi.fn((cb) => { emitClientLog = cb; return () => { emitClientLog = null } }),
    }
    let resolveLook
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => { resolveLook = r }))
    const freshAt = new Date().toISOString()
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: freshAt, changed: {}, previous: {}, history: false,
    }))

    function StoreBgHarness() {
      const capital = useStatus((s) => s.capital)
      const status = useStatus((s) => s.status)
      useStashBgSync({
        active: true,
        league: status?.league || '',
        connected: Boolean(status?.session?.connected),
        tabAt: capital?.tab?.at || null,
      })
      return null
    }

    const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()
    useStatus.setState({
      status: { league: 'BgSafe', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
    })

    const { unmount } = render(<StoreBgHarness />)
    // Starts look after 5s
    await vi.advanceTimersByTimeAsync(5_500)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

    // C4: Player goes AFK while look is in flight; completing sync updates capital.tab.at,
    // which MUST NOT reset AFK or re-arm 20m polling!
    act(() => { emitClientLog?.({ type: 'afk-on' }) })
    resolveLook({ ok: true, ready: true, state: 'ready', total: 10, count: 10 })
    await vi.advanceTimersByTimeAsync(100)
    expect(useStatus.getState().capital?.tab?.at).toBe(freshAt)

    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    unmount()

    // C6: Zone event arriving while run() is in flight must not bypass a terminal auth stop
    clearTabCheckState()
    let resolveAuthLook
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => { resolveAuthLook = r }))
    useStatus.setState({
      status: { league: 'BgTerminal', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
    })
    const m2 = render(<StoreBgHarness />)
    await vi.advanceTimersByTimeAsync(5_500)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    act(() => { emitClientLog?.({ type: 'zone', zone: 'Hideout' }) })
    resolveAuthLook({ ok: false, error: 'auth', status: 401 })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    m2.unmount()

    // C5: landBackgroundApply for LeagueOld resolving after switching to LeagueNew must NOT overwrite LeagueNew's tab
    const { landBackgroundApply } = await import('../../src/lib/stashTabSync.js')
    let resolveOldApply
    window.poe2desktop.currencyTab.apply = vi.fn(() => new Promise((r) => { resolveOldApply = r }))
    const leagueBTab = { name: 'LeagueBVault', tabs: ['LeagueBVault'], at: oldAt }
    useStatus.setState({
      status: { league: 'LeagueOld', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'LeagueOldVault', at: oldAt }),
    })
    const pending = landBackgroundApply('LeagueOld', () => useStatus.getState().status?.league !== 'LeagueOld')
    await vi.advanceTimersByTimeAsync(10)
    useStatus.setState({
      status: { league: 'LeagueNew', session: { connected: true } },
      capital: capitalPayload(undefined, leagueBTab),
    })
    resolveOldApply({ ok: true, state: 'ok', tab: 'LeagueOldVault', tabs: ['LeagueOldVault'], at: freshAt, changed: {}, previous: {} })
    await pending
    expect(useStatus.getState().capital?.tab?.name).toBe('LeagueBVault')

    // Final-review #1: Switching Board -> Stash (unmounting BgHarness on the SAME league) mid-apply
    // MUST still complete reloadCapitalAfterSync / patchStoreTabMeta (not skip via stopped=true).
    clearTabCheckState()
    let resolveBgLook
    let resolveBgApply
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => { resolveBgLook = r }))
    window.poe2desktop.currencyTab.apply = vi.fn(() => new Promise((r) => { resolveBgApply = r }))
    useStatus.setState({
      status: { league: 'SameLeagueSwitch', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
      stashHistoryRev: 0,
      capitalCreditRev: 0,
    })
    const bg = render(<StoreBgHarness />)
    await vi.advanceTimersByTimeAsync(5_500)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    resolveBgLook({ ok: true, ready: true, state: 'ready', total: 10, count: 10 })
    await vi.advanceTimersByTimeAsync(10)
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)
    // User switches Board -> Stash (same league) while apply() is in flight -> BgHarness unmounts (stopped=true)
    bg.unmount()
    resolveBgApply({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: freshAt, changed: {}, previous: {}, history: true,
    })
    await vi.advanceTimersByTimeAsync(20)
    expect(useStatus.getState().capital?.tab?.at).toBe(freshAt)
    expect(useStatus.getState().stashHistoryRev).toBe(1)
  })

  it('does not fire a second look in background sync right after a handed-off StashView sync completes (Fable-CR C1)', async () => {
    vi.useFakeTimers()
    let resolveLook
    const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()
    window.poe2desktop.currencyTab.look = vi.fn(() => new Promise((r) => { resolveLook = r }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
      ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {}, history: false,
    }))
    useStatus.setState({
      status: { league: 'HandoffBgCooldown', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
    })

    function StoreBgHarness() {
      const capital = useStatus((s) => s.capital)
      const status = useStatus((s) => s.status)
      useStashBgSync({
        active: true,
        league: status?.league || '',
        connected: Boolean(status?.session?.connected),
        tabAt: capital?.tab?.at || null,
      })
      return null
    }

    // StashView starts a look on the 25m-old tab
    const view = render(<StashView league="HandoffBgCooldown" />)
    await vi.advanceTimersByTimeAsync(20)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

    // User switches to Board 1s later -> BgHarness arms a 5s timer from the stale oldAt
    view.unmount()
    render(<StoreBgHarness />)
    await vi.advanceTimersByTimeAsync(2_000)

    // Handed-off look resolves at +2s and lands via landBackgroundApply
    resolveLook({ ok: true, ready: true, state: 'ready', total: 10, count: 10 })
    await vi.advanceTimersByTimeAsync(100)
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)

    // 5s timer fires -> MUST NOT trigger a second look (20m cadence now applies)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(18 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    // After 20m elapses, regular background sync resumes
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
  })

  it('tracks AFK transitions while StashView is visible so hidden and background sync never stick (Fable-CR C3)', async () => {
    vi.useFakeTimers()
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    const setVis = (v) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
    let emitClientLog = null
    window.poe2desktop.clientLog = {
      onEvent: vi.fn((cb) => { emitClientLog = cb; return () => { emitClientLog = null } }),
    }
    try {
      setVis('visible')
      const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()
      window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
      window.poe2desktop.currencyTab.apply = vi.fn(async () => ({
        ok: true, state: 'ok', tab: 'Vault', tabs: ['Vault'], at: new Date().toISOString(), changed: {}, previous: {}, history: false,
      }))
      useStatus.setState({
        status: { league: 'AfkVisible', session: { connected: true } },
        capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
      })

      // Part A: afk-on arrives while StashView is visible, then window is hidden -> MUST stay paused
      const m1 = render(<StashView league="AfkVisible" />)
      await vi.advanceTimersByTimeAsync(50)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
      act(() => { emitClientLog?.({ type: 'afk-on' }) })
      setVis('hidden')
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
      m1.unmount()

      // Part B: afk-on on Board -> switch to visible Stash -> afk-off while visible -> switch back to Board -> MUST resume!
      clearTabCheckState()
      setVis('visible')
      const staleAt = new Date(Date.now() - 25 * 60_000).toISOString()
      window.poe2desktop.currencyTab.look.mockClear()
      useStatus.setState({
        status: { league: 'AfkResume', session: { connected: true } },
        capital: capitalPayload(undefined, { name: 'Vault', at: staleAt }),
      })
      const bg1 = render(<BgHarness tab="Board" league="AfkResume" connected tabAt={staleAt} />)
      act(() => { emitClientLog?.({ type: 'afk-on' }) })
      bg1.unmount()

      // Open Stash while visible; player returns from AFK while visible (no visibilitychange)
      const st = render(<StashView league="AfkResume" />)
      await vi.advanceTimersByTimeAsync(50)
      const looksAfterStash = window.poe2desktop.currencyTab.look.mock.calls.length
      act(() => { emitClientLog?.({ type: 'afk-off' }) })
      st.unmount()

      // Back on Board -> playerAfk must be false so after 20m bg sync runs (not stuck paused!)
      render(<BgHarness tab="Board" league="AfkResume" connected tabAt={staleAt} />)
      await vi.advanceTimersByTimeAsync(21 * 60_000)
      expect(window.poe2desktop.currencyTab.look.mock.calls.length).toBeGreaterThan(looksAfterStash)
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete document.visibilityState
    }
  })

  it('enforces 10m cooldown on zone transitions when a ready look apply fails or is skipped (Fable-CR C5)', async () => {
    vi.useFakeTimers()
    let emitClientLog = null
    window.poe2desktop.clientLog = {
      onEvent: vi.fn((cb) => { emitClientLog = cb; return () => { emitClientLog = null } }),
    }
    const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()
    window.poe2desktop.currencyTab.look = vi.fn(async () => ({ ok: true, ready: true, state: 'ready', total: 10, count: 10 }))
    window.poe2desktop.currencyTab.apply = vi.fn(async () => ({ ok: false, error: 'backend: 500' }))
    useStatus.setState({
      status: { league: 'ApplyFailCooldown', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
    })

    const m1 = render(<BgHarness tab="Board" league="ApplyFailCooldown" connected tabAt={oldAt} />)
    await vi.advanceTimersByTimeAsync(5_500)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    expect(window.poe2desktop.currencyTab.apply).toHaveBeenCalledTimes(1)

    // Two zone events within 10m MUST NOT trigger another look at 90s
    act(() => { emitClientLog?.({ type: 'zone', zone: 'Hideout' }) })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    act(() => { emitClientLog?.({ type: 'zone', zone: 'MapCrypt' }) })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    m1.unmount()

    // Same when apply is skipped (returns null because capitalStale is true)
    clearTabCheckState()
    window.poe2desktop.currencyTab.look.mockClear()
    window.poe2desktop.currencyTab.apply.mockClear()
    useStatus.setState({
      status: { league: 'ApplySkipCooldown', session: { connected: true } },
      capital: capitalPayload(undefined, { name: 'Vault', at: oldAt }),
      capitalStale: true,
    })
    const m2 = render(<BgHarness tab="Board" league="ApplySkipCooldown" connected tabAt={oldAt} />)
    await vi.advanceTimersByTimeAsync(5_500)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    expect(window.poe2desktop.currencyTab.apply).not.toHaveBeenCalled()

    act(() => { emitClientLog?.({ type: 'zone', zone: 'Hideout' }) })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)
    m2.unmount()
  })
})
