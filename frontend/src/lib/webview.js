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

// Minimal static DOM reader evaluated inside the embedded trade <webview> (never serialized via
// Function.prototype.toString so Vite minification/hoisting cannot inject outer-scope references).
// Returns raw field strings; naming policy and fuzzy '~' cleanup live in formatSearchName below.
export const READ_SEARCH_NAME_SCRIPT = `(() => {
  let box = null;
  document.querySelectorAll('.search-bar .multiselect').forEach(m => {
    const inp = m.querySelector('input');
    if (inp && /search items/i.test(inp.getAttribute('placeholder') || '')) box = m;
  });
  const single = box ? (box.querySelector('.multiselect__single')?.textContent || '') : '';
  const tag = box ? (box.querySelector('.multiselect__tag')?.textContent || '') : '';
  const input = box ? (box.querySelector('input')?.value || '') : '';
  let cat = '';
  let ilvl = '';
  if (tag.trim()) return { single, tag, input, cat, ilvl };
  const findInput = (el) => {
    let row = el.parentElement;
    for (let k = 0; k < 3 && row; k++) {
      const inp = row.querySelector('.filter-body input') || row.querySelector('input');
      if (inp) return inp;
      row = row.parentElement;
    }
    return null;
  };
  let seenCat = false;
  let seenIlvl = false;
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length !== 0) continue;
    const text = (el.textContent || '').trim();
    if (!seenCat && text === 'Item Category') { seenCat = true; cat = findInput(el)?.value || ''; }
    else if (!seenIlvl && text === 'Item Level') { seenIlvl = true; ilvl = findInput(el)?.value || ''; }
    if (seenCat && seenIlvl) break;
  }
  return { single, tag, input, cat, ilvl };
})()`

const BAD_SEARCH_NAME = /^search items|^poe2\b|in person|instant buyout|online in league|^any$/i
const cleanFuzzyText = (s) => String(s || '').trim().replace(/^~+/, '').trim()

// Derive an auto-name for a captured trade search from the raw DOM fields READ_SEARCH_NAME_SCRIPT returns.
export function formatSearchName(raw) {
  if (!raw || typeof raw !== 'object') return ''
  const cands = [String(raw.single || '').trim(), String(raw.tag || '').trim(), cleanFuzzyText(raw.input)]
  for (const cand of cands) if (cand && !BAD_SEARCH_NAME.test(cand)) return cand.slice(0, 60)
  let cat = cleanFuzzyText(raw.cat)
  if (BAD_SEARCH_NAME.test(cat)) cat = ''
  const ilvl = String(raw.ilvl || '').trim()
  const parts = []
  if (cat) parts.push(cat)
  if (ilvl) parts.push(`i${ilvl}`)
  return parts.join(' ').slice(0, 60)
}
