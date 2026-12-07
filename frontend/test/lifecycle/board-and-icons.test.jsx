import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { installApiMock } from './setup.js'
import BoardView from '../../src/components/BoardView.jsx'
import Cur from '../../src/components/Cur.jsx'
import { loadIcons } from '../../src/lib/icons.js'
import { useHorizon } from '../../src/lib/horizonStore.js'
import { useSync } from '../../src/lib/syncStore.js'

describe('Board, CardDetail, and Cur icon lifecycles', () => {
  beforeEach(async () => {
    installApiMock()
    await loadIcons()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('honors a positive refresh tick on mount and coalesces ticks while the Board request is pending', async () => {
    const pending = Promise.withResolvers()
    const response = { rows: [], reference: 'exalted' }
    const read = vi.fn().mockResolvedValueOnce(response).mockReturnValueOnce(pending.promise).mockResolvedValue(response)
    installApiMock({ '/api/board': read })
    const previous = useSync.getState().tick
    useSync.setState({ tick: 1 })
    try {
      const { rerender, unmount } = render(<BoardView />)
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      expect(useSync.getState().busy).toBe(true)
      rerender(<BoardView />)
      act(() => useSync.setState({ tick: 2 }))
      expect(read).toHaveBeenCalledTimes(2)
      await act(async () => { pending.resolve(response); await pending.promise })
      await waitFor(() => expect(useSync.getState().busy).toBe(false))
      act(() => useSync.setState({ tick: 3 }))
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
      await waitFor(() => expect(useSync.getState().busy).toBe(false))
      unmount()
      act(() => useSync.setState({ tick: 4 }))
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      useSync.setState({ tick: previous, busy: false })
    }
  })

  it('loads board cards, renders icons, and opens CardDetail on card click', async () => {
    const { calls } = installApiMock()
    const onOpen = vi.fn()
    const { rerender, unmount } = render(<BoardView onOpen={onOpen} />)

    await waitFor(() => {
      expect(screen.getAllByText('Divine Orb').length).toBeGreaterThanOrEqual(1)
      expect(screen.getAllByText('Chaos Orb').length).toBeGreaterThanOrEqual(1)
    })

    rerender(<BoardView onOpen={onOpen} />)
    expect(calls.filter(c => c.path === '/api/board')).toHaveLength(1)
    // Currency images rendered with real src URLs
    const imgs = document.querySelectorAll('img.cur-img')
    expect(imgs.length).toBeGreaterThanOrEqual(2)
    expect(Array.from(imgs).every(img => img.getAttribute('src')?.startsWith('https://'))).toBe(true)

    // Clicking a card invokes onOpen (or opens detail inside BoardView)
    const divineEl = screen.getAllByText('Divine Orb')[0]
    fireEvent.click(divineEl.closest('.card, button, [role="button"]') || divineEl)
    await waitFor(() => {
      const openedModal = document.querySelector('.modal, .detail-modal, .card-detail')
      expect(onOpen.mock.calls.length > 0 || Boolean(openedModal) || calls.some(c => c.path === '/api/asset')).toBe(true)
    })
    unmount()
    fireEvent.focus(window)
    expect(calls.filter(c => c.path === '/api/board')).toHaveLength(1)
  })

  it('isolates broken icon retry epochs so healthy Cur icons never remount on a sibling 404', () => {
    vi.useFakeTimers()
    const { unmount } = render(
      <div>
        <Cur id="divine" size={18} />
        <Cur id="chaos" size={18} />
      </div>
    )

    const imgs = document.querySelectorAll('img.cur-img')
    expect(imgs.length).toBe(2)
    const divineImg = imgs[0]
    const chaosImg = imgs[1]

    // Mark only Chaos Orb image as broken; Cur hides broken img until retry epoch bumps
    fireEvent.error(chaosImg)
    expect(document.querySelectorAll('img.cur-img').length).toBe(1)
    expect(document.querySelectorAll('img.cur-img')[0]).toBe(divineImg)

    // Advance past the shared 5s icon retry timer
    act(() => { vi.advanceTimersByTime(5100) })

    // Healthy Divine Orb img MUST still be the exact same DOM node (not remounted)
    const afterImgs = document.querySelectorAll('img.cur-img')
    expect(afterImgs.length).toBe(2)
    expect(afterImgs[0]).toBe(divineImg)
    // Broken Chaos Orb retried and mounted a fresh img element
    expect(afterImgs[1]).not.toBe(chaosImg)
    fireEvent.error(afterImgs[1])
    unmount()
    act(() => { vi.advanceTimersByTime(20000) })
    expect(document.querySelectorAll('img.cur-img')).toHaveLength(0)
  })

  it('ignores stale /api/board, /api/hold, and /api/movers responses when switching horizons rapidly (24h -> 7d -> 24h)', async () => {
    const prevHours = useHorizon.getState().hours
    useHorizon.setState({ hours: 24 })

    const board7d = Promise.withResolvers()
    const hold7d = Promise.withResolvers()
    const movers7d = Promise.withResolvers()

    const board24 = {
      reference: 'exalted',
      league: 'Test League',
      prices: { exalted: 1, divine: 100 },
      rows: [{ id: 'divine', name: 'Divine Orb', mid: 100, source: 'digest', age_s: 60, change_pct: 2.5, pref_num: 'exalted', hub: true, trend_num: 'exalted', trend: [] }],
    }
    const board7dPayload = {
      reference: 'exalted',
      league: 'Test League',
      prices: { exalted: 1, divine: 100 },
      rows: [{ id: 'divine', name: 'Divine Orb', mid: 100, source: 'digest', age_s: 60, change_pct: 77.7, pref_num: 'exalted', hub: true, trend_num: 'exalted', trend: [] }],
    }
    const hold24 = { assets: [{ id: 'chaos', name: 'Chaos Orb', ret_pct: 3.1 }] }
    const hold7dPayload = { assets: [{ id: 'mirror', name: 'Mirror of Kalandra', ret_pct: 55.5 }] }
    const movers24 = { assets: [{ id: 'vaal', name: 'Vaal Orb', change_pct: 4.2, num: 'exalted' }] }
    const movers7dPayload = { assets: [{ id: 'mirror', name: 'Mirror of Kalandra', change_pct: 88.8, num: 'exalted' }] }

    installApiMock({
      '/api/board': (rawUrl) => (rawUrl.includes('window_h=168') ? board7d.promise : board24),
      '/api/hold': (rawUrl) => (rawUrl.includes('window_h=168') ? hold7d.promise : hold24),
      '/api/movers': (rawUrl) => (rawUrl.includes('window_h=168') ? movers7d.promise : movers24),
    })

    try {
      render(<BoardView />)
      await waitFor(() => {
        expect(screen.getByText('+2.50%')).toBeTruthy()
        expect(screen.getByText('+3.10%')).toBeTruthy()
        expect(screen.getByText('+4.20%')).toBeTruthy()
      })

      // Switch 24h -> 7d (slow in-flight requests) -> 24h (resolves immediately)
      act(() => useHorizon.setState({ hours: 168 }))
      act(() => useHorizon.setState({ hours: 24 }))

      await waitFor(() => {
        expect(screen.getByText('+2.50%')).toBeTruthy()
        expect(screen.getByText('+3.10%')).toBeTruthy()
        expect(screen.getByText('+4.20%')).toBeTruthy()
      })

      // Now the slower 7d responses land out of order — none may overwrite 24h state
      await act(async () => {
        board7d.resolve(board7dPayload)
        hold7d.resolve(hold7dPayload)
        movers7d.resolve(movers7dPayload)
        await Promise.all([board7d.promise, hold7d.promise, movers7d.promise])
      })

      expect(screen.getByText('+2.50%')).toBeTruthy()
      expect(screen.getByText('+3.10%')).toBeTruthy()
      expect(screen.getByText('+4.20%')).toBeTruthy()
      expect(screen.queryByText('+77.70%')).toBeNull()
      expect(screen.queryByText('+55.50%')).toBeNull()
      expect(screen.queryByText('+88.80%')).toBeNull()
    } finally {
      useHorizon.setState({ hours: prevHours })
    }
  })

  it('paints a slow first same-parameter response after a second poll starts and drops late out-of-order same-parameter responses', async () => {
    vi.useFakeTimers()
    const prevHours = useHorizon.getState().hours
    useHorizon.setState({ hours: 24 })

    const makeBoard = (pct) => ({
      reference: 'exalted',
      league: 'Test League',
      prices: { exalted: 1, divine: 100 },
      rows: [{ id: 'divine', name: 'Divine Orb', mid: 100, source: 'digest', age_s: 60, change_pct: pct, pref_num: 'exalted', hub: true, trend_num: 'exalted', trend: [] }],
    })
    const makeHold = (pct) => ({ assets: [{ id: 'chaos', name: 'Chaos Orb', ret_pct: pct }] })
    const makeMovers = (pct) => ({ assets: [{ id: 'vaal', name: 'Vaal Orb', change_pct: pct, num: 'exalted' }] })

    try {
      // Case (b): slow 1st same-parameter poll resolves AFTER a 2nd identical poll starts -> 1st still paints, then 2nd updates
      const b1 = Promise.withResolvers()
      const b2 = Promise.withResolvers()
      const h1 = Promise.withResolvers()
      const h2 = Promise.withResolvers()
      const m1 = Promise.withResolvers()
      const m2 = Promise.withResolvers()
      let bCalls = 0
      let hCalls = 0
      let mCalls = 0

      installApiMock({
        '/api/board': () => (++bCalls === 1 ? b1.promise : b2.promise),
        '/api/hold': () => (++hCalls === 1 ? h1.promise : h2.promise),
        '/api/movers': () => (++mCalls === 1 ? m1.promise : m2.promise),
      })

      const first = render(<BoardView />)
      expect(bCalls).toBe(1)
      expect(hCalls).toBe(1)
      expect(mCalls).toBe(1)

      // Refocus after MIN_GAP_MS (5s) starts a 2nd identical-parameter poll while the 1st is still pending
      act(() => {
        vi.advanceTimersByTime(5100)
        fireEvent.focus(window)
      })
      expect(bCalls).toBe(2)
      expect(hCalls).toBe(2)
      expect(mCalls).toBe(2)

      // 1st (slow) responses finish first: must paint immediately instead of being dropped
      await act(async () => {
        b1.resolve(makeBoard(1.11))
        h1.resolve(makeHold(2.22))
        m1.resolve(makeMovers(3.33))
        await Promise.all([b1.promise, h1.promise, m1.promise])
      })
      expect(screen.getByText('+1.11%')).toBeTruthy()
      expect(screen.getByText('+2.22%')).toBeTruthy()
      expect(screen.getByText('+3.33%')).toBeTruthy()

      // 2nd (newer) responses finish next: must supersede 1st
      await act(async () => {
        b2.resolve(makeBoard(4.44))
        h2.resolve(makeHold(5.55))
        m2.resolve(makeMovers(6.66))
        await Promise.all([b2.promise, h2.promise, m2.promise])
      })
      expect(screen.getByText('+4.44%')).toBeTruthy()
      expect(screen.getByText('+5.55%')).toBeTruthy()
      expect(screen.getByText('+6.66%')).toBeTruthy()
      first.unmount()

      // Case (c): 2nd same-parameter poll resolves BEFORE slow 1st -> late 1st MUST be dropped
      const cb1 = Promise.withResolvers()
      const cb2 = Promise.withResolvers()
      const ch1 = Promise.withResolvers()
      const ch2 = Promise.withResolvers()
      const cm1 = Promise.withResolvers()
      const cm2 = Promise.withResolvers()
      bCalls = 0
      hCalls = 0
      mCalls = 0

      installApiMock({
        '/api/board': () => (++bCalls === 1 ? cb1.promise : cb2.promise),
        '/api/hold': () => (++hCalls === 1 ? ch1.promise : ch2.promise),
        '/api/movers': () => (++mCalls === 1 ? cm1.promise : cm2.promise),
      })

      render(<BoardView />)
      act(() => {
        vi.advanceTimersByTime(5100)
        fireEvent.focus(window)
      })
      expect(bCalls).toBe(2)
      expect(hCalls).toBe(2)
      expect(mCalls).toBe(2)

      // Newer 2nd responses resolve first
      await act(async () => {
        cb2.resolve(makeBoard(9.99))
        ch2.resolve(makeHold(8.88))
        cm2.resolve(makeMovers(7.77))
        await Promise.all([cb2.promise, ch2.promise, cm2.promise])
      })
      expect(screen.getByText('+9.99%')).toBeTruthy()
      expect(screen.getByText('+8.88%')).toBeTruthy()
      expect(screen.getByText('+7.77%')).toBeTruthy()

      // Older 1st responses arrive late — must NOT overwrite newer data
      await act(async () => {
        cb1.resolve(makeBoard(1.01))
        ch1.resolve(makeHold(2.02))
        cm1.resolve(makeMovers(3.03))
        await Promise.all([cb1.promise, ch1.promise, cm1.promise])
      })
      expect(screen.getByText('+9.99%')).toBeTruthy()
      expect(screen.getByText('+8.88%')).toBeTruthy()
      expect(screen.getByText('+7.77%')).toBeTruthy()
      expect(screen.queryByText('+1.01%')).toBeNull()
      expect(screen.queryByText('+2.02%')).toBeNull()
      expect(screen.queryByText('+3.03%')).toBeNull()
    } finally {
      useHorizon.setState({ hours: prevHours })
    }
  })
})
