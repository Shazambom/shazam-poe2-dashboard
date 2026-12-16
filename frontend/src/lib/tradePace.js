// Pacing the embedded trade window (QA, 2026-12-14). Opening a saved search costs two of the site's search
// requests (GET search/<id>, then POST search) and an account gets three per five seconds: two rows opened a
// second apart were answered 429 and locked out for a minute. So a page that opens a search is held until the
// one before it is this old; a lockout the site announced is held in limitStore below. Pure but for the clock mark.
export const OPEN_GAP_MS = 6000      // a little over the site's five-second window: the page's requests trail its mount
export const LIMIT_MARGIN_MS = 1000  // past the site's own wait, as the backend's budget adds

let lastOpenAt = -Infinity
let gap = OPEN_GAP_MS
// Milliseconds before a page that opens a search may load (0: now).
export const openDelay = (now) => Math.max(0, lastOpenAt + gap - now)
export const noteOpen = (now) => { lastOpenAt = now }
export const _resetPaceForTests = (gapMs = OPEN_GAP_MS) => { lastOpenAt = -Infinity; gap = gapMs; limitStore.clear() }

// The tap's "the site refused the page" event (desktop/src/trade/tap.js) as what the window acts on: when the
// wait ends, and the window whose own load of a saved search was refused (its page then shows an empty form, so
// it is opened again; a refused search the user ran is theirs to run again).
export function limitOf(evt, now) {
  if (evt?.kind !== 'limited') return null
  const s = Number(evt.retryAfterS) > 0 ? Number(evt.retryAfterS) : 60
  return { until: now + s * 1000 + LIMIT_MARGIN_MS, reload: evt.load ? evt.wcId ?? null : null }
}
// A later refusal never shortens the wait; the window to reopen is the last one whose load was refused.
export const mergeLimit = (cur, next, now) => (!next ? cur : !cur || cur.until <= now ? next : { until: Math.max(cur.until, next.until), reload: next.reload ?? cur.reload })
export const secondsLeft = (limit, now) => (limit && limit.until > now ? Math.ceil((limit.until - now) / 1000) : 0)

// The lockout in force, if any: the account's, whichever window met it. Fed by the app's one tap listener
// (useReprice listen), read by the Workspace. `reloaded` tracks every refused wcId during the current lockout
// so multi-tab 429s never overwrite earlier refused tabs.
let limit = null
const reloaded = new Set()
const subs = new Set()
const put = (v) => { limit = v; subs.forEach(f => f()) }
export const limitStore = {
  get: () => limit,
  reloads: () => [...reloaded],
  subscribe: (f) => { subs.add(f); return () => subs.delete(f) },
  report: (evt, now = Date.now()) => {
    const next = limitOf(evt, now)
    if (!next) return
    if (!limit || limit.until <= now) reloaded.clear()
    if (next.reload != null) reloaded.add(next.reload)
    put(mergeLimit(limit, next, now))
  },
  clear: () => {
    reloaded.clear()
    if (limit) put(null)
  },
}
