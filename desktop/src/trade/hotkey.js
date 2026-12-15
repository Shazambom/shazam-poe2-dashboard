// Global focus hotkey (default Ctrl/Cmd+G). System-wide: raises Arbiter from the
// background straight onto Trading → Live and focuses the newest ping's button, so the
// user can act the instant they hear the ping. Re-bindable; fails gracefully if the combo
// is already taken by another app.
'use strict'
const { ignored } = require('../ignored.js')
const { globalShortcut } = require('electron')

let current = null

function fire(getWin) {
  const w = getWin && getWin()
  if (!w) return
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
  try { w.webContents.send('hotkey:focus-live') } catch (e) { ignored('hotkey:send-focus', e) }
}

const register = (getWin, combo) => { try { return globalShortcut.register(combo, () => fire(getWin)) } catch { return false } }

const SAFE_MOD = /^(CommandOrControl|Control|Ctrl|Command|Cmd|Alt|Option|AltGr|Super|Meta)$/i
const SAFE_FKEY = /^F([1-9]|1[0-9]|2[0-4])$/i

// Bare keys (e.g. 'A', 'Escape') and Shift-only combos (e.g. 'Shift+A') hijack normal typing OS-wide.
// Require a non-Shift modifier (Ctrl/Cmd/Alt/Meta) or a function key (F1-F24).
function isSafeHotkey(combo) {
  if (typeof combo !== 'string') return false
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return false
  const key = parts[parts.length - 1]
  const mods = parts.slice(0, -1)
  return SAFE_FKEY.test(key) || mods.some((m) => SAFE_MOD.test(m))
}

// Returns { ok, combo }. ok=false means the combo was rejected or the OS refused it (already in use);
// the previous combo, which Settings keeps showing and main keeps saved, stays registered.
function registerHotkey(getWin, combo) {
  if (!isSafeHotkey(combo)) return { ok: false, combo }
  const previous = current
  if (current) { try { globalShortcut.unregister(current) } catch (e) { ignored('hotkey:unregister', e) } current = null }
  const ok = register(getWin, combo)
  if (ok) current = combo
  else if (previous && register(getWin, previous)) current = previous
  return { ok, combo }
}

const DEFAULT_HOTKEY = 'CommandOrControl+G'

// The combo registered right now, or null (none started, or the OS refused it).
const registeredHotkey = () => current

// State reported by hotkey:get: the registered combo (or null), the saved/default combo, and whether it is active.
const hotkeyState = (saved) => ({
  combo: current,
  saved: isSafeHotkey(saved) ? saved : DEFAULT_HOTKEY,
  registered: current !== null,
})

function unregisterAll() { try { globalShortcut.unregisterAll() } catch (e) { ignored('hotkey:unregister-all', e) } current = null }
module.exports = { DEFAULT_HOTKEY, isSafeHotkey, registerHotkey, registeredHotkey, hotkeyState, unregisterAll }
