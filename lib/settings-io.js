// lib/settings-io.js - read and write <DSH_HOME>/settings.yaml (HOST half).
//
// Every writer in this plugin goes through here so the backup/verify contract lives
// in one place: a patch that would lose the user's file is worse than a patch that
// refuses, and a second copy of this logic is a second chance to get it wrong.
//
// A current DSH imports settings.yaml into the active profile once and renames it to
// settings.yaml.imported, so the file is usually ABSENT and that is not an error -
// writers start from an empty document and DSH merges it back on its next start.

import fs from 'node:fs'
import path from 'node:path'
import { DSH_HOME } from './config.js'

// Kept as a function, not a constant, so tests can point DSH_HOME at a temp dir.
export function settingsPath() {
  return path.join(process.env.DSH_HOME || DSH_HOME, 'settings.yaml')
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
      pruneBackups(dir, tag)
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

function pruneBackups(dir, tag) {
  try {
    const prefix = 'settings.yaml.bak-' + tag + '-'
    const olds = fs.readdirSync(dir).filter((f) => f.indexOf(prefix) === 0).sort()
    olds.slice(0, Math.max(0, olds.length - KEEP_BACKUPS))
      .forEach((f) => { try { fs.unlinkSync(path.join(dir, f)) } catch (e) { /* ignore */ } })
  } catch (e) { /* best effort: a full directory must not fail the save */ }
}
