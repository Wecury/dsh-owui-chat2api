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

// Resolved per call, not at import: a test (or a host that moves DSH_HOME) gets its
// own file, and the cached contents below are keyed by the same path so two homes
// can never share a cache entry.
function controlFile() {
  return path.join(process.env.DSH_HOME || DSH_HOME, 'dsh-owui-chat2api-control.json')
}

// The knobs this plugin also declares to DSH as its settings-row schema
// (lib/index.js `Config`). Same names, same defaults: the row and the panel are
// two ways to reach one store, so a value typed in either place lands in the
// control file and shows up in both.
export const ROW_DEFAULTS = Object.freeze({
  chat2apiDir: '',
  baseUrl: 'https://your-open-webui.example.com',
  host: '127.0.0.1',
  port: 8000,
  autoStart: true,
  // How many days of call history to keep. 365 is what the python half has always
  // defaulted to (DSH_OWUI_USAGE_RETENTION_DAYS), so exposing the knob does not
  // silently shorten anyone's history - a shorter window has to be typed in.
  retentionDays: 365,
  // Empty is the default and means "no inbound key", which is right for a loopback
  // bind. It is a row knob too, because the case it exists for - a port the LAN can
  // reach - is exactly the case where someone is configuring the plugin by hand.
  apiKey: '',
})
const ROW_KEYS = Object.keys(ROW_DEFAULTS)

// The knobs the settings row owns. lib/config-store.js writes these through the
// config editor when the host offers one, so they live in the profile (and show up
// in Settings > Plugins) instead of in this plugin's private control file.
export const KNOB_KEYS = ROW_KEYS.slice()

// What the control file keeps once the knobs live in the row: state that is not a
// setting a user edits - the fingerprint a confirmed chat2apiDir was blessed with,
// and the models switched off in the panel.
export const FILE_ONLY_KEYS = ['chat2apiDirHash', 'disabledModels']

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
  retentionDays: 365, // 0 = keep everything
  // Models the user switched OFF in the model page. Stored here rather than as "just
  // don't declare it in settings.yaml", because the sync's job is to make settings
  // match the backend - without this list the next sync would re-declare the model and
  // silently undo the switch. An id leaves the list the moment it is switched back on.
  disabledModels: [],
  // Key the proxy requires on inbound requests. Empty means "no key", which is the
  // right default for a loopback bind. It exists because the origin gate only stops
  // other web pages - it does nothing for a port the LAN can reach, and that case is
  // the operator's to declare.
  apiKey: '',
})

// The plugin row's own config (lib/index.js `Config`), when DSH mounted this
// bundle with one. It is a THIRD layer, and it exists so the five knobs are also
// visible in Settings > Plugins where every other plugin shows its settings.
//
// Precedence, and why: a field the row leaves at its declared default is treated
// as "not set there", so the control file (the panel) decides - the panel is the
// complete editor and the only place that can show the resolved directory, the
// fingerprint state and the runtime. A field the row sets to something else is an
// explicit, visible override, and the row wins; the panel then shows that field
// locked with the reason instead of pretending a save took effect.
let rowLayer = null

export function setRowLayer(row) {
  rowLayer = (row && typeof row === 'object') ? row : null
}

// Read one knob off the row layer, unwrapping the `{ get() }` accessor that
// schemastery gives a `.volatile()` field. Volatile means an edit applies in
// place: the object is mutated instead of the plugin being restarted, which
// matters here because a restart tears down `apply` and would kill the python
// child that this plugin exists to manage.
function rowValue(key) {
  if (!rowLayer) return undefined
  let v = rowLayer[key]
  if (v && typeof v === 'object' && typeof v.get === 'function') { try { v = v.get() } catch (e) { return undefined } }
  if (v === undefined || v === null) return undefined
  // Coerce by the type the default declares, so a row layer that arrives with
  // stringified values cannot turn `autoStart: false` into the truthy "false".
  const kind = typeof ROW_DEFAULTS[key]
  if (kind === 'number') return Number(v) || undefined
  if (kind === 'boolean') return !(v === false || v === 0 || v === 'false' || v === '0' || v === '')
  return String(v)
}

// Which knobs the row overrides, i.e. holds a value different from the default it
// declares. The panel needs this to lock those fields with a reason.
export function rowOverrides() {
  const out = {}
  for (const k of ROW_KEYS) {
    const v = rowValue(k)
    if (v === undefined) continue
    if (String(v) !== String(ROW_DEFAULTS[k])) out[k] = v
  }
  return out
}

// The control file's own contents (defaults + whatever the panel last wrote). Cached
// because it is read on every /api/status poll; the row layer is deliberately NOT
// cached into it, see loadConfig().
let fileConfig = null
let fileConfigAt = ''

function readFileConfig() {
  const at = controlFile()
  if (fileConfig && fileConfigAt === at) return fileConfig
  const next = defaultConfig()
  try {
    const parsed = JSON.parse(fs.readFileSync(at, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      for (const k of Object.keys(next)) if (parsed[k] !== undefined) next[k] = parsed[k]
    }
  } catch (e) { /* keep defaults */ }
  fileConfig = next
  fileConfigAt = at
  return next
}

export function loadConfig() {
  const merged = Object.assign({}, readFileConfig())
  // The row layer is re-read on every call rather than folded into the cache: a
  // `.volatile()` field changes in place WITHOUT rerunning apply(), so a cached
  // merge would keep serving the value from before the edit until the plugin
  // restarted - which is the exact behaviour volatile exists to avoid.
  const over = rowOverrides()
  for (const k of Object.keys(over)) merged[k] = over[k]
  return merged
}

// Disabled models: a list of non-empty strings, de-duplicated and sorted so the file
// does not churn on every save. Anything else in the array is dropped rather than
// carried: this list decides which models DSH is told about, so a malformed entry
// must not become a model id.
function normaliseDisabledModels(raw) {
  const list = Array.isArray(raw) ? raw : []
  const seen = []
  for (const id of list) {
    if (typeof id !== 'string') continue
    const s = id.trim()
    if (s && seen.indexOf(s) === -1) seen.push(s)
  }
  seen.sort()
  return seen
}

export function saveConfig(patch) {
  const base = loadConfig()
  // The control file's OWN values, without the row layer on top: a refused key must
  // keep what the panel last had, not a copy of the row's value. Writing the row's
  // value to disk would leave a ghost - clearing the row later would resurrect it as
  // if the panel had chosen it.
  const fileBase = readFileConfig()
  const next = defaultConfig()
  for (const k of Object.keys(next)) next[k] = (patch && patch[k] !== undefined) ? patch[k] : base[k]
  // A field the settings row overrides cannot be changed from the panel: writing it
  // here would either be silently undone on the next load (the row wins) or, worse,
  // look saved. Keep the control file's own value and report the key to the caller.
  const over = rowOverrides()
  for (const k of Object.keys(over)) next[k] = fileBase[k]
  next.chat2apiDir = String(next.chat2apiDir || '').trim()
  next.chat2apiDirHash = String(next.chat2apiDirHash || '').trim()
  next.baseUrl = String(next.baseUrl || '').trim()
  next.host = String(next.host || '127.0.0.1').trim() || '127.0.0.1'
  next.port = Number(next.port) || 8000
  next.autoStart = !!next.autoStart
  // Retention: a whole number of days, 0 meaning "keep everything". Negative, empty or
  // nonsense values fall back to the default rather than being written as-is, since the
  // python side turns this straight into a DELETE cutoff.
  const rawRetention = next.retentionDays
  const rd = (rawRetention === null || rawRetention === undefined || String(rawRetention).trim() === '')
    ? NaN
    : Math.floor(Number(rawRetention))
  next.retentionDays = Number.isFinite(rd) && rd >= 0 ? rd : ROW_DEFAULTS.retentionDays
  // Disabled models: a list of non-empty strings, de-duplicated and sorted so the file
  // does not churn on every save. Anything else in the array is dropped rather than
  // carried: this list decides which models DSH is told about, so a malformed entry
  // must not become a model id.
  next.disabledModels = normaliseDisabledModels(next.disabledModels)
  // The inbound key, if any. Whitespace is stripped because a trailing space is
  // invisible in the panel and would make every caller's key look wrong.
  next.apiKey = typeof next.apiKey === 'string' ? next.apiKey.trim() : ''
  // The fingerprint only means something for the directory it was taken from: a
  // patch that changes chat2apiDir without re-confirming must not inherit the old
  // hash (that would let one confirmed path bless another).
  if (next.chat2apiDir !== String(base.chat2apiDir || '').trim()) next.chat2apiDirHash = ''
  fileConfig = next
  fileConfigAt = controlFile()
  try { fs.writeFileSync(controlFile(), JSON.stringify(next, null, 2) + '\n', 'utf8') } catch (e) { /* best effort */ }
  return Object.assign({}, next, over)
}

// The patch keys a save had to refuse because the settings row owns them. The panel
// turns each into "locked: set in Settings > Plugins" instead of a silent no-op.
// Only meaningful in the fallback layout, where the row is a separate layer on top
// of the control file; once lib/config-store.js writes the knobs through the row
// there is one store and nothing to lock.
export function refusedByRow(patch) {
  const over = rowOverrides()
  return Object.keys(patch || {}).filter((k) => over[k] !== undefined)
}

// Drop knob values the control file used to hold. After a save goes through the
// config editor the control file is no longer their home; keeping old copies would
// resurrect them if the row entry were ever removed. Idempotent.
export function clearFileKnobs() {
  const cur = readFileConfig()
  const next = defaultConfig()
  for (const k of FILE_ONLY_KEYS) next[k] = cur[k]
  fileConfig = next
  fileConfigAt = controlFile()
  try { fs.writeFileSync(controlFile(), JSON.stringify(next, null, 2) + '\n', 'utf8') } catch (e) { /* best effort */ }
  return Object.assign({}, next)
}

// Persist only the file-owned keys (chat2apiDirHash, disabledModels). Used when the
// knobs themselves were written through the config editor: copying the row's values
// into the control file as well would leave ghosts that reappear if the row entry is
// ever removed.
export function saveInternalConfig(patch) {
  const next = Object.assign({}, readFileConfig())
  const p = patch || {}
  if (p.chat2apiDirHash !== undefined) next.chat2apiDirHash = String(p.chat2apiDirHash || '').trim()
  if (p.disabledModels !== undefined) next.disabledModels = normaliseDisabledModels(p.disabledModels)
  fileConfig = next
  fileConfigAt = controlFile()
  try { fs.writeFileSync(controlFile(), JSON.stringify(next, null, 2) + '\n', 'utf8') } catch (e) { /* best effort */ }
  return Object.assign({}, next)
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
