/*
 * ttftAverage() decides one number, and it must never invent it.
 *
 * The usage table stores a SUM of measured first-token times plus a 0 for every
 * call that never produced a chunk (non-streamed calls, failures, and rows written
 * before 0.11). Dividing that sum by all calls reports a fast start for calls that
 * never started; dividing by zero reports NaN, which renders as "NaN ms". Neither
 * is acceptable, so the divisor is the count of measured samples and "no samples"
 * is null, which the renderer treats as "do not show this card at all".
 *
 * Run: node --test "test/*.test.js"
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ttftAverage } from '../lib/panel.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')


test('the average divides by measured samples, not by all calls', () => {
  // 3 streamed calls, only 1 of which produced a chunk that was timed.
  assert.equal(ttftAverage({ ttft_ms: 400, ttft_calls: 1, calls: 3 }), 400)
  assert.equal(ttftAverage({ ttft_ms: 800, ttft_calls: 2, calls: 9 }), 400)
})

test('no measured samples is null, not zero and not NaN', () => {
  // Every call failed before the first byte, or every row predates 0.11.
  assert.equal(ttftAverage({ ttft_ms: 0, ttft_calls: 0, calls: 7 }), null)
  assert.equal(ttftAverage({ calls: 7 }), null)
  assert.equal(ttftAverage({}), null)
  assert.equal(ttftAverage(null), null)
  assert.equal(ttftAverage(undefined), null)
})

test('a negative or non-numeric count is treated as unmeasured', () => {
  // Defensive: an older proxy or a hand-edited payload must not produce -Infinity.
  assert.equal(ttftAverage({ ttft_ms: 100, ttft_calls: -1 }), null)
  assert.equal(ttftAverage({ ttft_ms: 100, ttft_calls: 'lots' }), null)
  assert.equal(ttftAverage({ ttft_ms: 'x', ttft_calls: 2 }), 0)
})

test('the renderer shows the card only through ttftAverage', () => {
  // The bug this guards against is a renderer that divides the raw sum itself,
  // which silently reports a fast start for calls that never started.
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'panel.js'), 'utf8')
  assert.equal(/s\.ttft_ms\s*\/\s*s\.ttft_calls/.test(src), false,
    'panel.js must not divide ttft_ms by ttft_calls directly - use ttftAverage()')
  assert.equal(/mm\.ttft\s*\/\s*mm\.ttftCalls/.test(src), false,
    'the per-model tooltip must not divide raw totals either')
  assert.match(src, /ttftAverage\(s\)/)
})
