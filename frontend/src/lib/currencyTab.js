// Pure state & schedule logic for Public Currency Stash Tab auto-sync (StashView).
export const TAB_POLL_MS = 10 * 60 * 1000
export const DISCOVER_POLL_MS = 60 * 1000
export const DISCOVER_MAX_TRIES = 5
export const STALE_MS = 25 * 60 * 1000
export const TIP_DISMISS_KEY = 'arbiter:stash-tab-tip'

const STRIP_BY_STATUS = {
  'not-found': {
    action: 'discover',
    actionLabel: 'Look again',
    text: "Couldn't find a public Currency stash tab yet. Check it is set to Public with no price.",
  },
  shared: {
    action: 'discover',
    actionLabel: 'Look again',
    text: 'Give your Currency stash tab a name no other public tab uses.',
  },
  crowded: {
    action: 'discover',
    actionLabel: 'Look again',
    text: 'Too many public unpriced currency items to isolate your Currency stash tab. Make other unpriced tabs private.',
  },
}

function noneStrip(tab) {
  return {
    kind: 'strip',
    dismissible: true,
    action: 'discover',
    actionLabel: "I've made it public",
    text: tab?.name
      ? "Your premium Currency stash tab isn't public. To enable auto-sync, set it to public in game (no price)."
      : "To enable auto-sync, set your premium Currency stash tab to public in game (no price). Other players can see what's in it.",
  }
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
        ? 'PoE session expired. Reconnect to resume Currency tab sync.'
        : 'Connect your PoE account to auto-sync your Currency tab.',
    }
  }

  if (status === 'looking') {
    return {
      kind: 'strip',
      busy: true,
      dismissible: false,
      text: 'Looking for your Currency tab. PoE2 can take a couple of minutes to list it.',
    }
  }

  // Explicit non-public / misconfigured results supersede any stale last-synced chip.
  if (status === 'none') return dismissed ? null : noneStrip(tab)
  const problem = STRIP_BY_STATUS[status]
  if (problem) return dismissed ? null : { kind: 'strip', dismissible: true, ...problem }

  // Once a Currency tab has synced and is not reported private/broken, show only the header chip.
  if (tab && tab.name && tab.at) {
    const parsed = Date.parse(tab.at)
    const stale = status === 'rate' || !Number.isFinite(parsed) || (now - parsed) >= STALE_MS
    return {
      kind: 'chip',
      name: tab.name,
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
    text: 'Connect your PoE account to auto-sync your Currency tab.',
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
