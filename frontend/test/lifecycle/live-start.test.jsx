import { afterEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useLiveSync, LIVE_SETTLE_MS } from '../../src/lib/liveWiring.js'
import { useWorkspace } from '../../src/lib/workspaceStore.js'
import { liveLabel, usePings } from '../../src/lib/pingStore.js'
import { installApiMock } from './setup.js'

afterEach(() => vi.useRealTimers())

it('rearms a rejected live start without a workspace edit and bounds repeated failures', async () => {
  vi.useFakeTimers()
  installApiMock()
  useWorkspace.setState({ loaded: true, tree: [{ kind: 'search', id: 'row', armed: true, slug: 'saved' }] })
  const start = vi.spyOn(window.poe2desktop.trade, 'startSearch').mockRejectedValue(new Error('disconnected'))
  const { unmount } = renderHook(() => useLiveSync('Test'))
  await act(async () => {})
  expect(start).toHaveBeenCalledTimes(1)
  expect(usePings.getState().searchStates.row).toBeUndefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(120000) })
  expect(start).toHaveBeenCalledTimes(4)
  expect(liveLabel({ armed: true }, usePings.getState().searchStates.row).text).toBe('Reconnecting…')
  start.mockImplementation(async () => {
    usePings.getState().setSearchState({ itemId: 'row', state: 'live' })
    return { ok: true }
  })
  await act(async () => useWorkspace.setState({ loaded: true }))
  expect(start).toHaveBeenCalledTimes(5)
  expect(usePings.getState().searchStates.row.state).toBe('live')
  expect(document.body.textContent).toBe('')
  unmount()
})

// QA 2026-11-24: a watch the trade site rejected showed "Reconnect session", but the button only flipped
// the watch off. It reconnects the account, and the watch starts again once the account is back.
it('Reconnect session on a rejected watch connects the account, then starts the watch again', async () => {
  installApiMock()
  const { default: LiveView } = await import('../../src/components/LiveView.jsx')
  const { fireEvent, render, screen } = await import('@testing-library/react')
  useWorkspace.setState({ loaded: true, tree: [{ kind: 'search', id: 'row', name: 'Circlet', armed: true, slug: 'saved' }] })
  const start = vi.spyOn(window.poe2desktop.trade, 'startSearch').mockResolvedValue({ ok: true })
  const sync = renderHook(() => useLiveSync('Test'))
  await act(async () => {})
  expect(start).toHaveBeenCalledTimes(1)
  // The engine rejected it: auth state, gone from the live set.
  act(() => {
    usePings.getState().setSearchState({ itemId: 'row', state: 'auth', message: 'Reconnect your PoE session' })
    usePings.getState().setEngine({ active: 0, activeIds: [], budgetMax: 20 })
  })
  render(<LiveView league="Test" />)
  const button = screen.getByRole('button', { name: 'Reconnect session' })
  await act(async () => { fireEvent.click(button) })
  expect(window.poe2desktop.connectSession).toHaveBeenCalledTimes(1)
  expect(useWorkspace.getState().tree[0].armed).toBe(true)
  expect(start).toHaveBeenCalledTimes(2)
  sync.unmount()
})

// QA, 2026-12-14: the owner's "New search" row held a search with no filters and was armed, so every launch
// ran a live search that matches every new listing in the league. An empty search is never run live.
it('an armed row whose search has no filters is not started, and the Live page says what to do', async () => {
  installApiMock()
  const { default: LiveView } = await import('../../src/components/LiveView.jsx')
  const { render, screen } = await import('@testing-library/react')
  const { slugOf } = await import('../../src/lib/session.js')
  const empty = slugOf({ status: { option: 'securable' }, stats: [{ type: 'and', filters: [], disabled: false }] })
  const real = slugOf({ status: { option: 'securable' }, type: 'Heavy Belt' })
  useWorkspace.setState({ loaded: true, tree: [{ kind: 'search', id: 'blank', name: 'New search', armed: true, slug: empty }, { kind: 'search', id: 'blank2', name: 'Another', armed: false, slug: empty }, { kind: 'search', id: 'belt', name: 'Belt', armed: true, slug: real }] })
  const start = vi.spyOn(window.poe2desktop.trade, 'startSearch').mockResolvedValue({ ok: true })
  const sync = renderHook(() => useLiveSync('Test'))
  await act(async () => {})
  expect(start.mock.calls.map(c => c[0])).toEqual(['belt'])
  render(<LiveView league="Test" />)
  expect(screen.getByText('add a filter first')).toBeTruthy()
  // One armed before the rule can still be stopped from the Live page.
  const { fireEvent } = await import('@testing-library/react')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })) })
  expect(useWorkspace.getState().tree[0].armed).toBe(false)
  expect(screen.getAllByText('add a filter first').length).toBe(2)
  sync.unmount()
})

// Review, 2026-12-14: the engine was matched to the armed rows by id alone, so a live row whose search was
// edited or repriced kept streaming the old search under the new one's name.
// It waits until the search has stopped changing, then switches once (owner, 2026-12-14).
it('a live row whose search changes is stopped and started again on the new search', async () => {
  vi.useFakeTimers()
  installApiMock()
  const { slugOf } = await import('../../src/lib/session.js')
  const belt = (max) => slugOf({ status: { option: 'securable' }, type: 'Heavy Belt', ...(max ? { filters: { trade_filters: { filters: { price: { max } } } } } : {}) })
  const A = belt(), B = belt(10), C = belt(20)
  const row = (slug, armed = true) => ({ tree: [{ kind: 'search', id: 'row', name: 'Belt', armed, slug, type: 'search' }] })
  useWorkspace.setState({ loaded: true, ...row(A) })
  const start = vi.spyOn(window.poe2desktop.trade, 'startSearch').mockImplementation(async (id) => {
    usePings.getState().setEngine({ active: 1, activeIds: [id], budgetMax: 20 }); return { ok: true }
  })
  const stop = vi.spyOn(window.poe2desktop.trade, 'stopSearch').mockImplementation(async () => {
    usePings.getState().setEngine({ active: 0, activeIds: [], budgetMax: 20 }); return { ok: true }
  })
  usePings.getState().setEngine({ active: 0, activeIds: [], budgetMax: 20 })
  const sync = renderHook(() => useLiveSync('Test'))
  await act(async () => {})
  expect(start.mock.calls.map(c => c[2])).toEqual([A])
  // The trade page changes its address twice per search (measured 2026-12-14): neither change drops the connection.
  await act(async () => useWorkspace.setState(row(B)))
  await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_SETTLE_MS - 1000) })
  await act(async () => useWorkspace.setState(row(C)))
  await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_SETTLE_MS - 1000) })
  expect(stop).not.toHaveBeenCalled()
  expect(start).toHaveBeenCalledTimes(1)
  // Quiet for the whole wait: one switch, to the search the row holds now.
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(stop).toHaveBeenCalledTimes(1)
  expect(start.mock.calls.map(c => c[2])).toEqual([A, C])
  // Changed and changed back before the wait is over: nothing restarts.
  await act(async () => useWorkspace.setState(row(B)))
  await act(async () => useWorkspace.setState(row(C)))
  await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_SETTLE_MS * 2) })
  expect(start).toHaveBeenCalledTimes(2)
  // Stopped while a switch is waiting: it stops, and the switch never happens.
  await act(async () => useWorkspace.setState(row(B)))
  await act(async () => useWorkspace.setState(row(B, false)))
  await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_SETTLE_MS * 2) })
  expect(stop).toHaveBeenCalledTimes(2)
  expect(start).toHaveBeenCalledTimes(2)
  sync.unmount()
})
