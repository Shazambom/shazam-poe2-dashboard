import { createStore, useStore } from 'zustand'
import { ignoredError } from '../lib/ignoredError.js'
import { Suspense, lazy, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, fmt, surface, toast, undoToast } from '../lib/api.js'
import { rangeLabel } from '../lib/horizonStore.js'
import { wealthDigits, wealthNumber, stashUnit, STASH_UNITS } from '../lib/wealth.js'
import { useAutosave } from '../lib/hooks.js'
import { useStatus, ensureSettings, capitalDirty, registerCapitalEditor } from '../lib/statusStore.js'
import { useSync } from '../lib/syncStore.js'
import { useWorkspace } from '../lib/workspaceStore.js'
import { flatten } from '../lib/tree.js'
import { salesStats, relativeTime, rarityOf } from '../lib/sales.js'
import { holdingWorth } from '../lib/capital.js'
import { CASH, addAmount, recordPendingEdit, countedFromEdits, capitalEntries, reconcileCapital, cleanQty, parseAmount, stashGroups, netWorth, liquidNetWorth, flipGroup, flipFold, isFolded, groupAccent, isCounted, stashMatches, salesToast, UNGROUPED } from '../lib/stash.js'
import { DISCOVER_MAX_TRIES, DISCOVER_POLL_MS, TAB_POLL_MS, TIP_DISMISS_KEY, hiddenTabWait, nextReadIn, tabAutoCooldown, tabNotice } from '../lib/currencyTab.js'
import { chartPoints, deltaTone, formatSigned, nextFallbackRange, readHistoryHours, shortTime, toneColor, unitIndex, writeHistoryHours } from '../lib/stashHistory.js'
import { activeTabCheck, didTabSyncChange, enqueueHoldings, forgetTabCheck, lookCurrencyTab, recordTabCheck } from '../lib/stashTabSync.js'
import { diag } from '../lib/diag.js'
import { connectSessionWithToast, hasCurrencyTab, hasTradeEngine as isDesktop } from '../lib/session.js'
import { nav } from '../lib/nav.js'
import { useCurrencies } from '../lib/icons.js'
import { Spark } from './CardDetail.jsx'
import ItemCard from './ItemCard.jsx'
import Cur from './Cur.jsx'
import CurrencyPicker from './CurrencyPicker.jsx'
import { CurrencyTabChip, CurrencyTabStrip } from './CurrencyTabNotice.jsx'
import RefreshButton from './RefreshButton.jsx'
import Toggle from './Toggle.jsx'
import Wealth, { Native } from './Wealth.jsx'

const StashTrendPanel = lazy(() => import('./StashTrendPanel.jsx'))

const POLL_MS = 10 * 60 * 1000
// Last sales fetch per league, kept across tab switches: re-opening the tab must NOT spend another request
// (the history endpoint penalises for ~1 h and the budget is shared by every machine on the account).
const lastFetchAt = new Map()
let tabGen = 0
const tabRemainingWait = (lg, syncedAt) => tabAutoCooldown({
  prevCheck: activeTabCheck(lg),
  syncedAt,
})
const FOLD_KEY = 'arbiter:stash-folded'
const readFolds = () => { try { return JSON.parse(localStorage.getItem(FOLD_KEY)) || {} } catch { return {} } }
const writeFolds = (f) => { try { localStorage.setItem(FOLD_KEY, JSON.stringify(f)) } catch { ignoredError('store folded groups') } }
const readTipDismissed = () => { try { return localStorage.getItem(TIP_DISMISS_KEY) === '1' } catch { return false } }
const writeTipDismissed = () => { try { localStorage.setItem(TIP_DISMISS_KEY, '1') } catch { ignoredError('store stash tab tip') } }

function createCapitalDraft() {
  const store = createStore(() => null)
  const setQty = update => store.setState(update, true)
  return {
    store, setQty,
    invalidate(discard) {
      discard()
      capitalDirty.clear()
      setQty(null)
    },
    seed(capital, arm, save) {
      const { qty, needsSave } = reconcileCapital(capital, capitalDirty)
      setQty(qty)
      arm()
      if (needsSave) save(qty)
    },
  }
}

// The Stash tab: what you hold, grouped by the game's own category for each item (lib/stash.js), with
// net worth and liquid net worth, and the trade site's Merchant History beside it (new sales are credited
// to the holdings). Holdings edit here; the Arbitrage rail only shows the part a loop may start from.
export default function StashView({ league }) {
  const status = useStatus(s => s.status)
  const refreshHeader = useStatus(s => s.refresh)
  const { list: currencies, nameOf } = useCurrencies()
  const sel = league || ''

  // ---- holdings (the editor that used to be the "What you hold" card)
  // The store's capital is THE copy: a save puts the server's answer there, and a poll that started
  // before a save never overwrites it (statusStore).
  const data = useStatus(s => s.capital)
  const [draft] = useState(createCapitalDraft)
  const qty = useStore(draft.store)
  const { setQty } = draft
  const qtyRef = useRef(null)
  useLayoutEffect(() => { qtyRef.current = qty }, [qty])
  // Unsaved edits live in the store-shared `capitalDirty` Map so edits held during a fetch or restored
  // after a failed unmount PUT survive across Stash mounts; `statusStore.saveCapital` carries failed recount
  // cutoffs and edits forward into any newer queued PUT and restores into `capitalDirty` only if the queue tail rejects.
  // `quiet`: an edit's save says nothing when it fails; statusStore retries it and speaks only if that fails too.
  const commitCapital = async (rows, { notifyCredit = false, quiet = false } = {}) => {
    const entries = capitalEntries(rows)
    const edits = new Map(capitalDirty)
    const counted = countedFromEdits(edits)
    capitalDirty.clear()
    const saving = useStatus.getState().saveCapital(entries, counted, edits)
    await (quiet ? saving : surface(saving))
    if (notifyCredit) useStatus.setState(st => ({ capitalCreditRev: st.capitalCreditRev + 1 }))
  }
  const { state: saveState, save, flush, hold, release, discard, arm } = useAutosave((rows) => commitCapital(rows, { quiet: true }), 700, { register: false, quiet: true })
  useEffect(() => registerCapitalEditor({ flush, discard }), [flush, discard])
  // Never seed from a copy older than a save in flight or a confirmed sales credit whose reload hasn't landed yet.
  const capitalSaving = useStatus(s => s.capitalSaving)
  const capitalStale = useStatus(s => s.capitalStale)
  const salesFetching = useStatus(s => s.salesFetching)
  const tick = useSync(s => s.tick)
  const tick0 = useRef(tick)
  const setOne = (c, v) => {
    recordPendingEdit(capitalDirty, c, { kind: 'count', value: v })
    setQty(r => { const n = { ...r, [c]: v }; save(n); return n })
  }

  // ---- the "count toward liquid net worth" switches (settings `stash_counted`; only choices are stored)
  const stored = useStatus(s => s.settings?.stash_counted)
  const [lastStored, setLastStored] = useState(stored)
  const [choices, setChoices] = useState(() => stored ? { ...stored } : null)
  useEffect(() => { ensureSettings().catch(() => ignoredError('load stash settings')) }, [])
  // Stored choices load under any made before the settings arrived (those are newer).
  if (stored !== lastStored) {
    setLastStored(stored)
    if (stored) setChoices(c => ({ ...stored, ...(c || {}) }))
  }
  const choose = (patch) => {
    setChoices(c => ({ ...(c || {}), ...patch }))
    // A switched-off holding also stops being arbitrage capital: re-read the holdings once saved.
    useStatus.getState().saveSettings({ stash_counted: patch }).then(() => refreshHeader()).catch(() => toast('Could not save that choice', false))
  }
  // Removing a holding forgets its switch too: added back later, it starts at the default.
  const remove = (c) => {
    recordPendingEdit(capitalDirty, c, { kind: 'remove' })
    setQty(r => { const n = { ...r }; delete n[c]; save(n); return n })
    if (choices && c in choices) choose({ [c]: null })
  }

  // ---- groups
  const groupOf = useMemo(() => Object.fromEntries(currencies.map(c => [c.id, c.group])), [currencies])
  const rows = useMemo(() => Object.keys(qty || {}).map(c => {
    const v = data?.rows.find(r => r.currency === c)
    return { ...(v || {}), currency: c, name: nameOf(c), typed: qty[c] }
  }), [qty, data, nameOf])
  const dflt = data?.counted_by_default   // the one default (backend settings.STASH_COUNTED_BY_DEFAULT)
  const groups = useMemo(() => stashGroups(rows, groupOf, choices, dflt), [rows, groupOf, choices, dflt])
  const total = netWorth(rows)
  const syncing = !!data?.syncing
  const liquid = syncing ? null : liquidNetWorth(rows, choices, dflt)
  const icons = data?.group_icons || {}
  const unitChoice = useStatus(s => s.settings?.stash_unit) ?? null
  const storedCustomTabs = useStatus(s => s.settings?.stash_sync_tabs)
  const [lastStoredTabs, setLastStoredTabs] = useState(storedCustomTabs)
  const [customTabs, setCustomTabs] = useState(() => storedCustomTabs || [])
  if (storedCustomTabs !== lastStoredTabs) {
    setLastStoredTabs(storedCustomTabs)
    if (storedCustomTabs) setCustomTabs(storedCustomTabs)
  }
  const pairUnit = stashUnit(total, data?.reference ?? 'exalted', status?.wealth_prices, unitChoice)   // both figures, one scale
  const chooseUnit = (u) => useStatus.getState().saveSettings({ stash_unit: u }).catch(() => toast('Could not save that choice', false))
  const ref = data?.reference ?? 'exalted'

  // The add bar (pinned at the top): pick a currency, say how many, Add.
  const [pick, setPick] = useState('')
  const pickRef = useRef('')            // the pick as of now: a second press in the same instant finds none
  useLayoutEffect(() => { pickRef.current = pick }, [pick])
  const [amount, setAmount] = useState('1')
  const addPicked = () => {
    const id = pickRef.current, n = parseAmount(amount)
    if (!id || n == null) return
    pickRef.current = ''
    recordPendingEdit(capitalDirty, id, { kind: 'add', delta: n })
    setQty(r => {
      const next = addAmount(r, id, n);
      if (next !== r) save(next);
      return next
    })
    unfold(id); setPick('')
  }
  const awaitingHoldings = qty == null
  // The sales column pins below the pinned header: its real height, measured (it wraps on narrow windows).
  const viewRef = useRef(null), headRef = useRef(null)
  useEffect(() => {
    const head = headRef.current, view = viewRef.current
    if (!head || !view || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => view.style.setProperty('--stash-head-h', `${head.offsetHeight}px`))
    ro.observe(head)
    return () => ro.disconnect()
  }, [awaitingHoldings])
  const [folds, setFolds] = useState(readFolds)
  const [q, setQ] = useState('')
  const searchRef = useRef(null)
  const folded = (g) => isFolded(g, folds, total, q)
  const toggleFold = (g) => setFolds(f => {
    const n = flipFold(g, f, total, q);
    if (n !== f) writeFolds(n);
    return n
  })
  // An added currency opens its group so the user sees it land.
  const unfold = (id) => setFolds(f => ({ ...f, [groupOf[id] || UNGROUPED]: false }))   // for now; the saved folds stay as the user left them
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.target.closest?.('input, textarea, select, [contenteditable]')) return
      e.preventDefault(); searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ---- sales (Merchant History, fetched through the user's own session under the shared rate budget)
  const tree = useWorkspace(s => s.tree)
  const [sales, setSales] = useState({ rows: [], leagues: [] })
  const [open, setOpen] = useState(null)
  const [busy, setBusy] = useState(false)
  const [tabBusy, setTabBusy] = useState(false)
  const tabBusyCountRef = useRef(0)
  const [lastFetch, setLastFetch] = useState(null)
  const mountedRef = useRef(true)
  const selRef = useRef(sel)
  useLayoutEffect(() => { selRef.current = sel }, [sel])
  const activeRefresh = useRef(null)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; activeRefresh.current = null }
  }, [])
  const loadSales = (lg) => api.sales(lg).then(d => { if (mountedRef.current && selRef.current === lg) setSales(d) }).catch(() => ignoredError('load sales'))
  useEffect(() => { if (sel) loadSales(sel) }, [sel])
  // If an earlier mount's in-flight sales fetch lands a credit or commits detached edits after this StashView
  // opened, reconcile into the editor BEFORE salesFetching releases this mount's held edits.
  const creditRev = useStatus(s => s.capitalCreditRev)
  const creditRevRef = useRef(creditRev)
  useEffect(() => {
    if (creditRev === creditRevRef.current) return
    creditRevRef.current = creditRev
    if (!data || !qtyRef.current) return
    const { qty: next, needsSave } = reconcileCapital(data, capitalDirty)
    setQty(next)
    if (needsSave) save(next)
    else discard()
    if (selRef.current) loadSales(selRef.current)
  }, [creditRev, data, save, discard, setQty])
  // If any mount's post-credit capital reload fails, drop stale quantities on the active editor too so it
  // cannot save a pre-credit balance before refreshHeader() delivers the credited holdings.
  useEffect(() => {
    if (!capitalStale) return
    draft.invalidate(discard)
  }, [capitalStale, discard, draft])
  // Hold autosave across ALL Stash mounts while any sales fetch is in flight or holdings are stale, so a
  // remounted editor cannot send a pre-credit full-balance PUT over an in-flight credit before reconciliation.
  useEffect(() => {
    if (salesFetching || capitalStale) hold()
    else release()
  }, [salesFetching, capitalStale, hold, release])
  // Seeded once from whichever copy arrives first, rebased with any shared unsaved edits (e.g. a failed unmount PUT)
  // and scheduled for retry (held automatically if salesFetching/capitalStale is active).
  useEffect(() => {
    if (!qty && data && !capitalSaving && !capitalStale) draft.seed(data, arm, save)
  }, [data, qty, capitalSaving, capitalStale, draft, arm, save])
  const commitDetachedEdits = async () => {
    if (!capitalDirty.size) return
    discard()
    const base = useStatus.getState().capital
    if (!base) return
    const { qty: next, needsSave } = reconcileCapital(base, capitalDirty)
    if (needsSave) await commitCapital(next, { notifyCredit: true }).catch(() => ignoredError('save capital'))
  }
  // ---- currency tab auto-sync state (all hooks stay before early `if (!qty) return`)
  const canTabSync = hasCurrencyTab()
  const [prevSel, setPrevSel] = useState(sel)
  const [tabStatus, setTabStatus] = useState(() => activeTabCheck(sel)?.status || 'idle')
  const [tabInfo, setTabInfo] = useState(null)
  const [tipDismissed, setTipDismissed] = useState(readTipDismissed)
  const [connecting, setConnecting] = useState(false)
  const [historyHours, setHistoryHours] = useState(readHistoryHours)
  const [history, setHistory] = useState(null)
  const [trendOpen, setTrendOpen] = useState(false)
  const historyFallbackRef = useRef('')
  const stashHistoryRev = useStatus(s => s.stashHistoryRev)
  const tabTimerRef = useRef(null)
  const discoverTimerRef = useRef(null)
  if (sel !== prevSel) {
    setPrevSel(sel)
    setTabInfo(null)
    setTabStatus(activeTabCheck(sel)?.status || 'idle')
    setHistory(null)
    setTrendOpen(false)
  }
  const effectiveTab = tabInfo || data?.tab || null
  const effectiveTabRef = useRef(effectiveTab)
  useLayoutEffect(() => { effectiveTabRef.current = effectiveTab })

  const chooseHistoryHours = useCallback((h) => {
    historyFallbackRef.current = sel
    writeHistoryHours(h)
    setHistoryHours(h)
  }, [sel])

  useEffect(() => {
    if (!sel) return
    let live = true
    api.stashHistory(sel, historyHours).then(d => {
      if (!live) return
      const nextH = historyFallbackRef.current === sel ? null : nextFallbackRange(historyHours, d?.points?.length, d?.total_points_60d)
      if (nextH != null) {
        setHistoryHours(nextH)
        return
      }
      historyFallbackRef.current = sel
      setHistory(d)
    }).catch(() => ignoredError('load stash history'))
    return () => { live = false }
  }, [sel, historyHours, stashHistoryRev])

  const clearTabTimers = () => {
    if (tabTimerRef.current) { clearTimeout(tabTimerRef.current); tabTimerRef.current = null }
    if (discoverTimerRef.current) { clearTimeout(discoverTimerRef.current); discoverTimerRef.current = null }
  }

  // ---- shared server-side holdings write critical section (serialized across mounts so Sales and Currency tab never overlap)
  const landHoldings = (work, opts = {}) => enqueueHoldings(() => runLandHoldings(work, opts))
  const runLandHoldings = async (work, { auto = false, isChanged, reloadSales = false, failMsg, reloadFailMsg, onLanded } = {}) => {
    const token = {}
    activeRefresh.current = token
    const isCurrent = () => mountedRef.current && activeRefresh.current === token && selRef.current === sel
    let acquiredFetch = false
    try {
      if (capitalDirty.size && qtyRef.current) save(qtyRef.current)
      const flushed = await flush()
      const priorOk = await useStatus.getState().waitCapital()
      if (!flushed || !priorOk || capitalDirty.size || !isCurrent()) return null
      hold()
      useStatus.setState({ salesFetching: true })
      acquiredFetch = true
      const invalidateCapital = (msg) => {
        discard()
        capitalDirty.clear()
        useStatus.getState().markCapitalStale()
        if (isCurrent()) {
          setQty(null)
          if (msg) toast(msg, false)
        }
        refreshHeader()
      }
      let r
      try {
        r = await work()
      } catch {
        invalidateCapital(auto ? null : failMsg)
        return null
      }
      const current = isCurrent()
      const changed = !!(r?.ok && isChanged(r))
      if (r?.ok) {
        if (changed) {
          let post = null
          let writesBeforeRead = 0
          try {
            await useStatus.getState().waitCapital()
            writesBeforeRead = useStatus.getState().capitalWrites
            const [cap] = await Promise.all([api.capital(), reloadSales && current ? loadSales(sel) : Promise.resolve()])
            post = cap
          } catch {
            invalidateCapital(reloadFailMsg)
            return r
          }
          if (isCurrent()) {
            useStatus.getState().commitCapitalReload(post, writesBeforeRead)
            creditRevRef.current = useStatus.getState().capitalCreditRev
            if (qtyRef.current) {
              const { qty: next, needsSave } = reconcileCapital(post, capitalDirty)
              setQty(next)
              if (needsSave) save(next)
              else discard()
            }
            refreshHeader()
            onLanded?.(r, true)
          } else {
            let committed = false
            let expectedWrites = writesBeforeRead
            if (capitalDirty.size) {
              discard()
              const { qty: next, needsSave } = reconcileCapital(post, capitalDirty)
              if (needsSave) {
                committed = await commitCapital(next, { notifyCredit: true }).then(() => true, () => false)
                expectedWrites = useStatus.getState().capitalWrites
              }
            }
            if (!committed) useStatus.getState().commitCapitalReload(post, expectedWrites)
            refreshHeader()
          }
        } else {
          if (reloadSales && current) await loadSales(sel)
          if (isCurrent()) onLanded?.(r, false)
          else await commitDetachedEdits()
        }
      } else {
        if (current) onLanded?.(r, false)
        else await commitDetachedEdits()
      }
      return r
    } finally {
      if (acquiredFetch) useStatus.setState({ salesFetching: false })
      if (activeRefresh.current === token) activeRefresh.current = null
      if (acquiredFetch && !activeRefresh.current && !useStatus.getState().capitalStale) release()
    }
  }

  const refresh = async (auto = false) => {
    if (!isDesktop || !sel || activeRefresh.current || useStatus.getState().salesFetching) return
    if (auto && Date.now() - (lastFetchAt.get(sel) || 0) < POLL_MS) return   // too soon — serve the ledger
    setBusy(true)
    try {
      await landHoldings(
        async () => {
          lastFetchAt.set(sel, Date.now())
          const r = await window.poe2desktop.sales.fetch(sel)
          if (mountedRef.current) setLastFetch({ at: Date.now(), ...r })
          return r
        },
        {
          auto,
          reloadSales: true,
          failMsg: 'Sales fetch failed — reloading holdings…',
          reloadFailMsg: 'Sales credited — reloading holdings…',
          isChanged: (r) => (r.credited || 0) > 0 || Object.values(r.added || {}).some(v => v > 0),
          onLanded: (r) => {
            if (r.ok) {
              if (!auto) toast(salesToast(r))
            } else if (!auto) {
              toast(r.error === 'rate' ? `Trade site rate limit — try again in ${r.retryAfter || 60}s` : r.error === 'auth' ? 'Connect your PoE session first (Settings → Accounts)' : `Fetch failed: ${r.error}`, false)
            }
          },
        },
      )
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const undoTabSync = (previous) => {
    if (!previous || !Object.keys(previous).length || !qtyRef.current) return
    const cur = { ...qtyRef.current }
    for (const [k, v] of Object.entries(previous)) {
      if (v == null || v <= 0) {
        recordPendingEdit(capitalDirty, k, { kind: 'remove' })
        delete cur[k]
      } else {
        const s = String(v)
        recordPendingEdit(capitalDirty, k, { kind: 'count', value: s })
        cur[k] = s
      }
    }
    setQty(cur)
    save(cur)
  }

  const syncTabRef = useRef(null)
  const scheduleTabCheck = (ms) => {
    if (tabTimerRef.current) { clearTimeout(tabTimerRef.current); tabTimerRef.current = null }
    if (ms == null || !mountedRef.current) return
    tabTimerRef.current = setTimeout(() => {
      if (document.visibilityState !== 'hidden') {
        syncTabRef.current?.({ auto: true, force: false })
        return
      }
      const waitMs = hiddenTabWait({
        syncedAt: effectiveTabRef.current?.at || null,
        prevCheck: activeTabCheck(selRef.current),
        minDelay: ms,
      })
      if (waitMs <= 0) syncTabRef.current?.({ auto: true, force: false })
      else scheduleTabCheck(waitMs)
    }, ms)
  }

  const notifyTabApplied = (r, didChange, auto) => {
    if (!didChange || r.state !== 'ok') return
    const n = Object.keys(r.changed || {}).length
    const tabList = Array.isArray(r.tabs) && r.tabs.length ? r.tabs : [r.tab]
    const sourceLabel = tabList.length > 1 ? `${tabList.length} stash tabs` : tabList[0]
    const replaced = Object.values(r.previous || {}).some((v) => v != null)
    if (replaced) {
      undoToast('stash-tab-sync', `Counts updated from ${sourceLabel}`, () => undoTabSync(r.previous))
    } else if (!auto) {
      toast(`Synced ${n} ${n === 1 ? 'currency' : 'currencies'} from ${sourceLabel}`)
    }
  }

  const applyTabSnapshot = async ({ auto = false, force = false, discover = false, reuse = false } = {}) => {
    const applied = await landHoldings(
      async () => {
        const res = await window.poe2desktop.currencyTab.apply({ league: sel, force, reuse })
        if (!res?.ok && res?.unknownCommit) throw new Error(res.error || 'unknown commit')
        return res
      },
      {
        auto,
        failMsg: 'Stash tab sync failed — reloading holdings…',
        reloadFailMsg: 'Stash tabs synced — reloading holdings…',
        isChanged: didTabSyncChange,
        onLanded: (r, didChange) => {
          if (!r?.ok) return
          const st = r.state || 'none'
          if (reuse) {
            if (st === 'ok' && r.tab && r.at) {
              const wait = tabAutoCooldown({ syncedAt: r.at })
              const delay = wait?.delay ?? TAB_POLL_MS
              recordTabCheck(sel, delay, st)
              setTabStatus(st)
              setTabInfo({ name: r.tab, tabs: r.tabs || [r.tab], at: r.at })
              if (!discover) scheduleTabCheck(delay)
            } else {
              const nextMs = nextReadIn(r)
              recordTabCheck(sel, nextMs, st)
              setTabStatus(st)
              if (st === 'none' || st === 'shared') { setTabInfo(null); refreshHeader() }
              if (!discover) scheduleTabCheck(nextMs)
            }
            if (r.history) useStatus.setState(s => ({ stashHistoryRev: s.stashHistoryRev + 1 }))
            notifyTabApplied(r, didChange, auto)
            return
          }
          const nextMs = nextReadIn(r)
          recordTabCheck(sel, nextMs, st)
          setTabStatus(st)
          if (st === 'ok' && r.tab && r.at) {
            setTabInfo({ name: r.tab, tabs: r.tabs || [r.tab], at: r.at })
          }
          if (!discover) scheduleTabCheck(nextMs)
          if (r.history) useStatus.setState(s => ({ stashHistoryRev: s.stashHistoryRev + 1 }))
          notifyTabApplied(r, didChange, auto)
        },
      },
    )
    return applied
  }

  const syncTab = async ({ auto = false, force = false, discover = false, full = false } = {}) => {
    if (!canTabSync || !sel) return null
    // Never hit /my-account automatically or via ⟳ when the user has never connected a PoE session.
    if (!discover && !status?.session?.connected && !effectiveTab) return null
    if (auto) {
      const wait = tabRemainingWait(sel, effectiveTab?.at || null)
      if (wait?.defer) {
        if (mountedRef.current) setTabStatus(wait.status)
        if (wait.delay != null) scheduleTabCheck(wait.delay)
        return null
      }
    }
    const gen = ++tabGen
    const isStill = () => mountedRef.current && tabGen === gen && selRef.current === sel
    // Step 1: slow network read OUTSIDE any editor hold (user edits and quit-flush stay free).
    const res = await lookCurrencyTab(sel, { full })
    if (!isStill()) return res.look
    if (res.kind === 'cancelled') {
      if (!discover) scheduleTabCheck(60_000)
      return res.look
    }
    if (res.kind === 'error') {
      recordTabCheck(sel, res.nextMs, res.status)
      setTabStatus(res.status)
      if (!discover) scheduleTabCheck(res.nextMs)
      if (!auto && !discover && res.status !== 'auth') {
        toast(res.status === 'rate' ? `Trade site rate limit — try again in ${res.look.retryAfter || 60}s` : `Stash tab sync failed: ${res.look?.error || 'error'}`, false)
      }
      return res.look
    }
    if (res.kind === 'not-ready') {
      recordTabCheck(sel, res.nextMs, res.status)
      if (!discover) {
        setTabStatus(res.status)
        scheduleTabCheck(res.nextMs)
      }
      return res.look
    }

    // Step 2: fast loopback apply inside the serialized landHoldings critical section.
    const applied = await applyTabSnapshot({ auto, force, discover, reuse: false })
    if (isStill() && !applied?.ok) {
      if (!discover) scheduleTabCheck(TAB_POLL_MS)
      if (!auto && !discover && applied !== null) toast(`Stash tab sync failed: ${applied?.error || 'error'}`, false)
    }
    return applied
  }
  useLayoutEffect(() => { syncTabRef.current = syncTab })

  const updateCustomTabs = async (nextTabs) => {
    setCustomTabs(nextTabs)
    try {
      await useStatus.getState().saveSettings({ stash_sync_tabs: nextTabs })
    } catch {
      if (mountedRef.current) setCustomTabs(useStatus.getState().settings?.stash_sync_tabs || [])
      toast('Could not save tracked tab names', false)
      return
    }
    if (!canTabSync || !sel || tabStatus === 'auth') return
    forgetTabCheck(sel)
    // Prefer 0-request reapply against the cached main-process snapshot; fall back to a live look only if expired.
    const reused = await applyTabSnapshot({ auto: false, force: false, discover: false, reuse: true })
    if (reused?.ok) return
    if (reused?.error === 'expired') {
      if (status?.session?.connected) await syncTab({ auto: false, force: false, full: false })
    } else if (reused !== null) {
      toast(`Stash tab sync failed: ${reused?.error || 'error'}`, false)
    }
  }

  const startDiscover = () => {
    if (!canTabSync || !sel) return
    clearTabTimers()
    setTabStatus('looking')
    const leagueAtStart = sel
    let attempt = 0
    const step = async () => {
      if (!mountedRef.current || selRef.current !== leagueAtStart) return
      attempt++
      const res = await syncTab({ auto: false, force: false, discover: true })
      if (!mountedRef.current || selRef.current !== leagueAtStart) return
      if (res?.state === 'ok') {
        scheduleTabCheck(nextReadIn(res))
        return
      }
      if (res?.state === 'shared' || res?.state === 'crowded' || res?.error === 'auth') {
        setTabStatus(res.error === 'auth' ? 'auth' : res.state)
        return
      }
      if (attempt < DISCOVER_MAX_TRIES) {
        discoverTimerRef.current = setTimeout(step, DISCOVER_POLL_MS)
      } else {
        setTabStatus('not-found')
        recordTabCheck(leagueAtStart, null, 'not-found')
      }
    }
    step()
  }

  const doConnect = async () => {
    if (connecting) return
    setConnecting(true)
    try {
      const res = await connectSessionWithToast(async () => {
        await useStatus.getState().refresh()
      })
      if (res?.ok && mountedRef.current) {
        forgetTabCheck(sel)
        await syncTab({ auto: false, force: false })
      }
    } finally {
      if (mountedRef.current) setConnecting(false)
    }
  }

  // Reconnecting via top bar or Merchant clears any stale auth stop so sync resumes immediately.
  const isConnected = Boolean(status?.session?.connected)
  const prevConnectedRef = useRef(isConnected)
  useEffect(() => {
    const wasConnected = prevConnectedRef.current
    prevConnectedRef.current = isConnected
    if (!wasConnected && isConnected && sel && canTabSync) {
      if (activeTabCheck(sel)?.status === 'auth') forgetTabCheck(sel)
      syncTabRef.current?.({ auto: false, force: false })
    }
  }, [isConnected, sel, canTabSync])

  const dismissTip = () => {
    writeTipDismissed()
    setTipDismissed(true)
  }

  const currentRefresh = useEffectEvent(() => refresh)
  const currentSyncTab = useEffectEvent(() => syncTab)
  const refreshAll = async () => {
    tabBusyCountRef.current += 1
    setTabBusy(true)
    try {
      await refresh(false)
      await syncTab({ auto: false, force: true, full: false })
    } finally {
      tabBusyCountRef.current = Math.max(0, tabBusyCountRef.current - 1)
      if (mountedRef.current && tabBusyCountRef.current === 0) setTabBusy(false)
    }
  }
  const refreshFromTick = useEffectEvent(refreshAll)
  // A 10-minute timer while mounted (= while the Stash tab is visible). Desktop only.
  // Returning the window from hidden immediately catches up sales and stash tabs if their 10m cooldown elapsed.
  useEffect(() => {
    if (!isDesktop || !sel) return
    const runSales = currentRefresh()
    runSales(true)
    const t = setInterval(() => { if (document.visibilityState !== 'hidden') runSales(true) }, POLL_MS)
    const onVis = () => {
      if (document.visibilityState === 'hidden') return
      runSales(true)
      syncTabRef.current?.({ auto: true, force: false })
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVis)
      activeRefresh.current = null
      setBusy(false)
    }
  }, [sel])
  // Wait for capital metadata (carrying persisted tab.at) before automatic tab checks so reloads honor cooldown.
  const hasCapitalData = Boolean(data)
  useEffect(() => {
    if (!isDesktop || !sel || !hasCapitalData) return
    const runTab = currentSyncTab()
    runTab({ auto: true, force: false })
    return () => {
      clearTabTimers()
      tabGen++
      if (hasCurrencyTab()) window.poe2desktop.currencyTab.cancel().catch(() => ignoredError('cancel currency tab sync'))
    }
  }, [sel, hasCapitalData])
  // Topbar ⟳ = this tab's own refresh (a manual one).
  useEffect(() => { if (tick !== tick0.current) { tick0.current = tick; refreshFromTick() } }, [tick])
  const tabUi = useMemo(
    () => tabNotice({
      desktop: canTabSync,
      connected: Boolean(status?.session?.connected),
      tab: effectiveTab,
      status: tabStatus,
      dismissed: tipDismissed,
    }),
    [canTabSync, status?.session?.connected, effectiveTab, tabStatus, tipDismissed],
  )
  const prices = sales.prices ?? status?.wealth_prices
  const stats = useMemo(() => salesStats(sales.rows, ref, prices), [sales.rows, ref, prices])
  const byName = useMemo(() => {
    const m = new Map();
    for (const n of flatten(tree, x => x.kind === 'search')) if (n.name) m.set(n.name.toLowerCase(), n.id);
    return m
  }, [tree])
  const openRow = (r) => { setOpen(o => (o === r ? null : r)); diag('sales', 'sales-open') }

  const counted = groups.reduce((a, g) => a + g.counted_ref, 0)   // switched-on holdings at paper
  const sparkPts = chartPoints(history?.points, pairUnit)
  const hasWindowPoints = sparkPts.length >= 2
  const hasAnyHistory = hasWindowPoints || (history?.total_points_60d || 0) >= 2
  const pairIdx = unitIndex(pairUnit)
  const lastDelta = history?.last?.delta?.[pairIdx] ?? null
  const windowRate = history?.window?.per_hour?.[pairIdx] ?? null
  const windowDelta = history?.window?.delta?.[pairIdx] ?? null
  const windowSpanH = history?.window?.span_s ? history.window.span_s / 3600 : null
  const liquidPct = total > 0 ? Math.round((counted / total) * 100) : null
  const rangeTag = rangeLabel(historyHours)
  const rateVal = windowRate ?? windowDelta

  const hit = useMemo(() => stashMatches(rows, q), [rows, q])
  if (!qty) return <div className="stash-view"><div className="hint">Loading your stash…</div></div>
  const shown = groups.filter(g => g.rows.some(r => hit.has(r)))

  return (
    <div className="stash-view" ref={viewRef}>
      <div className="stash-head" ref={headRef}>
        <b>Stash</b>
        <span className="ws-chip" title="Follows the top-bar league; the sales ledger keeps every league">{sel || '—'}</span>
        <CurrencyTabChip
          notice={tabUi}
          status={tabStatus}
          desktop={canTabSync}
          connected={Boolean(status?.session?.connected)}
          customTabs={customTabs}
          onChangeTabs={updateCustomTabs}
        />
        {saveState && <span className="save-state">{saveState === 'saving' ? 'saving…' : 'saved ✓'}</span>}
        <div className="stash-addbar">
          <CurrencyPicker value={pick} placeholder="Add currency…" cmd="stash-add" options={currencies} onChange={id => setPick(id || '')} onClear={() => setPick('')} />
          <input type="text" inputMode="decimal" value={amount} aria-label="Amount to add"
            onChange={e => setAmount(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addPicked() }} />
          <button type="button" className="btn primary small" disabled={!pick || parseAmount(amount) == null} onClick={addPicked}>Add</button>
        </div>
        <span className="spacer" />
        <label className="stash-search">
          <input ref={searchRef} data-cmd="stash-find" value={q} onChange={e => setQ(e.target.value)} placeholder="Find in stash" aria-label="Find in stash"
            onKeyDown={e => { if (e.key === 'Escape') { setQ(''); e.currentTarget.blur() } }} />
          <span className="cmdk-k" aria-hidden="true">/</span>
        </label>
      </div>

      <div className="stash-worth" data-rated={hasAnyHistory ? '1' : undefined}>
        <div className="stash-stat">
          <span className="stat-label">Net worth</span>
          <span className="stat-val"><Wealth v={total} cur={ref} size={22} unit={pairUnit} /></span>
          {hasAnyHistory && lastDelta != null && (
            <span className="stash-sub num">
              {deltaTone(lastDelta) === 'muted' ? (
                <span className="muted">No change since {shortTime(history.last.from_at)}</span>
              ) : (
                <>
                  <span className={deltaTone(lastDelta)}>
                    {lastDelta > 0 ? '▲' : '▼'} {wealthNumber(Math.abs(lastDelta))} <Cur id={pairUnit} size={12} />
                  </span>
                  <span className="muted"> since {shortTime(history.last.from_at)}</span>
                </>
              )}
            </span>
          )}
        </div>
        <div className="stash-stat liquid">
          <span className="stat-label">Liquid net worth</span>
          <span className="stat-val">{liquid == null ? <span className="muted" title="valued once market data finishes syncing">…</span> : <Wealth v={liquid} cur={ref} size={22} unit={pairUnit} />}</span>
          {hasAnyHistory && liquid != null && total > 0 && (
            <span className="stash-bar-inline" title={`${liquidPct}% counted toward liquid net worth`}>
              <span className="stash-bar" aria-hidden="true">
                <i style={{ flexGrow: counted }} />{total - counted > 0 && <i className="off" style={{ flexGrow: total - counted }} />}
              </span>
              <span className="muted num">{liquidPct}%</span>
            </span>
          )}
        </div>
        {hasAnyHistory && (
          <div className="stash-stat stash-rate">
            <span className="stat-label">{rangeTag} rate</span>
            <span className={`stat-val num ${rateVal != null ? deltaTone(rateVal) : 'muted'}`}>
              {rateVal == null ? '—' : (
                <span className="wealth">
                  {formatSigned(rateVal)} <Cur id={pairUnit} size={16} />{windowRate != null && <span className="stash-rate-per">/h</span>}
                </span>
              )}
            </span>
            {windowDelta != null && windowSpanH != null ? (
              <span className="stash-sub num muted">
                {formatSigned(windowDelta)} <Cur id={pairUnit} size={12} /> over {fmt.dur(windowSpanH)}
              </span>
            ) : (
              <span className="stash-sub muted">no moves in {rangeTag}</span>
            )}
          </div>
        )}
        {hasAnyHistory ? (
          <button
            type="button"
            className={`stash-line-btn ${trendOpen ? 'open' : ''}`}
            aria-label="Stash value history"
            aria-expanded={trendOpen}
            aria-controls="stash-trend-panel"
            onClick={() => setTrendOpen(o => !o)}
          >
            {hasWindowPoints ? <Spark points={sparkPts} w={68} h={24} color={toneColor(sparkPts[sparkPts.length - 1].v - sparkPts[0].v)} /> : <span className="stash-line-empty muted">No data in {rangeTag}</span>}
            <span className="stash-line-meta">
              <span>{rangeTag}</span>
              <svg className="stash-chev" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="M2 3.5 5 6.5 8 3.5" />
              </svg>
            </span>
          </button>
        ) : total > 0 && (
          <div className="stash-bar" aria-hidden="true">
            <i style={{ flexGrow: counted }} />{total - counted > 0 && <i className="off" style={{ flexGrow: total - counted }} />}
          </div>)}
        <div className="seg stash-unit" role="group" aria-label="Value in">
          <button type="button" className={`seg-btn ${unitChoice == null ? 'on' : ''}`} aria-pressed={unitChoice == null} onClick={() => chooseUnit(null)}>Auto</button>
          {STASH_UNITS.map(u => {
            const label = nameOf(u)
            return (
              <button type="button" key={u} className={`seg-btn ${unitChoice === u ? 'on' : ''}`} data-unit={u} title={label} aria-label={label} aria-pressed={unitChoice === u} onClick={() => chooseUnit(u)}><Cur id={u} size={14} /></button>
            )
          })}
        </div>
      </div>

      {hasAnyHistory && trendOpen && (
        <Suspense fallback={null}>
          <StashTrendPanel
            rawPoints={history?.points}
            unit={pairUnit}
            unitName={nameOf(pairUnit)}
            hours={historyHours}
            onChangeHours={chooseHistoryHours}
          />
        </Suspense>
      )}

      <CurrencyTabStrip
        notice={tabUi}
        busy={connecting || tabStatus === 'looking'}
        onConnect={doConnect}
        onDiscover={startDiscover}
        onDismiss={dismissTip}
      />

      <div className="stash-body">
        <div className="stash-groups">
          {shown.map(g => {
            const shut = folded(g)
            return (
              <section key={g.name} className={`stash-group ${shut ? 'folded' : ''} ${g.counted === false ? 'dim' : ''}`} style={{ '--grp': groupAccent(g.name) }}>
                <div className="stash-group-head">
                  <button type="button" className="stash-fold" onClick={() => toggleFold(g)} aria-expanded={!shut}>
                    <span className="stash-icon">{icons[g.name] && <Cur id={icons[g.name]} size={24} />}</span>
                    <svg className="stash-chev" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" /></svg>
                    <span className="stash-name">{g.name}</span>
                    <span className="spacer" />
                    {total > 0 && <span className="stash-share" title="share of net worth">{(g.value_ref / total * 100).toFixed(g.value_ref / total < 0.1 ? 1 : 0)}%</span>}
                    <b className="stash-total"><Wealth v={g.value_ref} cur={ref} /></b>
                  </button>
                  <Toggle checked={g.counted} onChange={() => choose(flipGroup(g))} ariaLabel={`Count ${g.name} toward liquid net worth`} title="Count toward liquid net worth" />
                </div>
                {!shut && (
                  <div className="stash-rows">
                    {g.rows.filter(r => hit.has(r)).map(r => {
                      const worth = holdingWorth(r, { syncing })
                      const on = isCounted(r.currency, choices, dflt)
                      return (
                        <div key={r.currency} className={`stash-row ${on ? '' : 'off'}`}>
                          <span className="stash-cur"><Cur id={r.currency} text size={20} />{r.arbitrage && <span className="stash-hub" title="Arbitrage can trade from this">⬢</span>}</span>
                          <input type="number" min="0" step="1" value={r.typed} aria-label={`${r.name} held`} onChange={e => setOne(r.currency, cleanQty(e.target.value))} />
                          <span className="stash-worth-cell">
                            {worth ? <Native v={worth.amount} cur={worth.cur} vRef={worth.ref} size={14} />
                              : (syncing || r.value_ref == null) && Number(r.typed) > 0 ? <span className="muted">…</span> : null}
                          </span>
                          <Toggle size="sm" checked={on} onChange={v => choose({ [r.currency]: v })} ariaLabel={`Count ${r.name} toward liquid net worth`} title="Count toward liquid net worth" />
                          {CASH.includes(r.currency) ? <span /> : <button type="button" className="cap-x" title="Remove" aria-label={`Remove ${r.name}`} onClick={() => remove(r.currency)}>×</button>}
                        </div>)
                    })}
                  </div>)}
              </section>)
          })}
          {shown.length === 0 && <div className="empty small">Nothing in your stash matches <b>{q}</b>.</div>}
        </div>

        <aside className="stash-sales">
          <div className="stash-sales-head">
            <h2>Sales</h2>
            <span className="ws-chip" title="Sales in the last 24 h / 7 d">{stats.today} today · {stats.week} this week</span>
            <span className="spacer" />
            {lastFetch && <span className="muted sales-last">{lastFetch.ok ? `fetched ${relativeTime(new Date(lastFetch.at).toISOString())}` : lastFetch.error === 'rate' ? 'rate limited' : lastFetch.error === 'auth' ? 'no session' : 'fetch failed'}</span>}
            {isDesktop && <RefreshButton busy={busy || tabBusy} onClick={refreshAll} title="Refresh sales history and stash tabs" />}
          </div>
          {stats.totals.length > 0 && (
            <div className="hint stash-sales-total">total {stats.totals.map((t, i) => (
              <span key={t.currency}>{i ? ' · ' : ''}{fmt.n(t.amount, wealthDigits(t.amount))} <Cur id={t.currency} size={14} /></span>))}</div>)}
          {sales.rows.length === 0
            ? <div className="empty small">No sales recorded for {sel || 'this league'} yet{isDesktop ? ' — press refresh with your PoE session connected.' : '.'}</div>
            : sales.rows.map(r => {
              const it = r.item || {}
              const name = it.name || it.typeLine || 'Item'
              const wsId = byName.get(String(it.name || it.typeLine || '').toLowerCase())
              const isOpen = open === r
              return (
                <div key={`${r.item_id}:${r.time}`} className={`sale-row ${rarityOf(it)} ${isOpen ? 'open' : ''}`}>
                  <button type="button" className="sale-main" onClick={() => openRow(r)} aria-expanded={isOpen}>
                    {it.icon ? <img className="sale-icon" src={it.icon} alt="" loading="lazy" /> : <span className="sale-icon" />}
                    <span className="sale-name"><span className={`sale-glyph ${rarityOf(it)}`} aria-hidden="true">◆</span>{name}{it.name && it.typeLine ? <span className="muted sale-base"> {it.typeLine}</span> : null}</span>
                    <span className="spacer" />
                    <span className="sale-price">{r.price ? <><b>{r.price.amount}</b> <Cur id={r.price.currency} size={14} /></> : <span className="muted">unpriced</span>}</span>
                    <span className="muted sale-time" title={r.time}>{relativeTime(r.time)}</span>
                  </button>
                  {wsId && <button type="button" className="ws-mini on" title="Open this search in the workspace" aria-label="Open in workspace" onClick={() => { useWorkspace.getState().setActive(wsId); nav.openTrading('workspace') }}>🔎</button>}
                  {isOpen && <div className="sale-card"><ItemCard item={it} /></div>}
                </div>)
            })}
        </aside>
      </div>
    </div>
  )
}
