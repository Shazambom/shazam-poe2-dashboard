import { create } from 'zustand'

// Live-search pings surfaced to the user. Newest first; deduped by listingId so a burst
// doesn't machine-gun; ephemeral (never persisted). Both the VaalPingOrb and the
// most-recent-ping banner read from here — one source of truth ("one button for all
// watches"). Desktop-only source (window.poe2desktop.trade.onPing); dormant on web.
const MAX = 100

export const usePings = create((set, get) => ({
  pings: [],              // newest first
  seen: {},               // listingId -> true (kept small: last MAX)
  unseen: 0,
  engine: { active: 0, budgetMax: 20, rate: {} },
  searchStates: {},       // search node id -> { state: live|auth|reconnecting|error, message }

  addPing: (p) => {
    if (!p || !p.listingId) return false
    const st = get()
    if (st.seen[p.listingId]) return false           // dedup
    const pings = [p, ...st.pings].slice(0, MAX)
    const keys = Object.keys(st.seen)
    const seen = keys.length >= MAX * 2
      ? Object.fromEntries([...keys.slice(-(MAX * 2 - 1)).map(k => [k, true]), [p.listingId, true]])
      : { ...st.seen, [p.listingId]: true }
    set({ pings, seen, unseen: st.unseen + 1 })
    return true
  },
  markSeen: () => set({ unseen: 0 }),
  remove: (pingId) => set(s => ({ pings: s.pings.filter(p => p.pingId !== pingId) })),
  clear: () => set({ pings: [], seen: {}, unseen: 0 }),
  setEngine: (e) => set({ engine: { ...get().engine, ...e } }),
  setSearchState: ({ itemId, state, message }) =>
    set(s => ({ searchStates: { ...s.searchStates, [itemId]: { state, message, at: Date.now() } } })),
  clearSearchState: (itemId) => set(s => { const n = { ...s.searchStates }; delete n[itemId]; return { searchStates: n } }),

  newest: () => get().pings[0] || null,
}))

// A connect that hasn't reported back within this long reads as "Reconnecting…" rather than
// a stuck "Live …" (the engine retries on its own; this only keeps the label honest).
export const LIVE_CONNECT_TIMEOUT = 15000

// The Live toggle's label for a search node, from its persisted `armed` flag and the engine's
// last reported state for it. Pure, so the mapping is testable without React.
export function liveLabel(node, st, now = Date.now()) {
  if (!node.armed) return { text: 'Go live', title: '' }
  switch (st?.state) {
    case 'live': return { text: 'Live ●', title: 'Connected' }
    case 'auth': return { text: 'Reconnect session', title: st.message || 'Reconnect your PoE session' }
    case 'reconnecting': return { text: 'Reconnecting…', title: st.message || '' }
    case 'error': return { text: 'Error', title: st.message || '' }
    default:
      if (st?.at && now - st.at > LIVE_CONNECT_TIMEOUT) return { text: 'Reconnecting…', title: 'No reply from the live socket yet' }
      return { text: 'Live …', title: 'Connecting' }
  }
}
