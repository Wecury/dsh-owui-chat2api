// The panel's copy lives in two places during the transition: its own fallback
// tables (the overlay build and the preview harness have no host) and the Client
// locale namespace it registers for the sidebar tab. These tests pin the contract
// between them, because a mismatch is invisible until a user switches language.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { FALLBACK } from '../lib/panel.js'

test('both baselines carry the same keys, which the locale registry requires', () => {
  const en = Object.keys(FALLBACK.en).sort()
  const zh = Object.keys(FALLBACK.zh).sort()
  assert.deepEqual(zh, en)
})

test('the dictionaries are exported for the client half to register', () => {
  const src = fs.readFileSync(new URL('../lib/panel.js', import.meta.url), 'utf8')
  assert.match(src, /export var FALLBACK = \{/)
  // The factory must accept the host seat and re-render on a language change.
  assert.match(src, /opts\.t === 'function'/)
  assert.match(src, /opts\.lang === 'function'/)
  assert.match(src, /rerender: renderAll/)
})

test('the client half registers the namespace and follows locale/change', () => {
  const src = fs.readFileSync(new URL('../lib/client-entry.cjs', import.meta.url), 'utf8')
  assert.match(src, /ctx\.locale\.register\(LOCALE_NS/)
  assert.match(src, /ctx\.locale\.bind\(LOCALE_NS\)/)
  assert.match(src, /'locale\/change'/)
  assert.match(src, /t: hostTr \|\| undefined/)
})
