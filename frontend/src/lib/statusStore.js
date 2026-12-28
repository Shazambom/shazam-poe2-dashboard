import { ignoredError } from './ignoredError.js'
import { create } from 'zustand'
import { api, cleanErr, toast } from './api.js'
import { nextPollMs } from './capital.js'
import { capitalEntries, countedFromEdits, deltasFromEdits, reconcileCapital, restoreFailedEdits } from './stash.js'
import { isQuitting, registerFlush } from './quitFlush.js'
import { createSaveQueue } from './saveQueue.js'
import { RETRY_MS, sleep, withRetry } from './retry.js'

// The ONE poll of the app-level status: /api/status + /api/capital every 30s (started by App),
// the rate budget, and the saved settings. Views that used to poll /api/session, /api/oauth/status
// or fetch /api/settings on their own read this store; writes to settings go through saveSettings
// so the cached copy never goes stale. `refresh()` is what a view calls after it changed something.
let capitalQueue = Promise.resolve()    // holdings writes, serialised across mounts (saveCapital)
const failedCounted = new Set()           // recount currencies from a rejected PUT, carried into the next queued PUT
const failedEdits = new Map()             // unsaved edits from a rejected PUT superseded by another queued PUT
// Unacknowledged Add-bar delta batch from a failed PUT: replayed with its original `delta_id`
// before any new delta batch is sent, so intervening edits can never double-apply an ambiguous commit.
let unackedDelta = null
let deltaSeq = 0
const canonicalDeltaKey = (d) => JSON.stringify(Object.entries(d).sort())
function subtractAppliedDeltas(edits, applied) {
  const next = new Map()
  for (const [cur, ed] of edits) {
    if (ed?.kind === 'add' && Object.prototype.hasOwnProperty.call(applied, cur)) {
      const rem = Number(ed.delta) - Number(applied[cur])
      if (Math.abs(rem) > 1e-9) next.set(cur, { kind: 'add', delta: rem })
    } else {
      next.set(cur, ed)
    }
  }
  return next
}
// Unsaved Stash edits shared across mounts so an unmount mid-fetch or a failed unmount PUT is never lost.
export const capitalDirty = new Map()
let capitalRetryGen = 0                   // bumped by every new holdings write: it carries the failed edits, so the retry stops
let lastCapitalError = null               // the newest failed holdings write, shown once the retries give up

export const useStatus = create((set, get) => ({
  status: null,      // /api/status (league, digest/orderbook feed states, session, oauth, …)
  capital: null,     // /api/capital
  settings: null,    // /api/settings (the saved user settings)
  rateLimits: null,  // /api/ratelimits (the trade site's budgets); null until asked, and after a failed read

  capitalSaving: false,   // a holdings write is in flight (the Stash re-reads holdings only after it lands)
  capitalWrites: 0,       // bumped by every holdings write: a poll that started before one never overwrites it
  capitalCreditRev: 0,    // bumped when a sales credit updates holdings (reconciles any mounted Stash editor)
  stashHistoryRev: 0,     // bumped whenever a stash sync records a new snapshot (foreground or background)
  salesFetching: false,   // true while any Stash sales fetch is in flight (holds edits across remounts)
  capitalStale: false,    // true after a confirmed credit whose capital reload failed (blocks stale re-seeding)
  refresh: async () => {
    const writes = get().capitalWrites
    try {
      const [s, c] = await Promise.all([api.status(), api.capital()])
      set(get().capitalWrites === writes ? { status: s, capital: c, capitalStale: false } : { status: s })
    } catch (e) { console.error(e) }
  },
  // Asked by the Live page while a live search runs (its limit banner); a failed read is "unknown".
  loadRateLimits: async () => {
    try { set({ rateLimits: await api.rateLimits() }) } catch { set({ rateLimits: null }) }
  },
  loadSettings: async () => {
    const s = applySettings(await api.settings())
    set({ settings: s })
    syncTheme?.(s.theme, s.custom_themes)
    return s
  },
  // The one holdings write: PUT /api/capital, serialised so a flush on unmount cannot overtake a newer write
  // or race a sales fetch on a fresh mount. `counted`: currencies whose total the user typed.
  saveCapital: (entries, counted = [], edits = null, { fromRetry = false } = {}) => {
    if (!fromRetry) capitalRetryGen++
    const prev = capitalQueue
    const run = prev.catch(() => ignoredError('resume capital queue')).then(async () => {
      const sendCounted = failedCounted.size ? [...new Set([...failedCounted, ...counted])] : counted
      failedCounted.clear()
      let pendingEdits = edits?.size ? restoreFailedEdits(failedEdits, edits) : new Map(failedEdits)
      failedEdits.clear()
      let sendDeltas = deltasFromEdits(pendingEdits)
      let hasDeltas = Object.keys(sendDeltas).length > 0
      let deltaKey = hasDeltas ? canonicalDeltaKey(sendDeltas) : null
      try {
        if (unackedDelta && (!hasDeltas || deltaKey !== unackedDelta.key)) {
          await api.putCapital(unackedDelta.entries, unackedDelta.counted, unackedDelta.deltas, unackedDelta.id)
          const applied = unackedDelta.deltas
          unackedDelta = null
          pendingEdits = subtractAppliedDeltas(pendingEdits, applied)
          sendDeltas = deltasFromEdits(pendingEdits)
          hasDeltas = Object.keys(sendDeltas).length > 0
          deltaKey = hasDeltas ? canonicalDeltaKey(sendDeltas) : null
        }
        const deltaId = hasDeltas
          ? (unackedDelta && unackedDelta.key === deltaKey ? unackedDelta.id : `d-${Date.now()}-${++deltaSeq}`)
          : null
        if (hasDeltas) {
          unackedDelta = { id: deltaId, key: deltaKey, deltas: sendDeltas, entries, counted: sendCounted }
        }
        const c = await (hasDeltas
          ? api.putCapital(entries, sendCounted, sendDeltas, deltaId)
          : api.putCapital(entries, sendCounted))
        if (!hasDeltas || unackedDelta?.id === deltaId) unackedDelta = null
        set(st => ({ capital: c, capitalWrites: st.capitalWrites + 1, capitalStale: false }))
        return c
      } catch (e) {
        lastCapitalError = e
        for (const cur of sendCounted) failedCounted.add(cur)
        if (pendingEdits.size) {
          if (capitalQueue === run) {
            const restored = restoreFailedEdits(pendingEdits, capitalDirty)
            capitalDirty.clear()
            for (const [k, v] of restored) capitalDirty.set(k, v)
            if (!fromRetry && !isQuitting()) scheduleCapitalRetry()
          } else {
            for (const [k, v] of pendingEdits) failedEdits.set(k, v)
          }
        }
        throw e
      } finally {
        if (capitalQueue === run) set({ capitalSaving: false })
      }
    })
    capitalQueue = run
    set(st => ({ capitalSaving: true, capitalWrites: st.capitalWrites + 1 }))
    return run
  },
  waitCapital: () => {
    const q = capitalQueue
    return q.then(() => true, () => {
      if (capitalQueue === q) capitalQueue = Promise.resolve()
      return false
    })
  },
  markCapitalStale: () => set(st => ({ capitalStale: true, capitalWrites: st.capitalWrites + 1 })),
  commitCapitalReload: (post, writesBefore, statusData = null) => set(st => {
    const extra = statusData ? { status: statusData } : {}
    return st.capitalWrites === writesBefore
      ? { ...extra, capital: post, capitalWrites: st.capitalWrites + 1, capitalCreditRev: st.capitalCreditRev + 1, capitalStale: false }
      : { ...extra }
  }),
  reloadCapitalAfterSync: async () => {
    await get().waitCapital()
    const writesBefore = get().capitalWrites
    const [post, statusData] = await Promise.all([
      api.capital(),
      api.status().catch(() => null),
    ])
    get().commitCapitalReload(post, writesBefore, statusData)
  },
  // One at a time, in the order made: a later save always lands last (an Arbitrage preset after a pending edit).
  saveSettings: patch => settingsQueue.save(patch),
}))

let settingsBase = null
let publishedSettings = null
const applySettings = raw => {
  settingsBase = raw
  const settings = settingsQueue.overlay(raw)
  publishedSettings = settings
  return settings
}

// Optimistic patches stay over the cached settings and travel with the next write even after retries run out;
// non-optimistic saves revert to the confirmed base once retries are exhausted.
const settingsQueue = createSaveQueue(patch => api.putSettings(patch), {
  delays: RETRY_MS,
  publish: () => useStatus.setState(state => {
    if (state.settings !== publishedSettings) settingsBase = state.settings
    const settings = settingsQueue.overlay(settingsBase)
    publishedSettings = settings
    return settings === state.settings ? state : { settings }
  }),
  acknowledge: saved => useStatus.setState({ settings: applySettings(saved) }),
})

export const persistSettings = patch => settingsQueue.save(patch, true)

// Mounted StashView registers its autosave editor here so statusStore stays the sole registered
// capital quit writer and awaits the editor explicitly rather than racing a microtask.
let capitalEditor = null
export function registerCapitalEditor(editor) {
  capitalEditor = editor
  return () => { if (capitalEditor === editor) capitalEditor = null }
}

// Sends every unsaved holdings edit (the editor's pending one, then any a failed write left behind).
// Quit runs it; so does the retry of a failed write. Resolves false when it cannot send yet.
async function flushCapital({ fromRetry = false } = {}) {
  const editor = capitalEditor
  if (editor) {
    const ok = await editor.flush()
    if (!ok) return false
  }
  const state = useStatus.getState()
  if (state.capitalSaving) return state.waitCapital()
  if (!capitalDirty.size) return true
  if (!state.capital || state.capitalStale || state.salesFetching) return false
  editor?.discard()
  const edits = new Map(capitalDirty)
  const { qty } = reconcileCapital(state.capital, edits)
  capitalDirty.clear()
  await state.saveCapital(capitalEntries(qty), countedFromEdits(edits), edits, { fromRetry })
  return true
}
registerFlush(() => flushCapital())

// A failed holdings write is sent again on the app's bounded schedule, saying nothing while a retry may
// still land it; once every retry failed, one toast. A newer write carries the edits, so it ends this.
function scheduleCapitalRetry() {
  const token = ++capitalRetryGen
  const stop = () => token !== capitalRetryGen || isQuitting()
  ;(async () => {
    await sleep(RETRY_MS[0])
    if (stop()) return
    await withRetry(async () => {
      if (stop()) return
      if (!(await flushCapital({ fromRetry: true }))) throw lastCapitalError ?? new Error('Could not save holdings')
    }, { delays: RETRY_MS.slice(1), stop })
  })().catch(() => { if (!stop()) toast(cleanErr(lastCapitalError), false) })
}

// themeStore registers this so a loaded settings blob paints its theme (no import cycle).
let syncTheme = null
export const onSettingsTheme = (fn) => { syncTheme = fn }

// The settings blob, fetched once (deduped across concurrent callers) and kept fresh by saveSettings.
let settingsInflight = null
export const ensureSettings = () => {
  const st = useStatus.getState()
  if (st.settings) return Promise.resolve(st.settings)
  if (!settingsInflight) {
    settingsInflight = st.loadSettings().finally(() => { settingsInflight = null })
  }
  return settingsInflight
}

// Start the 30s status poll (every few seconds while Capital is syncing, lib/capital.js
// nextPollMs); returns the stop function (App owns the lifetime).
export function startStatusPolling(ms = 30000) {
  let t = null, stopped = false
  const tick = async () => {
    await useStatus.getState().refresh()
    if (!stopped) t = setTimeout(tick, nextPollMs(useStatus.getState().capital, ms))
  }
  tick()
  ensureSettings().catch(() => ignoredError('load settings'))
  return () => { stopped = true; clearTimeout(t) }
}
