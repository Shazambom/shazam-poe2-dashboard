import { useEffect, useState } from 'react'
import { ignoredError } from './ignoredError.js'
import { BG_TAB_POLL_MS, bgSyncDelay, nextReadIn } from './currencyTab.js'
import { getSessionEpoch, hasCurrencyTab, onSessionEpoch } from './session.js'
import { capitalDirty, useStatus } from './statusStore.js'
import { SNAP } from './dests.js'

// Shared per-league check state & serialized holdings write chain across StashView and background sync.
const tabCheckState = new Map()
let holdingsChain = Promise.resolve()

export function enqueueHoldings(fn) {
  const run = holdingsChain.then(fn)
  holdingsChain = run.catch(() => ignoredError('holdings chain'))
  return run
}

export function recordTabCheck(lg, nextMs, status) {
  tabCheckState.set(lg, { at: Date.now(), nextMs, status, epoch: getSessionEpoch() })
}

export function activeTabCheck(lg) {
  const prev = tabCheckState.get(lg) || null
  if (prev?.status === 'auth' && prev.epoch !== getSessionEpoch()) {
    tabCheckState.delete(lg)
    return null
  }
  return prev
}

export function forgetTabCheck(lg) {
  tabCheckState.delete(lg)
}

export function clearTabCheckState() {
  tabCheckState.clear()
}

// Single shared currencyTab.look primitive + outcome classification for StashView and background sync.
export async function lookCurrencyTab(league, { full = false } = {}) {
  let look
  try {
    look = await window.poe2desktop.currencyTab.look({ league, full })
  } catch (e) {
    look = { ok: false, error: String(e?.message || e) }
  }
  if (look?.error === 'cancelled') return { look, kind: 'cancelled', status: null, nextMs: null }
  if (!look?.ok) {
    const status = look?.error === 'auth' ? 'auth' : look?.error === 'rate' ? 'rate' : 'error'
    return { look, kind: 'error', status, nextMs: nextReadIn(look) }
  }
  if (!look.ready) {
    return { look, kind: 'not-ready', status: look.state || 'none', nextMs: nextReadIn(look) }
  }
  return { look, kind: 'ready', status: 'ready', nextMs: null }
}

function invalidateBgCapital(reason) {
  const store = useStatus.getState()
  store.markCapitalStale()
  store.refresh().catch(() => ignoredError(reason))
}

// Land a background apply() under the same salesFetching + commitCapitalReload + markCapitalStale
// invariants as StashView.runLandHoldings so switching to Stash mid-apply never seeds stale counts.
async function landBackgroundApply(league, isStopped) {
  return enqueueHoldings(async () => {
    if (isStopped()) return null
    const st0 = useStatus.getState()
    if (capitalDirty.size || st0.salesFetching || st0.capitalSaving || st0.capitalStale) return null
    useStatus.setState({ salesFetching: true })
    try {
      let applied
      try {
        applied = await window.poe2desktop.currencyTab.apply({ league, force: false, reuse: false })
      } catch {
        applied = { ok: false, unknownCommit: true }
      }
      if (!applied?.ok) {
        if (applied?.unknownCommit) invalidateBgCapital('refresh after unknown bg commit')
        return applied
      }
      const st = applied.state || 'none'
      recordTabCheck(league, nextReadIn(applied), st)
      if (applied.history) {
        useStatus.setState((s) => ({ stashHistoryRev: s.stashHistoryRev + 1 }))
      }
      if (st === 'ok' && Object.keys(applied.changed || {}).length > 0) {
        try {
          await useStatus.getState().reloadCapitalAfterSync()
        } catch {
          invalidateBgCapital('reload after bg stash sync')
        }
      }
      return applied
    } finally {
      useStatus.setState({ salesFetching: false })
    }
  })
}

// Safe hourly background public-stash sync when the user is on another tab (Board, Trading, Economy, Settings).
// Pauses while Stash is open and resumes immediately if the PoE session reconnects after an auth expiry.
export function useStashBgSync({ active, league, connected, tabAt }) {
  const [epoch, setEpoch] = useState(getSessionEpoch)
  useEffect(() => onSessionEpoch(setEpoch), [])

  useEffect(() => {
    if (SNAP || !active || !league || !connected || !tabAt || !hasCurrencyTab()) return
    let stopped = false
    let timer = null

    const schedule = (ms) => {
      if (stopped || ms == null) return
      clearTimeout(timer)
      timer = setTimeout(run, ms)
    }

    const run = async () => {
      if (stopped) return
      if (document.visibilityState === 'hidden') {
        schedule(BG_TAB_POLL_MS)
        return
      }
      const res = await lookCurrencyTab(league, { full: false })
      if (stopped) return
      if (res.kind === 'cancelled') {
        schedule(BG_TAB_POLL_MS)
        return
      }
      if (res.kind !== 'ready') {
        recordTabCheck(league, res.nextMs, res.status)
        schedule(res.nextMs == null ? null : Math.max(BG_TAB_POLL_MS, res.nextMs))
        return
      }

      const applied = await landBackgroundApply(league, () => stopped)
      if (stopped) return
      schedule(applied?.ok && nextReadIn(applied) == null ? null : BG_TAB_POLL_MS)
    }

    const delay = bgSyncDelay({ connected, tabAt, prevCheck: activeTabCheck(league) })
    schedule(delay)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [active, league, connected, tabAt, epoch])
}
