// lib/models.js - the model management read surface (HOST half).
//
// Answers one question the panel could not answer before: for every model the backend
// serves, is it declared to DSH, what does the probe say it accepts, and what did it
// cost today? Three sources, each of which can be missing independently:
//
//   backend   /v1/models on the local proxy - what Open WebUI serves right now
//   probe     /v1/efforts - the cached reasoning-level probe result per model
//   settings  ~/.dsh/settings.yaml - what DSH was actually told about
//
// They are reported as three separate fields rather than merged into one status,
// because they fail differently and each failure has a different fix: a model can be
// served but not declared (run the sync), declared but no longer served (it is stale),
// or declared with levels the probe never confirmed (the mapping was hand-written).
//
// The builder is a pure function so the whole table can be unit-tested without a
// backend, a settings file or a usage DB.

import { loadConfig, saveConfig } from './config.js'
import { addModels, declaredModels, removeModels } from './settings-patch.js'
import { readSettings, settingsPath, writeSettings } from './settings-io.js'
import { loadPrices } from './prices.js'

// The proxy is asked with a short timeout: this is a page render, not a health check,
// and a hung backend must not hang the panel.
const FETCH_TIMEOUT_MS = 8000

function proxyBase(cfg) {
  return 'http://' + String((cfg && cfg.host) || '127.0.0.1') + ':' + Number((cfg && cfg.port) || 8000)
}

// Headers for every server-side call the plugin makes to its own proxy. The origin
// gate lets these through (a Node fetch sends no Origin, and it cannot be made to
// carry someone else's credentials), but once the operator sets a key the proxy
// requires it - and this process is the one that started the proxy, so it is the one
// that knows the key.
function proxyHeaders(cfg) {
  const key = String((cfg && cfg.apiKey) || '').trim()
  return key ? { Accept: 'application/json', Authorization: 'Bearer ' + key } : { Accept: 'application/json' }
}

async function getJson(url, cfg) {
  const ac = new AbortController()
  const to = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS)
  try {
    const r = await fetch(url, { signal: ac.signal, headers: proxyHeaders(cfg) })
    if (!r.ok) return { ok: false, message: 'HTTP ' + r.status, status: r.status }
    return { ok: true, data: await r.json() }
  } catch (e) {
    const msg = String((e && e.message) || e)
    return { ok: false, message: /abort/i.test(msg) ? 'no answer within ' + Math.round(FETCH_TIMEOUT_MS / 1000) + ' s' : msg }
  } finally {
    clearTimeout(to)
  }
}

// The virtual thinking-level variants the proxy appends (`<base>-High` and friends) are
// aliases of a real model, not separate entries in Open WebUI. Detecting them is what
// lets the table collapse them under their base instead of showing a dozen fake models.
// Exported so the fold rule can be tested on its own: whether a name like
// "GLM-5.3-Flash-High" is a variant or a real model is the one judgement the table
// makes on the user's behalf.
export function virtualSuffixOf(id, suffixes) {
  const s = String(id || '')
  for (const k of Object.keys(suffixes || {})) {
    if (s.length > k.length + 1 && s.endsWith('-' + k)) {
      return { base: s.slice(0, s.length - k.length - 1), suffix: k, level: suffixes[k] }
    }
  }
  return null
}

// Cost of one row from a price entry. Kept local instead of calling prices.js's costFor
// because that one reads the module-level price state - and this builder must stay pure
// so a test can hand it a table without touching the filesystem.
function costOf(price, inTokens, outTokens, cachedTokens) {
  if (!price) return null
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)
  const inp = n(price.input)
  const out = n(price.output)
  const cachedPrice = n(price.cached) > 0 ? n(price.cached) : inp
  const inTok = Math.max(0, Number(inTokens) || 0)
  const cached = Math.min(Math.max(0, Number(cachedTokens) || 0), inTok)
  const fresh = inTok - cached
  return fresh / 1e6 * inp + cached / 1e6 * cachedPrice + (Number(outTokens) || 0) / 1e6 * out
}

// One row per model the backend serves.
//
// `modelsPayload` is the /v1/models body, `effortsPayload` the /v1/efforts body (both
// optional: a failed read is `null`, and the row then says "unknown" rather than
// "none"). `declaredIds` comes from settings.yaml, `perModelUsage` from /v1/usage.
export function buildModelRows(modelsPayload, effortsPayload, declaredIds, perModelUsage, opts = {}) {
  const prices = opts.prices || { prices: {} }
  const currency = prices.currency || '¥'
  const disabledIds = new Set((opts.disabledModels || []).filter((m) => typeof m === 'string' && m))
  const usageByModel = new Map()
  for (const u of (Array.isArray(perModelUsage) ? perModelUsage : [])) {
    if (u && typeof u.model === 'string') usageByModel.set(u.model, u)
  }
  const declared = new Set((declaredIds || []).filter((m) => typeof m === 'string' && m))
  const probed = (effortsPayload && effortsPayload.probed) || {}
  const suffixes = (effortsPayload && effortsPayload.virtual_suffixes) || {}
  const allProbeLevels = (effortsPayload && Array.isArray(effortsPayload.probe_levels)) ? effortsPayload.probe_levels : []

  const raw = (modelsPayload && Array.isArray(modelsPayload.data)) ? modelsPayload.data : []
  const rows = []
  for (const m of raw) {
    const id = String((m && m.id) || '')
    if (!id) continue
    const virt = virtualSuffixOf(id, suffixes)
    // A virtual variant is folded into its base model: showing it as its own row would
    // double-count usage and make "declared?" ambiguous, since only the base is listed
    // in settings.yaml.
    if (virt) continue
    const usage = usageByModel.get(id) || null
    const probe = probed[id] || null
    const priceRow = prices.prices ? prices.prices[id] : null
    // A model with a price entry but no usage row still shows no cost: "0 calls" and
    // "¥0 spent" are different statements, and only the first is known here.
    const cost = usage && priceRow ? costOf(priceRow, usage.in_tokens, usage.out_tokens, usage.cached_tokens) : null
    // Context length is whatever the backend chose to publish. Open WebUI forwards the
    // upstream model card, and not every deployment fills `max_model_len` in - a missing
    // number stays null so the UI can say "not published" instead of "0 tokens".
    const ctx = Number(m && m.max_model_len)
    rows.push({
      id,
      name: String((m && (m.name || id)) || id),
      ownedBy: String((m && m.owned_by) || ''),
      root: m && m.root ? String(m.root) : '',
      contextLength: Number.isFinite(ctx) && ctx > 0 ? ctx : null,
      // Three independent facts, deliberately not collapsed:
      declared: declared.has(id),
      // Switched off by the user. Distinct from `!declared`: a model that was never
      // declared because nobody ran the sync is "missing", while one the user switched
      // off is "disabled" and the sync is expected to leave it out on purpose.
      disabled: disabledIds.has(id),
      // null = never probed (unknown), [] = probed and accepted nothing, [...] = accepted
      levels: probe ? probe.levels : null,
      probedAt: probe ? probe.at : 0,
      probeLevels: allProbeLevels,
      variants: Object.keys(suffixes).filter((k) => (probe && probe.levels) ? probe.levels.indexOf(suffixes[k]) !== -1 : true),
      calls: usage ? Number(usage.calls) || 0 : 0,
      inTokens: usage ? Number(usage.in_tokens) || 0 : 0,
      outTokens: usage ? Number(usage.out_tokens) || 0 : 0,
      cost,
      currency,
      price: priceRow || null,
      // Whether this row was seen in the usage aggregate at all: a model with no usage
      // row today is not "0 calls" with certainty, it just has nothing recorded - the
      // distinction the whole panel keeps.
      usageKnown: !!usage,
    })
  }
  // Plain code-unit order rather than localeCompare: this list is read by someone
  // scanning for a known model id, and a locale-dependent order would move the same
  // rows around between machines (and between ICU builds) for no benefit.
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return rows
}

// The full read the panel calls. Every source can fail on its own, and the result says
// which ones did: a table built from two of three sources is still worth showing, as
// long as the missing column reads "unknown" rather than a confident zero.
export async function readModels(range) {
  const cfg = loadConfig()
  const base = proxyBase(cfg)
  const [modelsRes, effortsRes, usageRes] = await Promise.all([
    getJson(base + '/v1/models', cfg),
    getJson(base + '/v1/efforts', cfg),
    getJson(base + '/v1/usage?range=' + encodeURIComponent(range || 'today'), cfg),
  ])
  const st = readSettings()
  const declared = st.ok ? declaredModels(st.text, { baseUrl: base + '/v1' }) : { ok: false, ids: [], message: st.message }
  const prices = loadPrices()
  const rows = buildModelRows(
    modelsRes.ok ? modelsRes.data : null,
    effortsRes.ok ? effortsRes.data : null,
    declared.ok ? declared.ids : [],
    usageRes.ok && usageRes.data ? usageRes.data.per_model : [],
    { prices, disabledModels: cfg.disabledModels || [] },
  )
  return {
    rows,
    currency: prices.currency || '¥',
    // Per-source honesty: the panel renders a banner naming exactly what it could not
    // read, instead of silently showing a shorter table.
    sources: {
      models: modelsRes.ok ? { ok: true } : { ok: false, message: modelsRes.message },
      efforts: effortsRes.ok ? { ok: true } : { ok: false, message: effortsRes.message },
      usage: usageRes.ok ? { ok: true } : { ok: false, message: usageRes.message },
      settings: declared.ok ? { ok: true, path: settingsPath() } : { ok: false, message: declared.message },
    },
    // Models declared to DSH that the backend no longer serves. Separate from the rows
    // because they have no row to appear in - they exist only in settings.yaml, and
    // they are exactly what the next sync will prune.
    stale: declared.ok ? declared.ids.filter((id) => !rows.some((r) => r.id === id)) : [],
    settingsPath: settingsPath(),
    disabled: Array.isArray(cfg.disabledModels) ? cfg.disabledModels : [],
  }
}

// Switch one model on or off.
//
// "Off" does two things, and both are needed: the id goes into `disabledModels` (so the
// next sync does not re-declare it) and it is removed from settings.yaml right away (so
// the switch takes effect on the next DSH start rather than only after a sync). "On"
// does the reverse: the id leaves the list and is declared again.
//
// -> { ok: true, written, backup } | { ok: false, message }
export function setModelEnabled(modelId, enabled) {
  const id = String(modelId || '').trim()
  if (!id) return { ok: false, message: 'no model id given' }
  const cfg = loadConfig()
  const base = proxyBase(cfg)
  const list = Array.isArray(cfg.disabledModels) ? cfg.disabledModels.slice() : []
  const at = list.indexOf(id)
  if (enabled && at !== -1) list.splice(at, 1)
  if (!enabled && at === -1) list.push(id)
  // Persist the intent FIRST: if the settings write fails afterwards, the list still
  // says what the user asked for, so a later sync converges on it instead of silently
  // forgetting the switch.
  saveConfig({ disabledModels: list })

  const st = readSettings()
  if (!st.ok) return { ok: false, message: st.message }
  const proxyUrl = base + '/v1'
  const res = enabled
    ? addModels(st.text, { baseUrl: proxyUrl, modelIds: [id] })
    // allowEmpty: switching off the LAST declared model means "declare nothing", which
    // removeModels would otherwise refuse as if it were a failed probe.
    : removeModels(st.text, {
      baseUrl: proxyUrl,
      keepIds: declaredModels(st.text, { baseUrl: proxyUrl }).ids.filter((m) => m !== id),
      allowEmpty: true,
    })
  if (!res.ok) {
    // NO_PROVIDER is not a failure worth reporting as one: nothing is declared yet, so
    // there is nothing to remove, and enabling is what creates the block.
    if (res.code !== 'NO_PROVIDER') return { ok: false, message: res.message || 'settings patch failed' }
    return { ok: true, written: false, backup: null, message: res.message }
  }
  // NO_CHANGE and NOOP both mean the document already says what the switch wants (the
  // model was never declared, or is already gone), so there is nothing to write.
  if (res.code === 'NO_CHANGE' || res.code === 'NOOP') return { ok: true, written: false, backup: null }
  const w = writeSettings(res.text, { tag: 'models', before: st.text })
  if (!w.ok) return { ok: false, message: w.message }
  return { ok: true, written: w.written, backup: w.backup }
}
