// LRU cache of mounted Workspace <webview> entries (last 10 opened searches).
// Invariants:
// - Array order is stable insertion order: touching an existing entry updates its `usedAt`
//   timestamp in place without reordering the array, because moving a mounted <webview> DOM node
//   in Electron detaches and reloads its guest webContents.
// - At most one entry per `nodeId` exists at any time: reloading, re-running, or relaxing a node
//   replaces its previous entry immediately so stale guests (or /live pages) never linger.
export const MAX_CACHED_WEBVIEWS = 10

export const poolHas = (pool, key) => pool.some(e => e.key === key)

export function poolTouch(pool, entry, usedAt, max = MAX_CACHED_WEBVIEWS) {
  const idx = pool.findIndex(e => e.key === entry.key)
  if (idx >= 0) {
    if (pool[idx].usedAt === usedAt) return pool
    const next = pool.slice()
    next[idx] = { ...pool[idx], usedAt }
    return next
  }
  const next = pool.filter(e => e.nodeId !== entry.nodeId)
  next.push({ ...entry, usedAt })
  while (next.length > max) {
    let oldestIdx = 0
    for (let i = 1; i < next.length; i++) {
      if (next[i].usedAt < next[oldestIdx].usedAt) oldestIdx = i
    }
    next.splice(oldestIdx, 1)
  }
  return next
}

export function poolPrune(pool, { league, liveNodeIds, activeNodeId, activeKey, dropKeys, nodeTicks } = {}) {
  const next = pool.filter(e => {
    if (league !== undefined && e.league !== league) return false
    if (e.nodeId === 'home' && e.key !== activeKey) return false
    if (e.nodeId && e.nodeId !== 'home' && liveNodeIds && !liveNodeIds.has(e.nodeId)) return false
    if (e.relaxed && e.key !== activeKey) return false
    if (activeNodeId && e.nodeId === activeNodeId && e.key !== activeKey) return false
    if (nodeTicks && e.nodeId && e.nodeId !== 'home' && (e.nodeTick || 0) !== (nodeTicks[e.nodeId] || 0)) return false
    if (dropKeys?.has?.(e.key) && e.key !== activeKey) return false
    return true
  })
  return next.length === pool.length ? pool : next
}

export function poolDropKey(pool, key) {
  if (!key) return pool
  const next = pool.filter(e => e.key !== key)
  return next.length === pool.length ? pool : next
}
