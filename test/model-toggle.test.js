/* test/model-toggle.test.js - switching a model on or off.
 *
 * Two halves have to agree, and this file pins both: the intent (`disabledModels` in the
 * control file) and the effect (the model list in settings.yaml). The intent is written
 * first on purpose - if the settings write fails afterwards, the switch is still recorded
 * and the next sync converges on it instead of silently forgetting it.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// config.js resolves the control file from DSH_HOME at import time, so the environment
// must be in place before the first import. Every case reuses this one home and resets
// the two files it cares about.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-toggle-'))
process.env.DSH_HOME = HOME

const cfgMod = await import('../lib/config.js')
const modelsMod = await import('../lib/models.js')
const { declaredModels } = await import('../lib/settings-patch.js')

const SETTINGS = [
  'llm-pi-ai:',
  '  providers:',
  '    chat2api:',
  '      api: openai-completions',
  '      baseURL: http://127.0.0.1:8000/v1',
  '      models:',
  '        - id: alpha',
  '          name: alpha',
  '        - id: beta',
  '          name: beta',
  '',
].join('\n')

function settingsFile() {
  return path.join(HOME, 'settings.yaml')
}

function reset(t) {
  // Reset through saveConfig rather than by deleting the control file: lib/config.js
  // caches the parsed file in memory for the life of the process, so deleting the file
  // would leave the previous case's list visible to the next one.
  cfgMod.saveConfig({ disabledModels: [] })
  // recursive: one case turns settings.yaml into a directory to make the write fail,
  // and a later case must still be able to clear that away.
  fs.rmSync(settingsFile(), { recursive: true, force: true })
  // Drop any backup a previous case left behind, so the "a backup was made" assertions
  // cannot pass on someone else's file.
  for (const f of fs.readdirSync(HOME)) {
    if (f.indexOf('settings.yaml.bak-') === 0) fs.rmSync(path.join(HOME, f), { force: true })
  }
  // The directory itself is removed once, at the end of the file: doing it per test
  // would delete the home the next case still needs.
}

function backups() {
  return fs.readdirSync(HOME).filter((f) => f.indexOf('settings.yaml.bak-models-') === 0)
}

test('switching a model off records the intent AND removes it from settings', (t) => {
  reset(t)
  fs.writeFileSync(settingsFile(), SETTINGS, 'utf8')
  const r = modelsMod.setModelEnabled('alpha', false)
  assert.equal(r.ok, true)
  assert.equal(r.written, true)
  assert.deepEqual(cfgMod.loadConfig().disabledModels, ['alpha'])
  const text = fs.readFileSync(settingsFile(), 'utf8')
  assert.ok(!/- id: alpha/.test(text), 'alpha is gone from the model list')
  assert.ok(/- id: beta/.test(text), 'beta is untouched')
  // The previous document is kept, tagged with what changed it.
  assert.equal(backups().length, 1)
  assert.ok(fs.readFileSync(path.join(HOME, backups()[0]), 'utf8').includes('- id: alpha'))
})

test('switching it back on declares it again and clears the intent', (t) => {
  reset(t)
  fs.writeFileSync(settingsFile(), SETTINGS, 'utf8')
  modelsMod.setModelEnabled('alpha', false)
  const r = modelsMod.setModelEnabled('alpha', true)
  assert.equal(r.ok, true)
  assert.deepEqual(cfgMod.loadConfig().disabledModels, [])
  const text = fs.readFileSync(settingsFile(), 'utf8')
  assert.ok(/- id: alpha/.test(text), 'alpha is declared again')
})

test('the intent survives a settings write that fails', (t) => {
  reset(t)
  fs.writeFileSync(settingsFile(), SETTINGS, 'utf8')
  // Make the settings file unwritable by turning it into a directory: the backup step
  // fails, so the settings half cannot complete - but the switch must still be recorded.
  fs.rmSync(settingsFile(), { force: true })
  fs.mkdirSync(settingsFile())
  const r = modelsMod.setModelEnabled('alpha', false)
  assert.equal(r.ok, false)
  assert.ok(r.message)
  assert.deepEqual(cfgMod.loadConfig().disabledModels, ['alpha'], 'the intent outlives the failed write')
})

test('switching off a model that was never declared is not an error', (t) => {
  reset(t)
  fs.writeFileSync(settingsFile(), SETTINGS, 'utf8')
  const r = modelsMod.setModelEnabled('never-declared', false)
  assert.equal(r.ok, true)
  assert.equal(r.written, false, 'nothing in the document had to change')
  assert.deepEqual(cfgMod.loadConfig().disabledModels, ['never-declared'])
})

test('switching off the last declared model leaves an empty list instead of refusing', (t) => {
  reset(t)
  const only = ['llm-pi-ai:', '  providers:', '    chat2api:', '      api: openai-completions',
    '      baseURL: http://127.0.0.1:8000/v1', '      models:', '        - id: solo', '          name: solo', ''].join('\n')
  fs.writeFileSync(settingsFile(), only, 'utf8')
  const r = modelsMod.setModelEnabled('solo', false)
  assert.equal(r.ok, true, 'an empty list is a decision, not a failed prune')
  const text = fs.readFileSync(settingsFile(), 'utf8')
  assert.ok(!/- id: solo/.test(text))
  assert.deepEqual(cfgMod.loadConfig().disabledModels, ['solo'])
})

test('a model switched off is not re-declared by the next read of the table', (t) => {
  reset(t)
  fs.writeFileSync(settingsFile(), SETTINGS, 'utf8')
  modelsMod.setModelEnabled('alpha', false)
  const payload = { data: [{ id: 'alpha', max_model_len: 1000 }, { id: 'beta', max_model_len: 1000 }] }
  const declared = declaredModels(fs.readFileSync(settingsFile(), 'utf8'), { baseUrl: 'http://127.0.0.1:8000/v1' })
  assert.equal(declared.ok, true)
  const rows = modelsMod.buildModelRows(payload, null, declared.ids, [], { disabledModels: cfgMod.loadConfig().disabledModels })
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byId.alpha.declared, false)
  assert.equal(byId.alpha.disabled, true)
  assert.equal(byId.beta.declared, true)
  assert.equal(byId.beta.disabled, false)
})

test('a missing id is refused before anything is written', (t) => {
  reset(t)
  fs.writeFileSync(settingsFile(), SETTINGS, 'utf8')
  const r = modelsMod.setModelEnabled('', false)
  assert.equal(r.ok, false)
  assert.deepEqual(cfgMod.loadConfig().disabledModels, [])
  assert.equal(fs.readFileSync(settingsFile(), 'utf8'), SETTINGS, 'settings untouched')
})

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))
