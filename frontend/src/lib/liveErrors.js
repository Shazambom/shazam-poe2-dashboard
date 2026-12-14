// What the live-search engine's errors show on screen. A busy search can be refused listing after listing by
// the rate budget; that is one fact, so it is one notice, not a toast per listing. Pure.
export const RATE_NOTICE_EVERY_MS = 60000

// show(message): the toast. Returns the handler for 'trade:engine-error' payloads ({ reason, message }).
export function makeErrorNotice(show, now = Date.now) {
  let rateAt = -Infinity
  return (e) => {
    if (!e?.message) return
    if (e.reason === 'rate') {
      if (now() - rateAt < RATE_NOTICE_EVERY_MS) return
      rateAt = now()
    }
    show(e.message)
  }
}

// Live searches are close to the trade site's listing limit: the backend says so for listing fetches
// (/api/ratelimits → policies['trade-fetch'].near_limit, from the site's own counter) while a live search is
// running. The page is given the answer, not the arithmetic. Unknown is never a warning.
export const nearFetchLimit = (limits, liveCount) => liveCount > 0 && limits?.policies?.['trade-fetch']?.near_limit === true
