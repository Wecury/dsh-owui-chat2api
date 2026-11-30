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
import { PACKAGE_ROOT, CHAT2API_DIR, dirInfo, confirmCustomDir, loadConfig, saveConfig, baseUrlUnset } from './config.js'
import { diagnostics, probeAsync } from './diagnostics.js'
import { runtimeStatus, loginState, logTail, startImpl, stopImpl, loginImpl, isRunning, shutdown, reconcile } from './proxy-process.js'
import { startEffortScan, scanState } from './effort-scan.js'
import { startDepsInstall, depsState } from './deps-install.js'
import { loadPrices, savePrices, costFor } from './prices.js'
import { checkRequest } from './http-guard.js'

const name = 'dsh-owui-chat2api'
const inject = ['webServer']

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

function apply(ctx) {
  const disposers = []
  const web = ctx.webServer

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
      const saved = saveConfig(patch || {})
      let startResult = null
      if (saved.autoStart && !prevAuto && !isRunning()) startResult = startImpl()
      sendJson(res, 200, { config: saved, runtimeStatus, diagnostics: diagnostics(), startResult, chat2apiDirInfo: dirInfo(saved) })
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
      const ac = new AbortController()
      const to = setTimeout(() => ac.abort(), 8000)
      let r
      try {
        r = await fetch(target, { signal: ac.signal, headers: { Accept: 'application/json' } })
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

export { name, inject, apply }