// test/usage-route.test.js - the host-side usage proxy, over real sockets.
//
// /api/usage is not a passthrough: it forwards the range (and, for the request
// detail, the row limit) to the python proxy, then attaches the per-model and
// per-request cost from the manual price table, because python knows tokens and
// nothing about money. Both halves are pinned here against a fake upstream, since
// neither is observable from the pure-function suites.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-usage-route-'))
process.env.DSH_HOME = HOME
fs.writeFileSync(path.join(HOME, 'dsh-owui-chat2api-control.json'), JSON.stringify({
  chat2apiDir: '', baseUrl: 'https://your-open-webui.example.com',
  host: '127.0.0.1', port: 8000, autoStart: false,
}))

const ROUTE = '/dsh-owui-chat2api'
let server = null      // the host routes under test
let upstream = null    // the fake python proxy
let origin = ''
let upstreamOrigin = ''
let dispose = null
const seen = []        // every request the fake upstream received

// One payload that exercises every branch the cost overlay has: two priced models
// (one with cache hits), one unpriced model, and rows for the detail table.
const PAYLOAD = {
  range: 'today',
  summary: { calls: 3, in_tokens: 3000, out_tokens: 600, cached_tokens: 2000, latency_ms: 900, errors: 0 },
  per_model: [
    { model: 'priced-a', calls: 1, in_tokens: 1000, out_tokens: 200, cached_tokens: 1000 },
    { model: 'priced-b', calls: 1, in_tokens: 1000, out_tokens: 200, cached_tokens: 0 },
    { model: 'free-model', calls: 1, in_tokens: 1000, out_tokens: 200, cached_tokens: 0 },
  ],
  daily: [],
}

const RECENT = {
  range: 'recent',
  rows: [
    { ts: 1700000000, model: 'priced-a', in_tokens: 1000, out_tokens: 200, cached_tokens: 1000, status: 200, is_stream: 1, ttft_ms: 250, latency_ms: 400 },
    { ts: 1700000001, model: 'free-model', in_tokens: 500, out_tokens: 100, cached_tokens: 0, status: 0, is_stream: 1, ttft_ms: 0, latency_ms: 700 },
  ],
}

function routesFor(map) {
  return http.createServer((req, res) => {
    const handler = map.get(String(req.url || '').split('?')[0])
    if (!handler) { res.writeHead(404); res.end('not found'); return }
    Promise.resolve(handler(req, res)).catch((e) => {
      try { res.writeHead(500); res.end(String((e && e.message) || e)) } catch (x) {}
    })
  })
}

before(async () => {
  // Fake python proxy: records the query it was asked for, answers with the payload
  // matching the requested range.
  upstream = http.createServer((req, res) => {
    seen.push(String(req.url || ''))
    const u = new URL(req.url, 'http://x')
    const body = u.searchParams.get('range') === 'recent' ? RECENT : PAYLOAD
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  upstreamOrigin = 'http://127.0.0.1:' + upstream.address().port

  const routes = new Map()
  server = routesFor(routes)
  const web = {
    getOrigin: () => origin,
    register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
    tapIndex: () => () => {},
  }
  const mod = await import('../lib/index.js')
  dispose = mod.apply({ webServer: web, effect: (fn) => fn() }) || null
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  origin = 'http://127.0.0.1:' + server.address().port

  // Point the plugin at the fake proxy and give one model a price, both through the
  // real routes so the files are written the way the panel writes them.
  const port = upstream.address().port
  const saved = await call(ROUTE + '/api/config', browserPost({ port }))
  assert.equal(saved.status, 200)
  const priced = await call(ROUTE + '/api/prices', browserPost({
    currency: '¥',
    prices: {
      'priced-a': { input: 10, cached: 2, output: 30 },
      'priced-b': { input: 1, cached: 0, output: 2 },
    },
  }))
  assert.equal(priced.status, 200)
})

after(async () => {
  if (typeof dispose === 'function') { try { dispose() } catch (e) {} }
  if (server) await new Promise((r) => server.close(r))
  if (upstream) await new Promise((r) => upstream.close(r))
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

test('the range is forwarded to the proxy unchanged', async () => {
  seen.length = 0
  const r = await call(ROUTE + '/api/usage?range=yesterday', { headers: { Origin: origin } })
  assert.equal(r.status, 200)
  assert.ok(seen[0].includes('range=yesterday'), 'the proxy must be asked for the same range')
})

test('an unknown range is forwarded as given, not silently defaulted', async () => {
  // The panel only sends the four known ranges, but a wrong value must not become
  // "today": that would report a different range's numbers under the wrong label.
  seen.length = 0
  await call(ROUTE + '/api/usage?range=nonsense', { headers: { Origin: origin } })
  assert.ok(seen[0].includes('range=nonsense'))
})

test('the request-detail limit is forwarded, so the panel can ask for 50 rows', async () => {
  seen.length = 0
  const r = await call(ROUTE + '/api/usage?range=recent&limit=50', { headers: { Origin: origin } })
  assert.equal(r.status, 200)
  assert.ok(seen[0].includes('range=recent'), 'range=recent must reach the proxy')
  assert.ok(seen[0].includes('limit=50'), 'limit must reach the proxy, not be dropped host-side')
  assert.equal(r.json.rows.length, 2)
})

test('the limit is not forwarded for the aggregate ranges', async () => {
  // limit is meaningless there and the proxy would ignore it; forwarding it anyway
  // would suggest the panel can page an aggregate, which it cannot.
  seen.length = 0
  await call(ROUTE + '/api/usage?range=today&limit=5', { headers: { Origin: origin } })
  assert.equal(seen[0].includes('limit='), false)
})

test('per-model cost is computed from the price table, and unpriced models are named', async () => {
  const r = await call(ROUTE + '/api/usage?range=today', { headers: { Origin: origin } })
  const byModel = Object.fromEntries(r.json.per_model.map((m) => [m.model, m]))
  // priced-a: 0 cached-free tokens at 10, 1000 cached at 2, 200 out at 30
  assert.equal(byModel['priced-a'].cost, 0 + 1000 / 1e6 * 2 + 200 / 1e6 * 30)
  assert.equal(byModel['priced-b'].cost, 1000 / 1e6 * 1 + 200 / 1e6 * 2)
  assert.equal('cost' in byModel['free-model'], false, 'an unpriced model must not be given a cost')
  assert.deepEqual(r.json.unpriced, ['free-model'])
  assert.equal(r.json.priced, true)
  assert.equal(r.json.currency, '¥')
  assert.equal(r.json.summary.cost, byModel['priced-a'].cost + byModel['priced-b'].cost)
})

test('every detail row carries its own cost and says whether that cost is known', async () => {
  const r = await call(ROUTE + '/api/usage?range=recent&limit=50', { headers: { Origin: origin } })
  const [priced, unpriced] = r.json.rows
  assert.equal(priced.costKnown, true)
  assert.equal(priced.cost, 1000 / 1e6 * 2 + 200 / 1e6 * 30)
  assert.equal(unpriced.costKnown, false, 'an unpriced row must say so instead of reporting 0')
  assert.equal('cost' in unpriced, false)
})

test('the usage route refuses a cross-site caller like every other route', async () => {
  const r = await call(ROUTE + '/api/usage?range=today', { headers: { Origin: 'http://evil.example' } })
  assert.equal(r.status, 403)
})

test('an unreachable proxy is reported as a failed read, not as empty usage', async () => {
  // The whole point of the panel's honesty work: a dead proxy must not read as
  // "0 calls today". The route says ok:false with a reason.
  // The fake dies by dropping the socket (a closed port answers the same way) - the
  // 8 s abort in the route is for a proxy that hangs, and waiting it out here would
  // cost the suite 8 s for no extra coverage.
  const dead = http.createServer((req) => req.socket.destroy())
  await new Promise((r) => dead.listen(0, '127.0.0.1', r))
  const port = dead.address().port
  await call(ROUTE + '/api/config', browserPost({ port }))
  const r = await call(ROUTE + '/api/usage?range=today', { headers: { Origin: origin } })
  assert.equal(r.json.ok, false)
  assert.ok(r.json.message, 'a failed read must carry a reason')
  assert.equal('summary' in r.json, false)
  await new Promise((res) => dead.close(res))
  // Put the working upstream back for any later test.
  await call(ROUTE + '/api/config', browserPost({ port: Number(upstreamOrigin.split(':').pop()) }))
})
