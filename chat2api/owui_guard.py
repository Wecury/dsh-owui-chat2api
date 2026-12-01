"""Decide whether an inbound request may be served, before any work is done.

Why this is a separate module with no imports from the rest of the proxy: the rule
it encodes is the one thing that must not drift. The proxy listens on loopback by
default, but it also sends `Access-Control-Allow-Origin: *` on every response, so
ANY page the user happens to visit can call it and read the answer - including
/v1/usage, which reports every model they used and how much they spent. That is not
a hypothetical: it was reproduced against a live instance before this file existed.

Two independent gates, because they answer different questions:

  * Origin gate - "did this request come from a page?" A browser always sends
    Origin on a cross-site request and always sends Sec-Fetch-Site. A request with
    neither came from a script, a CLI or a server, none of which can be tricked
    into carrying a user's credentials. So the gate only refuses what a browser
    would not have sent itself.

  * Auth gate - "is this caller allowed?" Off by default (an empty key means the
    proxy is a local convenience), on when the operator sets one. This is the only
    thing that protects a non-loopback bind, and the two settings are deliberately
    independent: refusing cross-site calls does not help if the port is reachable
    from the LAN.

On top of those, a write that carries browser provenance (Origin, Referer or a
`Sec-Fetch-*` header) must also present `X-Requested-With: chat2api`. That closes the
drive-by form post, because a browser cannot add a custom header without a CORS
preflight this proxy will not grant. It is scoped to browser-shaped requests on
purpose: a request with none of those headers came from a script, a CLI, an API
client or the plugin's own server-side calls, and none of them can be tricked into
carrying a user's credentials.

Both are pure functions of a small request view, so the tests drive them directly
and no socket is needed to prove a rule.
"""

from __future__ import annotations

import hmac
from urllib.parse import urlsplit

# Header value a page cannot set on a cross-origin request without a CORS preflight
# that this proxy will not grant: a browser will not let script add it to a "simple"
# request, so requiring it on writes turns every drive-by form post into a 403.
REQUESTED_WITH = "chat2api"

# Methods that cannot change state. A GET still leaks data (that is what the Origin
# gate is for) but it cannot be triggered blind by a form or an <img>.
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def _first(value) -> str:
    """Header values arrive as str or list depending on how the caller built them."""
    if isinstance(value, (list, tuple)):
        return str(value[0]) if value else ""
    return "" if value is None else str(value)


def origin_of(url: str) -> str:
    """scheme://host[:port] of a URL, or '' when it is not a usable one.

    `Origin: null` is a real value a browser sends for sandboxed frames and file://
    documents. It is treated as "no usable origin" on purpose: it names no host, so
    nothing can be checked against it.
    """
    text = (url or "").strip()
    if not text or text.lower() == "null":
        return ""
    try:
        parts = urlsplit(text)
    except ValueError:
        return ""
    if not parts.scheme or not parts.netloc:
        return ""
    return f"{parts.scheme}://{parts.netloc}".lower()


def host_key(value: str) -> str:
    """host[:port], lowercased, default ports dropped, IPv6 brackets kept."""
    text = (value or "").strip().lower()
    if not text:
        return ""
    if text.startswith("["):
        end = text.find("]")
        if end < 0:
            return ""
        host = text[: end + 1]
        rest = text[end + 1 :]
        if rest.startswith(":"):
            port = rest[1:]
            if port and port not in ("80", "443"):
                return f"{host}:{port}"
        return host
    if text.count(":") == 1:
        host, _, port = text.partition(":")
        if port and port not in ("80", "443"):
            return f"{host}:{port}"
        return host
    return text


def is_loopback(host: str) -> bool:
    """True for the addresses that only ever mean "this machine"."""
    text = (host or "").strip().lower()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    if text in ("localhost", "::1", "0:0:0:0:0:0:0:1"):
        return True
    if text.startswith("127."):
        # The whole 127.0.0.0/8 block is loopback, not just 127.0.0.1.
        parts = text.split(".")
        if len(parts) == 4:
            return all(p.isdigit() and 0 <= int(p) <= 255 for p in parts)
    return False


def check_origin(headers, own_hosts) -> tuple[bool, str]:
    """Refuse requests a browser would only have sent from another site.

    Returns (allowed, reason). An empty reason with allowed=True is the normal case
    and must not be rendered anywhere - "allowed because nothing was suspicious" is
    not information the caller needs.
    """
    site = _first(headers.get("Sec-Fetch-Site")).strip().lower()
    raw_origin = _first(headers.get("Origin")).strip()
    origin = origin_of(raw_origin)
    referer = origin_of(_first(headers.get("Referer")))

    # Explicit cross-site marker: the browser is telling us this is not our page.
    if site == "cross-site":
        return False, "cross-site request (Sec-Fetch-Site)"

    # `Origin: null` is what a sandboxed iframe or a file:// page sends. It names no
    # host, so it can never match ours; treat it as foreign rather than absent.
    if raw_origin and not origin:
        return False, f"unusable Origin: {raw_origin[:40]}"

    if origin:
        if origin in own_hosts:
            return True, ""
        # Same host on a different port is a different origin and a different
        # server: it must not be trusted just because the name matches.
        return False, f"cross-origin request from {origin}"

    if referer:
        if referer in own_hosts:
            return True, ""
        return False, f"cross-origin request referred by {referer}"

    # No Origin, no Referer, no cross-site marker: not a browser page load. curl,
    # the DSH plugin's own server-side calls and the test harness all look like
    # this, and none of them can be made to carry someone else's credentials.
    return True, ""


def check_auth(headers, api_key: str) -> tuple[bool, str]:
    """Require a key when one is configured; allow everything when none is.

    Off by default is a deliberate choice, not an oversight: the proxy is a local
    convenience for one user's machine, and forcing a key would mean the DSH plugin
    had to generate, store and rotate one to talk to a process it started itself.
    The setting exists for the case where the port is NOT private, and that case is
    the operator's to declare - which is why the connect guide warns about it instead
    of this function guessing.
    """
    want = (api_key or "").strip()
    if not want:
        return True, ""
    presented = _first(headers.get("Authorization")).strip()
    if presented.lower().startswith("bearer "):
        presented = presented[7:].strip()
    if not presented:
        return False, "missing Authorization header"
    # Constant-time: a byte-by-byte compare leaks the key one character at a time to
    # anyone willing to measure the response time.
    if not hmac.compare_digest(presented, want):
        return False, "wrong API key"
    return True, ""


def from_a_browser(headers) -> bool:
    """True when the request carries browser provenance.

    A browser adds at least one of Origin, Referer or Sec-Fetch-* to a request it
    initiates; a script, a CLI or a server-side HTTP client adds none unless the
    caller asked for it. This is the same evidence `check_origin` reads, reused so
    the two rules cannot drift.
    """
    for name in ("Origin", "Referer", "Sec-Fetch-Site", "Sec-Fetch-Mode"):
        if _first(headers.get(name)).strip():
            return True
    return False


def check_request(method: str, path: str, headers, *, own_hosts, api_key: str = "") -> tuple[bool, int, str]:
    """The whole gate. Returns (allowed, status_if_refused, reason).

    Order matters: origin first, because answering "wrong key" to a request that
    should never have been sent tells a hostile page that a key exists.
    """
    ok, reason = check_origin(headers, own_hosts)
    if not ok:
        return False, 403, reason

    ok, reason = check_auth(headers, api_key)
    if not ok:
        return False, 401, reason

    if method.upper() not in SAFE_METHODS and from_a_browser(headers):
        # A browser cannot add a custom header to a cross-origin "simple" request
        # without a preflight, and this proxy grants no preflight to foreign
        # origins. So requiring the marker of browser-originated writes closes the
        # drive-by form post. Requests without browser provenance are the
        # documented API clients (curl, scripts, the plugin): they can set any
        # header they like, so the marker would keep them out without adding
        # protection, and no page can make them send a write on its behalf.
        marker = _first(headers.get("X-Requested-With")).strip()
        if marker != REQUESTED_WITH:
            return False, 403, f"writes require X-Requested-With: {REQUESTED_WITH}"

    return True, 200, ""


def own_hosts_for(host: str, port) -> set:
    """The origins this proxy answers on, derived from its own bind address.

    A wildcard bind (0.0.0.0/::) cannot be compared against directly: no browser
    sends "http://0.0.0.0" as an Origin, so the set is built from the names a
    browser would actually type. The caller adds the request's own Host header, since
    only it can see that.
    """
    text = (host or "").strip().lower()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    if text in ("0.0.0.0", "::", ""):
        names = ["127.0.0.1", "localhost", "::1"]
    elif is_loopback(text):
        names = [text, "localhost", "127.0.0.1", "::1"]
    else:
        names = [text]
    try:
        p = int(port)
    except (TypeError, ValueError):
        p = 8000
    out = set()
    for name in names:
        hostpart = f"[{name}]" if ":" in name else name
        for scheme in ("http", "https"):
            if p in (80, 443):
                out.add(f"{scheme}://{hostpart}".lower())
            else:
                out.add(f"{scheme}://{hostpart}:{p}".lower())
    return out


def origins_for_host_header(host_header: str, port) -> set:
    """The origins implied by one Host header, and nothing else.

    Split out from origins_for_request so a caller that already has its bind-derived
    set can add just the header's contribution without re-deriving the bind names (and
    without the port-0 noise that would come from passing a placeholder port).
    """
    key = host_key(host_header)
    if not key:
        return set()
    out = set()
    explicit_port = ":" in key and not key.endswith("]")
    for scheme in ("http", "https"):
        if explicit_port:
            out.add(f"{scheme}://{key}".lower())
            continue
        try:
            p = int(port)
        except (TypeError, ValueError):
            p = 8000
        if p in (80, 443):
            out.add(f"{scheme}://{key}".lower())
        else:
            out.add(f"{scheme}://{key}:{p}".lower())
    return out


def origins_for_request(host: str, port, host_header: str = "") -> set:
    """own_hosts_for plus whatever Host the request carried.

    The Host header is the strongest evidence of which origin the caller believes it is
    talking to, and a page cannot forge it for a request aimed at this machine. Adding
    it means a reverse proxy on a different name still works without configuration.

    The Host header already carries a port when it is not the default, so it is used
    as-is instead of being combined with `port` again - doing both produced the
    nonsensical "http://box.lan:8000:8000".
    """
    return own_hosts_for(host, port) | origins_for_host_header(host_header, port)
