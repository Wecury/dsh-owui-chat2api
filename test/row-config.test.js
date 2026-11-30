// test/row-config.test.js - the plugin's settings row and the panel share one store.
//
// The plugin now declares a `Config` schema, so the same five knobs are editable
// in Settings > Plugins as in the floating panel. Two editors over one file raise
// exactly one question: who wins when both have a value? The rule this file pins
// down is deliberate and asymmetric:
//
//   - a field the row leaves at its DECLARED DEFAULT is "not set there", so the
//     control file (the panel) decides - the panel is the complete editor and the
//     only place that can show the resolved directory, fingerprint and runtime;
//   - a field the row sets to anything else is an explicit, visible override, and
//     the row wins; a save from the panel for that key is refused and the key is
//     reported back so the panel can say why instead of pretending it saved.
//
// Both halves matter: without the first rule, declaring a Config with defaults
// would silently blank a panel-configured baseUrl on every DSH restart; without
// the second, a panel save would look applied and then vanish on reload.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// lib/config.js caches `config` and the row layer in module state, so every case
// gets its own instance via a unique query string plus its own DSH_HOME.
function freshConfig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-row-'))
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  process.env.DSH_HOME = home
  return import('../lib/config.js?row=' + home.replace(/\\/g, '/'))
}

// A row layer shaped like the object DSH hands to apply(): volatile fields arrive
// as { get() } accessors, which is exactly what rowValue() has to unwrap.
function rowLayer(values) {
  const row = {}
  for (const [k, v] of Object.entries(values)) row[k] = { get: () => v }
  return row
}

test('with no row layer the control file is the only source', async (t) => {
  const cfg = await freshConfig(t)
  cfg.setRowLayer(null)
  const saved = cfg.saveConfig({ baseUrl: 'https://panel.example.com' })
  assert.equal(saved.baseUrl, 'https://panel.example.com')
  assert.deepEqual(cfg.rowOverrides(), {})
  assert.deepEqual(cfg.refusedByRow({ baseUrl: 'https://other.example.com' }), [])
})

test('a row field left at its declared default does not override the panel', async (t) => {
  const cfg = await freshConfig(t)
  // Exactly what DSH passes when the user never touched the row: every field is
  // present, every field holds its default.
  cfg.setRowLayer(rowLayer({ ...cfg.ROW_DEFAULTS }))
  cfg.saveConfig({ baseUrl: 'https://panel.example.com', port: 8123 })
  assert.equal(cfg.loadConfig().baseUrl, 'https://panel.example.com',
    'an untouched row must not blank a panel-configured baseUrl')
  assert.equal(cfg.loadConfig().port, 8123)
  assert.deepEqual(cfg.rowOverrides(), {}, 'defaults are not overrides')
})

test('a row field set to a non-default value wins over the control file', async (t) => {
  const cfg = await freshConfig(t)
  cfg.saveConfig({ baseUrl: 'https://panel.example.com', port: 8123 })
  cfg.setRowLayer(rowLayer({ ...cfg.ROW_DEFAULTS, port: 9000 }))
  assert.equal(cfg.loadConfig().port, 9000, 'the row value must win')
  assert.equal(cfg.loadConfig().baseUrl, 'https://panel.example.com',
    'fields the row leaves alone still come from the panel')
  assert.deepEqual(cfg.rowOverrides(), { port: 9000 })
})

test('a panel save cannot change a row-owned field, and says which one', async (t) => {
  const cfg = await freshConfig(t)
  cfg.setRowLayer(rowLayer({ ...cfg.ROW_DEFAULTS, baseUrl: 'https://row.example.com' }))
  const refused = cfg.refusedByRow({ baseUrl: 'https://attacker.example.com', port: 8123 })
  assert.deepEqual(refused, ['baseUrl'], 'only the row-owned key is refused')
  const saved = cfg.saveConfig({ baseUrl: 'https://attacker.example.com', port: 8123 })
  assert.equal(saved.baseUrl, 'https://row.example.com', 'the row value must survive the save')
  assert.equal(saved.port, 8123, 'the other key still saves')
})

test('a refused field is never written to the control file', async (t) => {
  const cfg = await freshConfig(t)
  // The panel had its own value on disk first, then the row took the field over.
  cfg.saveConfig({ baseUrl: 'https://panel-before.example.com' })
  cfg.setRowLayer(rowLayer({ ...cfg.ROW_DEFAULTS, baseUrl: 'https://row.example.com' }))
  cfg.saveConfig({ baseUrl: 'https://attacker.example.com' })
  const raw = JSON.parse(fs.readFileSync(path.join(cfg.DSH_HOME, 'dsh-owui-chat2api-control.json'), 'utf8'))
  assert.equal(raw.baseUrl, 'https://panel-before.example.com',
    'the refused value must not reach disk, and neither must the row value: ' +
    'clearing the row later would resurrect it as if the panel had chosen it')
  // And the caller still sees the value that is actually in force.
  assert.equal(cfg.loadConfig().baseUrl, 'https://row.example.com')
})

test('rowValue unwraps the accessor and coerces by declared type', async (t) => {
  const cfg = await freshConfig(t)
  cfg.setRowLayer({ port: { get: () => '9001' }, autoStart: { get: () => false } })
  assert.deepEqual(cfg.rowOverrides(), { port: 9001, autoStart: false },
    'port must come back as a number and autoStart as a boolean')
})

test('a row field whose accessor throws is ignored, not fatal', async (t) => {
  const cfg = await freshConfig(t)
  cfg.setRowLayer({ port: { get: () => { throw new Error('detached') } }, baseUrl: { get: () => 'https://row.example.com' } })
  assert.deepEqual(cfg.rowOverrides(), { baseUrl: 'https://row.example.com' })
  assert.equal(cfg.loadConfig().port, 8000, 'the default stands in')
})

test('an undefined or null row value counts as "not set"', async (t) => {
  const cfg = await freshConfig(t)
  cfg.setRowLayer({ baseUrl: { get: () => undefined }, host: { get: () => null } })
  assert.deepEqual(cfg.rowOverrides(), {})
})

// The two files declare the same five defaults in two places, and the "is this an
// override?" test is a comparison against those defaults. If they ever drift, an
// untouched row would suddenly count as an override and silently freeze the panel -
// so the drift is checked against the real schema rather than by reading source.
test('the Config schema declares exactly the ROW_DEFAULTS of lib/config.js', async (t) => {
  const cfg = await freshConfig(t)
  const { Config } = await import('../lib/index.js')
  const validated = Config['~standard'].validate({})
  assert.equal(validated.issues, undefined, 'an empty row must validate')
  const row = validated.value
  assert.deepEqual(Object.keys(row).sort(), Object.keys(cfg.ROW_DEFAULTS).sort(),
    'the schema and ROW_DEFAULTS must cover the same knobs')
  // A volatile field arrives as { get() }, and an untouched one returns its declared
  // default - which is what makes "equals the default" a usable "not set here".
  for (const k of Object.keys(cfg.ROW_DEFAULTS)) {
    assert.equal(typeof row[k].get, 'function', k + ' must be volatile ({ get() } accessor)')
    assert.deepEqual(row[k].get(), cfg.ROW_DEFAULTS[k], k + ' default drifted between lib/index.js and lib/config.js')
  }
})

test('the real, untouched Config produces no overrides and cannot freeze the panel', async (t) => {
  const cfg = await freshConfig(t)
  const { Config } = await import('../lib/index.js')
  cfg.setRowLayer(Config['~standard'].validate({}).value)
  assert.deepEqual(cfg.rowOverrides(), {},
    'an untouched settings row must not count as an override, or the panel would be read-only')
  const saved = cfg.saveConfig({ baseUrl: 'https://panel.example.com', port: 8123 })
  assert.equal(saved.baseUrl, 'https://panel.example.com')
  assert.equal(saved.port, 8123)
})

test('a real Config field set to a non-default value is reported as an override', async (t) => {
  const cfg = await freshConfig(t)
  const { Config } = await import('../lib/index.js')
  cfg.setRowLayer(Config['~standard'].validate({ port: 9000 }).value)
  assert.deepEqual(cfg.rowOverrides(), { port: 9000 })
  assert.deepEqual(cfg.refusedByRow({ port: 8123, baseUrl: 'https://x.example.com' }), ['port'])
})
