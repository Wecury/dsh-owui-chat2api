// trendSeries: the daily series as something that can be drawn honestly.
//
// The proxy returns only the days that have rows. A missing day therefore means
// "nothing was recorded", which is NOT the same claim as "no traffic" - filling it
// with a zero-height bar would draw a dip that never happened. These tests pin the
// distinction, the window cap, and the three states the renderer branches on.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { trendSeries } from '../lib/panel.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const day = (d, calls, inTok, outTok) => ({
  day: d,
  calls,
  in_tokens: inTok,
  out_tokens: outTok,
})

test('one day is not a curve', () => {
  const s = trendSeries([day('2026-12-01', 5, 100, 20)])
  assert.equal(s.state, 'insufficient')
  assert.deepEqual(s.bars, [])
})

test('no data at all is insufficient, not zero', () => {
  assert.equal(trendSeries([]).state, 'insufficient')
  assert.equal(trendSeries(null).state, 'insufficient')
  assert.equal(trendSeries(undefined).state, 'insufficient')
})

test('a missing day becomes a gap, never a zero bar', () => {
  // 11-28 has no row at all; 11-29 does. A zero-height bar would claim the 28th
  // recorded no traffic, which is a claim the data does not support.
  const s = trendSeries([
    day('2026-11-27', 3, 300, 30),
    day('2026-11-29', 2, 200, 20),
  ])
  assert.equal(s.state, 'drawn')
  assert.equal(s.bars.length, 3)
  assert.deepEqual(s.bars.map((b) => b.day),
    ['2026-11-27', '2026-11-28', '2026-11-29'])
  assert.equal(s.bars[1].missing, true)
  assert.equal(s.bars[1].tokens, 0)
  assert.equal(s.gaps, 1)
  // The two recorded days are not marked missing.
  assert.equal(s.bars[0].missing, false)
  assert.equal(s.bars[2].missing, false)
})

test('tokens are input plus output, not one or the other', () => {
  const s = trendSeries([
    day('2026-11-30', 2, 1000, 250),
    day('2026-12-01', 3, 2000, 500),
  ])
  assert.equal(s.bars[0].tokens, 1250)
  assert.equal(s.bars[1].tokens, 2500)
  assert.equal(s.max, 2500)
})

test('calls with no tokens is its own state, not "drawn"', () => {
  const s = trendSeries([
    day('2026-11-30', 2, 0, 0),
    day('2026-12-01', 1, 0, 0),
  ])
  assert.equal(s.state, 'zero')
  // The bars are still built so a caller could inspect them.
  assert.equal(s.bars.length, 2)
  assert.equal(s.max, 0)
})

test('the window is capped to the most recent days', () => {
  const rows = []
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 10, 1 + i))
    const key = d.toISOString().slice(0, 10)
    rows.push(day(key, 1, 10, 1))
  }
  const s = trendSeries(rows, { maxBars: 10 })
  assert.equal(s.bars.length, 10)
  // The last day must still be the newest one - the cap trims the old end.
  assert.equal(s.bars[s.bars.length - 1].day, '2026-12-10')
  assert.equal(s.bars[0].day, '2026-12-01')
})

test('unsorted input is sorted by day', () => {
  const s = trendSeries([
    day('2026-12-01', 1, 10, 1),
    day('2026-11-30', 1, 20, 1),
  ])
  assert.deepEqual(s.bars.map((b) => b.day), ['2026-11-30', '2026-12-01'])
})

test('rows without a usable day are dropped rather than crashing the chart', () => {
  const s = trendSeries([
    { day: '', calls: 1, in_tokens: 5, out_tokens: 5 },
    { day: 'not-a-date', calls: 1, in_tokens: 5, out_tokens: 5 },
    null,
    day('2026-11-30', 1, 10, 1),
    day('2026-12-01', 1, 20, 1),
  ])
  assert.equal(s.state, 'drawn')
  assert.equal(s.bars.length, 2)
})

test('a long gap between two recorded days fills every slot between them', () => {
  const s = trendSeries([
    day('2026-11-01', 1, 10, 1),
    day('2026-11-05', 1, 20, 1),
  ])
  assert.equal(s.bars.length, 5)
  assert.equal(s.gaps, 3)
})

test('the renderer draws gaps through trendSeries rather than filling zeros', () => {
  // The bug this guards: a renderer that maps the daily array straight to bars
  // (or fills missing days with 0) draws a dip that never happened. The only
  // honest path is the one that knows the difference, so the renderer must call it
  // and must not reach for `daily` directly when building the plot.
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'panel.js'), 'utf8')
  assert.match(src, /trendSeries\(daily/)
  assert.match(src, /ow-trend-gap/)
  // No zero-filling of the series anywhere.
  assert.equal(/daily[^\n]*\|\|\s*0/.test(src), false)
  assert.equal(/daily[^\n]*\?\?\s*0/.test(src), false)
})
