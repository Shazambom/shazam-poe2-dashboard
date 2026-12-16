import { useEffect, useState } from 'react'
import SubTabs from './SubTabs.jsx'
import { subsOf } from '../lib/dests.js'
import { nav } from '../lib/nav.js'
import WorkspaceView from './WorkspaceView.jsx'
import LiveView from './LiveView.jsx'
import RegexView from './RegexView.jsx'
import ModsView from './ModsView.jsx'

// The Trading tab: Workspace (file tree of searches + the embedded trade site), Live (pings +
// one-click travel-to-hideout), Regex (the in-game search-string builder) and Mods (the modifier pool viewer).
// The Stash is its own tab (owner, 2026-10-08). The trade site lives INSIDE the workspace — no separate Browse tab.
const SUBS = subsOf('Trading')

export default function TradingView({ league, initialSub = null, visible = true }) {
  // Pure read during render so a discarded Suspense/concurrent retry never clears pendingTrading
  // before commit; subscribe first in useEffect, then consume pendingTrading only once committed.
  const [sub, setSub] = useState(() => nav.peekPendingTrading() || initialSub || 'workspace')
  useEffect(() => {
    let live = true
    const off = nav.on(e => {
      if (e.type === 'openTrading' && e.sub) {
        live = false
        nav.consumePendingTrading()
        setSub(e.sub)
      }
    })
    queueMicrotask(() => {
      if (!live) return
      const pending = nav.consumePendingTrading()
      if (pending) setSub(pending)
    })
    return () => { live = false; off() }
  }, [])
  useEffect(() => { if (visible) return nav.reportSub('Trading', sub) }, [visible, sub])

  return (
    <div className="trading" style={visible ? undefined : { display: 'none' }}>
      {visible && <SubTabs subs={SUBS} value={sub} onChange={setSub} layoutId="subtab-underline-trading" />}
      {/* Keep Workspace mounted (its <webview> pool is costly to recreate); just hide it. */}
      <div style={{ display: visible && sub === 'workspace' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
        <WorkspaceView league={league} visible={visible && sub === 'workspace'} />
      </div>
      {visible && sub === 'regex' && <RegexView />}
      {visible && sub === 'mods' && <ModsView />}
      {visible && sub === 'live' && <LiveView league={league} />}
    </div>
  )
}
