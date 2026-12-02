# dsh-owui-chat2api 对标审计与改进计划

日期：2026-12-01 · 版本基线：v0.10.3（commit b38f9bc）
对照对象：

| 代号 | 仓库 | 形态 | 定位 |
|---|---|---|---|
| **本仓** | `Wecury/dsh-owui-chat2api` | DSH 插件（Node host + 浏览器 client）+ 内置 Python 反代 | 把 Open WebUI 接进 DSH，并在 DSH 里给一个控制台 |
| **A** | `Sozbo-Tang/openwebui-console` | PySide6 桌面应用（macOS），内嵌 HTTP 服务 | 上游作者自己的完整控制台：多协议网关 + 计费 + 密钥 |
| **B** | `dacintliaoyuan/Chat2API-GatewayConsole` | Rust 网关 + TS 前端（一套代码两个角色） | 生产化衍生物：进程监督、运维、审计口径 |

---

## 一、结论先行

1. **功能宽度上我们不是最弱的一方**：推理档位探测（`EFFORT_PROBE_LEVELS` + 只声明后端真正接受的档位）是我们独有且比 A 更正确的设计；一键依赖安装、Stop 的进程树核实、用量库也是 A/B 都没有的 DSH 侧能力。
2. **但三个方向都有明确欠账**：
   - 对 A：缺 **按请求明细 / 趋势图 / 首字延迟 / 密钥与配额 / 连接指南 / CSV 导出 / 多协议前端**；
   - 对 B：缺 **"未知 ≠ 0" 的诚实口径**、**失败可诊断性**、**可被机器验证的验收门**；
   - 对 DSH 官方最佳实践：**6 项硬性不合规**（无 Config、无 locale、无 icon、DOM 写到 body、嗅探别的插件 DOM、样式表在组件外注入），其中一项是**真实安全漏洞**。
3. **有一个必须先修的 P0**：host 侧 10 个 `/api/*` 路由**没有同源校验**，任意网页可跨站 POST 改配置/起停进程（已实测，见 §5.1）。这条链可以把 Open WebUI 的 bearer token 引到攻击者域名，或让插件执行任意 `chat2api.py`。

---

## 二、能力矩阵

图例：● 有且完善 · ◐ 有但弱/半成品 · ○ 无

### 2.1 代理与协议（后端）

| 能力 | 本仓 | A | B | 说明 |
|---|---|---|---|---|
| OpenAI `/v1/chat/completions` | ● | ● | ● | 三家都有 |
| Anthropic `/v1/messages` | ○ | ● | ● | A：`plugins/anthropic_messages.py`（17 KB，完整 message_start/delta/stop 序列）；B：`/v1/messages` 路由 |
| Responses API `/v1/responses` | ○ | ● | ● | A：`plugins/responses_api.py`（23 KB，`previous_response_id` LRU 256） |
| `/v1/embeddings` | ○ | ○ | ● | B 有 |
| IR + 中间件管线 | ○ | ● | ◐ | A：`ir.py:17-23` 事件模型 + `engine.py:77-110` 阶段化（pre_parse→parse→post_parse→after）；本仓是 `if path ==` 分支 |
| 首字节前重试 | ○ | ● | ◐ | A：`engine.py:163-165`，`client_started` 之前最多 3 次；本仓只在 401 时重认证一次 |
| SSE 懒发头（失败可退化为 JSON 错误） | ○ | ● | — | A：`engine.py:196-199`；本仓 `chat2api/chat2api.py:793-798` 先发 200 头再读流 |
| 中途断流的诚实处理 | ○ | ◐ | ◐ | 本仓 `:828-864` 在 `finally` 里**补一个 finish_reason=stop 的假收尾**——断流看起来像正常结束 |
| 请求体超限的明确报错 | ○ | — | — | 本仓 `_read_body`（`:614-623`）超 8 MB 返回 `{}` → 报 "missing the messages field"（误导） |
| 虚拟模型编码推理档位 | ● | ● | ● | 本仓 `EFFORT_LEVELS` + `resolve_effort` |
| **档位探测（只声明真被接受的）** | ● | ○ | ○ | **我们领先**：`EFFORT_PROBE_LEVELS` + `effort_probe` 表；A 只做固定 5 档映射 |
| 上游可达性/凭证失效状态机 | ◐ | ● | ● | A 有 `bad_creds` / `backend_down` 状态复位；本仓只有 `status_snapshot` 计数 |
| 用量落库 | ● | ● | ● | 本仓 `usage` 表；A `requests` + `usage_daily`；B JSONL 账本 |
| 日聚合预计算 + 启动对账 | ○ | ● | ◐ | A：`governance.py:15-44` `record_daily` 读-加-写 + `rebuild_daily` 全量重建；本仓每次 `SUM()` 扫全表 |
| 首字延迟 / 解码速度 | ○ | ● | ● | A：`metrics.py:22-29` `ttft_ms/decode_ms/tokens_per_sec` + P50 分缓存命中；B：`ledger.rs:333-359` `first_token_ms`；**本仓 schema 里没有这个字段** |
| reasoning tokens 单列 | ○ | ● | ● | 本仓并入 `out_tokens`，无法展示 |
| 按 key / 多账号 / 配额 | ○ | ● | ● | A：`plugins/quota.py` 日/月限额 429；B：`keys` 表 + 并发上限 + 行版本 |
| 汇率 + 参考价一键恢复 | ○ | ● | ○ | A：`core.py:548-592` `calc_cost`，含缓存价、effort 乘数、`cost_known` 标志 |
| 用量 CSV 导出 | ○ | ● | ◐ | A：`ui.py:724-740`（路径白名单 + utf-8-sig） |

### 2.2 前端 / 交互

| 能力 | 本仓 | A | B | 说明 |
|---|---|---|---|---|
| 状态总览卡 | ● | ● | ● | 本仓「状态 / 就绪 / 用量」三段，密度不错 |
| 今日/昨日/本月/累计 | ● | ● | ● | |
| 按模型排行 + 份额条 | ● | ● | ● | 本仓 top 6 + "其他 N" 折叠（`panel.js:828-900`） |
| 趋势图 | ○ | ● | ● | **后端已经返回 `daily` 序列，前端完全没用**（`panel.js:831` 只读 `per_model`） |
| 按请求明细表 | ○ | ● | ● | 后端 `/v1/usage?range=recent` 已实现（`chat2api.py:655-668`），前端从不调用 |
| 自定义时间范围 | ○ | ● | ● | 本仓只有 4 个固定 range（`panel.js:906`） |
| 首字延迟 P50 表 | ○ | ● | ● | 见 §2.1 |
| 模型管理（启用/禁用/上下文/档位） | ○ | ● | ● | 本仓只有「一键同步」写 settings，无模型列表 |
| 行内价格编辑（按模型） | ● | ● | ◐ | 本仓价格表 + 缓存单独计价，这点够用 |
| API 密钥签发/吊销/额度条 | ○ | ● | ● | A：`ui.py:416-565`；B：`cloud/pages/keys.ts` |
| 连接指南（三要素 + 客户端片段 + 错误对照） | ○ | ● | ● | A：`ui.py:569-720`；我们只有 README |
| 日志 | ◐ | ○ | ● | 本仓只有 25 行尾（`LOG_MAX`），A 根本不落盘，B 有分类/轮转/级别过滤 |
| 空/未知/过期三态 | ◐ | ○ | ● | 本仓有 `usageOffline` 与 `cacheNote`，但没有「读数已过期」「账本不可读」这一层 |
| 键盘可达 / ARIA | ◐ | ◐ | ● | 本仓 `panel.js` 只有 1 处 `aria-`；B 有 161 处 + roving tabindex |
| 移动端 / 窄宽适配 | ◐ | ○ | ● | 本仓有 `.ow-embedded`，无断点 |

### 2.3 DSH 插件规范（官方 checklist）

| 项 | 状态 | 证据 |
|---|---|---|
| `export const Config`（可校验、可在插件页编辑） | ○ **缺** | `lib/index.js:289` 只导出 `{name, inject, apply}`；`cordis_inspect_query Config.listConfigs` 对该插件返回 `status: "absent"` |
| `locale/*.json` 带 `meta.title` / `meta.description` | ○ **缺** | 仓库无 `locale/` 目录；插件页标题/描述回落到 `package.json` |
| `icon`（36×36 SVG，≤256 KiB） | ○ **缺** | 无 `icon.svg`，无 `exports["./icon"]`，无顶层 `icon` 字段 |
| `docs/DETAIL.md` + `preview.svg`（可选） | ○ 缺 | 无 `docs/`（本文件是第一个） |
| 页面用 slot 里的 React 组件 | ◐ | `lib/client-entry.cjs` 把 vanilla 引擎挂进 React 容器（`OwuiPanelBody`）；真正的 DOM 仍由 `panel.js` 手写，但已只在宿主给的容器里 |
| 不写组件外 DOM / 不 append 到 body | ✔ | 2026-12-03 起 overlay 整套删除：`panel.js` 不再建悬浮球/面板、不碰 `document.body`；`lib/index.js` 的 `tapIndex` 只注入 `panel.css` 与 `panel-i18n.js`。唯一例外是 `client-entry.cjs` 往 `document.head` 补 `<link>`（样式注入，不是内容） |
| 不读别的插件的 DOM | ✔ | `findShell()`/`querySelector('[class*="scrollBody"]')` 已删除；挂载点是 slot 容器 |
| 只用主题 token | ✔ | `panel.css` 不再有 `.ow-dark/.ow-light` 作用域；`--ow-amb`/`--ow-info`/开关三色都改由 `--dsw-alias-*` 派生；`test/panel-css.test.js` 强制 token 名存在于 `test/fixtures/theme-tokens.txt` 且禁止裸色值 |
| 文案走 `ctx.locale` | ✔ | `lib/client-entry.cjs` 注册命名空间并 `bind`，`panel.js` 用宿主 translator，`locale/change` 触发重绘；面板自带 `FALLBACK` 只服务预览 harness（行内切换按钮在宿主下隐藏） |
| 配置经 `configEditor.edit` 持久化 | ○ | 自建 `<DSH_HOME>/dsh-owui-chat2api-control.json` |
| 密钥经 `ctx.credentials.modifyRecord` | ○ | 自建 `<DSH_HOME>/dsh-owui-chat2api-token.json` |
| 不直接改写 profile 配置 | ◐ | 2026-12-02 起 `settings-io.js` 会解析"当前生效的文档"：settings.yaml 不存在时直接改写当前 profile 的 `cordis.patch.yml`（带备份与写后校验），因为 DSH NEXT 不再回读 settings.yaml（见 §5.3） |

---

## 三、对 A（openwebui-console）的具体差距

1. **协议层少一层抽象**。A 用 IR + 中间件把「入口协议 × 上游协议」解耦（`ir.py` + `registry.py:114-141`），新增协议是写一个 adapter；我们是 `do_GET`/`do_POST` 里的 `if` 分支（`chat2api/chat2api.py:634-698`）。这直接导致我们无法支持 `/v1/messages`、`/v1/responses`，而 Codex CLI、Claude Code 这类客户端正好需要它们。
2. **计费口径更粗**。A 的 `calc_cost` 分：输入 / 缓存输入 / 输出 / 推理输出（单独价）/ effort 乘数，并用 `cost_known` 而不是假 0 表示未知；我们只有 in/out/cached 三档，且 reasoning 混进 out。
3. **性能指标缺失**。没有 `ttft_ms`，就没有「首字延迟 P50」——这是用户判断"这个模型今天是不是变慢"的唯一硬指标。B 也做了（`first_token_ms`）。
4. **用量读路径是 O(n)**。A 预聚合 `usage_daily` 并支持启动全量重建对账；我们每次 8 s 轮询都对全表 `SUM()`（`owui_usage.py:251-290`），今天 3.2 MB / 233 行无感，一年后是另一回事。
5. **没有按请求可追溯**。A 有 `requests` 明细 + CSV；B 有 JSONL 账本 + 可关联日志。我们只有聚合，出问题时无法回答"刚才那次 502 是哪个模型、什么错误"。
6. **没有密钥/配额层**。这是 A 的"分发给别人用"能力；如果我们只服务自己，可以不做，但**至少要能限流/限额**，否则一次死循环调用就能把上游额度打光。

## 四、对 B（GatewayConsole）的具体差距

B 的功能我们大半不需要（Rust 双控制台、VNC、Slint、进程看门狗），但它有 4 条**方法论**值得直接抄，成本极低：

1. **未知 ≠ 0**。B 宁可写「账本未读取/不可读（原因）」也不画 0 曲线（`cloud/pages/usage.ts:245-248`、`console/src/local_stats.rs` `MISSING_LEDGER_NOTE`）。我们现在 `usage` 拿不到时把卡片整个藏起来（`panel.js:779`），用户看到的是"没有用量"而不是"用量读不到"。
2. **过期是一等状态**。B：`share-readiness.ts:225` 超过两轮就降级、绝不叫"正常"；我们 3 s 轮询失败时保留旧值但**不标记陈旧**。
3. **禁用按钮必须显示原因**。B：`um-block-reason` 就贴在控件旁边（`overview.ts:88-108`）。我们的「启动/停止」只是 `disabled`，用户不知道为什么点不了。
4. **可被机器验证的验收门**。B 的 Playwright 断言名字就是产品规则（`"a stale status read is not a current green UM service/auth"`）。我们 54 个 node 测试全是纯函数（settings-patch/prices/process-kill/i18n），**没有一条测试覆盖路由、面板、Python 代理**。

## 五、实测发现（含复现）

### 5.1 P0：host 路由无同源校验，可跨站改配置 / 起停进程

`lib/index.js` 的 10 个 `/api/*` 处理器只校验 method（`lib/index.js:104-227`），不校验 `Origin`/`Referer`，也不要求任何 token；`sendJson`（`lib/index.js:37-41`）不带任何鉴权。

实测（无需登录 token）：

```
GET  http://127.0.0.1:57685/dsh-owui-chat2api/api/status   → 200，返回 baseUrl/端口/pid
POST http://127.0.0.1:57685/dsh-owui-chat2api/api/config
     Origin: http://evil.example
     Content-Type: text/plain
     {"chat2apiDir":"","baseUrl":"https://chat.genai.um.edu.mo",...}
     → 200，配置被写入
```

危害链（都可只用一条跨站 `fetch` + `text/plain` 简单请求完成，不触发预检）：

1. **凭证外泄**：先把 `baseUrl` 改成攻击者域名 → 触发任意一次代理请求 → `chat2api/chat2api.py:424` 用 `Authorization: Bearer <Open WebUI token>` 打到攻击者服务器。
2. **本地代码执行**：`chat2apiDir` 直接决定要执行的脚本路径（`lib/config.js` `dirInfo`），把它指向任意可写目录 + `POST /api/start` → 执行攻击者的 `chat2api.py`。
3. **拒绝服务**：`POST /api/stop` 随时掐断当前对话（DSH 本身就走这个代理）。

### 5.2 P1：断流被伪装成正常结束

`chat2api/chat2api.py:793-798` 在读到上游第一行之前就发出 200 + `text/event-stream` 头；`:828-864` 的 `finally` 在没见到 `[DONE]` 时**补一个 `finish_reason: "stop"` 的假收尾**。结果是：上游超时/断连时，客户端看到的是"正常说完"，用量行也记成 `status=200`（只有 `error: "no-usage-in-stream"` 这一条弱信号）。A 的做法相反：首字节前不承诺任何东西，可以退化成 JSON 错误（`engine.py:196-199`）。

### 5.3 P1：模型同步曾依赖一条"已废弃"的导入通道（2026-12-02 已修）

原实现：`lib/effort-scan.js:117` 把结果写进 `~/.dsh/settings.yaml`，靠的是 DSH 启动时的 `dsh-settings` 迁移逻辑（`@deepseek-ai/dsh-settings` `lib/index.js:343-368` `importLegacyDocument()`：把 `settings.yaml` **改名**成 `settings.yaml.imported` 再逐段 `update()`）。

- 现状证据：`~/.dsh/` 下有 `settings.yaml.imported`（1767 B，10-28）和 5 个 `settings.yaml.bak-reasoning-*`，**没有** `settings.yaml`。
- 实际后果（2026-12-02 用户报告）：面板读不到 provider，报 `no provider in settings points at http://127.0.0.1:8000/v1`，已声明模型全部显示"未声明"；模型同步写进 settings.yaml 后也没有任何东西回读。
- 已实施的修法：`lib/settings-io.js:settingsPath()` 解析当前生效文档——settings.yaml 存在则用它，否则用当前 profile 的 `profiles/<name>/cordis.patch.yml`，两者都没有才退回 settings.yaml。读写都走这份文档，备份与写后校验照旧（备份按被改文件名，最多 4 份）；只接受 `DSH_HOME` 之下的 profile，测试不会误写真机配置。
- 仍未做：`ctx.get('configEditor').edit(entry, current => ...)` 的官方通道（`configuration.md` 要求），以及让用户能在 DSH 设置页直接改。

### 5.4 P2：`daily` 与 `recent` 已经在后端算好，前端一个都没用

- `owui_usage.py:280-289` 返回 `daily` 序列（按本地日聚合 calls/in/out/cached）；`panel.js:831` 只读 `per_model` → **趋势图零成本可加**。
- `usage_query` 支持 `range_kind="recent"`（`owui_usage.py:204`，明细查询在 `owui_usage.py:243-250`，`LIMIT` 上限 1000），`chat2api.py:655-668` 已路由 → **按请求明细表零后端改动**。
- 同理 `/v1/stats`、`/v1/status`、`/dashboard` 三个端点面板完全没调用（`chat2api.py:670-687`）；`chat2api/dashboard.html` 是第三套 UI（和 panel 视觉不一致），属于重复维护。

### 5.5 P2：仓库卫生

- 根目录躺着 7 个历史产物：`dsh-owui-chat2api-{0.7.1,0.8.0,0.9.0,0.10.0,0.10.1,0.10.2,0.10.3}.tgz`。
- README 仍固定 `#v0.10.2`（`README.md:60,64,79,80,83,84,140,143`），而 `package.json` 是 0.10.3。
- `.github/workflows/ci.yml` 24 行：只有 ubuntu + `npm test` + `py_compile`；无 lint、无 Windows/macOS 矩阵、无打包文件清单校验、无 Python 测试。
- `test/` 54 条全是纯函数；`lib/index.js` 路由、`lib/panel.js`、`chat2api/*.py` 零覆盖。

---

## 六、改进计划

### P0 — 安全与正确性（建议本周）

| # | 事项 | 落点 | 验收 |
|---|---|---|---|
| 1 | 所有 `/api/*` 增加同源校验：`Origin`/`Referer` 必须是 `webServer.getOrigin()`；无 Origin 的非 GET 请求要求 `X-Requested-With: dsh-owui` 自定义头（强制预检） | `lib/index.js` 新增 `guard(req)`，10 个处理器统一调用 | 带 `Origin: http://evil.example` 的 POST 返回 403；本插件面板功能不变 |
| 2 | `chat2apiDir` 收紧：只接受「包内自带」或「用户显式确认过的绝对路径」，路径记入配置时存 hash，启动前比对；不在白名单直接拒绝并给提示 | `lib/config.js` + `lib/proxy-process.js` | 指向临时目录的 `chat2apiDir` 无法启动 |
| 3 | SSE 诚实化：等到上游**第一行**再发 200 头；`client_started` 之前允许 ≤3 次重试；中途断流时发一帧 `data: {"error":{...}}` 并记 `status=0`，不再补假 `finish_reason` | `chat2api/chat2api.py:780-864` | 人为 kill 上游时客户端收到明确错误帧；用量行 `status != 200` |
| 4 | `_read_body` 超限/非法 JSON 返回 413/400 明确消息 | `chat2api/chat2api.py:614-623` | 超限请求得到 `413 body too large` |
| 5 | 清理 7 个 tgz、README 版本对齐、CI 加 Windows 矩阵 + `npm pack --dry-run` 文件清单校验 | 仓库根 / `.github/workflows/ci.yml` | CI 绿，`npm pack` 清单含 `lib client.js chat2api cordis.patch.yml locale icon.svg` |

### P1 — DSH 规范对齐（建议 1 周）

| # | 事项 | 落点 | 验收 |
|---|---|---|---|
| 6 | 导出 `Config`（`baseUrl/host/port/autoStart/chat2apiDir/retentionDays/currency`），首次启动把老 JSON 迁移进来 | `lib/index.js` + `@deepseek-ai/schemastery` | 插件页出现可编辑表单；`Config.listConfigs` 不再 `absent` |
| 7 | 配置读写改走 `ctx.fiber.entry` + `configEditor.edit`；`token.json` 改走 `ctx.credentials.modifyRecord` | 新增 `lib/config-store.js` 适配层 | 改端口后 `cordis.patch.yml` 里出现该行 override。**（2026-12-03 完成配置一半：`setConfigSeam` 探测 `ctx.get('configEditor')`，有就 `editor.edit` 写 row、无则退回 control.json；`token.json` 仍由 python 登录流程写）** |
| 8 | `locale/{en,zh}.json`（含 `meta.title`/`meta.description`）+ `icon.svg`（36×36）+ `docs/DETAIL.md` + `exports["./locale/*.json"]`、`["./icon"]`、顶层 `icon`、`files[]` 补齐 | 新目录 `locale/`、`docs/`、根 `icon.svg` | 插件页显示自定义标题/描述/图标；`npm pack` 含全部文件（`docs/DETAIL.md` 为可选项，仍未写） |
| 9 | 面板主题收敛：删掉 6 个不存在的 token 名，字面色改 token；`ow-dark/ow-light` 交给宿主（只用 `--dsw-alias-*`，暗色由变量自动切换） | `lib/panel.css` | 亮/暗切换无手工 class 也正确；`Theme.listTokens` 之外的 token 引用为 0。**（2026-12-03 完成：删除全部 `.ow-dark/.ow-light` 作用域，修正失效 token 名，`test/panel-css.test.js` 强制 token 名单并禁裸色）** |
| 10 | 语言改走 `ctx.locale`（注册字典 + `bind`），`localStorage` 仅作记忆 | `lib/client-entry.cjs` + `lib/panel.js` | 切换 DSH 语言时面板跟随。**（2026-12-03 完成：注册 `dsh-owui-chat2api` 命名空间、`bind` 后传入工厂、`locale/change` 重绘；自带 `FALLBACK` 只服务无宿主环境）** |
| 11 | 取消 overlay 的 `document.body` 挂载与 `scrollBody` 嗅探：web 端也用 slot（或 `shell.overlay`），pill 若保留则改为宿主提供的入口 | `lib/index.js:236-273`、`lib/panel.js:210-300` | 页面 DOM 里不再有插件往 body 追加的节点。**（2026-12-03 完成：overlay 整套删除，`tapIndex` 只注入 CSS 与字典，`test/panel-mount.test.js` 锁定）** |

### P2 — 功能补齐（建议 2 周）

| # | 事项 | 依赖 | 价值 |
|---|---|---|---|
| 12 | **趋势图**：直接消费 `/v1/usage` 的 `daily` | 无（后端已就绪） | 半天工作量，最高性价比 |
| 13 | **按请求明细表**：`range=recent&limit=`，带模型/状态/耗时/错误列 + 筛选 | 无（后端已就绪） | 可回答"刚才那次失败是什么" |
| 14 | **首字延迟**：`usage` 表加 `ttft_ms`、`first_token_at`，流式首帧打点；面板加 P50 表（按模型，分缓存命中/未命中） | 需改 schema + 迁移 | 唯一的性能可观测指标 |
| 15 | **模型管理页**：模型列表（上下文/可用档位/今日调用/今日费用）+ 每模型价格行内编辑 + 启用禁用 | 需 `/v1/models` 接入 | 替代现在"只能一键同步"的黑盒 |
| 16 | **连接指南页**：三要素 + ZCode/Cherry Studio/Codex CLI 片段 + 401/502/501/连接拒绝对照表 | 无 | 新用户第一次配置的成功率 |
| 17 | **诚实三态**：`unknown` / `stale` / `error` 三种状态显式渲染（"读不到"、"读数已过期 Ns"、"账本不可读"）；禁用按钮旁显示原因 | 无 | 直接抄 B 的 4 条方法论 |
| 18 | **CSV 导出** + 自定义时间范围 | 13 | 报销/对账 |
| 19 | **日聚合表** `usage_daily` + 启动 `rebuild` 对账 | 无 | 累计查询从 O(n) 变 O(1) |
| 20 | 保留策略 UI（`retentionDays` 进 Config，默认 90） | 6 | 库不再无限增长 |

### P3 — 协议与工程（按需）

| # | 事项 | 说明 |
|---|---|---|
| 21 | IR + 中间件重构，接 `/v1/messages`、`/v1/responses` | 抄 A 的 `ir.py` 事件模型；Codex CLI / Claude Code 需要 |
| 22 | 密钥与配额（可选） | 若要分发给别人用；否则至少做单 key 限额。**（密钥已做，配额未做）** |
| 23 | Python 线级测试夹具（假 chunked 上游 + 端口 0 起真服务） | 抄 A 的 `tests/conftest.py:20-136`，覆盖 SSE 分帧/重试/计费 |
| 24 | 路由与面板测试（`node --test` + happy-dom） | 覆盖 §5.1 的 403、§5.2 的错误帧 |
| 25 | 删 `chat2api/dashboard.html`，或保留但声明"非 DSH 场景" | 避免第三套 UI |

**完成情况（2026-12）**：#21 → `chat2api/owui_ir.py` + `chat2api.py` 三方言共用一条
流式路径（P1 `f1c851f`）；#23 → `test/python/test_proxy_http.py` 的 `FakeUpstream` +
端口 0 真服务；#24 → `test/*.test.js` 现有 19 个文件含 `routes.test.js` 与
`http-guard.test.js`；#25 → 保留并加了说明与两处修复（`8473678`）；#22 → 不止做了密钥，
还发现并修掉了比计划描述严重得多的问题：代理对**每个响应**都发
`Access-Control-Allow-Origin: *` 且不做任何入站校验，实测陌生网页可读走 31,938 条用量
记录并用掉配额。现在来源、密钥、写标记三道判定在 `chat2api/owui_guard.py` 里，见
DEVELOPMENT.md 的「代理自己的入站门禁」一节。**配额仍未做**（单 key 限额不在本轮范围）。

**P3 回归（2026-12-02 修复）**：最初版本的写标记对**所有**非 GET 请求生效，连不带任何
浏览器头的 DSH provider 也被要求带 `X-Requested-With: chat2api`，每个
`POST /v1/chat/completions` 都被 403（`writes require X-Requested-With: chat2api`），
上层把它显示成"API 密钥无效"。修法是把标记条件收窄为"带浏览器来源
（`Origin`/`Referer`/`Sec-Fetch-*`）的写请求"：跨站表单必带 `Origin`，来源门禁照样拦；
而 README 承诺可用的 `curl`/脚本/插件本来就没有这些头，浏览器专属头对它们没有额外防护。
回归测试见 `test/python/test_guard.py`（浏览器来源拒绝/放行、Referer 单独出现、
非浏览器无需标记）与 `test/python/test_proxy_http.py`（真实 HTTP 下的普通客户端 POST）。

**P3 回归二（2026-12-02 晚）**：上面那次修复还不够——DSH NEXT 的宿主进程内嵌浏览器引擎，
请求带 `Sec-Fetch-Site`/`Sec-Fetch-Mode` 但**没有** `Origin`/`Referer`，旧判据仍把它
当成"浏览器写请求"，于是继续 403。连锁后果更糟：403 是在读 body **之前**写出的，body
留在 socket 里，下一个 keep-alive 请求从 JSON 中间开始解析，服务器回 `400 Bad request
syntax`，SDK 报 400，真正的"被拒绝"反而看不见了。修法：

- `from_a_browser()` 只看 `Origin`/`Referer`。页面发起的跨站写请求必带 `Origin`，
  所以标记要防的旁路表单仍然被拦；`Sec-Fetch-*` 不再作为"这是页面"的证据。
- `_discard_body()`：拒绝写请求时先按 `Content-Length` 有界读掉 body，读不了（超限/
  断连）就 `close_connection` 并在响应里写 `Connection: close`；413 同样主动关连接。
- 拒绝时记一行 `refused <method> <path>: <reason> (origin=… referer=… fetch=…)`，
  不再需要从"密钥无效"这种上层误报里反推。
- 回归：`test_guard.py` 的 `test_fetch_metadata_alone_is_not_browser_provenance` 与
  `test_a_refused_write_leaves_the_connection_usable`（同一 socket 上 403 后紧跟 200，
  且不出现 `400 Bad request syntax`）。

**P3 补丁（2026-12-02）**：

- **DNS rebinding**：`_own_origins()` 原先把 `Host` 头推导出的 origin 并进白名单，
  任意攻击者域名访问 `127.0.0.1:8000` 时会被当成"自己"，来源门禁形同虚设；且结果按
  server 缓存，首个请求的 Host 会污染整台进程。现在 `origins_for_request(host, port)`
  只认绑定地址与显式 `own_origins`，`Host` 头不再作为证据（`origins_for_host_header`、
  `host_key` 已删除）。代价是"用另一个域名反代到本机"默认被拒——这是安全默认，
  真要反代就用 `--own-origin` 显式声明。回归见 `test_guard.py` 的
  `test_the_origin_set_ignores_dns_rebinding` 与
  `test_a_rebound_host_cannot_open_the_gate`。
- **面板信息架构**：原先把 status/diag/usage/models/guide/config/log 七块竖着堆在
  468px 侧栏里，整页 2296px，找"模型"要先滚过接入和配置。现在改成**总览 + 子页**：
  总览只放状态、今日四个数字和五扇门（用量/模型/接入/配置/日志），每扇门是一整块
  可点区域；子页顶部只有返回键和标题。模型页把同步按钮放到表格旁边、表格从五列
  网格改成"名称 + 操作 / 标签行"，接入页的三种片段改成 tab 切换、端点表折叠，配置
  页去掉与模型无关的同步按钮。同一份 mock 数据下：总览 377px（首屏可见全部入口）、
  模型 361px、接入 431px、用量 375px、配置 628px、日志 96px；改版前整页 2296px，
  其中接入 906px、配置 721px。


---

### 计划表状态（2026-12-03 核对，P1 收尾后更新）

25 项里 23 项完成、2 项部分完成、0 项未做（`docs/DETAIL.md` 是 P1-8 的可选项）：

| 状态 | 条目 |
|---|---|
| 完成 | P0 全部（1–5）；P1-6、P1-8（`docs/DETAIL.md` 可选，未写）、P1-9（token 收敛 + 删手工暗色）、P1-10（`ctx.locale`）、P1-11（overlay 去 body）；P2 全部（12–20）；P3-21、P3-23、P3-24、P3-25 |
| 部分 | P1-7（配置已走 `configEditor`，Open WebUI 登录 token 仍由 python 写本地文件）、P3-22（密钥已做，配额未做） |
| 未做 | 无。`docs/DETAIL.md` 与 P3-22 的配额是仅剩的可选项 |

> 这份表里**没有 P4**：最初立项只到 P3。

---

## 七、建议的下一步

1. **P3-22 配额**（单 key 限额）——只有在准备分发给别人时才值得做。
2. **`docs/DETAIL.md`**（可选）——插件详情页的可读说明。
3. 多协议（P3-21）已完成；真正的大投入只剩配额与更多客户端兼容性验证。
