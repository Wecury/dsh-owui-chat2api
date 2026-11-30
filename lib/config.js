// lib/config.js - control-file config + shared paths (HOST half).
//
// Owns the plugin's persistent knobs (chat2apiDir / baseUrl / host / port /
// autoStart) stored in <DSH_HOME>/dsh-owui-chat2api-control.json, plus the
// path constants and directory helpers every other lib module needs. Split
// out of index.js (refactor step 5); behaviour is unchanged.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const CHAT2API_DIR = path.join(PACKAGE_ROOT, 'chat2api')
export const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CONTROL_FILE = path.join(DSH_HOME, 'dsh-owui-chat2api-control.json')

// A fresh, opened-source install ships a placeholder baseUrl; treat it (and
// obviously bogus values) as "not configured" so autostart does not launch a
// proxy against a URL nobody can reach.
export function baseUrlUnset(cfg) {
  const s = String((cfg && cfg.baseUrl) || '').trim().toLowerCase()
  return !s || s === 'https://your-open-webui.example.com' || /^(https?:\/\/)?(your-|example\.|<)/.test(s)
}

const defaultConfig = () => ({
  // Empty = run the copy bundled with THIS package (PACKAGE_ROOT/chat2api), which is
  // the right answer for every normal install: the python half ships inside the
  // package, so nobody has to type a path. Only a developer pointing at a separate
  // checkout sets it, and then it is a deliberate, visible override.
  chat2apiDir: '',
  // Fingerprint of the file a custom chat2apiDir points at, recorded when the user
  // confirms it in the panel. A custom dir is only honoured while the file still
  // hashes to this value, so a control file rewritten behind the user's back (the
  // P0 exploit path, or a stale config restored from a backup) cannot silently
  // swap in a different script. Empty = no confirmation on record.
  chat2apiDirHash: '',
  baseUrl: 'https://your-open-webui.example.com', // set to your Open WebUI instance
  host: '127.0.0.1',
  port: 8000,
  autoStart: true, // bundled proxy starts with DSH; panel Start/Stop still available
})

let config = null

export function loadConfig() {
  if (config) return config
  config = defaultConfig()
  try {
    const parsed = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      for (const k of Object.keys(config)) if (parsed[k] !== undefined) config[k] = parsed[k]
    }
  } catch (e) { /* keep defaults */ }
  return config
}

export function saveConfig(patch) {
  const base = loadConfig()
  const next = defaultConfig()
  for (const k of Object.keys(next)) next[k] = (patch && patch[k] !== undefined) ? patch[k] : base[k]
  next.chat2apiDir = String(next.chat2apiDir || '').trim()
  next.chat2apiDirHash = String(next.chat2apiDirHash || '').trim()
  next.baseUrl = String(next.baseUrl || '').trim()
  next.host = String(next.host || '127.0.0.1').trim() || '127.0.0.1'
  next.port = Number(next.port) || 8000
  next.autoStart = !!next.autoStart
  // The fingerprint only means something for the directory it was taken from: a
  // patch that changes chat2apiDir without re-confirming must not inherit the old
  // hash (that would let one confirmed path bless another).
  if (next.chat2apiDir !== String(base.chat2apiDir || '').trim()) next.chat2apiDirHash = ''
  config = next
  try { fs.writeFileSync(CONTROL_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8') } catch (e) { /* best effort */ }
  return next
}

// The package name, used to recognise the OLD manual-install layout below. Read from
// package.json so renaming the package cannot desync the check.
let pkgName = 'dsh-owui-chat2api'
try { pkgName = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).name || pkgName } catch (e) { /* keep the fallback */ }

// The old install flow (pack.ps1 before 0.10.1) copied the repo into
// <DSH_HOME>/plugins/<name>-<version> and pointed the profile at that copy. A
// control file saved back then still points inside it, and switching to the packaged
// layout never refreshes that value - so the proxy would silently keep running the old
// python forever (and the panel's effort scan would keep returning old results).
// That exact layout is therefore treated as "no override"; a deliberate override is a
// checkout somewhere else.
const LEGACY_INSTALL_COPY = new RegExp(
  '[\\\\/]plugins[\\\\/]' + pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-[^\\\\/]+[\\\\/]chat2api[\\\\/]?$',
  'i'
)

function hasEntry(dir) {
  try { return fs.existsSync(path.join(dir, 'chat2api.py')) } catch (e) { return false }
}

// Fingerprint of the script a custom chat2apiDir would run: the sha256 of its
// chat2api.py. Recorded when the user confirms the directory in the panel and
// re-checked before every start, so the file cannot be swapped afterwards.
export function dirFingerprint(dir) {
  try {
    const file = path.join(dir, 'chat2api.py')
    const buf = fs.readFileSync(file)
    return createHash('sha256').update(buf).digest('hex')
  } catch (e) { return '' }
}

// A custom dir must be an absolute path the user typed deliberately. Relative
// paths, UNC shares and anything containing a NUL are refused: they either
// resolve against an unpredictable cwd (so the same config starts different code
// on different runs) or point at a network location this process cannot vouch for.
export function customDirProblem(dir) {
  const s = String(dir || '').trim()
  if (!s) return ''
  if (s.indexOf('\u0000') !== -1) return 'path contains a NUL byte'
  if (!path.isAbsolute(s)) return 'path is not absolute'
  if (/^[\\\\/]{2}/.test(s)) return 'UNC paths are not supported'
  return ''
}

// Where the python half actually runs from, and why. The panel shows this, so a
// configured path is never a mystery. `source` is one of:
//   bundled             - nothing configured: the copy shipped inside this package
//   custom              - absolute, exists, and its fingerprint matches the one
//                         recorded when the user confirmed it
//   custom-unconfirmed  - configured but never confirmed (no fingerprint on record)
//   custom-changed      - confirmed once, but chat2api.py changed since
//   custom-invalid      - not an absolute path (relative / UNC / NUL byte)
//   bundled-stale       - the configured path is an old install copy; ignored
//   bundled-missing     - the configured path has no chat2api.py; ignored
// Only `custom` is ever executed; every other non-bundled source falls back to
// the bundled copy so a tampered config cannot point the spawn somewhere else.
export function dirInfo(cfg) {
  const configured = String((cfg && cfg.chat2apiDir) || '').trim()
  if (!configured) return { dir: CHAT2API_DIR, source: 'bundled', configured: '', fingerprint: '' }
  if (LEGACY_INSTALL_COPY.test(configured)) {
    return { dir: CHAT2API_DIR, source: hasEntry(configured) ? 'bundled-stale' : 'bundled-missing', configured, fingerprint: '' }
  }
  const problem = customDirProblem(configured)
  if (problem) return { dir: CHAT2API_DIR, source: 'custom-invalid', configured, fingerprint: '', problem }
  if (!hasEntry(configured)) return { dir: CHAT2API_DIR, source: 'bundled-missing', configured, fingerprint: '' }
  const fingerprint = dirFingerprint(configured)
  const recorded = String((cfg && cfg.chat2apiDirHash) || '').trim()
  if (!recorded) return { dir: CHAT2API_DIR, source: 'custom-unconfirmed', configured, fingerprint }
  if (recorded !== fingerprint) return { dir: CHAT2API_DIR, source: 'custom-changed', configured, fingerprint }
  return { dir: configured, source: 'custom', configured, fingerprint }
}

// Record the user's explicit confirmation of the current custom dir. Returns the
// saved config; the panel calls this from the "confirm" button next to the field.
export function confirmCustomDir() {
  const cfg = loadConfig()
  const configured = String(cfg.chat2apiDir || '').trim()
  const problem = customDirProblem(configured)
  if (!configured) throw new Error('no chat2apiDir is configured')
  if (problem) throw new Error('chat2apiDir ' + problem)
  if (!hasEntry(configured)) throw new Error('no chat2api.py in ' + configured)
  return saveConfig({ chat2apiDir: configured, chat2apiDirHash: dirFingerprint(configured) })
}

// The one place that decides whether python may run at all. Every spawn path
// (proxy start, login, effort scan) goes through this: only a directory
// lib/config.js resolved to 'custom' (fingerprint confirmed) or 'bundled' is
// executable. Anything else returns the reason, which the panel shows verbatim -
// never a silent fallback to a different script.
// -> { ok: true, dir } | { ok: false, dir, message }
export function runnableDir(cfg) {
  const info = dirInfo(cfg)
  if (info.source === 'custom' || info.source === 'bundled') return { ok: true, dir: info.dir }
  const why = {
    'custom-unconfirmed': 'the custom chat2api directory has not been confirmed yet - press "Confirm directory" in the panel',
    'custom-changed': 'chat2api.py changed since the custom directory was confirmed - re-confirm it in the panel',
    'custom-invalid': 'the custom chat2api directory is invalid (' + (info.problem || 'not an absolute path') + ')',
    'bundled-stale': 'the configured chat2api directory is an old install copy - clear it to use the bundled one',
    'bundled-missing': 'no chat2api.py in the configured chat2api directory',
  }[info.source] || ('the chat2api directory is unusable (' + info.source + ')')
  return { ok: false, dir: info.dir, message: why }
}
