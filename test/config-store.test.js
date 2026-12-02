// Where a save actually goes. DSH's contract (references/configuration.md) is that a
// plugin hands the host's config editor its loader entry instead of rewriting the
// profile itself; without an editor the plugin falls back to its own control file.
// Both paths must be honest: a rejected row write is reported, not reported as saved.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as config from '../lib/config.js'
import * as store from '../lib/config-store.js'

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-store-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => {
    process.env.DSH_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function controlFile(dir) {
  return path.join(dir, 'dsh-owui-chat2api-control.json')
}

test('without a config editor the control file holds the knobs', async (t) => {
  const dir = home(t)
  store.setConfigSeam(null)
  const result = await store.persistConfig({ port: 9123, autoStart: false })
  assert.equal(result.ok, true)
  assert.equal(result.config.port, 9123)
  assert.deepEqual(store.configSeam(), { store: 'file' })
  const onDisk = JSON.parse(fs.readFileSync(controlFile(dir), 'utf8'))
  assert.equal(onDisk.port, 9123)
  assert.equal(onDisk.autoStart, false)
})

test('with a config editor the knobs go to the row, not the control file', async (t) => {
  const dir = home(t)
  const entry = { id: 'llm-pi-ai' }
  const calls = []
  let row = { port: 8000, autoStart: true }
  store.setConfigSeam({
    entry,
    editor: {
      edit: async (rowEntry, change) => {
        calls.push({ rowEntry, change })
        row = change(row)
        return row
      },
    },
  })
  const result = await store.persistConfig({ port: 9123, disabledModels: ['b', 'a', 'a'] })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rowEntry, entry)
  assert.equal(row.port, 9123)
  assert.equal(result.config.port, 9123)
  // State, not settings: the disabled list still lands in the file.
  const onDisk = JSON.parse(fs.readFileSync(controlFile(dir), 'utf8'))
  assert.deepEqual(onDisk.disabledModels, ['a', 'b'])
  // And the knob is not duplicated there: an old copy could resurrect if the row
  // entry were ever removed.
  assert.equal(onDisk.port, config.ROW_DEFAULTS.port)
})

test('a rejected row write is reported, not swallowed', async (t) => {
  home(t)
  store.setConfigSeam({
    entry: {},
    editor: { edit: async () => { throw new Error('value is overridden by a higher layer') } },
  })
  const result = await store.persistConfig({ baseUrl: 'https://x.example' })
  assert.equal(result.ok, false)
  assert.match(result.message, /refused/)
})
