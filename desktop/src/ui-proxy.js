// The local UI server's /api and /callback proxy to the local backend.
// Enforces the desktop contract (localBackendTarget) at the module boundary and guards every
// error/close path so killing the backend mid-stream (e.g. during update install or quit) never
// calls res.writeHead(502) after headers already went out (ERR_HTTP_HEADERS_SENT).
'use strict'
const { localBackendTarget } = require('./local-backend.js')

function endProxyError(res, message) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (!res.destroyed) res.destroy()
    return
  }
  res.writeHead(502, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ detail: message }))
}

function proxyToBackend(httpMod, backendUrl, req, res, pathWithQuery) {
  const target = localBackendTarget(backendUrl)
  if (!target) {
    endProxyError(res, 'not the local backend')
    return null
  }
  const opts = {
    hostname: target.hostname,
    port: target.port || 80,
    path: pathWithQuery,
    method: req.method,
    headers: { ...req.headers, host: target.host },
  }
  const p = httpMod.request(opts, (r) => {
    if (res.destroyed || res.headersSent || res.writableEnded) {
      r.destroy()
      p.destroy()
      return
    }
    r.on('error', () => { if (!res.destroyed) res.destroy() })
    res.writeHead(r.statusCode, r.headers)
    r.pipe(res)   // streams SSE chunk-by-chunk
  })
  p.on('error', (e) => { endProxyError(res, `backend unreachable: ${e?.message || String(e)}`) })
  req.on('error', () => { p.destroy() })
  res.on('close', () => { if (!res.writableEnded) p.destroy() })
  req.pipe(p)
  return p
}

module.exports = { proxyToBackend }
