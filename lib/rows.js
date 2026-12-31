// Translate the DSH Settings > Plugins row into the override object the Rust
// service understands. The defaults must match both the Config schema in
// lib/index.js and the defaults in rust/crates/owui-server/src/config.rs: a
// field left at its default belongs to the control panel, while an explicit
// non-default value in the row is an override that wins over the panel.

export const ROW_DEFAULTS = Object.freeze({
  baseUrl: 'https://your-open-webui.example.com',
  host: '127.0.0.1',
  port: 8000,
  enabled: true,
  retentionDays: 365,
  apiKey: '',
})

function unwrap(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get() } catch { return undefined }
  }
  return value
}

export function readRowValue(row, key) {
  if (!row || typeof row !== 'object') return undefined
  let value = unwrap(row[key])
  if (value === undefined || value === null) return undefined
  const kind = typeof ROW_DEFAULTS[key]
  if (kind === 'number') {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  if (kind === 'boolean') {
    return !(value === false || value === 0 || value === 'false' || value === '0' || value === '')
  }
  return String(value)
}

// Only values that differ from the declared default are sent to the Rust
// service. Defaults are omitted so the control panel remains the source of
// truth for fields the user has not explicitly pinned in DSH settings.
export function rowOverrides(row) {
  const out = {}
  for (const key of Object.keys(ROW_DEFAULTS)) {
    const value = readRowValue(row, key)
    if (value === undefined) continue
    if (String(value) !== String(ROW_DEFAULTS[key])) out[key] = value
  }
  return out
}

// The override object omits defaults: an absent host or port means the default
// listener address, not "no listener address". Comparing absent against the
// default would spuriously restart the Rust service on every row sync.
export function bindChanged(previous, next) {
  const prevHost = String(previous?.host ?? ROW_DEFAULTS.host)
  const nextHost = String(next?.host ?? ROW_DEFAULTS.host)
  const prevPort = String(previous?.port ?? ROW_DEFAULTS.port)
  const nextPort = String(next?.port ?? ROW_DEFAULTS.port)
  return prevHost !== nextHost || prevPort !== nextPort
}
