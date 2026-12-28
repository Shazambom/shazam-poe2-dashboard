import { ignoredError } from './ignoredError.js'
import { color } from '../theme.js'
import { STASH_UNITS, wealthNumber } from './wealth.js'

export const STASH_HISTORY_RANGES = [
  ['1h', 1],
  ['6h', 6],
  ['12h', 12],
  ['24h', 24],
  ['3d', 72],
  ['7d', 168],
  ['60d', 1440],
]
const STASH_HISTORY_KEY = 'arbiter:stash-history-hours'
const ZERO_EPS = 1e-9

const VALID_HOURS = STASH_HISTORY_RANGES.map(([, h]) => h)

export function readHistoryHours() {
  try {
    const n = Number(localStorage.getItem(STASH_HISTORY_KEY))
    return VALID_HOURS.includes(n) ? n : 24
  } catch {
    return 24
  }
}

export function writeHistoryHours(hours) {
  if (!VALID_HOURS.includes(hours)) return
  try {
    localStorage.setItem(STASH_HISTORY_KEY, String(hours))
  } catch {
    ignoredError('store stash history range')
  }
}

export function unitIndex(unit) {
  const i = STASH_UNITS.indexOf(unit)
  return i >= 0 ? i : STASH_UNITS.indexOf('divine')
}

export function formatSigned(val) {
  if (val == null || !Number.isFinite(val)) return '–'
  if (Math.abs(val) < ZERO_EPS) return '0'
  return `${val > 0 ? '+' : '-'}${wealthNumber(Math.abs(val))}`
}

export function deltaTone(val) {
  if (val == null || !Number.isFinite(val) || Math.abs(val) < ZERO_EPS) return 'muted'
  return val > 0 ? 'gain' : 'loss'
}

export function toneColor(val) {
  const t = deltaTone(val)
  return t === 'gain' ? color.gain : t === 'loss' ? color.loss : color.muted
}

export function chartPoints(points, unit) {
  if (!Array.isArray(points)) return []
  const idx = unitIndex(unit)
  const out = []
  for (const p of points) {
    const val = p?.v?.[idx]
    if (val != null && Number.isFinite(Number(val))) {
      out.push({ id: p.id, t: p.t, v: Number(val) })
    }
  }
  return out
}

export function nextFallbackRange(hours, countInWindow, total60d) {
  if ((countInWindow || 0) >= 2 || (total60d || 0) < 2) return null
  const idx = VALID_HOURS.indexOf(hours)
  if (idx < 0 || idx >= VALID_HOURS.length - 1) return null
  return VALID_HOURS[idx + 1]
}

export function shortTime(epochS, nowMs = Date.now(), forceDate = false) {
  if (epochS == null) return ''
  const d = new Date(epochS * 1000)
  const n = new Date(nowMs)
  const sameDay = !forceDate && d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  if (sameDay) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function intervalLabel(fromS, toS, nowMs = Date.now()) {
  if (fromS == null || toS == null) return '—'
  const a = new Date(fromS * 1000)
  const b = new Date(toS * 1000)
  const crossDay = a.getFullYear() !== b.getFullYear() || a.getMonth() !== b.getMonth() || a.getDate() !== b.getDate()
  return `${shortTime(fromS, nowMs, crossDay)} → ${shortTime(toS, nowMs, crossDay)}`
}

export function axisNumber(v, span) {
  if (v == null || !Number.isFinite(Number(v))) return ''
  const s = Number(span) || 0
  if (s > 0 && s < 0.05) return fmtNumber(v, 3)
  if (s > 0 && s < 1) return fmtNumber(v, 2)
  return wealthNumber(v)
}

function fmtNumber(v, digits) {
  return Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

export function axisTime(epochS, hours) {
  if (epochS == null) return ''
  const d = new Date(epochS * 1000)
  if (hours <= 24) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
