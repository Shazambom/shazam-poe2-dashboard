// Pure state & schedule logic for public specialty + custom stash tab auto-sync (StashView + background sync).
export const TAB_POLL_MS = 10 * 60 * 1000
export const BG_TAB_POLL_MS = 60 * 60 * 1000
export const DISCOVER_POLL_MS = 60 * 1000
export const DISCOVER_MAX_TRIES = 5
export const STALE_MS = 25 * 60 * 1000
export const TIP_DISMISS_KEY = 'arbiter:stash-tab-tip'
const BG_MIN_DELAY_MS = 5000

const STRIP_BY_STATUS = {
  'not-found': {
    action: 'discover',
    actionLabel: 'Look again',
    text: "Couldn't find any public Currency or league stash tabs yet. Check they are set to Public with no price.",
  },
  shared: {
    action: 'discover',
    actionLabel: 'Look again',
    text: 'Give each public specialty stash tab a name no other public tab uses.',
  },
  crowded: {
    action: 'discover',
    actionLabel: 'Look again',
    text: 'Too many public unpriced stackable items to sync automatically. Make other unpriced tabs private.',
  },
}

function noneStrip(tab) {
  return {
    kind: 'strip',
    dismissible: true,
    action: 'discover',
    actionLabel: "I've made it public",
    text: tab?.name
      ? "Your premium Currency or league stash tabs aren't public. To enable auto-sync, set them to public in game (no price)."
      : "To enable auto-sync, set your premium Currency or league stash tabs to public in game (no price). Other players can see what's in them.",
  }
}

export function cleanCustomTabs(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const raw of list) {
    const name = String(raw ?? '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(name)
  }
  return out
}

export function addCustomTab(list, raw) {
  const clean = cleanCustomTabs(list)
  const name = String(raw ?? '').trim()
  if (!name) return clean
  const key = name.toLowerCase()
  if (clean.some((t) => t.toLowerCase() === key)) return clean
  return [...clean, name]
}

export function removeCustomTab(list, target) {
  const key = String(target ?? '').trim().toLowerCase()
  return cleanCustomTabs(list).filter((t) => t.toLowerCase() !== key)
}

// Single owner of whether the header "Tracked tabs" chip/manager may render.
// Hidden outside desktop, on expired-auth strips, and while an explicit discovery check is running.
export function canManageTabs({ desktop = false, connected = false, notice = null, status = 'idle', customTabs = [] } = {}) {
  if (!desktop) return false
  if (status === 'auth' || status === 'looking') return false
  if (notice?.kind === 'chip') return true
  return Boolean(connected || cleanCustomTabs(customTabs).length > 0)
}

// Decide what StashView should show: a header chip, a setup/error strip, or nothing (never both).
export function tabNotice({ desktop = false, connected = false, tab = null, status = 'idle', dismissed = false } = {}, now = Date.now()) {
  if (!desktop) return null

  // Expired session always shows a reconnect strip (bypasses dismissal so the user is never stuck).
  if (status === 'auth') {
    return {
      kind: 'strip',
      error: true,
      dismissible: false,
      action: 'connect',
      actionLabel: 'Connect PoE account',
      text: tab
        ? 'PoE session expired. Reconnect to resume stash tab sync.'
        : 'Connect your PoE account to auto-sync your stash tabs.',
    }
  }

  if (status === 'looking') {
    return {
      kind: 'strip',
      busy: true,
      dismissible: false,
      text: 'Looking for your public stash tabs. PoE2 can take a couple of minutes to list them.',
    }
  }

  // Explicit non-public / misconfigured results supersede any stale last-synced chip.
  if (status === 'none') return dismissed ? null : noneStrip(tab)
  const problem = STRIP_BY_STATUS[status]
  if (problem) return dismissed ? null : { kind: 'strip', dismissible: true, ...problem }

  // Once at least one tab has synced and is not reported private/broken, show only the header chip.
  if (tab && tab.name && tab.at) {
    const parsed = Date.parse(tab.at)
    const stale = status === 'rate' || !Number.isFinite(parsed) || (now - parsed) >= STALE_MS
    const tabs = Array.isArray(tab.tabs) && tab.tabs.length ? tab.tabs : [tab.name]
    const label = tabs.length === 1 ? tabs[0] : `${tabs.length} tabs`
    return {
      kind: 'chip',
      name: tab.name,
      tabs,
      label,
      at: tab.at,
      stale,
      busy: status === 'rate',
    }
  }

  if (dismissed || connected) return null
  return {
    kind: 'strip',
    dismissible: true,
    action: 'connect',
    actionLabel: 'Connect PoE account',
    text: 'Connect your PoE account to auto-sync your stash tabs.',
  }
}

// Delay until the next automatic background read, or null when no automatic retry should run.
export function nextReadIn(result) {
  if (!result) return null
  if (result.state === 'ok') return TAB_POLL_MS
  if (result.state === 'busy') return 60_000
  if (result.error === 'rate') return Math.max(60_000, (Number(result.retryAfter) || 60) * 1000)
  if (result.state === 'none' || result.state === 'shared' || result.state === 'crowded' || result.error === 'auth') return null
  return TAB_POLL_MS
}

// Decide whether an automatic mount/reload tab check should defer based on in-memory
// cooldown or persisted last sync timestamp (survives reload/restart).
export function tabAutoCooldown({ prevCheck = null, syncedAt = null } = {}, now = Date.now()) {
  if (prevCheck) {
    if (prevCheck.nextMs == null) return { defer: true, status: prevCheck.status, delay: null }
    const left = prevCheck.nextMs - (now - prevCheck.at)
    if (left > 0) return { defer: true, status: prevCheck.status, delay: Math.max(5000, left) }
    return null
  }
  if (syncedAt) {
    const parsed = Date.parse(syncedAt)
    if (Number.isFinite(parsed)) {
      const left = TAB_POLL_MS - (now - parsed)
      if (left > 0) return { defer: true, status: 'ok', delay: Math.max(5000, left) }
    }
    return null
  }
  return null
}

function latestCheckAt({ syncedAt = null, prevCheck = null } = {}) {
  const parsed = syncedAt ? Date.parse(syncedAt) : NaN
  const syncMs = Number.isFinite(parsed) ? parsed : 0
  const prevMs = prevCheck?.status === 'ok' && Number.isFinite(prevCheck?.at) ? prevCheck.at : 0
  return Math.max(syncMs, prevMs)
}

// Delay until the next safe hourly background sync when the user is outside the Stash tab.
export function bgSyncDelay({ connected = false, tabAt = null, prevCheck = null } = {}, now = Date.now()) {
  if (!connected || !tabAt) return null
  if (prevCheck && prevCheck.nextMs == null) return null

  let waitMs = BG_MIN_DELAY_MS
  const lastAt = latestCheckAt({ syncedAt: tabAt, prevCheck })
  if (lastAt > 0) {
    const left = BG_TAB_POLL_MS - (now - lastAt)
    if (left > waitMs) waitMs = left
  }
  if (prevCheck && prevCheck.nextMs != null) {
    const checkLeft = prevCheck.nextMs - (now - prevCheck.at)
    if (checkLeft > waitMs) waitMs = checkLeft
  }
  return waitMs
}

// While the window is hidden/minimized on Stash, fall back from 10m to the safe 1h cadence so
// overnight and behind-game snapshots keep recording instead of pausing indefinitely.
export function hiddenTabWait({ syncedAt = null, prevCheck = null, minDelay = 0 } = {}, now = Date.now()) {
  const lastAt = latestCheckAt({ syncedAt, prevCheck })
  if (lastAt <= 0) return 0
  const left = BG_TAB_POLL_MS - (now - lastAt)
  return left <= 0 ? 0 : Math.max(minDelay, left)
}
