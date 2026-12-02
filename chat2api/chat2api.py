#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
openwebui-chat2api — expose any Open WebUI instance as a local OpenAI-compatible API.

How it works:
  1. Open WebUI keeps its session token in `localStorage` on the site's origin.
  2. On first run this script opens a visible browser window (Playwright, dedicated
     profile) where you sign in once (SSO/username/password). The token is saved
     to `token.json` and reused afterwards — no browser needed for later runs.
  3. A local HTTP server forwards OpenAI-style requests to the instance's native
     `/api/chat/completions` endpoint. Streaming (SSE) and non-streaming are
     both supported, as are Open WebUI API keys (long-lived, preferred over the
     expiring JWT).

Usage:
  python3 chat2api.py --login               # first run: sign in via the browser
  python3 chat2api.py --list-models         # list available models
  python3 chat2api.py                       # start the API server (127.0.0.1:8000)

  # Or provide a token directly (browser DevTools -> Application -> Local Storage)
  python3 chat2api.py --token "eyJ..." --no-browser

OpenAI-compatible endpoints:
  GET  /v1/models             list models (?refresh=1 forces a fresh read)
  POST /v1/chat/completions   chat completions (stream=true returns SSE)
  POST /v1/messages           Anthropic Messages API (stream=true returns SSE)
  POST /v1/responses          OpenAI Responses API (stream=true returns SSE)
  GET  /v1/efforts            reasoning levels each model was probed to accept
  GET  /v1/version            version info

The two extra entry points are translated into the same upstream request shape
and rendered back by chat2api/owui_ir.py, so the streaming honesty rules (lazy
headers, cut detection, usage accounting) live in exactly one place.

Thinking-level variants:
  For reasoning models served behind vLLM that honour the OpenAI
  `reasoning_effort` parameter, you can register "virtual models" that bake a
  fixed thinking level into the request, e.g.:

    python3 chat2api.py --effort-model reasoning-model-a

  This exposes reasoning-model-a-Fast / -Low / -Medium / -High alongside the base
  model, so any OpenAI client can pick a thinking level by picking a model.
"""

import argparse
import json
import os
import re
import sys
import threading
import time
import urllib.parse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import requests
# Usage store, token estimation and the effort-probe cache live in a
# sibling module (DSH addition) so this file stays close to upstream's
# proxy core for diffing.
from owui_usage import (SSE_DATA_RE, build_usage_row, effort_cache_get,
                        effort_cache_set, effort_levels_all, effort_levels_get,
                        extract_usage_block, usage_insert,
                        usage_query)
# Wire-format translation for the two extra entry points (/v1/messages and
# /v1/responses). Kept in its own module so the streaming path below stays the
# single place where the honesty rules (lazy headers, cut detection, usage
# accounting) live.
from owui_ir import (IrError, messages_request_to_openai, openai_chunk_to_events,
                     openai_to_anthropic_message, openai_to_responses_object,
                     renderer_for, responses_request_to_openai)
# Inbound gate (origin + optional key). Kept apart from the proxy core because it is
# the one rule that must not drift: every endpoint goes through it, and a bug here is
# not a wrong number on a page, it is another site reading this machine's history.
from owui_guard import (REQUESTED_WITH, check_request, is_loopback,
                        origins_for_request)


# Force UTF-8 on stdout/stderr so printing emojis / non-GBK text (e.g. model
# replies) never raises UnicodeEncodeError on a Windows console stuck on GBK.
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# Default Open WebUI endpoint. Override with --base-url.
BASE_URL = "http://localhost:3000"

HERE = os.path.dirname(os.path.abspath(__file__))
# The session token is a live Open WebUI JWT. When the DSH plugin drives us, it
# points at <DSH_HOME>/dsh-owui-chat2api-token.json so the credential never
# lives inside the plugin/version directory (which is swapped on upgrade and can
# otherwise leak into a packed tarball). Standalone runs keep the legacy
# ./token.json next to this file.
TOKEN_FILE = os.environ.get("DSH_OWUI_TOKEN_FILE") or os.path.join(HERE, "token.json")
PROFILE_DIR = os.path.join(HERE, ".chrome-profile")    # browser profile with login state


def _migrate_legacy_token() -> None:
    """DSH installs: move a leftover bundle-dir token.json into <DSH_HOME> once,
    so the plugin directory ends up credential-free. No-op for standalone runs."""
    target = TOKEN_FILE
    if not os.environ.get("DSH_OWUI_TOKEN_FILE"):
        return
    legacy = os.path.join(HERE, "token.json")
    if target == legacy or os.path.exists(target) or not os.path.exists(legacy):
        return
    try:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(legacy, "r", encoding="utf-8") as f:
            data = f.read()
        with open(target, "w", encoding="utf-8") as f:
            f.write(data)
        try:
            os.chmod(target, 0o600)
        except Exception:
            pass
        os.remove(legacy)
        print("[chat2api] migrated token out of the plugin dir to",
              target, file=sys.stderr)
    except Exception:
        pass


_migrate_legacy_token()

# Base models that get thinking-level virtual variants (see docstring).
# You can also add them on the command line with --effort-model.
EFFORT_MODELS: list[str] = []

# Suffix -> OpenAI `reasoning_effort` value. The backend must support the
# parameter (vLLM does); otherwise requests still go through unchanged.
EFFORT_LEVELS = {
    "Fast": "none",     # disable thinking, fastest
    "Low": "low",
    "Medium": "medium",
    "High": "high",
}

# Every thinking level DSH can offer for a model, in escalation order ("off" is not
# here: it means "send no reasoning_effort at all"). Each level is probed on its
# own because acceptance is NOT monotonic - DeepSeek V4.1 takes low/high/xhigh/max
# but rejects medium, and Qwen3.8-27B takes xhigh but rejects high - so declaring
# a fixed low/medium/high set made the picker offer values the backend 400s on.
EFFORT_PROBE_LEVELS = ("minimal", "low", "medium", "high", "xhigh", "max")

# Largest request body we accept. Chat payloads carry the whole conversation, so
# this is generous, but it must be a number the client can be told about: an
# oversized body is answered 413 with the actual size, not silently emptied.
MAX_BODY_BYTES = 8 * 1024 * 1024

# How many times a streaming call is retried when the upstream fails BEFORE the
# first byte reached the client. Nothing has been written downstream yet, so a retry
# cannot duplicate output; once the stream is running a failure is reported instead.
STREAM_UPSTREAM_ATTEMPTS = 3
STREAM_RETRY_DELAY_S = 0.3

CHROME_PATHS = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    # Windows
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


class TokenStore:
    """Persist/load the Open WebUI session token."""

    def __init__(self, path: str, url: str):
        self.path = path
        self.url = url

    def load(self):
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if data.get("url") != self.url:
                return None
            return data
        except Exception:
            return None

    def save(self, token: str, api_key: str = None):
        data = {"url": self.url, "token": token, "api_key": api_key,
                "saved_at": time.strftime("%Y-%m-%d %H:%M:%S")}
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.chmod(self.path, 0o600)
        return data


def find_chrome() -> str | None:
    for p in CHROME_PATHS:
        if os.path.exists(p):
            return p
    return None


def _token_state(base_url: str, token: str) -> str:
    """Classify a token: 'ok' (accepted), 'stale' (401/403), 'retry' (unknown)."""
    try:
        r = requests.get(f"{base_url}/api/models",
                         headers={"Authorization": f"Bearer {token}"}, timeout=15)
        if r.status_code == 200:
            return "ok"
        if r.status_code in (401, 403):
            return "stale"
        return "retry"
    except Exception:
        return "retry"


def browser_login(base_url: str, profile_dir: str, timeout_s: int) -> str:
    """Open a visible browser window and wait for a *valid* session token.

    A token sitting in localStorage is not proof it still works, so each
    candidate is checked against the backend. A stale/revoked token is cleared
    and the page reloaded to force a real sign-in; the window stays open until a
    token the backend actually accepts appears (or the timeout hits).
    """
    from playwright.sync_api import sync_playwright  # lazy import

    chrome = find_chrome()
    print("=" * 60)
    print(f"Opening browser: {base_url}")
    print("Sign in in the window that pops up (skipped if already logged in).")
    print(f"Waiting up to {timeout_s}s for a valid session token...")
    print("=" * 60)

    with sync_playwright() as p:
        if chrome:
            ctx = p.chromium.launch_persistent_context(
                profile_dir, headless=False, executable_path=chrome)
        else:
            print("No system browser found, using Playwright Chromium "
                  "(run `playwright install chromium` first)")
            ctx = p.chromium.launch_persistent_context(profile_dir, headless=False)

        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        try:
            page.goto(base_url, wait_until="domcontentloaded", timeout=30000)
        except Exception as e:
            print(f"[warn] Failed to load page (may still be redirecting): {e}")

        deadline = time.time() + timeout_s
        last_reload = 0.0
        while time.time() < deadline:
            try:
                token = page.evaluate("localStorage.getItem('token')")
            except Exception:
                token = None
            if token:
                state = _token_state(base_url, token)
                if state == "ok":
                    print("\nSigned in, token acquired.")
                    return token
                if state == "stale":
                    print("\n[login] existing token was rejected - clearing it "
                          "and reloading for a fresh sign-in...")
                    try:
                        page.evaluate("localStorage.removeItem('token')")
                    except Exception:
                        pass
                    if time.time() - last_reload > 5:
                        last_reload = time.time()
                        try:
                            page.goto(base_url, wait_until="domcontentloaded",
                                      timeout=30000)
                        except Exception:
                            pass
            page.wait_for_timeout(1000)

        raise RuntimeError(
            f"Timed out after {timeout_s}s. Run --login again and complete "
            "the sign-in in the browser window."
        )


def fetch_api_key(base_url: str, token: str) -> str | None:
    """Fetch the existing Open WebUI API key (long-lived, replaces the JWT).

    GET-only on purpose: POST on /api/v1/auths/api_key would *create* a brand
    new key on the instance, and an ordinary login flow should not mint API
    keys the user never asked for. Returns None when none exists yet (the proxy
    then falls back to the JWT token, see Proxy.bearer)."""
    try:
        r = requests.get(
            f"{base_url}/api/v1/auths/api_key",
            headers={"Authorization": f"Bearer {token}"}, timeout=15)
        if r.status_code == 200:
            key = r.json().get("api_key")
            if key:
                print(f"Got Open WebUI API key: {key[:12]}...")
                return key
    except Exception:
        pass
    return None


def authenticate(args, force_browser: bool = False) -> dict:
    """Return {'token': ..., 'api_key': ...}, opening the browser when needed.

    With force_browser (used by --login) the sign-in window always opens: the
    dedicated profile usually still holds the session, so the token is picked up
    within a second; when it expired, the user signs in again right there.

    Saved credentials are validated at startup (ported from upstream fix
    32df4a5) so a revoked token cannot boot the proxy into a silent 401 loop:
    a definitely rejected credential falls back to the sign-in window just
    like a missing one. When the backend cannot be reached at all, the saved
    credential is kept — a transient outage must not kill autostart; the
    proxy reports 401/5xx per request until the backend is back.
    """
    store = TokenStore(TOKEN_FILE, args.base_url)
    saved = store.load()

    if args.token:
        return {"token": args.token, "api_key": None}

    if saved and (saved.get("api_key") or saved.get("token")) and not force_browser:
        bearer = saved.get("api_key") or saved.get("token")
        state = _token_state(args.base_url, bearer)
        if state == "ok":
            return {"token": saved.get("token"), "api_key": saved.get("api_key")}
        if state == "stale":
            print(f"[chat2api] Saved credentials rejected by {args.base_url}, "
                  "opening the sign-in window...")
        # state == 'retry' (backend unreachable): keep the saved credential and
        # start serving anyway — the backend may just be restarting.

    token = browser_login(args.base_url, args.profile, args.login_timeout)
    api_key = fetch_api_key(args.base_url, token) if args.use_api_key else None
    store.save(token, api_key)
    return {"token": token, "api_key": api_key}


def resolve_effort(requested: str):
    """Map a virtual model id (<base>-<Suffix>) to (base_model, effort|None)."""
    for base in EFFORT_MODELS:
        if requested == base:
            return base, None
        prefix = base + "-"
        if requested.startswith(prefix):
            suffix = requested[len(prefix):]
            if suffix in EFFORT_LEVELS:
                return base, EFFORT_LEVELS[suffix]
    return None, None


# ---------------------------------------------------------------- HTTP server

class Proxy:
    """Holds credentials and forwards requests to the Open WebUI backend."""

    def __init__(self, creds: dict, args):
        self.creds = creds
        self.base_url = args.base_url
        self.models_cache = {"at": 0, "data": None}
        self.args = args
        self.started_at = time.time()
        self._lock = threading.Lock()
        self.errors = deque(maxlen=50)
        self.stats = {
            "chat_requests": 0,
            "stream_requests": 0,
            "errors": 0,
            "last_model": None,
            "last_status": None,
            "last_request_at": 0,
        }

    # ---------- stats / observability (in-memory, thread-safe) ----------
    def _record_chat(self, model: str, stream: bool, status: int):
        # Counts every chat attempt (ok or not) and tracks last_*; error
        # counting + the error ring buffer are handled solely by _record_error.
        with self._lock:
            self.stats["chat_requests"] += 1
            if stream:
                self.stats["stream_requests"] += 1
            self.stats["last_model"] = model
            self.stats["last_status"] = status
            self.stats["last_request_at"] = time.time()

    def _record_error(self, source: str, status, detail: str = ""):
        with self._lock:
            self.stats["errors"] += 1
            self.errors.append({
                "t": time.strftime("%Y-%m-%d %H:%M:%S"),
                "source": source,
                "status": status,
                "detail": (detail or "")[:300],
            })

    def stats_snapshot(self) -> dict:
        with self._lock:
            last_req = self.stats["last_request_at"]
            return {
                "stats": dict(self.stats),
                "recent_errors": list(self.errors),
                "started_at": time.strftime("%Y-%m-%d %H:%M:%S",
                                             time.localtime(self.started_at)),
                "uptime_s": int(time.time() - self.started_at),
                "last_request_at": (time.strftime("%Y-%m-%d %H:%M:%S",
                                                   time.localtime(last_req))
                                    if last_req else None),
            }

    def status_snapshot(self) -> dict:
        # Never expose the token / api_key values, only their presence.
        return {
            "backend": self.base_url,
            "token_present": bool(self.creds.get("token")),
            "api_key_present": bool(self.creds.get("api_key")),
            "started_at": time.strftime("%Y-%m-%d %H:%M:%S",
                                         time.localtime(self.started_at)),
            "uptime_s": int(time.time() - self.started_at),
            "models_cached": len((self.models_cache.get("data") or {}).get("data", []))
                              if self.models_cache.get("data") else 0,
        }

    def bearer(self) -> str:
        # Prefer the API key (does not expire), fall back to the JWT.
        return self.creds.get("api_key") or self.creds["token"]

    def refresh(self) -> bool:
        """Re-run the browser login when the token is rejected."""
        if self.args.no_browser:
            return False
        print("\n[chat2api] Token rejected, trying to re-authenticate...")
        try:
            token = browser_login(self.base_url, self.args.profile, self.args.login_timeout)
        except Exception as e:
            print(f"[chat2api] Re-login failed: {e}")
            return False
        api_key = fetch_api_key(self.base_url, token) if self.args.use_api_key else None
        TokenStore(TOKEN_FILE, self.base_url).save(token, api_key)
        self.creds = {"token": token, "api_key": api_key}
        return True

    def call(self, method: str, path: str, stream: bool = False, **kwargs):
        """Request with a single 401 -> re-auth retry. For streaming endpoints
        you MUST pass stream=True, otherwise requests buffers the whole SSE
        body until the upstream closes the connection."""
        for attempt in (0, 1):
            r = requests.request(
                method, f"{self.base_url}{path}",
                headers={"Authorization": f"Bearer {self.bearer()}",
                         **kwargs.pop("headers", {})},
                timeout=kwargs.pop("timeout", 600), stream=stream, **kwargs)
            if r.status_code == 401 and attempt == 0 and self.refresh():
                continue
            return r
        return r

    def list_models(self, force=False):
        now = time.time()
        if self.models_cache["data"] is None or force or now - self.models_cache["at"] > 60:
            r = self.call("GET", "/api/models")
            if r.status_code == 200:
                self.models_cache = {"at": now, "data": r.json()}
            else:
                self._record_error("list_models", r.status_code, r.text[:200])
        data = self.models_cache["data"]
        if data is None:
            return None
        data = dict(data)
        data["data"] = list(data.get("data", []))
        # Append thinking-level virtual models for each registered base model.
        for base in EFFORT_MODELS:
            src = next((m for m in data["data"] if m.get("id") == base), None)
            levels = effort_levels_get(base)
            for suffix, value in EFFORT_LEVELS.items():
                # Only expose a variant whose reasoning_effort the backend
                # actually takes; an unprobed model keeps every variant.
                if levels is not None and value not in levels:
                    continue
                vid = f"{base}-{suffix}"
                if any(m.get("id") == vid for m in data["data"]):
                    continue
                m = dict(src) if src else {}
                m["id"] = vid
                m["name"] = vid
                data["data"].append(m)
        return data

    def _probe_effort(self, model: str, value: str = "high") -> tuple[bool, str]:
        """Cheap max_tokens=1 request with reasoning_effort=<value>; True when the
        backend answers 200. 'Accepts' may mean 'ignores' for some models - this
        only filters out the spellings the backend would reject outright."""
        try:
            r = self.call("POST", "/api/chat/completions", json={
                "model": model,
                "messages": [{"role": "user", "content": "p"}],
                "max_tokens": 1,
                "reasoning_effort": value,
            }, timeout=45)
            if r.status_code == 200:
                return True, ""
            return False, f"HTTP {r.status_code}: {r.text[:160]}"
        except Exception as e:
            return False, str(e)[:160]

    def probe_effort_levels(self, model: str) -> tuple[list[str], str]:
        """Probe every level DSH may offer and return the accepted ones.

        Returns (accepted levels in escalation order, first rejection message).
        Probing each level separately is the whole point: acceptance is not a range,
        so a backend can take "high" and still reject "medium".
        """
        accepted: list[str] = []
        first_err = ""
        for value in EFFORT_PROBE_LEVELS:
            ok, err = self._probe_effort(model, value)
            if ok:
                accepted.append(value)
            elif not first_err:
                first_err = err
        return accepted, first_err


def auto_probe_efforts(proxy: "Proxy", force: bool) -> list[str]:
    """Probe the backend's base models for reasoning_effort acceptance and
    return the ids that passed. Results are cached in the usage DB, so 'auto'
    only probes each model once (use force=True to re-probe). Uncached models
    are probed concurrently so a large backend doesn't stall for minutes."""
    out: list[str] = []
    r = proxy.call("GET", "/api/models")
    if r.status_code != 200:
        print(f"[auto-effort-probe] could not list models (HTTP {r.status_code})",
              file=sys.stderr)
        return out
    base_ids = [m.get("id") for m in (r.json().get("data") or []) if m.get("id")]
    if not base_ids:
        return out
    pending: list[str] = []
    for m in base_ids:
        if m in EFFORT_MODELS:
            continue  # already registered manually
        levels = None if force else effort_levels_get(m)
        if levels is not None:
            if levels:
                out.append(m)
            else:
                print(f"[auto-effort-probe] {m}: unsupported (cached)")
            continue
        pending.append(m)

    from concurrent.futures import ThreadPoolExecutor

    def probe(m: str) -> tuple[str, list[str], str]:
        levels, err = proxy.probe_effort_levels(m)
        effort_cache_set(m, 1 if levels else 0, err, levels)
        return m, levels, err

    with ThreadPoolExecutor(max_workers=8) as ex:
        for m, levels, err in ex.map(probe, pending):  # preserves input order
            if levels:
                out.append(m)
                print(f"[auto-effort-probe] {m}: accepts {', '.join(levels)} "
                      f"-> variants exposed")
            else:
                print(f"[auto-effort-probe] {m}: rejected ({err})")
    return out


def scan_efforts(proxy: "Proxy", force: bool = False) -> dict[str, dict]:
    """Probe every backend model and return {id: {"support": bool, "levels": [...]}}.

    "levels" are the reasoning_effort spellings the backend accepted for that
    model, in escalation order; an empty list means it took none of them, so DSH
    must not declare a reasoningEfforts mapping for that model at all.

    Honors the usage-DB cache unless force=True. Uncached models are probed
    concurrently (each model costs one request per level, so a serial walk would
    blow past the host's spawn timeout). Prints no usage rows (the probe is a
    direct upstream call, not a recorded chat)."""
    result: dict[str, dict] = {}
    r = proxy.call("GET", "/api/models")
    if r.status_code != 200:
        raise RuntimeError(f"could not list models (HTTP {r.status_code})")
    uncached: list[str] = []
    for m in r.json().get("data") or []:
        mid = m.get("id")
        if not mid:
            continue
        levels = None if force else effort_levels_get(mid)
        if levels is not None:
            result[mid] = {"support": bool(levels), "levels": levels}
            continue
        uncached.append(mid)

    from concurrent.futures import ThreadPoolExecutor

    def probe(mid: str) -> tuple[str, list[str], str]:
        levels, err = proxy.probe_effort_levels(mid)
        effort_cache_set(mid, 1 if levels else 0, err, levels)
        return mid, levels, err

    with ThreadPoolExecutor(max_workers=8) as ex:
        for mid, levels, err in ex.map(probe, uncached):  # preserves input order
            result[mid] = {"support": bool(levels), "levels": levels}
            if levels:
                print(f"[effort-scan] {mid}: accepts {', '.join(levels)}", file=sys.stderr)
            else:
                print(f"[effort-scan] {mid}: rejected every level ({err})", file=sys.stderr)
    return result


class _BodyError(Exception):
    """A request body we refuse to parse. `code` is the HTTP status to answer."""

    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # ---------- helpers ----------
    def _own_origins(self) -> set:
        """The origins this proxy answers on.

        Derived from the server's actual bound address rather than trusting an
        attribute to have been set: a server built by a test, by an embedder or by
        main() must all be gated the same way, and a gate that silently allows
        everything when one assignment is forgotten is worse than no gate.
        """
        cached = getattr(self.server, "_own_origins_cache", None)
        if cached is not None:
            return cached
        explicit = getattr(self.server, "own_origins", None)
        if explicit:
            origins = set(explicit)
        else:
            try:
                host, port = self.server.server_address[0], self.server.server_address[1]
            except (AttributeError, IndexError, TypeError):
                host, port = "127.0.0.1", 8000
            origins = origins_for_request(host, port)
        # The Host header is NOT evidence: DNS rebinding lets a page present its own
        # name while talking to 127.0.0.1, and honouring it would add exactly the
        # origin the Origin gate exists to refuse. Bind address, cacheable.
        try:
            self.server._own_origins_cache = origins
        except AttributeError:
            pass
        return origins

    def _cors_origin(self) -> str:
        """The Access-Control-Allow-Origin to send, which is almost never `*`.

        `*` on every response is what turned a loopback proxy into a public API for
        any page the user visits: the browser will happily hand the body of a
        cross-origin response to script when the server says `*`. Echoing back only
        the origins this proxy actually answers on keeps same-origin use working and
        makes a foreign page's read fail at the browser even if it gets past the gate.

        Returns "" when the request did not come from one of our own origins, and the
        header is then omitted entirely - an absent header is a refusal the browser
        understands, whereas a wrong one is a silent policy change.
        """
        own = self._own_origins()
        origin = (self.headers.get("Origin") or "").strip().lower()
        if origin and origin in own:
            return origin
        return ""

    def _send_cors(self):
        origin = self._cors_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            # Vary matters even when the value is not `*`: without it a shared cache
            # can hand one origin's response to another.
            self.send_header("Vary", "Origin")

    def _json(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            # Say it out loud: a client that keeps the socket open after a refused
            # write would otherwise read the unread body as the next request line.
            self.send_header("Connection", "close")
        self._send_cors()
        self.end_headers()
        self.wfile.write(body)

    def _error(self, code: int, message: str, detail=None):
        self._json(code, {"error": {"message": message,
                                    "type": "chat2api_error",
                                    "detail": detail}})

    def _dialect_error(self, dialect: str, code: int, message: str, detail=None):
        """Answer an error in the shape the caller's SDK expects.

        A `/v1/messages` client parses `{"type": "error", "error": {...}}`; handing
        it the OpenAI envelope makes the SDK report a parse failure instead of the
        real reason, which is the opposite of what an error message is for.
        """
        if dialect == "anthropic":
            kind = "invalid_request_error" if code < 500 else "api_error"
            self._json(code, {"type": "error",
                              "error": {"type": kind, "message": message,
                                        "detail": detail}})
            return
        if dialect == "responses":
            self._json(code, {"error": {"code": "chat2api_error",
                                        "message": message, "detail": detail}})
            return
        self._error(code, message, detail)

    def _html(self, code: int, html: str):
        body = html.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self._send_cors()
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> dict:
        """Parse the request body, or raise _BodyError with the status to answer.

        Returning {} on a bad body (the old behaviour) turned every parse failure
        into a misleading "Request body is missing the messages field" 400, and an
        oversized body into the same thing - the client could not tell "you sent
        too much" from "you forgot the field". The caller answers the code here.
        """
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length or 0)
        except (TypeError, ValueError):
            raise _BodyError(400, f"Invalid Content-Length header: {raw_length!r}")
        if length < 0:
            raise _BodyError(400, f"Invalid Content-Length header: {raw_length!r}")
        if length == 0:
            return {}
        if length > MAX_BODY_BYTES:
            # Refuse before reading: reading 8 MiB+ just to discard it wastes the
            # connection and can stall the handler behind a slow client. The socket
            # is left holding the body, so the connection cannot be reused either.
            self.close_connection = True
            raise _BodyError(413, f"Request body is {length} bytes, over the "
                                  f"{MAX_BODY_BYTES}-byte limit")
        try:
            raw = self.rfile.read(length)
        except (BrokenPipeError, ConnectionResetError):
            raise _BodyError(400, "Client disconnected while sending the body")
        try:
            parsed = json.loads(raw)
        except Exception as e:
            raise _BodyError(400, f"Request body is not valid JSON: {str(e)[:200]}")
        if not isinstance(parsed, dict):
            raise _BodyError(400, "Request body must be a JSON object")
        return parsed

    def _discard_body(self) -> bool:
        """Read the body of a request we are refusing. False means: close instead.

        A refusal written before the body is read leaves those bytes in the socket.
        The next request on the same keep-alive connection then starts parsing in
        the middle of the JSON and the server answers `400 Bad request syntax`,
        which reads like a broken client instead of the refusal it really was - and
        an SDK reports the 400, so the real reason disappears.

        Bodies up to the normal limit are read and dropped; anything bigger is not
        worth the time, and the caller must close the connection instead.
        """
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length or 0)
        except (TypeError, ValueError):
            return False
        if length <= 0:
            return True
        if length > MAX_BODY_BYTES:
            return False
        left = length
        try:
            while left > 0:
                chunk = self.rfile.read(min(left, 64 * 1024))
                if not chunk:
                    return False
                left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return False
        return True

    def do_OPTIONS(self):
        # A preflight is only granted to our own origins. Answering `*` here would
        # tell every foreign page that its writes are welcome, which is exactly the
        # hole the request gate closes - granting the preflight would reopen it,
        # because the browser enforces CORS and never asks the server again.
        self.send_response(204)
        self._send_cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         f"Content-Type, Authorization, X-Requested-With")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---------- gate ----------
    def _guard(self, method: str) -> bool:
        """Run the inbound gate. False means the response has already been written.

        Called at the top of do_GET / do_POST, before the path is even parsed: a
        refused request must not learn whether the path exists, and it must not cause
        a token refresh, an upstream call or a usage row.
        """
        ok, code, reason = check_request(
            method,
            self.path,
            self.headers,
            own_hosts=self._own_origins(),
            api_key=getattr(self.server, "api_key", "") or "",
        )
        if ok:
            return True
        # One line of evidence: a refusal that cannot be told apart from a network
        # fault sends the next debugging session to the wrong place. Header values
        # are named, never echoed - Authorization must not reach a log.
        self.log_message("refused %s %s: %s (origin=%r referer=%r fetch=%r)",
                         method, self.path, reason,
                         self.headers.get("Origin"),
                         self.headers.get("Referer"),
                         self.headers.get("Sec-Fetch-Site"))
        if not self._discard_body():
            self.close_connection = True
        self._error(code, "Request refused", reason)
        return False

    # ---------- GET ----------
    def do_GET(self):
        if not self._guard("GET"):
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query or "")
        proxy: Proxy = self.server.proxy

        if path in ("/", "/health"):
            models = proxy.list_models()
            n = len(models.get("data", [])) if models else 0
            self._json(200, {"status": "ok", "backend": proxy.base_url,
                             "models": n,
                             "docs": ("POST /v1/chat/completions | "
                                      "POST /v1/messages | "
                                      "POST /v1/responses")})
        elif path == "/v1/version":
            r = requests.get(f"{proxy.base_url}/api/version", timeout=15)
            self._json(200, {"openwebui": r.json() if r.status_code == 200 else None,
                             "chat2api": "1.0.0"})
        elif path in ("/v1/models", "/api/models"):
            # Cached for 60 s unless the caller asks for a fresh read: a model list
            # is a page the panel can open repeatedly, and every forced read costs a
            # round trip to Open WebUI (which itself may re-probe the backend).
            force = (qs.get("refresh") or [""])[0] in ("1", "true", "yes")
            models = proxy.list_models(force=force)
            if models is None:
                self._error(502, "Failed to fetch model list (auth may have expired)")
                return
            self._json(200, models)
        elif path == "/v1/efforts":
            # The reasoning levels each model was PROBED to accept. Kept next to the
            # model list so the panel can show "declared levels" without reading the
            # usage DB itself (the host has no sqlite driver).
            self._json(200, {
                "probed": effort_levels_all(),
                "probe_levels": list(EFFORT_PROBE_LEVELS),
                "virtual_suffixes": dict(EFFORT_LEVELS),
            })
        elif path == "/v1/usage":
            # Token usage aggregates. Range comes from ?range=
            # (today|yesterday|month|cumulative|recent). Defaults to today.
            rng = (qs.get("range") or ["today"])[0]
            if rng == "recent":
                limit_raw = (qs.get("limit") or ["100"])[0]
                try:
                    limit = max(1, min(int(limit_raw), 1000))
                except Exception:
                    limit = 100
                self._json(200, usage_query("recent", limit))
            else:
                if rng not in ("today", "yesterday", "month", "cumulative"):
                    rng = "today"
                self._json(200, usage_query(rng))
        elif path in ("/v1/stats", "/v1/status"):
            # Lightweight observability: usage counters + recent errors / login state.
            # Never exposes the token or api_key values.
            snap = (proxy.stats_snapshot() if path == "/v1/stats"
                    else proxy.status_snapshot())
            snap["docs"] = ("status: token/login state | stats: usage counters "
                            "+ recent errors")
            self._json(200, snap)
        elif path == "/dashboard" or path.startswith("/dashboard/"):
            self._html(200, _render_dashboard_html())
        elif path.startswith("/api/"):
            # Read-only passthrough for other backend endpoints.
            r = proxy.call("GET", path)
            self._passthrough(r)
        else:
            self._error(404, f"Unknown path: {path}")

    # ---------- POST ----------
    def do_POST(self):
        if not self._guard("POST"):
            return
        path = urllib.parse.urlparse(self.path).path
        proxy: Proxy = self.server.proxy

        if path in ("/v1/chat/completions", "/api/chat/completions"):
            self._chat()
        elif path in ("/v1/messages", "/api/messages"):
            self._chat(dialect="anthropic")
        elif path in ("/v1/responses", "/api/responses"):
            self._chat(dialect="responses")
        elif path.startswith("/api/"):
            try:
                body = self._read_body()
            except _BodyError as e:
                self._error(e.code, e.message)
                return
            r = proxy.call("POST", path, json=body)
            self._passthrough(r)
        else:
            self._error(404, f"Unknown path: {path}")

    def _chat(self, dialect: str = "openai"):
        """Serve one completion, in whichever wire format the caller speaks.

        All three formats run through this single method on purpose. The rules that
        matter - send no header until the first byte, call a cut stream a cut, and
        record usage once - are the ones that rot when they are copied, and copying
        them per format would have meant three places to get them wrong.
        """
        proxy: Proxy = self.server.proxy
        try:
            body = self._read_body()
        except _BodyError as e:
            # Answer with the real reason (413 oversized, 400 malformed) instead of
            # the old catch-all "missing the messages field".
            self._dialect_error(dialect, e.code, e.message)
            return
        if dialect == "openai":
            if not body.get("messages"):
                self._error(400, "Request body is missing the messages field")
                return
            upstream_body = body
        else:
            try:
                upstream_body = (messages_request_to_openai(body) if dialect == "anthropic"
                                 else responses_request_to_openai(body))
            except IrError as e:
                self._dialect_error(dialect, e.code, e.message)
                return
            if not body.get("model"):
                self._dialect_error(dialect, 400, "Request body is missing the model field")
                return
            upstream_body["model"] = body["model"]
            if body.get("stream"):
                upstream_body["stream"] = True
        body = upstream_body

        # Virtual model -> real model + reasoning effort.
        base, effort = resolve_effort(body.get("model") or "")
        if base and effort is not None:
            body = dict(body)
            body["model"] = base
            body["reasoning_effort"] = effort

        stream = bool(body.get("stream"))
        if stream and not body.get("stream_options"):
            # DSH addition (borrowed from the author's openwebui-console):
            # streamed replies often carry no usage block unless the client
            # asks for one, and the usage DB would have to fall back to
            # estimates. Clients that set their own stream_options win.
            body["stream_options"] = {"include_usage": True}
        model = body.get("model")
        call_start = time.time()
        # Before anything reaches the client, a transient upstream failure is worth
        # another try: a dropped connection at connect time is exactly the case a
        # user's retry would have fixed anyway, and the client cannot tell the
        # difference (it has not received a byte). Once the stream is running, a
        # retry would duplicate the answer, so it stops there - which is why this
        # loop lives here, not inside the streaming block.
        attempts = STREAM_UPSTREAM_ATTEMPTS if stream else 1
        r = None
        last_error = None
        for attempt in range(attempts):
            try:
                r = proxy.call("POST", "/api/chat/completions", json=body, stream=stream)
                break
            except requests.exceptions.RequestException as e:
                last_error = e
                if attempt + 1 < attempts:
                    time.sleep(STREAM_RETRY_DELAY_S)
        if r is None:
            # Upstream unreachable or hung (connect failure / read timeout):
            # answer cleanly instead of letting the handler die with the
            # connection unanswered - otherwise every retry just looks like
            # "no response".
            latency_ms = int((time.time() - call_start) * 1000)
            detail = f"{type(last_error).__name__}: {str(last_error)[:300]}"
            proxy._record_error("chat", 0, detail)
            usage_insert(build_usage_row(
                model=model, status=0, is_stream=stream,
                latency_ms=latency_ms, body=body,
                upstream_usage=None, error=f"{type(last_error).__name__}: {str(last_error)[:200]}"))
            self._dialect_error(dialect, 502, "Upstream request failed", detail)
            return
        latency_ms = int((time.time() - call_start) * 1000)
        if r.status_code != 200:
            proxy._record_chat(model, stream, r.status_code)
            proxy._record_error("chat", r.status_code, r.text[:300])
            # Failed call: still record a usage row so the dashboard can show
            # retried/failed attempts per model, with zero tokens.
            usage_insert(build_usage_row(
                model=model, status=r.status_code, is_stream=stream,
                latency_ms=latency_ms, body=body,
                upstream_usage=None,
                error=f"HTTP {r.status_code}: {r.text[:200]}"))
            r.close()
            self._dialect_error(dialect, 502, "Upstream request failed",
                                f"HTTP {r.status_code}: {r.text[:300]}")
            return

        proxy._record_chat(model, stream, 200)

        if not stream:
            payload = r.json()
            r.close()
            # Extract completion text for the estimation fallback (streaming
            # doesn't have one because we never buffer the whole stream).
            completion_text = ""
            try:
                choices = payload.get("choices") or []
                if choices:
                    msg = choices[0].get("message") or {}
                    completion_text = msg.get("content") or ""
            except Exception:
                pass
            usage_insert(build_usage_row(
                model=model, status=200, is_stream=False,
                latency_ms=latency_ms, body=body,
                upstream_usage=extract_usage_block(payload),
                completion_text=completion_text))
            if dialect == "anthropic":
                self._json(200, openai_to_anthropic_message(payload, model))
            elif dialect == "responses":
                self._json(200, openai_to_responses_object(payload, model))
            else:
                self._json(200, payload)
            return

        # Streaming: forward SSE lines as-is. Three gotchas that break strict
        # clients (e.g. the eventsource-parser used by several agents):
        #   1. SSE events MUST be separated by a blank line (\n\n); otherwise
        #      the parser accumulates every `data:` line into one event and the
        #      whole stream fails to parse (silent "empty response").
        #   2. Some upstreams keep the connection alive after [DONE], so we stop
        #      reading at [DONE] and close the downstream connection to give the
        #      client a prompt end-of-stream.
        #   3. A stream that is CUT before [DONE] must not look like a completed
        #      answer. The old code synthesised finish_reason "stop" and [DONE],
        #      which is indistinguishable from a real end: the client showed a
        #      truncated reply as a finished one. Now the headers are only sent once
        #      the upstream produced its first line (so a failure before that is
        #      still a clean JSON error), and a cut is reported as an explicit
        #      error event with no finish_reason.
        #
        # While forwarding we also watch each `data: {...}` line for a `usage`
        # field. OpenAI/vLLM put the cumulative snapshot on the final chunk
        # before [DONE]; we keep the last non-null one we saw.
        last_usage: dict | None = None
        saw_done = False
        last_finish_reason: str | None = None
        headers_sent = False
        client_gone = False
        cut_reason = ""
        # Time to first token, measured where it actually happens: the moment the
        # upstream produced its first line. Latency as a single number hides the
        # difference between a slow model and a slow start, and that difference is
        # what a user feels. Stays 0 when no chunk ever arrived - 0 means "not
        # measured", which is the truth for a call that produced nothing.
        ttft_ms = 0
        renderer = renderer_for(dialect, model)

        def write(text: str):
            self.wfile.write(text.encode("utf-8"))

        def open_headers():
            # First real line from upstream: from here on the response is a stream
            # and can no longer become a JSON error.
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self._send_cors()
            self.end_headers()

        lines = r.iter_lines(decode_unicode=True)
        try:
            for raw in lines:
                if not raw:
                    continue
                if not headers_sent:
                    ttft_ms = int((time.time() - call_start) * 1000)
                    open_headers()
                    headers_sent = True
                    if renderer is not None:
                        for frame in renderer.start():
                            write(frame)
                        self.wfile.flush()
                # Cheap inline scan — only attempt JSON parse on `data: {...}`
                # lines, never on comments or `data: ` empty.
                chunk = None
                if raw.lstrip().startswith("data:") and "{" in raw:
                    m = SSE_DATA_RE.match(raw.strip())
                    if m:
                        try:
                            chunk = json.loads(m.group(1))
                        except Exception:
                            chunk = None  # not every data: line is JSON; ignore
                if renderer is None:
                    # Pass-through dialect: the upstream's own line is the answer,
                    # so it goes out verbatim - including `data: [DONE]`, which is
                    # the client's only end-of-stream marker.
                    write(raw + "\n\n")
                    self.wfile.flush()
                    if raw.strip() == "data: [DONE]":
                        saw_done = True
                        break
                    if chunk is not None:
                        u = extract_usage_block(chunk)
                        if u is not None:
                            last_usage = u
                        try:
                            fr = (chunk.get("choices") or [{}])[0].get("finish_reason")
                            if fr:
                                last_finish_reason = fr
                        except Exception:
                            pass
                    continue
                # Translating formats: the client must never see the upstream's own
                # dialect, so only IR-rendered frames go out. `[DONE]` is upstream
                # syntax; the renderer's finish() emits the client's own terminal
                # event instead.
                if raw.strip() == "data: [DONE]":
                    saw_done = True
                    break
                if chunk is not None:
                    for ev in openai_chunk_to_events(chunk):
                        if ev["kind"] == "usage":
                            last_usage = ev["usage"]
                        elif ev["kind"] == "finish":
                            last_finish_reason = ev["reason"]
                        for frame in renderer.feed(ev):
                            write(frame)
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            client_gone = True  # the caller hung up; nobody is left to tell
        except requests.exceptions.RequestException as e:
            cut_reason = f"{type(e).__name__}: {str(e)[:200]}"
        except Exception as e:
            cut_reason = f"{type(e).__name__}: {str(e)[:200]}"
        finally:
            r.close()
            self.close_connection = True
            if not headers_sent:
                # Nothing was written downstream yet, so the honest answer is still
                # possible: a plain error instead of an empty "successful" stream.
                if client_gone:
                    reason = "client-disconnected"
                else:
                    reason = cut_reason or "upstream closed the stream before the first chunk"
                    proxy._record_error("chat", 0, reason)
                usage_insert(build_usage_row(
                    model=model, status=0, is_stream=True,
                    latency_ms=latency_ms, body=body,
                    upstream_usage=None, error=reason))
                if not client_gone:
                    try:
                        self._dialect_error(
                            dialect, 502,
                            "Upstream stream failed before the first chunk", reason)
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                return
            complete = saw_done or (bool(last_finish_reason) and not cut_reason)
            if not client_gone:
                try:
                    if renderer is not None:
                        for frame in renderer.finish(
                                complete=complete, error=cut_reason or "no [DONE] from upstream"):
                            write(frame)
                        self.wfile.flush()
                    elif not saw_done and last_finish_reason and not cut_reason:
                        # The upstream sent the terminal chunk but never [DONE]
                        # (some gateways do this on purpose, others drop the
                        # connection right after the last chunk). The answer
                        # itself is complete, so close the stream politely
                        # instead of calling it an interruption.
                        write("data: [DONE]\n\n")
                        self.wfile.flush()
                    elif not saw_done:
                        # Mid-stream cut. Report it as an error event; do NOT
                        # emit a finish_reason, because that is what makes a
                        # truncated reply look complete to the client.
                        write("data: " + json.dumps({
                            "error": {
                                "message": "Upstream stream was interrupted before it finished",
                                "type": "upstream_stream_interrupted",
                                "detail": cut_reason or "no [DONE] from upstream",
                                "partial": True,
                                "finish_reason_seen": last_finish_reason,
                            },
                        }, ensure_ascii=False) + "\n\n")
                        write("data: [DONE]\n\n")
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    client_gone = True
            if not complete and not client_gone:
                proxy._record_error("chat", 0, cut_reason or "stream-interrupted")
            if client_gone:
                error_note = "client-disconnected"
            elif complete:
                error_note = "" if last_usage is not None else "no-usage-in-stream"
            else:
                error_note = cut_reason or "stream-interrupted"
            usage_insert(build_usage_row(
                model=model, status=200 if complete else 0, is_stream=True,
                latency_ms=latency_ms, body=body,
                upstream_usage=last_usage, error=error_note, ttft_ms=ttft_ms))

    def _passthrough(self, r: requests.Response):
        try:
            self.send_response(r.status_code)
            for k, v in r.headers.items():
                if k.lower() in ("content-type", "content-length", "cache-control"):
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(r.content)
        except (BrokenPipeError, ConnectionResetError):
            pass


# ---------------------------------------------------------------- dashboard
# A zero-build static page served at GET /dashboard. Lives in dashboard.html
# next to this script (read once, then cached) so the HTML/JS/CSS get real
# syntax highlighting and lint instead of living inside a python string. The
# page is fully static and fetches data itself via fetch().

_DASHBOARD_CACHE = None


def _render_dashboard_html() -> str:
    """Return the bundled dashboard page (dashboard.html beside this script)."""
    global _DASHBOARD_CACHE
    if _DASHBOARD_CACHE is None:
        with open(os.path.join(HERE, "dashboard.html"), "r", encoding="utf-8") as f:
            _DASHBOARD_CACHE = f.read()
    return _DASHBOARD_CACHE
def _cmd_status(args):
    """Show token/login status (may re-open the browser to re-auth on 401)."""
    store = TokenStore(TOKEN_FILE, args.base_url)
    d = store.load()
    print(f"base_url : {args.base_url}")
    if not d:
        print("token    : NOT saved — run `--login` (or login.bat) first")
        return
    print(f"token    : saved {d.get('saved_at')}  ({'present' if d.get('token') else 'MISSING'})")
    print(f"api_key  : {'present (long-lived)' if d.get('api_key') else 'none (using JWT)'}")
    if not d.get("token"):
        return
    proxy = Proxy({"token": d["token"], "api_key": d.get("api_key")}, args)
    models = proxy.list_models(force=True)
    if models:
        ids = [m.get("id") for m in models.get("data", [])]
        print(f"backend  : reachable, {len(ids)} models")
        print(f"models   : {', '.join(ids)}")
    else:
        print("backend  : unreachable or token expired — re-login needed")


def _cmd_test(args):
    """Send one test chat request and report the result."""
    creds = authenticate(args)
    proxy = Proxy(creds, args)
    models = proxy.list_models(force=True)
    if not models or not models.get("data"):
        print("Failed to fetch models (token may have expired):", file=sys.stderr)
        sys.exit(1)
    mid = models["data"][0]["id"]
    print(f"Testing model: {mid}")
    r = proxy.call("POST", "/api/chat/completions",
                   json={"model": mid, "stream": False,
                         "messages": [{"role": "user", "content": "ping"}]},
                   stream=False)
    print(f"HTTP {r.status_code}")
    if r.status_code == 200:
        try:
            content = r.json()["choices"][0]["message"]["content"]
        except Exception:
            content = r.text
        print("reply:", (content or "").strip()[:200])
    else:
        print("error :", r.text[:300])


def main():
    ap = argparse.ArgumentParser(description="Open WebUI -> local OpenAI-compatible API")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--base-url", default=BASE_URL, help="Open WebUI instance URL")
    ap.add_argument("--token", help="Use this JWT directly instead of browser login")
    ap.add_argument("--no-browser", action="store_true",
                    help="Never open the browser (use with --token; no re-login on 401)")
    ap.add_argument("--profile", default=PROFILE_DIR, help="Chrome user-data directory")
    ap.add_argument("--login-timeout", type=int, default=180,
                    help="Seconds to wait for manual sign-in")
    ap.add_argument("--use-api-key", action="store_true",
                    help="Fetch the long-lived Open WebUI API key after login")
    ap.add_argument("--effort-model", action="append", default=[],
                    help="Register thinking-level variants for this model "
                         "(repeatable; e.g. --effort-model reasoning-model-a)")
    ap.add_argument("--auto-effort-probe", nargs="?", const="auto", default=None,
                    metavar="MODE",
                    help="Probe backend models and auto-register reasoning-level "
                         "variants for those that accept reasoning_effort. "
                         "MODE auto (default) probes each model once and caches "
                         "the result in the usage DB; force re-probes everything.")
    ap.add_argument("--effort-scan", action="store_true",
                    help="Probe models for reasoning_effort acceptance and print "
                         "a JSON {model: accepted} map, then exit (cached; no "
                         "usage rows are recorded)")
    ap.add_argument("--effort-force", action="store_true",
                    help="With --effort-scan, re-probe instead of using cached results")
    ap.add_argument("--login", action="store_true",
                    help="Sign in and save the token, then exit")
    ap.add_argument("--list-models", action="store_true",
                    help="List models and exit")
    ap.add_argument("--status", action="store_true",
                    help="Show token/login status (reads token.json, probes backend) and exit")
    ap.add_argument("--test", action="store_true",
                    help="Send one test chat request and report the result, then exit")
    ap.add_argument("--api-key", default="",
                    help="Require this key on inbound requests (Authorization: Bearer "
                         "...). Off when empty, which is the right default for a "
                         "loopback bind. Set it when the port is reachable from the "
                         "network: the origin gate only stops other web pages.")
    args = ap.parse_args()
    if args.no_browser and not args.token:
        ap.error("--no-browser requires --token")
    if args.effort_scan and not args.token:
        saved = TokenStore(TOKEN_FILE, args.base_url).load()
        if not saved or not saved.get("token"):
            ap.error("--effort-scan requires a saved token (run --login once) or --token")

    EFFORT_MODELS.extend(args.effort_model)

    if args.status:
        _cmd_status(args)
        return
    if args.test:
        _cmd_test(args)
        return

    if args.login:
        # Always open the sign-in window (unless --no-browser): a saved token is
        # no proof the session is still valid, and clicking "login" means "let me
        # back in". The profile's own session makes this near-instant when valid.
        creds = authenticate(args, force_browser=not args.no_browser)
        print(f"Signed in, token saved to {TOKEN_FILE}")
        return

    creds = authenticate(args)

    proxy = Proxy(creds, args)

    if args.list_models:
        models = proxy.list_models(force=True)
        if models is None:
            print("Failed to fetch models (token may have expired):", file=sys.stderr)
            sys.exit(1)
        print("Available models:")
        for m in models.get("data", []):
            print(f"  - {m['id']}")
        return

    if args.effort_scan:
        try:
            scan = scan_efforts(proxy, force=args.effort_force)
        except Exception as e:
            print(str(e), file=sys.stderr)
            sys.exit(1)
        print(json.dumps(scan, sort_keys=True, separators=(",", ":")))
        return

    if args.auto_effort_probe:
        mode = args.auto_effort_probe
        if mode not in ("auto", "force"):
            mode = "auto"
        auto = auto_probe_efforts(proxy, force=(mode == "force"))
        for m in auto:
            if m not in EFFORT_MODELS:
                EFFORT_MODELS.append(m)
        if auto:
            print(f"[auto-effort-probe] {len(auto)} model(s) accept reasoning_effort: "
                  f"{', '.join(auto)}")
        else:
            print("[auto-effort-probe] no model accepted reasoning_effort")

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.proxy = proxy
    # What the handler compares an inbound Origin against. Derived from the bind
    # address, so a proxy on port 8011 accepts http://127.0.0.1:8011 and not 8000.
    server.own_origins = origins_for_request(args.host, args.port)
    server.api_key = (args.api_key or "").strip()
    models = proxy.list_models()
    n = len(models.get("data", [])) if models else 0
    print("-" * 60)
    print(f"chat2api listening on http://{args.host}:{args.port}")
    print(f"backend: {args.base_url}  |  models: {n}")
    if not is_loopback(args.host):
        # Say it once, plainly, at startup. The origin gate does not protect a port
        # the LAN can reach, and a warning buried in a README is one nobody reads.
        if server.api_key:
            print("  NOTE: listening beyond loopback - an API key is required.")
        else:
            print("  WARNING: listening beyond loopback with NO API key. Any host "
                  "that can reach this port can spend your Open WebUI quota.")
            print("           Pass --api-key <secret> to require one.")
    print("  OpenAI-compatible endpoints:")
    print("    GET  /v1/models")
    print("    POST /v1/chat/completions   (stream=true supported)")
    print("    POST /v1/messages           (Anthropic, stream=true supported)")
    print("    POST /v1/responses          (Responses, stream=true supported)")
    print("    GET  /v1/status   |  GET /v1/stats   (observability)")
    print("    GET  /v1/usage?range=today|month|cumulative|recent")
    print("    GET  /dashboard   (usage UI in your browser)")
    print("  Ctrl+C to exit")
    print("-" * 60)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
