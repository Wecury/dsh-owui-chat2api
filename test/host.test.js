import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ROW_DEFAULTS } from '../lib/rows.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BINARY = path.join(
  ROOT,
  'dist',
  'bin',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'owui-server.exe' : 'owui-server',
)
const ENV_KEYS = [
  'DSH_HOME',
  'OWUI_RUNTIME_FILE',
  'OWUI_SERVER_BIN',
  'OWUI_DSH_PROFILE_PATCH',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'OWUI_BIND_HOST',
  'OWUI_BIND_PORT',
  'OWUI_ROW_JSON',
  'OWUI_UI_DIR',
]

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('the host bridge supervises the bundled Rust service and proxies the guarded API', {
  skip: fs.existsSync(BINARY) ? false : 'dist binary missing; run `npm run build` first',
  timeout: 90000,
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owui-host-'))
  const runtimeFile = path.join(home, 'runtime.json')
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

  for (const key of ENV_KEYS) delete process.env[key]
  process.env.DSH_HOME = home
  process.env.OWUI_RUNTIME_FILE = runtimeFile
  process.env.OWUI_SERVER_BIN = BINARY
  process.env.OWUI_DSH_PROFILE_PATCH = path.join(home, 'cordis.patch.yml')

  const routes = new Map()
  const effects = []
  let origin = ''
  const web = {
    getOrigin: () => origin,
    register({ kind, path: routePath, handler }) {
      assert.equal(kind, 'exact')
      routes.set(routePath, handler)
      return () => {
        if (routes.get(routePath) === handler) routes.delete(routePath)
      }
    },
  }
  const ctx = {
    webServer: web,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
  }
  const server = http.createServer((req, res) => {
    let pathname
    try { pathname = new URL(req.url, 'http://localhost').pathname } catch (e) { pathname = '' }
    const handler = routes.get(pathname)
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    handler(req, res)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  origin = `http://127.0.0.1:${server.address().port}`

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    for (const dispose of effects.splice(0).reverse()) {
      try { dispose() } catch (e) {}
    }
    await new Promise((resolve) => server.close(resolve))
    for (const key of ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  t.after(async () => {
    await stop()
    try { fs.rmSync(home, { recursive: true, force: true }) } catch (e) {}
  })

  const { apply } = await import('../lib/index.js')
  apply(ctx, { ...ROW_DEFAULTS, port: 0 })

  async function request(pathname, { method = 'GET', headers = {}, body } = {}) {
    const response = await fetch(origin + pathname, {
      method,
      headers: { origin, ...headers },
      body,
      cache: 'no-store',
      redirect: 'manual',
    })
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch (e) {}
    return { status: response.status, headers: response.headers, text, json }
  }

  let status = null
  let last = ''
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await request('/dsh-owui-chat2api/api/status')
    last = response.status + ' ' + response.text.slice(0, 200)
    if (response.status === 200) {
      status = response.json
      break
    }
    assert.equal(response.status, 503, 'unexpected response while waiting for the Rust service: ' + last)
    await delay(150)
  }
  assert.ok(status, 'the Rust service never became ready: ' + last)
  assert.equal(status.serviceEnabled, true)
  assert.equal(status.credentialPresent, false)
  assert.match(status.dbPath, /dsh-owui-chat2api-usage\.db$/)
  assert.ok(fs.existsSync(runtimeFile), 'the Rust service must publish its runtime endpoint')

  const config = await request('/dsh-owui-chat2api/api/config')
  assert.equal(config.status, 200)
  assert.equal(config.json.config.port, 0)
  assert.ok(config.json.config.lockedFields.includes('port'), 'the DSH row port must lock the panel field')

  const guarded = await request('/dsh-owui-chat2api/api/models/toggle', {
    method: 'POST',
    headers: {
      origin: 'http://evil.example',
      'x-requested-with': 'dsh-owui',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ id: 'not-a-model', enabled: false }),
  })
  assert.equal(guarded.status, 403)
  assert.match(guarded.text, /evil\.example/)

  const ui = await request('/dsh-owui-chat2api/ui/')
  assert.equal(ui.status, 200)
  assert.match(ui.headers.get('content-type') || '', /text\/html/)
  assert.match(ui.text, /owui_ui\.js/)

  const missing = await request('/dsh-owui-chat2api/ui/nope.js')
  assert.equal(missing.status, 404)

  const uiRedirect = await request('/dsh-owui-chat2api/ui')
  assert.equal(uiRedirect.status, 302)
  assert.equal(uiRedirect.headers.get('location'), '/dsh-owui-chat2api/ui/')

  const wasm = await request('/dsh-owui-chat2api/ui/owui_ui_bg.wasm')
  assert.equal(wasm.status, 200)
  assert.match(wasm.headers.get('content-type') || '', /application\/wasm/)

  const put = await request('/dsh-owui-chat2api/api/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'dsh-owui' },
    body: JSON.stringify({ apiKey: 'integration-secret' }),
  })
  assert.equal(put.status, 200, put.text)
  assert.equal(put.json.config.apiKeySet, true)

  const cleared = await request('/dsh-owui-chat2api/api/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'dsh-owui' },
    body: JSON.stringify({ clearApiKey: true }),
  })
  assert.equal(cleared.status, 200, cleared.text)
  assert.equal(cleared.json.config.apiKeySet, false)

  await stop()
  await delay(150)
  assert.equal(fs.existsSync(runtimeFile), false, 'cleanup must remove the runtime endpoint file')
})

test('the host exports the DSH plugin face and a schema-backed config', async () => {
  const plugin = await import('../lib/index.js')
  assert.equal(plugin.name, 'dsh-owui-chat2api')
  assert.deepEqual(plugin.inject, ['webServer'])
  assert.equal(typeof plugin.apply, 'function')
  assert.ok(plugin.Config, 'Config must be exported for DSH Settings')
})
