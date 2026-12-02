# Development — 开发指南

## 代码结构

- `lib/index.js` —— **HOST 接线层**：只做 `webServer` 路由注册、`tapIndex`
  面板注入、HTTP 小工具与 autostart/清理；逻辑全部在下面四个模块里。
- `lib/config.js` —— 控制文件配置（`dsh-owui-chat2api-control.json`）与共享
  路径常量（`PACKAGE_ROOT` / `CHAT2API_DIR` / `DSH_HOME`）。
- `lib/diagnostics.js` —— 缓存式 python/依赖探测（唯一探测 python 的地方，
  TTL 20s，过期后台重探）。
- `lib/proxy-process.js` —— `chat2api.py` 子进程生命周期：proxy 启停、登录
  流程与结果记账、进程日志尾部、python 子进程的 env 白名单。
- `lib/effort-scan.js` —— 一键扫描后端模型，把模型 + `reasoningEfforts`
  写入 `~/.dsh/settings.yaml`（自动备份、写后自验证）。档位是**逐个探测**出来的：
  后端对 `reasoning_effort` 的接受与否不是区间（DeepSeek V4.1 收
  low/high/xhigh/max 但拒 medium，Qwen3.8-27B 收 xhigh 却拒 high），声明了
  后端不认的档位，一选就是 HTTP 400。
- `lib/deps-install.js` —— 一键装 python 依赖（`/api/install-deps`）：
  `pip install requests playwright` → `playwright install chromium` →
  `pip install tiktoken`（可选，失败不算失败）。系统 python 自动加 `--user`，
  venv 里不加；PEP 668 的 `externally-managed-environment` 自动改试
  `--break-system-packages`；没有 pip 就直接告诉用户去装 python.org 的版本。
  与 start/login 同一套异步模式：POST 立刻返回，进度经 `/api/status` 的
  `depsInstall` 字段收敛，每条命令输出实时进进程日志。装完自己 `probe(true)`
  重探，诊断卡片当场变 Ready。
- `lib/prices.js` —— 手动价格表（每百万 tokens、单一货币符号），host 在
  `/api/usage` 上叠加逐模型成本；未填价的模型只统计、不计费。
- `lib/panel.js` —— **CLIENT** 半区：注入 DSH 网页壳的 Vanilla JS 面板逻辑
  （车头自包含，不使用 Cordis 客户端模块）；图标为内联 Tabler SVG
  （`ICONS` 表 + `ic()` 助手，零外部请求，stroke 跟随主题色）。结构是
  **总览 + 子页**：`data-sec="home|usage|models|guide|config|log"` 六个 section
  同时只显示一个，总览用 `.ow-tile[data-view]` 当门，子页靠 `data-back` 返回；
  3s 轮询只重渲染当前页（`refreshDynamic`），配置表单仍然只构建一次。
  `preview/panel-harness.html` 用 `__nav/__view/__heights` 等助手对这套导航做肉眼与
  尺寸验证，`data-sec` 名字是 harness 的契约，改名要同步改它。
  组件的视觉规则集中在 `lib/panel.css` 顶部：间距刻度 `--ow-s1..--ow-s6`、
  统一折叠块 `.ow-fold`（`summary` + `.ow-fold-body`，胶囊变体 `.ow-fold-pill`）、
  统一按钮 `.ow-btn` / `.ow-log-btn` 与分段控件 `.ow-tabs`；新增区块要复用这些原语，
  不要再写一套 margin/padding 与箭头。
- `lib/panel-i18n.js` —— **只有 host 消息的中英对照**（`window.__dshOwuiI18n.msg`），host 在
  `panel.js` 之前注入；面板自己的 UI 文案一律以 `panel.js` 里的 `FALLBACK` 为唯一来源
  （曾经两处重复、注入的那份覆盖前者，导致新加的 key 静默失效）。`test/i18n-sync.test.js`
  守住这个分工：served 文件不许再出现 `dict`，且 `panel.js` 里每个 `t('key')` 都要有文案。
- `lib/panel.css` —— 面板样式，由 host 经 `/dsh-owui-chat2api/panel.css`
  提供，`tapIndex` 以 `<link>` 注入（独立文件，浏览器可缓存）。
- `lib/settings-patch.js` —— 文本级 YAML 补丁器：向 `~/.dsh/settings.yaml`
  写入/更新 `reasoningEfforts` 与模型列表（保留注释和顺序，不整文件回写）。
- `chat2api/chat2api.py` —— 内置的 Open WebUI 反代（一个上游项目的快照，见
  THIRD_PARTY_NOTICES.md）。DSH 侧新增的用量统计/估算已抽到同目录
  `owui_usage.py`，内嵌 dashboard 已抽到 `dashboard.html`（运行期读取一次后
  缓存），使本文件保持贴近上游、便于 diff。
- `chat2api/token.json`、`usage.db`、`.chrome-profile/` —— **运行期产物**，
  绝不允许进入提交或发布物。

## 目录布局（仓库 = 安装源）

DSH 0.2 起插件由 **plugin manager** 安装：它把仓库**链接**进 profile（依赖写成
`link:<repo>`），并自己维护 profile 的 `package.json`、`node_modules` 与
`dsh.profile.bundles`。所以下面这棵树**就是**运行时读到的那棵树，没有"安装副本"
这一步（旧流程的 `~/.dsh/plugins/dsh-owui-chat2api-<version>` 拷贝已废弃）：

```
<repo>/
  package.json        name: dsh-owui-chat2api, dsh.bundle.patch -> cordis.patch.yml
  client.js           esbuild 产物：DSH 网页壳加载的 CLIENT 入口（npm run build 生成）
  cordis.patch.yml    把插件行插入 profile 的组合文件
  lib/index.js        HOST：路由 / tapIndex / autostart（接线层）
  lib/config.js       HOST：控制文件配置 + 共享路径
  lib/diagnostics.js  HOST：python/依赖缓存探测
  lib/proxy-process.js  HOST：子进程生命周期 / env 白名单 / 日志尾部 / 登录记账
  lib/process-kill.js   HOST：真正杀掉 chat2api.py（枚举 + 验证 + 兜底端口探测）
  lib/effort-scan.js  HOST：模型与 reasoningEfforts 写入 settings.yaml
  lib/deps-install.js HOST：一键装 python 依赖（pip + playwright chromium）
  lib/prices.js       HOST：手动价格表 + 逐模型成本估算
  lib/panel.js        CLIENT：自包含控制面板（逻辑，内联进 client.js）
  lib/panel-i18n.js   CLIENT：仅 host 消息中英对照（先于 panel.js 注入）
  lib/panel.css       CLIENT：面板样式（/panel.css 提供）
  lib/settings-patch.js   settings.yaml 文本补丁器
  chat2api/           chat2api.py + owui_usage.py + dashboard.html + requirements.txt
  test/ scripts/      仅开发用，不进 npm 发布包（files 白名单 + .npmignore）
```

## 运行期数据放哪

- 配置：`<DSH_HOME>/dsh-owui-chat2api-control.json`（`node_modules` 可只读）。
- 用量库：`<DSH_HOME>/dsh-owui-chat2api-usage.db`——通过环境变量
  `DSH_OWUI_USAGE_DB` 传给 python（独立运行时回退到目录内 `usage.db`）。
- 登录凭据：`<DSH_HOME>/dsh-owui-chat2api-token.json`——通过环境变量
  `DSH_OWUI_TOKEN_FILE` 传给 python（首次运行会把旧版插件目录里的
  `token.json` 迁移过来）。
- 价格表：`<DSH_HOME>/dsh-owui-chat2api-prices.json`——每模型
  `{input, cached, output}` 单价（每百万 tokens）+ 货币符号，面板可直接编辑。

## 用量库里的两张表（`usage` 与 `usage_daily`）

`usage` 一次调用一行，是**唯一真相源**。`usage_daily` 是它按本地日期做的日聚合，
存在的唯一理由是速度：趋势图每次轮询都要问"每天多少 token"，而对 `usage` 做
`GROUP BY date(ts,'unixepoch','localtime')` 在 3.1 万行时要 45–73 ms，日聚合表读
全部 69 天只要 1–7 ms。给 `usage` 加 `day` 列 + 索引救不了：无 `WHERE` 的全天分组
仍然要扫（48 ms），而 `CREATE INDEX ... ON usage(date(ts,...))` 会被 sqlite 直接拒绝
（`non-deterministic use of date() in an index`）——别试。

因为它是**可推导**的，所以它永远是缓存而不是第二真相源：

- 插入时 `_daily_add()` 在**同一个连接**里 upsert 当天那一行，所以调用行与聚合行
  一起提交，崩溃只可能两者都丢。
- 读取时 `_daily_sync()` 比较记录的 `usage_meta.usage_rows` / `tz` 与实时值，
  不一致就 `_daily_rebuild()` 从 `usage` 全量重算。四种漂移都由这一个检查覆盖：
  老版本代理写过行、崩溃卡在行与聚合之间、retention 删了旧行、机器换了时区
  （时区一换，每个历史时间戳属于哪一天全变了）。
- **重建后必须 `conn.commit()`**：读路径的连接关闭时会回滚，不提交就等于每次读都
  重建一遍（实测 31 ms 而不是 0.8 ms，而且别人看文件时聚合表是空的）。
- 分区用**本地日**，因为面板的今天/昨天/本月都是本地日；按 UTC 分桶会画出与上方
  卡片对不上的一天。

想验证它对不对：`test/python/test_daily_rollup.py` 把上面四种漂移逐个造出来，断言
聚合表最终与 `usage` 完全一致。

## settings.yaml 与新版 DSH（重要）

`lib/settings-patch.js` 写的是"当前生效的那份配置文档"，由 `lib/settings-io.js:settingsPath()`
解析，顺序是：

1. `<DSH_HOME>/settings.yaml` 存在就用它（经典布局）；
2. 否则用当前 profile 的 `profiles/<name>/cordis.patch.yml`（DSH NEXT 的真实配置）；
3. 都不存在时退回 `<DSH_HOME>/settings.yaml`，交给 DSH 启动时的导入逻辑。

之所以要解析：**DSH 0.2 起不再直接读 settings.yaml**——启动时它把该文件按 section
**深合并**进当前 profile 的 `cordis.patch.yml`，然后把文件改名成
`settings.yaml.imported`。由此：

- 文件通常**不存在**（已经导入过了），这不是错误。旧实现直接读 settings.yaml，于是
  在 DSH NEXT 上永远报 `no provider in settings points at ...`、把已声明的模型显示成
  "未声明"——读错了文件。现在会读 profile patch，模型声明与 settingsPath 都正确。
- 写入同样落在 profile patch 上，**不再需要重启 DSH 让迁移逻辑合并**；备份与写后
  自验证照旧（备份名取被改文件的名字，例如 `cordis.patch.yml.bak-models-*`，最多留 4 份）。
- 解析只接受当前 `DSH_HOME` 之下的 profile 目录：测试把 DSH_HOME 指到临时目录时，
  绝不会误读/误写真机上的 profile。
- 深合并对**普通对象递归、对数组整体替换**——所以 `models:` 列表是整体替换而不是
  合并，这正是"同步会移除后端已不提供的模型"能生效的原因。
- 反过来，`m365` 等其它 provider 不受影响：我们的文件里没有它们的 section，合并
  时保持原样。
- `reasoningEfforts` 的值只能是**字符串或 null**（`off: null` = 不发这个参数），
  所以映射不出整数档位（后端收 1–100，DSH 侧只能声明命名档位）。

## 路由（同源）

| Method | Path | 用途 |
| ------ | ---- | ---- |
| GET  | `/dsh-owui-chat2api/panel.js` | 面板脚本（经 tapIndex） |
| GET  | `/dsh-owui-chat2api/panel-i18n.js` | host 消息对照表（先于 panel.js 注入） |
| GET  | `/dsh-owui-chat2api/panel.css` | 面板样式（经 tapIndex） |
| GET  | `/dsh-owui-chat2api/api/status` | 配置 + 运行状态 + 诊断 + 最近一次登录结果 + 日志尾部 + 实际使用的 chat2api 目录（`chat2apiDirInfo`） |
| GET/POST | `/dsh-owui-chat2api/api/config` | 读取 / 保存配置（false→true 时自动启动） |
| POST | `/dsh-owui-chat2api/api/start` | 启动 `chat2api.py` |
| POST | `/dsh-owui-chat2api/api/stop` | 停止 `chat2api.py`（**验证进程真的死了**才算成功，见下） |
| POST | `/dsh-owui-chat2api/api/login` | 一次性 Open WebUI 登录 |
| POST | `/dsh-owui-chat2api/api/effort-scan` / `effort-scan-force` | 启动模型扫描（立即返回，结果经 status 轮询 + 面板通知） |
| GET  | `/dsh-owui-chat2api/api/usage?range=` | 同源代理到 `http://<host>:<port>/v1/usage`，host 侧叠加逐模型成本 |
| GET/POST | `/dsh-owui-chat2api/api/prices` | 读取 / 保存手动价格表 |

用量走同源（经 `/api/usage`），所以 HTTPS 与外网访问 DSH 时也没有混合内容 /
CORS 问题。

## 代理自己的入站门禁（`chat2api/owui_guard.py`）

面板的宿主接口有同源校验，**代理本身以前没有**——它给每个响应都发
`Access-Control-Allow-Origin: *`，于是一个陌生网页可以读走整个用量库（实测 3 万多条
记录）并用你的 Open WebUI 配额发请求。现在两层都有门禁，规则在
`chat2api/owui_guard.py` 里，纯函数、无副作用、可纯对象单测。

`check_request()` 的判定顺序**不能改**：

1. **来源**（`check_origin`）：`Sec-Fetch-Site: cross-site` 直接拒；有 `Origin`
   时它必须命中本实例的 origin 集合（`Origin: null` 视为不可用，**拒绝**而不是当成
   缺失——它不指向任何 host，当成缺失就放行）；无 `Origin` 有 `Referer` 时比对
   Referer。两者都没有的请求（`curl`、Node、测试）放行：它们无法被诱导携带用户的
   凭据。
2. **密钥**（`check_auth`）：`api_key` 为空时全放行，这是**有意的默认**——代理是
   本机便利工具，强制密钥会让插件必须生成、存储、轮换一个密钥才能跟它自己启动的
   进程通信。设了密钥就用 `hmac.compare_digest` 常量时间比较。
3. **写标记**：非 GET/HEAD/OPTIONS 且**带浏览器来源**（`Origin`、`Referer` 或
   `Sec-Fetch-*`）的请求必须带 `X-Requested-With: chat2api`。浏览器无法给跨站
   "简单请求"加自定义头，除非通过预检，而预检只授予我们自己的 origin；没有浏览器
   头的请求（`curl`、Node、插件自己的 POST）不加要求——它们本来就能任意设置头部，
   标记挡不住它们，反而会挡死文档里承诺可用的 API 客户端。

**先来源后密钥**：对一个不该到访的请求回「密钥错误」，等于告诉那个页面这里有密钥。

`_own_origins()` 从 `self.server.server_address` **真实推导**，而不是信任某处已经
设置好的属性：测试、嵌入方、`main()` 构造的 server 都必须被同样地保护，「少一次
赋值就静默放行」比没有门禁更糟。`Access-Control-Allow-Origin` 只在来源命中时回显
该 origin，否则**整个头都不发**——省略头是浏览器能理解的拒绝，错的头是静默的策略
变更。**授予预检等于重开这个洞**，因为浏览器执行 CORS 后不再回问服务器。

绑定到回环之外时，`main()` 在**没有**密钥的情况下打印警告。这条警告必须在启动时
出现，埋在 README 里的警告没人读。

## 核心约定（改代码前先读）

- **任何 web handler 都不得阻塞事件循环**：python/依赖探测是缓存式的
  （TTL 20s），过期后由**真异步** probe（spawn，非 spawnSync）后台重探；
  start/login 也在请求路径之外启动子进程。改这块时保持这个不变量。
- `startImpl` / `loginImpl` / `startEffortScan` 返回 `{ async: true }`，面板靠
  轮询收敛最终状态（登录结果在 status 的 `login` 字段，扫描在 `effortScan`）。
- 给 python 子进程的 env 是**白名单**（`childEnv()`），不是整个 `process.env`
  ——以免把 DSH 里其它服务的密钥泄漏给第三方代理。
- `settings-patch.js` 只做文本级修补（保留注释/顺序）。写完要能通过自身的
  verify 步骤；schema 若随 DSH 变动，这里会静默失效，改动时要留意。
- 日志尾部 `LOG_MAX = 80` 行，逐行接受（面板会按行做严重度着色），不要改成
  整体字符串。
- **停止必须验证，不能假设**：`child.kill()` 只是发信号，且只认得本进程 spawn
  的那一个 child。`lib/process-kill.js` 因此按命令行枚举所有 `chat2api.py`
  （按端口过滤，避免杀掉另一个 DSH 实例的代理）、`taskkill /T /F`、用
  `process.kill(pid, 0)` 复核；清不干净时 `stopImpl()` 返回 `ok:false` 并把状态
  留成 running——**绝不**在 python 还活着时显示"已停止"。
- 宿主启动时 `reconcile()` 会把上次运行遗留的 python 标成 `orphaned`（不是
  stopped），这样面板的 Stop 按钮可点、能清掉它。`shutdown()` 用同步
  `killTreeSync()`：宿主退出时的异步 taskkill 会被打断，正是残留的来源。
- 面板的**一切动作反馈都走吸顶 `.ow-notice`**（`setBanner`），不要另起一套
  内联提示。

## 安装 / 更新

仓库是**唯一真源（source of truth）**：`link:` 安装让 DSH 直接读这棵工作树，
所以改完代码**没有"拷进安装目录"这一步**。首次安装（或换机器）：

```powershell
dsh plugin --profile desktop add link:D:/Files/dsh-owui-chat2api
```

GUI 插件管理里的 install bundle 填这个仓库的绝对路径也是同一件事（本机就是这么
装的）。装完 profile 的 `package.json` 会多一行
`"dsh-owui-chat2api": "link:D:/Files/dsh-owui-chat2api"`，`dsh.profile.bundles`
里多一项。

**不要手改** profile 的 `package.json` / `node_modules` / `pnpm-lock.yaml`：这些
归 plugin manager，手写的状态会在下一次安装或卸载时被它按自己的记录 reconcile 掉
（曾经因此把 dshmarket 从 1.66.5 降回旧的 1.47.0 pin，被 DSH 的 peer 检查拒绝）。

## 本地测试你的改动

```powershell
npm run build                                              # 只重建 client.js
powershell -ExecutionPolicy Bypass -File scripts\pack.ps1     # 重建 + 出发布 tgz
```

`scripts\pack.ps1` 现在只做 manager 做不了的两件事：重建 `client.js`（esbuild
产物，DSH 网页壳加载的是它，不是 `lib/panel.js`）和 `npm pack`；末尾会打印每个
profile 当前链接到哪里，方便确认 DSH 跑的是这棵树而不是旧副本。

生效范围：

| 改动 | 生效方式 |
| --- | --- |
| `lib/*.js`（HOST 半区） | 重启 DSH |
| `lib/panel*.js` / `client.js`（CLIENT 半区） | `npm run build` + 重启 DSH（`pnpm run dev:web` 在跑时可热更新） |
| `chat2api/*.py` | **不用重启 DSH**，但要重启代理（面板 Stop → Start）：python 是长驻子进程 |

HOST 侧的面板资源在启动时读入 `panelAssetCache`，所以改了 `lib/panel.js` 即使
不重建 client.js，也要等 DSH 重启才生效。

## 测试

- `npm test`（即 `node --test "test/*.test.js"`）——十七个文件：
  - `test/settings-patch.test.js`：`lib/settings-patch.js` 的全部行为——effort 块的
    插入位置与缩进、**按验证档位生成映射**（只写后端接受的档位）、**漂移映射的
    就地修复**（去掉被拒档位、补上缺失档位、保留重命名拼写如 `max: ultra`）、
    `reasoningEfforts: false` 被替换、旧调用方 `modelIds` 只声明探测过的 `high`、
    幂等（二次运行 `NO_CHANGE`）、CRLF 检测与保持、注释/无关 provider 字节级
    保留、`NO_PROVIDER`/`NOOP` 失败路径、空 `models:` 列表、`ensureProvider`
    全链创建与重名避让（`chat2api-1`），以及 effort-scan "写后自验证"依赖的
    **三轮 round-trip 不变量**（create → patch → 再跑一遍全部报 already）。
  - `test/prices.test.js`：价格表读写、逐模型成本公式、cached 夹取与未定价模型。
  - `test/deps-install.test.js`：一键装依赖里**不 spawn 任何进程**的那部分契约——
    `/api/status` 读的字段一个不少、没 python 时直接拒绝且不改状态、并发第二次
    调用被拒、spawn 失败报可读原因而不是 `exit null`。
  - `test/i18n-sync.test.js`：`panel-i18n.js` 只放 host 消息、`panel.js` 里每个
    `t('key')` 都有文案。
  - `test/process-kill.test.js`：杀进程树的纯逻辑（pid 解析、命令行匹配、超时回退）。
  - `test/http-guard.test.js`：同源校验的全部判定（Origin/Referer/Sec-Fetch-Site/
    `X-Requested-With`、反代后 scheme 不一致仍放行、同 host 不同 port 拒绝），并
    钉住 `lib/index.js` 的形态——所有 `/api/*` 必须走 `api()` 包装、三个面板资源
    路由必须保持裸 `web.register`（`<link>`/`<script>` 带不了自定义头）。
  - `test/routes.test.js`：真起一个 http.Server + 假 webServer 把 `lib/index.js`
    真正 apply 起来打真实 socket——跨站 POST 改不了 control 文件、写路由全 403、
    面板轮询与保存照常 200、非浏览器调用放行、方法错误仍是 405。
  - `test/config-dir.test.js`：`chat2apiDir` 闸门——未确认不跑、确认后记录
    SHA-256、脚本被换回退自带副本、改路径清空指纹、相对/UNC 路径拒绝。
  - `test/retention.test.js`：历史保留天数这个旋钮——默认 365（与 python 侧
    默认一致，所以装上不会悄悄缩短任何人的历史）、`0` 是"永久保留"而不是
    "删到只剩今天"、负数/非数字/空值回退到默认而不是被原样写进控制文件、小数
    向下取整、值真的进了子进程 env、而**没配置时该变量根本不出现**（让
    `owui_usage.py` 保留自己的默认，而不是被钉在面板碰巧持有的数字上）；另有一条
    钉住子进程 env 仍是白名单（`OPENAI_API_KEY` 不会被带进去）。
  - `test/row-config.test.js`：插件设置行（`Config`）与面板共用一份存储时的优先级
    ——行里留在默认值 = 没在这一层设置（面板说了算）、行里改成别的值 = 显式覆盖
    （行优先，面板拒绝保存并报出键名）、被拒的值连磁盘都不写；另用**真实 schema**
    校验 `lib/index.js` 的 `Config` 默认值与 `lib/config.js` 的 `ROW_DEFAULTS` 一致、
    字段确实是 `.volatile()`（`{ get() }`），漂移会当场失败。
  - `test/row-routes.test.js`：同一条规则走完整链路——`Config` 校验 → `apply(ctx,row)`
    → `/api/status` 报出 `rowOverrides` → `/api/config` 拒绝并列出 `refused`，且被拒
    的值不落盘。
  - `test/usage-view.test.js`：用量卡片的两种"诚实"判定，抽成 `lib/panel.js` 的纯函数
    后在这里钉住——`usageView()` 的六个状态互不相同（**"读不到"绝不渲染成 0 调用**、
    失败刷新保留旧数据但标为陈旧并给出它有多旧、代理有响应却无汇总算未知而非空）、
    `whyAction()` 的每个禁用原因（busy 优先、install-deps 的"正在装"优先于 busy、
    没探测过 python 不算缺失），以及一条渲染层回归断言：诚实提示必须走独立缓冲
    （`notes`）而不是 `body`——统计块会整体替换 `body`，曾经因此让陈旧提示算出来却
    永远显示不出来。
  - `test/ttft-view.test.js`：`ttftAverage()`——首字延迟只按**真正计时过的样本**求平均。
    表里存的是"计时样本之和 + 每个没有分片的调用一个 0"，除以全部调用数会给出"从未
    开始过的调用也很快"的假象，除以 0 会渲染成 `NaN ms`；所以除数是计时样本数，
    没有样本时返回 `null`（渲染层直接不显示这张卡）。另有一条渲染层回归断言：面板
    不许自己拿 `ttft_ms / ttft_calls` 直接除。
  - `test/requests-csv.test.js`：导出明细的那两个纯函数——`csvCell()` 的引号与双写、
    **Excel 公式中和**（上游可控的模型名以 `=`/`+`/`-`/`@` 开头时加 `'` 前缀，否则
    `=HYPERLINK(...)` 会在表格软件里被当成公式执行；但负数是符号不是注入，number
    分支跳过），以及 `requestsCsv()` 的固定 13 列、`status` 写成 `ok`/`interrupted`
    （代理用 0 表示被截断，导成 0 会被读成坏掉的 HTTP 调用、导成 200 是谎称流已
    结束）、`ttft_ms` 为 0 时导出空格而不是 0（否则它会排成最快请求并拉低平均值）、
    未定价行留空而不是 0、CRLF 行尾。
  - `test/usage-route.test.js`：`/api/usage` 走完整链路（真 http.Server + 假上游）——
    range 原样转发、未知 range 不被默认成 today、`range=recent` 的 `limit` 真的转发
    而聚合 range 不转发、每行成本按价格表算出且未定价模型列进 `unpriced`、跨站 403、
    上游不可达时是 `ok:false` + 原因而不是一份零填充的汇总。
  - `test/trend-view.test.js`：`trendSeries()`——把代理的 `daily` 变成可画的序列。
    代理只返回**有行的日子**，所以缺席的日子是不在数组里而不是以 0 出现；把缺口补成
    0 会画出一条从未发生过的低谷（"没记录"和"没流量"是两件事），所以缺口变成显式的
    空槽并单独计数。另钉住：一天不是曲线（`insufficient`）、有调用无 token 是第三种
    状态（`zero`）、窗口按最近 `maxBars` 天截断且截掉的是老的那一端、乱序输入会排序、
    坏日期行被丢掉而不是让图表崩掉。还有一条渲染层回归断言：画图必须经过
    `trendSeries()` 且必须输出 `ow-trend-gap`，不许自己把 `daily` 直接映射成柱子。
  - `test/models.test.js`：`buildModelRows()`——把"后端此刻提供什么"、"探测缓存说它
    接受什么档位"、"settings.yaml 里声明了什么"这三份**失败方式各不相同**的来源合成
    一张表。钉住：虚拟档位变体（`<base>-High` 等）折叠进 base 行而不是各占一行
    （它们不是 Open WebUI 里的独立模型，单列会重复计用量、且"是否已声明"会含混）；
    `declared` 与 `disabled` 是两个独立字段（从未同步 = 缺失，用户主动关掉 = 禁用）；
    上下文长度读不到时是 `null` 而**不是 0**；没有用量行时是 `usageKnown:false` 而
    不是"0 次调用"；`levels` 三态（`null` 从未探测 / `[]` 探过但不接受 / 数组）；
    未定价模型 `cost:null`；排序用 code-unit 而不是 locale。
  - `test/model-toggle.test.js`：模型开关的整条写入链——关掉时**先**记下意图
    （控制文件的 `disabledModels`）再从 settings 移除并留 `.bak-models-` 备份，所以
    settings 写失败时禁用意图仍在、下次同步会收敛到它而不是静默忘记；重新启用恢复
    声明并清空意图；关掉一个从未声明过的模型不算错误（没什么可删）；**关掉最后一个
    模型留下空列表而不是被拒**（"后端什么都不提供"是探测失败的症状，而"用户把它们
    全关了"是一个决定，`removeModels` 的 `allowEmpty` 就是这条分界）；空 id 被拒且
    什么都不写。
  - `test/guide.test.js`：接入指南——这个页面唯一的价值就是描述**这一个进程**，所以
    测试主要不是格式而是"跟着配置走"：base URL 跟着 `host`/`port`（改了端口后任何地方
    都不许再出现 8000）、`0.0.0.0` 这类通配绑定按回环地址拨号并把真实绑定写出来、
    `127.0.0.0/8` 与 `localhost`/`::1` 都算回环、**非回环绑定时只给"暴露"那条警告**
    （"因为只听回环所以不校验鉴权是安全的"在绑到 0.0.0.0 时是自相矛盾的，两条同时出现
    等于什么都没说）、端口非法（负数/NaN/超范围）回退 8000 而不是夹到 1、片段里的模型 id
    必须是后端此刻真在提供的（后端停掉某个模型后还写着它，读者会去追一个 404）、
    列出的端点集合必须与实际实现一致（**不许出现 `/v1/embeddings`**：文档承诺了却没有，
    比不写更糟）、以及所有端点说明与片段标题都是 i18n key（在中文面板里写 "is it up"
    和硬编码端口是同一类错误，只对一种语言正确）。
- `python -m unittest discover -s test/python -t .` —— 85 个用例，跑在真实 socket
  上的 python 代理行为：**断流必须报错而不是伪造 `finish_reason: stop`**、首字节
  之前的失败仍是 502 JSON、首字节前的连接失败会重试（最多 `STREAM_UPSTREAM_ATTEMPTS`
  次）且重试耗尽才报错、上游只缺 `[DONE]` 时礼貌收尾、非法 JSON 400、
  超限 413（只凭 `Content-Length` 就拒，不去读 8 MiB）、非法 `Content-Length`
  400、`/api/*` 透传也不吞坏 body；**首字延迟真的被计时**（上游先睡 200 ms 再出
  第一片，断言记录值 ≥180 ms）、没有分片时记 0 而不是编一个数、思考 token 单独
  成列且**不叠加进输出**（`out_tokens` 仍是 200 而不是 350）、上游根本没上报
  reasoning 字段时 `reasoning_reported=0`（"没告诉"≠"没思考"）。
  - `test/python/test_usage_migration.py`：老库迁移——按 0.10 的 schema 建表并写入
    一行，再导入模块，断言 `ttft_ms`/`reasoning_tokens`/`reasoning_reported` 三列被
    补上、老行读出来是"未计时"（0）而不是"计时为 0"、聚合里 `ttft_calls` 只数真正
    计时的样本（老行的 0 不参与平均）、重复导入幂等。
  - `test/python/test_daily_rollup.py`：日聚合表 `usage_daily`——它是 `usage` 的
    缓存，所以每条用例都在验证"它不可能悄悄与真相源不一致"：首次运行为空、一次
    插入落在它自己的本地日、同一天五次插入累加成一行（`ttft_calls` 只数真计时的
    那一次）、不同天分行、**老代理只写 `usage` 不写聚合表会被发现并重建**、
    **删行会被发现并重建**、**时区变化会重新分桶**、**retention 剪枝后不留下
    陈旧日**、range 窗口真的下推到 `WHERE day >= ?`、yesterday 排除今天；另外
    两条钉住保留策略的边界——**`0` 表示永久保留**（照字面执行 `now - 0 days`
    会把全部历史删掉）、**非数字的窗口值回退到默认而不是让 `usage_insert`
    抛异常**（那是记账路径，抛异常会连正在记录的这次调用一起丢掉）。
  - `test/python/test_protocols.py`：`/v1/messages` 与 `/v1/responses` 两个入口——
    **同一套诚实规则换一种方言也必须成立**：完整回答在 Anthropic 侧只开一个 text
    block 并关一次、最后是 `message_stop`；断流是 `error` 事件且**没有**
    `message_stop`/`message_delta`（否则截断会被 SDK 当成完成）；`/v1/responses`
    侧断流是 `response.failed` 而不是 `response.completed`；首字节前的失败仍是 502
    JSON，且信封是**客户端方言的信封**（给 Anthropic 客户端发 OpenAI 信封会让 SDK
    报解析错误而不是真正原因）；客户端**永远看不到上游方言**（断言回答里没有
    `data: [DONE]`、没有 `"object": "chat.completion.chunk"`）；缺 `max_tokens` /
    缺 `input` 在翻译阶段就被 400 拒绝且**没打到上游**；图片内容被拒而不是被静默
    改写成文本；tool_result 变成独立的 `role:"tool"` 消息且顺序正确。另有一条钉住
    重构没有改变原端点的字节（`/v1/chat/completions` 仍是原样透传）。
- `python test/python/e2e_smoke.py` —— 不是单测：用你的 token 在本机另起一个端口
  的代理，真打一次 Open WebUI 流式请求，确认线上行为与单测一致（不碰控制文件、
  用临时 usage DB）。
- `test/python/test_guard.py` —— 代理自己的入站门禁。纯函数部分钉住每条判定：别的
  站点拒绝、同 host 不同 port 拒绝、**`Origin: null` 拒绝而不是当成缺失**（沙箱
  iframe 与 `file://` 都发它，它不指向任何 host）、`Sec-Fetch-Site: cross-site`
  拒绝、无浏览器头的请求放行（`curl`/Node/测试都无法被诱导携带凭据）、无密钥时全
  放行、错误密钥是 **401 而不是 403**、**来源先于密钥检查**（对不该到访的请求回
  「密钥错误」等于告诉那个页面这里有密钥）；`own_hosts_for()` 在通配绑定时仍按回环
  名比较（**没有浏览器把 `http://0.0.0.0` 当 Origin**，照绑定地址建集合会让所有同源
  调用失败）、Host 头贡献单独计算（曾把已含端口的 Host 又拼一次端口，得到
  `http://box.lan:8000:8000`）。`LiveGateTests` 则用真 socket 证明门禁**真的接在
  handler 上**而不是只存在：跨源读取与跨源 chat 都 403 且上游一次都没被调用、同源
  页面仍 200 且 `Access-Control-Allow-Origin` 等于自己的 origin 而不是 `*`、外部页面
  连 ACAO 头都没有、外部预检不授予。
- `node scripts/check-pack.mjs` —— `npm pack` 的文件清单必须是**精确集合**：少一个
  文件是装上就崩（缺模块），多一个文件是泄露 token/用量库。`npm run check-pack`。


- 一键装依赖的**成功路径**（真的跑 pip / 下载 chromium）不进单测：它依赖网络与
  本机 python。验证方式是临时脚本直接调 `startDepsInstall()` 再读 `depsState`——
  失败分支可用一个假的"python"可执行文件伪造 stderr 消息（`externally-managed-environment`
  / `No module named pip`）来覆盖。
- settings.yaml 是用户的核心配置，**改 `settings-patch.js` 必须先跑测试**；
  新增行为先加测试再改实现。
- `test/` 是纯开发工件：不进 npm 发布包（`files` 白名单 + `.npmignore`）。

## 备注

- 面板有两个挂载点，但**按平台二选一**：host 经 `webServer.tapIndex` 注入的
  **覆盖层**（悬浮球 + 面板）只在 **web** 界面挂；client 半区注册的**右侧栏停靠 tab**
  （`ctx.sidebarRightTabs.register` 声明类型 + `sidebar.right.pane.tab` /
  `sidebar.right.pane.tab.title` 两个 keyed 席位，key 都是类型 id）是 **DSH Desktop**
  的挂载点。桌面壳里再挂一个悬浮球只会盖住它本该停在旁边的会话，所以
  `tapIndex` 那段 boot 脚本先判断平台、是桌面就只打一行 console.info 然后返回。
  判断依据（任一成立即桌面）：`location.protocol === 'dsh-app:'`（桌面窗口加载
  `dsh-app://app/`，最早也最明确）、`window.dshDesktop` / `window.desktopNext` /
  `window.dshDesktopBoot`、`<html data-platform>` 或 `data-windows-titlebar`（preload
  在 DOMContentLoaded 时打上，所以判断放在 DOMContentLoaded 之后）。
- **注意 `sidebarRightTabs` 不是静态声明的 Service**：它由
  `@deepseek-ai/dsh-client-ui-sidebar-right` 在 effect 里用 `ctx.reflect.provide` 提供，
  所以 Service 目录里查不到它——别据此判断"这版 DSH 不支持右侧栏"。同理，`guide` 入口
  各自需要唯一 `id`（`sidebar.right.tab.guide.entry` 按定义 id 派发，缺 id 时自定义卡片
  拿不到身份）。
- 如果 DSH 的 agent 会话本身走这条代理，停掉它会把当前聊天打断——控件已有
  保护，这必须是有意的操作。
- `scripts/pack.ps1` 是 Windows 路径；如需 mac/linux，加一个对等脚本。
- `chat2apiDir`（控制文件里的）是**可选覆盖**，默认空字符串：空 = 用本包自带的那份
  `chat2api/`（`PACKAGE_ROOT/chat2api`）。python 半区随包发布，所以 tgz / GitHub /
  link 三种装法都自动用对应包里那份，**没人需要手填路径**。面板「配置」里那行会显示
  实际使用的目录和来源（插件自带 / 你指定的副本）。
  只有开发者想指向另一份 checkout 时才填它，比如本仓库：`D:\Files\dsh-owui-chat2api\chat2api`。
- 旧流程（0.10.1 之前的 `pack.ps1`）会把仓库复制到
  `~/.dsh/plugins/dsh-owui-chat2api-<version>/`，那时的控制文件存的就是这个副本的路径；
  换成打包安装后这个值永远不会被刷新，代理和面板扫描就会一直跑旧代码。所以这种
  `plugins/<包名>-<版本>/chat2api` 形状的值现在被**当作没设置**（面板显示"已忽略旧的安装副本"），
  需要重启代理（面板 Stop → Start；**不用**重启 DSH）才会切到当前代码。
