import React from 'react'
// Tiny pub/sub for toasts. Anything can emit { text, ok }; App renders them.
const listeners = new Set()
export const bus = {
  on(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  emit(t) { listeners.forEach(fn => fn(t)) },
}
export const toast = (text, ok = true) => bus.emit({ text, ok })

// A destructive action's toast: "<text> · Undo" for 10 s; Undo runs `undo` and dismisses it. `id` keys
// the toast so a newer one of the same kind replaces it. (Plain createElement: this file is not JSX.)
export const UNDO_TTL = 10_000
export const undoToast = (id, text, undo) => bus.emit({ id, ttl: UNDO_TTL, node: React.createElement('div', { className: 'ws-undo' },
  React.createElement('span', { className: 'ws-undo-text' }, text),
  React.createElement('button', { className: 'btn small primary', onClick: () => { undo(); bus.emit({ id, dismiss: true }) } }, 'Undo')) })

// Copy text and say so; `quiet` skips the toasts (a copy the user did not click for).
export const copyText = (text, what = 'Link', quiet = false) =>
  navigator.clipboard?.writeText(text).then(() => { if (!quiet) toast(`${what} copied`) }).catch(() => { if (!quiet) toast('Copy failed', false) })

export const cleanErr = (e) => String(e?.message || e).replace(/^\d+ /, '')

const j = async (r) => {
  if (!r.ok) {
    const raw = await r.text()
    let text
    try {
      const d = JSON.parse(raw)
      text = typeof d.detail === 'string' ? d.detail : JSON.stringify(d.detail ?? d)
    } catch { text = raw }
    throw Object.assign(new Error(text || `HTTP ${r.status}`), { status: r.status })
  }
  return r.json()
}
// Wrap a promise so failures always surface as a toast instead of dying silently.
export const surface = (p, okText) => p
  .then(r => {
    if (okText) toast(okText);
    return r
  })
  .catch(e => { toast(cleanErr(e), false); throw e })
// Blank = unset, for query strings AND POST bodies (an empty filter box holds '').
const set = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''))
const qs = (o) => { const s = new URLSearchParams(set(o)).toString(); return s ? `?${s}` : '' }
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then(j)
const put = (url, body) => fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(j)
// Standard ETag/304 cache for polled/heavy read endpoints: returns the exact cached object on 304
// (0 bytes transferred, 0 JSON.parse, and stable object identity so Zustand skips redundant renders).
const etagCache = new Map()
async function cachedGet(url) {
  const hit = etagCache.get(url)
  const r = await (hit?.etag ? fetch(url, { headers: { 'If-None-Match': hit.etag } }) : fetch(url))
  if (r.status === 304 && hit) return hit.data
  const data = await j(r)
  const etag = r.headers?.get?.('etag')
  if (etag) {
    if (!etagCache.has(url) && etagCache.size >= 16) etagCache.delete(etagCache.keys().next().value)
    etagCache.set(url, { etag, data })
  } else {
    etagCache.delete(url)
  }
  return data
}
export const api = {
  status: () => fetch('/api/status').then(j),
  diag: () => fetch('/api/diag').then(j),
  backfill: () => fetch('/api/backfill').then(j),
  currencies: () => cachedGet('/api/currencies'),
  mapCurrency: (metadata_id, trade_id) => post('/api/currencies/map', { metadata_id, trade_id }),
  capital: () => cachedGet('/api/capital'),
  putCapital: (entries, counted = [], deltas, delta_id) =>
    put('/api/capital', deltas ? { entries, counted, deltas, ...(delta_id ? { delta_id } : {}) } : { entries, counted }),
  stashHistory: (league, hours = 24) => fetch('/api/stash/history' + qs({ league, hours })).then(j),
  stashHistoryDiff: (from_id, to_id) => fetch('/api/stash/history/diff' + qs({ from_id, to_id })).then(j),
  settings: () => fetch('/api/settings').then(j),
  putSettings: (patch) => put('/api/settings', { patch }),
  arbitragePresets: () => fetch('/api/arbitrage/presets').then(j),
  recipes: () => fetch('/api/recipes').then(j),
  putRecipes: (recipes) => put('/api/recipes', { recipes }),
  routesStreamUrl: (f) => '/api/routes/stream' + qs(f),
  refreshTop: (filters, n) => post('/api/routes/refresh-top', { filters: set(filters), start: filters.start || null, n }),
  refreshRoute: (id, pairs, filters) => post('/api/routes/refresh', { id, pairs, filters: set(filters), start: filters.start || null }),
  leagues: () => fetch('/api/leagues').then(j),
  rateLimits: () => fetch('/api/ratelimits').then(j),
  hold: (window_h, category, numeraire, k) => fetch('/api/hold' + qs({ window_h, category, numeraire, k })).then(j),
  convert: (have, want, amount, max_steps) => fetch('/api/convert' + qs({ have, want, amount, max_steps })).then(j),
  movers: (window_h, n, dir) => fetch('/api/movers' + qs({ window_h, n, dir })).then(j),
  asset: (q, window_h, num) => fetch('/api/asset' + qs({ q, window_h, num })).then(j),
  inflation: (anchor, hours) => fetch('/api/inflation' + qs({ anchor, hours })).then(j),
  inflationCross: (item) => fetch('/api/inflation/cross' + qs({ item })).then(j),
  inflationMarketcap: () => fetch('/api/inflation/marketcap').then(j),
  workspace: () => fetch('/api/trading/workspace').then(j),
  sales: (league) => cachedGet('/api/sales' + qs({ league })),
  putWorkspace: (workspace) => put('/api/trading/workspace', { workspace }),
  // Stash → Strat Calculator: the saved session + divines per unit (backend/app/stratcalc.py).
  stratCalc: () => fetch('/api/strategy/calc').then(j),
  stratPrices: () => fetch('/api/strategy/calc?prices=1').then(j),
  putStratCalc: (calc) => put('/api/strategy/calc', { calc }),
  board: (window_h, nums) => fetch('/api/board' + qs({ window_h, nums: nums || undefined })).then(j),
  boardRefresh: (window_h) => post('/api/board/refresh' + qs({ window_h })),
  edges: () => fetch('/api/market/edges').then(j),
  topMarkets: (by) => fetch('/api/market/top' + qs({ by })).then(j),
  history: (a, b, hours = 168) => fetch(`/api/market/history${qs({ a, b, hours })}`).then(j),
  session: () => fetch('/api/session').then(j),
  connectSession: (cookie) => post('/api/session', { cookie, label: 'pasted in dashboard' }),
  disconnectSession: () => fetch('/api/session', { method: 'DELETE' }).then(j),
  oauthStatus: () => fetch('/api/oauth/status').then(j),
  oauthStart: () => post('/api/oauth/start', {}),
  oauthLogout: () => post('/api/oauth/logout'),
  signals: () => fetch('/api/signals').then(j),
  ackSignals: (keys, all = false) => post('/api/signals/ack', { keys, all }),
  arc: (item, numeraire) => fetch('/api/arc' + qs({ item, numeraire })).then(j),
  leagueArc: (numeraire) => fetch('/api/leaguearc' + qs({ numeraire })).then(j),
  goldFees: () => fetch('/api/goldfees').then(j),
  // Trading → Mods: the mod-pool tables (backend/app/modpool.py), read-only.
  modPools: () => fetch('/api/mods/pools').then(j),
  modPool: (id) => fetch(`/api/mods/pool/${encodeURIComponent(id)}`).then(j),
  modPrices: (id) => fetch(`/api/mods/pool/${encodeURIComponent(id)}/prices`).then(j),
  refreshGoldFees: () => post('/api/goldfees/refresh'),
  syncDigest: () => post('/api/digest/sync'),
}
export const fmt = {
  n: (v, d = 0) => v == null ? '–' : Number(v).toLocaleString(undefined, { maximumFractionDigits: d }),
  pct: (v) => v == null ? '–' : `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}%`,
  rate: (v) => v == null ? '–' : v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toPrecision(3),
  // A big count as an amount: three significant figures with k / M (24.9M, 2.35M, 224k); small numbers as they are.
  compact: (v) => {
    if (v == null) return '–'
    const r = Number(Number(v).toPrecision(3)), a = Math.abs(r)   // round first: 999,950 is 1M, never '1000k'
    return a >= 1e9 ? `${Number((r / 1e9).toPrecision(3))}B` : a >= 1e6 ? `${Number((r / 1e6).toPrecision(3))}M` : a >= 1e3 ? `${Number((r / 1e3).toPrecision(3))}k` : String(r)
  },
  age: (s) => s == null ? '–' : s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 48 * 3600 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`,
  // A duration given in HOURS (fill times, cash-out times): minutes below an hour, days past two.
  dur: (h) => h == null ? '–' : h < 1 / 60 ? '<1m' : h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`,
  // Chart axis label for an epoch-seconds hour.
  hourLabel: (h) => new Date(h * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit' }),
}
