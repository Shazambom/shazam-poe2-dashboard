// Shared PoE session account resolver (`GET /my-account` HTML -> "Name#1234").
// Shared by Stash -> Merchant and Stash -> Currency tab sync so one /my-account lookup
// and one sessionChanged() reset serve both. Never trusts status.session.connected alone.
'use strict'
const { ignored } = require('../ignored.js')
const { CANCELLED } = require('./listings.js')
const { POE_ORIGIN } = require('./urls.js')

const MAX_ACCOUNT_LEN = 80

// Extract "Name#1234" from /my-account HTML profile link.
function parseProfileAccount(html) {
  if (typeof html !== 'string' || !html) return ''
  const m = html.match(/\/account\/view-profile\/([^"'?#<>\s]+)/i)
  if (!m) return ''
  let slug = m[1]
  try { slug = decodeURIComponent(slug) } catch (e) { ignored('account:decode-slug', e) }
  slug = slug.trim().replace(/-(\d{4})$/, '#$1')
  return slug.length > 0 && slug.length <= MAX_ACCOUNT_LEN ? slug : ''
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(CANCELLED)
  return new Promise((resolve) => {
    const onAbort = () => resolve(CANCELLED)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(signal.aborted ? CANCELLED : v) },
      (e) => { signal.removeEventListener('abort', onAbort); resolve(signal.aborted ? CANCELLED : { ok: false, error: String(e?.message || e) }) },
    ).catch((e) => ignored('account:race-abort', e))
  })
}

/** @param {{ request: (req: any) => Promise<{ status: number, body?: string }> }} deps */
function makeAccountResolver({ request }) {
  let gen = 1
  let cached = null
  let resolving = null // { gen, promise }

  async function resolve(signal) {
    if (signal?.aborted) return CANCELLED
    if (cached) return { ok: true, account: cached }
    if (!resolving || resolving.gen !== gen) {
      const startGen = gen
      const promise = (async () => {
        try {
          const r = await request({
            method: 'GET',
            path: '/my-account',
            referer: `${POE_ORIGIN}/`,
            accept: 'text/html,application/xhtml+xml',
            xhr: false,
          })
          if (r?.status === 401 || r?.status === 403) return { ok: false, error: 'auth', status: r.status }
          const parsed = r?.status >= 200 && r?.status < 300 ? parseProfileAccount(r.body) : ''
          if (parsed) {
            if (startGen === gen) cached = parsed
            return { ok: true, account: parsed }
          }
          return { ok: false, error: 'auth' }
        } catch (e) {
          return { ok: false, error: String(e?.message || e) }
        }
      })().finally(() => {
        if (resolving && resolving.promise === promise) resolving = null
      })
      resolving = { gen: startGen, promise }
    }
    const res = await raceAbort(resolving.promise, signal)
    if (signal?.aborted) return CANCELLED
    return res
  }

  function reset() {
    gen++
    cached = null
    resolving = null
  }

  return {
    resolve,
    reset,
  }
}

module.exports = {
  MAX_ACCOUNT_LEN,
  parseProfileAccount,
  makeAccountResolver,
}
