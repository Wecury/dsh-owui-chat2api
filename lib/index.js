// dsh-owui-chat2api - HOST half (persistent DSH bundle).
//
// Loaded on every DSH start via cordis.patch.yml. Bundles chat2api.py, owns the
// python subprocess, exposes JSON routes over webServer, and injects a control
// panel into the DSH web shell via webServer.tapIndex. Survives restarts; no
// cordis_define/cordis_run needed.
//
// This file is the wiring layer only (refactor step 5): it registers routes and
// delegates to lib/config.js (config + paths), lib/diagnostics.js (cached
// python/deps probe), lib/proxy-process.js (python child lifecycle) and
// lib/effort-scan.js (settings.yaml sync).
//
// Invariant: no web handler may ever block. Python/deps probing is cached and
// re-probed in the background when stale; start/login launch it off the request
// path too, so the panel poll cannot stall the event loop. Routes are listed in
// README.md; config lives in <DSH_HOME>/dsh-owui-chat2api-control.json.

import fs from 'node:fs'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { PACKAGE_ROOT, CHAT2API_DIR, dirInfo, confirmCustomDir, loadConfig, saveConfig, baseUrlUnset, setRowLayer, rowOverrides, refusedByRow } from './config.js'
import { diagnostics, probeAsync } from './diagnostics.js'
import { runtimeStatus, loginState, logTail, startImpl, stopImpl, loginImpl, isRunning, shutdown, reconcile } from './proxy-process.js'
import { startEffortScan, scanState } from './effort-scan.js'
import { startDepsInstall, depsState } from './deps-install.js'
import { loadPrices, savePrices, costFor } from './prices.js'
import { checkRequest } from './http-guard.js'
import { readModels, setModelEnabled } from './models.js'

const name = 'dsh-owui-chat2api'
const inject = ['webServer']

// The plugin's settings row in Settings > Plugins. Declaring it is what makes the
// five knobs editable there instead of only in the floating panel; the defaults
// below MUST match lib/config.js ROW_DEFAULTS, because a field left at its default
// is how this file tells "not set in the row" from "set deliberately".
//
// Every field is `.volatile()`: an edit then applies in place, without restarting
// the plugin. That is a hard requirement here, not a preference - a restart reruns
// `apply` and tears down the python child this plugin exists to manage, so saving a
// port number would otherwise kill the running proxy.
const Config = Schema.object({
  chat2apiDir: Schema.string().default('').volatile()
    .description('Directory holding a chat2api.py to run instead of the bundled copy. Leave empty to run the bundled one. A non-empty path must be confirmed in the panel before it runs.'),
  baseUrl: Schema.string().default('https://your-open-webui.example.com').volatile()
    .description('Base URL of your Open WebUI instance, for example https://chat.example.com. The placeholder default means "not configured yet".'),
  host: Schema.string().default('127.0.0.1').volatile()
    .description('Address the proxy listens on. Keep 127.0.0.1 unless another machine must reach it.'),
  port: Schema.number().default(8000).volatile()
    .description('Port the proxy listens on. The llm-pi-ai provider entry must point at the same port.'),
  autoStart: Schema.boolean().default(true).volatile()
    .description('Start the proxy when DSH starts. The panel Start/Stop buttons work either way.'),
  retentionDays: Schema.number().default(365).volatile()
    .description('How many days of call history to keep in the usage database. 0 keeps everything. Shorter windows are pruned the next time the proxy starts.'),
  apiKey: Schema.string().default('').volatile()
    .description('Key the proxy requires on inbound requests. Leave empty for none, which is right for a loopback bind. Set one before binding to 0.0.0.0: the origin check stops other web pages, not another computer.'),
})

const PANEL_JS_PATH = path.join(PACKAGE_ROOT, 'lib', 'panel.js')
const PANEL_I18N_PATH = path.join(PACKAGE_ROOT, 'lib', 'panel-i18n.js')
const PANEL_CSS_PATH = path.join(PACKAGE_ROOT, 'lib', 'panel.css')
const ROUTE = '/dsh-owui-chat2api'
const REQ_BODY_MAX = 256 * 1024

// ---- HTTP helpers ----
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = ''
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > REQ_BODY_MAX) {
        try { req.destroy() } catch (e) {}
        resolve('{}')
        return
      }
      buf += c.toString('utf8')
    })
    req.on('end', () => resolve(buf))
    req.on('error', () => resolve(''))
  })
}

// Static panel assets (panel.js script, panel-i18n.js dictionaries, panel.css
// stylesheet), read once and cached until restart - pack updates require a DSH
// restart anyway.
const panelAssetCache = new Map()
function serveAsset(res, filePath, contentType) {
  try {
    let body = panelAssetCache.get(filePath)
    if (body === undefined) {
      body = fs.readFileSync(filePath, 'utf8')
      panelAssetCache.set(filePath, body)
    }
    res.writeHead(200, { 'Content-Type': contentType + '; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(body)
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(path.basename(filePath) + ' unavailable: ' + String((e && e.message) || e))
  }
}

function apply(ctx, config) {
  const disposers = []
  const web = ctx.webServer

  // Hand the row layer to lib/config.js before anything reads a config value, so
  // the first loadConfig() already reflects an explicit override.
  setRowLayer(config)

  probeAsync() // warm python/deps cache without blocking startup
  // A python left behind by the previous host run still owns the port; surface it
  // as 'orphaned' instead of pretending to be stopped, so Stop can clear it.
  try { reconcile() } catch (e) { /* best effort */ }

  disposers.push(web.register({ kind: 'exact', path: ROUTE + '/panel.js', handler: (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
    serveAsset(res, PANEL_JS_PATH, 'application/javascript')
  }}))

  disposers.push(web.register({ kind: 'exact', path: ROUTE + '/panel.css', handler: (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
    serveAsset(res, PANEL_CSS_PATH, 'text/css')
  }}))

  disposers.push(web.register({ kind: 'exact', path: ROUTE + '/panel-i18n.js', handler: (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
    serveAsset(res, PANEL_I18N_PATH, 'application/javascript')
  }}))

  // Every /api/* route goes through the same-origin guard (lib/http-guard.js)
  // BEFORE its handler runs: these routes write the control file and start/stop
  // the python child, so an unauthenticated cross-site POST would let any page
  // the user visits repoint baseUrl (and exfiltrate the Open WebUI token) or run
  // an arbitrary chat2api.py. See that module's header for the exact rule.
  const api = (routePath, handler) => {
    disposers.push(web.register({ kind: 'exact', path: ROUTE + routePath, handler: (req, res) => {
      const verdict = checkRequest(req, web)
      if (!verdict.ok) {
        sendJson(res, 403, { ok: false, message: 'refused: ' + verdict.reason })
        return
      }
      return handler(req, res)
    }}))
  }

  api('/api/status', (req, res) => {
    sendJson(res, 200, {
      config: loadConfig(),
      runtimeStatus,
      diagnostics: diagnostics(),
      login: { running: loginState.running, result: loginState.result, resultAt: loginState.resultAt, message: loginState.message },
      effortScan: { running: scanState.running, startedAt: scanState.startedAt, resultAt: scanState.resultAt, result: scanState.result },
      depsInstall: {
        running: depsState.running, startedAt: depsState.startedAt, step: depsState.step,
        steps: depsState.steps, result: depsState.result, resultAt: depsState.resultAt, message: depsState.message,
      },
      log: logTail.slice(-25),
      bundledChat2apiDir: CHAT2API_DIR,
      chat2apiDirInfo: dirInfo(loadConfig()),
      // Knobs the Settings > Plugins row overrides. The panel locks those fields
      // and says where the value comes from, instead of letting a save look applied.
      rowOverrides: rowOverrides(),
    })
  })

  api('/api/config', async (req, res) => {
    if (req.method === 'GET') {
      sendJson(res, 200, { config: loadConfig(), runtimeStatus, diagnostics: diagnostics() })
      return
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    try {
      const patch = JSON.parse((await readBody(req)) || '{}')
      const prev = loadConfig()
      const prevAuto = !!(prev && prev.autoStart)
      // Keys the settings row owns are kept at the row's value; tell the panel which
      // ones it tried to change so it can say "locked" instead of showing a save.
      const refused = refusedByRow(patch || {})
      const saved = saveConfig(patch || {})
      let startResult = null
      if (saved.autoStart && !prevAuto && !isRunning()) startResult = startImpl()
      sendJson(res, 200, {
        config: saved, runtimeStatus, diagnostics: diagnostics(), startResult,
        chat2apiDirInfo: dirInfo(saved), rowOverrides: rowOverrides(), refused,
      })
    } catch (e) {
      sendJson(res, 400, { ok: false, message: String((e && e.message) || e) })
    }
  })

  // Confirm the custom chat2apiDir currently in the config. Recording the
  // fingerprint is what actually lets a custom dir run: lib/config.js only ever
  // executes a custom dir whose chat2api.py still hashes to the confirmed value,
  // so neither the P0 cross-site exploit nor a stale control file can swap in a
  // different script.
  api('/api/confirm-dir', (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    try {
      const saved = confirmCustomDir()
      sendJson(res, 200, { ok: true, config: saved, chat2apiDirInfo: dirInfo(saved) })
    } catch (e) {
      sendJson(res, 200, { ok: false, message: String((e && e.message) || e) })
    }
  })

  api('/api/start', (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    sendJson(res, 200, startImpl())
  })

  api('/api/stop', async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    try {
      sendJson(res, 200, await stopImpl())
    } catch (e) {
      sendJson(res, 200, { ok: false, message: String((e && e.message) || e) })
    }
  })

  api('/api/login', (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    sendJson(res, 200, loginImpl())
  })

  // Async response pattern (same as start/login): return at once, the scan
  // runs on the host, the panel converges via /api/status (effortScan field).
  api('/api/effort-scan', (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    sendJson(res, 200, startEffortScan(false))
  })

  // Force re-probe: ignores the effort cache (--effort-force) and re-scans every
  // model. Same startEffortScan pipeline, just force=true.
  api('/api/effort-scan-force', (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    sendJson(res, 200, startEffortScan(true))
  })

  // One-click dependency install (see lib/deps-install.js): same async pattern as
  // start/login/effort-scan - the POST returns at once and the panel follows the
  // progress through /api/status (depsInstall), which also streams into the log.
  api('/api/install-deps', (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    sendJson(res, 200, startDepsInstall())
  })

  // Same-origin usage proxy: keeps the dashboard working over HTTPS and when
  // DSH is accessed remotely (no mixed content, no CORS dependency on the proxy).
  // The per-model cost overlay is computed here, host-side, from the manual
  // price table (lib/prices.js) - python and the usage DB stay untouched.
  api('/api/usage', async (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    const cfg = loadConfig()
    let target = ''
    try {
      const u = new URL(req.url, 'http://localhost')
      const rng = String(u.searchParams.get('range') || 'today')
      target = 'http://' + String(cfg.host || '127.0.0.1') + ':' + (cfg.port || 8000) + '/v1/usage?range=' + encodeURIComponent(rng)
      // The proxy's own row limit is clamped to 1..1000; forwarding it is what
      // lets the panel ask for "the last 50 requests" instead of always 100.
      if (rng === 'recent') {
        const lim = String(u.searchParams.get('limit') || '')
        if (lim) target += '&limit=' + encodeURIComponent(lim)
      }
      const ac = new AbortController()
      const to = setTimeout(() => ac.abort(), 8000)
      let r
      try {
        // The key, when the operator set one: this process started the proxy, so it
        // is the one place that knows it. Without this every read here would 401 the
        // moment a key is configured, and the panel would go blank rather than say why.
        const key = String(cfg.apiKey || '').trim()
        const headers = key
          ? { Accept: 'application/json', Authorization: 'Bearer ' + key }
          : { Accept: 'application/json' }
        r = await fetch(target, { signal: ac.signal, headers })
      } finally { clearTimeout(to) }
      if (!r.ok) { sendJson(res, 200, { ok: false, message: 'usage endpoint returned HTTP ' + r.status }); return }
      const data = await r.json()
      const { currency } = loadPrices()
      let unpriced = []
      let total = 0
      let anyCost = false
      if (data && Array.isArray(data.per_model)) {
        for (const m of data.per_model) {
          const c = costFor(m.model, m.in_tokens, m.out_tokens, m.cached_tokens)
          if (c.priced) { m.cost = c.cost; total += c.cost; anyCost = true }
          else if (unpriced.indexOf(m.model) === -1) unpriced.push(m.model)
        }
      }
      if (data && data.summary) data.summary.cost = anyCost ? total : 0
      // Individual rows get their own cost too, so the detail table can show what
      // each request actually cost rather than only the range total.
      if (data && Array.isArray(data.rows)) {
        for (const row of data.rows) {
          const c = costFor(row.model, row.in_tokens, row.out_tokens, row.cached_tokens)
          if (c.priced) { row.cost = c.cost; row.costKnown = true } else row.costKnown = false
        }
      }
      if (data) { data.currency = currency; data.priced = anyCost; data.unpriced = unpriced }
      sendJson(res, 200, data)
    } catch (e) {
      sendJson(res, 200, { ok: false, message: 'usage endpoint unreachable at ' + (target || '?') })
    }
  })

  // Manual price table (see lib/prices.js): GET returns the saved table,
  // POST merges and persists it in <DSH_HOME>/dsh-owui-chat2api-prices.json.
  api('/api/prices', async (req, res) => {
    if (req.method === 'GET') {
      sendJson(res, 200, loadPrices())
      return
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    try {
      const patch = JSON.parse((await readBody(req)) || '{}')
      sendJson(res, 200, { ok: true, ...(savePrices(patch || {})) })
    } catch (e) {
      sendJson(res, 400, { ok: false, message: String((e && e.message) || e) })
    }
  })

  // The model page's single read. Three sources (backend / probe cache / settings) are
  // joined host-side because the panel cannot read any of them itself: the backend is
  // only reachable through this process, the probe cache lives in the usage DB, and
  // settings.yaml is a host file.
  api('/api/models', async (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    try {
      const u = new URL(req.url, 'http://localhost')
      const range = String(u.searchParams.get('range') || 'today')
      sendJson(res, 200, { ok: true, ...(await readModels(range)) })
    } catch (e) {
      sendJson(res, 200, { ok: false, message: String((e && e.message) || e) })
    }
  })

  // Switch one model on or off. Body: { id, enabled }.
  api('/api/model-toggle', async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    let payload
    try {
      payload = JSON.parse((await readBody(req)) || '{}')
    } catch (e) {
      sendJson(res, 400, { ok: false, message: 'request body is not valid JSON: ' + String((e && e.message) || e) })
      return
    }
    const id = String((payload && payload.id) || '')
    if (!id) { sendJson(res, 200, { ok: false, message: 'no model id given' }); return }
    try {
      const out = setModelEnabled(id, !!payload.enabled)
      sendJson(res, 200, { ok: true, ...out, models: await readModels('today') })
    } catch (e) {
      sendJson(res, 200, { ok: false, message: String((e && e.message) || e) })
    }
  })

  disposers.push(web.tapIndex((html) => {
    // Stylesheet first so the first paint of the pill/panel is already styled;
    // then the i18n dictionaries (panel.js reads window.__dshOwuiI18n), then
    // the panel logic. All three are injected once (guarded on the css asset).
    if (html.indexOf(ROUTE + '/panel.css') !== -1) return html
    const link = '<link rel="stylesheet" href="' + ROUTE + '/panel.css">'
    const i18n = '<script defer src="' + ROUTE + '/panel-i18n.js"></script>'
    // panel.js is an ES module exporting createPanelInstance(); this tiny
    // bootstrap module mounts the overlay instance once per page. Classic
    // defer scripts above run before module scripts in document order, so the
    // dictionaries are already in place when the bootstrap runs.
    //
    // The floating pill is a WEB-ONLY mount: in the Electron desktop client the
    // panel belongs in the right sidebar tab (the Cordis client half), where it
    // docks beside the conversation instead of covering it. The desktop shell marks
    // itself in four independent ways, and the check runs after DOMContentLoaded
    // because the preload's data-platform/data-windows-titlebar markers land
    // there (preload-platform.ts defers to DOMContentLoaded when <html> is still
    // absent). location.protocol === 'dsh-app:' is the earliest and most
    // unambiguous signal: the desktop window loads dsh-app://app/.
    const boot = '<script type="module">import{createPanelInstance as c}from"' + ROUTE + '/panel.js";' +
      'function desktop(){try{' +
        'if(location.protocol==="dsh-app:")return true;' +
        'if(window.dshDesktop||window.desktopNext||window.dshDesktopBoot)return true;' +
        'var r=document.documentElement;' +
        'return !!(r&&(r.dataset.platform||r.hasAttribute("data-windows-titlebar")));' +
      '}catch(e){return false}}' +
      'function start(){' +
        'if(window.__dshOwuiOverlay)return;window.__dshOwuiOverlay=true;' +
        'if(desktop()){console.info("[dsh-owui-chat2api] desktop shell - the console lives in the right sidebar tab, so the floating pill is not mounted");return}' +
        'try{c({mode:"overlay"})}catch(e){console.error("[dsh-owui-chat2api] overlay panel failed",e)}' +
      '}' +
      'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start,{once:true});else start();' +
      '</script>'
    const inject = link + i18n + boot
    if (html.indexOf('</body>') !== -1) return html.replace('</body>', inject + '</body>')
    return html + inject
  }))

  try {
    const cfg = loadConfig()
    if (cfg && cfg.autoStart && !baseUrlUnset(cfg) && !isRunning()) {
      const r = startImpl()
      if (!r || !r.ok) console.error('[dsh-owui-chat2api] autostart failed: ' + ((r && r.message) || ''))
    }
  } catch (e) { /* ignore */ }

  ctx.effect(() => () => {
    shutdown() // kill the python child, if any
    for (const d of disposers) { try { d() } catch (e) {} }
  })
}

export { name, inject, Config, apply }