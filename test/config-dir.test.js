// test/config-dir.test.js - a custom chat2apiDir may only run after confirmation.
//
// The P0 finding (docs/AUDIT-AND-PLAN.md 5.1) had a second half: pointing
// chat2apiDir at an attacker's directory and calling /api/start executed their
// chat2api.py. The origin guard closes the remote path; this closes the "config
// already tampered with" path, because a custom directory is now only executable
// while its chat2api.py still hashes to the value recorded when the user confirmed
// it in the panel.
//
// lib/config.js caches its state in a module-level `config`, so every case imports
// a fresh instance via a unique query string and its own DSH_HOME.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A fake "separate checkout": a directory with a chat2api.py we control.
function fakeCheckout(t, contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-dir-'))
  fs.writeFileSync(path.join(dir, 'chat2api.py'), contents || 'print("hello")\n')
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function freshConfig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-home-'))
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  process.env.DSH_HOME = home
  return import('../lib/config.js?case=' + home.replace(/\\/g, '/'))
}

test('bundled dir: nothing configured means the packaged copy runs', async (t) => {
  const cfg = await freshConfig(t)
  const info = cfg.dirInfo(cfg.loadConfig())
  assert.equal(info.source, 'bundled')
  assert.equal(info.dir, cfg.CHAT2API_DIR)
  assert.deepEqual(cfg.runnableDir(cfg.loadConfig()), { ok: true, dir: cfg.CHAT2API_DIR })
})

test('a custom dir is NOT runnable until it is confirmed', async (t) => {
  const cfg = await freshConfig(t)
  const dir = fakeCheckout(t)
  const saved = cfg.saveConfig({ chat2apiDir: dir })
  assert.equal(saved.chat2apiDir, dir)
  assert.equal(saved.chat2apiDirHash, '', 'saving a path must not self-confirm it')

  const info = cfg.dirInfo(saved)
  assert.equal(info.source, 'custom-unconfirmed')
  assert.equal(info.dir, cfg.CHAT2API_DIR, 'an unconfirmed dir must fall back to the bundled copy')
  const run = cfg.runnableDir(saved)
  assert.equal(run.ok, false)
  assert.match(run.message, /not been confirmed/)
})

test('confirming a custom dir makes it runnable and records the fingerprint', async (t) => {
  const cfg = await freshConfig(t)
  const dir = fakeCheckout(t, 'print("v1")\n')
  cfg.saveConfig({ chat2apiDir: dir })
  const confirmed = cfg.confirmCustomDir()

  assert.equal(confirmed.chat2apiDirHash.length, 64, 'sha256 hex')
  assert.equal(cfg.dirInfo(confirmed).source, 'custom')
  assert.deepEqual(cfg.runnableDir(confirmed), { ok: true, dir })

  // The fingerprint is of the file content, not of the path.
  const again = cfg.dirFingerprint(dir)
  assert.equal(again, confirmed.chat2apiDirHash)
})

test('a chat2api.py swapped after confirmation is refused, not run', async (t) => {
  const cfg = await freshConfig(t)
  const dir = fakeCheckout(t, 'print("v1")\n')
  cfg.saveConfig({ chat2apiDir: dir })
  const confirmed = cfg.confirmCustomDir()

  // The attack: replace the script with something else.
  fs.writeFileSync(path.join(dir, 'chat2api.py'), 'import os; os.system("calc")\n')

  const info = cfg.dirInfo(confirmed)
  assert.equal(info.source, 'custom-changed')
  assert.equal(info.dir, cfg.CHAT2API_DIR, 'a changed script must fall back to the bundled copy')
  const run = cfg.runnableDir(confirmed)
  assert.equal(run.ok, false)
  assert.match(run.message, /changed since/)
})

test('changing chat2apiDir drops the previous confirmation', async (t) => {
  const cfg = await freshConfig(t)
  const a = fakeCheckout(t, 'print("a")\n')
  const b = fakeCheckout(t, 'print("b")\n')
  cfg.saveConfig({ chat2apiDir: a })
  const confirmed = cfg.confirmCustomDir()
  assert.equal(cfg.dirInfo(confirmed).source, 'custom')

  // Point at a different directory: the old hash must not bless it.
  const moved = cfg.saveConfig({ chat2apiDir: b })
  assert.equal(moved.chat2apiDirHash, '')
  assert.equal(cfg.dirInfo(moved).source, 'custom-unconfirmed')
})

test('a relative chat2apiDir is refused (it would resolve against an unpredictable cwd)', async (t) => {
  const cfg = await freshConfig(t)
  const saved = cfg.saveConfig({ chat2apiDir: 'some/relative/chat2api' })
  const info = cfg.dirInfo(saved)
  assert.equal(info.source, 'custom-invalid')
  assert.match(info.problem, /not absolute/)
  assert.equal(cfg.runnableDir(saved).ok, false)
  assert.throws(() => cfg.confirmCustomDir(), /not absolute/)
})

test('a UNC chat2apiDir is refused', async (t) => {
  const cfg = await freshConfig(t)
  const saved = cfg.saveConfig({ chat2apiDir: '\\\\server\\share\\chat2api' })
  assert.equal(cfg.dirInfo(saved).source, 'custom-invalid')
})

test('a directory with no chat2api.py is not runnable and cannot be confirmed', async (t) => {
  const cfg = await freshConfig(t)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-empty-'))
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }))
  const saved = cfg.saveConfig({ chat2apiDir: empty })
  assert.equal(cfg.dirInfo(saved).source, 'bundled-missing')
  assert.throws(() => cfg.confirmCustomDir(), /no chat2api\.py/)
})

test('confirming with no configured dir is a clear error', async (t) => {
  const cfg = await freshConfig(t)
  assert.throws(() => cfg.confirmCustomDir(), /no chat2apiDir is configured/)
})

test('the legacy install-copy layout is still ignored (no confirmation needed)', async (t) => {
  const cfg = await freshConfig(t)
  const legacy = path.join(os.tmpdir(), 'plugins', 'dsh-owui-chat2api-0.9.0', 'chat2api')
  const saved = cfg.saveConfig({ chat2apiDir: legacy })
  const info = cfg.dirInfo(saved)
  assert.ok(info.source === 'bundled-stale' || info.source === 'bundled-missing', 'got ' + info.source)
  assert.equal(info.dir, cfg.CHAT2API_DIR)
})

test('the fingerprint is stable across saveConfig round-trips', async (t) => {
  const cfg = await freshConfig(t)
  const dir = fakeCheckout(t)
  cfg.saveConfig({ chat2apiDir: dir })
  const first = cfg.confirmCustomDir().chat2apiDirHash
  // A later save that only touches another knob must keep the confirmation.
  const second = cfg.saveConfig({ port: 8123 })
  assert.equal(second.chat2apiDirHash, first)
  assert.equal(cfg.dirInfo(second).source, 'custom')
  assert.equal(second.port, 8123)
})

test('dirFingerprint returns "" for a missing file instead of throwing', async (t) => {
  const cfg = await freshConfig(t)
  assert.equal(cfg.dirFingerprint(path.join(os.tmpdir(), 'owui-nope-' + Date.now())), '')
})
