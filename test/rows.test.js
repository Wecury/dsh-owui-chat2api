import test from 'node:test'
import assert from 'node:assert/strict'

import { ROW_DEFAULTS, bindChanged, readRowValue, rowOverrides } from '../lib/rows.js'

test('row defaults mirror the Rust ConfigStore defaults', () => {
  assert.deepEqual({ ...ROW_DEFAULTS }, {
    baseUrl: 'https://your-open-webui.example.com',
    host: '127.0.0.1',
    port: 8000,
    enabled: true,
    retentionDays: 365,
    apiKey: '',
  })
})

test('readRowValue unwraps volatile accessors and coerces declared types', () => {
  const row = {
    baseUrl: { get: () => 'https://chat.example.com' },
    host: '0.0.0.0',
    port: { get: () => '8123' },
    enabled: { get: () => false },
    retentionDays: '30',
    apiKey: { get: () => 'secret' },
  }
  assert.equal(readRowValue(row, 'baseUrl'), 'https://chat.example.com')
  assert.equal(readRowValue(row, 'port'), 8123)
  assert.equal(readRowValue(row, 'enabled'), false)
  assert.equal(readRowValue(row, 'retentionDays'), 30)
  assert.equal(readRowValue(row, 'apiKey'), 'secret')
})

test('readRowValue treats unset and broken accessors as absent', () => {
  assert.equal(readRowValue(null, 'port'), undefined)
  assert.equal(readRowValue({}, 'port'), undefined)
  assert.equal(readRowValue({ port: null }, 'port'), undefined)
  assert.equal(readRowValue({ port: 'not-a-number' }, 'port'), undefined)
  assert.equal(readRowValue({ port: { get() { throw new Error('gone') } } }, 'port'), undefined)
})

test('rowOverrides only carries values changed away from their defaults', () => {
  assert.deepEqual(rowOverrides({ ...ROW_DEFAULTS }), {})
  assert.deepEqual(rowOverrides({
    ...ROW_DEFAULTS,
    port: 9123,
    enabled: false,
    apiKey: 'configured',
  }), { port: 9123, enabled: false, apiKey: 'configured' })
})

test('rowOverrides keeps a placeholder base URL out of the override layer', () => {
  const out = rowOverrides({ ...ROW_DEFAULTS, baseUrl: ROW_DEFAULTS.baseUrl })
  assert.equal('baseUrl' in out, false)
  assert.deepEqual(rowOverrides({ ...ROW_DEFAULTS, baseUrl: 'https://chat.example.com' }), {
    baseUrl: 'https://chat.example.com',
  })
})

test('bindChanged notices host or port moves only', () => {
  assert.equal(bindChanged({ host: '127.0.0.1', port: 8000 }, { port: 8000 }), false)
  assert.equal(bindChanged({ host: '127.0.0.1', port: 8000 }, { host: '0.0.0.0', port: 8000 }), true)
  assert.equal(bindChanged({ port: 8000 }, { port: '8000' }), false)
  assert.equal(bindChanged({ port: 8000 }, { port: 8001 }), true)
})
