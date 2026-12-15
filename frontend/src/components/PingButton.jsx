import { useEffect, useReducer, useRef } from 'react'
import { pingTransition, TIMED_TRANSITIONS, buttonView } from '../lib/pingMachine.js'
import { toast, cleanErr } from '../lib/api.js'
import { presence as PRESENCE } from '../theme.js'
import Cur from './Cur.jsx'

// The one button for all watches: the newest ping's travel-to-hideout action. STRICTLY
// human-triggered — one click = exactly one whisper POST (the only caller of the teleport
// IPC). Disabled while in-flight so a double-click can't double-fire. The FSM reducer
// drives this button; the VaalPingOrb derives its intensity from the newest ping itself.
// Presence colors (online/afk/offline) come from the shared theme — the SAME set the
// CSS `.pb-dot` rules use — so the two never drift. See theme.js / docs/ui-styleguide.md.

export default function PingButton({ ping, compact = false }) {
  const [state, send] = useReducer(pingTransition, 'fresh')
  const pingIdRef = useRef(ping.pingId)
  const continueRef = useRef(null)
  const retriedRef = useRef(false)
  const retryMsRef = useRef(TIMED_TRANSITIONS.rateLimited.ms)

  // Clear pingIdRef on unmount so an in-flight teleport never fires toasts after a ping moves/unmounts.
  useEffect(() => () => { pingIdRef.current = null }, [])

  // Defensive reset if a caller ever swaps `ping` in place without re-keying by pingId.
  useEffect(() => {
    if (pingIdRef.current !== ping.pingId) {
      pingIdRef.current = ping.pingId
      continueRef.current = null
      retriedRef.current = false
      retryMsRef.current = TIMED_TRANSITIONS.rateLimited.ms
      send({ type: 'NEW_PING' })
    }
  }, [ping.pingId])

  // Timed state transitions (fresh → stale after 45 s; rateLimited → fresh after retryAfter or 30 s).
  useEffect(() => {
    const timed = TIMED_TRANSITIONS[state]
    if (!timed) return
    const ms = state === 'rateLimited' ? retryMsRef.current : timed.ms
    const t = setTimeout(() => send(timed.event), ms)
    return () => clearTimeout(t)
  }, [state, ping.pingId])

  // Token expiry (~5 min) → expired, without a click.
  useEffect(() => {
    if (!ping.tokenExp) return
    const ms = ping.tokenExp - Date.now()
    if (ms <= 0) { send({ type: 'EXPIRE' }); return }
    const t = setTimeout(() => send({ type: 'EXPIRE' }), ms)
    return () => clearTimeout(t)
  }, [ping.pingId, ping.tokenExp])

  useEffect(() => { if (ping.flags?.gone) send({ type: 'GONE' }) }, [ping.pingId, ping.flags?.gone])

  const view = buttonView(state)

  const onClick = async () => {
    if (!view.enabled) return
    if (!window.poe2desktop?.trade) { toast('Teleport runs in the desktop app', false); return }
    if (!ping.token) { toast('This listing has no travel token', false); return }
    const clickPingId = ping.pingId
    const cont = continueRef.current || undefined
    send({ type: 'SEND' })
    try {
      const r = await window.poe2desktop.trade.teleport(ping.token, cont)
      if (pingIdRef.current !== clickPingId) return
      if (ping.flags?.gone) { send({ type: 'GONE' }); return }
      if (ping.tokenExp && Date.now() >= ping.tokenExp) { send({ type: 'EXPIRE' }); return }
      if (r?.success) {
        send({ type: 'OK' })
      } else if (r?.error === 'RATE_LIMITED') {
        const secs = Math.max(1, Number(r.retryAfter) || 30)
        retryMsRef.current = secs * 1000
        continueRef.current = null
        retriedRef.current = false
        send({ type: 'RATE' })
        toast(`Rate-limited, retry in ${secs}s`, false)
      } else if (r?.errorCode === 1) {
        send({ type: 'FALSE' })
        toast(r.message || 'Item no longer available', false)
      } else if (r?.continue) {
        continueRef.current = r.continue
        retriedRef.current = true
        send({ type: 'IN_DEMAND' })
      } else if (r?.error || r?.errorCode != null || (r?.status && r.status >= 400)) {
        continueRef.current = null
        retriedRef.current = false
        send({ type: 'ERR' })
        toast(r.message || (r.status ? `Trade error ${r.status}` : 'Teleport failed'), false)
      } else if (!retriedRef.current) {
        retriedRef.current = true
        send({ type: 'IN_DEMAND' })
      } else {
        send({ type: 'FALSE' })
      }
    } catch (e) {
      if (pingIdRef.current !== clickPingId) return
      continueRef.current = null
      retriedRef.current = false
      send({ type: 'ERR' }); toast(cleanErr(e), false)
    }
  }

  const dot = PRESENCE[ping.online] || PRESENCE.offline
  return (
    <div className={`ping-card ${compact ? 'compact' : ''}`}>
      <span className="ping-icon"><Cur name={ping.item?.name} size={compact ? 18 : 22} /></span>
      <div className="ping-info">
        <div className="ping-name">{ping.item?.name || ping.item?.typeLine || 'Item'}</div>
        <div className="ping-sub muted">
          {ping.price ? <><b>{ping.price.amount}</b> <Cur id={ping.price.currency} size={12} /></> : 'unpriced'}
          <span className="ping-presence" style={{ color: dot }}>● {ping.online}</span>
          {ping.flags?.inDemand && <span className="live-badge">in demand</span>}
        </div>
      </div>
      <button type="button" className={`btn teleport ${view.cls}`} disabled={!view.enabled} onClick={onClick}>{view.label}</button>
    </div>
  )
}
