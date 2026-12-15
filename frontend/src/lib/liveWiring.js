import { makeErrorNotice } from './liveErrors.js'
import { ignoredError } from './ignoredError.js'
import React, { useEffect } from 'react'
import { usePings } from './pingStore.js'
import { useWorkspace, loadWorkspace } from './workspaceStore.js'
import { toast, bus } from './api.js'
import { unlockSound } from './ping-sound.js'
import { notify } from './notifications.js'
import './nav.js'
import { hasTradeEngine as isDesktop, runsLive } from './session.js'
import { flatten } from './tree.js'
import { withRetry } from './retry.js'

const PING_TTL = 10000   // top-right ping banner auto-dismisses after 10s (or when a newer ping replaces it)

// Mounted once in App. Subscribes to the desktop live-search engine and turns each ping into a
// store entry plus a `notify('live', …)` — banner in the app's one toast stack (newest ping replaces
// the last, with a jump-to-Live action), sound, OS notification — each gated by Settings →
// Notifications. Inert on web.
const alertPing = (p, goLive) => notify('live', {
  id: 'live-ping', ttl: PING_TTL, tag: p.pingId,
  title: `Ping: ${p.item?.name || 'item'}`,
  body: p.price ? `${p.price.amount} ${p.price.currency} · ${p.online}` : p.online,
  node: bannerEl(p, () => { bus.emit({ id: 'live-ping', dismiss: true }); goLive?.() }),
  onOpen: () => goLive?.(),
})
export function useLiveWiring(goLive) {
  useEffect(() => {
    // Dev/test hook (stripped from production builds): inject a synthetic ping to validate
    // the alert UI in a plain browser where the desktop engine isn't present.
    if (import.meta.env.DEV && typeof window !== 'undefined') {
      window.__arbiterTestPing = (p) => {
        const ping = p || { pingId: `p_test_${Date.now()}`, itemId: 'test', searchId: 'test',
          listingId: `test_${Date.now()}`, item: { name: 'Divine Orb', typeLine: 'Divine Orb' },
          price: { amount: 3, currency: 'chaos' }, account: 'TestSeller', online: 'online',
          indexedAt: Date.now(), receivedAt: Date.now(), token: null, tokenExp: Date.now() + 3e5,
          flags: { gone: false, inDemand: true } }
        usePings.getState().addPing(ping)
        alertPing(ping, goLive)
      }
    }
    // Unlock WebAudio on the first user gesture (browser autoplay policy).
    const unlock = () => { unlockSound(); window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock) }
    window.addEventListener('pointerdown', unlock)
    window.addEventListener('keydown', unlock)
    if (!isDesktop) return () => { window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock) }

    const st = usePings.getState()
    const offPing = window.poe2desktop.trade.onPing((p) => {
      const before = usePings.getState().pings.length
      st.addPing(p)
      const after = usePings.getState().pings.length
      if (after === before) return   // deduped — don't re-alert

      alertPing(p, goLive)
    })
    const offEngine = window.poe2desktop.trade.onEngineState((e) => usePings.getState().setEngine(e))
    // Per-search connection state (live / auth / reconnecting / error) drives the Live button
    // label, so an expired session or a dropped socket is visible instead of a stuck "Live …".
    const offSearch = window.poe2desktop.trade.onSearchState((s) => usePings.getState().setSearchState(s))
    const offErr = window.poe2desktop.trade.onEngineError(makeErrorNotice((m) => toast(m, false)))
    return () => { offPing?.(); offEngine?.(); offSearch?.(); offErr?.(); window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock) }
  }, [goLive])
}

// Keep the live-search ENGINE reconciled to the DB: every search node with armed:true (and
// a slug) should be running; everything else stopped. Runs on load (resume across restarts)
// and whenever the armed set changes. The DB (trading_workspace) is the single source of
// truth for go-live state; the engine is a slave to it.
let rearmLive = null
// Start every armed watch the engine is not running (after the account was reconnected, the watches
// the trade site rejected start again).
export const restartLive = () => rearmLive?.()

// A running row whose search changed keeps its connection until the search has stopped changing for this long,
// then switches once (owner, 2026-12-14: "it should just hold it open"). Every writer of a row's search waits, a reprice too. The trade page changes its address
// twice per search, and beta.2 reconnected on each change: four reconnects in 31 s on the owner's PC.
export const LIVE_SETTLE_MS = 5000

export function useLiveSync(league) {
  useEffect(() => {
    if (!isDesktop) return
    if (!useWorkspace.getState().loaded) loadWorkspace()
    let lastKey = ''
    const starting = new Map()
    const ran = new Map()   // row id → the search id its live search was started on
    const settling = new Map()   // row id → { slug, timer }: the search a running row will switch to (timer null: the wait is over)
    const quiet = (id) => { clearTimeout(settling.get(id)?.timer); settling.delete(id) }
    // The tree is replaced, never changed in place: the armed rows are worked out once per tree.
    let seenTree = null, seenArmed = []
    const armedNodes = () => {
      const tree = useWorkspace.getState().tree
      if (tree !== seenTree) { seenTree = tree; seenArmed = flatten(tree, runsLive) }
      return seenArmed
    }
    const reconcile = () => {
      const st = useWorkspace.getState()
      if (!st.loaded || !league) return
      const armed = armedNodes()
      const desired = armed.map(n => n.id).sort()
      // The search is part of the answer: an armed row whose search changed (edited, repriced) must not keep
      // streaming the old one under the new one's name (review, 2026-12-14).
      const key = league + '|' + armed.map(n => `${n.id}:${n.slug}`).sort().join(',')
      if (key === lastKey) return
      lastKey = key
      for (const id of starting.keys()) if (!desired.includes(id)) starting.delete(id)
      for (const id of ran.keys()) if (!desired.includes(id)) ran.delete(id)
      for (const id of settling.keys()) if (!desired.includes(id)) quiet(id)
      const current = new Set(usePings.getState().engine.activeIds || [])
      armed.forEach(n => {
        const moved = current.has(n.id) && ran.has(n.id) && ran.get(n.id) !== n.slug
        const wait = settling.get(n.id)
        if (!moved) quiet(n.id)
        else if (wait?.timer !== null) {
          if (wait?.slug === n.slug) return
          clearTimeout(wait?.timer)
          const next = { slug: n.slug, timer: setTimeout(() => { next.timer = null; lastKey = ''; reconcile() }, LIVE_SETTLE_MS) }
          settling.set(n.id, next)
          return
        }
        if ((current.has(n.id) && !moved) || starting.has(n.id)) return
        settling.delete(n.id)
        const token = Symbol(), owns = () => starting.get(n.id) === token
        starting.set(n.id, token)
        let restart = moved
        const stopped = moved ? window.poe2desktop.trade.stopSearch(n.id).catch(() => ignoredError('stop live search')) : Promise.resolve()
        stopped.then(() => withRetry(() => {
          if (!owns() || (!restart && usePings.getState().engine.activeIds?.includes(n.id))) return
          restart = false
          usePings.getState().setSearchState({ itemId: n.id, state: 'connecting' })
          ran.set(n.id, n.slug)
          return window.poe2desktop.trade.startSearch(n.id, league, n.slug, n.type)
        }, { onFail: () => { if (owns()) usePings.getState().clearSearchState(n.id) } }))
          .then(r => { if (owns() && r && !r.ok && r.reason === 'budget') { useWorkspace.getState().setField(n.id, { armed: false }); toast('Live-search cap reached — stop one first', false) } })
          .catch(() => {
            if (owns()) {
              lastKey = ''
              usePings.getState().setSearchState({ itemId: n.id, state: 'reconnecting' })
            }
            ignoredError('start live search')
          })
          .finally(() => { if (owns()) { starting.delete(n.id); if (useWorkspace.getState().nodeById?.(n.id)?.slug !== n.slug) { lastKey = ''; reconcile() } } })
      })
      current.forEach(id => { if (!desired.includes(id)) window.poe2desktop.trade.stopSearch(id).catch(() => ignoredError('stop live search')) })
    }
    const unsubWs = useWorkspace.subscribe(reconcile)
    const unsubEng = usePings.subscribe((s, p) => { if ((s.engine.activeIds || []).length !== (p.engine.activeIds || []).length) reconcile() })
    reconcile()
    const rearm = () => { lastKey = ''; reconcile() }
    rearmLive = rearm
    return () => { starting.clear(); settling.forEach(w => clearTimeout(w.timer)); unsubWs(); unsubEng(); if (rearmLive === rearm) rearmLive = null }
  }, [league])
}

// The banner is a REACT node rendered inside the toast stack. Built with createElement to keep
// this a plain .js module.
function bannerEl(p, onOpen) {
  const h = React.createElement
  return h('div', { className: 'ping-banner' },
    h('span', { className: `pb-dot ${p.online}` }),
    h('div', { className: 'pb-main' },
      h('div', { className: 'pb-name' }, `Ping: ${p.item?.name || p.item?.typeLine || 'item'}`),
      h('div', { className: 'pb-sub muted' }, p.price ? `${p.price.amount} ${p.price.currency} · ${p.online}` : p.online)),
    h('button', { className: 'btn small primary pb-go', onClick: onOpen }, 'Open'))
}
