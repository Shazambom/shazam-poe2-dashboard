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

      // At +5m (10m after syncedAt) window is still hidden -> defers to 1h instead of polling every 10m
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000)
      expect(window.poe2desktop.currencyTab.look).not.toHaveBeenCalled()

      // At +55m (1h after syncedAt) still hidden -> hourly sync fires!
      await vi.advanceTimersByTimeAsync(50 * 60_000 + 1000)
      expect(window.poe2desktop.currencyTab.look).toHaveBeenCalledTimes(1)

      // Advance 12m while hidden (under 1h -> no sync yet), then bring window to visible -> catches up immediately!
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
})
