import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { installApiMock } from './setup.js'
import { capitalDirty, useStatus } from '../../src/lib/statusStore.js'
import { useSync } from '../../src/lib/syncStore.js'
import { connectSession } from '../../src/lib/session.js'
import {
  DISCOVER_MAX_TRIES,
  DISCOVER_POLL_MS,
  STALE_MS,
  TAB_POLL_MS,
  ZONE_SYNC_DELAY_MS,
  bgSyncDelay,
  boundedSyncDelay,
  hiddenTabWait,
  nextReadIn,
  syncedTabs,
  tabAutoCooldown,
  tabNotice,
  zoneSyncDelay,
} from '../../src/lib/currencyTab.js'
import {
  activeTabCheck,
  clearTabCheckState,
  isPlayerAfk,
  isStashBgSyncActive,
  isStashSyncing,
  useStashBgSync,
} from '../../src/lib/stashTabSync.js'
import StashView from '../../src/components/StashView.jsx'

// Deterministic seeded PRNG (mulberry32) so every fuzz failure reproduces from its seed.
function createRng(seed) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int(min, max) { return min + Math.floor(next() * (max - min + 1)) },
    bool(p = 0.5) { return next() < p },
    pick(arr) { return arr[Math.floor(next() * arr.length)] },
  }
}

const CURSOR_TTL_MS = 5 * 60_000

// Permanently pinned reproducing seeds from real catches (docs/fuzzy-testing.md):
// - 13001: Stash -> Merchant/Arbitrage/Calc stopped background sync (App.jsx active predicate)
// - 14001: Mid-look visibility/zone auto joiner swallowed manual refresh toasts
// - 17002: Cookie-flip reconnect skipped when stale auth check shared unchanged sessionEpoch
// - 17005: Brand-new user (hadTab:false) Topbar connect skipped before status.session.connected refreshed
// - 18036: Mounting StashView while hidden and AFK fired an immediate look()
const PINNED_SEEDS = {
  story13: [13001],
  story14: [14001],
  story17: [17002, 17005],
  story18: [18036],
}

// Always executes every pinned regression seed + deterministic baseline seeds + fresh random seeds
// on every run so fixed bugs never return while future runs continue exploring new states.
function fuzzSeeds({ pinned = [], baseSeed, baselineCount = 6, randomCount = 6 }) {
  const seen = new Set()
  const out = []
  const add = (s) => {
    const n = (s >>> 0) || 1
    if (!seen.has(n)) { seen.add(n); out.push(n) }
  }
  for (const s of pinned) add(s)
  for (let i = 0; i < baselineCount; i++) add(baseSeed + i)
  for (let i = 0; i < randomCount; i++) add(Math.floor(Math.random() * 0x7fffffff) + 1)
  return out
}

function assertFuzz(cond, msg) {
  if (!cond) throw new Error(msg)
}

function makeCapitalPayload(qtyMap, tab) {
  return {
    reference: 'exalted',
    counted_by_default: true,
    group_icons: { Currency: 'exalted' },
    tab: tab ? { ...tab } : null,
    rows: Object.entries(qtyMap).map(([currency, qty]) => ({
      currency,
      qty,
      value_ref: currency === 'divine' ? qty * 400 : currency === 'chaos' ? qty * 10 : qty,
      realizable_ref: currency === 'divine' ? qty * 400 : currency === 'chaos' ? qty * 10 : qty,
      arbitrage: true,
    })),
  }
}

// Mirrors App.jsx:174-179 + StashTab.jsx:22-25 using the production isStashBgSyncActive predicate.
function FuzzAppShell({ tab, sub = 'stash' }) {
  const status = useStatus((s) => s.status)
  const capital = useStatus((s) => s.capital)
  const league = status?.league ?? ''
  useStashBgSync({
    active: isStashBgSyncActive(tab, sub),
    league,
    connected: Boolean(status?.session?.connected),
    tabAt: capital?.tab?.at || null,
  })
  if (tab === 'Stash' && sub === 'stash' && league) {
    return <StashView key={league} league={league} />
  }
  return <div data-testid="other-tab">{tab}:{sub}</div>
}

// Stateful app world simulator:
// - Models desktop/src/trade/currencytab.js single-use snapshot + inFlight dedupe + cancel + 5m TTL
// - Models FastAPI/SQLite per-league holdings, hand edits, force upserts, and sales history
// - Captures a full chronological trace so any failure prints Story + Seed + Start + Trace + Expected vs Actual
function createFuzzWorld({
  story,
  seed,
  startState,
  leagues,
  initialLeague,
  connected = true,
  initialTab = 'Board',
  initialSub = 'stash',
  initialVisibility = 'visible',
  lookScript = null,
  applyScript = null,
  salesDelayMs = 0,
  putCapitalFail = false,
}) {
  const trace = []
  const log = (ev, detail = {}) => trace.push({ t: Date.now() - t0, ev, ...detail })
  const t0 = Date.now()
  capitalDirty.clear()
  clearTabCheckState()

  const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let visibility = initialVisibility
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  })

  let curLeague = initialLeague
  let curConnected = connected
  let curTab = initialTab
  let curSub = initialSub
  let emitClientLog = null

  // Per-league server DB state
  const db = {}
  for (const [lg, cfg] of Object.entries(leagues)) {
    db[lg] = {
      serverQty: { ...cfg.serverQty },
      stashQty: { ...cfg.stashQty },
      tab: cfg.tab ? { ...cfg.tab } : null,
      tabName: cfg.tabName || cfg.tab?.name || `${lg}Vault`,
      tabs: cfg.tabs || cfg.tab?.tabs || [cfg.tabName || cfg.tab?.name || `${lg}Vault`],
      handEdited: new Set(cfg.handEdited || []),
      lookDelayMs: cfg.lookDelayMs ?? 0,
      applyDelayMs: cfg.applyDelayMs ?? 0,
    }
  }

  // Single-use per-league snapshot map (mirrors desktop/src/trade/currencytab.js completed.get(lg))
  let inFlightLook = null
  const completedSnapshots = new Map()
  let snapshotSeq = 0
  let lookCallIndex = 0
  let applyCallIndex = 0

  const metrics = {
    looks: [],           // { t, league, full, manualContext, outcome, afkAtStart, tabAtStart, visAtStart }
    applies: [],         // { t, league, force, ok, state, error }
    cancels: [],         // { t, cancelledLeague }
    expiredApplies: 0,
    salesFetches: 0,
    putCapitals: 0,
    crossLeagueContaminations: 0,
  }

  const sleep = (ms) => (ms > 0 ? new Promise((r) => { setTimeout(r, ms) }) : Promise.resolve())

  // Client.txt mock supporting multiple listeners cleanly
  const clientLogListeners = new Set()
  window.poe2desktop.clientLog = {
    onEvent: vi.fn((cb) => {
      clientLogListeners.add(cb)
      emitClientLog = (ev) => {
        for (const fn of [...clientLogListeners]) fn(ev)
      }
      return () => { clientLogListeners.delete(cb) }
    }),
    status: vi.fn(async () => ({ watching: true })),
  }

  window.poe2desktop.connectSession = vi.fn(async () => {
    curConnected = true
    log('connectSession:ok')
    return { ok: true, message: 'Connected' }
  })

  window.poe2desktop.sales.fetch = vi.fn(async (lg) => {
    metrics.salesFetches++
    log('sales.fetch:start', { league: lg })
    await sleep(salesDelayMs)
    log('sales.fetch:done', { league: lg })
    return { ok: true, rows: [], credited: 0, added: {} }
  })

  window.poe2desktop.currencyTab = {
    look: vi.fn(async ({ league, full = false }) => {
      const idx = ++lookCallIndex
      const rec = {
        idx,
        t: Date.now() - t0,
        league,
        full,
        afkAtStart: isPlayerAfk(),
        tabAtStart: `${curTab}:${curSub}`,
        visAtStart: visibility,
        outcome: null,
      }
      metrics.looks.push(rec)
      log('look:start', { idx, league, full, afk: rec.afkAtStart, tab: rec.tabAtStart, vis: rec.visAtStart })

      if (inFlightLook && inFlightLook.league === league && !inFlightLook.cancelled) {
        return inFlightLook.promise
      }

      const state = { league, cancelled: false, finish: null }
      const scripted = typeof lookScript === 'function' ? lookScript({ idx, league, full, db: db[league], now: Date.now() }) : null
      const delayMs = scripted?.delayMs ?? db[league]?.lookDelayMs ?? 0

      state.promise = new Promise((resolve) => {
        let settled = false
        const settle = (val) => {
          if (settled) return
          settled = true
          if (inFlightLook === state) inFlightLook = null
          rec.outcome = val
          log('look:done', { idx, league, ok: val.ok, ready: val.ready, error: val.error, state: val.state })
          resolve(val)
        }
        state.finish = settle
        const timer = setTimeout(() => {
          if (state.cancelled) {
            settle({ ok: false, error: 'cancelled' })
            return
          }
          if (scripted?.result) {
            if (scripted.result.ok && scripted.result.ready) {
              completedSnapshots.set(league, {
                id: ++snapshotSeq,
                league,
                createdAt: Date.now(),
                consumed: false,
                stashQty: { ...(scripted.stashQty || db[league].stashQty) },
                tabName: scripted.tabName || db[league].tabName,
                tabs: scripted.tabs || db[league].tabs,
              })
            }
            settle(scripted.result)
            return
          }
          completedSnapshots.set(league, {
            id: ++snapshotSeq,
            league,
            createdAt: Date.now(),
            consumed: false,
            stashQty: { ...db[league].stashQty },
            tabName: db[league].tabName,
            tabs: [...db[league].tabs],
          })
          settle({ ok: true, ready: true, state: 'ready', total: 10, count: 10 })
        }, delayMs)
        state.cancel = () => {
          state.cancelled = true
          clearTimeout(timer)
          settle({ ok: false, error: 'cancelled' })
        }
      })

      inFlightLook = state
      return state.promise
    }),

    apply: vi.fn(async ({ league, force = false }) => {
      const idx = ++applyCallIndex
      log('apply:start', { idx, league, force })
      const kept = completedSnapshots.get(league) || null
      const scripted = typeof applyScript === 'function' ? applyScript({ idx, league, force, db: db[league], snapshot: kept }) : null
      const delayMs = scripted?.delayMs ?? db[league]?.applyDelayMs ?? 0
      await sleep(delayMs)

      if (scripted?.result) {
        const r = scripted.result
        metrics.applies.push({ t: Date.now() - t0, league, force, ok: Boolean(r.ok), state: r.state || null, error: r.error || null })
        if (kept) kept.consumed = true
        log('apply:done', { idx, league, force, ok: r.ok, state: r.state, error: r.error })
        return r
      }

      if (
        !kept ||
        kept.consumed ||
        (Date.now() - kept.createdAt) > CURSOR_TTL_MS
      ) {
        metrics.expiredApplies++
        const r = { ok: false, error: 'expired' }
        metrics.applies.push({ t: Date.now() - t0, league, force, ok: false, state: null, error: 'expired' })
        log('apply:EXPIRED', { idx, league, force })
        return r
      }

      kept.consumed = true
      const row = db[league]
      const changed = {}
      const previous = {}
      for (const [cur, qty] of Object.entries(kept.stashQty)) {
        const prev = row.serverQty[cur] ?? 0
        const wasHandEdited = row.handEdited.has(cur)
        if (force || !wasHandEdited) {
          if (prev !== qty) {
            previous[cur] = prev
            changed[cur] = qty
            row.serverQty[cur] = qty
          }
          if (force) row.handEdited.delete(cur)
        }
      }
      const at = new Date().toISOString()
      const tabs = syncedTabs(kept.tabs, kept.tabName)
      row.tab = { name: kept.tabName, tabs, at }
      const r = {
        ok: true,
        state: 'ok',
        tab: row.tab.name,
        tabs: row.tab.tabs,
        at,
        changed,
        previous,
        history: true,
      }
      metrics.applies.push({ t: Date.now() - t0, league, force, ok: true, state: 'ok', error: null })
      log('apply:done', { idx, league, force, changed: Object.keys(changed), at })
      return r
    }),

    cancel: vi.fn(async () => {
      const target = inFlightLook?.league || null
      metrics.cancels.push({ t: Date.now() - t0, cancelledLeague: target })
      log('cancel', { cancelledLeague: target })
      inFlightLook?.cancel?.()
      return { ok: true }
    }),
  }

  installApiMock({
    '/api/status': () => ({
      league: curLeague,
      reference: 'exalted',
      wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
      session: { connected: curConnected },
    }),
    '/api/capital': () => makeCapitalPayload(db[curLeague].serverQty, db[curLeague].tab),
    'PUT /api/capital': (_url, _init, body) => {
      metrics.putCapitals++
      if (putCapitalFail) {
        log('PUT /api/capital:FAIL')
        return { ok: false, status: 500, json: async () => ({ detail: 'disk busy' }), text: async () => 'disk busy' }
      }
      if (body?.quantities) {
        const row = db[curLeague]
        for (const [k, v] of Object.entries(body.quantities)) {
          if (row.serverQty[k] !== v) row.handEdited.add(k)
          row.serverQty[k] = v
        }
      }
      log('PUT /api/capital:ok', { quantities: body?.quantities })
      return makeCapitalPayload(db[curLeague].serverQty, db[curLeague].tab)
    },
    '/api/sales': () => ({ rows: [], leagues: [] }),
    '/api/stash/history': () => ({
      league: curLeague,
      hours: 24,
      units: ['exalted', 'chaos', 'divine', 'hinekoras-lock', 'mirror'],
      total_points_60d: 0,
      points: [],
      last: null,
      window: null,
    }),
  })

  useStatus.setState({
    status: {
      league: curLeague,
      reference: 'exalted',
      wealth_prices: { exalted: 1, chaos: 10, divine: 400, 'hinekoras-lock': 40000, mirror: 400000 },
      session: { connected: curConnected },
    },
    capital: makeCapitalPayload(db[curLeague].serverQty, db[curLeague].tab),
    salesFetching: false,
    capitalSaving: false,
    capitalStale: false,
    stashHistoryRev: 0,
    capitalCreditRev: 0,
  })

  const view = render(<FuzzAppShell tab={curTab} sub={curSub} />)

  const checkCrossLeague = () => {
    const capTab = useStatus.getState().capital?.tab
    if (capTab && db[curLeague] && capTab.name && !capTab.name.startsWith(curLeague) && capTab.name !== db[curLeague].tabName) {
      metrics.crossLeagueContaminations++
    }
  }

  return {
    db,
    metrics,
    trace,
    getState: () => ({
      curLeague,
      curTab,
      curSub,
      visibility,
      connected: curConnected,
      afk: isPlayerAfk(),
      syncing: isStashSyncing(curLeague),
      salesFetching: useStatus.getState().salesFetching,
      capitalTab: useStatus.getState().capital?.tab || null,
      serverQty: { ...db[curLeague].serverQty },
      check: activeTabCheck(curLeague),
    }),
    async advance(ms) {
      log('advance', { ms })
      await vi.advanceTimersByTimeAsync(ms)
      checkCrossLeague()
    },
    switchTab(tab, sub = 'stash') {
      curTab = tab
      curSub = sub
      log('switchTab', { tab, sub })
      view.rerender(<FuzzAppShell tab={curTab} sub={curSub} />)
      checkCrossLeague()
    },
    switchLeague(nextLeague) {
      curLeague = nextLeague
      log('switchLeague', { league: nextLeague })
      act(() => {
        useStatus.setState({
          status: { ...useStatus.getState().status, league: nextLeague },
          capital: makeCapitalPayload(db[nextLeague].serverQty, db[nextLeague].tab),
        })
      })
      view.rerender(<FuzzAppShell tab={curTab} sub={curSub} />)
      checkCrossLeague()
    },
    setVisibility(vis) {
      visibility = vis
      log('visibility', { vis })
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      checkCrossLeague()
    },
    emitClient(ev) {
      log('clientLog', ev)
      act(() => { emitClientLog?.(ev) })
    },
    triggerTopbarRefresh() {
      log('topbarRefresh')
      act(() => { useSync.setState((s) => ({ tick: s.tick + 1 })) })
    },
    async reconnectTopbar() {
      log('reconnectTopbar')
      await act(async () => { await connectSession() })
    },
    setConnected(val) {
      curConnected = val
      log('setConnected', { connected: val })
      act(() => {
        useStatus.setState({
          status: { ...useStatus.getState().status, session: { connected: val } },
        })
      })
    },
    setStashQty(league, qtyMap) {
      db[league].stashQty = { ...qtyMap }
      log('setStashQty', { league, qtyMap })
    },
    failDiagnostic(expectedEndState, actualEndState, msg) {
      return [
        `FUZZ FAILURE: ${msg}`,
        `Story: ${story}`,
        `Seed: ${seed}`,
        `Start state: ${JSON.stringify(startState)}`,
        `Expected end state: ${JSON.stringify(expectedEndState)}`,
        `Actual end state: ${JSON.stringify(actualEndState)}`,
        `Trace (last 25): ${JSON.stringify(trace.slice(-25))}`,
      ].join('\n')
    },
    teardown() {
      view.unmount()
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete document.visibilityState
    },
  }
}

describe('Stash auto-sync model-based fuzzing suite', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T12:00:00.000Z'))
    capitalDirty.clear()
    clearTabCheckState()
  })

  afterEach(() => {
    cleanup()
    clearTabCheckState()
    capitalDirty.clear()
    vi.useRealTimers()
  })

  // =========================================================================
  // STORY 1: Active mapper behind the game (baseline + fresh random seeds)
  // =========================================================================
  it('Story 1: Active mapper behind the game — zone transitions sync within 90s when due and strictly honor 10m cooldown', async () => {
    const story = 'Player runs maps behind Arbiter (on Board, Trading, or hidden Stash) triggering random zone transitions across varied tab ages and apply outcomes.'
    for (const seed of fuzzSeeds({ baseSeed: 1001, baselineCount: 8, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const tabAgeMin = rng.int(1, 35)
      const surface = rng.pick(['Board', 'Trading', 'Stash-hidden'])
      const faultMode = rng.pick(['ok-changed', 'ok-unchanged', 'apply-fail', 'apply-skip'])
      const lookDelayMs = rng.int(0, 4000)
      const zoneGapsMin = Array.from({ length: rng.int(3, 6) }, () => rng.int(1, 7))
      const startState = { tabAgeMin, surface, faultMode, lookDelayMs, zoneGapsMin }

      const league = `MapL${seed}`
      const initialAt = new Date(Date.now() - tabAgeMin * 60_000).toISOString()
      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: surface === 'Stash-hidden' ? 'Stash' : surface,
        initialVisibility: surface === 'Stash-hidden' ? 'hidden' : 'visible',
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: faultMode === 'ok-changed' ? { exalted: 150, divine: 12 } : { exalted: 100, divine: 10 },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: initialAt },
            lookDelayMs,
          },
        },
        applyScript: faultMode === 'apply-fail'
          ? () => ({ result: { ok: false, error: 'backend: 500' } })
          : null,
      })
      if (faultMode === 'apply-skip') useStatus.setState({ capitalStale: true })

      try {
        await world.advance(500)
        for (const gapMin of zoneGapsMin) {
          world.emitClient({ type: 'zone', zone: `Map_${gapMin}` })
          await world.advance(gapMin * 60_000)
        }
        await world.advance(10_000)

        // Oracle: every consecutive look for this league must be separated by >= TAB_POLL_MS - 1000ms (accounting for look latency)
        const lookTimes = world.metrics.looks.map((l) => l.t)
        let minGap = Infinity
        for (let i = 1; i < lookTimes.length; i++) {
          minGap = Math.min(minGap, lookTimes[i] - lookTimes[i - 1])
        }
        const expectedEndState = {
          expiredApplies: 0,
          minLookGapMsAtLeast: TAB_POLL_MS - 1000,
          expectedAppliedWhenHealthy: (faultMode === 'ok-changed' || faultMode === 'ok-unchanged') && (tabAgeMin + zoneGapsMin.reduce((a, b) => a + b, 0) >= 12),
        }
        const actualEndState = {
          expiredApplies: world.metrics.expiredApplies,
          lookCount: lookTimes.length,
          lookTimes,
          minGap,
          appliedOkCount: world.metrics.applies.filter((a) => a.ok).length,
          serverQty: world.db[league].serverQty,
        }

        assertFuzz(world.metrics.expiredApplies === 0, world.failDiagnostic(expectedEndState, actualEndState, 'double-apply expired'))
        if (lookTimes.length >= 2) {
          assertFuzz(minGap >= TAB_POLL_MS - 1000, world.failDiagnostic(expectedEndState, actualEndState, `cooldown violated: gap ${minGap}ms < 10m`))
        }
        if (expectedEndState.expectedAppliedWhenHealthy) {
          assertFuzz(actualEndState.appliedOkCount >= 1, world.failDiagnostic(expectedEndState, actualEndState, 'healthy mapper never synced'))
          if (faultMode === 'ok-changed') {
            assertFuzz(world.db[league].serverQty.divine === 12, world.failDiagnostic(expectedEndState, actualEndState, 'changed holdings not updated'))
          }
        }
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 2: Tab & Sub-Tab Hopper mid-flight (baseline + fresh random seeds)
  // =========================================================================
  it('Story 2: Tab & sub-tab hopper — switching Stash/Board/Merchant/Arbitrage mid-look and mid-sales-fetch never double-applies or double-looks', async () => {
    const story = 'Player opens Stash with a stale tab, then hops across Board, Trading, Stash->Merchant, Stash->Arbitrage, and back while look() and sales.fetch() are in flight.'
    for (const seed of fuzzSeeds({ baseSeed: 2001, baselineCount: 8, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const tabAgeMin = rng.int(12, 35)
      const lookDelayMs = rng.int(500, 5000)
      const salesDelayMs = rng.int(0, 6000)
      const applyDelayMs = rng.int(0, 2000)
      const hops = Array.from({ length: rng.int(2, 5) }, () => ({
        afterMs: rng.int(100, 2500),
        dest: rng.pick([
          ['Board', 'stash'],
          ['Trading', 'stash'],
          ['Stash', 'merchant'],
          ['Stash', 'arbitrage'],
          ['Stash', 'stash'],
        ]),
      }))
      const startState = { tabAgeMin, lookDelayMs, salesDelayMs, applyDelayMs, hops }
      const league = `HopL${seed}`
      const initialAt = new Date(Date.now() - tabAgeMin * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: 'Stash',
        initialSub: 'stash',
        salesDelayMs,
        leagues: {
          [league]: {
            serverQty: { exalted: 200, divine: 20 },
            stashQty: { exalted: 250, divine: 25 },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: initialAt },
            lookDelayMs,
            applyDelayMs,
          },
        },
      })

      try {
        await world.advance(50)
        for (const hop of hops) {
          await world.advance(hop.afterMs)
          world.switchTab(hop.dest[0], hop.dest[1])
        }
        // Let all in-flight look/sales/apply work settle and advance 30s (well under 10m cooldown)
        await world.advance(lookDelayMs + salesDelayMs + applyDelayMs + 30_000)

        const expectedEndState = {
          expiredApplies: 0,
          looksInWindow: 1,
          appliesOk: 1,
          divine: 25,
          syncing: false,
          salesFetching: false,
        }
        const actualEndState = {
          expiredApplies: world.metrics.expiredApplies,
          looksInWindow: world.metrics.looks.length,
          appliesOk: world.metrics.applies.filter((a) => a.ok).length,
          divine: world.db[league].serverQty.divine,
          syncing: isStashSyncing(league),
          salesFetching: useStatus.getState().salesFetching,
        }

        assertFuzz(actualEndState.expiredApplies === 0, world.failDiagnostic(expectedEndState, actualEndState, 'snapshot double-applied'))
        assertFuzz(actualEndState.looksInWindow === 1, world.failDiagnostic(expectedEndState, actualEndState, 'redundant look fired within 10m after handoff'))
        assertFuzz(actualEndState.appliesOk === 1, world.failDiagnostic(expectedEndState, actualEndState, 'finished look was dropped without applying'))
        assertFuzz(actualEndState.divine === 25, world.failDiagnostic(expectedEndState, actualEndState, 'server holdings did not update'))
        assertFuzz(actualEndState.syncing === false, world.failDiagnostic(expectedEndState, actualEndState, 'syncing flag stuck true'))
        assertFuzz(actualEndState.salesFetching === false, world.failDiagnostic(expectedEndState, actualEndState, 'salesFetching stuck true'))
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 3: AFK overnighter & second-monitor player (baseline + fresh random seeds)
  // =========================================================================
  it('Story 3: AFK overnighter & second-monitor player — playerAfk tracks truth across visible/hidden/sub-tabs and never leaks polls while AFK', async () => {
    const story = 'Player alternates between AFK, active play, second-monitor visibility, minimizing, and sub-tabs over long idle intervals.'
    for (const seed of fuzzSeeds({ baseSeed: 3001, baselineCount: 8, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const startTab = rng.pick(['Board', 'Stash'])
      const startSub = startTab === 'Stash' ? rng.pick(['stash', 'merchant', 'arbitrage']) : 'stash'
      const startVis = rng.pick(['visible', 'hidden'])
      const tabAgeMin = rng.int(0, 28)
      const steps = Array.from({ length: rng.int(6, 12) }, () => ({
        op: rng.pick(['afk-on', 'afk-off', 'zone', 'hide', 'show', 'to-board', 'to-stash', 'to-merchant', 'wait-long']),
      }))
      const startState = { startTab, startSub, startVis, tabAgeMin, steps }
      const league = `AfkL${seed}`
      const initialAt = new Date(Date.now() - tabAgeMin * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: startTab,
        initialSub: startSub,
        initialVisibility: startVis,
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 10 },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: initialAt },
          },
        },
      })

      let oracleAfk = false
      let afkViolation = null
      try {
        await world.advance(200)
        for (const step of steps) {
          if (step.op === 'afk-on') {
            oracleAfk = true
            world.emitClient({ type: 'afk-on' })
          } else if (step.op === 'afk-off') {
            oracleAfk = false
            world.emitClient({ type: 'afk-off' })
          } else if (step.op === 'zone') {
            oracleAfk = false
            world.emitClient({ type: 'zone', zone: 'Hideout' })
          } else if (step.op === 'hide') {
            world.setVisibility('hidden')
          } else if (step.op === 'show') {
            world.setVisibility('visible')
          } else if (step.op === 'to-board') {
            world.switchTab('Board', 'stash')
          } else if (step.op === 'to-stash') {
            world.switchTab('Stash', 'stash')
          } else if (step.op === 'to-merchant') {
            world.switchTab('Stash', 'merchant')
          } else if (step.op === 'wait-long') {
            const looksBefore = world.metrics.looks.length
            await world.advance(35 * 60_000)
            const st = world.getState()
            const hiddenOrBg = st.curTab !== 'Stash' || st.curSub !== 'stash' || st.visibility === 'hidden'
            if (oracleAfk && hiddenOrBg && world.metrics.looks.length > looksBefore) {
              afkViolation = { looksBefore, looksAfter: world.metrics.looks.length, state: st }
            }
          }
          await world.advance(250)
          assertFuzz(
            isPlayerAfk() === oracleAfk,
            world.failDiagnostic({ oracleAfk }, { actualAfk: isPlayerAfk(), step }, 'playerAfk diverged from Client.txt truth'),
          )
        }
        assertFuzz(afkViolation === null, world.failDiagnostic({ afkViolation: null }, { afkViolation }, 'polled while AFK and hidden/background'))

        // Final recovery check: leave AFK, go to Board, advance 25m -> MUST resume syncing!
        oracleAfk = false
        world.emitClient({ type: 'afk-off' })
        world.switchTab('Board', 'stash')
        const looksBeforeResume = world.metrics.looks.length
        await world.advance(25 * 60_000)
        assertFuzz(
          world.metrics.looks.length > looksBeforeResume,
          world.failDiagnostic({ resumedLooks: `>${looksBeforeResume}` }, { looks: world.metrics.looks.length, afk: isPlayerAfk() }, 'background sync stuck after afk-off'),
        )
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 4: Impatient manual refresher racing auto-sync & hand edits
  // =========================================================================
  it('Story 4: Impatient manual refresher — Topbar refresh during look or apply always delivers force:true and resets hand-edited holdings', async () => {
    const story = 'Player has hand-edited holdings on Stash and hits Topbar refresh while an automatic sync is idle, mid-look, or mid-apply.'
    for (const seed of fuzzSeeds({ baseSeed: 4001, baselineCount: 6, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const phase = rng.pick(['idle-fresh', 'mid-look', 'mid-apply'])
      const lookDelayMs = phase === 'mid-look' ? rng.int(1000, 4000) : 100
      const applyDelayMs = phase === 'mid-apply' ? rng.int(1000, 4000) : 100
      const salesDelayMs = rng.int(0, 800)
      const handEditedDivine = rng.int(40, 99)
      const trueStashDivine = rng.int(1, 30)
      const startState = { phase, lookDelayMs, applyDelayMs, salesDelayMs, handEditedDivine, trueStashDivine }
      const league = `ForceL${seed}`
      const initialAt = phase === 'idle-fresh'
        ? new Date(Date.now() - 2 * 60_000).toISOString()
        : new Date(Date.now() - 25 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: 'Stash',
        salesDelayMs,
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: handEditedDivine },
            stashQty: { exalted: 100, divine: trueStashDivine },
            handEdited: ['divine'],
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: initialAt },
            lookDelayMs,
            applyDelayMs,
          },
        },
      })

      try {
        if (phase === 'idle-fresh') {
          await world.advance(200)
          world.triggerTopbarRefresh()
        } else if (phase === 'mid-look') {
          await world.advance(Math.floor(lookDelayMs / 2))
          world.triggerTopbarRefresh()
        } else {
          // Wait until look finishes and apply starts
          await world.advance(lookDelayMs + salesDelayMs + 200)
          world.triggerTopbarRefresh()
        }
        await world.advance(lookDelayMs * 2 + applyDelayMs * 2 + salesDelayMs * 2 + 5_000)

        const forcedApplies = world.metrics.applies.filter((a) => a.ok && a.force)
        const expectedEndState = {
          expiredApplies: 0,
          forcedApplyCountAtLeast: 1,
          finalDivine: trueStashDivine,
        }
        const actualEndState = {
          expiredApplies: world.metrics.expiredApplies,
          forcedApplyCount: forcedApplies.length,
          applies: world.metrics.applies,
          finalDivine: world.db[league].serverQty.divine,
        }

        assertFuzz(actualEndState.expiredApplies === 0, world.failDiagnostic(expectedEndState, actualEndState, 'expired apply'))
        assertFuzz(actualEndState.forcedApplyCount >= 1, world.failDiagnostic(expectedEndState, actualEndState, 'manual refresh lost force:true'))
        assertFuzz(actualEndState.finalDivine === trueStashDivine, world.failDiagnostic(expectedEndState, actualEndState, 'hand-edited holding not reset by force'))
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 5: League switcher under load
  // =========================================================================
  it('Story 5: League switcher under load — switching LeagueA -> LeagueB mid-look, mid-apply, or mid-forced-join never contaminates LeagueB', async () => {
    const story = 'Player switches from LeagueA to LeagueB while LeagueA is mid-look, mid-apply, or has a queued forced refresh.'
    for (const seed of fuzzSeeds({ baseSeed: 5001, baselineCount: 6, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const surface = rng.pick(['Stash', 'Board'])
      const switchAt = rng.pick(['mid-look', 'mid-apply', 'mid-forced-chain'])
      const lookDelayA = rng.int(1000, 4000)
      const applyDelayA = rng.int(1000, 3000)
      const lookDelayB = rng.int(200, 1500)
      const startState = { surface, switchAt, lookDelayA, applyDelayA, lookDelayB }

      const lgA = `LgA${seed}`
      const lgB = `LgB${seed}`
      const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: lgA,
        initialTab: surface,
        leagues: {
          [lgA]: {
            serverQty: { exalted: 10, divine: 1 },
            stashQty: { exalted: 999, divine: 99 },
            tab: { name: `${lgA}Vault`, tabs: [`${lgA}Vault`], at: oldAt },
            lookDelayMs: lookDelayA,
            applyDelayMs: applyDelayA,
          },
          [lgB]: {
            serverQty: { exalted: 50, divine: 5 },
            stashQty: { exalted: 60, divine: 6 },
            tab: { name: `${lgB}Vault`, tabs: [`${lgB}Vault`], at: oldAt },
            lookDelayMs: lookDelayB,
            applyDelayMs: 100,
          },
        },
      })

      try {
        const bootWait = surface === 'Board' ? 5_200 : 100
        await world.advance(bootWait)
        if (switchAt === 'mid-look') {
          await world.advance(Math.floor(lookDelayA / 2))
        } else if (switchAt === 'mid-apply') {
          await world.advance(lookDelayA + 200)
        } else {
          await world.advance(lookDelayA + 200)
          if (surface === 'Stash') world.triggerTopbarRefresh()
          await world.advance(100)
        }
        world.switchLeague(lgB)
        await world.advance(lookDelayA + applyDelayA + lookDelayB + 15_000)

        const capTab = useStatus.getState().capital?.tab
        const expectedEndState = {
          crossLeagueContaminations: 0,
          activeTabName: `${lgB}Vault`,
          lgBDivine: 6,
        }
        const actualEndState = {
          crossLeagueContaminations: world.metrics.crossLeagueContaminations,
          activeTabName: capTab?.name || null,
          lgBDivine: world.db[lgB].serverQty.divine,
          looks: world.metrics.looks.map((l) => ({ lg: l.league, err: l.outcome?.error })),
        }

        assertFuzz(actualEndState.crossLeagueContaminations === 0, world.failDiagnostic(expectedEndState, actualEndState, 'cross-league metadata contamination'))
        assertFuzz(actualEndState.activeTabName === `${lgB}Vault`, world.failDiagnostic(expectedEndState, actualEndState, 'wrong league tab on store'))
        assertFuzz(actualEndState.lgBDivine === 6, world.failDiagnostic(expectedEndState, actualEndState, 'LeagueB did not sync'))
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 6: Expired PoE session & reconnect recovery
  // =========================================================================
  it('Story 6: Expired PoE session & reconnect — stops polling on 401, bypasses strip dismissal, and resumes immediately on reconnect', async () => {
    const story = 'PoE session expires with 401 while session.connected stays true; user may have dismissed tips or be on Board, then reconnects via Topbar.'
    for (const seed of fuzzSeeds({ baseSeed: 6001, baselineCount: 6, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const startTab = rng.pick(['Stash', 'Board'])
      const tipDismissed = rng.bool(0.5)
      const hadTab = rng.bool(0.7)
      const idleMin = rng.int(15, 45)
      const startState = { startTab, tipDismissed, hadTab, idleMin }
      if (tipDismissed) localStorage.setItem('arbiter:stash-tab-tip', '1')

      const league = `AuthL${seed}`
      const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()
      let authed = false

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: startTab,
        connected: true,
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 42 },
            tab: hadTab ? { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt } : null,
          },
        },
        lookScript: () => (authed ? null : { result: { ok: false, error: 'auth', status: 401 } }),
      })

      try {
        await world.advance(startTab === 'Board' ? 6_000 : 200)
        // If on Board with no prior tab, switch to Stash to observe initial auth check
        if (startTab === 'Board' && !hadTab) {
          world.switchTab('Stash')
          await world.advance(200)
        }
        const looksAfterAuth = world.metrics.looks.length
        expect(looksAfterAuth).toBeGreaterThanOrEqual(1)

        // Emit zone changes and wait idleMin -> ZERO additional looks while auth-expired
        world.emitClient({ type: 'zone', zone: 'Hideout' })
        await world.advance(idleMin * 60_000)
        assertFuzz(
          world.metrics.looks.length === looksAfterAuth,
          world.failDiagnostic({ looksWhileLoggedOut: looksAfterAuth }, { looks: world.metrics.looks.length }, 'kept polling after 401 auth expiry'),
        )

        // On Stash, Connect PoE account strip MUST be shown even if tipDismissed was set
        if (world.getState().curTab === 'Stash') {
          assertFuzz(Boolean(screen.getByRole('button', { name: /Connect PoE account/i })), world.failDiagnostic({ authStrip: true }, { authStrip: false }, 'auth strip hidden'))
        }

        // Reconnect via Topbar -> must immediately resume and sync divine = 42!
        authed = true
        await world.reconnectTopbar()
        await world.advance(6_500)
        assertFuzz(
          world.metrics.looks.length > looksAfterAuth,
          world.failDiagnostic({ resumedAfterReconnect: looksAfterAuth + 1 }, { looks: world.metrics.looks.length }, 'did not resume after reconnect'),
        )
        expect(world.db[league].serverQty.divine).toBe(42)
      } finally {
        world.teardown()
      }
    }
  }, 60_000)

  // =========================================================================
  // STORY 7: Rate-limit backoff & transient error chip recovery
  // =========================================================================
  it('Story 7: Rate-limit backoff & transient errors — honors retryAfter, shows clean Sync failed chip, and recovers reactively', async () => {
    const story = 'Trade site returns 429 rate-limit or incomplete error while zone events arrive, then recovers on next eligible window.'
    for (const seed of fuzzSeeds({ baseSeed: 7001, baselineCount: 6, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const faultKind = rng.pick(['rate', 'incomplete'])
      const retryAfterSec = rng.int(65, 240)
      const startState = { faultKind, retryAfterSec }
      const league = `FaultL${seed}`
      const oldAt = new Date(Date.now() - 30 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: 'Stash',
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 33 },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt },
          },
        },
        lookScript: ({ idx }) => {
          if (idx === 1) {
            return faultKind === 'rate'
              ? { result: { ok: false, error: 'rate', retryAfter: retryAfterSec } }
              : { result: { ok: false, error: 'incomplete' } }
          }
          return null
        },
      })

      try {
        await world.advance(200)
        expect(world.metrics.looks.length).toBe(1)

        if (faultKind === 'incomplete') {
          const chip = screen.getByRole('button', { name: new RegExp(`${league}Vault · Sync failed`) })
          assertFuzz(Boolean(chip.querySelector('.dot.stale')), world.failDiagnostic({ dot: 'stale' }, { html: chip.innerHTML }, 'expected .dot.stale on failure'))
          assertFuzz(chip.querySelector('.dot.off') === null, world.failDiagnostic({ dotOff: false }, { html: chip.innerHTML }, 'unexpected .dot.off on failure'))
          assertFuzz(!/30m ago/.test(chip.textContent), world.failDiagnostic({ misleadingAge: false }, { text: chip.textContent }, 'misleading stale age printed after Sync failed'))
        }

        // Wait until 5s before backoff/cooldown expires while sending zone events while hidden -> MUST NOT re-look early
        world.setVisibility('hidden')
        world.emitClient({ type: 'zone', zone: 'Map1' })
        const waitBeforeDue = (faultKind === 'rate' ? retryAfterSec * 1000 : TAB_POLL_MS) - 5_000
        await world.advance(waitBeforeDue)
        assertFuzz(
          world.metrics.looks.length === 1,
          world.failDiagnostic({ looksBeforeDue: 1 }, { looks: world.metrics.looks.length, faultKind, retryAfterSec }, 'fired early inside rate/error backoff'),
        )

        // Return visible and cross the backoff -> recovers cleanly to .dot.ok and divine = 33
        world.setVisibility('visible')
        await world.advance(10_000)
        expect(world.metrics.looks.length).toBeGreaterThanOrEqual(2)
        expect(world.db[league].serverQty.divine).toBe(33)
        const okChip = screen.getByRole('button', { name: new RegExp(`${league}Vault ·`) })
        expect(okChip.textContent).not.toMatch(/Sync failed/)
        expect(okChip.querySelector('.dot.ok')).toBeTruthy()
      } finally {
        world.teardown()
      }
    }
  }, 60_000)

  // =========================================================================
  // STORY 8: First-time discovery flow
  // =========================================================================
  it('Story 8: First-time discovery flow — polls up to 5 attempts and terminates cleanly on ok, crowded, auth, or not-found', async () => {
    const story = 'New user clicks "I\'ve made it public" while trade indexer takes 1-5 attempts or hits crowded/auth.'
    const endings = ['ok-1', 'ok-3', 'ok-5', 'crowded-2', 'auth-2', 'exhaust-none', 'exhaust-apply-none']
    const seeds = fuzzSeeds({ baseSeed: 8001, baselineCount: endings.length, randomCount: 4 })
    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i]
      clearTabCheckState()
      const rng = createRng(seed)
      const ending = endings[i % endings.length]
      const league = `DiscL${seed}`
      const startState = { ending, jitter: rng.int(1, 5) }

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: 'Stash',
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 77 },
            tab: null,
          },
        },
        lookScript: ({ idx }) => {
          if (idx === 1) return { result: { ok: true, ready: false, state: 'none', total: 0 } }
          const attempt = idx - 1
          if (ending === 'ok-1' && attempt === 1) return null
          if (ending === 'ok-3' && attempt === 3) return null
          if (ending === 'ok-5' && attempt === 5) return null
          if (ending === 'crowded-2' && attempt === 2) return { result: { ok: true, ready: false, state: 'crowded', total: 999 } }
          if (ending === 'auth-2' && attempt === 2) return { result: { ok: false, error: 'auth', status: 401 } }
          if (ending === 'exhaust-apply-none') return null
          return { result: { ok: true, ready: false, state: 'none', total: 0 } }
        },
        applyScript: ending === 'exhaust-apply-none'
          ? () => ({ result: { ok: true, state: 'none', tab: null, at: null, changed: {}, previous: {} } })
          : null,
      })

      try {
        await world.advance(200)
        fireEvent.click(screen.getByRole('button', { name: /I've made it public/i }))
        for (let step = 0; step < DISCOVER_MAX_TRIES + 1; step++) {
          await world.advance(DISCOVER_POLL_MS + 1_000)
        }

        const expectedLooks = ending === 'ok-1' ? 2
          : ending === 'ok-3' ? 4
            : ending === 'ok-5' ? 6
              : ending === 'crowded-2' || ending === 'auth-2' ? 3
                : 1 + DISCOVER_MAX_TRIES

        assertFuzz(world.metrics.looks.length === expectedLooks, world.failDiagnostic({ expectedLooks }, { actualLooks: world.metrics.looks.length }, 'wrong discover look count'))
        if (ending.startsWith('ok-')) {
          assertFuzz(Boolean(screen.getByRole('button', { name: new RegExp(`${league}Vault ·`) })), world.failDiagnostic({ chip: true }, { chip: false }, 'missing chip after discover ok'))
        } else if (ending === 'crowded-2') {
          assertFuzz(Boolean(screen.getByText(/Too many public unpriced/i)), world.failDiagnostic({ crowded: true }, { crowded: false }, 'missing crowded strip'))
        } else if (ending === 'auth-2') {
          assertFuzz(Boolean(screen.getByRole('button', { name: /Connect PoE account/i })), world.failDiagnostic({ auth: true }, { auth: false }, 'missing auth strip'))
        } else {
          assertFuzz(Boolean(screen.getByRole('button', { name: /Look again/i })), world.failDiagnostic({ notFound: true }, { notFound: false }, 'missing Look again strip'))
        }
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 9: Dirty edits protection vs failing PUT /api/capital
  // =========================================================================
  it('Story 9: Dirty edits protection — failed autosave flush never lets sync overwrite unsaved user edits', async () => {
    const story = 'Player edits holdings while PUT /api/capital fails; auto-sync and background sync must never overwrite unsaved edits.'
    for (const seed of fuzzSeeds({ baseSeed: 9001, baselineCount: 4, randomCount: 4 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const typedQty = rng.int(111, 888)
      const serverQty = rng.int(1, 50)
      const league = `DirtyL${seed}`
      const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState: { typedQty, serverQty, putCapitalFail: true },
        initialLeague: league,
        initialTab: 'Stash',
        putCapitalFail: true,
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: serverQty },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt },
            lookDelayMs: 1_500,
          },
        },
      })

      try {
        await world.advance(100)
        // User types a new divine count while look() is in flight
        const divInput = screen.getByDisplayValue('10')
        fireEvent.change(divInput, { target: { value: String(typedQty) } })
        await world.advance(5_000)

        // Because PUT /api/capital failed, capitalDirty is non-empty -> currencyTab.apply MUST NOT have run!
        assertFuzz(world.metrics.applies.length === 0, world.failDiagnostic({ applies: 0 }, { applies: world.metrics.applies }, 'applied over unsaved dirty edits'))
        expect(screen.getByDisplayValue(String(typedQty))).toBeTruthy()
      } finally {
        world.teardown()
      }
    }
  }, 60_000)

  // =========================================================================
  // STORY 10: Multi-tab roster, unchanged apply timestamp freshness & stale dot
  // =========================================================================
  it('Story 10: Multi-tab roster & stale threshold — unchanged applies refresh capital.tab.at immediately and STALE_MS flips dot to stale', async () => {
    const story = 'Player has 1-4 public tabs undergoing unchanged syncs on Board, then visits Stash before and after STALE_MS (25m).'
    for (const seed of fuzzSeeds({ baseSeed: 10001, baselineCount: 4, randomCount: 4 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const extraCount = rng.int(0, 3)
      const tabs = ['Currency', ...Array.from({ length: extraCount }, (_, k) => `Dump ${10 - k}`)]
      const league = `RosterL${seed}`
      const oldAt = new Date(Date.now() - 28 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState: { tabs },
        initialLeague: league,
        initialTab: 'Board',
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 10 },
            tab: { name: 'Currency', tabs, at: oldAt },
            tabName: 'Currency',
            tabs,
          },
        },
      })

      try {
        // Unchanged bg sync lands at ~5s
        await world.advance(6_000)
        expect(world.metrics.applies.filter((a) => a.ok).length).toBe(1)
        const freshAt = useStatus.getState().capital?.tab?.at
        expect(freshAt).not.toBe(oldAt)

        // Switch to Stash immediately -> chip must be fresh (.dot.ok) with proper label
        world.switchTab('Stash')
        await world.advance(100)
        const expectedLabel = tabs.length === 1 ? 'Currency' : `${tabs.length} tabs`
        const chip = screen.getByRole('button', { name: new RegExp(`${expectedLabel} ·`) })
        expect(chip.querySelector('.dot.ok')).toBeTruthy()
      } finally {
        world.teardown()
      }
    }
  }, 60_000)

  // =========================================================================
  // STORY 11: Chaos random walk across ALL actions
  // =========================================================================
  it('Story 11: Chaos random walk — randomized multi-event sessions hold all core safety invariants', async () => {
    const story = 'Chaotic user session randomly mixing tab switches (Board, Trading, Stash, Merchant, Arbitrage), visibility toggles, zone events, AFK, Topbar refreshes, league switches, and time jumps.'
    for (const seed of fuzzSeeds({ baseSeed: 11001, baselineCount: 15, randomCount: 15 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const lgA = `ChA${seed}`
      const lgB = `ChB${seed}`
      const oldAtA = new Date(Date.now() - rng.int(0, 35) * 60_000).toISOString()
      const oldAtB = new Date(Date.now() - rng.int(0, 35) * 60_000).toISOString()
      const startTab = rng.pick(['Board', 'Stash', 'Trading'])
      const startSub = startTab === 'Stash' ? rng.pick(['stash', 'merchant', 'arbitrage']) : 'stash'
      const startVis = rng.pick(['visible', 'hidden'])
      const actionCount = rng.int(12, 18)
      const actions = Array.from({ length: actionCount }, () => ({
        op: rng.pick([
          'advance-short',
          'advance-med',
          'advance-long',
          'switch-board',
          'switch-stash',
          'switch-merchant',
          'switch-arbitrage',
          'hide',
          'show',
          'zone',
          'afk-on',
          'afk-off',
          'topbar-refresh',
          'switch-league',
        ]),
        ms: rng.int(200, 8_000),
      }))
      const startState = { startTab, startSub, startVis, actionCount }

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: lgA,
        initialTab: startTab,
        initialSub: startSub,
        initialVisibility: startVis,
        salesDelayMs: rng.int(0, 1500),
        leagues: {
          [lgA]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 110, divine: 11 },
            tab: { name: `${lgA}Vault`, tabs: [`${lgA}Vault`], at: oldAtA },
            lookDelayMs: rng.int(50, 2000),
            applyDelayMs: rng.int(50, 1000),
          },
          [lgB]: {
            serverQty: { exalted: 200, divine: 20 },
            stashQty: { exalted: 220, divine: 22 },
            tab: { name: `${lgB}Vault`, tabs: [`${lgB}Vault`], at: oldAtB },
            lookDelayMs: rng.int(50, 2000),
            applyDelayMs: rng.int(50, 1000),
          },
        },
      })

      let oracleAfk = false
      let activeLg = lgA
      try {
        await world.advance(100)
        for (const a of actions) {
          if (a.op === 'advance-short') await world.advance(a.ms)
          else if (a.op === 'advance-med') await world.advance(rng.int(60_000, 5 * 60_000))
          else if (a.op === 'advance-long') await world.advance(rng.int(12 * 60_000, 25 * 60_000))
          else if (a.op === 'switch-board') world.switchTab('Board', 'stash')
          else if (a.op === 'switch-stash') world.switchTab('Stash', 'stash')
          else if (a.op === 'switch-merchant') world.switchTab('Stash', 'merchant')
          else if (a.op === 'switch-arbitrage') world.switchTab('Stash', 'arbitrage')
          else if (a.op === 'hide') world.setVisibility('hidden')
          else if (a.op === 'show') world.setVisibility('visible')
          else if (a.op === 'zone') { oracleAfk = false; world.emitClient({ type: 'zone', zone: 'MapX' }) }
          else if (a.op === 'afk-on') { oracleAfk = true; world.emitClient({ type: 'afk-on' }) }
          else if (a.op === 'afk-off') { oracleAfk = false; world.emitClient({ type: 'afk-off' }) }
          else if (a.op === 'topbar-refresh') world.triggerTopbarRefresh()
          else if (a.op === 'switch-league') {
            activeLg = activeLg === lgA ? lgB : lgA
            world.switchLeague(activeLg)
          }
          await world.advance(100)
          assertFuzz(isPlayerAfk() === oracleAfk, world.failDiagnostic({ oracleAfk }, { actualAfk: isPlayerAfk() }, 'AFK drift in chaos walk'))
        }

        // Drain all in-flight async work
        await world.advance(10_000)
        const expected = {
          expiredApplies: 0,
          crossLeagueContaminations: 0,
          syncingA: false,
          syncingB: false,
          salesFetching: false,
          afk: oracleAfk,
        }
        const actual = {
          expiredApplies: world.metrics.expiredApplies,
          crossLeagueContaminations: world.metrics.crossLeagueContaminations,
          syncingA: isStashSyncing(lgA),
          syncingB: isStashSyncing(lgB),
          salesFetching: useStatus.getState().salesFetching,
          afk: isPlayerAfk(),
        }
        assertFuzz(JSON.stringify(actual) === JSON.stringify(expected), world.failDiagnostic(expected, actual, 'chaos invariant failed'))
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 12: Pure scheduler mathematical oracle (deterministic + fresh random seed)
  // =========================================================================
  it('Story 12: Pure scheduler oracle — 2,000 fuzzed clock/status/timestamp vectors (1,000 pinned + 1,000 random) hold all mathematical bounds', () => {
    const pureSeeds = [12001, Math.floor(Math.random() * 0x7fffffff) + 1]
    const now = Date.parse('2027-01-01T12:00:00.000Z')
    const statuses = ['idle', 'ok', 'rate', 'error', 'auth', 'none', 'crowded', 'busy', 'deferred', 'not-found']

    for (const baseSeed of pureSeeds) {
      const rng = createRng(baseSeed)
      for (let i = 0; i < 1_000; i++) {
      const connected = rng.bool(0.8)
      const hasTabAt = rng.bool(0.8)
      const corruptTabAt = hasTabAt && rng.bool(0.08)
      const tabAgeMs = rng.int(-120_000, 90 * 60_000) // includes future clock skew!
      const syncedAt = !hasTabAt ? null : corruptTabAt ? 'not-a-date' : new Date(now - tabAgeMs).toISOString()

      const hasPrev = rng.bool(0.75)
      const prevStatus = rng.pick(statuses)
      const prevAgeMs = rng.int(-60_000, 40 * 60_000)
      const prevNextMs = (prevStatus === 'auth' || prevStatus === 'none' || prevStatus === 'crowded')
        ? null
        : prevStatus === 'rate'
          ? rng.int(60_000, 300_000)
          : TAB_POLL_MS
      const prevCheck = hasPrev ? { at: now - prevAgeMs, nextMs: prevNextMs, status: prevStatus } : null

      // 1. bgSyncDelay & zoneSyncDelay null contract
      const bg = bgSyncDelay({ connected, tabAt: syncedAt, prevCheck }, now)
      const zone = zoneSyncDelay({ connected, syncedAt, prevCheck }, now)
      const rawRem = boundedSyncDelay({ connected, syncedAt, prevCheck, minDelay: 0, cadenceMs: TAB_POLL_MS }, now)

      if (!connected || !syncedAt || (prevCheck && prevCheck.nextMs == null)) {
        assertFuzz(bg === null, `vec ${i}: bg must be null, got ${bg}`)
        assertFuzz(zone === null, `vec ${i}: zone must be null, got ${zone}`)
        assertFuzz(rawRem === null, `vec ${i}: rawRem must be null, got ${rawRem}`)
      } else {
        // Floors & monotonicity: zone >= 90s, bg >= 5s, rawRem >= 0, bg >= rawRem
        assertFuzz(bg >= 5_000, `vec ${i}: bg floor violated (${bg})`)
        assertFuzz(zone >= ZONE_SYNC_DELAY_MS, `vec ${i}: zone floor violated (${zone})`)
        assertFuzz(rawRem >= 0, `vec ${i}: rawRem negative (${rawRem})`)
        assertFuzz(zone >= rawRem, `vec ${i}: zone (${zone}) < rawRem (${rawRem})`)
        // Strict rate-backoff & 10m cooldown enforcement
        if (prevCheck && prevCheck.nextMs != null) {
          const checkLeft = prevCheck.nextMs - prevAgeMs
          if (checkLeft > 0) {
            assertFuzz(zone >= checkLeft, `vec ${i}: zone (${zone}) < checkLeft (${checkLeft})`)
            assertFuzz(bg >= checkLeft, `vec ${i}: bg (${bg}) < checkLeft (${checkLeft})`)
          }
        }
      }

      // 2. hiddenTabWait never negative
      const hw = hiddenTabWait({ syncedAt, prevCheck, minDelay: rng.int(0, 60_000) }, now)
      assertFuzz(hw >= 0, `vec ${i}: hiddenTabWait negative (${hw})`)

      // 3. tabAutoCooldown contract
      const cd = tabAutoCooldown({ prevCheck, syncedAt }, now)
      if (cd != null) {
        assertFuzz(cd.defer === true, `vec ${i}: cd.defer must be true`)
        assertFuzz(!('status' in cd), `vec ${i}: dead cd.status field returned`)
        if (cd.delay != null) assertFuzz(cd.delay >= 5_000, `vec ${i}: cd.delay < 5000 (${cd.delay})`)
      }

      // 4. tabNotice contract: auth ALWAYS bypasses dismissal; failed never true while syncing; stale true when failed or age >= STALE_MS
      const dismissed = rng.bool(0.5)
      const syncing = rng.bool(0.3)
      const tab = syncedAt ? { name: 'Vault', tabs: rng.bool(0.2) ? [] : ['Vault'], at: syncedAt } : null
      const notice = tabNotice({ desktop: true, connected, tab, status: prevStatus, dismissed, syncing }, now)
      if (prevStatus === 'auth') {
        assertFuzz(notice?.kind === 'strip', `vec ${i}: auth strip required`)
        assertFuzz(notice?.dismissible === false, `vec ${i}: auth non-dismissible`)
      }
      if (notice?.kind === 'chip') {
        assertFuzz(notice.tabs.length >= 1, `vec ${i}: chip tabs non-empty`)
        if (syncing) assertFuzz(notice.failed === false, `vec ${i}: failed false while syncing`)
        if (notice.failed) assertFuzz(notice.stale === true, `vec ${i}: stale true when failed`)
        if (corruptTabAt || tabAgeMs >= STALE_MS) assertFuzz(notice.stale === true, `vec ${i}: stale on corrupt/old timestamp`)
      }

      // 5. nextReadIn never returns negative or NaN
      const nr = nextReadIn({ state: prevStatus, error: prevStatus, retryAfter: rng.int(-50, 500) })
      if (nr != null) {
        assertFuzz(Number.isFinite(nr) && nr >= 60_000, `seed ${baseSeed} vec ${i}: nextReadIn invalid (${nr})`)
      }
      }
    }
    expect(true).toBe(true)
  })

  // =========================================================================
  // STORY 13: Sub-tab blindspot — Stash -> Merchant / Arbitrage / Calc (pinned: 13001)
  // =========================================================================
  it('Story 13: Sub-tab user story — player stays on Stash -> Merchant or Arbitrage for 30m while mapping and background stash sync keeps running', async () => {
    const story = 'Player opens the Stash section and works on the Merchant, Arbitrage, or Strat Calculator sub-tab for 30 minutes while running maps (with zone transitions). Expects stash tab sync to keep updating in the background just like on Board/Trading.'
    for (const seed of fuzzSeeds({ pinned: PINNED_SEEDS.story13, baseSeed: 13001, baselineCount: 6, randomCount: 6 })) {
      clearTabCheckState()
      const rng = createRng(seed)
      const sub = rng.pick(['merchant', 'arbitrage', 'calc'])
      const tabAgeMin = rng.int(12, 30)
      const league = `SubTabL${seed}`
      const oldAt = new Date(Date.now() - tabAgeMin * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState: { tab: 'Stash', sub, tabAgeMin },
        initialLeague: league,
        initialTab: 'Stash',
        initialSub: sub,
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 55 },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt },
          },
        },
      })

      try {
        world.emitClient({ type: 'zone', zone: 'Hideout' })
        await world.advance(30 * 60_000)

        const expectedEndState = {
          looksAtLeast: 1,
          divine: 55,
        }
        const actualEndState = {
          looks: world.metrics.looks.length,
          divine: world.db[league].serverQty.divine,
        }
        assertFuzz(actualEndState.looks >= 1, world.failDiagnostic(expectedEndState, actualEndState, `NO sync ran while on Stash->${sub} for 30m!`))
        assertFuzz(actualEndState.divine === 55, world.failDiagnostic(expectedEndState, actualEndState, `holdings stayed stale on Stash->${sub}`))
      } finally {
        world.teardown()
      }
    }
    expect(true).toBe(true)
  })

  // =========================================================================
  // STORY 14: Slow manual look collided by onVis / onZone auto-sync (pinned: 14001)
  // =========================================================================
  it('Story 14: Manual refresh during slow look collided by visibility/zone auto-sync — manual toast & force must not be hijacked', async () => {
    const story = 'Player clicks manual refresh on Stash (expecting force:true and a completion/error toast) while look() takes 95s; mid-look, visibility toggles or a zone event fires an automatic syncTab.'
    for (const seed of fuzzSeeds({ pinned: PINNED_SEEDS.story14, baseSeed: 14001, baselineCount: 6, randomCount: 6 })) {
      const rng = createRng(seed)
      const collider = rng.pick(['vis-return', 'zone-hidden'])
      const outcomeKind = rng.pick(['ok-changed', 'look-error'])
      const league = `CollideL${seed}`
      const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()
      const startState = { collider, outcomeKind }

      // Track toasts emitted via api.bus listener
      const { bus } = await import('../../src/lib/api.js')
      const toasts = []
      const offToast = bus.on((t) => toasts.push(t))

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: league,
        initialTab: 'Stash',
        initialVisibility: collider === 'zone-hidden' ? 'hidden' : 'visible',
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 50 },
            stashQty: { exalted: 100, divine: 12 },
            handEdited: ['divine'],
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt },
            lookDelayMs: 95_000,
          },
        },
        lookScript: outcomeKind === 'look-error'
          ? () => ({ delayMs: 95_000, result: { ok: false, error: 'incomplete' } })
          : null,
      })

      try {
        // Wait 100ms (initial mount auto-sync starts look), then user triggers manual Topbar refresh at T+1s
        await world.advance(1_000)
        world.triggerTopbarRefresh()
        await world.advance(500)

        // Mid-look collision!
        if (collider === 'vis-return') {
          world.setVisibility('hidden')
          await world.advance(500)
          world.setVisibility('visible')
        } else {
          // Zone event fires at T+1.5s while hidden -> 90s timer fires at T+91.5s while 95s look is still running!
          world.emitClient({ type: 'zone', zone: 'Hideout' })
          await world.advance(91_000)
        }

        // Let the 95s look + apply finish
        await world.advance(100_000)

        const expectedEndState = outcomeKind === 'ok-changed'
          ? { forcedApply: true, finalDivine: 12, toastMatched: 'Synced 1 currency' }
          : { toastMatched: 'Stash tab sync failed' }
        const actualEndState = {
          applies: world.metrics.applies,
          finalDivine: world.db[league].serverQty.divine,
          toasts: toasts.map((t) => t.text),
        }

        if (outcomeKind === 'ok-changed') {
          assertFuzz(world.db[league].serverQty.divine === 12, world.failDiagnostic(expectedEndState, actualEndState, 'manual force lost'))
          assertFuzz(toasts.some((t) => /Synced 1 currency/i.test(t.text)), world.failDiagnostic(expectedEndState, actualEndState, 'manual success toast hijacked/suppressed by auto joiner!'))
        } else {
          assertFuzz(toasts.some((t) => /Stash tab sync failed/i.test(t.text)), world.failDiagnostic(expectedEndState, actualEndState, 'manual error toast hijacked/suppressed by auto joiner!'))
        }
      } finally {
        offToast?.()
        world.teardown()
      }
    }
    expect(true).toBe(true)
  }, 60_000)

  // =========================================================================
  // STORY 15: Hidden StashView + Rate Backoff + AFK + Zone Storm
  // =========================================================================
  it('Story 15: Hidden StashView rate-backoff + AFK + zone storm — never breaks retryAfter or polls while AFK, always resumes after', async () => {
    const story = 'Player hides Arbiter on Stash, hits a 429 rate backoff, goes AFK, returns from AFK, enters zones, and toggles visibility.'
    for (const seed of fuzzSeeds({ baseSeed: 15001, baselineCount: 6, randomCount: 6 })) {
      const rng = createRng(seed)
      const retryAfterSec = rng.int(120, 300)
      const afkDurationSec = rng.int(30, 600)
      const league = `StormL${seed}`
      const oldAt = new Date(Date.now() - 30 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState: { retryAfterSec, afkDurationSec },
        initialLeague: league,
        initialTab: 'Stash',
        initialVisibility: 'hidden',
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 88 },
            tab: { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt },
          },
        },
        lookScript: ({ idx }) => (idx === 1 ? { result: { ok: false, error: 'rate', retryAfter: retryAfterSec } } : null),
      })

      try {
        await world.advance(200)
        expect(world.metrics.looks.length).toBe(1)
        const rateAt = world.metrics.looks[0].t

        // Go AFK, wait, return from AFK, fire zone events — all while hidden
        world.emitClient({ type: 'afk-on' })
        await world.advance(afkDurationSec * 1000)
        // Zero looks allowed while AFK!
        assertFuzz(world.metrics.looks.length === 1, world.failDiagnostic({ looksDuringAfk: 1 }, { looks: world.metrics.looks }, 'polled during AFK'))

        world.emitClient({ type: 'afk-off' })
        world.emitClient({ type: 'zone', zone: 'MapStorm' })
        await world.advance(25 * 60_000)

        // Any 2nd look MUST be >= retryAfterSec * 1000 after the rate-limited 1st look, and recovery MUST succeed!
        assertFuzz(world.metrics.looks.length >= 2, world.failDiagnostic({ recovered: '>=2' }, { looks: world.metrics.looks }, 'never recovered after AFK + rate backoff'))
        const gapMs = world.metrics.looks[1].t - rateAt
        assertFuzz(gapMs >= retryAfterSec * 1000 - 1000, world.failDiagnostic({ minGapMs: retryAfterSec * 1000 }, { gapMs }, 'violated retryAfter backoff'))
        expect(world.db[league].serverQty.divine).toBe(88)
      } finally {
        world.teardown()
      }
    }
  }, 60_000)

  // =========================================================================
  // STORY 16: Unmount / League switch mid-discovery
  // =========================================================================
  it('Story 16: Unmount or league switch mid-discovery — no stray discovery polls leak after leaving Stash or switching league', async () => {
    const story = 'User starts "I\'ve made it public" discovery on LeagueA, then switches to Board or LeagueB before attempt 2 fires.'
    for (const seed of fuzzSeeds({ baseSeed: 16001, baselineCount: 4, randomCount: 4 })) {
      const rng = createRng(seed)
      const action = rng.pick(['to-board', 'switch-league'])
      const lgA = `DiscA${seed}`
      const lgB = `DiscB${seed}`

      const world = createFuzzWorld({
        story,
        seed,
        startState: { action },
        initialLeague: lgA,
        initialTab: 'Stash',
        leagues: {
          [lgA]: { serverQty: { exalted: 10 }, stashQty: { exalted: 10 }, tab: null },
          [lgB]: { serverQty: { exalted: 20 }, stashQty: { exalted: 25 }, tab: { name: `${lgB}Vault`, tabs: [`${lgB}Vault`], at: new Date().toISOString() } },
        },
        lookScript: ({ league }) => (league === lgA ? { result: { ok: true, ready: false, state: 'none', total: 0 } } : null),
      })

      try {
        await world.advance(200)
        fireEvent.click(screen.getByRole('button', { name: /I've made it public/i }))
        await world.advance(200)
        const lgALooksAtLeave = world.metrics.looks.filter((l) => l.league === lgA).length
        expect(lgALooksAtLeave).toBe(2)

        if (action === 'to-board') world.switchTab('Board')
        else world.switchLeague(lgB)

        // Advance past all 5 discovery intervals -> ZERO additional looks for lgA!
        await world.advance(6 * DISCOVER_POLL_MS)
        const lgALooksAfter = world.metrics.looks.filter((l) => l.league === lgA).length
        assertFuzz(lgALooksAfter === lgALooksAtLeave, world.failDiagnostic({ lgALooksAfter: lgALooksAtLeave }, { lgALooksAfter }, 'discovery timer leaked after unmount/league-switch'))
      } finally {
        world.teardown()
      }
    }
  })

  // =========================================================================
  // STORY 17: Disconnected start -> connect (Topbar or cookie) (pinned: 17002, 17005)
  // =========================================================================
  it('Story 17: Disconnected start then connect — zero looks before connect, exactly one look on connect, and no duplicate look after switching to Board', async () => {
    const story = 'App starts disconnected, user connects via Topbar or cookie flip, then switches to Board.'
    for (const seed of fuzzSeeds({ pinned: PINNED_SEEDS.story17, baseSeed: 17001, baselineCount: 8, randomCount: 6 })) {
      const rng = createRng(seed)
      const connectVia = rng.pick(['topbar', 'cookie-flip'])
      const hadTab = rng.bool(0.5)
      const league = `ConnL${seed}`
      const oldAt = new Date(Date.now() - 25 * 60_000).toISOString()

      const world = createFuzzWorld({
        story,
        seed,
        startState: { connectVia, hadTab },
        initialLeague: league,
        initialTab: 'Stash',
        connected: false,
        leagues: {
          [league]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 100, divine: 66 },
            tab: hadTab ? { name: `${league}Vault`, tabs: [`${league}Vault`], at: oldAt } : null,
          },
        },
        lookScript: () => (world.getState().connected ? null : { result: { ok: false, error: 'auth', status: 401 } }),
      })

      try {
        await world.advance(2_000)
        if (!hadTab) {
          assertFuzz(world.metrics.looks.length === 0, world.failDiagnostic({ looksWhileDisconnected: 0 }, { looks: world.metrics.looks.length }, 'hit /my-account when never connected'))
        }
        const looksBeforeConnect = world.metrics.looks.length

        if (connectVia === 'topbar') {
          await world.reconnectTopbar()
          world.setConnected(true)
        } else {
          world.setConnected(true)
        }
        await world.advance(2_000)
        const looksAfterConnect = world.metrics.looks.length - looksBeforeConnect
        assertFuzz(looksAfterConnect === 1, world.failDiagnostic({ looksOnConnect: 1 }, { looksAfterConnect }, 'double-sync or no-sync on connect'))
        expect(world.db[league].serverQty.divine).toBe(66)

        // Switching to Board right after connecting MUST NOT trigger a second look within 5m
        world.switchTab('Board')
        await world.advance(5 * 60_000)
        assertFuzz(world.metrics.looks.length - looksBeforeConnect === 1, world.failDiagnostic({ looksAfterBoardSwitch: 1 }, { actual: world.metrics.looks.length - looksBeforeConnect }, 'redundant bg look after connect'))
      } finally {
        world.teardown()
      }
    }
  }, 60_000)

  // =========================================================================
  // STORY 18: Ultra-Chaos Adversarial Fault-Injected Walk (pinned: 18036 + fresh random seeds)
  // =========================================================================
  it('Story 18: Ultra-Chaos adversarial fault-injected walk — pinned regressions + fresh random seeds hold all bucketed invariants', async () => {
    const story = 'Adversarial chaos session injecting 401 auth expiries, 429 rate limits, incomplete look errors, apply 500s, slow sales fetches, league switches, sub-tab hops, AFK/zone storms, cookie flips, and Topbar refreshes.'
    const buckets = new Map() // signature -> { count, sample }
    const recordFailure = (sig, diag) => {
      const cur = buckets.get(sig)
      if (cur) cur.count++
      else buckets.set(sig, { count: 1, sample: diag })
    }

    const chaosSeeds = fuzzSeeds({ pinned: PINNED_SEEDS.story18, baseSeed: 18001, baselineCount: 25, randomCount: 25 })
    for (const seed of chaosSeeds) {
      const rng = createRng(seed)
      const lgA = `AdvA${seed}`
      const lgB = `AdvB${seed}`
      const startTab = rng.pick(['Board', 'Stash', 'Trading'])
      const startSub = startTab === 'Stash' ? rng.pick(['stash', 'merchant', 'arbitrage']) : 'stash'
      const startVis = rng.pick(['visible', 'hidden'])
      const startConnected = rng.bool(0.85)
      const faultModeByLeague = { [lgA]: 'ok', [lgB]: 'ok' }
      const rateSecByLeague = { [lgA]: 120, [lgB]: 120 }
      const applyFailByLeague = { [lgA]: false, [lgB]: false }

      const actionCount = rng.int(16, 26)
      const actions = Array.from({ length: actionCount }, () => ({
        op: rng.pick([
          'advance-ms',
          'advance-min',
          'advance-long',
          'switch-board',
          'switch-stash',
          'switch-merchant',
          'switch-arbitrage',
          'hide',
          'show',
          'zone',
          'afk-on',
          'afk-off',
          'topbar-refresh',
          'reconnect-topbar',
          'cookie-flip',
          'switch-league',
          'inject-auth',
          'inject-rate',
          'inject-error',
          'inject-apply-fail',
          'heal-backend',
        ]),
        arg: rng.int(1, 100),
      }))
      const startState = { startTab, startSub, startVis, startConnected, actionCount }

      const world = createFuzzWorld({
        story,
        seed,
        startState,
        initialLeague: lgA,
        initialTab: startTab,
        initialSub: startSub,
        initialVisibility: startVis,
        connected: startConnected,
        salesDelayMs: rng.int(0, 3_000),
        leagues: {
          [lgA]: {
            serverQty: { exalted: 100, divine: 10 },
            stashQty: { exalted: 120, divine: 15 },
            tab: rng.bool(0.8) ? { name: `${lgA}Vault`, tabs: [`${lgA}Vault`], at: new Date(Date.now() - rng.int(0, 35) * 60_000).toISOString() } : null,
            lookDelayMs: rng.int(50, 4_000),
            applyDelayMs: rng.int(50, 2_000),
          },
          [lgB]: {
            serverQty: { exalted: 200, divine: 20 },
            stashQty: { exalted: 240, divine: 25 },
            tab: rng.bool(0.8) ? { name: `${lgB}Vault`, tabs: [`${lgB}Vault`], at: new Date(Date.now() - rng.int(0, 35) * 60_000).toISOString() } : null,
            lookDelayMs: rng.int(50, 4_000),
            applyDelayMs: rng.int(50, 2_000),
          },
        },
        lookScript: ({ league }) => {
          const mode = faultModeByLeague[league]
          if (mode === 'auth') return { result: { ok: false, error: 'auth', status: 401 } }
          if (mode === 'rate') return { result: { ok: false, error: 'rate', retryAfter: rateSecByLeague[league] } }
          if (mode === 'error') return { result: { ok: false, error: 'incomplete' } }
          return null
        },
        applyScript: ({ league }) => (
          applyFailByLeague[league] ? { result: { ok: false, error: 'backend: 500' } } : null
        ),
      })

      let oracleAfk = false
      let activeLg = lgA
      // Track ALL manual/reconnect timestamps per league (a slow sales+apply can delay a chained force look by ~10s)
      const manualOrReconnectTimes = { [lgA]: [], [lgB]: [] }
      const isNearManual = (lg, t) => manualOrReconnectTimes[lg].some((mt) => t >= mt - 500 && t <= mt + 15_000)
      const tStart = Date.now()
      const nowRel = () => Date.now() - tStart

      try {
        await world.advance(100)
        for (const a of actions) {
          const looksBeforeStep = world.metrics.looks.length
          if (a.op === 'advance-ms') {
            await world.advance(a.arg * 80)
          } else if (a.op === 'advance-min') {
            await world.advance((1 + (a.arg % 8)) * 60_000)
          } else if (a.op === 'advance-long') {
            await world.advance((15 + (a.arg % 20)) * 60_000)
          } else if (a.op === 'switch-board') {
            world.switchTab('Board', 'stash')
          } else if (a.op === 'switch-stash') {
            world.switchTab('Stash', 'stash')
          } else if (a.op === 'switch-merchant') {
            world.switchTab('Stash', 'merchant')
          } else if (a.op === 'switch-arbitrage') {
            world.switchTab('Stash', 'arbitrage')
          } else if (a.op === 'hide') {
            world.setVisibility('hidden')
          } else if (a.op === 'show') {
            world.setVisibility('visible')
          } else if (a.op === 'zone') {
            oracleAfk = false
            world.emitClient({ type: 'zone', zone: `Map${a.arg}` })
          } else if (a.op === 'afk-on') {
            oracleAfk = true
            world.emitClient({ type: 'afk-on' })
          } else if (a.op === 'afk-off') {
            oracleAfk = false
            world.emitClient({ type: 'afk-off' })
          } else if (a.op === 'topbar-refresh') {
            manualOrReconnectTimes[activeLg].push(nowRel())
            world.triggerTopbarRefresh()
          } else if (a.op === 'reconnect-topbar') {
            faultModeByLeague[activeLg] = 'ok'
            manualOrReconnectTimes[activeLg].push(nowRel())
            await world.reconnectTopbar()
            world.setConnected(true)
          } else if (a.op === 'cookie-flip') {
            const nextConn = !world.getState().connected
            if (nextConn) {
              faultModeByLeague[activeLg] = 'ok'
              manualOrReconnectTimes[activeLg].push(nowRel())
            }
            world.setConnected(nextConn)
          } else if (a.op === 'switch-league') {
            activeLg = activeLg === lgA ? lgB : lgA
            world.switchLeague(activeLg)
          } else if (a.op === 'inject-auth') {
            faultModeByLeague[activeLg] = 'auth'
          } else if (a.op === 'inject-rate') {
            faultModeByLeague[activeLg] = 'rate'
            rateSecByLeague[activeLg] = 60 + (a.arg % 180)
          } else if (a.op === 'inject-error') {
            faultModeByLeague[activeLg] = 'error'
          } else if (a.op === 'inject-apply-fail') {
            applyFailByLeague[activeLg] = true
          } else if (a.op === 'heal-backend') {
            faultModeByLeague[activeLg] = 'ok'
            applyFailByLeague[activeLg] = false
          }

          await world.advance(100)

          // Continuous Invariant A: exact AFK state
          if (isPlayerAfk() !== oracleAfk) {
            recordFailure('afk-drift', world.failDiagnostic({ oracleAfk }, { actualAfk: isPlayerAfk(), op: a.op }, 'AFK flag drifted'))
          }

          // Continuous Invariant B: zero hidden/bg auto-looks started while AFK (unless manual/reconnect just ran)
          for (const lk of world.metrics.looks.slice(looksBeforeStep)) {
            const hiddenOrBg = lk.tabAtStart !== 'Stash:stash' || lk.visAtStart === 'hidden'
            if (lk.afkAtStart && hiddenOrBg && !isNearManual(lk.league, lk.t)) {
              recordFailure('polled-while-afk', world.failDiagnostic({ afkPoll: false }, { look: lk }, 'auto/bg look started while AFK and hidden/background'))
            }
          }
        }

        // Drain all pending async work
        await world.advance(15_000)

        // End-state Invariant C: no expired double-applies
        if (world.metrics.expiredApplies > 0) {
          recordFailure('expired-double-apply', world.failDiagnostic({ expiredApplies: 0 }, { expiredApplies: world.metrics.expiredApplies }, 'single-use snapshot double-applied'))
        }
        // End-state Invariant D: no cross-league metadata contamination
        if (world.metrics.crossLeagueContaminations > 0) {
          recordFailure('cross-league-contamination', world.failDiagnostic({ crossLeagueContaminations: 0 }, { crossLeagueContaminations: world.metrics.crossLeagueContaminations }, 'abandoned league stamped active league tab'))
        }
        // End-state Invariant E: no stuck syncing or salesFetching after drain
        if (isStashSyncing(lgA) || isStashSyncing(lgB)) {
          recordFailure('stuck-syncing', world.failDiagnostic({ syncing: false }, { syncingA: isStashSyncing(lgA), syncingB: isStashSyncing(lgB) }, 'activeSyncs stuck true after drain'))
        }
        if (useStatus.getState().salesFetching) {
          recordFailure('stuck-salesFetching', world.failDiagnostic({ salesFetching: false }, { salesFetching: true }, 'salesFetching stuck true after drain'))
        }

        // End-state Invariant F: per-league non-manual look cooldown (no two non-cancelled looks < 60s unless manual/reconnect!)
        for (const lg of [lgA, lgB]) {
          const lgLooks = world.metrics.looks.filter((l) => l.league === lg && l.outcome?.error !== 'cancelled')
          for (let i = 1; i < lgLooks.length; i++) {
            const prev = lgLooks[i - 1]
            const curr = lgLooks[i]
            const gap = curr.t - prev.t
            if (!isNearManual(lg, curr.t) && prev.outcome?.error !== 'auth' && gap < 55_000) {
              const windowTrace = world.trace.filter((e) => e.t >= prev.t - 5000 && e.t <= curr.t + 5000)
              recordFailure('rapid-repeat-look', world.failDiagnostic({ minGapMs: '>=55000' }, { lg, prev, curr, gap, windowTrace }, `rapid non-manual repeat look (${gap}ms)`))
            }
          }
        }
      } finally {
        world.teardown()
      }
    }

    if (buckets.size > 0) {
      const summary = Array.from(buckets.entries())
        .map(([sig, info]) => `\n=== BUCKET [${sig}] (${info.count} hits across ${chaosSeeds.length} seeds) ===\n${info.sample}`)
        .join('\n')
      assertFuzz(false, `Ultra-Chaos caught ${buckets.size} distinct failure bucket(s):${summary}`)
    }
    expect(buckets.size).toBe(0)
  }, 120_000)
})
