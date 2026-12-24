import { useEffect, useRef, useState } from 'react'
import { addCustomTab, canManageTabs, cleanCustomTabs, removeCustomTab } from '../lib/currencyTab.js'
import { relativeTime } from '../lib/sales.js'

export function CurrencyTabChip({
  notice,
  status = 'idle',
  desktop = false,
  connected = false,
  customTabs = [],
  onChangeTabs,
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const wrapRef = useRef(null)
  const inputRef = useRef(null)
  const clean = cleanCustomTabs(customTabs)
  const hasChip = notice?.kind === 'chip'
  const show = canManageTabs({ desktop, connected, notice, status, customTabs: clean })
  const isOpen = open && show

  const close = () => { setOpen(false); setDraft('') }

  useEffect(() => {
    if (!isOpen) return
    inputRef.current?.focus()
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) { setOpen(false); setDraft('') }
    }
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); setDraft('') } }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [isOpen])

  if (!show) return null

  const trimmed = draft.trim()
  const isDup = Boolean(trimmed) && clean.some((t) => t.toLowerCase() === trimmed.toLowerCase())

  const submit = () => {
    if (!trimmed || isDup) return
    const next = addCustomTab(clean, trimmed)
    if (next.length !== clean.length) onChangeTabs?.(next)
    setDraft('')
  }

  const remove = (name) => {
    const next = removeCustomTab(clean, name)
    if (next.length !== clean.length) onChangeTabs?.(next)
  }

  const syncedTabs = hasChip ? (notice.tabs || [notice.name]) : []
  const chipTitle = hasChip
    ? `Synced from: ${syncedTabs.join(', ')} — click to manage tracked tabs`
    : 'Configure extra public stash tabs to auto-sync'

  return (
    <span className="stash-tabs-wrap" ref={wrapRef}>
      <button
        type="button"
        className="ws-chip find"
        title={chipTitle}
        aria-expanded={isOpen}
        onClick={() => (isOpen ? close() : setOpen(true))}
      >
        {hasChip ? (
          <>
            <i className={`dot ${notice.stale ? 'stale' : 'ok'}`} aria-hidden="true" />
            {notice.label} · {relativeTime(notice.at)}
          </>
        ) : (
          clean.length > 0 ? `Tracked tabs · ${clean.length}` : 'Tracked tabs'
        )}
      </button>
      {isOpen && (
        <div className="stash-tabs-pop" role="dialog" aria-label="Tracked stash tabs">
          <p className="hint stash-tabs-note">
            Currency and league specialty tabs sync automatically.
          </p>
          {syncedTabs.length > 0 && (
            <div className="stash-tabs-synced">
              <span className="muted">Synced:</span> {syncedTabs.join(', ')}
            </div>
          )}
          <div className="stash-tabs-label">Extra public tab names</div>
          {clean.length > 0 && (
            <div className="stash-tabs-list">
              {clean.map((name) => (
                <span key={name} className="ws-chip stash-tab-pill">
                  <span className="stash-tab-name" title={name}>{name}</span>
                  <button
                    type="button"
                    className="stash-tab-rm"
                    aria-label={`Remove ${name}`}
                    title={`Remove ${name}`}
                    onClick={() => remove(name)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="stash-tabs-add">
            <input
              ref={inputRef}
              type="text"
              value={draft}
              placeholder="Add tab name…"
              aria-label="Custom stash tab name"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit() } }}
            />
            <button type="button" className="btn small" disabled={!trimmed || isDup} onClick={submit}>Add</button>
          </div>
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
