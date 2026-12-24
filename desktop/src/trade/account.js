// Shared PoE session account resolver (`GET /my-account` HTML -> "Name#1234").
// Shared by Stash -> Merchant and Stash -> Currency tab sync so one /my-account lookup
// and one sessionChanged() reset serve both. Never trusts status.session.connected alone.
// Persists the resolved handle locally so restarts do not falsely expire when www.pathofexile.com's
// session cookie drops while pathofexile2.com's persistent POESESSID cookie is still live.
'use strict'
const fsp = require('node:fs/promises')
const path = require('node:path')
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

/** @param {string} filePath */
function makeFileAccountStore(filePath) {
  // Serialize load/save/clear on one promise chain and write atomically via temp file + rename
  // so rapid reset()/save()/resolve() sequences can never race or leave a truncated file.
  /** @type {Promise<any>} */
  let chain = Promise.resolve()
  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const run = (fn) => {
    const next = chain.then(fn, fn)
    chain = next.catch((e) => ignored('account:store-chain', e))
    return next
  }
  return {
    /** @returns {Promise<string | null>} */
    load() {
      return run(async () => {
        try {
          const raw = JSON.parse(await fsp.readFile(filePath, 'utf8'))
          const acct = typeof raw?.account === 'string' ? raw.account.trim() : ''
          return acct.length > 0 && acct.length <= MAX_ACCOUNT_LEN ? acct : null
        } catch (e) {
          if (e?.code !== 'ENOENT') ignored('account:load', e)
          return null
        }
      })
    },
    /** @param {string} acct @returns {Promise<void>} */
    save(acct) {
      return run(async () => {
        const tmp = `${filePath}.tmp`
        try {
          await fsp.mkdir(path.dirname(filePath), { recursive: true })
          await fsp.writeFile(tmp, JSON.stringify({ account: acct }) + '\n', { encoding: 'utf8', mode: 0o600 })
          await fsp.rename(tmp, filePath)
        } catch (e) {
          ignored('account:save', e)
          try { await fsp.unlink(tmp) } catch (e2) { if (e2?.code !== 'ENOENT') ignored('account:save-cleanup', e2) }
        }
      })
    },
    /** @returns {Promise<void>} */
    clear() {
      return run(async () => {
        try { await fsp.unlink(filePath) } catch (e) { if (e?.code !== 'ENOENT') ignored('account:clear', e) }
      })
    },
  }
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

function authErrorOf(resp) {
  const st = resp?.status
  return st === 401 || st === 403 ? { ok: false, error: 'auth', status: st } : { ok: false, error: 'auth' }
}

/**
 * @param {{
 *   request: (req: any) => Promise<{ status: number, body?: string }>,
 *   store?: { load: () => Promise<string | null> | string | null, save: (acct: string) => Promise<void> | void, clear: () => Promise<void> | void } | null,
 *   hasTradeSession?: (() => Promise<boolean>) | null,
 * }} deps
 */
function makeAccountResolver({ request, store = null, hasTradeSession = null }) {
  let gen = 1
  let cached = null
  let resolving = null // { gen, promise }

  async function fallbackSaved(startGen) {
    if (!store || !hasTradeSession) return null
    try {
      const saved = await store.load()
      if (!saved || !await hasTradeSession()) return null
      if (startGen === gen) cached = saved
      return { ok: true, account: saved }
    } catch (e) {
      ignored('account:trade-session-check', e)
      return null
    }
  }

  async function fetchAccount(startGen) {
    try {
      const r = await request({
        method: 'GET',
        path: '/my-account',
        referer: `${POE_ORIGIN}/`,
        accept: 'text/html,application/xhtml+xml',
        xhr: false,
      })
      const parsed = r?.status >= 200 && r?.status < 300 ? parseProfileAccount(r.body) : ''
      if (parsed) {
        if (startGen === gen) {
          cached = parsed
          Promise.resolve(store?.save(parsed)).catch((e) => ignored('account:save', e))
        }
        return { ok: true, account: parsed }
      }
      return (await fallbackSaved(startGen)) || authErrorOf(r)
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  }

  async function resolve(signal) {
    if (signal?.aborted) return CANCELLED
    if (cached) return { ok: true, account: cached }
    if (!resolving || resolving.gen !== gen) {
      const startGen = gen
      const promise = fetchAccount(startGen).finally(() => {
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
    Promise.resolve(store?.clear()).catch((e) => ignored('account:clear', e))
  }

  return {
    resolve,
    reset,
  }
}

module.exports = {
  MAX_ACCOUNT_LEN,
  parseProfileAccount,
  makeFileAccountStore,
  makeAccountResolver,
}
