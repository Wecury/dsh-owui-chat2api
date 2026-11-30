// test/routes.test.js - the real host routes, exercised over a real socket.
//
// The other suites test pure functions; this one is the only test that proves the
// wiring: lib/index.js is applied to a fake webServer whose routes are served by a
// real http.Server, and the requests are made exactly the way a browser page, the
// panel, and curl make them. It pins the P0 finding from docs/AUDIT-AND-PLAN.md
// 5.1 (cross-site POST rewriting the control file) and the panel's own traffic
// shape, which must keep working.
//
// DSH_HOME points at a temp dir BEFORE lib/config.js is imported, so the control
// file, prices file and usage DB of the real installation are never touched.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-routes-'))
process.env.DSH_HOME = HOME
// Offline and inert: a placeholder baseUrl means autostart refuses to spawn, so
// no python is ever launched by this suite.
fs.writeFileSync(path.join(HOME, 'dsh-owui-chat2api-control.json'), JSON.stringify({
  chat2apiDir: '', baseUrl: 'https://your-open-webui.example.com',
  host: '127.0.0.1', port: 8000, autoStart: false,
}))

const ROUTE = '/dsh-owui-chat2api'
let server = null
let origin = ''
let routes = null
let dispose = null

function controlFile() {
  return JSON.parse(fs.readFileSync(path.join(HOME, 'dsh-owui-chat2api-control.json'), 'utf8'))
}

before(async () => {
  routes = new Map()
  server = http.createServer((req, res) => {
    const handler = routes.get(String(req.url || '').split('?')[0])
    if (!handler) { res.writeHead(404); res.end('not found'); return }
    Promise.resolve(handler(req, res)).catch((e) => {
      try { res.writeHead(500); res.end(String((e && e.message) || e)) } catch (x) {}
    })
  })
  const web = {
    getOrigin: () => origin,
    register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
    tapIndex: () => () => {},
  }
  const mod = await import('../lib/index.js')
  dispose = mod.apply({ webServer: web, effect: (fn) => fn() }) || null
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  origin = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  if (typeof dispose === 'function') { try { dispose() } catch (e) {} }
  if (server) await new Promise((r) => server.close(r))
  fs.rmSync(HOME, { recursive: true, force: true })
})

async function call(pathname, init) {
  const r = await fetch(origin + pathname, init)
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch (e) {}
  return { status: r.status, text, json }
}

const browserPost = (body, extra) => ({
  method: 'POST',
  headers: Object.assign({ Origin: origin, 'Content-Type': 'application/json', 'X-Requested-With': 'dsh-owui' }, extra || {}),
  body: JSON.stringify(body || {}),
})

// ---- the P0 exploit, and every route that could carry it ----

test('cross-site POST cannot rewrite the control file (P0 5.1)', async () => {
  const before = controlFile()
  const r = await call(ROUTE + '/api/config', {
    method: 'POST',
    headers: { Origin: 'http://evil.example', 'Content-Type': 'text/plain' },
    body: JSON.stringify({ baseUrl: 'https://attacker.example', port: 9999 }),
  })
  assert.equal(r.status, 403)
  assert.match(r.json.message, /evil\.example/)
  assert.deepEqual(controlFile(), before, 'a refused request must not touch the control file')
})

test('a browser POST without the marker header is refused (forces a preflight)', async () => {
  const r = await call(ROUTE + '/api/config', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'text/plain' },
    body: '{"port":9999}',
  })
  assert.equal(r.status, 403)
  assert.match(r.json.message, /X-Requested-With/)
  assert.equal(controlFile().port, 8000)
})

test('every state-changing route refuses a cross-site Origin', async () => {
  const paths = ['/api/config', '/api/start', '/api/stop', '/api/login',
    '/api/effort-scan', '/api/effort-scan-force', '/api/install-deps', '/api/prices']
  for (const p of paths) {
    const r = await call(ROUTE + p, { method: 'POST', headers: { Origin: 'http://evil.example' } })
    assert.equal(r.status, 403, p + ' must refuse a cross-site Origin')
  }
})

test('read routes refuse a cross-site Origin too (config/usage/prices leak state)', async () => {
  for (const p of ['/api/status', '/api/config', '/api/usage', '/api/prices']) {
    const r = await call(ROUTE + p, { headers: { Origin: 'http://evil.example' } })
    assert.equal(r.status, 403, p + ' must refuse a cross-site Origin')
  }
})

test('Sec-Fetch-Site: cross-site is refused even with no Origin header', async () => {
  const r = await call(ROUTE + '/api/stop', { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(r.status, 403)
  assert.match(r.json.message, /cross-site/)
})

// ---- the legitimate callers must keep working ----

test('the panel poll (same-origin GET, no marker) still returns status', async () => {
  const r = await call(ROUTE + '/api/status', { headers: { Origin: origin } })
  assert.equal(r.status, 200)
  assert.ok(r.json.config, 'status must carry the config')
  assert.ok(Array.isArray(r.json.log), 'status must carry the log tail')
  assert.ok(r.json.chat2apiDirInfo, 'status must carry the resolved python dir')
})

test('the panel save (same-origin POST + marker) still writes config', async () => {
  const r = await call(ROUTE + '/api/config', browserPost({ autoStart: false }))
  assert.equal(r.status, 200)
  assert.equal(r.json.config.autoStart, false)
  assert.equal(controlFile().autoStart, false)
})

test('a non-browser caller (no Origin, no Sec-Fetch-Site) is still served', async () => {
  // curl, the CLI, and this suite have no Origin: they already have local code
  // execution, so the guard does not lock them out.
  const r = await call(ROUTE + '/api/status', {})
  assert.equal(r.status, 200)
})

test('the panel asset routes stay open (a <link>/<script> cannot send headers)', async () => {
  for (const [p, type] of [['/panel.css', /text\/css/], ['/panel.js', /javascript/], ['/panel-i18n.js', /javascript/]]) {
    const r = await call(ROUTE + p, {})
    assert.equal(r.status, 200, p + ' must be servable')
    assert.ok(r.text.length > 100, p + ' must return the file body')
  }
})

test('unknown routes under our prefix still 404 (no fallback handler)', async () => {
  const r = await call(ROUTE + '/api/nope', {})
  assert.equal(r.status, 404)
})

test('the methods each route accepts are still enforced (405, not 403)', async () => {
  const r = await call(ROUTE + '/api/start', { headers: { Origin: origin } }) // GET on a POST route
  assert.equal(r.status, 405)
})

test('the confirm-dir route refuses an unconfirmable directory with a reason', async () => {
  // Nothing configured: the panel button is not even rendered, but a direct call
  // must fail loudly instead of silently recording an empty fingerprint.
  const r = await call(ROUTE + '/api/confirm-dir', browserPost({}))
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, false)
  assert.match(r.json.message, /no chat2apiDir/)
})

test('the confirm-dir route is behind the same-origin guard', async () => {
  const r = await call(ROUTE + '/api/confirm-dir', { method: 'POST', headers: { Origin: 'http://evil.example' } })
  assert.equal(r.status, 403)
})

test('status reports the resolved python dir so the panel can show it', async () => {
  const r = await call(ROUTE + '/api/status', { headers: { Origin: origin } })
  assert.equal(r.status, 200)
  assert.equal(r.json.chat2apiDirInfo.source, 'bundled')
  assert.ok(r.json.bundledChat2apiDir)
})
