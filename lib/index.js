// dsh-owui-chat2api - DSH host half.
//
// This file is only the DSH wiring layer: a small settings schema, exact
// same-origin guarded routes, an iframe UI host, and a supervisor that keeps
// the bundled Rust service alive. All product logic (routing, protocol
// translation, credential storage, usage DB, model probing) lives in the Rust
// `owui-server` binary, and all product UI lives in the Rust/WASM panel under
// dist/ui. No Python is involved and no runtime dependency has to be installed
// by the user.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { checkRequest } from './http-guard.js'
import { ROW_DEFAULTS, rowOverrides, bindChanged } from './rows.js'

const name = 'dsh-owui-chat2api'
const inject = ['webServer']

// DSH Settings > Plugins row. Defaults MUST match lib/rows.js and the Rust
// ConfigStore. Every field is volatile so a save is applied to the running
// service instead of restarting this plugin (and the Rust child it owns).
const Config = Schema.object({
  baseUrl: Schema.string().default(ROW_DEFAULTS.baseUrl).volatile()
    .description('Base URL of your Open WebUI instance, for example https://chat.example.com. The placeholder default means "not configured yet".'),
  host: Schema.string().default(ROW_DEFAULTS.host).volatile()
    .description('Address the proxy listens on. Keep 127.0.0.1 unless another machine must reach it.'),
  port: Schema.number().default(ROW_DEFAULTS.port).volatile()
    .description('Port the proxy listens on. The DSH provider entry must point at the same port.'),
  enabled: Schema.boolean().default(ROW_DEFAULTS.enabled).volatile()
    .description('Serve the /v1 API. The management panel and usage history remain available when off.'),
  retentionDays: Schema.number().default(ROW_DEFAULTS.retentionDays).volatile()
    .description('Days of call history to keep in the usage database. 0 keeps everything. Shorter windows are pruned when the service starts.'),
  apiKey: Schema.string().default(ROW_DEFAULTS.apiKey).volatile()
    .description('Key the proxy requires on inbound /v1 requests. Leave empty for none. Set one before binding to 0.0.0.0.'),
})

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROUTE = '/dsh-owui-chat2api'
const UI_DIR = path.join(ROOT, 'dist', 'ui')
const INTERNAL_HEADER = 'x-owui-internal-token'
const MAX_BODY = 2 * 1024 * 1024
const READY_TIMEOUT_MS = 15000
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000
const TICK_MS = 2500
const MAX_BUFFERED_LOG_LINES = 30

const UI_FILES = new Map([
  ['/ui', { redirect: '/ui/' }],
  ['/ui/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/ui/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/ui/owui_ui.js', { file: 'owui_ui.js', type: 'text/javascript; charset=utf-8' }],
  ['/ui/owui_ui_bg.wasm', { file: 'owui_ui_bg.wasm', type: 'application/wasm' }],
  ['/ui/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
])

// Exact same-origin API routes the Rust service exposes under /internal/api.
const API_ROUTES = new Map([
  ['/api/status', ['GET']],
  ['/api/config', ['GET', 'PUT']],
  ['/api/models', ['GET']],
  ['/api/models/toggle', ['POST']],
  ['/api/models/probe', ['GET', 'POST']],
  ['/api/models/sync', ['POST']],
  ['/api/usage', ['GET']],
  ['/api/prices', ['GET', 'PUT']],
  ['/api/auth/login', ['POST']],
  ['/api/auth/browser-login', ['POST']],
  ['/api/auth/logout', ['POST']],
])

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sendJson(res, status, body) {
  if (res.headersSent) { try { res.end() } catch (e) {} return }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY) {
        settled = true
        reject(Object.assign(new Error('request body is too large'), { status: 413 }))
        try { req.resume() } catch (e) {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)) } })
    req.on('error', (error) => { if (!settled) { settled = true; reject(error) } })
  })
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { return null }
}

function resolveBinary() {
  const exe = process.platform === 'win32' ? 'owui-server.exe' : 'owui-server'
  const override = String(process.env.OWUI_SERVER_BIN || '').trim()
  const candidates = [
    override,
    path.join(ROOT, 'dist', 'bin', process.platform + '-' + process.arch, exe),
    path.join(ROOT, 'dist', 'bin', exe),
    path.join(ROOT, 'dist', exe),
    path.join(ROOT, 'rust', 'target', 'release', exe),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate } catch (e) {}
  }
  return ''
}

function formatHost(host) {
  let h = String(host || '').trim()
  if (!h) h = '127.0.0.1'
  if (h === '0.0.0.0') h = '127.0.0.1'
  else if (h === '::' || h === '[::]') h = '::1'
  if (h.includes(':') && !h.startsWith('[')) h = '[' + h + ']'
  return h
}

function profilePatchPath(home, env) {
  if (env.OWUI_DSH_PROFILE_PATCH) return env.OWUI_DSH_PROFILE_PATCH
  if (env.DSH_PROFILE_DIR) return path.join(env.DSH_PROFILE_DIR, 'cordis.patch.yml')
  if (env.DSH_PROFILE) return path.join(home, 'profiles', env.DSH_PROFILE, 'cordis.patch.yml')
  // The desktop host launches host.js with the active profile directory as an
  // argv entry, but does NOT put DSH_PROFILE_DIR into its own process.env.
  // Without this fallback `profile_patch` is None and model sync has nowhere
  // to write (it would say "no DSH profile patch is available").
  const profiles = path.join(home, 'profiles')
  for (const arg of process.argv.slice(1)) {
    if (typeof arg !== 'string' || !path.isAbsolute(arg)) continue
    const relative = path.relative(profiles, path.resolve(arg))
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
    const candidate = path.join(path.resolve(arg), 'cordis.patch.yml')
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch (e) {}
  }
  return ''
}

function apply(ctx, config) {
  const env = process.env
  const home = path.resolve(env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  const runtimeFile = env.OWUI_RUNTIME_FILE || path.join(home, 'dsh-owui-chat2api-runtime.json')
  const patchPath = profilePatchPath(home, env)
  const internalToken = crypto.randomBytes(32).toString('hex')
  const disposers = []
  const web = ctx.webServer

  let disposed = false
  let timer = null
  let childRef = null
  let backendReady = false
  let backendBase = ''
  let spawnPromise = null
  let reconcilePromise = null
  let failures = 0
  let nextAttemptAt = 0
  let lastFailure = ''
  let lastLoggedFailure = ''
  let lastRows = rowOverrides(config)
  let lastRowsJson = JSON.stringify(lastRows)
  let bufferedLog = []

  const authHeaders = () => ({ Accept: 'application/json', [INTERNAL_HEADER]: internalToken })

  const rememberFailure = (message) => {
    lastFailure = message
    if (message !== lastLoggedFailure) {
      lastLoggedFailure = message
      console.error('[dsh-owui-chat2api] ' + message)
    }
  }

  const logTail = () => {
    if (!bufferedLog.length) return ''
    return ' | ' + bufferedLog.slice(-6).join(' | ')
  }

  const readRuntime = () => {
    const info = readJsonFile(runtimeFile)
    if (!info || typeof info !== 'object') return null
    if (!info.pid || !info.port || !info.host) return null
    return info
  }

  const backendError = (prefix) => {
    if (lastFailure) return prefix + ': ' + lastFailure
    return prefix + ': the bundled Rust service has not started yet'
  }

  const rememberLog = (line) => {
    const text = String(line || '').trim()
    if (!text) return
    bufferedLog.push(text)
    if (bufferedLog.length > MAX_BUFFERED_LOG_LINES) bufferedLog.splice(0, bufferedLog.length - MAX_BUFFERED_LOG_LINES)
  }

  const attachChild = (spawned) => {
    const wire = (stream, writer) => {
      if (!stream) return
      stream.setEncoding('utf8')
      let rest = ''
      stream.on('data', (chunk) => {
        rest += chunk
        const lines = rest.split(/\r?\n/)
        rest = lines.pop() || ''
        for (const line of lines) {
          rememberLog(line)
          writer('[dsh-owui-chat2api:backend] ' + line)
        }
      })
      stream.on('end', () => { if (rest.trim()) { rememberLog(rest); writer('[dsh-owui-chat2api:backend] ' + rest) } })
    }
    wire(spawned.stdout, (line) => console.log(line))
    wire(spawned.stderr, (line) => console.warn(line))
    spawned.on('error', (error) => {
      if (disposed || childRef !== spawned) return
      rememberFailure('failed to start the Rust service: ' + String((error && error.message) || error))
    })
    spawned.on('exit', (code, signal) => {
      if (childRef !== spawned) return
      childRef = null
      backendReady = false
      backendBase = ''
      if (disposed) return
      const reason = 'Rust service exited unexpectedly (' + (code === null ? (signal || 'unknown signal') : 'code ' + code) + ')' + logTail()
      rememberFailure(reason)
      failures += 1
      nextAttemptAt = Date.now() + Math.min(15000, 500 * 2 ** Math.min(failures, 5))
    })
  }

  const stopChild = async () => {
    const spawned = childRef
    childRef = null
    backendReady = false
    backendBase = ''
    if (!spawned) return
    try { spawned.kill('SIGTERM') } catch (e) {}
    if (spawned.exitCode !== null || spawned.signalCode !== null) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { spawned.kill('SIGKILL') } catch (e) {}
        resolve()
      }, 1800)
      timer.unref?.()
      spawned.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }

  const cleanupRuntimeFile = (pid) => {
    const info = readRuntime()
    if (!pid || (info && Number(info.pid) === Number(pid))) {
      try { fs.rmSync(runtimeFile, { force: true }) } catch (e) {}
    }
  }

  const childEnv = () => {
    const child = { ...env }
    child.DSH_HOME = home
    child.OWUI_UI_DIR = UI_DIR
    child.OWUI_INTERNAL_TOKEN = internalToken
    child.OWUI_RUNTIME_FILE = runtimeFile
    child.OWUI_ROW_JSON = JSON.stringify(rowOverrides(config))
    if (patchPath) child.OWUI_DSH_PROFILE_PATCH = patchPath
    return child
  }

  const waitForReady = async (spawned) => {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (disposed) throw new Error('plugin disposed while starting the Rust service')
      if (spawned.exitCode !== null || spawned.signalCode !== null) {
        throw new Error('Rust service exited before becoming ready (code ' + spawned.exitCode + ', signal ' + spawned.signalCode + ')' + logTail())
      }
      const info = readRuntime()
      if (info && Number(info.pid) === Number(spawned.pid) && Number(info.port) > 0) {
        const base = 'http://' + formatHost(info.host) + ':' + Number(info.port)
        try {
          const response = await fetch(base + '/health', { signal: AbortSignal.timeout(1000) })
          if (response.ok) {
            if (disposed || childRef !== spawned) throw new Error('plugin disposed while starting the Rust service')
            backendBase = base
            backendReady = true
            return
          }
        } catch (e) {
          if (disposed || childRef !== spawned) throw e
        }
      }
      await delay(120)
    }
    throw new Error('Rust service did not become ready within ' + Math.round(READY_TIMEOUT_MS / 1000) + 's' + logTail())
  }

  const ensureBackend = async () => {
    if (disposed) return false
    if (backendReady && childRef && childRef.exitCode === null) return true
    if (spawnPromise) return spawnPromise
    if (Date.now() < nextAttemptAt) return false

    spawnPromise = (async () => {
      try {
        if (childRef) await stopChild()
        const binary = resolveBinary()
        if (!binary) {
          rememberFailure('Rust service binary is missing. Reinstall the plugin with its dist/bin folder, or run `npm run build`.')
          nextAttemptAt = Date.now() + 5000
          return false
        }
        cleanupRuntimeFile()
        const spawned = spawn(binary, [], {
          cwd: ROOT,
          env: childEnv(),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        childRef = spawned
        attachChild(spawned)
        await waitForReady(spawned)
        if (disposed || childRef !== spawned) throw new Error('plugin disposed while starting the Rust service')
        failures = 0
        nextAttemptAt = 0
        lastFailure = ''
        lastLoggedFailure = ''
        console.log('[dsh-owui-chat2api] Rust service ready on ' + backendBase + ' (pid ' + spawned.pid + ')')
        return true
      } catch (error) {
        rememberFailure(String((error && error.message) || error))
        failures += 1
        nextAttemptAt = Date.now() + Math.min(15000, 500 * 2 ** Math.min(failures, 5))
        await stopChild()
        return false
      }
    })()
    try {
      return await spawnPromise
    } finally {
      spawnPromise = null
    }
  }

  const syncRows = async () => {
    if (disposed) return
    const next = rowOverrides(config)
    const json = JSON.stringify(next)
    if (json === lastRowsJson) return
    const previous = lastRows
    lastRows = next
    lastRowsJson = json
    if (!backendReady) return

    if (bindChanged(previous, next)) {
      console.log('[dsh-owui-chat2api] listen address changed; restarting the Rust service')
      await stopChild()
      failures = 0
      nextAttemptAt = 0
      await ensureBackend()
      return
    }

    try {
      const response = await fetch(backendBase + '/internal/api/rows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: json,
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        rememberFailure('row override sync failed: HTTP ' + response.status + (text ? ' ' + text.slice(0, 240) : ''))
      }
    } catch (error) {
      rememberFailure('row override sync failed: ' + String((error && error.message) || error))
    }
  }

  const reconcile = async () => {
    if (disposed) return
    if (reconcilePromise) return reconcilePromise
    reconcilePromise = (async () => {
      if (await ensureBackend()) await syncRows()
    })().catch((error) => {
      rememberFailure(String((error && error.message) || error))
    }).finally(() => {
      reconcilePromise = null
    })
    return reconcilePromise
  }

  const serveUi = (req, res, entry) => {
    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    if (entry.redirect) {
      res.writeHead(302, { Location: ROUTE + entry.redirect })
      res.end()
      return
    }
    let body
    try {
      body = fs.readFileSync(path.join(UI_DIR, entry.file))
    } catch (error) {
      const message = 'UI asset ' + entry.file + ' is missing from dist/ui. Rebuild the plugin with `npm run build`.'
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(message)
      return
    }
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    if (method === 'HEAD') res.end()
    else res.end(body)
  }

  const handleApi = async (req, res, apiPath, allowed) => {
    const method = String(req.method || 'GET').toUpperCase()
    if (!allowed.includes(method)) {
      res.setHeader('Allow', allowed.join(', '))
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }
    await reconcile()
    if (disposed) { sendJson(res, 503, { error: 'plugin is disposed' }); return }
    if (!backendReady) { sendJson(res, 503, { error: backendError('The local OWUI bridge is not available') }); return }

    let body
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await readBody(req)
      } catch (error) {
        sendJson(res, error.status || 400, { error: String((error && error.message) || error) })
        return
      }
    }

    let requestUrl
    try { requestUrl = new URL(req.url, 'http://localhost') } catch (e) { requestUrl = null }
    const target = backendBase + '/internal' + apiPath + (requestUrl ? requestUrl.search : '')
    const headers = authHeaders()
    if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type'])

    try {
      const upstream = await fetch(target, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const payload = Buffer.from(await upstream.arrayBuffer())
      if (res.headersSent) return
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': payload.length,
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(payload)
    } catch (error) {
      rememberFailure('backend request failed: ' + String((error && error.message) || error))
      if (childRef && (childRef.exitCode !== null || childRef.signalCode !== null)) backendReady = false
      if (!res.headersSent) sendJson(res, 503, { error: backendError('The local OWUI bridge could not be reached') })
    }
  }

  const cleanup = () => {
    if (disposed) return
    disposed = true
    if (timer) clearInterval(timer)
    const spawned = childRef
    childRef = null
    backendReady = false
    backendBase = ''
    if (spawned) {
      try { spawned.kill('SIGTERM') } catch (e) {}
      cleanupRuntimeFile(spawned.pid)
    }
    for (const dispose of disposers) {
      try { dispose() } catch (e) {}
    }
    disposers.length = 0
  }

  // Registering cleanup before routes and timers means a partially failed apply
  // still stops the child and removes every DSH listener.
  ctx.effect(() => cleanup)

  for (const [routePath, entry] of UI_FILES) {
    disposers.push(web.register({
      kind: 'exact',
      path: ROUTE + routePath,
      handler: (req, res) => serveUi(req, res, entry),
    }))
  }

  for (const [apiPath, allowed] of API_ROUTES) {
    disposers.push(web.register({
      kind: 'exact',
      path: ROUTE + apiPath,
      handler: (req, res) => {
        const verdict = checkRequest(req, web)
        if (!verdict.ok) {
          sendJson(res, 403, { error: 'refused: ' + verdict.reason })
          return
        }
        void handleApi(req, res, apiPath, allowed).catch((error) => {
          rememberFailure('bridge handler failed: ' + String((error && error.message) || error))
          sendJson(res, 500, { error: 'bridge handler failed: ' + String((error && error.message) || error) })
        })
      },
    }))
  }

  timer = setInterval(() => { void reconcile() }, TICK_MS)
  timer.unref?.()
  void reconcile()
}

export { name, inject, Config, apply }
