**English** | [绠€浣撲腑鏂嘳(README.zh-CN.md)

# dsh-owui-chat2api

An adapter that exposes the models in your [Open WebUI](https://github.com/open-webui/open-webui) as a standard
OpenAI-compatible `/v1` API for [DSH](https://github.com/anywhere-labs/dsh-desktop)
(DSH Desktop or the stock web UI), plus a usage dashboard that lives inside DSH.

It bundles [chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api), runs it
as a local reverse proxy, and adds a control panel to the DSH web shell:

```
DeepSeek Harness (or any OpenAI-compatible client)
        鈹?       standard /v1 API 鈫?http://127.0.0.1:8000
        鈻?
   dsh-owui-chat2api    (local reverse proxy, keeps its own login)
        鈻?
   your Open WebUI      (browser sign-in once, session reused afterwards)
```

<p align="center">
  <img width="690" height="560" alt="The dsh-owui-chat2api control panel inside DSH: status, config, usage dashboard and process log" src="https://github.com/user-attachments/assets/65cd7151-bf5a-4a4c-aaca-85f5ab7f0043" />
</p>

## Features 鉁?

- 鈻讹笍 Start / stop the proxy from the panel
- 馃┖ Environment check: is Python available, are the dependencies installed? 鈥?
  and a one-click **Install dependencies** button when they are not, so no
  terminal is needed
- 鈿欙笍 Configure your Open WebUI URL, host and port
- 馃搳 Usage dashboard: today / yesterday / month / total, ranked per model with
  colorful share bars 鈥?plus a manual **price table** (per 1M tokens, cached
  tokens priced separately) that turns the stats into a cost estimate
- 鈿?Honest cache tracking: a cache-hit-rate card when the backend reports
  cached tokens, a clear note when it doesn't; estimated and failed calls are
  surfaced too
- 馃獰 One engine, mounted where it belongs: in DSH Desktop the console is a
  right-sidebar dock tab beside your conversation; the web UI gets the floating
  **OWUI** pill (the desktop shell deliberately skips the pill so it never covers
  the chat)
- 馃 One-click model and reasoning-level sync (see [Reasoning effort](#reasoning-effort-)) 鈥?
  it also drops models you deleted in Open WebUI, so the list tracks the backend
  instead of only ever growing
- 馃摐 Process log with error highlighting, follow mode and copy
- 馃帹 Color-coded sections with inline Tabler icons that follow the DSH theme
  (dark / light), zero external requests

## Install 馃摝

Pick one of four ways: **A** is two clicks in the DSH UI, **B** is a single
command, **C** needs no `git`, **D** lets your DSH assistant do the whole thing.

### 馃柋锔?Option A 鈥?add it from the DSH plugin page (recommended)

DSH Desktop has a plugin manager built in: open the **Plugins** page in the
right sidebar (or the **Add plugin** control, the **+**) and paste this URL:

```text
https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
```

Confirm, and DSH fetches the plugin, registers it in your profile and offers to
enable it. The `#v0.10.3` fragment pins the release tag 鈥?drop it to follow
`main`, or swap in the version you want. This is the same `dsh plugin add`
machinery as Option B, just without a terminal; `git` must be on PATH.

Then restart DSH and install the Python dependencies with one click (see
[Dependencies](#dependencies-)) 鈥?the panel's diagnostics card has a button for
it.

### 鈿?Option B 鈥?one command

The `dsh` CLI ships a plugin manager. One command installs the plugin **and**
registers it in your profile (dependencies + bundles). Pick the profile that
matches your setup 鈥?`desktop` for DSH Desktop, `web` for the stock web UI:

```powershell
dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
dsh plugin --profile web add github:Wecury/dsh-owui-chat2api#v0.10.3
```

- `#v0.10.3` pins the release tag 鈥?use the version you want (omit it to
  follow `main`). The `https://github.com/...#v0.10.3` form works here too.
- Requires `git` on PATH (pnpm clones the repo). Behind a proxy? Export
  `http_proxy` / `https_proxy` first.
- Hit `[ERR_PNPM_EPERM] ... rename ..._tmp_...` on Windows? A junction left by
  an earlier manual install (Option C) is in the way 鈥?remove **only the
  link**, then run the command again:

  ```powershell
  cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"
  ```

  (`rmdir` on a junction removes the link only, never the target folder.)
- Restart DSH when it finishes. Later updates (same `--profile` as install):
  `dsh plugin --profile <desktop|web> update dsh-owui-chat2api`.

### 馃摝 Option C 鈥?from the release tarball (no git needed)

1. From [Releases](https://github.com/Wecury/dsh-owui-chat2api/releases) 鈫?
   **Assets**, download `dsh-owui-chat2api-<version>.tgz`.
   (The **Source code (zip)** button is the development tree 鈥?for
   contributing, not for installing.)
2. Unpack it into the plugins folder. The tarball extracts to a `package/`
   directory 鈥?move and rename it (`tar` ships with Windows 10+):

   ```powershell
   tar -xzf dsh-owui-chat2api-0.10.3.tgz
   Move-Item package "$env:USERPROFILE\.dsh\plugins\dsh-owui-chat2api-0.10.3"
   ```

   Upgrading over a previous manual install? If
   `%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api`
   already exists (an old junction), remove the link first 鈥?
   `cmd /c rmdir "<that path>"` 鈥?so the new `link:` dependency resolves to
   the new folder instead of a stale target.

3. Register the unpacked folder with the plugin manager 鈥?it writes the profile
   `package.json` (`link:` dependency + `dsh.profile.bundles`) itself, so you do not
   have to hand-edit it (`desktop` for DSH Desktop, `web` for the stock web UI):

   ```powershell
   dsh plugin --profile desktop add link:%USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-0.10.3
   ```

   Match the folder name to the version you downloaded. Hand-editing the profile
   `package.json` also works, but the manager owns that file now: it reconciles the
   profile against its own records on the next install or remove, and can revert rows
   it did not write (that is how another bundle once fell back to a stale pin).

### 馃 Option D 鈥?let your DSH install it

Paste this to your DSH assistant and it will do the rest:

```text
璇峰府鎴戝畨瑁?DSH 鎻掍欢 dsh-owui-chat2api锛圙itHub 浠撳簱 Wecury/dsh-owui-chat2api锛夈€?

姝ラ锛?
1. 鎵ц锛歞sh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
   锛堢敤鍘熺増 web 鐣岄潰灏辨妸 --profile desktop 鎹㈡垚 --profile web銆傞渶瑕佹湰鏈烘湁 git銆?
    涔熷彲浠ュ湪 DSH 鐨勬彃浠堕〉闈㈢洿鎺ョ敤 URL 瀹夎锛?
    https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
    濡傛灉閮戒笉琛岋紝鏀圭敤鎵嬪姩鏂瑰紡锛氫粠浠撳簱 Releases 鐨?Assets 涓嬭浇
    dsh-owui-chat2api-<鐗堟湰>.tgz锛岃В鍘嬪緱鍒?package/ 鏂囦欢澶癸紝绉诲姩骞舵敼鍚嶄负
    %USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-<鐗堟湰>锛涚劧鍚庡湪
    %USERPROFILE%\.dsh\profiles\<desktop|web>\package.json 鐨?dependencies 閲屽姞
    "dsh-owui-chat2api": "link:<璇ョ洰褰曠殑缁濆璺緞>"锛屽苟鎶?"dsh-owui-chat2api"
    鍔犺繘 dsh.profile.bundles 鏁扮粍锛?
2. 閲嶅惎 DSH銆?
3. 鎵撳紑闈㈡澘鐨?Configuration 鍖猴紝鐐?涓€閿畨瑁呬緷璧?瑁呭ソ python 渚濊禆銆?
4. 楠岃瘉锛氬彸渚ф爮鍑虹幇 OWUI Console 鏍囩锛涚偣寮€闈㈡澘锛孲tatus 鍖鸿兘鏄剧ず鐘舵€佸嵆鎴愬姛銆?
```

## Dependencies 馃悕

The proxy is Python: it needs `requests` and `playwright` (plus the chromium
build playwright drives). You do **not** need a terminal for this 鈥?the panel does
it:

1. Open the panel 鈫?**Configuration** 鈫?the diagnostics card. If Python is found
   but the packages are missing, the card shows an **Install dependencies** button.
2. Click it. It runs `pip install requests playwright`, then
   `playwright install chromium`, streaming pip's output into the process log so a
   slow download is visible instead of a frozen button. On a system Python it adds
   `--user` automatically; inside a venv that flag is refused, so it is skipped
   there.
3. The card flips to **Ready** when it finishes. A proxy that was already running
   keeps its old interpreter until you stop and start it.

If Python itself is missing, install it first from
[python.org](https://www.python.org/downloads/) (that installer bundles pip) 鈥?the
panel cannot install an interpreter for you.

## Quick start 馃殌

1. Restart DSH (after any install option above). The console appears as an
   **OWUI Console** tab in the right sidebar (DSH Desktop), or as the **OWUI**
   pill in the top-right corner (web UI).
2. Open the panel and set your Open WebUI URL (the default is a placeholder).
3. Click **Start**. The first run opens a browser window for a one-time
   sign-in; the session is reused afterwards.

## Troubleshooting 馃敡

| Symptom | What to do |
| --- | --- |
| Diagnostics shows **Attention** | Click **Install dependencies** in the diagnostics card (or run `pip install requests playwright` + `playwright install chromium` yourself) |
| Login fails / asks to sign in again | Click **Login** in the panel and sign in once in the window |
| Models missing from the DSH picker | Click **Sync models & reasoning levels**, then restart DSH |
| The URL is `your-open-webui.example.com` | That's the placeholder 鈥?set your real address, then Start |
| **Stop** leaves python running (port still answers) | Fixed in v0.10.3: Stop now verifies the kill, reaps a leftover from a previous DSH run, and refuses to report "Stopped" while python is alive. If the panel shows **Leftover process**, press **Stop** once 鈥?it clears the process the old session left behind |
| `[ERR_PNPM_EPERM] ... rename ..._tmp_...` when installing | An old junction from a previous manual install is in the way 鈥?`cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"` (removes the link only), then run the install again |

## Reasoning effort 馃

Reasoning models (e.g. served behind a vLLM gateway) honour `reasoning_effort`,
so DSH's model picker shows the levels that model actually accepts (`off` means
"send no `reasoning_effort` at all").

The easiest way is the **Sync models & reasoning levels** button in the
Configuration section: it probes **each level of each model**, declares only the
levels the backend accepted, and writes a backup first. That matters because
acceptance is not a range 鈥?DeepSeek V4.1 takes low/high/xhigh/max but rejects
medium, and Qwen3.8-27B takes xhigh but rejects high 鈥?and a level the backend
rejects turns that pick into an HTTP 400. When your backend gains a model, click it
again 鈥?already-probed models hit the cache. A mapping that drifted out of date is
corrected in place. Models you deleted in Open WebUI are dropped from
`settings.yaml` on the next sync, so the list tracks the backend instead of only
ever growing.

For manual declaration or using `chat2api.py` standalone, see
[DEVELOPMENT.md](DEVELOPMENT.md).

## Data & security 馃敀

- Your Open WebUI session (`.chrome-profile`, `token.json`, the usage database)
  stays on this machine and is excluded from git and from the package.
- The usage database and the proxy config live under `~/.dsh`, outside the
  plugin directory, so they survive plugin updates.
- The proxy listens on `127.0.0.1` only.
- The panel's host routes (`/dsh-owui-chat2api/api/*`) are same-origin only: a
  request from another page is refused, and a state-changing request from a
  browser must also carry the `X-Requested-With: dsh-owui` header, which a
  cross-site caller cannot send without passing a preflight. Non-browser callers
  (`curl`, scripts on this machine) are unaffected.
- A custom `chat2apiDir` only runs after you press **Confirm directory** in the
  panel: the host records a SHA-256 of that `chat2api.py` and refuses to start if
  the file changes afterwards. Leaving the field empty (the default) runs the copy
  bundled with the plugin.

## Development 馃洜锔?

See [DEVELOPMENT.md](DEVELOPMENT.md) for the code layout, conventions and how
to test a change locally.

## License 鈿栵笍

- Plugin code (outside `chat2api/`): MIT 鈥?see [LICENSE](LICENSE).
- The bundled `chat2api/` proxy: MIT 漏 openwebui-chat2api contributors 鈥?see
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and
  [Sozbo-Tang/openwebui-chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api).
