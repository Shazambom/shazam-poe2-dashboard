// Which 'trade:webview-nav' events the workspace may act on: only those from the embedded
// <webview> (its webContents id), never the open-trade pop-out or a legacy bare-url payload.
export function shouldAcceptNav(payload, myWcId) {
  if (!payload || typeof payload !== 'object' || myWcId == null) return false
  return payload.wcId === myWcId
}

// A new tab opens the Instant Buyout home (session.js tradeHome): the page's address is that empty search's
// own id. It is the page's, not a search the user ran, so a home tab never saves it into the row (isHome:
// session.js isHomeSlug); every other id (the user's searches from the tab) is saved. Pure.
export const homeCapture = {
  start: (onHome) => ({ home: !!onHome }),
  next: (state, slug, isHome = () => false) => ({ capture: !!slug && !(state.home && isHome(slug)), state }),
}
