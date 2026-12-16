// QA 2026-11-24: a live search the trade site rejected (HTTP 401 on the socket handshake) showed a
// generic "Error" (the socket's own error event, fired right after, overwrote the auth state) and
// stayed counted as live until the user stopped it. A rejected watch reports auth, and only auth,
// and leaves the live count.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'

const require = createRequire(import.meta.url)
const stub = (path, exports) => {
  const id = require.resolve(path)
  require.cache[id] = /** @type {NodeJS.Module} */ (/** @type {unknown} */ ({ id, filename: id, loaded: true, exports }))
}

const opened = []
class FakeSocket extends EventEmitter {
  constructor(url, opts) {
    super()
    this.url = url
    this.opts = opts
    this.pings = 0
    this.terminated = 0
    this.keepAliveCalls = []
    this._socket = { setKeepAlive: (enable, delay) => { this.keepAliveCalls.push([enable, delay]) } }
    opened.push(this)
  }
  ping() { this.pings += 1 }
  terminate() { this.terminated += 1; this.emit('close', 1006) }
  close() { this.emit('close', 1000) }
}
stub('ws', FakeSocket)
const requests = []
const ensured = []
let verdict = 'ok'
const refusals = []
/** @type {any[]} */
const respQueue = []
stub('../src/trade/proxy.js', {
  poeRequest: async (r) => {
    requests.push(r)
    if (respQueue.length) { const out = respQueue.shift(); return typeof out === 'function' ? out(r) : out }
    return { status: 200, headers: {}, body: '' }
  },
  poeJson: (resp) => {
    if (resp && typeof resp.body === 'string' && resp.body) { try { return JSON.parse(resp.body) } catch { return null } }
    return { result: [{ id: 'L1', listing: { price: { amount: 1, currency: 'chaos' }, account: { name: 'A' } }, item: { typeLine: 'Heavy Belt' } }] }
  },
  cookieHeader: async (url) => `POESESSID=x; site=${url}`, userAgent: () => 'test',
  ensureTradeSession: async () => { ensured.push(1); return verdict },
  tradeSessionRefused: () => { refusals.push(1) },
})
const { RateLimitError } = require('../src/trade/budget.js')
let nextObserve = null
stub('../src/trade/budget.js', {
  acquire: async () => {},
  observe: () => { const out = nextObserve; nextObserve = null; return Promise.resolve(out) },
  RateLimitError,
})

const engine = require('../src/trade/engine.js')

test('a live search rejected with 401 reports auth only, leaves the live count and does not reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  engine.setSink((channel, payload) => sent.push([channel, payload]))
  assert.deepEqual(await engine.startSearch('row', 'Standard', 'abc'), { ok: true })
  assert.equal(engine.activeCount(), 1)
  const ws = opened.at(-1)
  sent.length = 0

  ws.emit('unexpected-response', {}, { statusCode: 401 })
  ws.emit('error', new Error('WebSocket was closed before the connection was established'))
  t.mock.timers.tick(120000)

  const states = sent.filter(([c]) => c === 'trade:search-state').map(([, p]) => p.state)
  assert.deepEqual(states, ['auth'])
  assert.equal(engine.activeCount(), 0)
  const last = sent.filter(([c]) => c === 'trade:engine-state').at(-1)?.[1]
  assert.deepEqual(last?.activeIds, [])
  assert.equal(opened.at(-1), ws, 'no reconnect after an auth rejection')

  // Started again (after the account is reconnected), it opens a new socket.
  assert.deepEqual(await engine.startSearch('row', 'Standard', 'abc'), { ok: true })
  assert.notEqual(opened.at(-1), ws)
  engine.stopAll()
})

// Owner, 2026-12-12: "live search is disconnecting for some reason". The engine reported nothing, so the
// cause could not be read from a beta client. Each connection event is one telemetry line.
test('every connection event is logged: start, the handshake rejection with what the server said, open and close', async () => {
  const lines = []
  engine.setLog(line => lines.push(line))
  engine.setSink(() => {})
  await engine.startSearch('a', 'Standard', 'abc')
  const rejected = opened.at(-1)
  const res = new EventEmitter()
  Object.assign(res, { statusCode: 401, headers: { server: 'cloudflare', 'cf-mitigated': 'challenge', 'content-type': 'application/json' } })
  rejected.emit('unexpected-response', {}, res)
  res.emit('data', Buffer.from('{"error":{"code":8,"message":"Unauthorized"}}'))
  res.emit('end')
  await engine.startSearch('b', 'Standard', 'abc')
  const ws = opened.at(-1)
  ws.emit('open')
  ws.emit('close', 1006)
  engine.stopAll()
  engine.setLog(() => {})
  assert.match(lines[0], /^start live=1$/)
  assert.ok(lines.includes('http 401 server=cloudflare cf=challenge type=application/json body={"error":{"code":8,"message":"Unauthorized"}}'), lines.join(' | '))
  assert.ok(lines.includes('open live=1'), lines.join(' | '))
  assert.ok(lines.some(l => /^close code=1006 up=\d+s attempt=1$/.test(l)), lines.join(' | '))
  assert.ok(!lines.some(l => l.includes('abc') || l.includes('POESESSID')), 'no search id or cookie in a line')
})

// Owner, 2026-12-13: PoE2 trade moved to pathofexile2.com. The old socket answers 401 for everyone; the new
// site's socket opens with that site's own cookies, and each message is one token standing for `count` listings.
test('a live search opens on pathofexile2.com with that site\'s cookies, after the sign-in handoff', async () => {
  engine.setSink(() => {})
  ensured.length = 0
  await engine.startSearch('n', 'Conquerors of Wraeclast', 'SID')
  const ws = opened.at(-1)
  assert.equal(ws.url, 'wss://pathofexile2.com/api/trade/live/poe2/Conquerors%20of%20Wraeclast/SID')
  assert.equal(ws.opts.headers.Origin, 'https://pathofexile2.com')
  assert.equal(ws.opts.headers.Referer, 'https://pathofexile2.com/trade/search/poe2/Conquerors%20of%20Wraeclast/SID')
  assert.equal(ws.opts.headers.Cookie, 'POESESSID=x; site=https://pathofexile2.com')
  assert.equal(ensured.length, 1, 'the handoff runs before the socket opens')
  engine.stopAll()
})

test('a live message is one token: it is fetched by itself from the new site and its listings become pings', async () => {
  const sent = []
  engine.setSink((channel, payload) => sent.push([channel, payload]))
  await engine.startSearch('t', 'Standard', 'SID')
  const ws = opened.at(-1)
  requests.length = 0
  const A = 'aaa.bbb.ccc', B = 'ddd.eee.fff'
  ws.emit('message', Buffer.from(JSON.stringify({ auth: true })))
  ws.emit('message', Buffer.from(JSON.stringify({ result: A, count: 2 })))
  ws.emit('message', Buffer.from(JSON.stringify({ new: [B, 'plainid1', 'plainid2'] })))
  await new Promise((r) => { setTimeout(r, 20) })
  assert.deepEqual(requests.map(r => r.path), [
    `/api/trade/fetch/${A}?query=SID&realm=poe2`,
    `/api/trade/fetch/${B}?query=SID&realm=poe2`,
    '/api/trade/fetch/plainid1,plainid2?query=SID&realm=poe2',
  ])
  assert.ok(requests.every(r => r.referer === 'https://pathofexile2.com/trade/search/poe2/Standard/SID'))
  assert.equal(sent.filter(([c]) => c === 'trade:ping').length, 3)
  engine.stopAll()
})

test('teleport posts the token to the new site', async () => {
  requests.length = 0
  await engine.teleport('tok')
  assert.equal(requests[0].path, '/api/trade/whisper')
  assert.equal(requests[0].method, 'POST')
  assert.deepEqual(requests[0].body, { token: 'tok' })
  assert.equal(requests[0].referer, 'https://pathofexile2.com/trade')
})

test('teleport returns continue token on in-demand response and forwards it on the second click', async () => {
  const lines = []
  engine.setLog(line => lines.push(line))
  requests.length = 0
  try {
    respQueue.push({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ success: false, continue: 'cont-xyz' }) })
    const first = await engine.teleport('secret-tok-1')
    assert.deepEqual(first, { success: false, status: 200, continue: 'cont-xyz' })
    assert.deepEqual(requests[0].body, { token: 'secret-tok-1' })

    respQueue.push({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ success: true }) })
    const second = await engine.teleport('secret-tok-1', 'cont-xyz')
    assert.deepEqual(second, { success: true, status: 200 })
    assert.deepEqual(requests[1].body, { token: 'secret-tok-1', continue: 'cont-xyz' })
    assert.deepEqual(lines, [], 'normal 200 responses do not spam failure telemetry')
  } finally { respQueue.length = 0; engine.setLog(() => {}) }
})

test('failed teleports log status, server, cf-mitigated and structured error without leaking tokens', async () => {
  const lines = []
  engine.setLog(line => lines.push(line))
  try {
    respQueue.push({
      status: 503,
      headers: { Server: 'cloudflare', 'CF-Mitigated': 'challenge', 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: { code: 6, message: 'Failed to connect to game server' }, continue: 'secret-resp-cont' }),
    })
    const r503 = await engine.teleport('secret-hideout-token')
    assert.deepEqual(r503, { success: false, status: 503, continue: 'secret-resp-cont', message: 'Failed to connect to game server', errorCode: 6 })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], 'teleport http 503 server=cloudflare cf=challenge type=application/json code=6 msg=Failed to connect to game server')
    assert.ok(!lines[0].includes('secret-hideout-token') && !lines[0].includes('secret-resp-cont'), 'never log request or response tokens')

    lines.length = 0
    respQueue.push({ status: 404, headers: { server: 'nginx', 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 1, message: 'Resource not found; Item no longer available' } }) })
    const r404 = await engine.teleport('secret-hideout-token', 'secret-cont-token')
    assert.deepEqual(r404, { success: false, status: 404, message: 'Resource not found; Item no longer available', errorCode: 1 })
    assert.match(lines[0], /^teleport http 404 server=nginx cf=- type=application\/json code=1 msg=Resource not found/)
    assert.ok(!lines[0].includes('secret-hideout-token') && !lines[0].includes('secret-cont-token'))

    lines.length = 0
    respQueue.push({ status: 200, headers: { server: 'cloudflare', 'content-type': 'text/html' }, body: '<html>Just a moment...</html>' })
    const rHtml = await engine.teleport('secret-hideout-token')
    assert.deepEqual(rHtml, { success: false, status: 200, error: 'bad-response', message: 'Unexpected response (HTTP 200)' })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], 'teleport http 200 server=cloudflare cf=- type=text/html body=<html>Just a moment...</html>')

    lines.length = 0
    respQueue.push({ status: 429, headers: { server: 'cloudflare', 'content-type': 'application/json' }, body: '{"error":{"code":3,"message":"Rate limit exceeded"}}' })
    nextObserve = { penalty_remaining_s: 45 }
    await assert.rejects(() => engine.teleport('secret-hideout-token'), (err) => {
      assert.ok(err instanceof RateLimitError)
      assert.equal(err.retryAfter, 45)
      return true
    })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], 'teleport http 429 server=cloudflare cf=- type=application/json retry=45')

    lines.length = 0
    respQueue.push(() => { throw new Error('net::ERR_CONNECTION_RESET') })
    await assert.rejects(() => engine.teleport('secret-hideout-token'), /ERR_CONNECTION_RESET/)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^teleport error net::ERR_CONNECTION_RESET$/)
  } finally { respQueue.length = 0; nextObserve = null; engine.setLog(() => {}) }
})

// Drive, 2026-12-13: with the trade site refusing this session, five armed searches kept retrying their
// sockets against it. Without a session on the trade site nothing is sent: the row asks to reconnect.
test('without a session on the trade site no socket is opened: the search reports auth and is not retried', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  engine.setSink((channel, payload) => sent.push([channel, payload]))
  verdict = 'auth'
  const before = opened.length
  try {
    await engine.startSearch('h', 'Standard', 'SID')
    t.mock.timers.tick(120000)
    assert.equal(opened.length, before, 'no socket')
    assert.deepEqual(sent.filter(([c]) => c === 'trade:search-state').map(([, p]) => p.state), ['auth'])
    assert.equal(engine.activeCount(), 0)
  } finally { verdict = 'ok'; engine.stopAll() }
})

// Review, 2026-12-13: offline or rate limited is not signed out. The search waits and comes back by itself.
test('a trade site nobody can reach keeps the search: no socket, no reconnect prompt, another try a minute later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  engine.setSink((channel, payload) => sent.push([channel, payload]))
  verdict = 'unreachable'
  const before = opened.length
  try {
    await engine.startSearch('u', 'Standard', 'SID')
    assert.equal(opened.length, before, 'no socket while unreachable')
    assert.deepEqual(sent.filter(([c]) => c === 'trade:search-state').map(([, p]) => p.state), ['reconnecting'])
    assert.equal(engine.activeCount(), 1, 'still armed')
    t.mock.timers.tick(59000)
    assert.equal(opened.length, before, 'not before a minute')
    verdict = 'ok'
    t.mock.timers.tick(2000)
    await new Promise((r) => { setImmediate(r) })
    assert.equal(opened.length, before + 1, 'it tries again by itself')
  } finally { verdict = 'ok'; engine.stopAll() }
})

test('a handshake the site rate limits (429) is not a sign-out: the search waits five minutes, then tries again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  engine.setSink((channel, payload) => sent.push([channel, payload]))
  await engine.startSearch('r', 'Standard', 'SID')
  const ws = opened.at(-1)
  sent.length = 0
  ws.emit('unexpected-response', {}, { statusCode: 429 })   // the engine closes the socket itself
  const states = sent.filter(([c]) => c === 'trade:search-state').map(([, p]) => p.state)
  assert.ok(!states.includes('auth'), 'nobody is told to reconnect')
  assert.ok(states.includes('reconnecting'))
  assert.equal(engine.activeCount(), 1)
  t.mock.timers.tick(4 * 60 * 1000)
  await new Promise((r) => { setImmediate(r) })
  assert.equal(opened.at(-1), ws, 'not within five minutes: retrying only feeds a rate limit')
  t.mock.timers.tick(61 * 1000)
  await new Promise((r) => { setImmediate(r) })
  assert.notEqual(opened.at(-1), ws, 'then it tries again')
  engine.stopAll()
})

test('a socket the site refuses (401) tells the handoff, so the next search hands the session over again', async () => {
  engine.setSink(() => {})
  await engine.startSearch('f', 'Standard', 'SID')
  refusals.length = 0
  opened.at(-1).emit('unexpected-response', {}, { statusCode: 401 })
  assert.equal(refusals.length, 1)
  engine.stopAll()
})

// Final review pass, 2026-12-13: nothing is reserved for a request that will not be sent.
test('without a trade session a live ping reserves no fetch and a teleport reserves no whisper', async () => {
  const reserved = []
  const budget = require('../src/trade/budget.js')
  const acquire = budget.acquire
  budget.acquire = async (p) => { reserved.push(p) }
  engine.setSink(() => {})
  await engine.startSearch('b', 'Standard', 'SID')
  const ws = opened.at(-1)
  requests.length = 0
  verdict = 'auth'
  try {
    ws.emit('message', Buffer.from(JSON.stringify({ result: 'a.b.c', count: 1 })))
    await new Promise((r) => { setTimeout(r, 20) })
    assert.deepEqual(await engine.teleport('tok'), { success: false, status: 401 })
    assert.deepEqual(reserved, [])
    assert.deepEqual(requests, [])
  } finally { verdict = 'ok'; budget.acquire = acquire; engine.stopAll() }
})

test('live sockets enable OS TCP keepalive on open, never send ws.ping frames, and back off on immediate 1013 closes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lines = []
  engine.setLog((l) => lines.push(l))
  engine.setSink(() => {})
  try {
    await engine.startSearch('ka1', 'Standard', 'SID')
    const ws = opened.at(-1)
    ws.emit('open')
    assert.deepEqual(ws.keepAliveCalls, [[true, 30000]], 'OS TCP keepalive enabled at 30s')
    t.mock.timers.tick(95000)
    assert.equal(ws.pings, 0, 'never send RFC 6455 ws.ping frames to GGG (triggers close 1008)')
    assert.equal(ws.terminated, 0)
    engine.stopAll()

    // Immediate close code=1013 after open must NEVER flash 'live', and backs off (30s -> 60s + jitter)
    lines.length = 0
    const states = []
    engine.setSink((c, p) => { if (c === 'trade:search-state') states.push(p) })
    await engine.startSearch('c1013', 'Standard', 'SID')
    const s1 = opened.at(-1)
    s1.emit('open')
    s1.emit('close', 1013, Buffer.from('Try again later'))
    assert.ok(!states.some((p) => p.state === 'live' || p.state === 'error'), 'immediate 1013 close must transition directly to reconnecting without flashing live or error')
    assert.ok(lines.some((l) => l.includes('close code=1013') && l.includes('attempt=1') && l.includes('reason=Try again later')), lines.join(' | '))
    t.mock.timers.tick(35000)
    await new Promise((r) => { setImmediate(r) })
    const s2 = opened.at(-1)
    assert.notEqual(s2, s1)
    s2.emit('open')
    s2.emit('close', 1013)
    assert.ok(!states.some((p) => p.state === 'live'), 'second immediate 1013 close must never flash live state')
    assert.ok(lines.some((l) => l.includes('close code=1013') && l.includes('attempt=2')), 'attempts must not reset before server accepts subscription')
    t.mock.timers.tick(35000)
    await new Promise((r) => { setImmediate(r) })
    assert.equal(opened.at(-1), s2, 'second 1013 waits >= 60s, not 30s')
    t.mock.timers.tick(30000)
    await new Promise((r) => { setImmediate(r) })
    const s3 = opened.at(-1)
    assert.notEqual(s3, s2, 'reconnects after 60s+jitter backoff')
    s3.emit('open')
    s3.emit('message', Buffer.from(JSON.stringify({ auth: true })))
    assert.equal(states.filter((p) => p.state === 'live').length, 1, 'confirmed server frame emits live state once')
  } finally {
    engine.setLog(() => {})
    engine.stopAll()
  }
})

test('array msg.result fetches each JWT individually, retries transient 503 and 403 session refresh, and logs ping telemetry once per socket', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => { setImmediate(r) }) }
  const sent = []
  const lines = []
  engine.setSink((c, p) => sent.push([c, p]))
  engine.setLog((l) => lines.push(l))
  try {
    await engine.startSearch('arr', 'Standard', 'SECRET_SID')
    const ws = opened.at(-1)
    ws.emit('open')
    requests.length = 0
    refusals.length = 0
    respQueue.push(
      { status: 503, headers: { server: 'cloudflare' }, body: 'unavailable' },
      { status: 403, headers: { server: 'cloudflare' }, body: 'forbidden' },
      { status: 200, headers: {}, body: '' },
      { status: 200, headers: {}, body: '' },
    )
    ws.emit('message', Buffer.from(JSON.stringify({ result: ['jwt.one.sig', 'jwt.two.sig'] })))
    await flush()
    t.mock.timers.tick(1500)
    await flush()
    assert.deepEqual(requests.map((r) => r.path), [
      '/api/trade/fetch/jwt.one.sig?query=SECRET_SID&realm=poe2',
      '/api/trade/fetch/jwt.one.sig?query=SECRET_SID&realm=poe2',
      '/api/trade/fetch/jwt.one.sig?query=SECRET_SID&realm=poe2',
      '/api/trade/fetch/jwt.two.sig?query=SECRET_SID&realm=poe2',
    ])
    assert.equal(refusals.length, 1, '403 after 503 still triggers session refresh independently')
    assert.equal(sent.filter(([c]) => c === 'trade:ping').length, 2, 'both pings delivered after retries')
    assert.ok(lines.some((l) => l.startsWith('ping http 503 ')), lines.join(' | '))
    assert.ok(lines.some((l) => l.startsWith('ping http 403 ')), lines.join(' | '))
    assert.equal(lines.filter((l) => l === 'ping ok n=1 raw=1').length, 1, 'ping ok logged once per socket, not per ping')
    assert.ok(!lines.some((l) => l.includes('SECRET_SID') || l.includes('jwt.one')), 'no search id or token in telemetry')

    // Unknown WS messages are also logged at most once per socket
    ws.emit('message', Buffer.from(JSON.stringify({ custom: 1 })))
    ws.emit('message', Buffer.from(JSON.stringify({ custom: 2 })))
    assert.equal(lines.filter((l) => l === 'ws-msg keys=custom').length, 1)
  } finally {
    respQueue.length = 0
    engine.setLog(() => {})
    engine.stopAll()
  }
})

test('multi-chunk pings pause on 429 (awaiting observe), retry queued pings after budget wait, and serve searches fairly round-robin', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => { setImmediate(r) }) }
  const sent = []
  const lines = []
  const budget = require('../src/trade/budget.js')
  const origObserve = budget.observe
  const origAcquire = budget.acquire
  let observedDone = false
  engine.setSink((c, p) => sent.push([c, p]))
  engine.setLog((l) => lines.push(l))
  try {
    await engine.startSearch('noisy', 'Standard', 'NOISY_SID')
    const wsNoisy = opened.at(-1)
    wsNoisy.emit('open')
    await engine.startSearch('rare', 'Standard', 'RARE_SID')
    const wsRare = opened.at(-1)
    wsRare.emit('open')

    // 1. HTTP 429 on chunk 1 awaits observe and pauses remaining chunks until penalty expires
    requests.length = 0
    budget.observe = async () => { await new Promise((r) => { setImmediate(r) }); observedDone = true; return { penalty_remaining_s: 10 } }
    respQueue.push({ status: 429, headers: { server: 'cloudflare' }, body: '' })
    wsNoisy.emit('message', Buffer.from(JSON.stringify({ result: ['a.b.c', 'd.e.f'] })))
    await flush()
    assert.equal(observedDone, true, '429 awaits budget.observe')
    assert.equal(requests.length, 1, '429 pauses remaining chunks in batch')
    engine.stopAll()

    // 2. Fair round-robin + retry after RateLimitError: noisy search flooding pings never starves or drops rare search
    await engine.startSearch('noisy', 'Standard', 'NOISY_SID')
    const wN = opened.at(-1)
    wN.emit('open')
    await engine.startSearch('rare', 'Standard', 'RARE_SID')
    const wR = opened.at(-1)
    wR.emit('open')

    let acquires = 0
    let blockAcquire = true
    budget.observe = origObserve
    budget.acquire = async () => {
      acquires++
      if (blockAcquire) throw new RateLimitError(2)
    }
    requests.length = 0
    lines.length = 0
    // Noisy floods 10 chunks; rare gets 1 crucial ping while budget is temporarily full
    wN.emit('message', Buffer.from(JSON.stringify({ result: Array.from({ length: 10 }, (_, i) => `noisy.${i}.jwt`) })))
    wR.emit('message', Buffer.from(JSON.stringify({ result: ['rare.one.jwt'] })))
    await flush()
    assert.equal(acquires, 1, 'single rate-limited acquire pauses drainer instead of dropping all queued pings')
    assert.equal(requests.length, 0)
    assert.equal(lines.filter((l) => l.startsWith('ping budget')).length, 1, 'budget telemetry throttled')

    // Budget reopens after 2s -> drainer wakes up and serves noisy (newest bounded) AND rare fairly in round-robin
    blockAcquire = false
    t.mock.timers.tick(2000)
    await flush()
    const paths = requests.map((r) => r.path)
    assert.ok(paths.includes('/api/trade/fetch/rare.one.jwt?query=RARE_SID&realm=poe2'), `rare ping must be delivered, got: ${paths.join(', ')}`)
    assert.ok(paths.indexOf('/api/trade/fetch/rare.one.jwt?query=RARE_SID&realm=poe2') <= 1, `rare ping served within first 2 slots (round-robin), got index ${paths.indexOf('/api/trade/fetch/rare.one.jwt?query=RARE_SID&realm=poe2')}`)
    assert.ok(paths.filter((p) => p.includes('NOISY_SID')).length <= 6, 'noisy search queue bounded to 6 chunks')
  } finally {
    budget.observe = origObserve
    budget.acquire = origAcquire
    respQueue.length = 0
    engine.setLog(() => {})
    engine.stopAll()
  }
})

test('fetch 403 signs out only when handoff confirms auth, not unreachable, and stale sockets never clobber restarted searches', async () => {
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => { setImmediate(r) }) }
  const sent = []
  engine.setSink((c, p) => sent.push([c, p]))
  try {
    // 1. 403 + handoff returns 'auth' -> search transitions to auth, leaves live count, terminates socket
    await engine.startSearch('f403a', 'Standard', 'SID')
    const ws1 = opened.at(-1)
    ws1.emit('open')
    sent.length = 0
    refusals.length = 0
    respQueue.push(() => { verdict = 'auth'; return { status: 403, headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' }, body: '' } })
    ws1.emit('message', Buffer.from(JSON.stringify({ result: 'tok.one.sig' })))
    await flush()
    assert.equal(engine.activeCount(), 0, 'rejected search leaves active count')
    assert.equal(ws1.terminated, 1, 'open socket is closed on fetch auth rejection')
    assert.ok(sent.some(([c, p]) => c === 'trade:search-state' && p.itemId === 'f403a' && p.state === 'auth'))
    assert.equal(refusals.length, 1)

    // 2. 403 + handoff returns 'unreachable' -> socket stays active, not falsely signed out
    verdict = 'ok'
    await engine.startSearch('f403u', 'Standard', 'SID')
    const ws2 = opened.at(-1)
    ws2.emit('open')
    sent.length = 0
    respQueue.push(() => { verdict = 'unreachable'; return { status: 403, headers: { server: 'cloudflare' }, body: '' } })
    ws2.emit('message', Buffer.from(JSON.stringify({ result: 'tok.two.sig' })))
    await flush()
    assert.equal(engine.activeCount(), 1, 'unreachable handoff does not drop active search')
    assert.equal(ws2.terminated, 0, 'socket stays open on transient unreachable handoff')
    assert.ok(!sent.some(([c, p]) => c === 'trade:search-state' && p.state === 'auth'))

    // 3. Second 403 after auth retry does not call tradeSessionRefused again or falsely kill socket
    verdict = 'ok'
    refusals.length = 0
    respQueue.push(
      { status: 403, headers: {}, body: '' },
      { status: 403, headers: {}, body: '' },
    )
    ws2.emit('message', Buffer.from(JSON.stringify({ result: 'tok.three.sig' })))
    await flush()
    assert.equal(refusals.length, 1, 'second 403 does not re-refuse session')
    assert.equal(engine.activeCount(), 1, 'retry 403 after ok handoff does not falsely sign out')
    engine.stopAll()

    // 4. Stale message on closing socket and stale in-flight fetch never clobber a restarted search
    verdict = 'ok'
    await engine.startSearch('swap', 'Standard', 'OLD_SID')
    const oldWs = opened.at(-1)
    oldWs.emit('open')
    /** @type {(v: any) => void} */
    let resolveInFlight = () => {}
    respQueue.push(() => new Promise((r) => { resolveInFlight = r }))
    requests.length = 0
    oldWs.emit('message', Buffer.from(JSON.stringify({ result: 'old.inflight.jwt' })))
    await flush()
    assert.equal(requests.length, 1)

    // Stop OLD and immediately start NEW under the same itemId
    engine.stopSearch('swap')
    await engine.startSearch('swap', 'Standard', 'NEW_SID')
    const newWs = opened.at(-1)
    newWs.emit('open')
    sent.length = 0

    // Late message on closing oldWs must be ignored (not fetched under NEW_SID)
    oldWs.emit('message', Buffer.from(JSON.stringify({ result: 'late.closing.jwt' })))
    await flush()
    assert.equal(requests.length, 1, 'late message on closing socket is ignored')

    // In-flight fetch from OLD resolving 200 must not emit pings or touch NEW
    resolveInFlight({ status: 200, headers: {}, body: '' })
    await flush()
    assert.equal(sent.filter(([c]) => c === 'trade:ping').length, 0, 'stale fetch never emits pings after stop/restart')
    assert.equal(engine.activeCount(), 1)
  } finally {
    verdict = 'ok'
    respQueue.length = 0
    engine.stopAll()
  }
})
