// lib/http-guard.js - same-origin guard for the plugin's host routes (HOST half).
//
// The host routes under /dsh-owui-chat2api/api/* mutate real state: they write the
// control file, spawn/kill the python child, and start a login flow. webServer
// itself does not authenticate anything (no cookie, no token, no CSRF marker), so
// without this guard any web page the user visits could POST to 127.0.0.1 and
// rewrite baseUrl (exfiltrating the Open WebUI token on the next proxied request)
// or point chat2apiDir at an attacker-controlled script and start it.
//
// Rule: a request is accepted only when it provably comes from this DSH instance.
//   1. `Sec-Fetch-Site: cross-site` is refused outright - browsers always send it
//      and no legitimate caller of ours is cross-site.
//   2. A present `Origin` must be this instance's own origin. A literal
//      `Origin: null` (sandboxed iframe, file:// page) is refused: an attacker can
//      produce it at will.
//   3. A present `Referer` must resolve to an allowed origin (older browsers do
//      not send Origin on GET).
//   4. State-changing methods additionally need the `X-Requested-With: dsh-owui`
//      marker whenever the request looks like a browser one (Origin or
//      Sec-Fetch-Site present). The custom header makes the request non-simple,
//      so a cross-site caller must pass a preflight it cannot pass.
// A request with neither Origin nor Sec-Fetch-Site is a non-browser client
// (curl, the test suite, a local script) and is allowed: such a caller already
// has local code execution and gains nothing from this endpoint.
//
// Origins are compared by HOST, not by full origin string: behind a reverse proxy
// the scheme the browser used and the scheme this process sees can differ
// (X-Forwarded-Proto missing or wrong), and a scheme-only mismatch must not lock
// the user out. An attacker page cannot forge the Host header of a request the
// browser sends to 127.0.0.1, so host equality is the security-relevant part.
//
// This module is deliberately dependency-free and side-effect-free so it can be
// unit-tested with plain objects (test/http-guard.test.js).

export const REQUESTED_WITH = 'dsh-owui'

function header(req, name) {
  const h = (req && req.headers) || {}
  const v = h[name]
  if (v === undefined || v === null) return ''
  return String(Array.isArray(v) ? v[0] : v).trim()
}

// host[:port] of an origin string, lowercased. Returns '' when unparsable.
function hostOf(origin) {
  const s = String(origin || '').trim()
  if (!s) return ''
  try { return new URL(s).host.toLowerCase() } catch (e) { return '' }
}

// Every host[:port] that legitimately belongs to this DSH instance, as seen from
// this request. The Host header is the authoritative one for reverse-proxied and
// remote setups: an attacker page's Origin never matches the host the browser
// addressed.
export function ownHosts(req, web) {
  const out = new Set()
  try {
    const o = web && typeof web.getOrigin === 'function' ? web.getOrigin() : ''
    const h = hostOf(o)
    if (h) out.add(h)
  } catch (e) { /* listener not bound yet: fall back to Host below */ }
  const host = header(req, 'host').toLowerCase()
  if (host) out.add(host)
  return out
}

// The desktop shell serves the app from dsh-app://app/, which no web page can
// claim: a browser-controlled Origin is always an http(s) origin or the literal
// "null". Accepting the scheme keeps the sidebar panel working in the desktop
// client without weakening the web case.
export function isAllowedOrigin(origin, req, web) {
  const o = String(origin || '').trim()
  if (!o) return false
  if (o === 'null') return false
  if (/^dsh-app:/i.test(o)) return true
  const h = hostOf(o)
  return !!h && ownHosts(req, web).has(h)
}

// -> { ok: true } | { ok: false, reason: string }
export function checkRequest(req, web) {
  const method = String((req && req.method) || 'GET').toUpperCase()
  const origin = header(req, 'origin')
  const site = header(req, 'sec-fetch-site').toLowerCase()
  const referer = header(req, 'referer')

  if (site === 'cross-site') return { ok: false, reason: 'cross-site request' }

  if (origin) {
    if (!isAllowedOrigin(origin, req, web)) {
      return { ok: false, reason: 'origin ' + origin + ' is not this DSH instance' }
    }
  } else if (referer) {
    let refOrigin = ''
    try { refOrigin = new URL(referer).origin } catch (e) { refOrigin = '' }
    if (refOrigin && !isAllowedOrigin(refOrigin, req, web)) {
      return { ok: false, reason: 'referer ' + referer + ' is not this DSH instance' }
    }
  }

  if (method !== 'GET' && method !== 'HEAD') {
    const marker = header(req, 'x-requested-with').toLowerCase()
    const looksLikeBrowser = !!origin || !!site
    if (looksLikeBrowser && marker !== REQUESTED_WITH) {
      return { ok: false, reason: 'missing X-Requested-With: ' + REQUESTED_WITH }
    }
  }

  return { ok: true }
}
