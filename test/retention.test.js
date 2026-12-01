// test/retention.test.js - the history window is a knob, and it is passed through
// without ever shortening anyone's history by accident.
//
// The python half has always pruned at DSH_OWUI_USAGE_RETENTION_DAYS (default 365).
// Making it editable adds two ways to get it wrong, and these cases pin both: a value
// that is not a whole non-negative number must not reach the child as a DELETE cutoff,
// and 0 must mean "keep everything" rather than "delete everything older than now".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function freshConfig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-ret-'))
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  process.env.DSH_HOME = home
  return import('../lib/config.js?ret=' + home.replace(/\\/g, '/'))
}

function freshProcess(t) {
  // proxy-process.js resolves the usage/token paths from DSH_HOME at import time, so
  // each case needs its own instance for the same reason lib/config.js does.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-proc-'))
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  process.env.DSH_HOME = home
  return import('../lib/proxy-process.js?ret=' + home.replace(/\\/g, '/'))
}

test('a fresh install keeps a year of history, not less', async (t) => {
  const cfg = await freshConfig(t)
  assert.equal(cfg.loadConfig().retentionDays, 365)
  assert.equal(cfg.ROW_DEFAULTS.retentionDays, 365, 'the row default and the file default must agree')
})

test('0 is a real answer: keep everything', async (t) => {
  const cfg = await freshConfig(t)
  const saved = cfg.saveConfig({ retentionDays: 0 })
  assert.equal(saved.retentionDays, 0)
  const proc = await freshProcess(t)
  assert.equal(proc.childEnv(saved).DSH_OWUI_USAGE_RETENTION_DAYS, '0')
})

test('a nonsense value falls back to the default instead of being written', async (t) => {
  const cfg = await freshConfig(t)
  assert.equal(cfg.saveConfig({ retentionDays: -5 }).retentionDays, 365)
  assert.equal(cfg.saveConfig({ retentionDays: 'abc' }).retentionDays, 365)
  assert.equal(cfg.saveConfig({ retentionDays: null }).retentionDays, 365)
})

test('a fractional value is floored, not passed through', async (t) => {
  const cfg = await freshConfig(t)
  assert.equal(cfg.saveConfig({ retentionDays: 30.9 }).retentionDays, 30)
})

test('the value reaches the child, and an absent one does not override python', async (t) => {
  const proc = await freshProcess(t)
  const withDays = proc.childEnv({ retentionDays: 30 })
  assert.equal(withDays.DSH_OWUI_USAGE_RETENTION_DAYS, '30')
  // No knob configured: the variable must be absent so owui_usage.py keeps its own
  // default, rather than being pinned to whatever the host happened to hold.
  const without = proc.childEnv({})
  assert.equal(without.DSH_OWUI_USAGE_RETENTION_DAYS, undefined)
  assert.equal(proc.childEnv().DSH_OWUI_USAGE_RETENTION_DAYS, undefined)
})

test('the child env stays a whitelist, whatever else the host has', async (t) => {
  const proc = await freshProcess(t)
  const saved = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'sk-must-not-leak'
  try {
    const env = proc.childEnv({ retentionDays: 90 })
    assert.equal(env.OPENAI_API_KEY, undefined, 'a vendored proxy must not inherit the host secrets')
    assert.equal(env.DSH_OWUI_USAGE_DB !== undefined, true)
    assert.equal(env.PYTHONIOENCODING, 'utf-8')
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = saved
  }
})
