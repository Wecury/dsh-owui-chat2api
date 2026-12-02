// lib/settings-io.js - read and write the settings document the host reads (HOST half).
//
// Every writer in this plugin goes through here so the backup/verify contract lives
// in one place: a patch that would lose the user's file is worse than a patch that
// refuses, and a second copy of this logic is a second chance to get it wrong.
//
// Which file that is depends on the DSH flavour:
//   - classic DSH keeps the providers in <DSH_HOME>/settings.yaml;
//   - DSH NEXT imports settings.yaml into the active profile once and from then on
//     keeps the configuration in <profile>/cordis.patch.yml, with settings.yaml gone.
//     On such an install, writing settings.yaml changes nothing that is in force, and
//     reading it reports "no provider" for a provider that is right there.
// So the document is resolved, not assumed: an existing settings.yaml wins, otherwise
// the active profile's patch file, otherwise the settings.yaml a fresh install would
// create. See settingsPath().

import fs from 'node:fs'
import path from 'node:path'
import { DSH_HOME } from './config.js'

export function dshHome() {
  return process.env.DSH_HOME || DSH_HOME
}

// The active profile's patch file, or null. Only directories under the current
// DSH_HOME count: a test that points DSH_HOME at a temp dir must not fall through to
// the real profile of the machine running it.
export function profilePatchPath(home = dshHome()) {
  const dirs = []
  if (process.env.DSH_PROFILE_DIR) dirs.push(process.env.DSH_PROFILE_DIR)
  if (process.env.DSH_PROFILE) dirs.push(path.join(home, 'profiles', process.env.DSH_PROFILE))
  for (const dir of dirs) {
    const at = path.resolve(dir)
    if (at !== path.resolve(home) && !at.startsWith(path.resolve(home) + path.sep)) continue
    const p = path.join(at, 'cordis.patch.yml')
    if (fs.existsSync(p)) return p
  }
  return null
}

// Kept as a function, not a constant, so tests can point DSH_HOME at a temp dir.
export function settingsPath() {
  const home = dshHome()
  const classic = path.join(home, 'settings.yaml')
  if (fs.existsSync(classic)) return classic
  return profilePatchPath(home) || classic
}

// -> { ok: true, text, fresh } | { ok: false, message }
// `fresh` means "there was no file", which is normal on a current DSH and must not
// be reported to the user as a problem.
export function readSettings() {
  const p = settingsPath()
  try {
    return { ok: true, text: fs.readFileSync(p, 'utf8'), fresh: false }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, text: '', fresh: true }
    return { ok: false, message: 'cannot read ' + p + ': ' + String((e && e.message) || e) }
  }
}

// How many timestamped backups of one tag to keep. The file is small, but <DSH_HOME>
// is a directory the user looks at, and an unbounded pile of backups is noise.
const KEEP_BACKUPS = 4

// Write a patched document, backing up the previous one first. `tag` names the kind
// of change ('reasoning', 'models') so a later reader can tell where a backup came
// from. An unchanged document is not written at all: a no-op save must not create a
// backup, or the history fills with copies that differ by nothing.
// -> { ok: true, written: bool, backup: string|null } | { ok: false, message }
export function writeSettings(text, { tag = 'edit', before = '' } = {}) {
  const p = settingsPath()
  if (typeof text !== 'string') return { ok: false, message: 'refusing to write a non-string settings document' }
  if (typeof before === 'string' && before === text) return { ok: true, written: false, backup: null }
  const dir = path.dirname(p)
  let backup = null
  try {
    // Only back up a file that exists: a fresh install has nothing to lose.
    if (fs.existsSync(p)) {
      const prev = fs.readFileSync(p, 'utf8')
      if (prev === text) return { ok: true, written: false, backup: null }
      backup = p + '.bak-' + tag + '-' + new Date().toISOString().replace(/[:.]/g, '-')
      fs.writeFileSync(backup, prev, 'utf8')
      pruneBackups(dir, path.basename(p), tag)
    }
  } catch (e) {
    return { ok: false, message: 'settings backup failed: ' + String((e && e.message) || e) }
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(p, text, 'utf8')
  } catch (e) {
    return { ok: false, message: 'settings write failed: ' + String((e && e.message) || e) }
  }
  return { ok: true, written: true, backup }
}

function pruneBackups(dir, base, tag) {
  try {
    const prefix = base + '.bak-' + tag + '-'
    const olds = fs.readdirSync(dir).filter((f) => f.indexOf(prefix) === 0).sort()
    olds.slice(0, Math.max(0, olds.length - KEEP_BACKUPS))
      .forEach((f) => { try { fs.unlinkSync(path.join(dir, f)) } catch (e) { /* ignore */ } })
  } catch (e) { /* best effort: a full directory must not fail the save */ }
}
