import { ignoredError } from '../lib/ignoredError.js'
import { sleep } from '../lib/retry.js'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useWorkspace, loadWorkspace, HISTORY_SYS } from '../lib/workspaceStore.js'
import { tradeUrl, tradeHome, queryUrl, parseTradeUrl, isAuthBounceUrl, isHomeSlug, sameSearch, runsLive, openTrade, isDesktop } from '../lib/session.js'
import { OPEN_GAP_MS, openDelay, noteOpen, limitStore, secondsLeft } from '../lib/tradePace.js'
import { shouldAcceptNav, homeCapture, wcIdOf } from '../lib/webview.js'
import { poolTouch, poolPrune, poolDropKey, poolHas } from '../lib/webviewPool.js'
import { SNAP } from '../lib/dests.js'
import { addFromClipboard } from '../lib/clipboardAdd.js'
import { findWhere, flatten, locate } from '../lib/tree.js'
import { toast, copyText, undoToast } from '../lib/api.js'
import { diag } from '../lib/diag.js'
import SearchTree from './SearchTree.jsx'
import Cur from './Cur.jsx'
import ContextMenu from './ContextMenu.jsx'
import Toggle from './Toggle.jsx'
import { saveHistoryPrefs, clearHistoryWithUndo } from '../lib/ee2History.js'
import { usePings } from '../lib/pingStore.js'
import { useStatus } from '../lib/statusStore.js'
import { useReprice, dropTapPage } from '../lib/useReprice.js'
import { useRelax } from '../lib/useRelax.js'

const EMPTY_NAV = Object.freeze({ url: '', loading: false, hint: '' })

function PooledWebview({ entry, active, onRef }) {
  const setEl = useCallback((el) => onRef(entry.key, el), [entry.key, onRef])
  return (
    <webview
      data-node-id={entry.nodeId === 'home' ? undefined : entry.nodeId}
      ref={setEl}
      src={entry.url}
      hidden={!active}
      className={active ? 'ws-webview' : 'ws-webview ws-webview-hidden'}
      allowpopups="true"
    />
  )
}

// Leaf countdown overlay so the 250 ms timer never re-renders WorkspaceView or SearchTree.
const readPaceS = () => Math.min(Math.ceil(OPEN_GAP_MS / 1000), Math.ceil(openDelay(Date.now()) / 1000))
function PaceCountdown() {
  const [s, setS] = useState(readPaceS)
  useEffect(() => {
    const tick = () => setS(prev => { const next = readPaceS(); return next === prev ? prev : next })
    tick()
    const timer = setInterval(tick, 250)
    return () => clearInterval(timer)
  }, [])
  if (s <= 0) return null
  return (
    <div className="ws-overlay">
      <p>Opening in {s} s…</p>
    </div>
  )
}

// The Trading workspace: a file-tree of saved searches on the left, the live trade site
// embedded on the right. Press + → a new entry is created and the trade window opens; you
// build the search on the site and it's CAPTURED automatically (no pasting). Selecting an
// entry reopens its search. Desktop-only for the embedded site (web opens searches in a tab).

// First search node in the tree holding this slug (used to reject stale cross-node captures).
const findBySlug = (nodes, slug) => findWhere(nodes, n => n.kind === 'search' && n.slug === slug)

const RAIL_MIN = 180, RAIL_MAX = 420, RAIL_DEFAULT = 240
// The narrowest the rail head can be without a control leaving it: its visible children (not the
// flexible spacer) plus gaps, padding and the rail border. NOT scrollWidth — the spacer fills whatever
// width the head has, so scrollWidth always equals the current width and would pin the rail in place.
function headMinWidth(head) {
  if (!head) return 0
  const cs = getComputedStyle(head)
  const kids = [...head.children].filter(k => !k.classList.contains('spacer') && k.getBoundingClientRect().width > 0)
  const gap = parseFloat(cs.columnGap) || 0
  return Math.ceil(kids.reduce((a, k) => a + k.getBoundingClientRect().width, 0) + gap * Math.max(0, kids.length - 1)
    + (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) + 2)
}

// One empty state, shared by the rail and the pane.
export const EMPTY_HINT = 'Press + to build a search · Paste a trade URL'
export const EMPTY_HINT_EE2 = ' · Copy an item in game and it appears under ExiledExchange2 History.'


// Force the trade site's delivery-mode dropdown to "Instant Buyout" (the mode that enables
// travel-to-hideout). On pathofexile2.com the dropdown opens on a focus event and an option is chosen
// with a click (measured 2026-12-14; the old site's took mousedown for both, which does nothing here).
// One step per pass, because the options only exist once it is open and the page renders asynchronously;
// it is done when the dropdown itself reads "Instant Buyout". Runs in the <webview> page context.
async function ensureInstantBuyout(el) {
  const code = `(function(){
    var bars = document.querySelectorAll('.search-bar .multiselect');
    var m = null;
    for (var i=0;i<bars.length;i++){ var s=bars[i].querySelector('.multiselect__single'); if(s && /(In Person|Instant Buyout|Online|^\\s*Any\\s*$)/i.test(s.textContent)){ m=bars[i]; break; } }
    if(!m) return 'no-ms';
    var cur=m.querySelector('.multiselect__single'); if(cur && /^\\s*instant buyout\\s*$/i.test(cur.textContent)) return 'already';
    if(CLICKED) return 'waiting';
    var opts=m.querySelectorAll('.multiselect__element');
    if(!opts.length){ m.dispatchEvent(new FocusEvent('focus')); return 'opened'; }
    for (var j=0;j<opts.length;j++){ if(/^\\s*Instant Buyout\\s*$/i.test(opts[j].textContent)){ var t=opts[j].querySelector('.multiselect__option')||opts[j]; t.dispatchEvent(new MouseEvent('click',{bubbles:true})); return 'clicked'; } }
    return 'no-option';
  })()`
  // The option is clicked once and never again while the page catches up. Choosing it sends no request
  // (recorded 2026-12-14: a new tab set to Instant Buyout made 0 search requests).
  let clicked = false
  for (let i = 0; i < 10; i++) {
    try {
      const r = await el.executeJavaScript(code.replace('CLICKED', String(clicked)))
      if (r === 'already') return clicked ? 'set' : 'already'
      if (r === 'clicked') clicked = true
    } catch { ignoredError('inspect trade page') }
    await sleep(clicked ? 300 : 900)
  }
  // Gave up: report what the dropdown actually says so the caller only hints when it is truly
  // NOT Instant Buyout (a slow load that lands there anyway must not raise a false hint).
  try {
    const cur = await el.executeJavaScript(`(function(){var s=[...document.querySelectorAll('.search-bar .multiselect .multiselect__single')].map(function(e){return e.textContent.trim()}); return s.find(function(t){return /instant buyout|in person|online|^any$/i.test(t)})||''})()`)
    return /instant buyout/i.test(cur || '') ? 'already' : (cur ? 'other' : 'gave-up')
  } catch { return 'gave-up' }
}

// Read the item name the user typed in the embedded trade window's search box, to auto-name
// the entry. Runs in the <webview> page context; returns '' if nothing meaningful is found.
async function readSearchName(el) {
  try {
    const v = await el.executeJavaScript(`(() => {
      const bad = /^search items|^poe2\\b|in person|instant buyout|online in league|^any$/i;
      // 1) Item name — the search box (placeholder "Search Items…"). Selected item can be in
      //    the input value, a tag, or the single label.
      let box = null;
      document.querySelectorAll('.search-bar .multiselect').forEach(m => {
        const inp = m.querySelector('input');
        if (inp && /search items/i.test(inp.getAttribute('placeholder') || '')) box = m;
      });
      if (box) {
        const cands = [box.querySelector('.multiselect__single'), box.querySelector('.multiselect__tag')]
          .map(e => (e && e.textContent || '').trim());
        const bi = box.querySelector('input'); if (bi && bi.value) cands.push(bi.value.trim());
        for (const raw of cands) if (raw && !bad.test(raw)) return raw.slice(0, 60);
      }
      // 2) No item -> derive from the main filters: Item Category (type) + Item Level. The
      //    label sits in a .filter-title; the control is a sibling .filter-body input.
      const rowInput = (label) => {
        const el = [...document.querySelectorAll('*')].find(e => e.children.length === 0 && (e.textContent || '').trim() === label);
        if (!el) return null;
        let row = el.parentElement;
        for (let k = 0; k < 3 && row; k++) { const inp = row.querySelector('.filter-body input, input'); if (inp) return row; row = row.parentElement; }
        return null;
      };
      const catRow = rowInput('Item Category');
      let cat = catRow ? (catRow.querySelector('input')?.value || '').trim() : '';
      if (bad.test(cat)) cat = '';
      const lvlRow = rowInput('Item Level');
      const ilvl = lvlRow ? (lvlRow.querySelector('input')?.value || '').trim() : '';
      const parts = [];
      if (cat) parts.push(cat);
      if (ilvl) parts.push('i' + ilvl);
      return parts.join(' ').slice(0, 60);
    })()`)
    return (v || '').trim()
  } catch { return '' }
}

export default function WorkspaceView({ league, visible = true }) {
  const tree = useWorkspace(s => s.tree)
  const loaded = useWorkspace(s => s.loaded)
  const loadError = useWorkspace(s => s.loadError)
  const saveState = useWorkspace(s => s.saveState)
  const layout = useWorkspace(s => s.layout)
  const activeId = useWorkspace(s => s.activeId)
  const addFolder = useWorkspace(s => s.addFolder)
  const addSearch = useWorkspace(s => s.addSearch)
  const remove = useWorkspace(s => s.remove)
  const restore = useWorkspace(s => s.restore)
  const setField = useWorkspace(s => s.setField)
  const setLayout = useWorkspace(s => s.setLayout)
  const autoName = useWorkspace(s => s.autoName)
  const setActive = useWorkspace(s => s.setActive)
  const nodeById = useWorkspace(s => s.nodeById)

  const wv = useRef(null)
  const wvMapRef = useRef(new Map())          // paceKey -> mounted <webview> element
  const authBouncedMapRef = useRef(new Map()) // paceKey -> boolean
  const activePoolKeyRef = useRef(null)
  const activeRef = useRef(activeId)
  const [activeGuest, setActiveGuest] = useState(null)
  const [poolState, setPoolState] = useState({ items: [], seq: 0, activeKey: null })
  const [navMap, setNavMap] = useState({})
  const [navKey, setNavKey] = useState('')
  const [confirmId, setConfirmId] = useState(null)   // folder awaiting its inline delete confirm
  const [filter, setFilter] = useState('')
  const [menu, setMenu] = useState(null)             // { at:{x,y}, node } while the context menu is open
  const [nodeNonces, setNodeNonces] = useState({})   // per-node reload nonce so Reload / /live bounce never evicts other cached tabs
  const liveNodeIds = useMemo(() => new Set(flatten(tree, n => n.kind === 'search').map(n => n.id)), [tree])
  // Normalize null or dangling activeId (e.g. replaced/expired EE2 history row) to 'home' so poolPrune never loops.
  const activeNodeId = activeId && (!loaded || liveNodeIds.has(activeId)) ? activeId : 'home'
  const activeNodeIdRef = useRef(activeNodeId)
  const wvNonce = nodeNonces[activeNodeId] || 0
  const bumpNonce = useCallback((id) => {
    const key = id || 'home'
    setNodeNonces(m => ({ ...m, [key]: (m[key] || 0) + 1 }))
  }, [])
  const treeApi = useRef(null)
  const duplicate = useWorkspace(s => s.duplicate)
  const move = useWorkspace(s => s.move)
  const ee2Present = useWorkspace(s => s.ee2Present)
  const historyOn = useWorkspace(s => s.historyPrefs.enabled) && ee2Present   // no EE2 → no EE2 UI at all
  const rerunFromItem = useWorkspace(s => s.rerunFromItem)
  const nodeTicks = useWorkspace(s => s.nodeTicks)   // per-node generation for reprice / restore / rerun
  const rerunTick = activeNodeId === 'home' ? 0 : (nodeTicks[activeNodeId] || 0)
  const sortChildren = useWorkspace(s => s.sortChildren)
  const removeMany = useWorkspace(s => s.removeMany)
  const restoreMany = useWorkspace(s => s.restoreMany)
  const armFolder = useWorkspace(s => s.armFolder)
  const disarmFolder = useWorkspace(s => s.disarmFolder)
  const sessionOk = useStatus(s => !!s.status?.session?.connected)
  // Is this node inside the history folder? (its rows are never captured into, and open by q)
  const inHistory = useCallback((id) => { const p = locate(useWorkspace.getState().tree, id)?.parentId; const f = p ? useWorkspace.getState().nodeById(p) : null; return !!(f && f.sys === HISTORY_SYS) }, [])
  const selectNode = useCallback((id) => {
    setActive(id)
    const n = useWorkspace.getState().nodeById(id)
    if (n && n.ts && inHistory(id)) diag('ee2', `history-open age=${Math.round((Date.now() - n.ts) / 60000)}m`)
  }, [setActive, inHistory])
  // Reprice in the cheapest currency (docs/reprice-design.md): at most one chip in the strip above the window.
  const remountKey = `${activeId}:${wvNonce}:${rerunTick}`
  const shownNode = useWorkspace(s => (s.activeId ? s.nodeById(s.activeId) : null))
  const basePaceKey = `${remountKey}:|${league}`
  const activeNavKey = navKey.startsWith(`${remountKey}:`) && navKey.endsWith(`|${league}`) ? navKey : basePaceKey
  const navState = poolHas(poolState.items, activeNavKey) ? (navMap[activeNavKey] || EMPTY_NAV) : EMPTY_NAV
  const reprice = useReprice({ wv, guest: activeGuest, node: shownNode, navUrl: navState.url, inHistory: shownNode ? inHistory(shownNode.id) : false, remountKey, league, visible })
  const relax = useRelax({
    node: shownNode, league, visible, remountKey,
    page: reprice.own, rowQuery: reprice.rowQuery, prices: reprice.prices, options: reprice.options, emptyExact: reprice.emptyExact,
  })
  const relaxActiveRef = useRef(false)
  useLayoutEffect(() => {
    relaxActiveRef.current = relax.active
    activeNodeIdRef.current = activeNodeId
  }, [relax.active, activeNodeId])
  const relaxTag = relax.relaxUrl ? `r${relax.relaxTick}` : ''
  const windowKey = `${remountKey}:${relaxTag}`
  const paceKey = `${windowKey}|${league}`
  if (navKey !== paceKey) setNavKey(paceKey)
  useEffect(() => {
    if (relax.relaxUrl) window.poe2desktop?.trade?.listingsCancel?.()
  }, [relax.relaxUrl])
  const collapsed = !!layout?.collapsed
  const railWidth = Math.min(RAIL_MAX, Math.max(RAIL_MIN, layout?.railWidth || RAIL_DEFAULT))
  const [dragWidth, setDragWidth] = useState(null)   // live width while the divider is being dragged
  const railHead = useRef(null)
  const downCollapsed = useRef(false)   // the rail's state when the divider was pressed (click vs drag disambiguation)

  useEffect(() => { if (!loaded) loadWorkspace() }, [loaded])
  useEffect(() => { activeRef.current = activeId }, [activeId])

  // Clipboard-add target: the selected folder, else the selected node's parent, else root.
  const clipboardTarget = useCallback(() => {
    const api = treeApi.current
    const focused = api?.focusedNode?.data || null
    if (focused?.kind === 'folder') return focused.id
    const id = focused?.id || activeRef.current
    return id ? (locate(useWorkspace.getState().tree, id)?.parentId ?? null) : null
  }, [])
  const clipboardAdd = useCallback((targetId) => addFromClipboard(targetId === undefined ? clipboardTarget() : targetId), [clipboardTarget])

  // Selecting/creating only mutate the DB (activeId + tree). The trade window is a pure
  // function of that state — see `mountUrl` + the keyed <webview> below. No imperative
  // navigation here, so there's no activeRef/navTo race to get wrong.
  const newSearch = useCallback((parentId = null) => setActive(addSearch(parentId, { type: 'search', slug: '', live: false }, 'New search')), [addSearch, setActive])
  const newGroup = useCallback(() => addFolder(null), [addFolder])

  // Delete with undo: the removed subtree + its exact position ride on a 10 s toast whose Undo
  // re-inserts it. Folders with children ask first — an inline two-step on the row, never a
  // native confirm() (it would block the renderer).
  const deleteNode = useCallback((id) => {
    const where = remove(id)
    setConfirmId(null)
    if (!where) return
    const label = where.node.name || (where.node.kind === 'folder' ? 'group' : 'search')
    const n = flatten(where.node.children || [], x => x.kind === 'search').length
    diag('ws', `ws-undo n=${n || 1}`)
    undoToast('ws-undo', `Deleted “${label}”${n ? ` (${n} search${n === 1 ? '' : 'es'})` : ''}`, () => restore(where))
  }, [remove, restore])
  const requestDelete = useCallback((d) => {
    if (d.kind === 'folder' && (d.children || []).length) setConfirmId(d.id)
    else deleteNode(d.id)
  }, [deleteNode])
  // Several selected rows (shift/⌘-click) → one batch, one undo slot.
  const deleteMany = useCallback((ids) => {
    const recs = removeMany(ids)
    if (!recs.length) return
    diag('ws', `ws-undo n=${recs.length}`)
    undoToast('ws-undo', `Deleted ${recs.length} items`, () => restoreMany(recs))
  }, [removeMany, restoreMany])
  const goLiveAll = useCallback((folderId) => {
    const eng = usePings.getState().engine
    const r = armFolder(folderId, Math.max(0, (eng.budgetMax || 20) - (eng.active || 0)))
    toast(r.armed ? `Armed ${r.armed} search${r.armed === 1 ? '' : 'es'}${r.skipped ? ` · ${r.skipped} skipped (no search yet or over the ${eng.budgetMax || 20}-socket cap)` : ''}` : 'Nothing to arm — run each search once first', !!r.armed)
  }, [armFolder])

  // Keyboard, scoped to the row container (react-arborist owns ↑↓ →← Home/End on its own):
  // Enter open · F2 rename · ⌫ delete (with undo) · ⌘N new search · ⌘⇧N new group · Esc clears the filter.
  const onTreeKey = useCallback((e, node) => {
    const mod = e.metaKey || e.ctrlKey
    if (mod && (e.key === 'n' || e.key === 'N')) {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) newGroup(); else newSearch(node?.data.kind === 'folder' ? node.data.id : null);
      return
    }
    if (mod && (e.key === 'v' || e.key === 'V')) { e.preventDefault(); e.stopPropagation(); clipboardAdd(); return }
    if (!node) return
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (node.data.kind === 'folder') node.toggle(); else selectNode(node.data.id);
      return
    }
    if (e.key === 'F2') { e.preventDefault(); e.stopPropagation(); node.edit(); return }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault(); e.stopPropagation()
      const sel = [...(treeApi.current?.selectedIds || [])]
      if (sel.length > 1) deleteMany(sel); else requestDelete(node.data)
      return
    }
    if (e.key === 'Escape' && filter) { e.preventDefault(); setFilter('') }
  }, [newGroup, newSearch, selectNode, requestDelete, deleteMany, filter, clipboardAdd])

  // ⌘⇧V anywhere in the Trading Workspace (not inside an input) = add from clipboard.
  useEffect(() => {
    if (!isDesktop || !visible) return
    const h = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'v' || e.key === 'V') && !e.target.closest('input, textarea, [contenteditable]')) { e.preventDefault(); clipboardAdd() }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [clipboardAdd, visible])

  const openMenu = useCallback((e, d, node) => setMenu({ at: { x: e.clientX, y: e.clientY }, d, node }), [])
  const menuItems = useMemo(() => {
    if (!menu) return []
    const { d, node } = menu
    const isSearch = d.kind === 'search'
    const url = isSearch && d.slug ? tradeUrl(d, league, false) : null
    const folders = flatten(useWorkspace.getState().tree, n => n.kind === 'folder' && n.id !== d.id && !flatten(d.children || []).some(c => c.id === n.id))
    return [
      { label: 'Open', key: '↵', disabled: !isSearch, run: () => selectNode(d.id) },
      { label: isDesktop ? 'Open in window' : 'Open in browser', disabled: !url, run: () => openTrade(url) },
      { label: 'Copy link', disabled: !url, run: () => copyText(url) },
      { id: 'search-actions', sep: true },
      ...(isDesktop && d.kind === 'folder' && d.sys !== HISTORY_SYS ? [{ label: 'Add from clipboard here', key: '⌘V', run: () => clipboardAdd(d.id) }] : []),
      ...(d.kind === 'folder' && d.sys === HISTORY_SYS ? [{ label: 'Clear history', danger: true, run: () => clearHistoryWithUndo() }] : []),
      { label: 'Rename', key: 'F2', disabled: d.kind === 'folder' && !!d.sys, run: () => setTimeout(() => node.edit(), 0) },
      { label: 'Duplicate', disabled: !isSearch, run: () => duplicate(d.id) },
      ...(isSearch && d.q && d.slug && !inHistory(d.id) ? [{ label: 'Re-run from item', run: () => rerunFromItem(d.id) }] : []),
      ...(d.kind === 'folder' ? [{ label: 'Sort A–Z', run: () => sortChildren(d.id) }] : []),
      ...(isDesktop && d.kind === 'folder' && d.sys !== HISTORY_SYS ? [{ label: 'Go live: all searches', run: () => goLiveAll(d.id) }, { label: 'Stop all live searches', run: () => { const n = disarmFolder(d.id); toast(n ? `Stopped ${n}` : 'None were live', !!n) } }] : []),
      { id: 'mark-done', label: d.done ? 'Mark not done' : 'Mark done', disabled: !isSearch, run: () => setField(d.id, { done: !d.done }) },
      { label: 'Move to', children: [{ id: 'root', label: 'Top level', run: () => move(d.id, null, 0) }, ...folders.map(f => ({ id: `folder:${f.id}`, label: f.name, run: () => move(d.id, f.id, 0) }))] },
      { id: 'delete-actions', sep: true },
      { label: 'Delete', key: '⌫', danger: true, run: () => requestDelete(d) },
    ]
  }, [menu, league, selectNode, duplicate, setField, move, requestDelete, clipboardAdd, rerunFromItem, sortChildren, goLiveAll, disarmFolder, inHistory])

  // The divider is both the collapse toggle (click) and the rail's resize handle (drag,
  // 180–420 px, rAF-throttled, persisted on mouseup).
  const onDividerDown = useCallback((e) => {
    downCollapsed.current = collapsed
    if (collapsed) return
    e.preventDefault()
    const x0 = e.clientX, w0 = railWidth
    let moved = false, raf = 0, w = w0
    // Enter the resizing state NOW, not on the first move: the trade webview swallows host mouse events
    // until .resizing turns its pointer-events off, so a quick rightward drag would otherwise stall.
    setDragWidth(w0)
    const onMove = (ev) => {
      const dx = ev.clientX - x0
      if (Math.abs(dx) > 3) moved = true
      // Never narrower than the rail head's own controls, nor the floor. Measured on EVERY move: below
      // the compact breakpoint (styles.css @container rail) the head drops its text and gets narrower,
      // so the clamp follows it down instead of pinning the rail at the wide header's width.
      const minW = Math.max(RAIL_MIN, headMinWidth(railHead.current))
      w = Math.min(RAIL_MAX, Math.max(minW, w0 + dx))
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; setDragWidth(w) })
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp)
      cancelAnimationFrame(raf); setDragWidth(null)
      if (moved) setLayout({ railWidth: w })
      else setLayout({ collapsed: true })
    }
    window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp)
  }, [collapsed, railWidth, setLayout])

  // The trade window's URL is DERIVED from the DB: the active node's saved search (or the
  // blank trade home). Computed per activeId/league/windowKey only — a slug CAPTURED into the active
  // node must not re-navigate the webview it came from (that would reload mid-build). Pooled
  // <webview> entries stay mounted across switches (last 10 opened) and remount when their key changes.
  const readAddress = () => {
    const n = activeId ? useWorkspace.getState().nodeById(activeId) : null
    const fromQuery = !n?.slug && !!n?.q && !n.degraded   // the row's stored query, opened as an id link
    const url = n?.slug ? tradeUrl(n, league, false) : fromQuery ? queryUrl(n, league) : tradeHome(league)
    return { windowKey, league, activeId, url, home: !n?.slug && !fromQuery }
  }
  const [address, setAddress] = useState(readAddress)
  const addressStale = address.windowKey !== windowKey || address.league !== league || address.activeId !== activeId
  if (address.windowKey !== windowKey || address.league !== league || address.activeId !== activeId) {
    setAddress(readAddress())
  }
  const danglingActive = !!activeId && loaded && !liveNodeIds.has(activeId)
  const freshAddress = danglingActive
    ? { windowKey, league, activeId, url: tradeHome(league), home: true }
    : addressStale ? readAddress() : address
  const mountUrl = freshAddress.url
  const viewUrl = relax.relaxUrl || mountUrl

  const findPooledByWcId = useCallback((targetWcId, preferKey = null) => {
    if (targetWcId == null) return null
    if (preferKey) {
      const preferred = wvMapRef.current.get(preferKey)
      if (preferred && wcIdOf(preferred) === targetWcId) return [preferKey, preferred]
    }
    for (const [k, el] of wvMapRef.current.entries()) {
      if (wcIdOf(el) === targetWcId) return [k, el]
    }
    return null
  }, [])

  const patchNav = useCallback((key, patch) => {
    if (!key) return
    setNavMap(m => {
      const next = {}
      for (const k of Object.keys(m)) {
        if (wvMapRef.current.has(k)) next[k] = m[k]
      }
      next[key] = { ...(m[key] || EMPTY_NAV), ...patch }
      return next
    })
  }, [])

  // The site refused the page (the tap's 'limited' event, kept in limitStore): say so, wait it out, and open
  // the row again if this window's own load was the one refused.
  const limit = useSyncExternalStore(limitStore.subscribe, limitStore.get)
  const [now, setNow] = useState(() => Date.now())
  const [reopens, setReopens] = useState(null)                   // the window that reopens when the wait ends
  const [refused, setRefused] = useState(() => ({ limit: null, keys: new Set() }))
  const dropKeys = refused.limit === limit && refused.keys.size ? refused.keys : null
  useEffect(() => {
    if (!limit) return
    const reloadIds = limitStore.reloads()
    if (!reloadIds.length && limit.reload != null) reloadIds.push(limit.reload)
    const mine = () => {
      const curId = wcIdOf(wv.current)
      return curId != null && reloadIds.includes(curId)
    }
    const look = () => {
      const t = Date.now()
      if (t < limit.until) { setNow(t); return }
      limitStore.clear()
      if (mine()) bumpNonce(activeNodeId)
    }
    setReopens(mine() ? windowKey : null)
    const matchedKeys = reloadIds.map(id => findPooledByWcId(id, paceKey)?.[0]).filter(Boolean)
    if (matchedKeys.length) {
      setRefused(prev => {
        const base = prev.limit === limit ? prev.keys : new Set()
        if (prev.limit === limit && matchedKeys.every(k => base.has(k))) return prev
        const keys = new Set(base)
        for (const k of matchedKeys) keys.add(k)
        return { limit, keys }
      })
    }
    look()
    const timer = setInterval(look, 1000)
    return () => clearInterval(timer)
  }, [limit, windowKey, paceKey, activeNodeId, bumpNonce, findPooledByWcId])
  const waitS = secondsLeft(limit, now)

  // LRU pool of the last 10 opened <webview> tabs (kept in stable DOM order so Electron never reloads a kept guest).
  // Already-cached searches switch instantly (0 GGG requests, 0 pace wait); brand-new uncached opens still respect
  // tradePace.js and any active lockout.
  const pruneOpts = useMemo(
    () => ({ league, liveNodeIds, activeNodeId, activeKey: paceKey, dropKeys, nodeTicks }),
    [league, liveNodeIds, activeNodeId, paceKey, dropKeys, nodeTicks],
  )
  const prunedItems = loaded ? poolPrune(poolState.items, pruneOpts) : poolState.items
  const isCached = poolHas(prunedItems, paceKey)
  const opensSearch = !freshAddress.home || !!relax.relaxUrl
  const [cooling, setCooling] = useState(() => openDelay(Date.now()) > 0)   // the last search page is too recent
  const waiting = opensSearch && !isCached
  const held = waiting && (cooling || !!limit || !league)
  const makeEntry = useCallback(
    () => ({ key: paceKey, nodeId: activeNodeId, url: viewUrl, league, relaxed: !!relax.relaxUrl, nodeTick: rerunTick }),
    [paceKey, activeNodeId, viewUrl, league, relax.relaxUrl, rerunTick],
  )

  // Synchronize pool pruning, cache-hit LRU touch, and blank-home mounts without waiting for an effect.
  const needPrune = prunedItems !== poolState.items
  const needTouchCached = !SNAP && loaded && isCached && poolState.activeKey !== paceKey
  const needMountHome = !SNAP && loaded && !opensSearch && !isCached
  if (needPrune || needTouchCached || needMountHome) {
    let nextItems = prunedItems
    let nextSeq = poolState.seq
    let nextActive = poolHas(prunedItems, poolState.activeKey) ? poolState.activeKey : null
    if (needTouchCached || needMountHome) {
      nextSeq += 1
      nextItems = poolTouch(prunedItems, makeEntry(), nextSeq)
      nextActive = paceKey
    }
    setPoolState({ items: nextItems, seq: nextSeq, activeKey: nextActive })
  }

  useEffect(() => {
    if (SNAP || !loaded || !waiting || held) return
    const admit = () => {
      const t = Date.now()
      noteOpen(t)
      setCooling(openDelay(t) > 0)
      setPoolState(s => {
        const cleaned = poolPrune(s.items, pruneOpts)
        const nextSeq = s.seq + 1
        return { items: poolTouch(cleaned, makeEntry(), nextSeq), seq: nextSeq, activeKey: paceKey }
      })
    }
    admit()
  }, [loaded, waiting, held, paceKey, pruneOpts, makeEntry])

  useEffect(() => {
    if (!cooling) return
    const timer = setTimeout(() => setCooling(false), openDelay(Date.now()))
    return () => clearTimeout(timer)
  }, [cooling])

  // Reconnecting PoE session evicts all inactive cached tabs and reloads only the single active tab (paced).
  useEffect(() => {
    const sub = window.poe2desktop?.trade?.onSessionReload
    if (!isDesktop || !sub) return
    return sub(() => {
      setPoolState(s => ({ items: [], seq: s.seq + 1, activeKey: null }))
      bumpNonce(activeNodeIdRef.current)
    })
  }, [bumpNonce])

  const onPoolRef = useCallback((key, el) => {
    if (el) {
      wvMapRef.current.set(key, el)
      if (activePoolKeyRef.current === key) {
        wv.current = el
        setActiveGuest(el)
      }
    } else {
      const prev = wvMapRef.current.get(key)
      if (prev) dropTapPage(wcIdOf(prev))
      wvMapRef.current.delete(key)
      authBouncedMapRef.current.delete(key)
      if (wv.current === prev) {
        wv.current = null
        setActiveGuest(null)
      }
    }
  }, [])

  const activePoolKey = !SNAP && !held && isCached ? paceKey : null
  useLayoutEffect(() => {
    activePoolKeyRef.current = activePoolKey
    const el = activePoolKey ? (wvMapRef.current.get(activePoolKey) ?? null) : null
    wv.current = el
    setActiveGuest(prev => (prev === el ? prev : el))
  }, [activePoolKey, poolState.items])

  const replayedAuthIdRef = useRef(null)
  useEffect(() => { replayedAuthIdRef.current = null }, [activeId, league])

  // Default each freshly-mounted trade window to Instant Buyout (the mode travel-to-hideout
  // needs). Re-attaches per webview instance (keyed remount).
  useEffect(() => {
    const el = wv.current
    if (!isDesktop || !el) return
    // Only a new tab: it opens on whatever the site last remembered. A saved search and a stored query (an EE2
    // price check, a Mods search, Close enough) carry their own status in the link, and touching the page's
    // form while it loads one risks rewriting the search.
    let cancelled = false
    if (!address.home || viewUrl !== mountUrl) return
    const onReady = () => ensureInstantBuyout(el).then(r => {
      if (!cancelled && r === 'other' && wvMapRef.current.has(paceKey)) patchNav(paceKey, { hint: 'Set delivery to Instant Buyout for travel-to-hideout' })
    })
    el.addEventListener('dom-ready', onReady)
    return () => { cancelled = true; el.removeEventListener('dom-ready', onReady) }
  }, [activeId, league, wvNonce, mountUrl, viewUrl, address.home, activeGuest, paceKey, patchNav])

  // Capture a run search into the active entry. The trade SPA doesn't fire <webview> DOM
  // navigation events, but the guest webContents DOES — main forwards them here as
  // 'trade:webview-nav'. As soon as the URL becomes a search (has a slug) we save it and
  // auto-name it: "run a search → it's saved."
  useEffect(() => {
    if (!isDesktop || !window.poe2desktop?.trade?.onWebviewNav) return
    const evictPooled = (key, nodeId) => {
      setPoolState(s => ({ ...s, items: poolDropKey(s.items, key) }))
      bumpNonce(nodeId || 'home')
    }
    return window.poe2desktop.trade.onWebviewNav((p) => {
      const { url, phase } = p
      // Only embedded pooled webviews drive the workspace — never the open-trade pop-out.
      const isActive = shouldAcceptNav(p, wcIdOf(wv.current))
      let key = isActive ? activePoolKeyRef.current : null
      let targetEl = isActive ? wv.current : null
      if (!isActive) {
        const hit = findPooledByWcId(p?.wcId)
        if (!hit) return
        key = hit[0]
        targetEl = hit[1]
      }
      if (isAuthBounceUrl(url) && key) authBouncedMapRef.current.set(key, true)
      if (phase === 'start') { patchNav(key, { url, loading: true }); return }
      if (phase === 'stop') { patchNav(key, { url, loading: false }); return }
      patchNav(key, { url, hint: '' })
      const parsed = parseTradeUrl(url)
      if (!isActive) {
        const bgId = targetEl?.dataset.nodeId || 'home'
        // Never leave even a hidden cached tab on /live (duplicate live socket) or on a stripped OAuth bounce.
        if (parsed?.live) { evictPooled(key, bgId); return }
        if (key && authBouncedMapRef.current.get(key) && bgId !== 'home' && !isAuthBounceUrl(url) && /\/trade2?\//i.test(String(url))) {
          const cur = useWorkspace.getState().nodeById(bgId)
          if (cur && cur.q && !cur.slug && !inHistory(bgId)) {
            authBouncedMapRef.current.set(key, false)
            evictPooled(key, bgId)
          }
        }
        return
      }
      const id = activeRef.current
      if (key && authBouncedMapRef.current.get(key) && id && !isAuthBounceUrl(url) && /\/trade2?\//i.test(String(url))) {
        const cur = useWorkspace.getState().nodeById(id)
        if (cur && cur.q && !cur.slug && !inHistory(id) && !relaxActiveRef.current) {
          authBouncedMapRef.current.set(key, false)
          if (replayedAuthIdRef.current !== id) {
            replayedAuthIdRef.current = id
            evictPooled(key, id)
          }
          return
        }
      }
      // The page is never left on the site's /live address, whatever row it is and whether or not the search
      // is saved: there it runs its own live socket and fetches every listing (a second time, when the app's
      // engine runs the row). Review, 2026-12-14: the early returns below used to skip this.
      if (parsed?.live) evictPooled(key, activeNodeIdRef.current)
      if (!parsed || !parsed.slug || !id) return
      const st = useWorkspace.getState()
      const n = st.nodeById(id)
      if (!n) return
      if (n.live) setField(id, { live: false })   // the old page-address flag: not a state any more
      const step = homeCapture.next(null, parsed.slug, isHomeSlug)
      if (!step.capture) return
      // Race guard: the nav IPC is global (one channel for whatever webview is live). If this
      // slug already belongs to a DIFFERENT node, it's a stale event from a search we've since
      // switched away from — never let it overwrite the now-active node. Read fresh store state.
      const owner = findBySlug(st.tree, parsed.slug)
      if (owner && owner.id !== id) return
      // A history row or an ephemeral relaxed search never writes the site's search id back into the row.
      if (inHistory(id) || relaxActiveRef.current) return
      // The site's own "Activate Live Search" is the same act as Go live: it arms the row (one state, one
      // indicator, counted with the rest) and the app's engine runs the search.
      const patch = {}
      if (n.type !== parsed.type) patch.type = parsed.type
      if (!(n.slug && sameSearch(n.slug, parsed.slug))) patch.slug = parsed.slug   // the site's re-spelling of the row's search is not a new one
      if (parsed.live && !n.armed) patch.armed = true
      if (Object.keys(patch).length) setField(id, patch)
      if (parsed.live) return
      if (n.auto !== false && wv.current) readSearchName(wv.current).then(name => { if (name) autoName(id, name) }).catch(() => ignoredError('read search name'))
    })
  }, [nodeById, setField, autoName, inHistory, bumpNonce, findPooledByWcId, patchNav])

  if (!loaded) return <div className="single hint">Loading workspace…</div>
  // A failed load must block the tree: the store holds an empty document that is NOT the
  // user's, and nothing may be written until a retry succeeds (see workspaceStore.failLoad).
  if (loadError) {
    return (
      <div className="single">
        <div className="notice error ws-load-error" role="alert">
          <b>Couldn't load your searches</b>
          <span className="muted">{loadError}</span>
          <button type="button" className="btn small" onClick={() => loadWorkspace()}>Retry</button>
        </div>
      </div>
    )
  }

  const activeNode = activeId ? nodeById(activeId) : null
  const activeUrl = relax.relaxUrl || (activeNode?.slug ? tradeUrl(activeNode, league, false) : activeNode?.q ? queryUrl(activeNode, league) : null)
  const width = dragWidth ?? railWidth
  const saveTitle = { idle: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…', error: 'Save failed — retrying on the next change' }[saveState]

  return (
    <div className={`trade-ws ${dragWidth != null ? 'resizing' : ''}`}>
      {!collapsed && (
        <aside className="ws-rail" style={{ width, flexBasis: width }}>
          <div className="ws-rail-head" ref={railHead}>
            <b>Searches</b>
            <span className={`ws-save-dot ${saveState}`} title={saveTitle} aria-label={saveTitle} role="status" />
            <span className="spacer" />
            {isDesktop && ee2Present && <Toggle checked={historyOn} onChange={v => saveHistoryPrefs({ enabled: v })} label="EE2" ariaLabel="EE2 history" title="EE2 history — record every item copied in game under ExiledExchange2 History" />}
            {isDesktop && <button type="button" className="ws-icon-btn" title="Add from clipboard (⌘⇧V)" aria-label="Add from clipboard" onClick={() => clipboardAdd()}>⎘</button>}
            <button type="button" className="ws-icon-btn" title="New group" aria-label="New group" onClick={newGroup}>📁</button>
            <button type="button" className="ws-icon-btn primary" title="New search" aria-label="New search" onClick={() => newSearch(null)}>+</button>
          </div>
          {tree.length > 0 && (
            <div className="ws-filter">
              <input className="ws-filter-input" placeholder="Filter searches…" aria-label="Filter searches" value={filter}
                onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { setFilter(''); e.currentTarget.blur() } }} />
              {filter && <button type="button" className="ws-mini on" title="Clear filter" aria-label="Clear filter" onClick={() => setFilter('')}>✕</button>}
            </div>)}
          {tree.length === 0
            ? <div className="ws-tree ws-empty">
                <button type="button" className="ws-empty-add" onClick={() => newSearch(null)}>+ New search</button>
                <p className="ws-empty-hint">{EMPTY_HINT}{isDesktop && historyOn ? EMPTY_HINT_EE2 : '.'}</p>
              </div>
            : (
              <SearchTree treeRef={treeApi} filter={filter} onSelect={selectNode} onContext={openMenu} onKey={onTreeKey} onDelete={(id) => { const n = nodeById(id); if (n) requestDelete(n) }} renderTrailing={(d, node) => (
                confirmId === d.id
                  ? <span className="ws-confirm">
                      <span>Delete {(d.children || []).length} inside?</span>
                      <button type="button" className="ws-mini on" title="Confirm delete" aria-label="Confirm delete" onClick={() => deleteNode(d.id)}>✓</button>
                      <button type="button" className="ws-mini on" title="Cancel" aria-label="Cancel" onClick={() => setConfirmId(null)}>✕</button>
                    </span>
                  : <>
                      {d.kind === 'folder' && d.sys === HISTORY_SYS && <button type="button" className="ws-mini" title="Clear history" aria-label="Clear history" onClick={e => { e.stopPropagation(); clearHistoryWithUndo() }}>🗑</button>}
                      {d.kind === 'folder' && d.sys !== HISTORY_SYS && <button type="button" className="ws-mini" title="New search here" aria-label="New search here" onClick={e => { e.stopPropagation(); newSearch(d.id) }}>+</button>}
                      {d.kind === 'search' && <button type="button" className={`ws-mini ${d.done ? 'on' : ''}`} title={d.done ? 'Mark not done' : 'Mark done'} aria-label={d.done ? 'Mark not done' : 'Mark done'} aria-pressed={!!d.done} onClick={e => { e.stopPropagation(); setField(d.id, { done: !d.done }) }}>✓</button>}
                      {!(d.kind === 'folder' && d.sys) && <button type="button" className="ws-mini" title="Rename" aria-label="Rename" onClick={e => { e.stopPropagation(); node.edit() }}>✎</button>}
                      <button type="button" className="ws-mini" title="Delete" aria-label="Delete" onClick={e => { e.stopPropagation(); requestDelete(d) }}>×</button>
                    </>
              )} />
            )}
        </aside>
      )}

      {/* Collapse/expand the searches rail (click) or resize it (drag) — control sits on the boundary. */}
      <button type="button" className={`ws-divider ${collapsed ? 'collapsed' : ''}`} title={collapsed ? 'Show searches' : 'Hide searches · drag to resize'}
        aria-label={collapsed ? 'Show searches' : 'Hide searches'} aria-expanded={!collapsed}
        onMouseDown={onDividerDown} onClick={() => { if (downCollapsed.current) setLayout({ collapsed: false }) }}>
        <span>{collapsed ? '»' : '«'}</span>
      </button>

      <section className="ws-main">
        {isDesktop ? (
          <>
            <div className="ws-webhint">
              {activeNode
                ? <span className="ws-webhint-name" title={navState.url || viewUrl}>{activeNode.name}</span>
                : <span className="ws-webhint-name ws-webhint-empty">Press <button type="button" className="ws-inline-add" onClick={() => newSearch(null)} aria-label="New search">+</button> to build a search · Paste a trade URL{isDesktop && historyOn ? EMPTY_HINT_EE2 : '.'}</span>}
              {held && !waitS && <span className="ws-chip" role="status">Opening…</span>}
              {navState.hint && <span className="ws-chip" title="The site's delivery dropdown could not be set automatically">{navState.hint}</span>}
              {!sessionOk && <span className="ws-chip warn" title="No PoE trade session is connected — the site may show a login page and captures can silently fail. Connect it in Settings → Accounts.">no session</span>}
              {activeNode && (activeNode.slug || activeNode.q
                ? <>
                    <span className="ws-chip ok">{activeNode.q ? 'from item' : 'captured'}</span>
                    {runsLive(activeNode) && <span className="ws-chip live">live</span>}
                    {reprice.state === 'reprice' && <button type="button" className="ws-chip act" title={`Re-run this search priced in ${reprice.offer.text} and save it`} onClick={reprice.apply}>
                      <Cur id={reprice.offer.currency} size={14} />Reprice in {reprice.offer.text}</button>}
                    {reprice.state === 'find' && <button type="button" className="ws-chip find" title="Check whether this search is cheaper in another currency" onClick={reprice.find}>Find cheapest</button>}
                    {reprice.state === 'checking' && <span className="ws-chip" role="status">Checking…</span>}
                    {reprice.state === 'cheapest' && <span className="ws-chip ok" role="status">Already cheapest</span>}
                    {relax.state === 'idle' && relax.preview && (
                      <button type="button"
                        className={`ws-chip ${relax.emptyExact ? 'act' : 'find'}`}
                        title="Broaden this search to similar items"
                        onClick={relax.apply}
                      >
                        Close enough
                      </button>
                    )}
                    {relax.state === 'checking' && <span className="ws-chip" role="status">Relaxing…</span>}
                    {relax.authRequired && (
                      <button
                        type="button"
                        className="ws-chip act"
                        disabled={relax.connecting}
                        title="Connect your Path of Exile account and retry Close enough"
                        onClick={relax.reconnect}
                      >
                        {relax.connecting ? 'Connecting…' : 'Connect PoE account'}
                      </button>
                    )}
                    {(relax.state === 'relaxed' || relax.state === 'empty') && (
                      <>
                        <span className={`ws-chip ${relax.state === 'relaxed' ? 'ok' : ''}`} role="status">
                          {relax.state === 'relaxed' ? 'Relaxed' : 'No matches'}
                        </span>
                        {relax.level === 1 && relax.summary?.canRelaxFurther && (
                          <button type="button"
                            className="ws-chip find"
                            title="Broaden this search further"
                            onClick={relax.further}
                          >
                            Relax further
                          </button>
                        )}
                        <button type="button" className="ws-chip find" title="Return to the exact search" onClick={relax.reset}>Exact</button>
                      </>
                    )}
                  </>
                : <span className="ws-chip">build your search — it captures automatically</span>)}
              <span className="spacer" />
              {activeUrl && <button type="button" className="ws-mini on" title="Copy link" aria-label="Copy link" onClick={() => copyText(activeUrl)}>⧉</button>}
              {activeUrl && <button type="button" className="ws-mini on" title="Open in window" aria-label="Open in window" onClick={() => openTrade(activeUrl)}>↗</button>}
              <button type="button" className="ws-mini on" title="Reload" aria-label="Reload" onClick={() => bumpNonce(activeNodeId)}>↻</button>
            </div>
            <div className={`ws-progress ${navState.loading || held ? 'on' : ''}`} aria-hidden="true" />
            {waitS > 0 && <div className="notice ws-limit" role="status"><b>The trade site is limiting requests</b><span className="muted"> {held || reopens === windowKey ? 'This search opens' : 'Search again'} in {waitS} s.</span></div>}
            {!SNAP && held && !waitS && cooling && <PaceCountdown />}
            {!SNAP && poolState.items.map(entry => (
              <PooledWebview key={entry.key} entry={entry} active={entry.key === activePoolKey} onRef={onPoolRef} />
            ))}
          </>
        ) : (
          <div className="ws-overlay">
            <p className="muted">The embedded trade window is desktop-only. Add searches here and open them in a browser tab.
              {activeNode?.slug && <><br /><button type="button" className="btn small primary" onClick={() => openTrade(tradeUrl(activeNode, league, false))}>Open “{activeNode.name}” in a tab</button></>}
            </p>
          </div>
        )}
      </section>
      {menu && <ContextMenu at={menu.at} items={menuItems} onClose={() => setMenu(null)} />}
    </div>
  )
}
