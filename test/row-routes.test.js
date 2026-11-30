// test/row-routes.test.js - the settings row reaching the panel over the wire.
//
// test/row-config.test.js pins the merge rule as a pure function; this file proves
// the same rule survives the actual path a user takes: DSH validates the Config
// schema, calls apply(ctx, config), and the panel then asks /api/status what it is
// allowed to edit and posts /api/config what it wants to change. Both answers must
// agree with the merge rule, or the panel would show editable fields whose saves
// silently revert.
//
// A separate process from test/routes.test.js because node's test runner gives each
// file its own process, and both lib/config.js and lib/index.js keep module state.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-rowroutes-'))
process.env.DSH_HOME = HOME
fs.writeFileSync(path.join(HOME, 'dsh-owui-chat2api-control.json'), JSON.stringify({
  chat2apiDir: '', baseUrl: 'https://panel.example.com',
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
  // Exactly what the DSH loader does: validate the declared schema, hand the result
  // to apply. The row sets `port` to a non-default and leaves everything else alone.
  const row = mod.Config['~standard'].validate({ port: 9123 })
  assert.equal(row.issues, undefined)
  dispose = mod.apply({ webServer: web, effect: (fn) => fn() }, row.value) || null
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

const browserPost = (body) => ({
  method: 'POST',
  headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Requested-With': 'dsh-owui' },
  body: JSON.stringify(body || {}),
})

test('status reports the row override and the merged config', async () => {
  const r = await call(ROUTE + '/api/status')
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.rowOverrides, { port: 9123 },
    'only the field the row actually changed may be reported as locked')
  assert.equal(r.json.config.port, 9123, 'the row value is the one in force')
  assert.equal(r.json.config.baseUrl, 'https://panel.example.com',
    'a field the row left alone still comes from the panel')
})

test('a panel save of a row-owned field is refused and named', async () => {
  const r = await call(ROUTE + '/api/config', browserPost({ port: 8000, baseUrl: 'https://panel2.example.com' }))
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.refused, ['port'], 'the panel must be told which key it could not change')
  assert.equal(r.json.config.port, 9123, 'the row value survives the save')
  assert.equal(r.json.config.baseUrl, 'https://panel2.example.com', 'the other key still saves')
})

test('the refused value never reaches the control file', async () => {
  const raw = controlFile()
  assert.equal(raw.port, 8000,
    'disk keeps the panel\'s own value, so clearing the row later cannot resurrect the row value')
  assert.equal(raw.baseUrl, 'https://panel2.example.com')
})
