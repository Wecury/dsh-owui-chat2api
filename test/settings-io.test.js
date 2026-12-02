// Which file the panel reads and writes when it claims to know the host's settings.
//
// DSH NEXT keeps its configuration in the active profile's cordis.patch.yml and
// imports settings.yaml into it once, so a plugin that insists on settings.yaml
// reports "no provider" for a provider that is running, and writes to a file nothing
// reads. These tests pin the resolution order.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { settingsPath, profilePatchPath, writeSettings } from '../lib/settings-io.js'

function sandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'owui-settings-'))
}

function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key]
    if (vars[key] === undefined) delete process.env[key]
    else process.env[key] = vars[key]
  }
  try {
    return fn()
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

test('classic settings.yaml wins while it exists', () => {
  const home = sandbox()
  fs.writeFileSync(path.join(home, 'settings.yaml'), 'llm-pi-ai: {}\n')
  fs.mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  fs.writeFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'x\n')
  withEnv({ DSH_HOME: home, DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: undefined }, () => {
    assert.equal(settingsPath(), path.join(home, 'settings.yaml'))
  })
})

test('an imported profile patch is read when settings.yaml is gone', () => {
  const home = sandbox()
  const profile = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(profile, { recursive: true })
  const patch = path.join(profile, 'cordis.patch.yml')
  fs.writeFileSync(patch, 'x\n')
  withEnv({ DSH_HOME: home, DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: undefined }, () => {
    assert.equal(settingsPath(), patch)
  })
})

test('a profile outside this DSH_HOME is never borrowed', () => {
  const home = sandbox()
  const elsewhere = sandbox()
  fs.writeFileSync(path.join(elsewhere, 'cordis.patch.yml'), 'x\n')
  withEnv({ DSH_HOME: home, DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: elsewhere }, () => {
    assert.equal(profilePatchPath(home), null)
    assert.equal(settingsPath(), path.join(home, 'settings.yaml'))
  })
})

test('backups of a patch file are pruned under its own name', () => {
  const home = sandbox()
  const profile = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(profile, { recursive: true })
  const patch = path.join(profile, 'cordis.patch.yml')
  fs.writeFileSync(patch, 'one\n')
  withEnv({ DSH_HOME: home, DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: undefined }, () => {
    for (let i = 0; i < 7; i += 1) writeSettings('doc' + i + '\n', { tag: 'models' })
    const backups = fs.readdirSync(profile)
      .filter((f) => f.startsWith('cordis.patch.yml.bak-models-'))
    assert.ok(backups.length <= 4, 'kept ' + backups.length + ' backups')
    assert.equal(fs.readFileSync(patch, 'utf8'), 'doc6\n')
  })
})
