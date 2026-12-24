import { relativeTime } from '../lib/sales.js'

export function CurrencyTabChip({ notice }) {
  if (!notice || notice.kind !== 'chip') return null
  const age = relativeTime(notice.at)
  return (
    <span className="ws-chip" title={`Synced from public Currency tab "${notice.name}"`}>
      <i className={`dot ${notice.stale ? 'stale' : 'ok'}`} aria-hidden="true" />
      {notice.name} · {age}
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
