// test/http-guard.test.js - the host routes must refuse cross-site callers.
//
// lib/http-guard.js is pure (no I/O), so every case here is a plain object. The
// rule under test is the one that closes the P0 finding in
// docs/AUDIT-AND-PLAN.md 5.1: an attacker page must not be able to POST to
// /dsh-owui-chat2api/api/config and repoint baseUrl or chat2apiDir.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkRequest, isAllowedOrigin, ownHosts, REQUESTED_WITH } from '../lib/http-guard.js'

// A fake webServer: only getOrigin() is used by the guard.
const web = { getOrigin: () => 'http://127.0.0.1:57685' }

function req(method, headers) {
  return { method, headers: Object.assign({ host: '127.0.0.1:57685' }, headers || {}) }
}

test('same-origin POST with the marker is accepted', () => {
  const r = checkRequest(req('POST', {
    origin: 'http://127.0.0.1:57685',
    'x-requested-with': REQUESTED_WITH,
    'content-type': 'application/json',
  }), web)
  assert.deepEqual(r, { ok: true })
})

test('cross-site Origin is refused even with the marker', () => {
  const r = checkRequest(req('POST', {
    origin: 'http://evil.example',
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.equal(r.ok, false)
  assert.match(r.reason, /evil\.example/)
})

test('a literal "null" Origin is refused (sandboxed iframe / file:// page)', () => {
  const r = checkRequest(req('POST', { origin: 'null', 'x-requested-with': REQUESTED_WITH }), web)
  assert.equal(r.ok, false)
})

test('Sec-Fetch-Site: cross-site is refused even without Origin', () => {
  const r = checkRequest(req('GET', { 'sec-fetch-site': 'cross-site' }), web)
  assert.equal(r.ok, false)
  assert.match(r.reason, /cross-site/)
})

test('a browser POST without the X-Requested-With marker is refused', () => {
  // This is the exact shape of the original exploit: a simple text/plain POST
  // from another origin sends Origin but never a custom header.
  const r = checkRequest(req('POST', {
    origin: 'http://127.0.0.1:57685',
    'content-type': 'text/plain',
  }), web)
  assert.equal(r.ok, false)
  assert.match(r.reason, /X-Requested-With/)
})

test('a browser GET needs no marker (the panel polls status every 3s)', () => {
  const r = checkRequest(req('GET', { origin: 'http://127.0.0.1:57685' }), web)
  assert.deepEqual(r, { ok: true })
})

test('a non-browser client (no Origin, no Sec-Fetch-Site) is allowed', () => {
  assert.deepEqual(checkRequest(req('POST', {}), web), { ok: true })
  assert.deepEqual(checkRequest({ method: 'POST', headers: {} }, web), { ok: true })
})

test('a foreign Referer is refused when Origin is absent', () => {
  const r = checkRequest(req('GET', { referer: 'http://evil.example/page' }), web)
  assert.equal(r.ok, false)
  assert.match(r.reason, /referer/i)
})

test('a same-origin Referer is accepted', () => {
  const r = checkRequest(req('GET', { referer: 'http://127.0.0.1:57685/?token=abc' }), web)
  assert.deepEqual(r, { ok: true })
})

test('the desktop shell dsh-app:// origin is accepted', () => {
  assert.equal(isAllowedOrigin('dsh-app://app', req('GET', {}), web), true)
  assert.deepEqual(checkRequest(req('POST', {
    origin: 'dsh-app://app',
    'x-requested-with': REQUESTED_WITH,
  }), web), { ok: true })
})

test('ownHosts follows the Host header so a remote/proxied DSH still works', () => {
  const hosts = ownHosts(req('GET', { host: 'dsh.example:8443', 'x-forwarded-proto': 'https' }), web)
  assert.ok(hosts.has('dsh.example:8443'))
  assert.ok(hosts.has('127.0.0.1:57685'))
  const r = checkRequest(req('POST', {
    host: 'dsh.example:8443',
    'x-forwarded-proto': 'https',
    origin: 'https://dsh.example:8443',
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.deepEqual(r, { ok: true })
})

test('a scheme-only mismatch is accepted (reverse proxy terminates TLS)', () => {
  // The browser says https, this process only knows http. Locking the user out
  // over that would be worse than the theoretical risk of a same-host origin.
  const r = checkRequest(req('POST', {
    origin: 'https://127.0.0.1:57685',
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.deepEqual(r, { ok: true })
})

test('a different PORT on the same host is refused', () => {
  const r = checkRequest(req('POST', {
    origin: 'http://127.0.0.1:9999',
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.equal(r.ok, false)
})

test('getOrigin() throwing (listener not bound) does not break the guard', () => {
  const broken = { getOrigin: () => { throw new Error('webserver: origin read before the listener bound a port') } }
  assert.deepEqual(checkRequest(req('GET', { origin: 'http://127.0.0.1:57685' }), broken), { ok: true })
  assert.equal(checkRequest(req('GET', { origin: 'http://evil.example' }), broken).ok, false)
})

test('header values are matched case-insensitively (Node lowercases them)', () => {
  // Node's http module lowercases header names; the guard must not depend on the
  // caller preserving case, and the marker value itself is compared lowercased.
  const r = checkRequest(req('POST', {
    origin: 'http://127.0.0.1:57685',
    'x-requested-with': 'DSH-OWUI',
  }), web)
  assert.deepEqual(r, { ok: true })
})

test('array-valued headers (repeated header lines) take the first value', () => {
  const r = checkRequest(req('POST', {
    origin: ['http://127.0.0.1:57685', 'http://evil.example'],
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.deepEqual(r, { ok: true })
  const bad = checkRequest(req('POST', {
    origin: ['http://evil.example', 'http://127.0.0.1:57685'],
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.equal(bad.ok, false)
})

test('a trailing slash on either side does not cause a false refusal', () => {
  const r = checkRequest(req('POST', {
    origin: 'http://127.0.0.1:57685/',
    'x-requested-with': REQUESTED_WITH,
  }), web)
  assert.deepEqual(r, { ok: true })
})

// Wiring test: the guard is only worth anything if EVERY /api/* route goes
// through it. A new route registered with web.register() directly would silently
// reopen the hole, so this pins the shape of lib/index.js.
test('lib/index.js registers every /api/* route through the guarded api() helper', async () => {
  const { readFileSync } = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const src = readFileSync(path.join(root, 'lib', 'index.js'), 'utf8')

  const unguarded = src.match(/web\.register\(\{[^}]*path:\s*ROUTE \+ '\/api\//g) || []
  assert.deepEqual(unguarded, [], 'these /api/* routes bypass the same-origin guard')

  const guarded = src.match(/\bapi\('\/api\//g) || []
  assert.ok(guarded.length >= 10, 'expected every /api/* route to use api(), found ' + guarded.length)

  // The asset routes (panel.js/css/i18n) stay on plain web.register(): they are
  // read-only static files and are loaded by <link>/<script>, which cannot carry
  // the marker header.
  const assets = src.match(/web\.register\(\{[^}]*path:\s*ROUTE \+ '\/panel/g) || []
  assert.equal(assets.length, 3, 'the three panel asset routes must stay on web.register()')
})

