import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ignoredError } from './ignoredError.js'
import { BG_TAB_POLL_MS, TAB_POLL_MS, bgSyncDelay, boundedSyncDelay, nextReadIn, syncedTabs, zoneSyncDelay } from './currencyTab.js'
import { getSessionEpoch, hasCurrencyTab, onSessionEpoch } from './session.js'
import { capitalDirty, useStatus } from './statusStore.js'
import { SNAP } from './dests.js'

// Shared per-league check state, active sync coordinator, AFK flag, & serialized holdings write
// chain across StashView and background sync.
const tabCheckState = new Map()
const activeSyncs = new Map()     // league -> { promise, force, applyInView, applying }
const storeListeners = new Set()
const clientLogSubs = new Set()
let clientLogSource = null
let clientLogUnsub = null
let activeLookLeague = null
let playerAfk = false
let holdingsChain = Promise.resolve()

function notifyStore() {
  for (const fn of storeListeners) fn()
}

function subscribeStore(fn) {
  storeListeners.add(fn)
  return () => { storeListeners.delete(fn) }
}

export function isStashSyncing(lg) {
  return Boolean(lg && activeSyncs.has(lg))
}

export function useStashSyncing(lg) {
  return useSyncExternalStore(subscribeStore, () => isStashSyncing(lg), () => false)
}

export function useTabStatus(lg) {
  return useSyncExternalStore(subscribeStore, () => activeTabCheck(lg)?.status || 'idle', () => 'idle')
}

export function isPlayerAfk() {
  return playerAfk
}

function handleClientLogEvent(ev) {
  if (!ev?.type) return
  if (ev.type === 'afk-on') {
    playerAfk = true
    for (const sub of clientLogSubs) {
      if (sub.guard()) sub.onAfkOn?.()
    }
    return
  }
  if (ev.type === 'afk-off') {
    const wasAfk = playerAfk
    playerAfk = false
    if (!wasAfk) return
    for (const sub of clientLogSubs) {
      if (sub.guard()) sub.onAfkOff?.()
    }
    return
  }
  if (ev.type === 'zone') {
    playerAfk = false
    for (const sub of clientLogSubs) {
      if (sub.guard()) sub.onZone?.()
    }
  }
}

// Keep one always-on module-level Client.txt listener so playerAfk never goes stale while
// StashView is visible or while the user is on a non-Stash sub-tab (Merchant/Arbitrage/Calc).
function ensureClientLogListener() {
  const onEvent = window.poe2desktop?.clientLog?.onEvent
  if (typeof onEvent !== 'function') return
  if (clientLogSource === onEvent && clientLogUnsub) return
  clientLogUnsub?.()
  clientLogSource = onEvent
  clientLogUnsub = onEvent(handleClientLogEvent) || null
}

// Single shared Client.txt AFK/zone subscription for StashView (when hidden) and useStashBgSync.
export function subscribeStashClientLog({ guard = () => true, onAfkOn, onAfkOff, onZone }) {
  ensureClientLogListener()
  const sub = { guard, onAfkOn, onAfkOff, onZone }
  clientLogSubs.add(sub)
  return () => { clientLogSubs.delete(sub) }
}

function isLeagueActive(league) {
  const cur = useStatus.getState().status?.league
  return !cur || cur === league
}

// Cancel any in-flight main-process look() belonging to a different league (survives key={league} remounts).
export function cancelOtherLeagueSync(league) {
  if (!league || !activeLookLeague || activeLookLeague === league) return
  activeLookLeague = null
  if (hasCurrencyTab()) {
    window.poe2desktop.currencyTab.cancel().catch(() => ignoredError('cancel currency tab sync'))
  }
}

// Keep store capital.tab.at fresh immediately after an unchanged ok apply so tab switches never
// fall back to a stale timestamp while waiting for the next 30s /api/capital poll.
function patchStoreTabMeta(applied) {
  if (applied?.state !== 'ok' || !applied.tab || !applied.at) return
  const tabs = syncedTabs(applied.tabs, applied.tab)
  useStatus.setState((s) => {
    if (!s.capital) return {}
    return {
      capitalWrites: s.capitalWrites + 1,
      capital: { ...s.capital, tab: { ...(s.capital.tab || {}), name: applied.tab, tabs, at: applied.at } },
    }
  })
}

// Shared post-apply bookkeeping for both StashView and background sync: records cooldown/status,
// bumps stash history rev when recorded, and patches store tab.at on unchanged ok applies.
// Guards against stamping an abandoned league's metadata onto a newly selected league.
export function recordAppliedTab(league, applied) {
  const st = applied.state || 'none'
  recordTabCheck(league, nextReadIn(applied), st)
  if (!isLeagueActive(league)) return false
  if (applied.history) {
    useStatus.setState((s) => ({ stashHistoryRev: s.stashHistoryRev + 1 }))
  }
  if (!didTabSyncChange(applied)) patchStoreTabMeta(applied)
  return true
}

export function enqueueHoldings(fn) {
  const run = holdingsChain.then(fn)
  holdingsChain = run.catch(() => ignoredError('holdings chain'))
  return run
}

export function recordTabCheck(lg, nextMs, status) {
  tabCheckState.set(lg, { at: Date.now(), nextMs, status, epoch: getSessionEpoch() })
  notifyStore()
}

export function activeTabCheck(lg) {
  const prev = tabCheckState.get(lg) || null
  if (prev?.status === 'auth' && prev.epoch !== getSessionEpoch()) return null
  return prev
}

export function forgetTabCheck(lg) {
  if (tabCheckState.delete(lg)) notifyStore()
}

export function clearTabCheckState() {
  tabCheckState.clear()
  activeSyncs.clear()
  clientLogUnsub?.()
  clientLogUnsub = null
  clientLogSource = null
  clientLogSubs.clear()
  activeLookLeague = null
  playerAfk = false
  notifyStore()
}

// Single shared currencyTab.look primitive + outcome classification for StashView and background sync.
async function lookCurrencyTab(league, { full = false } = {}) {
  activeLookLeague = league
  let look
  try {
    look = await window.poe2desktop.currencyTab.look({ league, full })
  } catch (e) {
    look = { ok: false, error: String(e?.message || e) }
  } finally {
    if (activeLookLeague === league) activeLookLeague = null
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

export function didTabSyncChange(r) {
  return r?.state === 'ok' && Object.keys(r.changed || {}).length > 0
}

function invalidateBgCapital(reason) {
  const store = useStatus.getState()
  store.markCapitalStale()
  store.refresh().catch(() => ignoredError(reason))
}

// Land a background apply() under the same salesFetching + commitCapitalReload + markCapitalStale
// invariants as StashView.runLandHoldings so switching to Stash mid-apply never seeds stale counts.
export async function landBackgroundApply(league, isStopped, { force = false } = {}) {
  return enqueueHoldings(async () => {
    if (isStopped()) return null
    const st0 = useStatus.getState()
    if (capitalDirty.size || st0.salesFetching || st0.capitalSaving || st0.capitalStale) return null
    useStatus.setState({ salesFetching: true })
    try {
      let applied
      try {
        applied = await window.poe2desktop.currencyTab.apply({ league, force, reuse: false })
      } catch {
        applied = { ok: false, unknownCommit: true }
      }
      if (!applied?.ok) {
        if (applied?.unknownCommit) invalidateBgCapital('refresh after unknown bg commit')
        return applied
      }
      const stillActive = recordAppliedTab(league, applied)
      if (stillActive && didTabSyncChange(applied)) {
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

export function isStashBgSyncActive(tab, stashSub) {
  return tab !== 'Stash' || (stashSub ?? 'stash') !== 'stash'
}

// Single per-league sync coordinator across StashView remounts and background sync:
// prevents duplicate look()/apply() races on currencytab.js's single-use completed snapshot,
// keeps syncing true continuously across look -> apply, and hands off cleanly if StashView unmounts.
export function runCoordinatedTabSync(league, { full = false, force = false, manual = false, applyInView = null } = {}) {
  const existing = activeSyncs.get(league)
  if (existing) {
    if (existing.applying && force && !existing.force) {
      return existing.promise.then((prev) => (
        isLeagueActive(league) ? runCoordinatedTabSync(league, { full, force, manual, applyInView }) : prev
      ))
    }
    if (force) existing.force = true
    if (manual) existing.manual = true
    if (applyInView && (manual || !existing.manual)) existing.applyInView = applyInView
    return existing.promise
  }

  cancelOtherLeagueSync(league)
  const entry = { force, manual, applyInView, applying: false, promise: null }

  entry.promise = (async () => {
    try {
      const res = await lookCurrencyTab(league, { full })
      if (res.kind !== 'ready') {
        if (res.kind === 'error' || res.kind === 'not-ready') {
          recordTabCheck(league, res.nextMs, res.status)
        }
        return { stage: 'look', res, applied: null }
      }

      entry.applying = true
      let applied
      const viewApply = entry.applyInView
      if (viewApply) {
        applied = await viewApply({ force: entry.force })
      }
      if (applied === undefined) {
        applied = await landBackgroundApply(league, () => !isLeagueActive(league), { force: entry.force })
      }
      if (!applied?.ok && isLeagueActive(league)) {
        const failStatus = applied && applied.ok === false
          ? 'error'
          : (activeTabCheck(league)?.status === 'error' ? 'error' : 'deferred')
        recordTabCheck(league, TAB_POLL_MS, failStatus)
      }
      return { stage: 'apply', res, applied }
    } finally {
      if (activeSyncs.get(league) === entry) {
        activeSyncs.delete(league)
        notifyStore()
      }
    }
  })()

  activeSyncs.set(league, entry)
  notifyStore()
  return entry.promise
}

// Safe background public-stash sync when the user is on another tab (Board, Trading, Economy, Settings).
// Polls on the 20m background cadence, triggers ~90s after PoE 2 zone changes (strictly capped by the
// 10m cooldown), pauses while AFK, and resumes immediately if the PoE session reconnects after auth expiry.
export function useStashBgSync({ active, league, connected, tabAt }) {
  const [epoch, setEpoch] = useState(getSessionEpoch)
  useEffect(() => onSessionEpoch(setEpoch), [])
  useEffect(() => { if (!SNAP) ensureClientLogListener() }, [active, connected])
  const tabAtRef = useRef(tabAt)
  useLayoutEffect(() => { tabAtRef.current = tabAt })
  const hasTab = Boolean(tabAt)

  useEffect(() => {
    if (league) cancelOtherLeagueSync(league)
  }, [league])

  useEffect(() => {
    if (SNAP || !active || !league || !connected || !hasTab || !hasCurrencyTab()) return
    let stopped = false
    let running = false
    let timer = null
    let scheduledAt = null

    const clearTimer = () => {
      if (timer != null) {
        clearTimeout(timer)
        timer = null
      }
      scheduledAt = null
    }

    const schedule = (ms, kind = 'bg') => {
      clearTimer()
      if (stopped || playerAfk || ms == null) return
      scheduledAt = Date.now() + ms
      timer = setTimeout(() => run(kind), ms)
    }

    const scheduleSooner = (ms, kind = 'zone') => {
      if (stopped || playerAfk || running || ms == null) return
      const targetAt = Date.now() + ms
      if (scheduledAt != null && scheduledAt <= targetAt) return
      schedule(ms, kind)
    }

    const run = async (kind = 'bg') => {
      clearTimer()
      if (stopped || playerAfk || running) return
      if (!isStashSyncing(league)) {
        const owed = boundedSyncDelay({
          connected,
          syncedAt: tabAtRef.current,
          prevCheck: activeTabCheck(league),
          minDelay: 0,
          cadenceMs: kind === 'zone' ? TAB_POLL_MS : BG_TAB_POLL_MS,
        })
        if (owed == null) return
        if (owed > 0) {
          schedule(owed, kind)
          return
        }
      }
      running = true
      try {
        const outcome = await runCoordinatedTabSync(league, { full: false, force: false })
        if (stopped) return
        if (outcome.stage === 'look') {
          const { res } = outcome
          if (res.kind === 'cancelled') {
            schedule(BG_TAB_POLL_MS)
          } else {
            schedule(res.nextMs == null ? null : Math.max(BG_TAB_POLL_MS, res.nextMs))
          }
          return
        }
        const { applied } = outcome
        schedule(applied?.ok && nextReadIn(applied) == null ? null : BG_TAB_POLL_MS)
      } finally {
        running = false
      }
    }

    const offClientLog = subscribeStashClientLog({
      guard: () => !stopped,
      onAfkOn: clearTimer,
      onAfkOff: () => {
        if (!running) {
          schedule(bgSyncDelay({ connected, tabAt: tabAtRef.current, prevCheck: activeTabCheck(league) }))
        }
      },
      onZone: () => {
        if (isStashSyncing(league)) {
          if (!running && timer == null) schedule(BG_TAB_POLL_MS)
          return
        }
        scheduleSooner(zoneSyncDelay({ connected, syncedAt: tabAtRef.current, prevCheck: activeTabCheck(league) }), 'zone')
      },
    })
    schedule(bgSyncDelay({ connected, tabAt: tabAtRef.current, prevCheck: activeTabCheck(league) }))
    return () => {
      stopped = true
      clearTimer()
      offClientLog?.()
    }
  }, [active, league, connected, hasTab, epoch])
}
