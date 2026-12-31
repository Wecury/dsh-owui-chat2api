**English** | [简体中文](README.zh-CN.md)

# dsh-owui-chat2api

An Open WebUI bridge for [DSH](https://github.com/anywhere-labs/dsh-desktop) (DSH Desktop or the stock web UI).

It exposes the models on your [Open WebUI](https://github.com/open-webui/open-webui) instance as an OpenAI-compatible `/v1` API, plus Anthropic Messages and OpenAI Responses endpoints, and shows a control panel inside DSH's right sidebar.

Version 1.0 is the self-contained Rust rewrite:

- the proxy is one Rust binary (`owui-server`), started and supervised by the DSH plugin host;
- the control panel is a Rust → WebAssembly module rendered inside the DSH sidebar;
- there is no Python, no pip, and no runtime `npm install` step. Browser sign-in uses a
  browser you already have (Chromium DevTools protocol, no Playwright).

```
DSH (or any OpenAI-compatible client)  ──  /v1/...  ──▶  owui-server (Rust)
                                                           │
                                                           ▼
                                                      your Open WebUI
```

## Features

- **Three dialects, one engine** — `/v1/chat/completions` (OpenAI Chat Completions),
  `/v1/messages` (Anthropic Messages) and `/v1/responses` (OpenAI Responses) all go
  through the same request IR and streaming renderer. There is also `GET /v1/models`.
- **Honest streaming** — the response headers are sent only after the upstream
  produces its first bytes, so a failure before that is still a normal 502 JSON error.
  A stream cut mid-answer ends with the dialect's own error event
  (`error` / `response.failed`) and never a fabricated `finish_reason`; a missing
  `[DONE]` after a real `finish_reason` is closed politely.
- **Real usage accounting** — SQLite history with input/output/cached/reasoning tokens,
  measured TTFT (averaged only over time samples), latency, status, estimated-token
  flags and optional per-model prices. History from the Python 0.11 proxy is migrated
  in place on first start (no rows are dropped).
- **Models page** — served vs. declared vs. probed kept separate: context length as
  the backend publishes it, the reasoning levels actually accepted by a probe, and
  today's calls/cost. Model enable/disable, probing and one-click sync of the DSH
  provider's model list and `reasoningEfforts` are available.
- **Browser sign-in** — click **Sign in with browser** in Settings: a local
  Chromium-based browser window (Edge / Chrome / Brave / Chromium / Vivaldi / Opera)
  opens at your configured Open WebUI URL with a plugin-owned profile. The Rust
  service reads the Open WebUI session token from `localStorage` through the browser's
  loopback DevTools endpoint, verifies it against `/api/models`, upgrades it to the
  account API key when available, saves it and closes the window. A sign-in window
  opens automatically when the plugin starts without a usable credential and whenever
  an upstream request is rejected with 401/403. The browser's persistent profile
  keeps the upstream SSO session, so a later token expiry often re-authenticates
  without typing anything.
- **Upstream credentials** — an Open WebUI API key, an existing access token,
  email + password (exchanged for a token), or the browser sign-in above. The
  credential is bound to its Base URL and never sent to another host.
- **Bounded history** — `retentionDays` (default 365; `0` keeps everything) is read
  from the control file or the DSH settings row.
- **One source of truth for settings** — the panel writes the control file; fields
  that are non-default in DSH Settings → Plugins override the panel and show as locked.
- **Same-origin guard** — see [Inbound gate](#inbound-gate) below. The management API
  is an internal token-protected API and is not exposed as a public HTTP API; the
  DSH host proxies the few routes the panel needs.
- **Self-contained UI** — dark/light, MD3-style surface, bilingual (zh/en), no external
  requests. It lives in a right-sidebar tab and is served by the DSH host as an iframe.

## Endpoints

| Method | Path | What it is |
| --- | --- | --- |
| POST | `/v1/chat/completions` | OpenAI Chat Completions (stream and non-stream) |
| POST | `/v1/messages` | Anthropic Messages (translated to Open WebUI's chat endpoint) |
| POST | `/v1/responses` | OpenAI Responses (translated the same way) |
| GET | `/v1/models` | OpenAI model list (models disabled in the panel are omitted) |
| GET | `/health` | Liveness (`ok`, version, enabled, pid) |
| GET | `/ui/` | Static control-panel files (the DSH host serves the same `dist/ui` files) |

Upstream calls go to `POST {baseUrl}/api/chat/completions`, `GET {baseUrl}/api/models`
and the Open WebUI sign-in / API-key endpoints.

## Install

Requires a DSH build with plugin-bundle support. The published tarball already contains
the Rust binary for its platform and the built WASM panel; **no dependency install is
needed**.

From this checkout (the plugin manager owns the profile files — do not hand-edit them):

```powershell
dsh plugin --profile desktop add link:D:/Files/dsh-owui-chat2api
```

Or installing a published release:

```powershell
dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v1.0.0
```

Use `--profile web` for the stock web UI. Restart DSH after installing or updating the
plugin. Then open the **OWUI 桥接 / OWUI Bridge** tab in the right sidebar (or add it
from the sidebar's guide card).

The plugin row in DSH Settings → Plugins offers `baseUrl`, `host`, `port`, `enabled`,
`retentionDays` and `apiKey`. A field left at its default is controlled by the panel;
changing it in the row pins it (the panel then shows the field locked). `host`/`port`
changes restart the Rust service; everything else applies immediately.

## Runtime data

All state stays in `DSH_HOME` (normally `~/.dsh`):

| File | Purpose |
| --- | --- |
| `dsh-owui-chat2api-control.json` | base URL, enable switch, retention, inbound key, disabled models |
| `dsh-owui-chat2api-token.json` | upstream credential (bound to its base URL) |
| `dsh-owui-chat2api-usage.db` | SQLite call history (also holds probe cache) |
| `dsh-owui-chat2api-prices.json` | optional per-model price table (per 1M tokens) |
| `dsh-owui-chat2api-runtime.json` | the per-process endpoint + internal token; removed on clean exit |
| `dsh-owui-chat2api-browser-profile/` | Chromium profile for browser sign-in (keeps the upstream SSO session; never bundled) |

The Python 0.11 files share the first three names, so an existing install keeps its
history and credentials. On first start the database is migrated in place:
`effort_probe.err` is renamed to `error` and missing usage columns are added with
zero/“not measured” defaults. `host`, `port` and other unknown keys in the control file
are preserved when the panel saves settings.

No upstream hostname is compiled into the plugin: the browser sign-in window opens
what the runtime `baseUrl` says, and only that runtime value is ever passed to the
browser.

## Inbound gate

The proxy listens on loopback by default, but that alone does not stop an arbitrary
web page from calling it. The public `/v1` endpoints therefore apply, in this order:

1. **Origin** — a request carrying `Origin` or `Referer` must match an origin derived
   from the address the service actually bound (never from the `Host` header, which a
   DNS-rebinding page controls). `Sec-Fetch-Site: cross-site` and `Origin: null` are
   refused. Scripts, CLIs and the DSH host send no such browser provenance and pass.
2. **API key** — when `apiKey` is configured, `/v1` requires
   `Authorization: Bearer <key>` (or `x-api-key`). When empty, local requests are
   allowed; this is the deliberate loopback default.
3. **Write marker** — a non-safe request with `Origin` or `Referer` must also send
   `X-Requested-With: chat2api`. A cross-origin page cannot add that header without a
   preflight this server never grants. `Sec-Fetch-*` alone is not provenance: embedded
   browser engines (the DSH host) send it without being a page.

**If you bind beyond loopback, set `apiKey` first** — the origin gate alone does not
protect a LAN listener from non-browser clients. The panel warns about this in the
connect section.

## Build from source

Requirements: Node 22+ and a Rust toolchain via `rustup`. `rust/rust-toolchain.toml`
pins the toolchain (1.100.1) and the `wasm32-unknown-unknown` target; rustup installs
it on first use. Install the matching `wasm-bindgen` CLI globally:

```powershell
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm ci
npm run build          # client.js + dist/ui (WASM) + dist/bin/<platform>-<arch>/owui-server
```

`npm run build` runs three stages and accepts `--only client|ui|server` for one of them.
The build script finds Cargo and `wasm-bindgen` in `~/.cargo/bin` (or via the
`CARGO`, `RUSTC`, `WASM_BINDGEN` environment variables).

The toolchain is pinned in `rust/rust-toolchain.toml` to 1.100.1, the version the
release artifacts are built with. On a Windows GNU host the build script also adds
`-C link-self-contained=yes` to `RUSTFLAGS` so both the WASM build's host build
scripts and the server link against the toolchain's bundled support objects.

## Tests

```powershell
npm test                                   # Node: host bridge, client bundle, rows, package, guard
cargo test --manifest-path rust/Cargo.toml --workspace --all-targets
node scripts/check-pack.mjs                # exact tarball file list (run `npm run build` first)
```

The Rust unit tests cover the request/stream renderers (including cut streams and
early tool arguments), the inbound gate, config/profile patching, pricing/aggregation,
the browser sign-in helpers and the legacy SQLite migration. `test/host.test.js` starts
the real release binary against a temporary DSH_HOME and exercises the host proxy, the
UI assets and the API guard end to end.

## Notes

- v1.0 removes the Python proxy, `chat2apiDir`, the one-click Python dependency
  installer and Playwright. Browser sign-in uses the installed browser itself (no
  downloaded runtime). Only Chromium-family browsers can be driven for token capture;
  if the system default is Firefox, the plugin falls back to an installed Chromium
  browser. Manual API key / token / email-password sign-in remains available.
- `host`/`port` in the control file are honoured at startup; there is no panel field
  for them any more because they are process-level (use the DSH plugin settings row).
- `LICENSE` is MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the
  borrowed icon assets and the Rust dependency licences.
