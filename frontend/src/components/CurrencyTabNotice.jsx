import { useEffect, useId, useRef, useState } from 'react'
import { relativeTime } from '../lib/sales.js'

export function CurrencyTabChip({ notice }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef(null)
  const btnRef = useRef(null)
  const popId = useId()
  const hasChip = notice?.kind === 'chip'
  if (!hasChip && open) setOpen(false)
  const isOpen = open && hasChip

  useEffect(() => {
    if (!isOpen) return
    const dismissIfOutside = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false)
        btnRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', dismissIfOutside)
    document.addEventListener('focusin', dismissIfOutside)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', dismissIfOutside)
      document.removeEventListener('focusin', dismissIfOutside)
      window.removeEventListener('keydown', onKey)
    }
  }, [isOpen])

  if (!hasChip) return null

  const rawTabs = Array.isArray(notice.tabs) && notice.tabs.length ? notice.tabs : [notice.name]
  const syncedTabs = rawTabs.length > 1
    ? [rawTabs[0], ...rawTabs.slice(1).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))]
    : rawTabs
  const chipTitle = `Synced from: ${syncedTabs.join(', ')}`

  return (
    <span className="stash-tabs-wrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="ws-chip stash-tabs-btn"
        title={chipTitle}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? popId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <i className={`dot ${notice.stale ? 'stale' : 'ok'}`} aria-hidden="true" />
        {notice.label} · {relativeTime(notice.at)}
        <svg className="stash-chev" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" />
        </svg>
      </button>
      {isOpen && (
        <div id={popId} className="stash-tabs-pop" role="dialog" aria-label="Synced stash tabs">
          <div className="stash-tabs-head">Synced tabs ({syncedTabs.length})</div>
          <div className="stash-tabs-list">
            {syncedTabs.map((name) => (
              <span key={name} className="stash-tab-pill">
                <span className="stash-tab-name" title={name}>{name}</span>
              </span>
            ))}
          </div>
          <p className="stash-tabs-note">
            Syncs unpriced Currency Exchange items from public tabs. Make a tab private or set a tab price in-game to exclude it.
          </p>
        </div>
      )}
    </span>
  )
}

export function CurrencyTabStrip({ notice, busy, onConnect, onDiscover, onDismiss }) {
  if (!notice || notice.kind !== 'strip') return null
  return (
    <div className={`notice merchant-alert${notice.error ? ' error' : ''}`} role="status">
      <span className="merchant-alert-copy">{notice.text}</span>
      <span className="merchant-alert-actions">
        {notice.action === 'connect' && (
          <button type="button" className="btn primary small" disabled={busy} onClick={onConnect}>
            {notice.actionLabel}
          </button>
        )}
        {notice.action === 'discover' && (
          <button type="button" className="btn small" disabled={busy} onClick={onDiscover}>
            {notice.actionLabel}
          </button>
        )}
        {notice.busy && <span className="muted">Checking…</span>}
        {notice.dismissible && (
          <button type="button" className="cap-x" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>×</button>
        )}
      </span>
    </div>
  )
}
