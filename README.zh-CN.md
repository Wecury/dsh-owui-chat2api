[English](README.md) | **简体中文**

# dsh-owui-chat2api

把 [Open WebUI](https://github.com/open-webui/open-webui) 里的模型接进 [DSH](https://github.com/anywhere-labs/dsh-desktop)（DSH Desktop 或原版 web 界面）的插件。

它在 DSH 右侧栏提供一个控制面板，并把 Open WebUI 暴露成标准 OpenAI 兼容的 `/v1` API，同时支持 Anthropic Messages 与 OpenAI Responses 两种方言。

1.0 是一次自包含重写：

- 代理是一个 Rust 二进制（`owui-server`），由 DSH 插件宿主启动和看护；
- 控制面板是 Rust → WebAssembly，在 DSH 侧栏里渲染；
- 不需要 Python、pip，也没有运行期 `npm install`。浏览器登录直接使用本机已有的
  Chromium 系浏览器（DevTools 协议，不需要 Playwright）。

```
DSH（或任何 OpenAI 兼容客户端）  ──  /v1/...  ──▶  owui-server（Rust）
                                                     │
                                                     ▼
                                                 你的 Open WebUI
```

## 功能

- **三个入口，一套规则**：`/v1/chat/completions`（OpenAI Chat Completions）、
  `/v1/messages`（Anthropic Messages）、`/v1/responses`（OpenAI Responses）共用同一套
  请求 IR 与流式渲染器；另有 `GET /v1/models`。
- **诚实的流**：上游产生第一批字节之后才发送响应头，所以此前的失败仍然是正常的
  502 JSON 错误；中途断流以该方言自己的错误事件结束（`error` / `response.failed`），
  绝不伪造 `finish_reason`；上游给了真正的 `finish_reason` 而只缺 `[DONE]` 时会礼貌收尾。
- **真实的用量记账**：SQLite 历史记录 input/output/cached/reasoning token、实际测量的
  TTFT（只对真正计时的样本求平均）、延迟、状态、估算标记，以及可选的手动价格表。
  首次启动会原地迁移 0.11 Python 代理的数据库，不丢任何历史行。
- **模型页**：区分“后端此刻提供”“DSH 已声明”“探测得到支持的 reasoning 档位”——
  上下文长度只显示后端公开的值；可开关模型、探测档位、一键把模型列表和
  `reasoningEfforts` 同步回 DSH provider。
- **浏览器登录**：在「设置」点「用浏览器登录」，会打开本机的 Chromium 系浏览器窗口
  （Edge / Chrome / Brave / Chromium / Vivaldi / Opera），访问你配置的 Open WebUI 地址，
  使用插件专用 profile。Rust 服务经浏览器的回环 DevTools 端点从 `localStorage` 读取
  Open WebUI 会话 token，用 `/api/models` 验证，有账户 API Key 时自动升级为 API Key，
  保存后关闭窗口。启动时没有可用凭据、或任何上游请求返回 401/403 时，会自动弹出
  登录窗口；专用 profile 保留上游 SSO 会话，之后 token 失效通常无需手动输入即可重登。
- **上游凭据**：Open WebUI API Key、已有的访问 Token、邮箱 + 密码（登录换取 token），
  或上面的浏览器登录。凭据绑定到保存时的 Base URL，不会发给别的主机。
- **有界历史**：`retentionDays` 默认 365，`0` 表示永久保留。
- **设置的唯一去向**：面板写控制文件；DSH「设置 → 插件」里被改成非默认值的字段优先，
  面板会把它显示为锁定。
- **同源门禁**：见下文「入站门禁」。管理 API 是带内部 token 的进程内 API，不对外暴露。
- **自包含界面**：深/浅色、MD3 风格、中英双语、零外部请求；作为右侧栏标签页的 iframe，
  由 DSH 宿主提供同一份 `dist/ui` 文件。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/chat/completions` | OpenAI Chat Completions（流式/非流式） |
| POST | `/v1/messages` | Anthropic Messages（翻译为 Open WebUI 的 chat 端点） |
| POST | `/v1/responses` | OpenAI Responses（同样翻译） |
| GET | `/v1/models` | OpenAI 模型列表（面板里已禁用的模型不会列出） |
| GET | `/health` | 存活检查（ok、版本、enabled、pid） |
| GET | `/ui/` | 控制面板静态文件（DSH 宿主提供同一份 `dist/ui`） |

上游请求发往 `POST {baseUrl}/api/chat/completions`、`GET {baseUrl}/api/models`
以及 Open WebUI 的登录 / API Key 端点。

## 安装

需要带插件 bundle 支持的 DSH。发布包里已经带了对应平台的 Rust 二进制与构建好的
WASM 面板，**不需要安装任何运行期依赖**。

从这棵工作树安装（profile 文件归 plugin manager 管，别手改）：

```powershell
dsh plugin --profile desktop add link:D:/Files/dsh-owui-chat2api
```

或者安装已发布的版本：

```powershell
dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v1.0.0
```

原版 web UI 把 `--profile` 换成 `web`。安装或更新后重启 DSH，然后在右侧栏打开
**OWUI 桥接 / OWUI Bridge** 标签页（也可以从侧栏的 guide 卡片添加）。

DSH「设置 → 插件」里的插件设置行提供 `baseUrl`、`host`、`port`、`enabled`、
`retentionDays` 和 `apiKey`。字段保持默认值时由面板控制；在设置行里改掉它就会“钉住”
（面板显示为锁定）。`host`/`port` 的改动会重启 Rust 服务，其余字段即时生效。

## 运行期数据

所有状态都在 `DSH_HOME`（通常是 `~/.dsh`）里：

| 文件 | 用途 |
| --- | --- |
| `dsh-owui-chat2api-control.json` | base URL、服务开关、保留天数、入站密钥、被禁用的模型 |
| `dsh-owui-chat2api-token.json` | 上游凭据（绑定到其 base URL） |
| `dsh-owui-chat2api-usage.db` | SQLite 调用历史（也存 probe 缓存） |
| `dsh-owui-chat2api-prices.json` | 可选的手动价格表（每百万 token） |
| `dsh-owui-chat2api-runtime.json` | 本进程的临时端点与内部 token，正常退出时删除 |
| `dsh-owui-chat2api-browser-profile/` | 浏览器登录用的 Chromium profile（保留上游 SSO 会话；不会打进发布包） |

前三个文件与 Python 0.11 同名，所以旧安装的历史与凭据会被沿用。首次启动会原地迁移：
把 `effort_probe.err` 改名为 `error`，并补上缺少的 usage 列（默认 0 / “未测量”）。
面板保存设置时会保留控制文件里的 `host`、`port` 等不归面板管的字段。

代码里没有编译进任何上游主机名：浏览器登录窗口打开的是运行期 `baseUrl` 配置里的地址。

## 入站门禁

默认只监听回环地址，但仅靠这一点挡不住任意网页调用它。公开的 `/v1` 端点按以下顺序检查：

1. **来源**：带 `Origin` 或 `Referer` 的请求必须匹配由服务**实际绑定的地址**推导出的
   origin（绝不从 `Host` 头推导——DNS rebinding 页面能控制它）。
   `Sec-Fetch-Site: cross-site` 和 `Origin: null` 一律拒绝。脚本、CLI 和 DSH 宿主不带
   这些浏览器来源头，直接放行。
2. **API Key**：配置了 `apiKey` 时，`/v1` 要求 `Authorization: Bearer <key>`
   （或 `x-api-key`）。留空时允许本地请求，这是有意的回环默认值。
3. **写标记**：非安全方法且带 `Origin`/`Referer` 的请求还必须带
   `X-Requested-With: chat2api`。跨站页面无法在无预检的情况下加这个头，而本服务
   从不授予预检。`Sec-Fetch-*` 单独不算来源证据：内嵌浏览器引擎（DSH 宿主）会带它
   但不是网页。

**如果绑定到回环之外，请先设置 `apiKey`**——来源门禁挡不住非浏览器的局域网客户端。
面板的“连接指南”会明确警告这一点。

## 从源码构建

要求：Node 22+，以及通过 `rustup` 安装的 Rust 工具链。
`rust/rust-toolchain.toml` 固定了工具链（1.100.1）和 `wasm32-unknown-unknown` 目标，
rustup 第一次使用时会自动安装。再装一个版本匹配的 wasm-bindgen CLI：

```powershell
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm ci
npm run build          # client.js + dist/ui (WASM) + dist/bin/<platform>-<arch>/owui-server
```

`npm run build` 分三个阶段，可以用 `--only client|ui|server` 只构建其中一个。
构建脚本在 `~/.cargo/bin` 里找 Cargo 与 `wasm-bindgen`（也可以用环境变量
`CARGO`、`RUSTC`、`WASM_BINDGEN` 指定）。

工具链在 `rust/rust-toolchain.toml` 里固定为 1.100.1（发布件就是用这个版本构建的）。
在 Windows GNU 宿主上，构建脚本还会把 `-C link-self-contained=yes` 加进 `RUSTFLAGS`，
让 WASM 构建时编译的宿主端 build-script 与服务端都链上工具链自带的支撑对象。

## 测试

```powershell
npm test                                   # Node：宿主桥、client bundle、rows、package、门禁
cargo test --manifest-path rust/Cargo.toml --workspace --all-targets
node scripts/check-pack.mjs                # 精确的 tarball 文件清单（先 npm run build）
```

Rust 单测覆盖请求/流渲染（包括断流与提前到达的工具参数）、入站门禁、配置/profile
文本修补、计价与聚合、浏览器登录辅助函数、旧 SQLite 迁移。`test/host.test.js`
会在临时 DSH_HOME 上启动真正的 release 二进制，端到端验证宿主代理、UI 资源与 API 门禁。

## 备注

- 1.0 移除了 Python 代理、`chat2apiDir`、Python 依赖一键安装和 Playwright。
  浏览器登录直接驱动本机已安装的浏览器（下载 0 字节运行期）。只有 Chromium 系浏览器
  支持自动读取 token；如果系统默认浏览器是 Firefox，会退回已安装的 Chromium 系。
  手动 API Key / Token / 邮箱密码登录仍然可用。
- 控制文件里的 `host`/`port` 只在启动时读取；面板不再提供这两个输入框（它们是
  进程级的，改 DSH 插件设置行即可）。
- `LICENSE` 为 MIT。图标与 Rust 依赖的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
