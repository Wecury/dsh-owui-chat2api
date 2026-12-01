[English](README.md) | **简体中文**

# dsh-owui-chat2api

把 [Open WebUI](https://github.com/open-webui/open-webui) 里的模型接进
[DSH](https://github.com/anywhere-labs/dsh-desktop)（DSH Desktop 或原版 web
界面均可）：一个把 Open WebUI 变成标准 OpenAI 兼容 `/v1` API 的本地反向代理，
外加一个内置在 DSH 里的用量面板。

它内置了 [chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api)，以本地
反向代理的方式运行，并在 DSH 的页面里注入一个控制面板：

```
DeepSeek Harness（或任何 OpenAI 兼容客户端）
        │       标准 /v1 接口 → http://127.0.0.1:8000
        ▼
   dsh-owui-chat2api   （本地反向代理，自带登录凭据）
        ▼
   你的 Open WebUI     （浏览器登录一次，之后自动复用）
```

<p align="center">
  <img width="710" height="565" alt="DSH 里的 dsh-owui-chat2api 控制面板：状态、配置、用量看板与进程日志" src="https://github.com/user-attachments/assets/4c59820b-e82a-45bc-9979-b202bed6d3cd" />
</p>

## 功能 ✨

- ▶️ 从面板启动 / 停止代理
- 🩺 环境检查：Python 是否可用、依赖是否装好；缺依赖时诊断卡片上直接给
  **一键安装依赖**按钮，不用开终端
- ⚙️ 配置 Open WebUI 地址、主机、端口
- 📊 用量面板：今天 / 昨天 / 本月 / 累计，按模型排行，彩色份额条；附手动
  **价格表**（每百万 tokens、缓存单独计价），把统计变成成本估算
- ⚡ 诚实的缓存统计：后端上报了缓存 tokens 就显示命中率卡片，没上报就明说；
  估算调用与失败调用也会单独标出
- ⏱️ 首字延迟与思考 token 单独成列：首字延迟在流真正开始的地方计时，只对
  真正计时过的调用求平均（一个样本都没有时这张卡不出现，而不是显示 0 ms）；
  思考 token 单独一列，并注明它已经包含在输出计数里，绝不重复相加
- 🎯 诚实的数字：读取失败说"未知"而不是显示 0 次调用；读到的是旧数据会标出
  "多少秒前读的、这次为什么失败"；按钮不可用时一定写清原因
- 🧾 按请求明细：展开一行就能逐条读到最近的调用（时间、模型、tokens、首字
  延迟、耗时、成本）——不展开不会产生这次读取；导出的 CSV 就是屏幕上这份，
  币种写在表头、被截断的调用写 `interrupted` 而不是误导性的 `0`，并中和了
  公式注入，恶意模型名不会在表格软件里被执行
- 📈 每日趋势：所选时间段内每天的 token 量，直接来自代理自己的 `daily` 序列——
  完全没有记录的日子画成斜纹缺口，绝不画成零高度的柱子，因为"没记录"和"没流量"
  是两件事；只有一天时它不会硬画成一个点，而是直接说明"一个点不是曲线"。这条序列
  由一张日聚合表提供，而那张表是从调用表推导出来的、一旦两者可能不一致就从调用表
  重建——所以几万条调用下图表依然即时，同时它永远不会变成第二个真相源
- 🧩 模型页：后端此刻提供的每个模型一行，把最容易混淆的三件事分开放——上下文长度
  按后端公布的值显示（读不到就写"未公布"，绝不写成 0）、探测时这个模型**真正接受**
  了哪些思考档位（"未探测" / "不接受任何档位" / 档位列表三种说法）、以及今日调用与
  费用。在这里关掉的模型下次同步会故意跳过；已经声明给 DSH 但后端不再提供的模型
  会被点名，而不是悄悄从列表里消失
- 🔌 插件设置行：`chat2apiDir`、`baseUrl`、`host`、`port`、`autoStart`、
  `retentionDays` 都能在 DSH 的 设置 > 插件 表单里改；在那里设了值的字段优先于
  面板，面板会把它锁住并显示来源，而不是让保存看起来生效
- 🗄️ 历史有上限：`retentionDays`（默认 365，填 `0` 表示永久保留）在代理启动时
  生效，所以旧调用会被定期清理，而不是让用量库无限增长——而保存这个字段本身
  不会删掉任何东西
- 🧭 接入页：base URL、端点清单、以及可以直接粘贴运行的 `curl` 与 DSH 提供方片段，
  全部按**这个进程此刻真实在跑的配置**生成，所以不会是一个过期的
  `127.0.0.1:8000`；片段里用的模型是后端当前真在提供的那个；页面还会明说代理
  **不校验收到的 `Authorization` 头**——这只在它监听回环地址时才安全，所以一旦绑到
  `0.0.0.0`，那句话会换成一条警告，并点名网络里谁都能连上的那个端口
- 🔁 三个入口，一套规则：除了 `/v1/chat/completions`，代理也会说 `/v1/messages`
  （Anthropic）和 `/v1/responses`（OpenAI Responses）——它们经同一个中间表示翻译，
  所以诚实行为是共享的而不是复制三份：被截断的流在每种客户端自己的语汇里仍然是
  错误（`error` 事件 / `response.failed`，绝不伪造一个正常结束），首字节之前的失败
  仍然是那个客户端信封里的真实 JSON 错误，客户端也永远看不到上游的方言
- 🪟 一套引擎，装在哪就挂在哪：DSH Desktop 里控制台是右侧栏的停靠标签页，
  停在会话旁边；web 界面是右上角的悬浮 **OWUI** 圆标（桌面壳特意不挂 pill，
  免得挡住聊天）
- 🧠 一键同步模型与推理等级（见[推理等级](#推理等级-)）——会一并移除你在
  Open WebUI 中删掉的模型，列表跟随后端而不是只增不减
- 📜 进程日志：错误高亮、跟随最新、一键复制
- 🗂️ 先总览、再展开细节：面板打开是一屏——状态、今日数字，以及通往用量 / 模型 /
  接入 / 配置 / 日志的五扇大门；侧栏很窄，重要的东西不会藏在首屏下面
- 🎨 子页配色 + 内联 Tabler 图标，跟随 DSH 深浅主题，零外部请求

## 安装 📦

四种方式任选：**A** 在 DSH 界面里点两下（推荐）、**B** 一条命令、
**C** 不需要 git、**D** 直接让 DSH 帮你装。

### 🖱️ 方式 A —— 在 DSH 插件页面里装（推荐）

DSH Desktop 自带插件管理器：打开右侧栏的**插件**页面（或右上角的**添加插件**
“+”按钮），把这个 URL 粘进去：

```text
https://github.com/Wecury/dsh-owui-chat2api#v0.10.3
```

确认后 DSH 会拉取插件、写进你的 profile 并提示启用。`#v0.10.3` 锁定
Release tag——去掉就跟踪 `main`，也可以换成你想要的版本。它和方式 B 走的是同一套
`dsh plugin add`，只是不用开终端；本机仍需有 `git`。

装完重启 DSH，然后到面板里点一下装 python 依赖（见
[依赖](#依赖-)）。

### ⚡ 方式 B —— 一条命令

`dsh` CLI 自带插件管理器，一条命令完成安装 **和** profile 注册
（依赖声明 + bundles 自动写入，不用手改 package.json）。按你的环境选
profile：DSH Desktop 用 `desktop`，原版 web 界面用 `web`：

```powershell
dsh plugin --profile desktop add github:Wecury/dsh-owui-chat2api#v0.10.3
dsh plugin --profile web add github:Wecury/dsh-owui-chat2api#v0.10.3
```

- `#v0.10.3` 锁定 Release tag，换成你想要的版本（不写则跟踪 `main` 分支）。
  `https://github.com/...#v0.10.3` 这种写法在这里同样可用。
- 需要本机有 `git`（pnpm 走 git 拉取）；网络需要代理时先设
  `http_proxy` / `https_proxy` 再执行。
- Windows 下报 `[ERR_PNPM_EPERM] ... rename ..._tmp_...`？之前手动装过
  （方式 C）留下的 junction 挡路了——**只删链接本身**再重试：

  ```powershell
  cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"
  ```

  （对 junction 用 `rmdir` 只删链接、不动目标文件夹。）
- 装完重启 DSH 即可。以后升级（`--profile` 与安装时一致）：
  `dsh plugin --profile <desktop|web> update dsh-owui-chat2api`。

### 📦 方式 C —— 从 Release 的 tgz 手动装（无需 git）

1. 到 [Releases](https://github.com/Wecury/dsh-owui-chat2api/releases) →
   **Assets** 下载 `dsh-owui-chat2api-<版本>.tgz`。
2. 解压到插件目录。tgz 解出来是一个 `package/` 文件夹，把它改名挪过去
   （Windows 10+ 自带 `tar` 命令）：

   ```powershell
   tar -xzf dsh-owui-chat2api-0.10.3.tgz
   Move-Item package "$env:USERPROFILE\.dsh\plugins\dsh-owui-chat2api-0.10.3"
   ```

   在旧的手动安装上升级？若
   `%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api`
   已存在（旧 junction），先用 `cmd /c rmdir "<该路径>"` 删掉链接，让新的
   `link:` 依赖解析到新目录，而不是指向残留的旧目标。

3. 交给插件管理器注册这个目录——profile 的 `package.json`（`link:` 依赖 +
   `dsh.profile.bundles`）由它自己写，不用你手改（DSH Desktop 用 `desktop`，
   原版 web 界面用 `web`）：

   ```powershell
   dsh plugin --profile desktop add link:%USERPROFILE%\.dsh\plugins\dsh-owui-chat2api-0.10.3
   ```

   版本号、文件夹名换成你实际下载的版本即可。手改 profile 的 `package.json`
   也能用，但那个文件现在归插件管理器：它会在下一次安装/卸载时按自己的记录
   reconcile，把不是它写的行回滚掉（曾经因此把另一个插件降回旧版本 pin）。

### 🤖 方式 D —— 直接喊你的 DSH 装

把下面这段发给你的 DSH 助手，剩下的它来做：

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
    "dsh-owui-chat2api": "link:<该目录的绝对路径>",并把 "dsh-owui-chat2api"
    加进 dsh.profile.bundles 数组）
2. 重启 DSH。
3. 打开面板：总览就是第一屏。如果 Python 依赖缺失，总览上会出现诊断条，
   点"一键安装依赖"。
4. 验证：右侧栏出现 OWUI Console 标签；点开面板，总览能显示状态即成功。
```

## 依赖 🐍

代理是 python 写的，需要 `requests` 和 `playwright`（以及 playwright 用的
chromium）。这一步**不用开终端**，面板会做：

1. 打开面板。如果找到了 Python 但缺包，总览上会出现诊断条，带**一键安装依赖**按钮。
2. 点它。它会依次执行 `pip install requests playwright` 和
   `playwright install chromium`，并把 pip 的输出实时打进进程日志——下载慢也能
   看见进度，而不是一个卡住的按钮。系统级 Python 会自动加 `--user`；venv 里这个
   参数会被拒绝，所以会自动跳过。
3. 装完卡片变成 **Ready**。已经在跑的代理仍然用旧解释器，重启它才会用上新装
   的包。

如果连 Python 都没有，请先从 [python.org](https://www.python.org/downloads/)
装一个（安装包自带 pip）；面板没法替你装解释器。

## 快速开始 🚀

1. 重启 DSH（任一方式装完后）：DSH Desktop 里控制台是右侧栏的
   **OWUI Console** 标签；web 界面是右上角的 **OWUI** 圆标。
2. 打开面板，把 **Open WebUI 地址**改成你自己的（默认是占位符）。
3. 点 **Start**。第一次运行会弹出浏览器窗口，登录一次你的 Open WebUI，
   之后自动复用。

## 接口 🔁

代理监听 `http://127.0.0.1:8000`（主机与端口可在面板改），会说三种方言，
都支持 `stream: true` 并返回 SSE。

| 接口 | 方言 | 兼容 `GET /v1/models` |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat Completions | 是 |
| `POST /v1/messages` | Anthropic Messages | 是（另有 `/api/messages` 别名） |
| `POST /v1/responses` | OpenAI Responses | 是（另有 `/api/responses` 别名） |

把客户端指过来，模型名用选择器里的那个，请求头带
`Authorization: Bearer chat2api-local`（这个值不会被校验——代理自己去和 Open
WebUI 认证）。Anthropic 那条路和真实 API 一样要求 `max_tokens`：缺了会被 400
拒绝，而且用的是 Anthropic 自己的错误信封，而不是让上游悄悄替你选一个默认值。

## 常见问题 🔧

| 现象 | 处理 |
| --- | --- |
| Diagnostics 显示 **Attention** | 点诊断卡片上的**一键安装依赖**（或自己执行 `pip install requests playwright` + `playwright install chromium`） |
| 登录失败 / 提示重新登录 | 面板里点 **Login**，在弹窗里登一次即可 |
| 模型不在 DSH 模型列表里 | 配置区点 **Sync models & reasoning levels**，然后重启 DSH |
| 地址还是 `your-open-webui.example.com` | 那是占位符，改成本机实际地址再 Start |
| 点了**停止**但 python 还在跑（端口还有响应） | v0.10.3 已修：停止现在会验证进程真的死了，并顺手清掉上次 DSH 运行遗留的 python；清不掉时面板不会谎报"已停止"。若状态显示 **残留进程**，按一次 **Stop** 即可清掉旧会话留下的那个 |
| 安装时报 `[ERR_PNPM_EPERM] ... rename ..._tmp_...` | 旧的手动安装留下的 junction 挡路——`cmd /c rmdir "%USERPROFILE%\.dsh\profiles\<desktop|web>\node_modules\dsh-owui-chat2api"`（只删链接），然后重新执行安装命令 |

## 推理等级 🧠

推理模型（比如 vLLM 网关后面那种）支持 `reasoning_effort`，DSH 的模型选择器
里就会出现该模型**真正接受**的那几档（`off` 表示完全不发这个参数）。

最省事：在面板配置区点一次 **Sync models & reasoning levels**。它会**逐个档位**
探测每个后端模型、只声明真正被接受的档位，并且先写一份备份。这一点很关键：
能否接受并不是连续的——DeepSeek V4.1 接受 low/high/xhigh/max 却拒绝 medium，
Qwen3.8-27B 接受 xhigh 却拒绝 high，声明了后端不认的档位，一选就 400。以后
后端上了新模型再点一次即可（已探测过的会走缓存），已经漂移的档位会被就地修正。
你在 Open WebUI 里删掉的模型，下次同步会从 `settings.yaml` 里移除，列表跟随后端
而不是只增不减。

想手动声明，或独立使用 `chat2api.py`，见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 数据与安全 🔒

- 你的 Open WebUI 登录会话（`.chrome-profile`、`token.json`、用量库）
  只保存在本机，已排除出 git 和发布包。
- 用量数据库、代理配置放在 `~/.dsh`（插件目录之外），升级插件不会丢。
- 代理默认只监听 `127.0.0.1`。
- 代理本身也只接受同源请求：带着别的站点 `Origin` 或 `Sec-Fetch-Site: cross-site`
  的请求在做任何事之前就被 403；`Access-Control-Allow-Origin` 回显你自己的
  origin 而不是 `*`，所以别的网页读不到你的用量记录，也花不掉你的配额。带浏览器
  来源（`Origin`/`Referer`/`Sec-Fetch-*`）的写请求还必须带
  `X-Requested-With: chat2api`，跨站的表单提交加不了这个头；不带浏览器头的请求
  （`curl`、脚本、插件自己）不需要标记，普通 OpenAI 兼容客户端照常可用。
- 是否绑定到回环之外由你决定，来源检查不覆盖那种情况。在面板里设一个「入站密钥」
  （或自己跑 `chat2api.py` 时传 `--api-key`），之后每个请求都必须带
  `Authorization: Bearer <密钥>`，插件会自动带上。绑到回环之外又没设密钥时，代理
  会在启动时打印警告。
- 面板的宿主接口（`/dsh-owui-chat2api/api/*`）只接受同源请求：其它网页发来的
  请求会被拒绝；浏览器发起的写操作还必须带上 `X-Requested-With: dsh-owui` 头，
  跨站调用者不发预检就无法伪造。本机的 `curl`、脚本不受影响。
- 自定义 `chat2apiDir` 必须先在面板里点「确认目录」：宿主会记录该
  `chat2api.py` 的 SHA-256，之后文件一旦变化就拒绝启动。留空（默认）使用插件
  自带的那份。

## 面向开发者 🛠️

代码结构、核心约定、如何本地测试改动 → [DEVELOPMENT.md](DEVELOPMENT.md)。

## 许可证 ⚖️

- 插件本体（`chat2api/` 之外）：MIT — 见 [LICENSE](LICENSE)。
- 内置 `chat2api/` 代理：MIT © openwebui-chat2api contributors — 见
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与
  [Sozbo-Tang/openwebui-chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api)。
