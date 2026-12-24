import { useState } from 'react'
import { api, fmt } from '../lib/api.js'
import { ignoredError } from '../lib/ignoredError.js'
import { connectBridge, connectSession } from '../lib/session.js'
import { useStatus } from '../lib/statusStore.js'
import { clearMerchantShopCache } from '../lib/merchantCache.js'
import { withRetry } from '../lib/retry.js'

const ago = (t) => t ? fmt.age(Date.now() / 1000 - t) + ' ago' : '–'

// A pasted cookie is mirrored into the app's own session (the embedded Trade site). A mirror that fails is
// retried in the background, a few times, while that cookie is still the one in use: a newer paste, the
// in-app login or a disconnect replaces it (`mirrorFor`) and ends the retries.
let mirrorFor = ''
const mirrorCookie = async (raw) => {
  const r = await window.poe2desktop.setCookie(raw)
  if (r?.ok === false) throw new Error(r.message || 'cookie not set')
}
const retryMirror = (raw) => {
  setTimeout(() => {
    withRetry(async () => { if (mirrorFor === raw) await mirrorCookie(raw) }, { delays: [4000, 15000], onFail: () => ignoredError('mirror login cookie') })
      .catch(() => ignoredError('mirror login cookie'))
  }, 1000)
}

export default function AccountsPanel({ onChange }) {
  // Session + OAuth state ride the app-level status poll (no second poller); `load` = refresh it.
  const sess = useStatus(s => s.status?.session ?? null)
  const oa = useStatus(s => s.status?.oauth ?? null)
  const load = useStatus(s => s.refresh)
  const [cookie, setCookie] = useState('')
  const [msg, setMsg] = useState(() => {
    const q = new URLSearchParams(window.location.search)
    if (q.get('oauth') === 'ok') return { ok: true, text: 'Logged in with Path of Exile.' }
    if (q.get('oauth') === 'error') return { ok: false, text: `Login failed: ${q.get('msg')}` }
    return null
  })
  const [busy, setBusy] = useState(false)
  const host = window.location.origin

  const desktop = connectBridge() === 'desktop'   // live order book is a desktop-app feature
  const bridgeConnect = async () => {
    setBusy(true); setMsg(null)
    mirrorFor = ''
    const r = await connectSession()
    setMsg({ ok: r.ok !== false, text: r.message })
    if (r.ok) { clearMerchantShopCache(); await load(); onChange?.() }
    setBusy(false)
  }

  const connect = async () => {
    setBusy(true); setMsg(null)
    const raw = cookie.trim()
    try {
      const r = await api.connectSession(raw)
      // Desktop: also mirror the cookie into the Electron session so the embedded
      // Trade site is logged in (paste otherwise only reaches the backend).
      if (window.poe2desktop?.setCookie) {
        mirrorFor = raw
        try { await mirrorCookie(raw) } catch { ignoredError('mirror login cookie'); retryMirror(raw) }
      }
      clearMerchantShopCache()
      setMsg({ ok: true, text: r.message }); setCookie(''); await load(); onChange?.()
    }
    catch (e) { setMsg({ ok: false, text: String(e.message || e) }) }
    setBusy(false)
  }
  const login = async () => {
    setMsg(null)
    try { const r = await api.oauthStart(); window.location.href = r.url }
    catch (e) { setMsg({ ok: false, text: String(e.message || e) }) }
  }

  return (
    <>
      <h2>Account</h2>
      {sess?.connected ? (
        <p className="notice">Connected{sess.label ? ` · ${sess.label}` : ''} · set {ago(sess.set_at)} · last successful fetch {ago(sess.last_ok)}.
          {' '}{sess.source !== 'env' && <button type="button" className="btn small" onClick={async () => { mirrorFor = ''; await api.disconnectSession(); await window.poe2desktop?.disconnectSession?.().catch(() => ignoredError('disconnect trade session')); clearMerchantShopCache(); await load(); onChange?.() }}>Disconnect</button>}
        </p>
      ) : desktop ? (
        <>
          {/* Owner, 2026-10-08: one Connect, the in-app login; the browser-and-paste steps are a fallback. */}
          <div className="row" style={{ margin: '10px 0' }}>
            <button type="button" className="btn primary" disabled={busy} onClick={bridgeConnect}>{busy ? 'Connecting…' : 'Connect'}</button>
            <span className="hint">Signs you in to pathofexile.com in a window of this app.</span>
          </div>
          <details className="adv">
            <summary>Other ways to connect</summary>
            <ol className="hint" style={{ margin: '10px 0', lineHeight: 1.7 }}>
              <li><button type="button" className="btn small" onClick={() => window.poe2desktop?.openLogin?.()}>Open pathofexile.com login in your browser ↗</button>
                {' '}— if the in-app window gets stuck on Cloudflare or Steam.</li>
              <li>Press <b>F12 → Application → Cookies → <code>POESESSID</code></b> and copy its value.</li>
              <li>Paste it here:
                <div className="row" style={{ marginTop: 6 }}>
                  <input className="btn" type="password" placeholder="POESESSID" value={cookie} onChange={e => setCookie(e.target.value)} style={{ width: 300 }} autoComplete="off" />
                  <button type="button" className="btn" disabled={!cookie || busy} onClick={connect}>{busy ? 'Verifying…' : 'Use this cookie'}</button>
                </div>
              </li>
            </ol>
          </details>
          <p className="hint">The session is stored encrypted under <code>data/</code> and only ever sent to pathofexile.com.
            Logging out of the website ends it — connect again afterwards.</p>
        </>
      ) : (
        // Web build: the live order book needs the desktop app's native login — don't
        // advertise the browser-extension flow here. Point at the download instead.
        <p className="hint">Live searches and the sales ledger run in the <b>desktop app</b>, which signs in to pathofexile.com for you —
          grab it from the <b>Download</b> button in the top bar. This website is a preview that uses hourly market data.</p>
      )}

      {oa?.configured && <>
        <h2 style={{ marginTop: 24 }}>Path of Exile account (OAuth, optional)</h2>
        {oa.logged_in ? (
          <p className="hint">Logged in as <b>{oa.username}</b> · access token renews {ago(oa.expires_at).replace(' ago', '')} from now.</p>
        ) : (
          <p className="hint">Client <code>{oa.client_id}</code> ({oa.client_type}), redirect <code>{oa.redirect_uri}</code>.</p>
        )}
        <div className="row">
          {!oa.logged_in && <button type="button" className="btn primary" onClick={login}>Log in with Path of Exile</button>}
          {oa.logged_in && <button type="button" className="btn" onClick={async () => { await api.oauthLogout(); clearMerchantShopCache(); await load(); onChange?.() }}>Log out</button>}
        </div>
        {!oa.logged_in && (
          <p className="hint">The button works when the dashboard is open at <code>{oa.redirect_uri.replace(/\/callback$/, '')}</code> (same machine or SSH tunnel);
            from another PC run <code>python tools/connect.py --server {host} oauth</code> instead.</p>
        )}
      </>}
      {msg && <p className={`notice ${msg.ok ? '' : 'error'}`}>{msg.text}</p>}
    </>
  )
}
