// Which 'trade:webview-nav' events the workspace may act on: only those from the embedded
// <webview> (its webContents id), never the open-trade pop-out or a legacy bare-url payload.
export function shouldAcceptNav(payload, myWcId) {
  if (!payload || typeof payload !== 'object' || myWcId == null) return false
  return payload.wcId === myWcId
}

// A <webview>'s webContents id, or null before it is attached.
export const wcIdOf = (el) => { try { return el?.getWebContentsId() ?? null } catch { return null } }

// A new tab opens the Instant Buyout home (session.js tradeHome): the page's address is that empty search's
// own id. It is the page's, not a search the user ran, so a home tab never saves it into the row (isHome:
// session.js isHomeSlug); every other id (the user's searches from the tab) is saved. Pure.
export const homeCapture = {
  start: (onHome) => ({ home: !!onHome }),
  // An empty search is never written into any row: the page lands on one after a sign-in bounce or an id the
  // site refused, and saving it would replace the row's own search (audit, 2026-12-14).
  next: (state, slug, isHome = () => false) => ({ capture: !!slug && !isHome(slug), state }),
}
