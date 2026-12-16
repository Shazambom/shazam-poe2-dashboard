import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, renderHook, screen, fireEvent, act } from '@testing-library/react'
import { installApiMock } from './setup.js'
import LiveView from '../../src/components/LiveView.jsx'
import PingButton from '../../src/components/PingButton.jsx'
import VaalPingOrb from '../../src/components/VaalPingOrb.jsx'
import { usePings } from '../../src/lib/pingStore.js'
import { useWorkspace } from '../../src/lib/workspaceStore.js'
import { bus } from '../../src/lib/api.js'
import { useLiveWiring } from '../../src/lib/liveWiring.js'
import { osNotify, setChannels } from '../../src/lib/notifications.js'
import { playPing } from '../../src/lib/ping-sound.js'

function makePing(overrides = {}) {
  const now = Date.now()
  const uid = Math.random().toString(36).slice(2)
  return {
    pingId: `p-${uid}`,
    listingId: `l-${uid}`,
    itemId: 'search-1',
    item: { name: 'Divine Orb', typeLine: 'Currency' },
    price: { amount: 1, currency: 'divine' },
    online: 'online',
    token: 'tok-abc',
    tokenExp: now + 300_000,
    at: now,
    flags: {},
    ...overrides,
  }
}

describe('Trading → Live, PingButton, and VaalPingOrb lifecycles', () => {
  beforeEach(() => {
    installApiMock()
    usePings.getState().clear()
    useWorkspace.setState({ tree: [], loaded: true })
    window.poe2desktop.trade.teleport = vi.fn()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // Owner, 2026-12-14: a banner (not a toast) on the Live page, only when the app knows live searches are
  // pushing 80% of the trade site's listing limit.
  it('shows the limit banner only while a live search runs and the listing limit is 80% used', async () => {
    const banner = () => screen.queryByText(/close to the trade site's limit/i)
    const run = async (near_limit, active) => {
      installApiMock({ '/api/ratelimits': () => ({ policies: { 'trade-fetch': { near_limit } }, queue: {}, pair_scores: {} }) })
      usePings.getState().setEngine({ active, activeIds: [], budgetMax: 20 })
      const view = render(<LiveView league="Test League" />)
      await act(async () => { await new Promise((r) => { setTimeout(r, 30) }) })
      const shown = !!banner()
      view.unmount()
      return shown
    }
    expect(await run(true, 2)).toBe(true)
    expect(await run(false, 2)).toBe(false)
    expect(await run(true, 0)).toBe(false)
  })

  it('resets newest PingButton to enabled when a fresh ping arrives after an expired ping (Sol regression)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-21T18:00:00Z'))

    render(<LiveView league="Test League" />)
    expect(screen.getByText(/Press Go live on a search/i)).toBeTruthy()

    // 1. Push short-lived Divine Orb ping and let it expire.
    act(() => {
      usePings.getState().addPing(makePing({
        pingId: 'ping-divine',
        listingId: 'list-divine',
        item: { name: 'Divine Orb' },
        tokenExp: Date.now() + 2000,
      }))
    })

    let newestBtn = document.querySelector('.live-newest button.teleport')
    expect(newestBtn.textContent).toBe('Travel to hideout')
    expect(newestBtn.disabled).toBe(false)

    act(() => { vi.advanceTimersByTime(2500) })
    newestBtn = document.querySelector('.live-newest button.teleport')
    expect(newestBtn.textContent).toBe('Expired')
    expect(newestBtn.disabled).toBe(true)

    // 2. Without clearing, push a fresh Chaos Orb ping.
    act(() => {
      usePings.getState().addPing(makePing({
        pingId: 'ping-chaos',
        listingId: 'list-chaos',
        item: { name: 'Chaos Orb' },
        tokenExp: Date.now() + 120_000,
      }))
    })

    newestBtn = document.querySelector('.live-newest button.teleport')
    expect(document.querySelector('.live-newest .ping-name').textContent).toBe('Chaos Orb')
    expect(newestBtn.textContent).toBe('Travel to hideout')
    expect(newestBtn.disabled).toBe(false)
    expect(usePings.getState().unseen).toBe(0)

    // Previous Divine Orb ping moved to Recent and remains Expired & disabled.
    const recentBtn = document.querySelector('.live-recent button.teleport')
    expect(document.querySelector('.live-recent .ping-name').textContent).toBe('Divine Orb')
    expect(recentBtn.textContent).toBe('Expired')
    expect(recentBtn.disabled).toBe(true)
  })

  it('walks PingButton through sending → pending, gone, rateLimited → auto-reset, and stale timers', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-21T18:00:00Z'))

    // 1. Happy teleport: fresh → sending (double-click prevented) → pending (Sent ✓)
    let resolveTeleport
    window.poe2desktop.trade.teleport.mockImplementation(() => new Promise(r => { resolveTeleport = r }))

    const { rerender } = render(<PingButton ping={makePing({ pingId: 'p1', listingId: 'l1' })} />)
    const btn = () => screen.getByRole('button')
    expect(btn().textContent).toBe('Travel to hideout')

    fireEvent.click(btn())
    expect(btn().textContent).toBe('Travelling…')
    expect(btn().disabled).toBe(true)
    fireEvent.click(btn())
    expect(window.poe2desktop.trade.teleport).toHaveBeenCalledTimes(1)

    await act(async () => { resolveTeleport({ success: true }) })
    expect(btn().textContent).toBe('Sent ✓')
    expect(btn().disabled).toBe(true)

    // 2. Swapping ping prop in place resets to fresh and ignores stale replies
    let resolveSlow
    window.poe2desktop.trade.teleport.mockImplementation(() => new Promise(r => { resolveSlow = r }))
    rerender(<PingButton ping={makePing({ pingId: 'p2', listingId: 'l2' })} />)
    expect(btn().textContent).toBe('Travel to hideout')
    expect(btn().disabled).toBe(false)
    fireEvent.click(btn())
    expect(btn().textContent).toBe('Travelling…')

    // New ping arrives while p2 teleport is still in flight
    rerender(<PingButton ping={makePing({ pingId: 'p3', listingId: 'l3' })} />)
    expect(btn().textContent).toBe('Travel to hideout')
    await act(async () => { resolveSlow({ success: false }) })
    // Stale p2 failure must NOT mark p3 as Sold / gone
    expect(btn().textContent).toBe('Travel to hideout')
    expect(btn().disabled).toBe(false)

    // 3. Rate-limited recovers automatically after 30s
    window.poe2desktop.trade.teleport.mockResolvedValue({ success: false, error: 'RATE_LIMITED', retryAfter: 30 })
    await act(async () => { fireEvent.click(btn()) })
    expect(btn().textContent).toBe('Rate-limited')
    expect(btn().disabled).toBe(true)
    act(() => { vi.advanceTimersByTime(30_000) })
    expect(btn().textContent).toBe('Travel to hideout')
    expect(btn().disabled).toBe(false)

    // 4. Fresh → stale after 45s (before 300s tokenExp)
    act(() => { vi.advanceTimersByTime(45_000) })
    expect(btn().textContent).toBe('Travel (stale)')
    expect(btn().disabled).toBe(false)
  })

  it('allows a second click on in-demand / contested responses, forwards continue token, and surfaces GGG error messages', async () => {
    const toasts = []
    const offToast = bus.on((t) => toasts.push(t))
    try {
      // 1. In-demand with continue token -> enabled "Teleport anyway?" -> second click sends continue token -> Sent ✓
      window.poe2desktop.trade.teleport
        .mockResolvedValueOnce({ success: false, status: 200, continue: 'cont-123' })
        .mockResolvedValueOnce({ success: true, status: 200 })

      const { rerender } = render(<PingButton ping={makePing({ pingId: 'd1', listingId: 'ld1', token: 'tok-1' })} />)
      const btn = () => screen.getByRole('button')
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Teleport anyway?')
      expect(btn().disabled).toBe(false)
      expect(window.poe2desktop.trade.teleport).toHaveBeenNthCalledWith(1, 'tok-1', undefined)

      await act(async () => { fireEvent.click(btn()) })
      expect(window.poe2desktop.trade.teleport).toHaveBeenNthCalledWith(2, 'tok-1', 'cont-123')
      expect(btn().textContent).toBe('Sent ✓')
      expect(btn().disabled).toBe(true)

      // 2. First {success:false} without continue still allows a second click; a second {success:false} without continue marks Sold / gone
      window.poe2desktop.trade.teleport.mockReset()
      window.poe2desktop.trade.teleport
        .mockResolvedValueOnce({ success: false, status: 200 })
        .mockResolvedValueOnce({ success: false, status: 200 })
      rerender(<PingButton ping={makePing({ pingId: 'd2', listingId: 'ld2', token: 'tok-2' })} />)
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Teleport anyway?')
      expect(btn().disabled).toBe(false)
      // Must NOT leak d1's continue token into d2
      expect(window.poe2desktop.trade.teleport).toHaveBeenNthCalledWith(1, 'tok-2', undefined)
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Sold / gone')
      expect(btn().disabled).toBe(true)

      // 3. HTTP 503 with GGG error message displays the message and stays clickable (stale)
      toasts.length = 0
      window.poe2desktop.trade.teleport.mockResolvedValueOnce({ success: false, status: 503, message: 'Failed to connect to game server' })
      rerender(<PingButton ping={makePing({ pingId: 'd3', listingId: 'ld3', token: 'tok-3' })} />)
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Travel (stale)')
      expect(btn().disabled).toBe(false)
      expect(toasts.some(t => String(t?.text || '').includes('Failed to connect to game server'))).toBe(true)

      // 4. HTTP 404 with errorCode 1 (item gone) shows GGG message and marks Sold / gone
      toasts.length = 0
      window.poe2desktop.trade.teleport.mockResolvedValueOnce({ success: false, status: 404, errorCode: 1, message: 'Item no longer available' })
      rerender(<PingButton ping={makePing({ pingId: 'd4', listingId: 'ld4', token: 'tok-4' })} />)
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Sold / gone')
      expect(btn().disabled).toBe(true)
      expect(toasts.some(t => String(t?.text || '').includes('Item no longer available'))).toBe(true)

      // 5. IPC network error (no status) & HTTP 200 errorCode!=1 both stay retryable (stale) with real message and clear stale continue token
      toasts.length = 0
      window.poe2desktop.trade.teleport.mockReset()
      window.poe2desktop.trade.teleport
        .mockResolvedValueOnce({ success: false, status: 200, continue: 'stale-cont' })
        .mockResolvedValueOnce({ success: false, error: 'error', message: 'net::ERR_CONNECTION_RESET' })
        .mockResolvedValueOnce({ success: false, status: 200, errorCode: 6, message: 'Game server busy' })
      rerender(<PingButton ping={makePing({ pingId: 'd5', listingId: 'ld5', token: 'tok-5' })} />)
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Teleport anyway?')
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Travel (stale)')
      expect(btn().disabled).toBe(false)
      expect(toasts.some(t => String(t?.text || '').includes('ERR_CONNECTION_RESET'))).toBe(true)
      await act(async () => { fireEvent.click(btn()) })
      expect(window.poe2desktop.trade.teleport).toHaveBeenNthCalledWith(3, 'tok-5', undefined)
      expect(btn().textContent).toBe('Travel (stale)')
      expect(toasts.some(t => String(t?.text || '').includes('Game server busy'))).toBe(true)

      // 6. Rate-limit uses dynamic retryAfter (45s), not hardcoded 30s
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-11-21T18:00:00Z'))
      window.poe2desktop.trade.teleport.mockResolvedValueOnce({ success: false, error: 'RATE_LIMITED', retryAfter: 45 })
      rerender(<PingButton ping={makePing({ pingId: 'd6', listingId: 'ld6', token: 'tok-6' })} />)
      await act(async () => { fireEvent.click(btn()) })
      expect(btn().textContent).toBe('Rate-limited')
      expect(btn().disabled).toBe(true)
      act(() => { vi.advanceTimersByTime(30_000) })
      expect(btn().disabled).toBe(true)
      act(() => { vi.advanceTimersByTime(15_000) })
      expect(btn().textContent).toBe('Travel to hideout')
      expect(btn().disabled).toBe(false)
    } finally {
      offToast()
    }
  })

  it('stops VaalPingOrb 1s interval once the newest ping becomes cold and bounds seen cache', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-21T18:00:00Z'))

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')

    render(<VaalPingOrb onClick={() => {}} />)
    expect(setIntervalSpy).not.toHaveBeenCalled()

    act(() => {
      usePings.getState().addPing(makePing({ pingId: 'orb-1', listingId: 'orb-l1', at: Date.now() }))
    })
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.vaal-orb.hot')).toBeTruthy()

    // Within 90s of expiry → cooling; past expiry → cold and interval cleared
    act(() => { vi.advanceTimersByTime(220_000) })
    expect(document.querySelector('.vaal-orb.cooling')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(90_000) })
    expect(document.querySelector('.vaal-orb.cold')).toBeTruthy()
    expect(clearIntervalSpy).toHaveBeenCalled()

    // Verify pingStore.seen stays bounded under heavy bursts and resets on clear()
    act(() => {
      for (let i = 0; i < 250; i++) {
        usePings.getState().addPing(makePing({ pingId: `burst-${i}`, listingId: `list-${i}` }))
      }
    })
    expect(Object.keys(usePings.getState().seen).length).toBeLessThanOrEqual(200)
    expect(usePings.getState().pings.length).toBeLessThanOrEqual(100)
    act(() => { usePings.getState().clear() })
    expect(Object.keys(usePings.getState().seen).length).toBe(0)
  })

  it('useLiveWiring still fires banner and sound alerts after the 100-ping ring buffer fills', () => {
    let onPingCb = null
    vi.spyOn(window.poe2desktop.trade, 'onPing').mockImplementation((cb) => { onPingCb = cb; return () => {} })
    const sounds = []
    setChannels({ sound: (v, t) => sounds.push({ v, t }), os: () => {} })
    const banners = []
    const offBus = bus.on((t) => banners.push(t))

    const { unmount } = renderHook(() => useLiveWiring(() => {}))
    try {
      act(() => {
        for (let i = 0; i < 100; i++) {
          usePings.getState().addPing(makePing({ pingId: `cap-${i}`, listingId: `cap-l-${i}` }))
        }
      })
      expect(usePings.getState().pings.length).toBe(100)
      banners.length = 0
      sounds.length = 0

      // 101st distinct ping must still alert (banner + sound), NOT be treated as deduped!
      act(() => { onPingCb(makePing({ pingId: 'cap-100', listingId: 'cap-l-100' })) })
      expect(banners.length).toBe(1)
      expect(sounds.length).toBe(1)

      // Duplicate of ping 101 must NOT re-alert
      act(() => { onPingCb(makePing({ pingId: 'cap-100-dup', listingId: 'cap-l-100' })) })
      expect(banners.length).toBe(1)
      expect(sounds.length).toBe(1)
    } finally {
      setChannels({ sound: (v, t) => playPing(v, t), os: osNotify })
      offBus()
      unmount()
    }
  })

  it('shows listening or rate-limited copy instead of Press Go live when searches are armed', () => {
    useWorkspace.setState({
      loaded: true,
      loadError: null,
      tree: [{ id: 'w1', kind: 'search', name: 'Voices', slug: 'abc123', armed: true }],
    })
    usePings.getState().setEngine({ active: 1, budgetMax: 20 })
    usePings.getState().setSearchState({ itemId: 'w1', state: 'live' })

    const { rerender } = render(<LiveView league="Conquerors of Wraeclast" />)
    expect(document.querySelector('.live-placeholder')?.textContent).toBe('Listening for new listings…')

    act(() => {
      usePings.getState().setSearchState({
        itemId: 'w1',
        state: 'reconnecting',
        message: 'Trade site limited live connections; retrying automatically',
      })
    })
    rerender(<LiveView league="Conquerors of Wraeclast" />)
    expect(document.body.textContent).toContain('Trade site temporarily limited live connections.')
    expect(document.querySelector('.live-placeholder')?.textContent).not.toContain('Press Go live')
  })
})
