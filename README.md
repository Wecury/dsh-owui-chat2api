**English** | [简体中文](README.zh-CN.md)

# dsh-owui-chat2api

An adapter that exposes the models in your [Open WebUI](https://github.com/open-webui/open-webui) as a standard
OpenAI-compatible `/v1` API for [DSH](https://github.com/anywhere-labs/dsh-desktop)
(DSH Desktop or the stock web UI), plus a usage dashboard that lives inside DSH.

It bundles [chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api), runs it
as a local reverse proxy, and adds a control panel to the DSH web shell:

```
DeepSeek Harness (or any OpenAI-compatible client)
        │        standard /v1 API → http://127.0.0.1:8000
        ▼
   dsh-owui-chat2api    (local reverse proxy, keeps its own login)
        ▼
   your Open WebUI      (browser sign-in once, session reused afterwards)
```

<p align="center">
  <img width="690" height="560" alt="The dsh-owui-chat2api control panel inside DSH: status, config, usage dashboard and process log" src="https://github.com/user-attachments/assets/65cd7151-bf5a-4a4c-aaca-85f5ab7f0043" />
</p>

## Features ✨

- ▶️ Start / stop the proxy from the panel
- 🩺 Environment check: is Python available, are the dependencies installed? —
  and a one-click **Install dependencies** button when they are not, so no
  terminal is needed
- ⚙️ Configure your Open WebUI URL, host and port
- 📊 Usage dashboard: today / yesterday / month / total, ranked per model with
  colorful share bars — plus a manual **price table** (per 1M tokens, cached
  tokens priced separately) that turns the stats into a cost estimate
- ⚡ Honest cache tracking: a cache-hit-rate card when the backend reports
  cached tokens, a clear note when it doesn't; estimated and failed calls are
  surfaced too
- ⏱️ First-token time and thinking tokens as their own figures: time to the first
  streamed chunk is measured where it happens and averaged only over calls that
  were actually timed (no measured sample means the card is absent, not 0 ms), and
  reasoning tokens get their own column with a note that they are already inside
  the output count — never added twice
- 🎯 Honest numbers: a failed usage read says *unknown* instead of showing
  0 calls, a stale read keeps its numbers but is labelled with how old they are
  and why the refresh failed, and a disabled button always says why it is disabled
- 🧾 Per-request detail: unfold one row to read the last calls one by one (time,
  model, tokens, first-token time, latency, cost) — nothing is fetched until you
  unfold it — and export exactly what you see as CSV with the currency in the
  header, `interrupted` instead of a misleading `0`, and formula-injection
  neutralised so a hostile model name cannot execute in a spreadsheet
- 📈 Daily trend: tokens per day for the selected range, drawn from the proxy's
  own `daily` series — a day with no recorded calls is a hatched gap, never a
  zero-height bar, because "nothing was recorded" and "no traffic" are different
  facts; one day alone is not a curve and says so instead of drawing a point.
  The series is served from a daily rollup that is derived from the call table and
  rebuilt from it whenever the two can disagree, so the chart stays instant at
  tens of thousands of calls without ever becoming a second source of truth
- 🧩 Model page: one row per model the backend serves, with the three facts that are
  easy to confuse kept visibly apart — context length as the backend publishes it
  (`not published`, never `0`), the thinking levels the probe actually got accepted
  (`not probed` / `accepts none` / the accepted list), and today's calls and cost.
  A model switched off here is left out of the next sync on purpose, and the models
  still declared to DSH but no longer served are named rather than silently dropped
- 🔌 Plugin settings row: `chat2apiDir`, `baseUrl`, `host`, `port`, `autoStart` and
  `retentionDays` are editable from DSH's Settings > Plugins form; a field set there
  wins over the panel, which shows it locked instead of silently discarding edits
- 🗄️ Bounded history: `retentionDays` (default 365, `0` keeps everything) is applied
  when the proxy starts, so old calls are pruned on a schedule instead of the usage
  database growing forever — and saving the field never deletes anything by itself
- 🧭 Connect page: the base URL, the endpoint list and the ready-to-paste `curl` and
  DSH-provider snippets are generated from the config this process is actually
  running with, so they are never a stale `127.0.0.1:8000`; the snippets name a model
  the backend currently serves, and the page states plainly that the proxy does not
  check the `Authorization` header it receives — which is safe only while it is bound
  to loopback, so binding it to `0.0.0.0` replaces that note with a warning naming
  the port anyone on the network can reach
- 🔁 Three entry points, one set of rules: besides `/v1/chat/completions` the proxy
  also speaks `/v1/messages` (Anthropic) and `/v1/responses` (OpenAI Responses),
  translated through one intermediate representation so the honest behaviour is
  shared rather than copied — a cut stream is still an error in each client's own
  vocabulary (`error` event / `response.failed`, never a fake finish), a failure
  before the first chunk is still a real JSON error in that client's envelope, and
  the client never sees the upstream's dialect
- 🪟 One engine, mounted where it belongs: in DSH Desktop the console is a
  right-sidebar dock tab beside your conversation; the web UI gets the floating
  **OWUI** pill (the desktop shell deliberately skips the pill so it never covers
  the chat)
- 🧠 One-click model and reasoning-level sync (see [Reasoning effort](#reasoning-effort-)) —
  it also drops models you deleted in Open WebUI, so the list tracks the backend
  instead of only ever growing
- 📜 Process log with error highlighting, follow mode and copy
- 🗂️ Overview first, details on demand: the panel opens on one screen with status,
  today's numbers and a big door to each page (usage, models, connect, config, log);
  the sidebar is narrow, so nothing important hides below the fold
- 🎨 Color-coded pages with inline Tabler icons that follow the DSH theme
  (dark / light), zero external requests

## Install 📦

Pick one of four ways: **A** is two clicks in the DSH UI, **B** is a single
command, **C** needs no `git`, **D** lets your DSH assistant do the whole thing.

### 🖱️ Option A — add it from the DSH plugin page (recommended)

DSH Desktop has a plugin manager built in: open the **Plugins** page in the
right sidebar (or the **Add plugin** control, the **+**) and paste this URL:

```text
https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
```

Confirm, and DSH fetches the plugin, registers it in your profile and offers to
enable it. The `#v0.10.3` fragment pins the release tag — drop it to follow
`main`, or swap in the version you want. This is the same `dsh plugin add`
machinery as Option B, just without a terminal; `git` must be on PATH.

Then restart DSH and install the Python dependencies with one click (see
[Dependencies](#dependencies-)) — the panel's diagnostics card has a button for
it.

### ⚡ Option B — one command

The `dsh` CLI ships a plugin manager. One command installs the plugin **and**
registers it in your profile (dependencies + bundles). Pick the profile that
matches your setup — `desktop` for DSH Desktop, `web` for the stock web UI:

```powershell
dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
dsh plugin --profile web add github:Wecury/dsh-owui-chat2api#v0.10.3
```

- `#v0.10.3` pins the release tag — use the version you want (omit it to
  follow `main`). The `https://github.com/...#v0.10.3` form works here too.
- Requires `git` on PATH (pnpm clones the repo). Behind a proxy? Export
  `http_proxy` / `https_proxy` first.
- Hit `[ERR_PNPM_EPERM] ... rename ..._tmp_...` on Windows? A junction left by
  an earlier manual install (Option C) is in the way — remove **only the
  link**, then run the command again:

  ```powershell
  cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"
  ```

  (`rmdir` on a junction removes the link only, never the target folder.)
- Restart DSH when it finishes. Later updates (same `--profile` as install):
  `dsh plugin --profile <desktop|web> update dsh-owui-chat2api`.

### 📦 Option C — from the release tarball (no git needed)

1. From [Releases](https://github.com/Wecury/dsh-owui-chat2api/releases) →
   **Assets**, download `dsh-owui-chat2api-<version>.tgz`.
   (The **Source code (zip)** button is the development tree — for
   contributing, not for installing.)
2. Unpack it into the plugins folder. The tarball extracts to a `package/`
   directory — move and rename it (`tar` ships with Windows 10+):

   ```powershell
   tar -xzf dsh-owui-chat2api-0.10.3.tgz
   Move-Item package "$env:USERPROFILE\.dsh\plugins\dsh-owui-chat2api-0.10.3"
   ```

   Upgrading over a previous manual install? If
   `%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api`
   already exists (an old junction), remove the link first —
   `cmd /c rmdir "<that path>"` — so the new `link:` dependency resolves to
   the new folder instead of a stale target.

3. Register the unpacked folder with the plugin manager — it writes the profile
   `package.json` (`link:` dependency + `dsh.profile.bundles`) itself, so you do not
   have to hand-edit it (`desktop` for DSH Desktop, `web` for the stock web UI):

   ```powershell
   dsh plugin --profile desktop add link:%USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-0.10.3
   ```

   Match the folder name to the version you downloaded. Hand-editing the profile
   `package.json` also works, but the manager owns that file now: it reconciles the
   profile against its own records on the next install or remove, and can revert rows
   it did not write (that is how another bundle once fell back to a stale pin).

### 🤖 Option D — let your DSH install it

Paste this to your DSH assistant and it will do the rest:

```text
请帮我安装 DSH 插件 dsh-owui-chat2api（GitHub 仓库 Wecury/dsh-owui-chat2api）。

步骤：
1. 执行：dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
   （用原版 web 界面就把 --profile desktop 换成 --profile web。需要本机有 git。
    也可以在 DSH 的插件页面直接用 URL 安装：
    https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
    如果都不行，改用手动方式：从仓库 Releases 的 Assets 下载
    dsh-owui-chat2api-<版本>.tgz，解压得到 package/ 文件夹，移动并改名为
    %USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-<版本>；然后在
    %USERPROFILE%\.dsh\profiles\<desktop|web>\package.json 的 dependencies 里加
    "dsh-owui-chat2api": "link:<该目录的绝对路径>"，并把 "dsh-owui-chat2api"
    加进 dsh.profile.bundles 数组）
2. 重启 DSH。
3. 打开面板：总览就是第一屏。如果 Python 依赖缺失，总览上会出现诊断条，
   点"一键安装依赖"。
4. 验证：右侧栏出现 OWUI Console 标签；点开面板，总览能显示状态即成功。
```

## Dependencies 🐍

The proxy is Python: it needs `requests` and `playwright` (plus the chromium
build playwright drives). You do **not** need a terminal for this — the panel does
it:

1. Open the panel. When Python is found but packages are missing, the overview
   shows a diagnostics card with an **Install dependencies** button.
2. Click it. It runs `pip install requests playwright`, then
   `playwright install chromium`, streaming pip's output into the process log so a
   slow download is visible instead of a frozen button. On a system Python it adds
   `--user` automatically; inside a venv that flag is refused, so it is skipped
   there.
3. The card flips to **Ready** when it finishes. A proxy that was already running
   keeps its old interpreter until you stop and start it.

If Python itself is missing, install it first from
[python.org](https://www.python.org/downloads/) (that installer bundles pip) — the
panel cannot install an interpreter for you.

## Quick start 🚀

1. Restart DSH (after any install option above). The console appears as an
   **OWUI Console** tab in the right sidebar (DSH Desktop), or as the **OWUI**
   pill in the top-right corner (web UI).
2. Open the panel and set your Open WebUI URL (the default is a placeholder).
3. Click **Start**. The first run opens a browser window for a one-time
   sign-in; the session is reused afterwards.

## Endpoints 🔁

The proxy listens on `http://127.0.0.1:8000` (change host/port in the panel) and
speaks three dialects. All three accept `stream: true` and return SSE.

| Endpoint | Dialect | `GET /v1/models` compatible |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat Completions | yes |
| `POST /v1/messages` | Anthropic Messages | yes (`/api/messages` alias too) |
| `POST /v1/responses` | OpenAI Responses | yes (`/api/responses` alias too) |

Point any client at it with the model name from the picker and the header
`Authorization: Bearer chat2api-local` (the value is not checked; the proxy
authenticates to Open WebUI itself). The Anthropic path requires `max_tokens`,
exactly as the real API does — a missing one is refused with a 400 in Anthropic's
own error envelope rather than silently letting the upstream pick a default.

## Troubleshooting 🔧

| Symptom | What to do |
| --- | --- |
| Diagnostics shows **Attention** | Click **Install dependencies** in the diagnostics card (or run `pip install requests playwright` + `playwright install chromium` yourself) |
| Login fails / asks to sign in again | Click **Login** in the panel and sign in once in the window |
| Models missing from the DSH picker | Click **Sync models & reasoning levels**, then restart DSH |
| The URL is `your-open-webui.example.com` | That's the placeholder — set your real address, then Start |
| **Stop** leaves python running (port still answers) | Fixed in v0.10.3: Stop now verifies the kill, reaps a leftover from a previous DSH run, and refuses to report "Stopped" while python is alive. If the panel shows **Leftover process**, press **Stop** once — it clears the process the old session left behind |
| `[ERR_PNPM_EPERM] ... rename ..._tmp_...` when installing | An old junction from a previous manual install is in the way — `cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"` (removes the link only), then run the install again |

## Reasoning effort 🧠

Reasoning models (e.g. served behind a vLLM gateway) honour `reasoning_effort`,
so DSH's model picker shows the levels that model actually accepts (`off` means
"send no `reasoning_effort` at all").

The easiest way is the **Sync models & reasoning levels** button in the
Configuration section: it probes **each level of each model**, declares only the
levels the backend accepted, and writes a backup first. That matters because
acceptance is not a range — DeepSeek V4.1 takes low/high/xhigh/max but rejects
medium, and Qwen3.8-27B takes xhigh but rejects high — and a level the backend
rejects turns that pick into an HTTP 400. When your backend gains a model, click it
again — already-probed models hit the cache. A mapping that drifted out of date is
corrected in place. Models you deleted in Open WebUI are dropped from
`settings.yaml` on the next sync, so the list tracks the backend instead of only
ever growing.

For manual declaration or using `chat2api.py` standalone, see
[DEVELOPMENT.md](DEVELOPMENT.md).

## Data & security 🔒

- Your Open WebUI session (`.chrome-profile`, `token.json`, the usage database)
  stays on this machine and is excluded from git and from the package.
- The usage database and the proxy config live under `~/.dsh`, outside the
  plugin directory, so they survive plugin updates.
- The proxy listens on `127.0.0.1` only.
- The proxy is same-origin only as well: a request carrying another site's `Origin`
  or `Sec-Fetch-Site: cross-site` gets a 403 before any work is done, and
  `Access-Control-Allow-Origin` echoes your own origin instead of `*`, so another
  page cannot read your usage history or spend your quota. A write that carries
  browser provenance also requires `X-Requested-With: chat2api`, which a cross-site
  form post cannot set; requests without browser headers (`curl`, scripts, the
  plugin itself) need no marker, so ordinary OpenAI-compatible clients keep working.
- Binding the proxy beyond loopback is your call, and the origin check does not
  cover it. Set an **Inbound key** in the panel (or pass `--api-key` when running
  `chat2api.py` yourself): every request must then carry
  `Authorization: Bearer <key>`, and the plugin passes it automatically. The proxy
  prints a warning at startup when it listens beyond loopback without one.
- The panel's host routes (`/dsh-owui-chat2api/api/*`) are same-origin only: a
  request from another page is refused, and a state-changing request from a
  browser must also carry the `X-Requested-With: dsh-owui` header, which a
  cross-site caller cannot send without passing a preflight. Non-browser callers
  (`curl`, scripts on this machine) are unaffected.
- A custom `chat2apiDir` only runs after you press **Confirm directory** in the
  panel: the host records a SHA-256 of that `chat2api.py` and refuses to start if
  the file changes afterwards. Leaving the field empty (the default) runs the copy
  bundled with the plugin.

## Development 🛠️

See [DEVELOPMENT.md](DEVELOPMENT.md) for the code layout, conventions and how
to test a change locally.

## License ⚖️

- Plugin code (outside `chat2api/`): MIT — see [LICENSE](LICENSE).
- The bundled `chat2api/` proxy: MIT © openwebui-chat2api contributors — see
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and
  [Sozbo-Tang/openwebui-chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api).
