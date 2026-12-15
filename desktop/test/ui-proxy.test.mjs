// desktop/src/ui-proxy.js: local UI server -> local backend HTTP/SSE proxy.
// Covers the 2026-12-15 Windows update crash where stopBackend() killed the backend mid-stream
// and p.on('error') called res.writeHead(502) after headers had already been sent (ERR_HTTP_HEADERS_SENT).
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { proxyToBackend } = require('../src/ui-proxy.js')

const mainSrc = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = /** @type {import('node:net').AddressInfo} */ (server.address())
      resolve(addr.port)
    })
  })
}

test('proxies a normal JSON response and returns 502 JSON when backend is unreachable before headers', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: req.url, host: req.headers.host }))
  })
  const upPort = await listen(upstream)
  const backendUrl = `http://127.0.0.1:${upPort}`

  const proxy = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    proxyToBackend(http, backendUrl, req, res, u.pathname + u.search)
  })
  const proxyPort = await listen(proxy)

  try {
    const ok = await fetch(`http://127.0.0.1:${proxyPort}/api/status?x=1`)
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true, url: '/api/status?x=1', host: `127.0.0.1:${upPort}` })

    await new Promise((r) => { upstream.close(() => { r(undefined) }) })
    const down = await fetch(`http://127.0.0.1:${proxyPort}/api/status`)
    assert.equal(down.status, 502)
    const body = await down.json()
    assert.match(body.detail, /backend unreachable/)
  } finally {
    upstream.close()
    proxy.close()
  }
})

test('rejects a non-local backend URL at the proxy boundary with 502 without issuing an upstream request', async () => {
  let called = false
  const fakeHttp = { request() { called = true; return new PassThrough() } }
  const proxy = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    proxyToBackend(fakeHttp, 'https://example.com', req, res, u.pathname + u.search)
  })
  const proxyPort = await listen(proxy)

  try {
    const r = await fetch(`http://127.0.0.1:${proxyPort}/api/status`)
    assert.equal(r.status, 502)
    assert.deepEqual(await r.json(), { detail: 'not the local backend' })
    assert.equal(called, false)
  } finally {
    proxy.close()
  }
})

test('upstream killed after SSE headers are sent never throws ERR_HTTP_HEADERS_SENT', async () => {
  /** @type {import('node:net').Socket | null} */
  let upstreamSocket = null
  const upstream = http.createServer((_req, res) => {
    upstreamSocket = res.socket
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.write('data: hello\n\n')
  })
  const upPort = await listen(upstream)
  const backendUrl = `http://127.0.0.1:${upPort}`

  const uncaught = []
  const onUncaught = (e) => uncaught.push(e)
  process.on('uncaughtException', onUncaught)

  const proxy = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    proxyToBackend(http, backendUrl, req, res, u.pathname + u.search)
  })
  const proxyPort = await listen(proxy)

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/api/events`)
    assert.equal(res.status, 200)
    assert.ok(res.body)
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.match(new TextDecoder().decode(first.value), /data: hello/)

    // Abruptly sever the upstream socket (what taskkill /T /F does during update install).
    assert.ok(upstreamSocket)
    upstreamSocket.destroy()
    const streamError = await (async () => {
      try {
        while (!(await reader.read()).done) { /* drain until closed/aborted */ }
        return null
      } catch (e) {
        return e
      }
    })()
    await new Promise((r) => { setTimeout(() => { r(undefined) }, 30) })
    assert.ok(streamError === null || streamError instanceof Error)
    assert.deepEqual(uncaught, [], 'killing backend mid-stream must never throw uncaught ERR_HTTP_HEADERS_SENT')
  } finally {
    process.off('uncaughtException', onUncaught)
    upstream.close()
    proxy.close()
  }
})

test('upstream request error after headersSent destroys response cleanly without calling writeHead again', async () => {
  let writeHeadCalls = 0
  let destroyed = false
  const fakeReq = new PassThrough()
  const fakeRes = Object.assign(new PassThrough(), {
    headersSent: false,
    writeHead() {
      writeHeadCalls += 1
      if (this.headersSent) throw Object.assign(new Error('Cannot write headers after they are sent'), { code: 'ERR_HTTP_HEADERS_SENT' })
      this.headersSent = true
    },
    destroy() {
      destroyed = true
      return PassThrough.prototype.destroy.call(this)
    },
  })

  const upstreamReq = new PassThrough()
  const upstreamRes = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-type': 'text/event-stream' } })
  const fakeHttp = {
    request(_opts, cb) {
      queueMicrotask(() => {
        cb(upstreamRes)
        // Simulate late socket error on both the client request and incoming response after headers went out.
        upstreamReq.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
        upstreamRes.emit('error', Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
      })
      return upstreamReq
    },
  }

  proxyToBackend(fakeHttp, 'http://127.0.0.1:8210', fakeReq, fakeRes, '/api/stream')
  await new Promise((r) => { setTimeout(() => { r(undefined) }, 20) })
  assert.equal(writeHeadCalls, 1)
  assert.equal(destroyed, true)
})

test('client disconnect mid-stream destroys upstream request without throwing', () => {
  let upstreamDestroyed = false
  const fakeReq = new PassThrough()
  const fakeRes = Object.assign(new EventEmitter(), {
    headersSent: true,
    writableEnded: false,
    destroyed: false,
    writeHead() { throw new Error('must not writeHead after close') },
    end() {},
    destroy() { this.destroyed = true; return this },
  })
  const upstreamReq = new PassThrough()
  upstreamReq.destroy = () => {
    upstreamDestroyed = true
    upstreamReq.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
    return upstreamReq
  }
  const fakeHttp = { request: () => upstreamReq }

  proxyToBackend(fakeHttp, 'http://127.0.0.1:8210', fakeReq, fakeRes, '/api/stream')
  fakeRes.destroyed = true
  fakeRes.emit('close')
  assert.equal(upstreamDestroyed, true)
})

test('main.js delegates /api/ proxying to ui-proxy.js with no unguarded error writeHead', () => {
  assert.ok(mainSrc.includes("require('./ui-proxy.js')"))
  assert.ok(mainSrc.includes('proxyToBackend('))
  assert.doesNotMatch(mainSrc, /p\.on\('error',\s*e\s*=>\s*\{\s*res\.writeHead\(502/)
})
