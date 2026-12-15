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
  constructor(url, opts) { super(); this.url = url; this.opts = opts; opened.push(this) }
  terminate() { this.emit('close', 1006) }
  close() { this.emit('close', 1000) }
}
stub('ws', FakeSocket)
const requests = []
const ensured = []
let verdict = 'ok'
const refusals = []
let nextResp = null
stub('../src/trade/proxy.js', {
  poeRequest: async (r) => {
    requests.push(r)
    if (nextResp) { const out = nextResp; nextResp = null; return typeof out === 'function' ? out(r) : out }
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
    nextResp = { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ success: false, continue: 'cont-xyz' }) }
    const first = await engine.teleport('secret-tok-1')
    assert.deepEqual(first, { success: false, status: 200, continue: 'cont-xyz' })
    assert.deepEqual(requests[0].body, { token: 'secret-tok-1' })

    nextResp = { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ success: true }) }
    const second = await engine.teleport('secret-tok-1', 'cont-xyz')
    assert.deepEqual(second, { success: true, status: 200 })
    assert.deepEqual(requests[1].body, { token: 'secret-tok-1', continue: 'cont-xyz' })
    assert.deepEqual(lines, [], 'normal 200 responses do not spam failure telemetry')
  } finally { nextResp = null; engine.setLog(() => {}) }
})

test('failed teleports log status, server, cf-mitigated and structured error without leaking tokens', async () => {
  const lines = []
  engine.setLog(line => lines.push(line))
  try {
    nextResp = {
      status: 503,
      headers: { Server: 'cloudflare', 'CF-Mitigated': 'challenge', 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: { code: 6, message: 'Failed to connect to game server' }, continue: 'secret-resp-cont' }),
    }
    const r503 = await engine.teleport('secret-hideout-token')
    assert.deepEqual(r503, { success: false, status: 503, continue: 'secret-resp-cont', message: 'Failed to connect to game server', errorCode: 6 })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], 'teleport http 503 server=cloudflare cf=challenge type=application/json code=6 msg=Failed to connect to game server')
    assert.ok(!lines[0].includes('secret-hideout-token') && !lines[0].includes('secret-resp-cont'), 'never log request or response tokens')

    lines.length = 0
    nextResp = { status: 404, headers: { server: 'nginx', 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 1, message: 'Resource not found; Item no longer available' } }) }
    const r404 = await engine.teleport('secret-hideout-token', 'secret-cont-token')
    assert.deepEqual(r404, { success: false, status: 404, message: 'Resource not found; Item no longer available', errorCode: 1 })
    assert.match(lines[0], /^teleport http 404 server=nginx cf=- type=application\/json code=1 msg=Resource not found/)
    assert.ok(!lines[0].includes('secret-hideout-token') && !lines[0].includes('secret-cont-token'))

    lines.length = 0
    nextResp = { status: 200, headers: { server: 'cloudflare', 'content-type': 'text/html' }, body: '<html>Just a moment...</html>' }
    const rHtml = await engine.teleport('secret-hideout-token')
    assert.deepEqual(rHtml, { success: false, status: 200, error: 'bad-response', message: 'Unexpected response (HTTP 200)' })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], 'teleport http 200 server=cloudflare cf=- type=text/html body=<html>Just a moment...</html>')

    lines.length = 0
    nextResp = { status: 429, headers: { server: 'cloudflare', 'content-type': 'application/json' }, body: '{"error":{"code":3,"message":"Rate limit exceeded"}}' }
    nextObserve = { penalty_remaining_s: 45 }
    await assert.rejects(() => engine.teleport('secret-hideout-token'), (err) => {
      assert.ok(err instanceof RateLimitError)
      assert.equal(err.retryAfter, 45)
      return true
    })
    assert.equal(lines.length, 1)
    assert.equal(lines[0], 'teleport http 429 server=cloudflare cf=- type=application/json retry=45')

    lines.length = 0
    nextResp = () => { throw new Error('net::ERR_CONNECTION_RESET') }
    await assert.rejects(() => engine.teleport('secret-hideout-token'), /ERR_CONNECTION_RESET/)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^teleport error net::ERR_CONNECTION_RESET$/)
  } finally { nextResp = null; nextObserve = null; engine.setLog(() => {}) }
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
