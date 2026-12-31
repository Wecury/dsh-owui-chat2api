# Development — 开发指南

从 1.0 起，这个插件没有 Python 半区：DSH 宿主只做接线，代理（Rust 二进制）与控制面板
（Rust → WASM）都在 `rust/` 里。

## 代码结构

| 路径 | 职责 |
| --- | --- |
| `lib/index.js` | **HOST 接线**：配置 schema、注册 `/dsh-owui-chat2api` 路由、启动/看护 `owui-server` 子进程、把面板 API 用内部 token 转发给 Rust |
| `lib/rows.js` | DSH 设置行 → 传给 Rust 的 override 对象；`bindChanged()` 判断 `host`/`port` 是否变了（变了就重启 Rust） |
| `lib/http-guard.js` | DSH 宿主 `/dsh-owui-chat2api/api/*` 的同源门禁（面板用 `X-Requested-With: dsh-owui`） |
| `lib/client-entry.cjs` → `client.js` | DSH 客户端入口：注册右侧栏标签、iframe 指向 `/dsh-owui-chat2api/ui/`；esbuild 打成一个 bundle，只有 `react` 是外部依赖 |
| `rust/crates/owui-core` | 后端与 UI 共用的传输模型（camelCase JSON） |
| `rust/crates/owui-server` | Rust 代理：路由、门禁、协议翻译、凭据、SQLite 用量、模型/推理档位探测、DSH profile 文本修补、浏览器登录 |
| `rust/crates/owui-server/src/browser_login.rs` | 本地浏览器登录：Chromium CDP（tokio-tungstenite），`localStorage.token` 验证与保存 |
| `rust/crates/owui-ui` | Rust → WASM 控制面板（`web_sys` 操作 DOM，手写状态与 fetch） |
| `dist/ui/` | 构建产物：`index.html`、`style.css`、`owui_ui.js`、`owui_ui_bg.wasm` |
| `dist/bin/<platform>-<arch>/owui-server[.exe]` | release 二进制 |
| `scripts/build.mjs` | 三阶段构建：`client` → `client.js`；`ui` → wasm-bindgen → `dist/ui`；`server` → `dist/bin/...` |
| `scripts/check-pack.mjs` | 用 `npm pack --dry-run` 校验发布文件的精确集合 |

`npm run build` 需要 Rust 工具链（`rust/rust-toolchain.toml` 固定 1.100.1 +
`wasm32-unknown-unknown`）与 `wasm-bindgen` CLI 0.2.130。发布产物用 1.100.1 构建，
保持这个 pin。

## 启动顺序

`lib/index.js:apply(ctx, config)`：

1. 解析 `DSH_HOME`（默认 `~/.dsh`）、`OWUI_RUNTIME_FILE`、profile patch 路径；
2. 生成随机内部 token，注册 UI 静态路由与 `/dsh-owui-chat2api/api/*` 代理路由；
3. 2.5s 的 `setInterval` + 立刻 `reconcile()`：没有运行中的 Rust 子进程就
   `spawn(dist/bin/.../owui-server)`，等待它写 `runtime.json` 并通过 `/health`，然后
   `POST /internal/api/rows` 送 DSH 设置行的 override；
4. 子进程退出则按 500ms→15s 退避重试；`host`/`port` override 变化直接重启子进程；
5. dispose 时 `kill('SIGTERM')`（约 1.8s 后 `SIGKILL`），并删除自己 pid 的 runtime 文件。

给 Rust 子进程的环境：`DSH_HOME`、`OWUI_UI_DIR`、`OWUI_INTERNAL_TOKEN`（随机 64 hex）、
`OWUI_RUNTIME_FILE`、`OWUI_ROW_JSON`（只含**非默认**的 DSH 行字段）、
`OWUI_DSH_PROFILE_PATCH`（若解析到）。Rust 用 `OWUI_INTERNAL_TOKEN` 保护全部
`/internal/api/*`；宿主是唯一知道自己有这个 token 的一方。

### 路由

宿主（DSH 同源，`lib/index.js`）：

| Method | Path | 说明 |
| --- | --- | --- |
| GET/HEAD | `/dsh-owui-chat2api/ui/*` | 从 `dist/ui` 提供静态文件（`/ui` → 302 `/ui/`） |
| * | `/dsh-owui-chat2api/api/*` | 同源门禁后，带内部 token 转发到 Rust `/internal/api/*` |

Rust `owui-server`：

| 公开路由 | 说明 |
| --- | --- |
| `GET /`、`GET /health` | 服务信息与存活 |
| `GET /v1/models` | OpenAI 模型列表（排除被禁用的模型）；走 `public_check` |
| `POST /v1/chat/completions`、`/v1/messages`、`/v1/responses` | 三种方言共用 `chat()`；走 `public_check` |
| `GET /ui`、`/ui/`、`/ui/{*path}` | 静态 UI 文件（canonicalize 后必须仍在 `ui_dir` 下） |

内部 API（必须带 `X-Owui-Internal-Token` 或 `Authorization: Bearer <internal token>`）：
`GET /internal/api/status`、`GET/PUT /internal/api/config`、`POST /internal/api/rows`、
`POST /internal/api/auth/login`、`POST /internal/api/auth/logout`、`GET /internal/api/models`、
`POST /internal/api/models/toggle`、`POST /internal/api/models/sync`、
`GET/POST /internal/api/models/probe`、`GET /internal/api/usage`、`GET/PUT /internal/api/prices`。

## 两种门禁，不要混淆

### 1. 宿主的 `/dsh-owui-chat2api/api/*` — `lib/http-guard.js`

校验同源（Origin/Referer/Sec-Fetch-Site，跟随 DSH 的 `getOrigin()` 与 Host 头——它前面
可能有反向代理），浏览器 POST 需要 `X-Requested-With: dsh-owui`，失败返回 403。
单文件测试 `test/http-guard.test.js` 锁定了它的全部判定。

### 2. 代理自己的 `/v1/*` — `rust/crates/owui-server/src/guard.rs`

这里的规则**不能放松**：

1. origin 必须匹配由**实际绑定地址/端口**推导出的集合（`set_bound_addr` 在 listener
   bind 之后调用；配置端口 0 时是临时端口）。绝不从 `Host` 头推导（DNS rebinding）。
   通配绑定比较 `127.0.0.1`/`localhost`/`::1`，`127.0.0.0/8` 与 `::1` 都算回环。
2. `Sec-Fetch-Site: cross-site` 拒；`Origin: null` 拒（当缺失处理会放行沙箱 iframe 与
   `file://`）；有 Origin 比 Origin，否则有 Referer 比 Referer；都没有视为非浏览器客户端。
3. 配了 `apiKey` 时要求 `Authorization: Bearer ...`（或 `x-api-key`），**先来源后密钥**
   （否则回 “wrong key” 会泄露“这里存在密钥”）。
4. 非安全方法且带 `Origin`/`Referer` 时必须 `X-Requested-With: chat2api`。
   `Sec-Fetch-*` **单独**不算浏览器来源：内嵌 Chromium（DSH 宿主）发它但没有 Origin，
   强制标记会把宿主自己锁在外面。

纯函数测试在 `guard.rs` 的 `#[cfg(test)]`。改动这些规则要同步更新那里的测试。

## 流式响应的诚实性（`chat.rs`）

- 上游响应状态非 2xx：读出错文本，按当前方言的 JSON 错误信封返回 502，并记一行
  `status=code` 的 usage。
- **发送 200 SSE 之前先读上游第一批非空白字节**（最多等 300s）。等待中失败 → 记录
  status 0 的 usage，返回 502 JSON 错误（“before the first chunk”）。这是旧 Python
  代理的“first line 之前不发头”规则。
- 拿到前缀后再 spawn `StreamPump`，把它与剩余 `bytes_stream()` 用 `once(...).chain(...)`
  接起来；renderer 的 `message_start` / `response.created` 从这时才发。
- OpenAI 方言转发每个 `data: {...}` 原文，自己发一个 `data: [DONE]`（上游的 `[DONE]`
  不会透传成两个）。Anthropic / Responses 方言只发 IR renderer 的帧。
- 完成条件：`stream_error.is_none() && (saw_done || finish_reason_seen)`。
  断流（没有 `finish_reason`、没有 `[DONE]`、上游错误/超时）→ 对应方言的错误事件，
  **不能**伪造 `finish_reason: stop`。OpenAI 的断流错误帧 type 是
  `upstream_stream_interrupted`，后面照旧发 `[DONE]`。
- 首字延迟（`ttft_ms`）在第一个 data 事件到来时记 `started.elapsed()`，只对真正
  测到的样本计数；`ttft_ms=0` 的行不计入“计时样本数”。
- 记录用量的 `Settlement` 在 `Drop` 时会为客户端提前断开补一行 status 0 的记录。
- 上游 `usage` 出现就连输入输出 cached/reasoning 一起采信并把 `estimated` 置 false；
  没出现则输入用请求体长度估算、输出用累计字符数 /4 估算，`estimated=true`。

## 浏览器登录（`browser_login.rs`）

这是旧 Python/Playwright 登录流程的 Rust 版，语义对齐
`Sozbo-Tang/openwebui-chat2api` / `openwebui-console`：打开本机浏览器，用户在窗口里
完成 Open WebUI（含 SSO）登录，从 `localStorage` 的 `token` 读取会话 token，先拿
`GET {baseUrl}/api/models` 验证，再保存。

- **触发**：
  - 启动后 `main` spawn `startup_credential_check()`：有凭据就 GET `/api/models`；
    2xx → `mark_ok`，401/403 或无凭据 → `start_browser_login("startup")`；
    网络错误不作为失效（不会每次启动都弹窗）。
  - `refresh_upstream` / `probe_one` / `chat.rs` 收到 401/403 → `mark_stale` 后
    `maybe_auto_browser_login("credential-rejected")`。
  - UI「用浏览器登录」→ `POST /internal/api/auth/login`，body
    `{"mode":"browser"}`（老的 `/api/auth/login` 路由，已加载的旧宿主也能用）。
    另有 `POST /internal/api/auth/browser-login` 兼容直接调用。
  - 同一时刻只允许一个任务；`BrowserLoginSnapshot.state` = idle/running/succeeded/
    failed，放在 `StatusSnapshot.browserLogin`（owui-core）。20 秒冷却防止
    401→登录→401 的循环。
- **浏览器选择**（`find_browser`）：Windows 读注册表 `UrlAssociations\https\UserChoice`
  的默认 ProgId + command，若 exe 名是 Chromium 系就用它；否则/其他平台回退到
  已安装的 Edge / Chrome / Brave / Chromium / Vivaldi / Opera。**Firefox 不支持**
  （没有可用的 CDP localStorage 读取）。缺浏览器时返回可读的失败消息。
- **启动参数**：`--remote-debugging-port=0 --remote-debugging-address=127.0.0.1
  --user-data-dir=<DSH_HOME>/dsh-owui-chat2api-browser-profile --no-first-run
  --no-default-browser-check <baseUrl>`。**不要加 `--remote-allow-origins=*`**：
  tokio-tungstenite 连接不带 Origin，Chrome 接受；放开 origin 反而会让任意本地
  网页可以连 CDP。端口从 profile 下的 `DevToolsActivePort`（首行端口、第二行
  `/devtools/browser/...`）读取，20 秒内没就绪 → 失败。
- **读取**：GET `http://127.0.0.1:{port}/json/list`，`type=page` 且 URL origin 等于
  `baseUrl` origin 的 target；用它的 `webSocketDebuggerUrl` 发
  `Runtime.evaluate` `localStorage.getItem('token')`（`returnByValue:true`）。
  **必须**把 token 发到 `/api/models` 验证：200 才算成功；401/403 时执行
  `localStorage.removeItem('token')` 清掉旧 token 再等用户真正登录（旧前端的幻影
  token 陷阱）。成功后再 `GET /api/v1/auths/api_key`（`store_browser_token`）升级成
  长期 API Key（拿不到就存 JWT）。最后用 `Browser.close` 关窗口。
- **超时** 300 秒；失败/成功都 `finish_process` 关窗口。成功后把 `browserLogin` 置
  succeeded，刷新 models，UI 的 `follow_browser_login()`（每 800ms 轮询 `/status`，
  只在 state=running 时启动，`watching_login` 防重复）会 reload dashboard 并显示 notice。
- **专用 profile** 在 `DSH_HOME/dsh-owui-chat2api-browser-profile`，保存上游 SSO
  cookie；它让「token 过期但 SSO 还在」时自动重登成功。不要把它写进包、仓库或
  文档；别把用户的日常浏览器 profile 传给它。
- **绝不写死上游地址**：所有 URL 只来自 `ConfigStore::base_url()`。源码、测试 fixture、
  文档、注释里都不允许出现任何具体实例的 URL（包括学校的域名）。

## 配置、迁移与文本修补

- `config::Paths::from_env()`：`DSH_HOME` 下的 control/token/usage/prices 四个路径；
  `OWUI_UI_DIR` 缺省 `dist/ui`。`OWUI_BIND_HOST/PORT` 是测试用的最高优先级覆盖。
- `lib/index.js:profilePatchPath` 依次用 `OWUI_DSH_PROFILE_PATCH`、`DSH_PROFILE_DIR`、
  `DSH_PROFILE`，最后从 `process.argv` 里找活动 profile 目录。**桌面宿主的
  `process.env` 里没有 `DSH_PROFILE_DIR`**，只有 argv 里的
  `C:\Users\Wecury\.dsh\profiles\desktop`。只靠 env 时 `profile_patch=None`，
  面板“配置文件”显示“—”，模型同步会报 “No DSH profile patch is available”。
  Rust 的 `discover_profile_patch` 兜底按 patch 里的 `chat2api` 字样找（不是插件名
  ——插件名不在 profile patch 里）。
- `ConfigStore::load` 的优先级：`OWUI_BIND_HOST/PORT` > DSH 行 override > 控制文件原始
  `host`/`port` > 默认值（`127.0.0.1:8000`）。`baseUrl`/`enabled`/`retentionDays`/`apiKey`
  同理：行里的非默认值优先，`lockedFields` 让面板把这些字段显示为锁定。
- `patch_config()` 拒绝被锁字段的修改；`host`/`port` 没有 `ConfigPatch` 字段（它们是
  进程级的，只能走 DSH 行）。
- `save_control()` **保留旧控制文件里的未知键**（`host`、`port` 等），并删掉已迁移的
  `autoStart`（新字段是 `enabled`）。这一点有单测。
- `profile.rs` 只动 profile patch 中 `chat2api` provider 的 `models:` 块：
  `find_chat2api_range()` 先由 `baseURL`（本机）/ provider key 定位，再替换；
  **models 行本身要保留**（`insertion: idx + 1`，丢了 `models:` 头会让下一次变成越改越乱）。
  `patch_profile()` 必须幂等（第二次 `changed=false`），有测试。
- `sync_profile_auth()` 把 provider `headers.Authorization` 更新为
  `Bearer <inbound apiKey>`。空 key 时不动。
- `usage.rs` 首次打开旧库时 `migrate_legacy_schema()`：
  - 给 `usage` 补 `cache_reported`/`ttft_ms`/`reasoning_tokens`/`reasoning_reported`
    （旧行是 0/未测量，绝不回填伪造值）；
  - `effort_probe.err` → `error` 原地改名（`ALTER TABLE ... RENAME COLUMN`），
    保留已有行；
  - 旧库的 `error` 列是 `NOT NULL DEFAULT ''`，所以新代码插入 error 时必须写 `""`
    而不是 NULL（`save_probe` / `usage.record` 都已这样做），读时把空串归一成 None。
  - 旧 `effort_probe.levels=''` 且 support=1 代表“只测过 high，档位未知”，
    `row_to_probe` 必须返回 `levels: None` 而不是 `Some([])`。
- `usage_daily` 表仍被写入但**不再被读取**（`report()` 直接 `GROUP BY strftime(...)`
  查 `usage`）；旧库的 `usage_meta` 也是原样留着。改这里要注意旧数据兼容。
- retention 只在每 100 次 insert 后裁剪（旧行为一致），`retention_days <= 0` 表示不删。

## 改代码时的坑（血泪教训）

- **PowerShell 自动变量绝不能拿来当路径变量**：`$home`、`$host`、`$pid`、`$profile`、
  `$input`、`$args` 等都是只读自动变量，赋值会失败并**保持原值**。曾有人写
  `$home = Join-Path ...` 后执行 `Remove-Item -Recurse -Force $home`，结果 `$home`
  仍是 `C:\Users\Wecury`，清空了整个用户目录。删文件/目录一律用 `-LiteralPath`，
  删除前打印解析后的绝对路径并核对；变量名用 `$scratch`/`$workDir` 这类安全名字。
- 这个工作区曾被 DSH 的 Windows sandbox 标成 Low integrity（`Mandatory Label\Low`）。
  Windows 上低完整性目录里的 `.exe` 也会以低完整性运行，于是读不了/写不了
  `C:\Users\Wecury\.dsh`（SQLite 报 “unable to open database file”、写 runtime 报
  拒绝访问）。用 `icacls <workspace> /setintegritylevel (OI)(CI)M` 把标签恢复成
  Medium 后，Rust 服务才能从工作树里运行时正常读写 DSH_HOME。这跟 ACL 的
  `S-1-4-*` allow ACE / `Everyone DENY DC` 是两回事，别删那些。
- `dist/` 是发布物，必须与 `lib/` 的 host 改动一起重建；`rust/target/` 已进 `.gitignore`。
- 改 Rust 代码后要 `npm run build`（至少 `--only server`）才会更新 `dist/bin`；
  `npm test` 里的 host 测试会启动 `dist/bin` 的真二进制，不是 `rust/target` 里的 debug 版。
- `wasm-bindgen` CLI 版本必须与 `Cargo.lock` 的 `wasm-bindgen` 一致（0.2.130），
  否则生成 JS 会拒绝加载 wasm。
- 构建脚本的 `buildEnv()` 在 Windows GNU 上给 `RUSTFLAGS` 追加
  `-C link-self-contained=yes`，并把 `TMP`/`TEMP` 指到仓库内（`rust/target/tmp`）。
  只设 `rust/.cargo/config.toml` 的 target rustflags 不够：`--target wasm32...`
  时宿主端 build-script 二进制拿不到它，会在 `std::thread::current` 里
  STATUS_ACCESS_VIOLATION。不要改成设 `LIBRARY_PATH`（同样会让这些二进制崩）。

## 测试

- `npm test` — Node 单测（`test/*.test.js`）：
  - `client.test.js`：`client.js` 只把 react 当外依赖；右侧栏 tab 与 iframe URL；
  - `host.test.js`：在临时 DSH_HOME 上真的 spawn `dist/bin/.../owui-server`，经宿主代理
    打真实 HTTP：status、config PUT/clear apiKey、UI 路由、跨站 403、清理 runtime 文件；
  - `http-guard.test.js`：宿主门禁全部判定；
  - `rows.test.js`：默认值、volatile accessor、仅发送改过的值、`bindChanged` 默认值比较；
  - `package.test.js`：发布元数据不含 Python。
- `cargo test --manifest-path rust/Cargo.toml --workspace --all-targets` — Rust 39 个单测。
- `node scripts/check-pack.mjs` — tarball 的精确文件集合，漏文件或多带私密文件都会失败。

`npm test` 前需要 `dist/bin/.../owui-server` 存在（否则 host test skip），所以 CI 和本地
都先 `npm run build`。
