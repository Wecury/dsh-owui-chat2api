// lib/config-store.js - where the plugin's knobs are actually persisted (HOST half).
//
// DSH's contract (references/configuration.md) is that a plugin never rewrites the
// profile's cordis.patch.yml itself: it hands a config editor its loader entry and a
// change function, and the editor validates and serializes the write. The payoff is
// that the knobs live where every other plugin's settings live, so Settings > Plugins
// shows them and clearing one here is a real change instead of a second copy.
//
// The host does not always offer that seam (older DSH, a bare composition without a
// config editor). In that case this module says so and lib/config.js keeps writing the
// private control file - the old behaviour, not a silent half-save. Whatever happens,
// the caller learns which one it got through `configSeam()`.

import {
  KNOB_KEYS, FILE_ONLY_KEYS, loadConfig, saveConfig, saveInternalConfig, clearFileKnobs,
  dirFingerprint, confirmCustomDir, setRowLayer,
} from './config.js'

let seam = null
let migrated = false

// Wire the host's services in. Both are optional on purpose: a missing credentials
// service must not stop the panel from saving a port number.
export function setConfigSeam(next) {
  const s = next || null
  seam = s && s.entry !== undefined && s.editor ? { entry: s.entry, editor: s.editor } : null
}

// 'row' = knobs go through the config editor; 'file' = the private control file.
export function configSeam() {
  return { store: seam ? 'row' : 'file' }
}

function split(patch) {
  const p = patch && typeof patch === 'object' ? patch : {}
  const knobs = {}
  const internal = {}
  for (const k of KNOB_KEYS) if (p[k] !== undefined) knobs[k] = p[k]
  for (const k of FILE_ONLY_KEYS) if (p[k] !== undefined) internal[k] = p[k]
  return { knobs, internal }
}

// Persist a validated patch. Resolves to { ok, config } or { ok: false, message }.
// A rejection from the editor is reported with its own message: claiming "saved"
// when the host refused the row is worse than failing the save.
export async function persistConfig(patch) {
  const { knobs, internal } = split(patch)
  if (!seam) {
    // No config editor: the control file holds everything, exactly as before.
    return { ok: true, config: saveConfig(patch || {}) }
  }
  if (Object.keys(knobs).length) {
    let savedRow = null
    try {
      savedRow = await seam.editor.edit(seam.entry, (current) => Object.assign({}, current, knobs))
    } catch (e) {
      return { ok: false, message: 'DSH refused the configuration change: ' + String((e && e.message) || e) }
    }
    // Read back through the same layer every other reader uses, so an editor that
    // returns a fresh object (rather than mutating the volatile one) is reflected
    // immediately instead of on the next poll.
    if (savedRow && typeof savedRow === 'object') setRowLayer(savedRow)
    if (!migrated) {
      // The knobs are in the profile now; stop keeping copies in the control file.
      migrated = true
      try { clearFileKnobs() } catch (e) { /* best effort */ }
    }
  }
  if (Object.keys(internal).length) saveInternalConfig(internal)
  return { ok: true, config: loadConfig() }
}

// Confirm the chat2apiDir currently configured. The directory goes through the row
// like every knob; the fingerprint stays in the control file because it is state, not
// a setting. Async because a row write is; without the seam the old sync path runs.
export async function confirmCustomDirThroughHost() {
  if (!seam) return confirmCustomDir()
  const cfg = loadConfig()
  const configured = String(cfg.chat2apiDir || '').trim()
  if (!configured) throw new Error('no chat2apiDir is configured')
  const result = await persistConfig({
    chat2apiDir: configured, chat2apiDirHash: dirFingerprint(configured),
  })
  if (!result.ok) throw new Error(result.message)
  return result.config
}
