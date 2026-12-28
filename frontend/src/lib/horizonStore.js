import { ignoredError } from './ignoredError.js'
import { create } from 'zustand'

// The ONE app-wide time horizon (lookback window). Every view that used to carry its own
// 24h/3d/7d/14d or 1d/3d/7d picker now reads this — Board %/spark, Movers, Hold, and the shared
// CardDetail/asset modal. Persisted to localStorage so it survives sessions (a pure UI preference,
// no backend round-trip). League-day-indexed views (Inflation, Market cap, cross-league, pair
// history) are EXEMPT — they don't take a lookback window.
const KEY = 'app.horizon.v1'
export const HORIZONS = [['24h', 24], ['3d', 72], ['7d', 168], ['14d', 336]]
const HOURS = HORIZONS.map(([, h]) => h)

const load = () => {
  if (typeof localStorage === 'undefined') return 24
  const n = Number(localStorage.getItem(KEY))
  return HOURS.includes(n) ? n : 24
}

export const useHorizon = create((set) => ({
  hours: load(),
  setHours: (h) => {
    if (!HOURS.includes(h)) return
    try { localStorage.setItem(KEY, String(h)) } catch { ignoredError('store time window') }
    set({ hours: h })
  },
}))

// Canonical hours → range label (matches the board/hold/stash horizon pickers).
export function rangeLabel(hours) {
  if (hours > 0 && hours < 24) return `${hours}h`
  return { 24: '24h', 72: '3d', 168: '7d', 336: '14d' }[hours] || `${Math.max(1, Math.round((hours || 24) / 24))}d`
}
