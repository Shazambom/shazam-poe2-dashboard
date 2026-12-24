'use strict'
const { contextBridge, ipcRenderer } = require('electron')

// One subscribe helper: returns (cb) => unsubscribe for a main→renderer channel.
const sub = (ch) => (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h) }

// The web app checks for this to swap the extension instructions for a native
// one-click connect (see AccountsPanel.jsx).
contextBridge.exposeInMainWorld('poe2desktop', {
  connectSession: () => ipcRenderer.invoke('poe-connect'),
  disconnectSession: () => ipcRenderer.invoke('poe-disconnect'),
  getVersion: () => ipcRenderer.invoke('app-version'),
  // Open the PoE login in the user's real browser (where Cloudflare + Steam work),
  // then they paste POESESSID back. Avoids embedding auth in the app.
  openLogin: () => ipcRenderer.invoke('open-login'),
  // Write a pasted POESESSID into the app's Electron session so the embedded
  // Trade webview is logged in too (paste otherwise only reaches the backend).
  setCookie: (cookie) => ipcRenderer.invoke('poe-set-cookie', cookie),
  // Open a trade-site search in a real logged-in window (shares our PoE session,
  // so live search + whispering work). Several can be open at once.
  openTrade: (url) => ipcRenderer.invoke('open-trade', url),
  // OS notification via the main process (shows as Arbiter; click raises the window + echoes the tag).
  notify: (p) => ipcRenderer.invoke('notify', p),
  onNotifyClick: sub('notify:click'),
  // Seamless in-app auto-update: subscribe to status, trigger a check, install.
  onUpdate: sub('update:status'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  getChannel: () => ipcRenderer.invoke('update:getChannel'),
  setChannel: (beta) => ipcRenderer.invoke('update:setChannel', beta),
  // UI theme: main remembers it for the pre-CSS window backdrop (colour only). A preset is its id; a
  // custom theme is 'custom' plus its own --backdrop hex.
  setTheme: (id, backdrop) => ipcRenderer.invoke('ui:setTheme', String(id), backdrop == null ? undefined : String(backdrop)),

  // Live-search engine (desktop-only). Renderer sends intents; main runs the WS + fetch
  // + teleport against the user's own logged-in session and pushes pings/state back.
  trade: {
    onWebviewNav: sub('trade:webview-nav'),
    onSessionReload: sub('trade:session-reloaded'),
    onTap: sub('trade:tap'),   // the trade tap: the embedded page's own search, listing prices and price options
    listings: (p) => ipcRenderer.invoke('trade:listings', p),   // reprice: a few listings of a search the page ran
    recheck: (p) => ipcRenderer.invoke('trade:recheck', p),   // "Find cheapest": the reprice check on demand (1 search + 2 fetches)
    relax: (p) => ipcRenderer.invoke('trade:relax', p),       // "Close enough": relaxed rare check on demand (1 search + 1 fetch)
    relaxCancel: () => ipcRenderer.invoke('trade:relax-cancel'),   // drop an in-flight relax check without cancelling reprice
    listingsCancel: () => ipcRenderer.invoke('trade:listings-cancel'),   // drop reprice fetches still waiting (row/tab switched)
    startSearch: (itemId, league, slug, type) => ipcRenderer.invoke('trade:start-search', { itemId, league, slug, type }),
    stopSearch: (itemId) => ipcRenderer.invoke('trade:stop-search', { itemId }),
    modLookup: (p) => ipcRenderer.invoke('mods:lookup', p),   // Mods tab: a family's stat ids + the pool's category
    modItem: () => ipcRenderer.invoke('mods:item'),           // Mods tab: the copied item's compact parse (main reads the clipboard)
    teleport: (token, cont) => ipcRenderer.invoke('trade:teleport', { token, continue: cont }),
    // Stash → Strat Calculator: every unique (name + base), and one unique's cheapest unidentified listings.
    uniques: () => ipcRenderer.invoke('trade:uniques'),
    priceQuery: (p) => ipcRenderer.invoke('trade:query-price', p),
    onPing: sub('trade:ping'),
    onEngineState: sub('trade:engine-state'),
    onSearchState: sub('trade:search-state'),   // per-search: live | auth | reconnecting | error
    onEngineError: sub('trade:engine-error'),   // budget / rate errors
    onFocusLive: sub('hotkey:focus-live'),
    // ExiledExchange2 History (batch 3): main pushes one IngestIntent per copied item; the renderer acks.
    onIngest: sub('trade:ingest'),
    ingestAck: (ack) => ipcRenderer.send('trade:ingest-ack', ack),
  },
  ws: { onFlush: sub('ws:flush'), flushed: () => ipcRenderer.send('ws:flushed'), exportFile: (name, text) => ipcRenderer.invoke('ws:export-file', { name, text }) },
  // Trading → Sales: fetch the trade site's Merchant History for a league (main: session + budget + ledger).
  sales: { fetch: (league) => ipcRenderer.invoke('sales:fetch', { league }) },
  // Stash → Currency tab auto-sync: look (network, spare: 0.7) and apply (loopback POST /api/capital/tab).
  currencyTab: {
    look: (p) => ipcRenderer.invoke('currency-tab:look', p),
    apply: (p) => ipcRenderer.invoke('currency-tab:apply', p),
    cancel: () => ipcRenderer.invoke('currency-tab:cancel'),
  },
  // Stash → Merchant: fetch active Instant Buyout shop listings + inline floor checks (main: session + spare budget).
  merchant: {
    fetch: (p) => ipcRenderer.invoke('merchant:fetch', p),
    priceCheck: (p) => ipcRenderer.invoke('merchant:price-check', p),
    cancel: (opts) => ipcRenderer.invoke('merchant:cancel', opts),
  },
  ee2: {
    setEnabled: (enabled) => ipcRenderer.send('ee2:set-enabled', { enabled }),
    setSearchPrefs: (p) => ipcRenderer.send('ee2:set-search', { waystoneStats: p?.waystoneStats !== false }),
    status: () => ipcRenderer.invoke('ee2:status'),
  },
  // PoE 2 Client.txt passive auto-timer events (area-gen, zone, afk-on, afk-off — never whisper text).
  clientLog: {
    onEvent: sub('client-log:event'),
    onStatus: sub('client-log:status'),
    status: () => ipcRenderer.invoke('client-log:status'),
  },
  // DEV / BETA ONLY (main refuses on stable packaged builds): push fixtures through the real main pipelines.
  dev: {
    ee2Item: (item) => ipcRenderer.invoke('dev:ee2-item', item),
    clientLogLine: (line) => ipcRenderer.invoke('dev:client-log-line', line),
  },
  // Batch 1 bridges. diag.log: the renderer's one narrow telemetry path (allow-listed markers,
  // clamped + budgeted in main, beta/dev-gated). clipboard.classify: main reads + classifies the
  // clipboard and returns ONLY the classification. ws: main asks for a flush before quitting.
  diag: { log: (marker, line) => ipcRenderer.invoke('diag:log', { marker, line }) },
  clipboard: { classify: () => ipcRenderer.invoke('clipboard:classify') },
  // "Report a problem": package one sealed report file, drag it out of the window, reveal it, open Discord.
  feedback: {
    package: () => ipcRenderer.invoke('feedback:package'),
    drag: (shortId) => ipcRenderer.invoke('feedback:drag', { shortId }),
    reveal: (shortId) => ipcRenderer.invoke('feedback:reveal', { shortId }),
    discord: () => ipcRenderer.invoke('feedback:discord'),
  },
  // Global focus hotkey config (desktop-only).
  hotkey: {
    get: () => ipcRenderer.invoke('hotkey:get'),
    set: (combo) => ipcRenderer.invoke('hotkey:set', combo),
  },
})
