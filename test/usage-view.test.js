// test/usage-view.test.js - the dashboard must never present a number it did not read.
//
// lib/panel.js exports usageView() and whyAction() as pure functions precisely so the
// two honesty decisions can be pinned here, without a DOM and without a browser.
//
// The bug these guard against is specific and was really shipped: the renderer used
// `usage.summary || { calls: 0, in_tokens: 0, ... }`, so "the proxy answered but sent
// no summary" rendered as a confident "0 calls". Three different situations - read
// failed, nothing read yet, payload without a summary - all collapsed into the one
// value that reads as a measurement.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { usageView, whyAction } from '../lib/panel.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const NOW = 1_700_000_000_000

// A t() stand-in that returns the key, so assertions can name the key instead of the
// English copy. Real translations are covered by test/i18n-sync.test.js.
const say = (key) => key

// --- usageView ---------------------------------------------------------------

test('an unconfigured backend asks for a URL instead of reporting zero calls', () => {
  const v = usageView({ configured: false, hasData: false, err: '', readAt: 0, now: NOW })
  assert.equal(v.state, 'unconfigured')
  assert.equal(v.reason, '')
})

test('a configured backend with no data and no error is still loading, not empty', () => {
  const v = usageView({ configured: true, hasData: false, err: '', readAt: 0, now: NOW })
  assert.equal(v.state, 'loading')
})

test('a failed first read is unknown and carries the reason', () => {
  const v = usageView({ configured: true, hasData: false, err: 'connect ECONNREFUSED', readAt: 0, now: NOW })
  assert.equal(v.state, 'unknown')
  assert.equal(v.reason, 'connect ECONNREFUSED')
})

test('a failed refresh keeps the old data but marks it stale with its age', () => {
  const v = usageView({ configured: true, hasData: true, err: 'timeout', readAt: NOW - 40_000, now: NOW })
  assert.equal(v.state, 'stale')
  assert.equal(v.reason, 'timeout')
  assert.equal(v.agoMs, 40_000)
})

test('a stale read with an unreadable timestamp reports zero age, never a negative one', () => {
  // A clock that jumped backwards must not render "-3 s ago".
  const v = usageView({ configured: true, hasData: true, err: 'timeout', readAt: NOW + 3_000, now: NOW })
  assert.equal(v.state, 'stale')
  assert.equal(v.agoMs, 0)
})

test('a payload without a summary is unknown, not empty', () => {
  const v = usageView({ configured: true, hasData: true, err: '', readAt: NOW, now: NOW, hasSummary: false })
  assert.equal(v.state, 'no-summary')
})

test('a clean read with a summary is fresh', () => {
  const v = usageView({ configured: true, hasData: true, err: '', readAt: NOW - 3_000, now: NOW, hasSummary: true })
  assert.equal(v.state, 'fresh')
  assert.equal(v.agoMs, 0)
})

test('every state is distinct, so no two situations render the same words', () => {
  const seen = new Set([
    usageView({ configured: false }).state,
    usageView({ configured: true }).state,
    usageView({ configured: true, err: 'x' }).state,
    usageView({ configured: true, hasData: true, err: 'x', readAt: NOW, now: NOW }).state,
    usageView({ configured: true, hasData: true, hasSummary: false }).state,
    usageView({ configured: true, hasData: true, hasSummary: true }).state,
  ])
  assert.equal(seen.size, 6)
})

test('usageView tolerates missing input instead of throwing', () => {
  assert.equal(usageView().state, 'unconfigured')
  assert.equal(usageView({}).state, 'unconfigured')
  assert.equal(usageView({ configured: true, hasData: true }).state, 'fresh')
})

// --- whyAction ---------------------------------------------------------------

test('nothing is blocked when the proxy is idle and healthy', () => {
  const facts = { busy: false, running: false, pythonOk: true, installing: false }
  assert.equal(whyAction('start', facts, say), '')
  assert.equal(whyAction('login', facts, say), '')
  assert.equal(whyAction('install-deps', facts, say), '')
})

test('start is blocked while running, stop while stopped', () => {
  const running = { busy: false, running: true, pythonOk: true, installing: false }
  assert.equal(whyAction('start', running, say), 'whyRunning')
  assert.equal(whyAction('stop', running, say), '')
  assert.equal(whyAction('stop', { busy: false, running: false }, say), 'whyNotRunning')
  assert.equal(whyAction('start', { busy: false, running: false }, say), '')
})

test('busy blocks every action, and it wins over the state reason', () => {
  const busy = { busy: true, running: true, pythonOk: true, installing: false }
  assert.equal(whyAction('login', busy, say), 'whyBusy')
  assert.equal(whyAction('start', busy, say), 'whyBusy')
  assert.equal(whyAction('stop', busy, say), 'whyBusy')
  assert.equal(whyAction('install-deps', busy, say), 'whyBusy')
})

test('install-deps names the install itself before busy', () => {
  // "already installing" is the more specific answer, so it must not be masked by busy.
  assert.equal(whyAction('install-deps', { busy: true, installing: true }, say), 'installDepsRunning')
})

test('install-deps without python explains that there is nothing to install into', () => {
  assert.equal(whyAction('install-deps', { busy: false, installing: false, pythonOk: false }, say), 'whyNoPython')
  // pythonOk === undefined means "not probed yet", which is not the same as missing.
  assert.equal(whyAction('install-deps', { busy: false, installing: false }, say), '')
})

test('whyAction always returns a string, never null, so the call site can test falsiness', () => {
  for (const action of ['start', 'stop', 'login', 'install-deps', 'nonsense']) {
    const r = whyAction(action, {}, say)
    assert.equal(typeof r, 'string')
  }
})

test('a missing lookup returns the key rather than throwing', () => {
  assert.equal(whyAction('stop', { busy: false, running: false }), 'whyNotRunning')
})

// --- the renderer must actually show what usageView decided -------------------

// A pure function that returns 'stale' is worth nothing if the renderer throws the
// answer away. It did: the notes were appended to `body` and then the stats block
// replaced `body` wholesale, so the stale marker was computed on every failed poll
// and never once reached the screen. Pin the shape that makes it impossible.
test('renderUsageRegion keeps the honesty notes in their own buffer', () => {
  const src = readFileSync(path.join(ROOT, 'lib/panel.js'), 'utf8')
  assert.ok(
    src.includes("'<div class=\"ow-tabs\">' + tabs + '</div>' + notes + body"),
    'the usage card must render `notes` before `body` - appending notes to body loses them',
  )
  // Scoped to renderUsageRegion: other regions build `body` once and have no wholesale
  // replacement, so for them `body += noteHtml` is correct. The rule this pins is local
  // to the one function whose stats block overwrites `body`.
  const start = src.indexOf('function renderUsageRegion()')
  assert.ok(start !== -1, 'renderUsageRegion must exist')
  const end = src.indexOf('\n  function refreshUsage()', start)
  assert.ok(end > start, 'renderUsageRegion must end where refreshUsage begins')
  const fn = src.slice(start, end)
  assert.equal(
    /body\s*\+=\s*noteHtml/.test(fn),
    false,
    'notes must not be appended to body: the stats block replaces body and silently drops them',
  )
})
