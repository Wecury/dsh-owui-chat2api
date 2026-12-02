/* dsh-owui-chat2api panel engine - vanilla JS, one factory, two mounts.
 *
 * createPanelInstance({ mode, mount }) builds one whole panel (header,
 * notice bar, status / diagnostics / usage / config / log sections) and its
 * 3s polling loop:
 *   - mode "overlay":   the classic floating pill + anchored overlay, mounted
 *                       on document.body by the tapIndex bootstrap module.
 *   - mode "embedded":  the panel fills a provided container element; used by
 *                       the Cordis client half (lib/client-entry.cjs) that
 *                       registers the panel as a DSH sidebar tab (main key
 *                       "owui" + a sidebar.panellist icon).
 * The same instance code serves both, so behaviour never drifts.
 *
 * - UI uses DSH's theme tokens (--dsw-alias-* / --dsw-specific-sidebar-fill);
 *   radius / spacing / shadows are this panel's own conventions.
 * - Talks to same-origin host routes at /dsh-owui-chat2api/api/*; usage is
 *   proxied through /api/usage so it also works over HTTPS and when DSH is
 *   accessed remotely (no mixed content, no CORS dependency on the proxy).
 * - i18n: en + zh-CN dictionaries live in lib/panel-i18n.js (injected right
 *   before this module is imported). First load follows navigator.language
 *   (which mirrors the DSH GUI language); a header toggle switches and is
 *   remembered in localStorage.
 *
 * Polling only re-renders the dynamic regions (status / diagnostics / usage /
 * log); the config form is built once so typing never loses focus. busy is a
 * guard that can never wedge the buttons - it force-clears after a timeout.
 * All timers are gated: full re-render only while the panel is open, the boot
 * anchor poll stops once the shell is pinned (ResizeObserver takes over), and
 * everything pauses while the page is hidden. destroy() tears one instance
 * down completely (timers, observers, listeners, DOM).
 */
export function createPanelInstance(opts) {
  var mode = opts && opts.mode === 'embedded' ? 'embedded' : 'overlay'
  var mountEl = (opts && opts.mount) || null

  var ROUTE = '/dsh-owui-chat2api'
  var LS_KEY = 'dsh-owui-lang'

  // The panel's own strings, and their single source of truth: this object ships
  // inside client.js (reloads live via the plugin bundle) and inside the panel.js the
  // host serves. lib/panel-i18n.js carries host-message translations only - it used to
  // duplicate these keys and be merged OVER them, so a stale served copy silently won
  // (a new key then rendered as the raw key, which CSS upper-cases).
  // Read lazily on every lookup: the client half (sidebar tab) may materialize
  // before the dictionaries script has run, so a snapshot here would be empty.
  var FALLBACK = {
    en: {
      title: 'Open WebUI chat2api', subtitle: 'Manage the bundled reverse proxy and watch its usage.',
      running: 'Running', stopped: 'Stopped', exited: 'Exited', crashed: 'Crashed', orphaned: 'Leftover process', unknown: 'Unknown',
      started: 'started', exitInfo: 'exit {0} sig {1}',
      ready: 'Ready', attention: 'Attention', ok: 'OK', missing: 'Missing',
      python: 'Python', deps: 'Deps',
      installDeps: 'Install dependencies', installDepsHint: 'Runs pip install requests playwright, then playwright install chromium, with the Python found above - no terminal needed.',
      installDepsRunning: 'Installing dependencies - this can take a few minutes (a browser download is part of it).',
      installDepsStep: 'Installing:', installDepsDone: 'Dependencies installed - the check above should turn Ready.',
      installDepsFailed: 'Dependency install failed:', installDepsStarted: 'Dependency install started - progress appears in the process log.',
      config: 'Configuration', dir: 'chat2api directory', dirHint: 'Leave empty to run the copy bundled with this plugin (recommended). Only set it to point at a separate checkout.',
      dirEffective: 'Running from:', dirSourceBundled: 'bundled with the plugin',
      dirSourceCustom: 'your own copy (confirmed)', dirSourceStale: 'a stale install copy was ignored',
      dirSourceMissing: 'no chat2api.py there, using the bundled copy',
      dirSourceUnconfirmed: 'not confirmed yet - press Confirm directory, until then the bundled copy runs',
      dirSourceChanged: 'chat2api.py changed since it was confirmed - press Confirm directory to accept it',
      dirSourceInvalid: 'not an absolute path - using the bundled copy',
      dirConfirm: 'Confirm directory',
      dirConfirmHint: 'Records a fingerprint of chat2api.py so a swapped script cannot be started later.',
      dirConfirmed: 'Directory confirmed - the custom copy will now run.',
      lockedByRow: 'set in Settings > Plugins',
      lockedByRowHint: 'This field is set in the plugin settings row, which wins over the panel. Change it there; the panel cannot override it.',
      refusedByRow: 'Kept the value from Settings > Plugins: {fields}',
      baseUrl: 'Open WebUI URL', host: 'Host', port: 'Port',
      autoStart: 'Start automatically with DSH', save: 'Save', saved: 'Saved',
      retention: 'Keep history for (days)',
      retentionHint: 'Calls older than this are pruned from the usage database. 0 keeps everything. The proxy applies it the next time it starts, so nothing is deleted by saving this field.',
      retentionInvalid: 'Enter a whole number of days, 0 or more.',
      apiKey: 'Inbound key',
      apiKeyHint: 'Leave empty for no key, which is right when the proxy listens on this machine only. Set one before binding to 0.0.0.0 or a LAN address: the origin check stops other web pages, but it cannot stop another computer from reaching an open port. The proxy picks it up the next time it starts.',
      models: 'Models',
      modelsHint: 'What the backend serves right now, what DSH was told about, and which thinking levels each model actually accepted when probed. A model you switch off here is left out of the next sync on purpose.',
      modelsSettingsPath: 'Declared in {0}.',
      modelsNone: 'The backend is answering but serves no models.',
      modelsStale: 'The model list has not been readable for {ago} ({reason}) - what you see below is older than that.',
      modelsUnreadable: 'The model list could not be read at all ({reason}). This is not an empty backend - nothing has been read yet.',
      modelsPartial: 'Read only in part: {0}. The columns that come from those sources are missing, not empty.',
      modelsStaleDecl: '{0} model(s) are declared to DSH but no longer served: {1}. The next sync removes them.',
      model: 'Model', context: 'Context', levels: 'Thinking levels', todayCalls: 'Calls today',
      contextUnknown: 'not published', levelsUnknown: 'not probed', levelsNone: 'accepts none', noRecord: 'no record',
      declaredToDsh: 'declared to DSH', notDeclared: 'not declared to DSH yet',
      // The overview and its doors. `back` is the label of the one control that
      // leaves a sub-page, so it is also what a screen reader announces.
      back: 'Back', home: 'Overview',
      usageSub: 'Calls, tokens, cost and trend',
      modelsSub: 'What the backend serves and what DSH knows',
      modelsCount: '{0} models', modelsUnit: 'models',
      undeclaredN: '{0} not declared', allDeclared: 'all declared',
      notConfigured: 'Not configured yet',
      autoStartOn: 'autostart on', autoStartOff: 'autostart off',
      logLines: '{0} lines', rangeLbl: 'Range:',
      declared: 'declared', notDeclaredChip: 'not declared', disabledChip: 'disabled',
      enable: 'Enable', disable: 'Disable', working: 'Working…',
      enableHint: 'Declare this model to DSH again, so it shows up in the model picker.',
      disableHint: 'Stop declaring this model to DSH. It stays in the backend; DSH just stops listing it.',
      modelEnabled: 'Enabled - declared again in ~/.dsh/settings.yaml. Restart DSH to see it in the picker.',
      modelDisabled: 'Disabled - removed from ~/.dsh/settings.yaml. Restart DSH to drop it from the picker.',
      modelUnchanged: 'Nothing to change: the settings file already said this.',
      modelToggleFailed: 'The model switch did not go through.',
      srcBackend: 'backend', srcProbe: 'probe cache', srcUsage: 'usage', srcSettings: 'settings.yaml',
      guide: 'Connect',
      guideWildcard: 'The proxy is bound to {0}, so the address below is the one to dial from this machine.',
      guideExposed: 'The proxy is bound to {0}:{1}, so any machine that can reach this port can send requests through it. It does not check the Authorization header it receives - it only ever forwards with your own Open WebUI credentials. Bind it to 127.0.0.1 unless you mean to share it.',
      guideNoAuth: 'The Authorization header a client sends is not checked: this proxy always uses the Open WebUI credentials saved on this machine. That is safe only while it listens on loopback.',
      guideNoModels: 'No model is known yet, so the snippets below use a placeholder id. Open this page again once the backend answers.',
      guideFoot: 'Point any OpenAI-compatible client at the base URL above. /v1/messages takes Anthropic clients and requires max_tokens; /v1/responses speaks the Responses API.',
      epChat: 'OpenAI Chat Completions',
      epMessages: 'Anthropic Messages',
      epMessagesNote: 'max_tokens is required',
      epResponses: 'OpenAI Responses',
      epModels: 'the models this proxy will forward',
      epUsage: 'the numbers on this page',
      epHealth: 'is it up',
      endpoints: 'Endpoints',
      snipCurl: 'curl',
      snipCurlAnthropic: 'curl (Anthropic)',
      snipDsh: 'DSH provider',
      effortScan: 'Sync models & reasoning levels',
      effortScanHint: 'Discovers models through the proxy, probes every reasoning level, and declares only the levels each model accepts into ~/.dsh/settings.yaml (backed up first). Also drops models deleted in Open WebUI. Restart DSH to apply.',
      effortRescan: 'Force re-scan',
      effortRescanHint: 'Ignore cached probe results and re-probe every model - use after the backend gains or renames models.',
      effortScanHintShort: 'Probes each reasoning level and declares only what the backend accepts - writes ~/.dsh/settings.yaml, after a backup.',
      effortScanPatched: 'Patched:', effortScanAlready: 'already:', effortScanSkipped: 'not in a matched provider:',
      effortScanRepaired: 'Levels corrected:', effortScanLevels: 'Levels:',
      effortScanModelsAdded: 'Models added:', effortScanModelsAlready: 'models already present:',
      effortScanRemoved: 'Removed (no longer in Open WebUI):',
      effortScanProviderCreated: 'Auto-created provider:',
      effortScanSettingsCreated: 'Created ~/.dsh/settings.yaml (DSH merges it into the profile on the next start).',
      effortScanDone: 'Nothing to change.', effortScanRestart: ' - restart DSH to apply.',
      usage: 'Usage', status: 'Status', today: 'Today', yesterday: 'Yesterday', month: 'Month', cumulative: 'Cumulative',
      calls: 'Calls', inTok: 'In', outTok: 'Out', cached: 'Cached', latency: 'Avg latency',
      cacheHit: 'Cache hit', cacheHitTip: 'Cached tokens: {0} of {1} prompt', cacheNote: 'Backend does not report cache hits - cache not counted',
      ttft: 'First token', ttftTip: 'Average time to the first streamed chunk, over {0} of {1} streamed calls - the rest produced no chunk to time',
      reasoning: 'Thinking', reasoningTip: 'Reasoning tokens reported by the backend. They are already inside the output count, so do not add them again',
      est: 'Estimated', estTip: 'Calls whose usage was estimated because the backend returned no usage data',
      fail: 'Failed',
      m: 'Model', ctx: 'Count', tin: 'In', tout: 'Out', tcached: 'Cached', tavg: 'Avg ms', terr: 'Err',
      log: 'Process log', noCalls: 'No calls in this range.', loading: 'Loading...', others: 'Other {0}',
      noLog: 'No process output yet.', copyLog: 'Copy', copied: 'Copied', followLog: 'Follow',
      saveFirst: 'Set the Open WebUI URL and save to enable the dashboard.',
      usageUnknown: 'Usage is unknown for this range - the read failed ({reason}). This is not the same as zero calls.',
      usageStale: 'Showing the last successful read from {ago} ago - the newest read failed ({reason}).',
      usageNoSummary: 'The proxy answered but returned no summary - this range is unknown, not empty.',
      whyBusy: 'A previous action is still finishing.',
      whyRunning: 'The proxy is already running.',
      whyNotRunning: 'The proxy is not running.',
      whyNoPython: 'Python was not found, so there is nothing to install into.',
      requests: 'Requests', requestsHint: 'Open this to read the last calls one by one - nothing is fetched until you do.',
      requestsNone: 'The proxy returned no individual calls for this read.',
      requestsStale: 'The request list could not be read ({reason}) - what is shown below is the last list that could.',
      requestsStaleAgo: 'The request list could not be read for {ago} ({reason}) - the rows below are older than that.',
      reqOk: 'ok', reqCut: 'interrupted',
      exportCsv: 'Download these requests as CSV',
      exported: 'Exported {0} requests as CSV.',
      trend: 'Daily trend', trendHint: 'Tokens per day in this range. A day with no recorded calls is drawn as a gap, not as zero traffic.',
      trendInsufficient: 'Not enough days yet to draw a trend - one value is not a curve.',
      trendZero: 'These days recorded calls but no tokens.',
      trendGaps: '{0} of {1} days in this window recorded nothing at all - drawn as gaps, not as zero traffic.',
      trendNoData: 'nothing recorded',
      trendTip: '{0} · {1} calls · {2} tokens',
      start: 'Start', stop: 'Stop', login: 'Login', open: 'Open WebUI chat2api',
      stoppedByUser: 'Stopped - the python process is gone.',
      stopFailedAlive: 'Stop failed - python is still alive:',
      stopFailedPort: 'Stop failed - something still serves the port:',
      leftoverProcess: 'Leftover process from a previous run:',
      leftoverPort: 'Something already serves the port:',
      already: 'already running', notRunning: 'not running',
      loginOk: 'Logged in - Open WebUI credential saved.', loginFail: 'Login did not save a new credential - check the process log.',
      scanStarted: 'Scan started - many models can take a while; the result appears here when it finishes.',
      scanRunning: 'Scan running - the result will appear here when it finishes.',
      cost: 'Cost', pricing: 'Prices · per 1M tokens', currencyLbl: 'Currency symbol',
      priceIn: 'In', priceCached: 'Cached', priceOut: 'Out',
      priceHint: 'What you actually pay per million tokens. Unpriced models are counted but never billed.',
      unpricedNote: '{0} model(s) have no price yet.',
    },
    zh: {
      title: 'Open WebUI chat2api', subtitle: '管理内置反代并查看用量。',
      running: '运行中', stopped: '已停止', exited: '已退出', crashed: '崩溃', orphaned: '残留进程', unknown: '未知',
      started: '启动于', exitInfo: '退出 {0} 信号 {1}',
      ready: '就绪', attention: '需注意', ok: '正常', missing: '缺失',
      python: 'Python', deps: '依赖',
      installDeps: '一键安装依赖', installDepsHint: '用上面找到的 Python 自动执行 pip install requests playwright 和 playwright install chromium,不用打开终端。',
      installDepsRunning: '正在安装依赖 - 需要几分钟(其中包含浏览器下载)。',
      installDepsStep: '正在安装:', installDepsDone: '依赖已安装 - 上面的检查应变为"就绪"。',
      installDepsFailed: '依赖安装失败:', installDepsStarted: '已开始安装依赖 - 进度见进程日志。',
      config: '配置', dir: 'chat2api 目录', dirHint: '留空 = 用插件自带的那份(推荐)。只有要指向另一份 checkout 时才填。',
      dirEffective: '实际使用:', dirSourceBundled: '插件自带',
      dirSourceCustom: '你指定的副本(已确认)', dirSourceStale: '已忽略旧的安装副本',
      dirSourceMissing: '该目录下没有 chat2api.py,已改用插件自带',
      dirSourceUnconfirmed: '尚未确认 - 点"确认目录",在此之前使用插件自带的那份',
      dirSourceChanged: 'chat2api.py 在确认后被改动 - 点"确认目录"接受新内容',
      dirSourceInvalid: '不是绝对路径 - 已改用插件自带',
      dirConfirm: '确认目录',
      dirConfirmHint: '记录 chat2api.py 的指纹,之后被替换的脚本无法启动。',
      dirConfirmed: '目录已确认 - 现在会使用你指定的那份。',
      lockedByRow: '由 设置 > 插件 指定',
      lockedByRowHint: '该字段在插件设置行里设了值,优先级高于面板。请到那里修改,面板无法覆盖。',
      refusedByRow: '已保留 设置 > 插件 里的值: {fields}',
      baseUrl: 'Open WebUI 地址', host: '主机', port: '端口',
      autoStart: '随 DSH 自动启动', save: '保存', saved: '已保存',
      retention: '历史保留天数',
      retentionHint: '早于这个天数的调用会从用量库里删除。填 0 表示永久保留。代理在下次启动时才执行,所以保存这个字段本身不会删掉任何东西。',
      retentionInvalid: '请填一个 0 或更大的整数天数。',
      apiKey: '入站密钥',
      apiKeyHint: '留空表示不校验密钥,代理只监听本机时这是正确的。若要绑定 0.0.0.0 或局域网地址,请先设一个:来源检查能挡住别的网页,但挡不住另一台电脑直接连上这个端口。代理在下次启动时才读取它。',
      models: '模型',
      modelsHint: '后端此刻提供什么、DSH 被声明了什么、以及探测时每个模型真正接受了哪些思考档位。在这里关掉的模型,下次同步会故意跳过。',
      modelsSettingsPath: '声明写在 {0}。',
      modelsNone: '后端能应答,但一个模型都不提供。',
      modelsStale: '模型列表已经 {ago} 没能读到了({reason}) - 下面显示的是那之前的内容。',
      modelsUnreadable: '模型列表一次都没能读到({reason})。这不是后端没有模型,而是还没读到过。',
      modelsPartial: '只读到一部分:{0}。来自这些来源的列是缺失的,不是空的。',
      modelsStaleDecl: '有 {0} 个模型已声明给 DSH,但后端不再提供:{1}。下次同步会移除它们。',
      model: '模型', context: '上下文', levels: '思考档位', todayCalls: '今日调用',
      contextUnknown: '未公布', levelsUnknown: '未探测', levelsNone: '不接受任何档位', noRecord: '无记录',
      declaredToDsh: '已声明给 DSH', notDeclared: '尚未声明给 DSH',
      back: '返回', home: '总览',
      usageSub: '调用、Token、成本与趋势',
      modelsSub: '后端提供什么、DSH 知道什么',
      modelsCount: '{0} 个模型', modelsUnit: '个模型',
      undeclaredN: '{0} 个未声明', allDeclared: '全部已声明',
      notConfigured: '尚未配置后端',
      autoStartOn: '自动启动已开', autoStartOff: '自动启动已关',
      logLines: '{0} 行', rangeLbl: '范围:',
      declared: '已声明', notDeclaredChip: '未声明', disabledChip: '已停用',
      enable: '启用', disable: '禁用', working: '处理中…',
      enableHint: '重新把这个模型声明给 DSH,让它出现在模型选择器里。',
      disableHint: '不再把这个模型声明给 DSH。它仍在后端,只是 DSH 不再列出它。',
      modelEnabled: '已启用 - 重新写入 ~/.dsh/settings.yaml。重启 DSH 后出现在模型选择器里。',
      modelDisabled: '已禁用 - 已从 ~/.dsh/settings.yaml 移除。重启 DSH 后从选择器里消失。',
      modelUnchanged: '无需改动:配置文件里已经是这个状态了。',
      modelToggleFailed: '这次切换没有成功。',
      srcBackend: '后端', srcProbe: '探测缓存', srcUsage: '用量', srcSettings: 'settings.yaml',
      guide: '接入',
      guideWildcard: '代理监听在 {0},所以下面这个地址是本机要用的那个。',
      guideExposed: '代理监听在 {0}:{1},所以任何能连到这个端口的机器都能通过它发请求。它不校验收到的 Authorization 头 - 永远只用本机保存的 Open WebUI 凭证转发。除非你确实要共享,否则请绑回 127.0.0.1。',
      guideNoAuth: '客户端发来的 Authorization 头不会被校验:这个代理永远使用本机保存的 Open WebUI 凭证。这只在它监听回环地址时才是安全的。',
      guideNoModels: '还不知道有哪些模型,所以下面的示例用占位 id。等后端有应答后再打开这一页。',
      guideFoot: '把任何 OpenAI 兼容客户端指向上面这个 base URL 即可。/v1/messages 给 Anthropic 客户端用且必须带 max_tokens;/v1/responses 走 Responses API。',
      epChat: 'OpenAI Chat Completions',
      epMessages: 'Anthropic Messages',
      epMessagesNote: '必须带 max_tokens',
      epResponses: 'OpenAI Responses',
      epModels: '这个代理会转发的模型',
      epUsage: '本页这些数字的来源',
      epHealth: '还活着吗',
      snipCurl: 'curl',
      snipCurlAnthropic: 'curl(Anthropic)',
      snipDsh: 'DSH 提供方配置',
      effortScan: '一键同步模型与推理等级',
      effortScanHint: '扫描后端模型,逐个档位探测每个模型能接受的 reasoning_effort,只声明真正被接受的档位,写入 ~/.dsh/settings.yaml(自动备份),并把 Open WebUI 中已删除的模型从列表移除。重启 DSH 生效。',
      effortRescan: '强制重扫',
      effortRescanHint: '忽略缓存,重新探测所有模型 - 后端新增或改名模型后使用。',
      effortScanHintShort: '逐个探测可用档位,只声明后端真正接受的 - 写入 ~/.dsh/settings.yaml(先备份)。',
      endpoints: '端点',
      effortScanPatched: '已写入:', effortScanAlready: '已有:', effortScanSkipped: '不在匹配的 provider 列表:',
      effortScanRepaired: '已修正等级:', effortScanLevels: '推理等级:',
      effortScanModelsAdded: '已添加模型:', effortScanModelsAlready: '模型已存在:',
      effortScanRemoved: '已移除（Open WebUI 中已不存在）:',
      effortScanProviderCreated: '已自动创建模型提供方:',
      effortScanSettingsCreated: '已新建 ~/.dsh/settings.yaml（DSH 下次启动时合并进 profile）。',
      effortScanDone: '无需改动。', effortScanRestart: ' - 重启 DSH 生效。',
      usage: '用量', status: '状态', today: '今天', yesterday: '昨天', month: '本月', cumulative: '累计',
      calls: '调用', inTok: '输入', outTok: '输出', cached: '缓存', latency: '平均延迟',
      cacheHit: '缓存命中', cacheHitTip: '命中 {0} / 输入 {1} tokens', cacheNote: '后端未上报缓存命中,缓存不计入统计',
      ttft: '首字延迟', ttftTip: '第一个流式分片到达的平均耗时,统计 {0} / {1} 次流式调用 - 其余调用没有分片可计时',
      reasoning: '思考', reasoningTip: '后端单独上报的推理 token。它们已包含在输出计数里,不要重复相加',
      est: '估算', estTip: '后端未回传用量,按请求大小估算的调用数',
      fail: '失败',
      m: '模型', ctx: '次数', tin: '入', tout: '出', tcached: '缓存', tavg: '平均 ms', terr: '误',
      log: '进程日志', noCalls: '该时间段暂无调用。', loading: '加载中...', others: '其他 {0} 个',
      noLog: '暂无进程输出。', copyLog: '复制', copied: '已复制', followLog: '跟随',
      saveFirst: '先填 Open WebUI 地址并保存,即可查看用量。',
      usageUnknown: '该时间段用量未知 - 读取失败({reason})。这不等于零调用。',
      usageStale: '显示的是 {ago} 前最后一次成功读取的数据 - 最新一次读取失败({reason})。',
      usageNoSummary: '代理有响应,但没有返回汇总 - 该时间段是未知,不是空的。',
      whyBusy: '上一个操作还没结束。',
      whyRunning: '代理已在运行。',
      whyNotRunning: '代理未在运行。',
      whyNoPython: '没找到 Python,没有可以安装依赖的解释器。',
      requests: '按请求明细', requestsHint: '展开后才读取最近的调用明细 - 不展开不会产生这次读取。',
      requestsNone: '代理没有返回任何单条调用记录。',
      requestsStale: '请求明细读取失败({reason}) - 下面显示的是最后一次成功读到的内容。',
      requestsStaleAgo: '请求明细已经 {ago} 没能读到了({reason}) - 下面这些行比这更旧。',
      reqOk: '正常', reqCut: '被截断',
      exportCsv: '把这份明细下载为 CSV',
      exported: '已导出 {0} 条请求为 CSV。',
      trend: '每日趋势', trendHint: '该时间段内每天的 token 量。完全没有记录的日子画成缺口,而不是当成零流量。',
      trendInsufficient: '天数还不够画趋势 - 一个点不是曲线。',
      trendZero: '这几天有调用记录,但没有 token。',
      trendGaps: '这段窗口里有 {0} / {1} 天完全没有记录 - 画成缺口,而不是零流量。',
      trendNoData: '没有记录',
      trendTip: '{0} · {1} 次调用 · {2} tokens',
      start: '启动', stop: '停止', login: '登录', open: 'Open WebUI chat2api',
      stoppedByUser: '已停止，python 进程已结束。',
      stopFailedAlive: '停止失败 - python 仍在运行:',
      stopFailedPort: '停止失败 - 端口仍有响应:',
      leftoverProcess: '上次运行遗留的进程:',
      leftoverPort: '端口已被占用，但不是本会话启动的:',
      already: '已在运行', notRunning: '未在运行',
      loginOk: '登录成功 - Open WebUI 凭据已保存。', loginFail: '登录未保存新凭据 - 请查看进程日志。',
      scanStarted: '扫描已开始 - 模型较多时需要一些时间，完成后会在这里提示。',
      scanRunning: '扫描进行中 - 完成后在这里提示结果。',
      cost: '成本', pricing: '价格表 · 每百万 tokens', currencyLbl: '货币符号',
      priceIn: '输入', priceCached: '缓存', priceOut: '输出',
      priceHint: '填写你实际支付的单价（每百万 tokens）。未填价的模型只统计、不计费。',
      unpricedNote: '还有 {0} 个模型未填价。',
    },
  }
  var i18nSig = null
  var i18nMerged = null
  function dicts() { return window.__dshOwuiI18n || {} }
  function mergedDict() {
    // FALLBACK below is the single source of truth for the panel's own strings.
    // lib/panel-i18n.js carries only host-message translations (msg) now: it used
    // to be merged OVER this object, so a stale served copy silently won and a key
    // added here never showed up.
    if (i18nMerged && i18nSig === lang) return i18nMerged
    var en = Object.assign({}, FALLBACK.en)
    i18nMerged = lang === 'zh' ? Object.assign({}, en, FALLBACK.zh) : en
    i18nSig = lang
    return i18nMerged
  }
  function t(k) {
    var m = mergedDict()
    return m[k] != null ? m[k] : k
  }
  function detectLang() {
    try {
      var s = localStorage.getItem(LS_KEY)
      if (s === 'en' || s === 'zh') return s
    } catch (e) {}
    return (/^zh/i.test(navigator.language || '') ? 'zh' : 'en')
  }
  var lang = detectLang()

  // Host replies carry English messages; translate the stable ones per locale.
  // The table lives in panel-i18n.js (msg); KEYS use ASCII '...' - the lookup
  // normalises the host's U+2026 ellipsis.
  function msgs() { return dicts().msg || { en: {}, zh: {} } }
  function normMsg(s) { return String(s).replace(/\u2026/g, '...') }
  // Host messages that embed a pid (or a list of them) cannot be exact-match keys.
  // Translate their stable prefix and keep the numbers verbatim.
  var MSG_PREFIX = [
    [/^stop failed: python still alive/i, 'stopFailedAlive'],
    [/^stop failed: something still serves/i, 'stopFailedPort'],
    [/^leftover chat2api\.py from a previous run/i, 'leftoverProcess'],
    [/^something already serves/i, 'leftoverPort'],
  ]
  function trMsg(s) {
    if (typeof s !== 'string' || !s) return s
    var MSG = msgs()
    var d = (MSG[lang] || MSG.en)[normMsg(s)]
    if (d !== undefined) return d
    for (var i = 0; i < MSG_PREFIX.length; i++) {
      if (MSG_PREFIX[i][0].test(s)) return t(MSG_PREFIX[i][1]) + s.replace(MSG_PREFIX[i][0], '')
    }
    return s
  }
  function setLang(l) {
    lang = l
    try { localStorage.setItem(LS_KEY, l) } catch (e) {}
    renderAll()
  }

  // Styles come from lib/panel.css, served by the host at
  // /dsh-owui-chat2api/panel.css and injected via tapIndex as a <link>.

  // ---- static chrome: pill + panel shell (overlay) / plain panel (embedded) ----
  var btn = null
  var dotEl = null
  var panel = document.createElement('div')
  if (mode === 'overlay') panel.id = 'dsh-owui-panel' // embedded shares the CSS via .ow-panel, no id
  panel.className = 'ow-panel'
  panel.innerHTML =
    '<div class="ow-hd">' +
      '<div class="ow-hd-t"><div class="ow-hd-title"></div><div class="ow-hd-sub"></div></div>' +
      '<div class="ow-hd-actions"><span class="ow-lang" role="button" tabindex="0"></span><span class="ow-close" role="button" tabindex="0">&times;</span></div>' +
    '</div>' +
    '<div class="ow-notice" style="display:none"></div>' +
    '<div class="ow-body">' +
      // One page at a time. The home screen carries the state and the big doors to
      // everything else; each sub-view is a full page with a back control. Seven
      // sections stacked in a 468px sidebar was the reason everything needed
      // scrolling: the guide alone was twice the viewport.
      '<section class="ow-sec ow-home" data-sec="home"></section>' +
      '<section class="ow-sec" data-sec="usage" hidden></section>' +
      '<section class="ow-sec" data-sec="models" hidden></section>' +
      '<section class="ow-sec" data-sec="guide" hidden></section>' +
      '<section class="ow-sec" data-sec="config" hidden></section>' +
      '<section class="ow-sec" data-sec="log" hidden></section>' +
    '</div>'
  var tracked = [] // [el, type, fn] pairs to undo in destroy()
  function track(el, type, fn) { el.addEventListener(type, fn); tracked.push([el, type, fn]); return fn }

  if (mode === 'overlay') {
    btn = document.createElement('button')
    btn.id = 'dsh-owui-btn'
    btn.className = 'ow-pill'
    btn.type = 'button'
    btn.innerHTML = '<span class="ow-pill-dot"></span><span class="ow-pill-lbl">OWUI</span>'
    btn.title = t('open')
    document.body.appendChild(btn)
    dotEl = btn.querySelector('.ow-pill-dot')
    document.body.appendChild(panel)
  } else {
    // Embedded (sidebar tab): always "open", no pill, no close button.
    panel.classList.add('open', 'ow-embedded')
    var closeEl0 = panel.querySelector('.ow-close')
    if (closeEl0) closeEl0.remove()
    ;(mountEl || document.body).appendChild(panel)
  }

  // Anchor the overlay to the DSH content scroller (wSkVaW_scrollBody) instead
  // of the raw viewport: the pill must sit inside the app area (below the top
  // bar), not under the window close button. The scroller is re-resolved on
  // every call - this script may run before the app mounts it - and the boot
  // poll re-anchors until the real shell exists.
  function findShell() {
    try {
      var el = document.querySelector('[class*="scrollBody"]')
      if (el && el.appendChild) return el
    } catch (e) {}
    if (!findShell._warned) {
      findShell._warned = true
      console.warn('[dsh-owui-chat2api] DSH scroll container not found; overlay anchored to body')
    }
    return document.body
  }
  function anchorOverlay() {
    try {
      var s = findShell()
      var r = s.getBoundingClientRect()
      if (!r || !r.width || !r.height) return false
      // Set ONLY top + right (never left): a fixed box with left AND right and
      // an auto width stretches instead of fitting its content, which collapses
      // the pill and forces its label out of view. Width stays content-sized.
      var gap = 28
      var rightAir = Math.round((window.innerWidth - r.right) + gap)
      btn.style.right = rightAir + 'px'
      btn.style.top = String(Math.round(r.top + 10)) + 'px'
      btn.style.left = ''
      panel.style.right = rightAir + 'px'
      panel.style.top = String(Math.round(r.top + 56)) + 'px'
      panel.style.left = ''
      watchShell(s)
      return true
    } catch (e) { return false /* keep the CSS fallback */ }
  }
  if (mode === 'overlay') track(window, 'resize', anchorOverlay)

  // Event-driven re-anchor on shell size changes (sidebar collapse, window
  // resize handled above): one ResizeObserver on the real scroller, re-armed
  // whenever anchorOverlay sees a (possibly remounted) shell. No timer needed.
  var shellObserver = null
  var observedShell = null
  function watchShell(s) {
    if (observedShell === s) return
    observedShell = s
    if (shellObserver) { try { shellObserver.disconnect() } catch (e) {} shellObserver = null }
    if (typeof ResizeObserver === 'undefined' || s === document.body) return
    try {
      shellObserver = new ResizeObserver(function () { if (!document.hidden) anchorOverlay() })
      shellObserver.observe(s)
    } catch (e) { shellObserver = null }
  }

  var secHome = panel.querySelector('[data-sec="home"]')
  var secConfig = panel.querySelector('[data-sec="config"]')
  var secUsage = panel.querySelector('[data-sec="usage"]')
  var secModels = panel.querySelector('[data-sec="models"]')
  var secGuide = panel.querySelector('[data-sec="guide"]')
  var secLog = panel.querySelector('[data-sec="log"]')
  var secNotice = panel.querySelector('.ow-notice')

  // ---- navigation ----
  // 'home' is the only view that is not a single section: it owns the state card
  // and the tiles. Everything else shows exactly one section. Kept in memory, not
  // localStorage: a fresh sidebar tab should open on the overview, not on whatever
  // page was left behind.
  var view = 'home'
  var VIEW_SEC = { home: secHome, usage: secUsage, models: secModels, guide: secGuide, config: secConfig, log: secLog }
  function applyView() {
    for (var k in VIEW_SEC) {
      if (!VIEW_SEC[k]) continue
      if (k === view) VIEW_SEC[k].removeAttribute('hidden')
      else VIEW_SEC[k].setAttribute('hidden', '')
    }
    panel.setAttribute('data-view', view)
  }
  // Bring the top of the panel into view when switching pages. The panel lives in
  // the app's own scroller (sidebar tab body or overlay popup), so the nearest
  // scrollable ancestor is reset - never the window, which belongs to the chat.
  function scrollPanelTop() {
    try {
      var el = panel.parentElement
      while (el && el !== document.body) {
        if (el.scrollHeight > el.clientHeight + 24) { el.scrollTop = 0; return }
        el = el.parentElement
      }
    } catch (e) { /* non-fatal */ }
  }
  function navTo(next) {
    if (next !== view && VIEW_SEC[next]) {
      view = next
      renderAll()
      scrollPanelTop()
    }
  }
  // One delegated listener: every view re-renders its own DOM, so per-button
  // listeners on the tiles/back control would be lost on the next poll.
  track(panel, 'click', function (e) {
    var tgt = e.target
    var nav = tgt && tgt.closest ? tgt.closest('[data-view],[data-back]') : null
    if (!nav) return
    if (nav.hasAttribute('data-back')) navTo('home')
    else navTo(nav.getAttribute('data-view'))
  })

  // Click the pill toggles the panel; click anywhere outside closes it.
  if (mode === 'overlay') {
    track(btn, 'click', function () {
      var willOpen = !panel.classList.contains('open')
      panel.classList.toggle('open')
      if (willOpen) poll() // catch up immediately when the panel opens
      anchorOverlay()
    })
    track(btn, 'keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); btn.click() } })
    track(document, 'pointerdown', function (e) {
      if (!panel.classList.contains('open')) return
      if (panel.contains(e.target) || btn.contains(e.target)) return
      panel.classList.remove('open')
    })
  }
  var closeEl = panel.querySelector('.ow-close')
  if (closeEl) track(closeEl, 'click', function () { panel.classList.remove('open') })
  var langEl = panel.querySelector('.ow-lang')
  if (langEl) track(langEl, 'click', function () { setLang(lang === 'zh' ? 'en' : 'zh') })
  // role="button" affordances: Enter/Space activate like a click (keyboard a11y)
  ;[[closeEl, function () { panel.classList.remove('open') }], [langEl, function () { setLang(lang === 'zh' ? 'en' : 'zh') }]].forEach(function (pair) {
    if (!pair[0]) return
    track(pair[0], 'keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pair[1]() }
    })
  })

  // ---- state ----
  var snap = null
  var form = null
  var busy = false
  var banner = ''
  var bannerType = ''
  var bannerAt = 0
  var logOpen = (function () { try { return localStorage.getItem('dsh-owui-logopen') === '1' } catch (e) { return false } })()
  // Price editor folds up like the log by default; remember a manual expand.
  var priceOpen = (function () { try { return localStorage.getItem('dsh-owui-priceopen') === '1' } catch (e) { return false } })()
  // The per-request table is the expensive read (one row per call, not one per
  // model), so it only loads while the user has it open - and it remembers that.
  var detailOpen = (function () { try { return localStorage.getItem('dsh-owui-detailopen') === '1' } catch (e) { return false } })()
  var DETAIL_LIMIT = 50
  var recent = null
  var recentErr = ''
  var recentAt = 0
  // Follow the newest output by default; remember a manual toggle.
  var logFollow = (function () {
    try {
      if (localStorage.getItem('dsh-owui-logfollow') !== null) return localStorage.getItem('dsh-owui-logfollow') === '1'
    } catch (e) { /* ignore */ }
    return true
  })()
  var range = 'today'
  var usage = null
  // The model page's own read. Separate from `usage` because it answers a different
  // question and is refreshed on its own schedule: usage is polled every few seconds,
  // while the model table only changes when the user acts.
  var models = null
  var modelsErr = ''
  var modelsAt = 0
  var modelsBusy = '' // id of the model currently being toggled
  // When the usage currently on screen was actually read, and why the last read
  // failed ('' = it succeeded). These two drive the stale marker: a failed poll
  // must not silently keep painting yesterday's numbers as if they were current,
  // and it must not wipe them either - "out of date, last read 40 s ago" is the
  // truthful middle, and it is what tells a user whether to trust the screen.
  var usageAt = 0
  var usageErr = ''
  var loadSeq = 0 // bumped per loadUsage; stale (superseded) responses are dropped
  var seenLoginAt = 0 // last login result already surfaced as a notice
  var seenScanAt = 0 // last effort-scan result already surfaced as a notice
  var seenDepsAt = 0 // last dependency-install result already surfaced as a notice

  function setBanner(m, type) { banner = trMsg(m); bannerType = type || ''; bannerAt = Date.now() }

  // ---- one shared notification language ----
  // Every message the panel shows (transient notice bar, save result, effort
  // scan result, diagnostics note) uses the same .ow-note box: an icon chip in
  // a coloured ring, coloured text, and a tinted background/border, with the
  // same four severities (ok / warn / err / info). This is what keeps the
  // "several different system notifications" feeling coordinated.
  var NOTE_IC = { ok: '\u2713', warn: '\u26A0', err: '\u2715', info: '\u2139' }
  function noteType(t) { return (t === 'ok' || t === 'warn' || t === 'err' || t === 'info') ? t : 'info' }
  function noteHtml(m, type) {
    var ty = noteType(type)
    return '<div class="ow-note ow-note-' + ty + '">' +
      '<span class="ow-note-ic">' + NOTE_IC[ty] + '</span>' +
      '<span class="ow-note-tx">' + esc(String(m == null ? '' : m)) + '</span></div>'
  }
  // Fallback severity guess from the raw host message only when a caller did
  // not pass an explicit type. Callers pass the explicit type where they know
  // the true semantics; this merely avoids a bare/inconsistent default.
  function noteOf(m) {
    if (!m) return 'info'
    if (/fail|error|crash|unreach|refus|denied|could not|not found|invalid|missing|spawn|timed out/i.test(m)) return 'err'
    if (/exited|stopped|already|not set|not running|skip|cached|deprecat|attention|background|starting|login|warn/i.test(m)) return 'warn'
    return 'ok'
  }

  function api(p, opts) {
    // The host refuses state-changing calls that carry a browser Origin but no
    // custom header (lib/http-guard.js): the marker makes the request non-simple
    // so a cross-site caller must pass a preflight it cannot pass. Same-origin
    // fetches from this panel are unaffected by the preflight cost.
    var o = Object.assign({}, opts || {})
    o.headers = Object.assign({ 'X-Requested-With': 'dsh-owui' }, o.headers || {})
    return fetch(ROUTE + '/api/' + p, o).then(function (r) {
      return r.text().then(function (txt) {
        if (!txt) return { ok: false, message: 'API ' + p + ' answered HTTP ' + r.status + ' with an empty body' }
        try { return JSON.parse(txt) } catch (e) { return { ok: false, message: 'API ' + p + ' returned non-JSON (HTTP ' + r.status + '): ' + txt.slice(0, 120) } }
      })
    })
  }

  function safeRefresh() { try { refreshDynamic() } catch (e) {} }

  function poll() {
    api('status').then(function (r) {
      snap = r || snap
      if (form === null && r && r.config) { form = Object.assign({}, r.config); renderConfigRegion() }
      // Login flow result: the host reports one result per login attempt via
      // /api/status; surface it as a notice the first time it is seen (within
      // 10 minutes, so a page reopened hours later does not replay stale news).
      var lg = r && r.login
      if (lg && lg.resultAt && lg.resultAt !== seenLoginAt) {
        seenLoginAt = lg.resultAt
        if (Date.now() - lg.resultAt < 600000 && !busy) {
          setBanner(lg.result === 'ok' ? t('loginOk') : t('loginFail'), lg.result === 'ok' ? 'ok' : 'warn')
        }
      }
      // Effort scan: same one-shot result pattern. While the scan is running
      // keep a steady "running" info notice visible (poll re-sets it; the
      // banner auto-clear only wipes it when no scan is running).
      var sc = r && r.effortScan
      if (sc && sc.resultAt && sc.resultAt !== seenScanAt) {
        seenScanAt = sc.resultAt
        if (Date.now() - sc.resultAt < 600000 && !busy) {
          if (sc.result && sc.result.ok === false) setBanner(trMsg(sc.result.message) || t('effortScanDone'), 'err')
          else if (sc.result) announceScanResult(sc.result)
        }
      }
      if (sc && sc.running && !banner && !busy) setBanner(t('scanRunning'), 'info')
      // Dependency install: same one-shot result pattern. While it runs, keep a
      // steady info notice (the install can take minutes, and the process log is
      // the place to watch the actual pip output).
      var dpi = r && r.depsInstall
      if (dpi && dpi.resultAt && dpi.resultAt !== seenDepsAt) {
        seenDepsAt = dpi.resultAt
        if (Date.now() - dpi.resultAt < 600000) {
          if (dpi.result === 'fail') setBanner(t('installDepsFailed') + ' ' + (trMsg(dpi.message) || ''), 'err')
          else if (dpi.result === 'ok') setBanner(t('installDepsDone'), 'ok')
        }
      }
      if (dpi && dpi.running && !banner && !busy) setBanner(t('installDepsRunning'), 'info')
      if (banner && !busy && Date.now() - bannerAt > 6000) { banner = ''; bannerType = '' }
      safeRefresh()
    }).catch(function (e) { /* keep last */ })
  }

  function loadUsage() {
    var my = ++loadSeq
    api('usage?range=' + encodeURIComponent(range)).then(function (r) {
      if (my !== loadSeq) return // a newer range request superseded this one
      if (!r || r.ok === false) {
        // Keep whatever is on screen, but mark it: a failed refresh is not a
        // reason to blank the card, and it is certainly not a reason to leave
        // the old numbers looking freshly measured.
        usageErr = (r && r.message) || 'usage endpoint unreachable'
        refreshUsage()
        return
      }
      usage = r; usageErr = ''; usageAt = Date.now()
      if (!prices) loadPricesData() // first successful usage load: fetch the price table too
      loadRecent()
      refreshUsage()
    }).catch(function (e) {
      if (my !== loadSeq) return
      usageErr = String((e && e.message) || e || 'usage endpoint unreachable')
      refreshUsage()
    })
  }

  // The per-request table asks the proxy for range=recent, which is a different
  // query (individual rows, newest first) and not a view of the range tabs above
  // it. It is loaded on demand - open the fold, and it reads once and then with
  // every usage refresh - because it is the only request whose cost grows with
  // the number of calls rather than the number of models.
  function loadRecent() {
    if (!detailOpen) return
    api('usage?range=recent&limit=' + DETAIL_LIMIT).then(function (r) {
      if (!r || r.ok === false) {
        // Same rule as the summary: keep the rows on screen, mark them old.
        recentErr = (r && r.message) || 'request list unreachable'
        refreshReqBody()
        return
      }
      recent = Array.isArray(r.rows) ? r.rows : []
      recentErr = ''
      recentAt = Date.now()
      refreshReqBody()
    }).catch(function (e) {
      recentErr = String((e && e.message) || e || 'request list unreachable')
      refreshReqBody()
    })
  }

  // ---- the model page ----
  // One read, three sources joined host-side (backend / probe cache / settings). The
  // panel cannot read any of them itself: the proxy is only reachable from the host
  // process, the probe cache lives in the usage DB, and settings.yaml is a host file.
  var modelsLoaded = false
  function loadModels(force) {
    if (modelsLoaded && !force) return
    modelsLoaded = true
    api('models?range=today').then(function (r) {
      if (!r || r.ok === false) {
        // Keep whatever is on screen and label it, exactly like the usage card: a
        // failed read is not an empty backend, and blanking the table would hide the
        // switches the user is in the middle of using.
        modelsErr = (r && r.message) || 'model list unreachable'
        renderModelsRegion()
        return
      }
      models = r
      modelsErr = ''
      modelsAt = Date.now()
      renderModelsRegion()
      // The guide's snippets name a model the backend serves, so they cannot be
      // final until this read lands. Re-rendering only the model table would leave
      // the guide stuck on its "no model known yet" placeholder for good.
      renderGuideRegion()
    }).catch(function (e) {
      modelsErr = String((e && e.message) || e || 'model list unreachable')
      renderModelsRegion()
    })
  }

  // Switch one model on or off. The row's own button is the only affordance, and it
  // is disabled while its request is in flight - a second click while the first is
  // still writing settings.yaml would race the same document.
  function toggleModel(id, enabled) {
    if (modelsBusy) return
    modelsBusy = id
    renderModelsRegion()
    api('model-toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, enabled: enabled }),
    }).then(function (r) {
      modelsBusy = ''
      if (!r || r.ok === false) {
        setBanner((r && r.message) || t('modelToggleFailed'), 'err')
        renderModelsRegion()
        safeRefresh()
        return
      }
      if (r.models) models = r.models
      // The switch writes settings.yaml, which DSH reads at startup: say that out
      // loud rather than letting the user assume it took effect for the next request.
      setBanner(r.written ? (enabled ? t('modelEnabled') : t('modelDisabled')) : t('modelUnchanged'), r.written ? 'ok' : 'info')
      renderModelsRegion()
      // Switching a model off removes it from the guide's snippets, so the guide
      // has to be redrawn with the same answer the table just got.
      renderGuideRegion()
      safeRefresh()
    }).catch(function (e) {
      modelsBusy = ''
      setBanner(String((e && e.message) || e || t('modelToggleFailed')), 'err')
      renderModelsRegion()
      safeRefresh()
    })
  }

  // ---- the model page ----
  // One row per model the backend serves, with the three facts that are easy to
  // confuse kept visibly apart: is it declared to DSH, did the user switch it off, and
  // what did the probe say it accepts. A model that is served but not declared is
  // "missing" (run the sync); one the user switched off is "disabled" on purpose.
  function renderModelsRegion() {
    // Same rule as the usage card: never rebuild the DOM under a focused input.
    var ae = document.activeElement
    if (ae && secModels.contains(ae) && ae.tagName === 'INPUT') return
    var cfg = (snap && snap.config) || form || null
    var cfgReady = Boolean(cfg && String(cfg.baseUrl || '').trim())
    if (!cfgReady) {
      secModels.innerHTML = viewHead('models', t('models')) +
        '<div class="ow-card"><p class="ow-muted">' + esc(t('saveFirst')) + '</p></div>'
      return
    }
    var data = models
    var rows = (data && data.rows) || []
    var body = ''
    // The sync controls belong next to the table they rewrite, not in settings: a
    // control that changes the model list is a model action, and a reader who has
    // to leave the page to find it will not find it.
    body += '<div class="ow-models-top"><div class="ow-models-k">' +
      '<b>' + esc(data ? String(rows.length) : '\u2014') + '</b><span>' + esc(t('modelsUnit')) + '</span></div>' +
      '<div class="ow-flex ow-gap">' +
        '<button class="ow-btn" data-effort-scan="1" type="button"' + (busy ? ' disabled' : '') + '>' + ic('refresh') + esc(t('effortScan')) + '</button>' +
        '<button class="ow-btn ow-btn-ghost" data-effort-force="1" type="button" title="' + esc(t('effortRescanHint')) + '"' + (busy ? ' disabled' : '') + '>' + ic('bolt') + esc(t('effortRescan')) + '</button>' +
      '</div></div>' +
      '<p class="ow-hint ow-models-hint" title="' + esc(t('effortScanHint')) + '">' + esc(t('effortScanHintShort')) + '</p>'
    // Per-source honesty: name exactly which read failed, instead of showing a shorter
    // table and letting the reader guess why a model is missing.
    if (modelsErr) {
      // Two different sentences: a read that has never succeeded has no older table to
      // point at, so "the list has not been readable for {ago}" would be a lie there.
      var staleMsg = modelsAt
        ? t('modelsStale').replace('{ago}', fmtDur(Date.now() - modelsAt)).replace('{reason}', modelsErr)
        : t('modelsUnreadable').replace('{reason}', modelsErr)
      body += noteHtml(staleMsg, 'warn')
    } else if (!data) {
      body += '<p class="ow-muted">' + esc(t('loading')) + '</p>'
    }
    if (data) {
      var src = data.sources || {}
      var failed = []
      if (src.models && src.models.ok === false) failed.push(t('srcBackend') + ' (' + src.models.message + ')')
      if (src.efforts && src.efforts.ok === false) failed.push(t('srcProbe') + ' (' + src.efforts.message + ')')
      if (src.usage && src.usage.ok === false) failed.push(t('srcUsage') + ' (' + src.usage.message + ')')
      if (src.settings && src.settings.ok === false) failed.push(t('srcSettings') + ' (' + src.settings.message + ')')
      if (failed.length) {
        body += noteHtml(t('modelsPartial').replace('{0}', failed.join(', ')), 'warn')
      }
      if (!rows.length) {
        // An empty table after a successful backend read is a real answer: the backend
        // serves nothing. It is not the same as "I could not read it", which the
        // note above already covered.
        body += '<p class="ow-muted">' + esc(t('modelsNone')) + '</p>'
      } else {
        body += '<div class="ow-models">'
        for (var i = 0; i < rows.length; i++) {
          var r = rows[i]
          // Levels: null means the probe never ran, [] means it ran and the backend
          // accepted nothing. Those are different sentences, so they get different words.
          var lv
          if (r.levels === null || r.levels === undefined) lv = '<span class="ow-model-unknown">' + esc(t('levelsUnknown')) + '</span>'
          else if (!r.levels.length) lv = '<span class="ow-model-none">' + esc(t('levelsNone')) + '</span>'
          else lv = '<span class="ow-model-lv">' + r.levels.map(function (l) { return esc(l) }).join(' · ') + '</span>'
          // Context length: null means the backend did not publish it, which is not 0.
          var ctx = r.contextLength === null || r.contextLength === undefined
            ? '<span class="ow-model-unknown">' + esc(t('contextUnknown')) + '</span>'
            : fmtC(r.contextLength)
          var usageCell = r.usageKnown ? fmtC(r.calls) : '<span class="ow-model-unknown">' + esc(t('noRecord')) + '</span>'
          // One button per row, labelled by what the click will DO, and disabled while
          // its own request is in flight so two clicks cannot race the same document.
          var busyRow = modelsBusy === r.id
          var btnLbl = r.disabled ? t('enable') : t('disable')
          var btn = '<button type="button" class="ow-log-btn ow-model-btn' + (r.disabled ? ' on' : '') + '"' +
            ' data-model-toggle="' + esc(r.id) + '" data-model-enable="' + (r.disabled ? '1' : '0') + '"' +
            (busyRow ? ' disabled' : '') + ' title="' + esc(busyRow ? t('working') : (r.disabled ? t('enableHint') : t('disableHint'))) + '">' +
            esc(busyRow ? '\u2026' : btnLbl) + '</button>'
          var title = r.id
          if (r.ownedBy) title += ' · ' + r.ownedBy
          if (r.declared) title += ' · ' + t('declaredToDsh')
          else if (!r.disabled) title += ' · ' + t('notDeclared')
          // Two lines per model instead of five narrow columns: at 468px the old
          // single-line grid wrapped every cell. Name + action on the first line,
          // then the facts as chips that wrap on their own.
          body += '<div class="ow-mrow' + (r.disabled ? ' off' : '') + '">' +
            '<div class="ow-mrow-top"><span class="ow-mrow-nm" title="' + esc(title) + '">' + esc(r.name || r.id) + '</span>' + btn + '</div>' +
            '<div class="ow-mrow-tags">' +
              '<span class="ow-chip ' + (r.declared ? 'ok' : 'warn') + '">' + esc(r.declared ? t('declared') : t('notDeclaredChip')) + '</span>' +
              (r.disabled ? '<span class="ow-chip warn">' + esc(t('disabledChip')) + '</span>' : '') +
              '<span class="ow-chip">' + esc(t('context')) + ' ' + ctx + '</span>' +
              '<span class="ow-chip">' + esc(t('levels')) + ' ' + lv + '</span>' +
              '<span class="ow-chip">' + esc(t('todayCalls')) + ' ' + usageCell + '</span>' +
            '</div>' +
            '</div>'
        }
        body += '</div>'
        // Declared but no longer served: these exist only in settings.yaml, and the next
        // sync will prune them. Worth naming, because the user cannot see them anywhere
        // else - the table above is built from what the backend serves.
        var stale = data.stale || []
        if (stale.length) {
          body += '<p class="ow-muted ow-model-stale">' + esc(t('modelsStaleDecl').replace('{0}', stale.length).replace('{1}', stale.join(', '))) + '</p>'
        }
        var hint = t('modelsHint')
        if (data.settingsPath) hint += ' ' + t('modelsSettingsPath').replace('{0}', data.settingsPath)
        body += '<p class="ow-hint ow-model-foot">' + esc(hint) + '</p>'
      }
    }
    secModels.innerHTML = viewHead('models', t('models')) +
      '<div class="ow-card ow-models-card">' + body + '</div>'
    secModels.querySelectorAll('button[data-model-toggle]').forEach(function (b) {
      b.addEventListener('click', function () {
        toggleModel(b.getAttribute('data-model-toggle'), b.getAttribute('data-model-enable') === '1')
      })
    })
    var es = secModels.querySelector('[data-effort-scan="1"]')
    if (es) es.addEventListener('click', function () { doEffortScan(false) })
    var esf = secModels.querySelector('[data-effort-force="1"]')
    if (esf) esf.addEventListener('click', function () { doEffortScan(true) })
  }

  // ---- the connection guide ----
  // Every address and model id on this page comes from the live config and the
  // backend's current model list, so a snippet can be pasted and run as it stands.
  // The two caveats are stated where they apply rather than in a footnote: the proxy
  // does not check the Authorization header it receives (harmless only while bound
  // to loopback), and a model switched off on the model page is not offered here.
  var guideSnip = 0
  function renderGuideRegion() {
    var ae = document.activeElement
    if (ae && secGuide.contains(ae) && ae.tagName === 'INPUT') return
    var cfg = (snap && snap.config) || form || null
    var cfgReady = Boolean(cfg && String(cfg.baseUrl || '').trim())
    if (!cfgReady) {
      secGuide.innerHTML = viewHead('guide', t('guide')) +
        '<div class="ow-card"><p class="ow-muted">' + esc(t('saveFirst')) + '</p></div>'
      return
    }
    // Only models a client can actually call: the ones the backend serves and the
    // user has not switched off.
    var ids = []
    if (models && models.rows) {
      for (var i = 0; i < models.rows.length; i++) {
        if (!models.rows[i].disabled) ids.push(models.rows[i].id)
      }
    }
    var g = connectGuide(cfg, { models: ids })
    var body = ''

    // The address first: it is the one thing every client needs and the one thing a
    // written-out guide gets wrong.
    body += '<div class="ow-guide-base"><code class="ow-guide-url">' + esc(g.base) + '</code>' +
      '<button type="button" class="ow-log-btn" data-guide-copy="' + esc(g.base) + '" title="' + esc(t('copyLog')) + '">' + ic('copy') + '</button></div>'
    if (g.wildcard) body += noteHtml(t('guideWildcard').replace('{0}', g.bindHost), 'info')

    // Caveats before the snippets: a reader who copies first and reads later has
    // already missed the one that matters.
    for (var w = 0; w < g.warnings.length; w++) {
      if (g.warnings[w].id === 'exposed') {
        body += noteHtml(t('guideExposed').replace('{0}', g.bindHost).replace('{1}', g.port), 'warn')
      }
      if (g.warnings[w].id === 'no-auth') body += noteHtml(t('guideNoAuth'), 'info')
    }
    if (!ids.length) body += noteHtml(t('guideNoModels'), 'info')

    // The endpoint table is reference, not an action: collapsed by default it costs
    // one line instead of six, and a reader who wants it opens it.
    var eps = ''
    for (var e = 0; e < g.endpoints.length; e++) {
      var ep = g.endpoints[e]
      eps += '<div class="ow-guide-ep"><span class="ow-guide-m">' + esc(ep.method) + '</span>' +
        '<span class="ow-guide-p">' + esc(ep.path) + '</span>' +
        '<span class="ow-guide-w">' + esc(t(ep.what)) + (ep.note ? ' · ' + esc(t(ep.note)) : '') + '</span></div>'
    }
    body += '<details class="ow-fold ow-fold-pill ow-guide-more"><summary>' + esc(t('endpoints')) +
      '<span class="ow-guide-n">' + String(g.endpoints.length) + '</span></summary>' +
      '<div class="ow-guide-eps">' + eps + '</div></details>'

    // Snippets as tabs. Three stacked code blocks made this page ~900px tall, and a
    // reader only ever copies one of them; tabs cut the page by two thirds.
    var snips = g.snippets || []
    if (snips.length) {
      if (guideSnip >= snips.length) guideSnip = 0
      var tabs = '<div class="ow-snip-tabs">'
      for (var s = 0; s < snips.length; s++) {
        tabs += '<button type="button" class="ow-snip-tab' + (s === guideSnip ? ' on' : '') + '" data-snip="' + s + '">' + esc(t(snips[s].title)) + '</button>'
      }
      var sn = snips[guideSnip]
      body += tabs + '</div><div class="ow-guide-snip"><div class="ow-guide-snip-h"><span>' + esc(t(sn.title)) + '</span>' +
        '<button type="button" class="ow-log-btn" data-guide-copy="' + esc(sn.body) + '" title="' + esc(t('copyLog')) + '">' + ic('copy') + '</button></div>' +
        '<pre class="ow-guide-code">' + esc(sn.body) + '</pre></div>'
    }

    body += '<p class="ow-hint ow-guide-foot">' + esc(t('guideFoot')) + '</p>'

    secGuide.innerHTML = viewHead('guide', t('guide')) +
      '<div class="ow-card ow-guide-card">' + body + '</div>'
    secGuide.querySelectorAll('button[data-guide-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        copyText(b.getAttribute('data-guide-copy'))
        setBanner(t('copied'), 'ok')
        safeRefresh()
      })
    })
    secGuide.querySelectorAll('button[data-snip]').forEach(function (b) {
      b.addEventListener('click', function () {
        guideSnip = Number(b.getAttribute('data-snip')) || 0
        renderGuideRegion()
      })
    })
  }

  // Manual price table (host keeps it in <DSH_HOME>): drives the cost column
  // and the editor under the dashboard. Null until the first load lands.
  var prices = null
  function loadPricesData() {
    api('prices').then(function (r) {
      prices = (r && r.prices) ? { currency: r.currency || '¥', prices: r.prices } : { currency: '¥', prices: {} }
      refreshUsage()
    }).catch(function () { prices = { currency: '¥', prices: {} } })
  }
  function savePricesAction() {
    var cur = secUsage.querySelector('[data-price-currency="1"]')
    var base = (prices && prices.prices) || {}
    var merged = {}
    for (var k in base) merged[k] = Object.assign({}, base[k])
    var ok = true
    secUsage.querySelectorAll('input[data-pm]').forEach(function (el) {
      var m = el.getAttribute('data-pm')
      var f = el.getAttribute('data-pf')
      var v = String(el.value || '').trim()
      if (v === '') { if (merged[m]) delete merged[m][f]; return } // cleared field = remove
      var n = Number(v)
      if (!isFinite(n) || n < 0) { ok = false; return }
      merged[m] = merged[m] || {}
      merged[m][f] = n
    })
    if (!ok) { setBanner(trMsg('prices must be non-negative numbers'), 'err'); return }
    withBusy(api('prices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currency: cur ? cur.value.trim() : '', prices: merged }) }).then(function (r) {
      if (r && r.prices) prices = { currency: r.currency || '¥', prices: r.prices }
      setBanner(t('saved'), 'ok')
      loadUsage()
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }))
  }

  // ---- actions (busy can never wedge the buttons) ----
  function withBusy(fn, timeoutMs) {
    busy = true; banner = ''; safeRefresh()
    var cleared = false
    var guard = setTimeout(function () {
      if (!cleared) { cleared = true; busy = false; safeRefresh() }
    }, timeoutMs || 8000)
    Promise.resolve().then(fn).then(function () { safeRefresh() }).finally(function () {
      clearTimeout(guard)
      if (cleared) return
      cleared = true; busy = false; safeRefresh()
    })
  }
  function doSave() {
    // Checked here rather than host-side only: the host falls back to the default on
    // a nonsense value, and a silent fallback would look like the save worked while
    // keeping a different number than the one on screen.
    if (form && form.retentionDays !== undefined && form.retentionDays !== '') {
      var rd = String(form.retentionDays).trim()
      // setBanner only stores the message; the notice bar is redrawn by a refresh, so
      // this early return has to ask for one or the refusal would be invisible.
      if (!/^\d+$/.test(rd)) { setBanner(t('retentionInvalid'), 'err'); safeRefresh(); return }
      form = Object.assign({}, form, { retentionDays: Number(rd) })
    }
    withBusy(api('config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form || {}) }).then(function (r) {
      snap = r || snap
      var bad = r && r.startResult && !r.startResult.ok
      if (r && r.config) { form = Object.assign({}, r.config); renderConfigRegion() }
      // A save that the host had to refuse (fields owned by the plugin settings row)
      // reports the field names instead of claiming success.
      var refused = (r && Array.isArray(r.refused)) ? r.refused : []
      if (refused.length) {
        setBanner(t('refusedByRow').replace('{fields}', refused.join(', ')), 'err')
        return
      }
      // feedback rides the sticky notice bar, right up where it is always visible
      setBanner(bad ? (r.startResult.message || t('save')) : t('saved'), bad ? 'err' : 'ok')
      if (!bad) loadUsage()
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }))
  }
  function doConfirmDir() {
    // Confirming records a fingerprint of chat2api.py, which is what allows a
    // custom directory to run at all (lib/config.js only executes a custom dir
    // whose script still hashes to the confirmed value). The save above only
    // stores the path; without this the host keeps using the bundled copy.
    withBusy(api('confirm-dir', { method: 'POST' }).then(function (r) {
      if (!r || !r.ok) { setBanner(trMsg(r && r.message) || t('dirConfirm'), 'err'); return }
      snap = Object.assign({}, snap || {}, { config: r.config, chat2apiDirInfo: r.chat2apiDirInfo })
      if (r.config) form = Object.assign({}, r.config)
      renderConfigRegion()
      setBanner(t('dirConfirmed'), 'ok')
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }))
  }
  function doEffortScan(force) {
    // Async response pattern (same as start/login): the POST returns at once
    // and the scan runs on the host; the final result arrives through the
    // status poll and is announced by announceScanResult() there. The short
    // busy window only covers the POST round-trip. Double clicks are refused
    // by the host guard ("a scan is already running").
    withBusy(function () {
      setBanner(t('scanStarted'), 'info')
      return api(force ? 'effort-scan-force' : 'effort-scan', { method: 'POST' }).then(function (r) {
        if (!r || !r.ok) setBanner(trMsg(r && r.message) || (t('effortScan') + '?'), 'err')
      }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') })
    })
  }
  function announceScanResult(res) {
    var bits = []
    if (res.providerCreated) bits.push(t('effortScanProviderCreated') + ' ' + (res.providerName || ''))
    if (res.settingsCreated) bits.push(t('effortScanSettingsCreated'))
    if (res.modelsRemoved && res.modelsRemoved.length) bits.push(t('effortScanRemoved') + ' ' + res.modelsRemoved.join(', '))
    if (res.modelsAdded && res.modelsAdded.length) bits.push(t('effortScanModelsAdded') + ' ' + res.modelsAdded.join(', '))
    if (res.modelsAlready && res.modelsAlready.length) bits.push(t('effortScanModelsAlready') + ' ' + res.modelsAlready.join(', '))
    if (res.added && res.added.length) bits.push(t('effortScanPatched') + ' ' + res.added.join(', '))
    if (res.repaired && res.repaired.length) bits.push(t('effortScanRepaired') + ' ' + res.repaired.join(', '))
    if (res.already && res.already.length) bits.push(t('effortScanAlready') + ' ' + res.already.join(', '))
    if (res.skipped && res.skipped.length) bits.push(t('effortScanSkipped') + ' ' + res.skipped.join(', '))
    // Which levels each model actually accepted: the whole point of the scan, and
    // the only way to see why a model offers fewer levels than another.
    if (res.levels) {
      var lv = Object.keys(res.levels).map(function (m) { return m + '=' + res.levels[m].join('/') })
      if (lv.length) bits.push(t('effortScanLevels') + ' ' + lv.join('; '))
    }
    var done = bits.length ? bits.join('\n') + (res.changed ? t('effortScanRestart') : '') : t('effortScanDone')
    setBanner(done, res.verify ? 'warn' : (res.changed ? 'ok' : 'info'))
  }
  function doStart() {
    withBusy(api('start', { method: 'POST' }).then(function (r) {
      if (!r || r.ok === false) { setBanner((r && r.message) || (t('start') + '?'), noteOf(r && r.message)); return }
      if (r.async && r.message) setBanner(r.message, 'info') // "starting - checking python/deps in background …"
      else poll()
      setTimeout(poll, 400) // re-check shortly after start so an instant crash is seen as such
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }))
  }
  function doStop() {
    withBusy(api('stop', { method: 'POST' }).then(function (r) {
      // The host now verifies the kill instead of assuming it worked: it reaps any
      // leftover chat2api.py and only reports ok:true when nothing is left alive.
      // A false here means python is STILL running - say so instead of showing
      // "Stopped" while the port keeps answering.
      if (!r || r.ok === false) { setBanner((r && r.message) || (t('stop') + '?'), noteOf(r && r.message) || 'err'); poll(); return }
      setBanner(t('stoppedByUser'), 'info')
      poll()
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }), 30000) // a verified kill waits for the process to die
  }
  function doLogin() {
    withBusy(api('login', { method: 'POST' }).then(function (r) {
      // opening a browser window is an informational flow, not a success/error
      setBanner((r && r.message) || t('login'), (r && !r.ok) ? noteOf(r.message) : 'info')
      if (!r || !r.ok) return
      setTimeout(poll, 1500)
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }))
  }
  // One-click dependency install (lib/deps-install.js). Same async pattern as
  // start/login: the POST returns at once, pip/playwright run on the host, and
  // the outcome arrives through the status poll - announced in poll() below.
  function doInstallDeps() {
    withBusy(api('install-deps', { method: 'POST' }).then(function (r) {
      if (!r || !r.ok) { setBanner(trMsg(r && r.message) || t('installDepsFailed'), 'err'); return }
      setBanner(t('installDepsStarted'), 'info')
      setTimeout(poll, 1200) // pick the running state up quickly
    }).catch(function (e) { setBanner(String((e && e.message) || e), 'err') }))
  }

  // ---- rendering (regions) ----

  // Transient system messages: start/stop/login feedback that must be visible
  // no matter where the user has scrolled, so it lives in a sticky bar right
  // under the panel header instead of at the bottom of the status card. It
  // auto-clears after a few seconds (see poll()), same as before.
  function renderNotice() {
    if (!secNotice) return
    if (!banner) { secNotice.style.display = 'none'; secNotice.innerHTML = ''; return }
    var ty = bannerType || noteOf(banner)
    secNotice.innerHTML = noteHtml(banner, ty)
    secNotice.style.display = ''
  }

  function stateMeta() {
    var st = (snap && snap.runtimeStatus) || null
    var s = (st && st.state) || 'unknown'
    if (s === 'running') return { key: 'running', cls: 'ok', color: 'var(--dsw-alias-state-success-primary)' }
    // 'orphaned': python from a previous host run is still serving the port. It is
    // NOT stopped, and showing "Stopped" there was the reported bug.
    if (s === 'orphaned') return { key: 'orphaned', cls: 'warn', color: 'var(--dsw-alias-state-warn-primary)' }
    if (s === 'exited') return { key: 'exited', cls: 'warn', color: 'var(--dsw-alias-state-warn-primary)' }
    if (s === 'crashed') return { key: 'crashed', cls: 'err', color: 'var(--dsw-alias-state-error-primary)' }
    if (s === 'stopped') return { key: 'stopped', cls: 'dim', color: 'var(--dsw-alias-label-secondary)' }
    return { key: 'unknown', cls: 'dim', color: 'var(--dsw-alias-label-secondary)' }
  }

  function updatePill(m) {
    if (!dotEl) return // embedded mode has no pill
    try { dotEl.style.setProperty('--ow-pill', m.color) } catch (e) {}
  }

  function renderHeader() {
    panel.querySelector('.ow-hd-title').textContent = t('title')
    panel.querySelector('.ow-hd-sub').textContent = t('subtitle')
    panel.querySelector('.ow-lang').textContent = (lang === 'zh' ? 'EN' : '中文')
    if (btn) btn.title = t('open')
  }

  // A disabled button that does not say why is a dead end: the user can see it is
  // not clickable and has no way to learn what would make it clickable. Every
  // disabled control therefore carries the reason in `title`, and the buttons that
  // sit in a row get it as visible text underneath (a tooltip is invisible to a
  // user who never hovers, and to a touch user entirely).
  function whyAttr(reason) {
    return reason ? ' disabled title="' + esc(reason) + '"' : ''
  }
  function whyLine(reason) {
    return reason ? '<div class="ow-block-reason">' + esc(reason) + '</div>' : ''
  }

  // The shell for one section page: a back control, then the section heading. The
  // back control is the only way home from a sub-page, so it is a real button with
  // an aria-label, big enough to hit, placed where a mobile back arrow lives.
  function viewHead(key, label) {
    return '<div class="ow-subh">' +
      '<button type="button" class="ow-back" data-back="1" aria-label="' + esc(t('back')) + '" title="' + esc(t('back')) + '">' + ic('chevron-left') + '</button>' +
      secHead(key, label) +
      '</div>'
  }

  // One big door on the overview. The whole block is the button - a 468px sidebar
  // has room for five of these in one screen, and no room for five cards that each
  // need scrolling to read.
  // A door to a sub-page: icon tile, name, and one line that says what is behind it.
  // Deliberately a button, not a link: the shell renders the panel inside a sidebar tab
  // and a link would navigate the whole app away.
  function tile(viewName, iconKey, color, title, sub) {
    return '<button type="button" class="ow-tile" data-view="' + viewName + '" style="--ow-tc:' + color + '">' +
      '<span class="ow-tile-ic">' + ic(iconKey) + '</span>' +
      '<span class="ow-tile-tx"><b>' + esc(title) + '</b><small>' + esc(sub) + '</small></span>' +
      '<span class="ow-tile-go">' + ic('chevron-right') + '</span>' +
      '</button>'
  }

  function cfgOf() { return (snap && snap.config) || form || null }

  // Today's four headline numbers, only when the range on screen really is today.
  // The usage page's range tabs are shared state; showing month totals under a
  // "today" label because the user last looked at the month tab would be a lie.
  function homeStatsHtml() {
    if (range !== 'today' || !usage || !usage.summary) return ''
    var s = usage.summary
    var chips = [
      [t('calls'), fmtC(s.calls)],
      [t('inTok'), fmtC(s.in_tokens)],
      [t('outTok'), fmtC(s.out_tokens)],
    ]
    if (usage.priced && typeof s.cost === 'number') {
      chips.push([t('cost'), (usage.currency || '¥') + ' ' + fmtMoney(s.cost)])
    }
    var out = '<div class="ow-kpis">'
    for (var i = 0; i < chips.length; i++) {
      out += '<div class="ow-kpi"><b>' + esc(chips[i][1]) + '</b><span>' + esc(chips[i][0]) + '</span></div>'
    }
    return out + '</div>'
  }

  // Diagnostics as a strip on the overview, not as a page of its own: it is either
  // silent (everything ready) or it is the one thing the user must fix before any
  // other door is worth opening.
  function diagStrip() {
    var d = (snap && snap.diagnostics) || null
    if (!d || !d.python) return ''
    var ok = d.python === 'ok' && d.deps === 'ok'
    if (ok) return ''
    var di = (snap && snap.depsInstall) || null
    var installing = !!(di && di.running)
    var diagLbl = { ok: t('ok'), missing: t('missing'), unknown: t('unknown') }
    var realPath = d.pythonPath && !/^(python|python3|py)(\.exe)?$/i.test(d.pythonPath)
    var progress = installing
      ? noteHtml(t('installDepsRunning') + (di && di.step ? ' ' + t('installDepsStep') + ' ' + di.step : ''), 'info')
      : ''
    var installWhy = whyAction('install-deps', { busy: busy, installing: installing, pythonOk: d.python === 'ok' }, t)
    var installBtn = d.python === 'ok'
      ? '<button class="ow-btn" data-install-deps="1" type="button"' + whyAttr(installWhy) + '>' +
          ic('download') + esc(installing ? t('installDepsRunning') : t('installDeps')) + '</button>' +
        (installWhy ? whyLine(installWhy) : '')
      : ''
    return '<div class="ow-card ow-diag">' +
      '<div class="ow-diag-top"><span class="ow-badge warn">' + esc(t('attention')) + '</span>' +
        '<span class="ow-diag-k">' + esc(t('python')) + ' <b class="' + (d.python === 'ok' ? 'ok' : 'err') + '">' + esc(diagLbl[d.python] || d.python) + '</b>' +
        ' · ' + esc(t('deps')) + ' <b class="' + (d.deps === 'ok' ? 'ok' : 'err') + '">' + esc(diagLbl[d.deps] || d.deps) + '</b></span></div>' +
      (realPath ? '<div class="ow-diag-path">' + esc(d.pythonPath) + '</div>' : '') +
      (d.message ? '<div class="ow-diag-note">' + noteHtml(trMsg(d.message), d.python === 'missing' ? 'err' : 'warn') + '</div>' : '') +
      (progress ? '<div class="ow-diag-note">' + progress + '</div>' : '') +
      installBtn +
    '</div>'
  }

  function renderHome() {
    if (!secHome) return
    var st = (snap && snap.runtimeStatus) || null
    var m = stateMeta()
    updatePill(m)
    var meta = []
    if (st && st.pid) meta.push('pid ' + st.pid)
    if (st && st.startedAt) meta.push(t('started') + ' ' + new Date(st.startedAt).toLocaleTimeString())
    if (st && (st.exitCode != null || st.signal != null)) meta.push(t('exitInfo').replace('{0}', String(st.exitCode)).replace('{1}', String(st.signal)))
    if (st && st.message) meta.push(trMsg(st.message))

    var isRunning = !!(st && (st.state === 'running' || st.state === 'orphaned'))
    var facts = { busy: busy, running: isRunning }
    var loginWhy = whyAction('login', facts, t)
    var startWhy = whyAction('start', facts, t)
    var stopWhy = whyAction('stop', facts, t)

    var cfg = cfgOf()
    var cfgReady = Boolean(cfg && String(cfg.baseUrl || '').trim())
    var rows = (models && models.rows) || []
    var undeclared = 0
    var disabled = 0
    for (var i = 0; i < rows.length; i++) {
      if (!rows[i].declared && !rows[i].disabled) undeclared += 1
      if (rows[i].disabled) disabled += 1
    }
    var lines = (snap && snap.log) || []

    var modelsSub = !cfgReady ? t('notConfigured')
      : rows.length ? t('modelsCount').replace('{0}', String(rows.length)) + (undeclared ? ' · ' + t('undeclaredN').replace('{0}', String(undeclared)) : ' · ' + t('allDeclared'))
        : t('modelsSub')
    var guideSub = cfgReady ? (cfg.host || '127.0.0.1') + ':' + (cfg.port || 8000) : t('notConfigured')
    // The address is already on the connect tile; here the one fact that belongs
    // to configuration is whether the proxy comes back with DSH.
    var configSub = !cfgReady ? t('notConfigured') : (cfg.autoStart ? t('autoStartOn') : t('autoStartOff'))

    var usageSub = range === 'today' ? t('usageSub') : t('rangeLbl') + ' ' + t(range)
    if (usage && usage.summary && usage.summary.calls) {
      usageSub = fmtC(usage.summary.calls) + ' ' + t('calls')
      if (usage.priced && typeof usage.summary.cost === 'number') {
        usageSub += ' · ' + (usage.currency || '¥') + ' ' + fmtMoney(usage.summary.cost)
      }
    }

    secHome.innerHTML =
      '<div class="ow-hero">' +
        '<div class="ow-hero-top">' +
          '<div class="ow-state" style="--ow-state:' + m.color + '">' +
            '<span class="ow-state-dot"></span><span class="ow-state-lbl ' + m.cls + '">' + esc(t(m.key)) + '</span>' +
          '</div>' +
          '<div class="ow-status-actions">' +
            '<button class="ow-btn ghost" data-a="login"' + whyAttr(loginWhy) + '>' + ic('key') + esc(t('login')) + '</button>' +
            '<button class="ow-btn" data-a="start"' + whyAttr(startWhy) + '>' + ic('player-play') + esc(t('start')) + '</button>' +
            '<button class="ow-btn danger" data-a="stop"' + whyAttr(stopWhy) + '>' + ic('player-stop') + esc(t('stop')) + '</button>' +
          '</div>' +
        '</div>' +
        (meta.length ? '<div class="ow-meta">' + meta.map(esc).join(' · ') + '</div>' : '') +
        whyLine(busy ? t('whyBusy') : '') +
      '</div>' +
      diagStrip() +
      homeStatsHtml() +
      '<div class="ow-tiles">' +
        tile('usage', 'chart-bar', SEC_COLOR.usage, t('usage'), usageSub) +
        tile('models', 'cpu', SEC_COLOR.models, t('models'), modelsSub) +
        tile('guide', 'key', SEC_COLOR.guide, t('guide'), guideSub) +
        tile('config', 'settings', SEC_COLOR.config, t('config'), configSub) +
        tile('log', 'file-text', SEC_COLOR.log, t('log'), t('logLines').replace('{0}', String(lines.length))) +
      '</div>'

    secHome.querySelectorAll('button[data-a]').forEach(function (b) {
      b.addEventListener('click', function () {
        var a = b.getAttribute('data-a')
        if (a === 'start') doStart()
        else if (a === 'stop') doStop()
        else if (a === 'login') doLogin()
      })
    })
    var ib = secHome.querySelector('[data-install-deps="1"]')
    if (ib) ib.addEventListener('click', doInstallDeps)

    // The overview is the only screen that shows a model count, so it is also the
    // screen that must read the model table first. Both reads are idempotent and
    // share the same caches as the pages below.
    if (cfgReady) {
      if (!usage && !usageErr) loadUsage()
      if (!models && !modelsErr) loadModels(false)
    }
  }

  // `locked` renders a field the plugin settings row owns: the input is disabled and
  // the reason is printed under it, because a save here would be undone on the next
  // load (the row wins) and an editable-looking box that silently discards edits is
  // exactly the kind of lie this panel is supposed to stop telling.
  function fieldHtml(k, label, hint, placeholder, locked) {
    return '<div class="ow-field' + (locked ? ' ow-field-locked' : '') + '" data-f="' + k + '">' +
      '<label>' + esc(label) + (locked ? '<span class="ow-locked-tag">' + esc(t('lockedByRow')) + '</span>' : '') + '</label>' +
      '<input type="text" value="' + esc(form && form[k] !== undefined ? String(form[k]) : '') + '" placeholder="' + esc(placeholder || '') + '"' + (locked ? ' disabled title="' + esc(t('lockedByRowHint')) + '"' : '') + '>' +
      (hint ? '<div class="ow-hint">' + hint + '</div>' : '') +
      '</div>'
  }

  function renderConfigRegion() {
    // Where the python half actually runs from, resolved host-side (empty config =
    // the copy bundled with the package). Shown under the field so a configured path
    // is never a mystery - and so an ignored stale or unconfirmed one is visible.
    var di = (snap && snap.chat2apiDirInfo) || null
    var effDir = (di && di.dir) || (snap && snap.bundledChat2apiDir) || ''
    var srcKey = !di ? 'dirSourceBundled'
      : di.source === 'custom' ? 'dirSourceCustom'
        : di.source === 'custom-unconfirmed' ? 'dirSourceUnconfirmed'
          : di.source === 'custom-changed' ? 'dirSourceChanged'
            : di.source === 'custom-invalid' ? 'dirSourceInvalid'
              : di.source === 'bundled-stale' ? 'dirSourceStale'
                : di.source === 'bundled-missing' ? 'dirSourceMissing' : 'dirSourceBundled'
    var dirHint = esc(t('dirHint')) +
      (effDir ? '<br>' + esc(t('dirEffective')) + ' ' + esc(effDir) + ' (' + esc(t(srcKey)) + ')' : '')
    // A custom directory is only executed after its chat2api.py has been confirmed:
    // the confirm button records the fingerprint lib/config.js checks before every
    // spawn. It only appears when there is something to confirm.
    var needsConfirm = !!(di && (di.source === 'custom-unconfirmed' || di.source === 'custom-changed'))
    var confirmBtn = needsConfirm
      ? '<button class="ow-btn ow-btn-ghost" data-confirm-dir="1" type="button" title="' + esc(t('dirConfirmHint')) + '">' + ic('shield-check') + esc(t('dirConfirm')) + '</button>'
      : ''
    // Knobs the Settings > Plugins row overrides. Those fields are locked here with
    // the reason printed, instead of accepting an edit that the next load would
    // silently undo.
    var rowOver = (snap && snap.rowOverrides) || {}
    var isLocked = function (k) { return rowOver[k] !== undefined }
    var html = viewHead('config', t('config')) +
      '<div class="ow-card ow-config">' +
        fieldHtml('chat2apiDir', t('dir'), dirHint, effDir, isLocked('chat2apiDir')) +
        (confirmBtn ? '<div class="ow-confirm-row">' + confirmBtn + '<div class="ow-hint">' + esc(t('dirConfirmHint')) + '</div></div>' : '') +
        fieldHtml('baseUrl', t('baseUrl'), '', '', isLocked('baseUrl')) +
        '<div class="ow-grid2">' +
          fieldHtml('host', t('host'), '', '127.0.0.1', isLocked('host')) +
          fieldHtml('port', t('port'), '', '8000', isLocked('port')) +
        '</div>' +
        '<label class="ow-switch-row ow-flex ow-gap' + (isLocked('autoStart') ? ' ow-field-locked' : '') + '"><input type="checkbox" data-cb="autoStart"' + (form && form.autoStart ? ' checked' : '') + (isLocked('autoStart') ? ' disabled title="' + esc(t('lockedByRowHint')) + '"' : '') + '><span class="ow-switch"></span><span>' + esc(t('autoStart')) + (isLocked('autoStart') ? ' <span class="ow-locked-tag">' + esc(t('lockedByRow')) + '</span>' : '') + '</span></label>' +
        fieldHtml('retentionDays', t('retention'), esc(t('retentionHint')), '365', isLocked('retentionDays')) +
        fieldHtml('apiKey', t('apiKey'), esc(t('apiKeyHint')), '', isLocked('apiKey')) +
        '<div class="ow-config-foot ow-flex ow-end"><button class="ow-btn" data-save="1">' + ic('device-floppy') + esc(t('save')) + '</button></div>' +
      '</div>'
    secConfig.innerHTML = html

    secConfig.querySelectorAll('input[type=text]').forEach(function (el) {
      el.addEventListener('input', function () {
        var k = el.closest('.ow-field').getAttribute('data-f')
        setField(k, el.value)
      })
    })
    var cb = secConfig.querySelector('input[data-cb="autoStart"]')
    if (cb) cb.addEventListener('change', function () { setField('autoStart', cb.checked) })
    var sv = secConfig.querySelector('[data-save="1"]')
    if (sv) sv.addEventListener('click', doSave)
    var cd = secConfig.querySelector('[data-confirm-dir="1"]')
    if (cd) cd.addEventListener('click', doConfirmDir)
  }

  function setField(k, v) {
    form = Object.assign({}, form || {}, { [k]: v })
  }

  // Rows for the per-request fold. Every branch says what is true rather than
  // rendering an empty table: "not read yet" and "read failed" are different from
  // "the proxy returned no requests", and only the last one is an empty table.
  function renderRequestRows() {
    if (!detailOpen) return '<p class="ow-muted">' + esc(t('requestsHint')) + '</p>'
    if (recentErr) {
      var why = t('requestsStale').replace('{reason}', recentErr)
      if (recentAt > 0) why = t('requestsStaleAgo').replace('{ago}', fmtDur(Date.now() - recentAt)).replace('{reason}', recentErr)
      if (!recent) return noteHtml(why, 'warn')
      return noteHtml(why, 'warn') + requestTable(recent)
    }
    if (!recent) return '<p class="ow-muted">' + esc(t('loading')) + '</p>'
    if (!recent.length) return '<p class="ow-muted">' + esc(t('requestsNone')) + '</p>'
    return requestTable(recent)
  }

  function requestTable(rows) {
    var out = '<div class="ow-req-list">'
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i] || {}
      var ok = Number(r.status) === 200
      // A cut stream stores status 0. Saying "interrupted" is the point: the call
      // did produce tokens, so "failed" would throw away work that happened.
      var state = ok ? t('reqOk') : t('reqCut')
      var bits = [fmtC(r.in_tokens || 0) + ' ' + t('inTok'), fmtC(r.out_tokens || 0) + ' ' + t('outTok')]
      if ((r.cached_tokens || 0) > 0) bits.push(fmtC(r.cached_tokens) + ' ' + t('cached'))
      if ((r.reasoning_tokens || 0) > 0) bits.push(fmtC(r.reasoning_tokens) + ' ' + t('reasoning'))
      if (Number(r.ttft_ms) > 0) bits.push(t('ttft') + ' ' + fmtDur(r.ttft_ms))
      bits.push(fmtDur(r.latency_ms || 0))
      if (r.estimated) bits.push(t('est'))
      var costTxt = ''
      if (r.costKnown && typeof r.cost === 'number') costTxt = (usage && usage.currency || '¥') + ' ' + fmtMoney(r.cost)
      var title = (r.model || '') + ' · ' + timeOf(r.ts) + ' · ' + bits.join(' · ')
      if (r.error) title += ' · ' + r.error
      out += '<div class="ow-req-row' + (ok ? '' : ' ow-req-cut') + '" title="' + esc(title) + '">' +
        '<span class="ow-req-t">' + esc(timeOf(r.ts).slice(11)) + '</span>' +
        '<span class="ow-req-m">' + esc(r.model || '-') + '</span>' +
        '<span class="ow-req-tk">' + esc(fmtC((r.in_tokens || 0) + (r.out_tokens || 0))) + '</span>' +
        // Always present, even when empty: the row is a 5-column grid, and a missing
        // cell would slide the cost into the tag column.
        '<span class="ow-req-tag">' + esc(ok ? '' : state) + '</span>' +
        '<span class="ow-req-c">' + esc(costTxt) + '</span>' +
        '</div>'
    }
    return out + '</div>'
  }

  // Download the current request list as CSV. Built in the page (the host already
  // sent the rows, with each row's cost attached host-side) so the file is exactly
  // what is on screen, and so a failed download cannot be mistaken for an empty
  // export.
  function exportCsvAction() {
    if (!recent || !recent.length) return
    var text = requestsCsv(recent, {
      currency: (usage && usage.currency) || '¥',
      priceOf: function (model, row) {
        // The host prices each row (it owns the price table); an unpriced row has
        // costKnown false and must export as an empty cell, not as 0.
        return row && row.costKnown && typeof row.cost === 'number' ? row.cost : null
      },
    })
    var name = 'chat2api-requests-' + timeOf(Math.floor(Date.now() / 1000)).replace(/[-: ]/g, '') + '.csv'
    try {
      // BOM: Excel on Windows reads a UTF-8 CSV as the local code page without it,
      // which turns every non-ASCII model name into mojibake.
      var blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' })
      var a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = name
      document.body.appendChild(a)
      a.click()
      setTimeout(function () { try { URL.revokeObjectURL(a.href); a.remove() } catch (e) {} }, 0)
      setBanner(t('exported').replace('{0}', recent.length), 'ok')
    } catch (e) {
      setBanner(String((e && e.message) || e), 'err')
    }
  }

  // Daily trend, drawn from the proxy's own `daily` series. Bars are pure CSS
  // (height percentages), so there is no canvas and nothing to redraw on resize.
  // A day with no rows is a gap with its own hatched slot: filling it with a
  // zero-height bar would claim "no traffic", which is a different fact from
  // "nothing was recorded".
  function trendHtml(daily) {
    var series = trendSeries(daily, { maxBars: 30 })
    if (series.state === 'insufficient') {
      // One value is not a curve, and drawing it as one invites the reader to
      // imagine a direction. Say so in one line instead.
      return '<p class="ow-muted ow-trend-note">' + esc(t('trendInsufficient')) + '</p>'
    }
    if (series.state === 'zero') {
      return '<p class="ow-muted ow-trend-note">' + esc(t('trendZero')) + '</p>'
    }
    var bars = series.bars
    var max = series.max
    var html = '<div class="ow-trend"><div class="ow-trend-h"><span class="ow-log-sum-lbl">' +
      esc(t('trend')) + '</span><span class="ow-hint">' + esc(t('trendHint')) + '</span></div>' +
      '<div class="ow-trend-plot">'
    for (var i = 0; i < bars.length; i++) {
      var b = bars[i]
      if (b.missing) {
        // Nothing was recorded that day. The slot keeps the day's width so the
        // axis stays honest, and the hatch is what makes "no data" read as
        // different from "data that happened to be zero".
        html += '<div class="ow-trend-bar ow-trend-gap" title="' + esc(b.day + ' - ' + t('trendNoData')) + '"></div>'
        continue
      }
      var pct = max ? Math.max(2, Math.round(b.tokens / max * 100)) : 2
      var tip = t('trendTip').replace('{0}', b.day).replace('{1}', fmtC(b.calls)).replace('{2}', fmtC(b.tokens))
      html += '<div class="ow-trend-bar" title="' + esc(tip) + '"><div class="ow-trend-fill" style="height:' + pct + '%"></div></div>'
    }
    html += '</div>'
    // Label the two ends only: a 30-day axis cannot fit every date, and the ends
    // are what tell the reader which window they are looking at.
    var first = bars[0].day.slice(5)
    var last = bars[bars.length - 1].day.slice(5)
    html += '<div class="ow-trend-axis"><span>' + esc(first) + '</span><span>' + esc(last) + '</span></div>'
    if (series.gaps > 0) {
      html += '<p class="ow-hint ow-trend-gaps">' + esc(t('trendGaps').replace('{0}', series.gaps).replace('{1}', bars.length)) + '</p>'
    }
    return html + '</div>'
  }

  function renderUsageRegion() {
    // Never stomp in-progress edits: while an input inside the usage card
    // (price table) has focus, leave the DOM untouched - the next poll after
    // blur re-renders with fresh data. Without this, every safeRefresh (3s
    // while open) wiped whatever the user was halfway through typing.
    var ae = document.activeElement
    if (ae && secUsage.contains(ae) && ae.tagName === 'INPUT') return
    var cfg = (snap && snap.config) || form || null
    // The dashboard needs a configured backend, not a python path: an empty
    // chat2apiDir means the bundled copy runs, which is the normal install.
    var cfgReady = Boolean(cfg && String(cfg.baseUrl || '').trim())

    var body = ''
    // Honesty notes are accumulated separately from `body`, because the stats block
    // below REPLACES body wholesale (`body = '<div class="ow-stats">'`). Appending a
    // note to body before that assignment silently discarded it - the stale marker
    // existed in the code and never once reached the screen.
    var notes = ''
    var view = usageView({
      configured: cfgReady,
      hasData: !!usage,
      err: usageErr,
      readAt: usageAt,
      now: Date.now(),
      hasSummary: !usage || !!usage.summary,
    })
    if (view.state === 'unconfigured') {
      body = '<p class="ow-muted">' + esc(t('saveFirst')) + '</p>'
    } else if (view.state === 'unknown') {
      // No data for this range and the read failed. This is NOT "0 calls": the
      // difference between "nothing happened" and "I could not find out" is the
      // whole point, so say which one it is.
      body = noteHtml(t('usageUnknown').replace('{reason}', view.reason), 'warn')
    } else if (view.state === 'loading') {
      body = '<p class="ow-muted">' + esc(t('loading')) + '</p>'
    } else {
      // Data on screen, but the newest read failed: keep the numbers and label them
      // with their age and the reason. Blanking them would throw away the last
      // thing we actually know; showing them unlabelled would be a lie.
      if (view.state === 'stale') {
        notes += noteHtml(t('usageStale').replace('{ago}', fmtDur(view.agoMs)).replace('{reason}', view.reason), 'warn')
      }
      var s = usage.summary || null
      if (!s) {
        // The proxy answered but carried no summary: unknown, not zero.
        notes += noteHtml(t('usageNoSummary'), 'warn')
      } else {
        // Cache is only a real number when the upstream chain reports it
        // (prompt_tokens_details.cached_tokens); otherwise a permanent "0" would
        // just look broken, so we hide the card and say so in one line instead.
        // `cache_reported_calls` only exists once the proxy exposes it - an older
        // proxy leaves it undefined, in which case we stay silent rather than
        // claiming the backend does not report cache.
        var cacheReported = s.cache_reported_calls
        var cacheKnown = typeof cacheReported === 'number' && cacheReported > 0
        var cacheFieldPresent = typeof cacheReported === 'number'
        var stats = [
          [t('calls'), fmtC(s.calls), STAT_COLORS.calls],
          [t('inTok'), fmtC(s.in_tokens), STAT_COLORS.inTok],
          [t('outTok'), fmtC(s.out_tokens), STAT_COLORS.outTok],
        ]
        // Cache hit rate (hit tokens / prompt), only when the backend reports it.
        if (cacheKnown) {
          var hitPct = s.in_tokens ? Math.round((s.cached_tokens || 0) / s.in_tokens * 100) : 0
          stats.push([t('cacheHit'), hitPct + '%', STAT_COLORS.cacheHit, t('cacheHitTip').replace('{0}', fmtC(s.cached_tokens || 0)).replace('{1}', fmtC(s.in_tokens || 0))])
        }
        // Time to first token, averaged over the calls that actually measured it.
        // `ttft_calls` counts only streamed calls where a first chunk arrived, so
        // the average is over measured samples - never over a zero-filled column,
        // which would report a fast start for every call that never started.
        var ttftMs = ttftAverage(s)
        if (ttftMs !== null) {
          stats.push([t('ttft'), fmtDur(ttftMs), STAT_COLORS.ttft,
            t('ttftTip').replace('{0}', fmtC(s.ttft_calls)).replace('{1}', fmtC(s.stream_calls || 0))])
        }
        stats.push([t('latency'), s.calls ? fmtDur(s.latency_ms / s.calls) : '-', STAT_COLORS.latency])
        // Thinking tokens are their own card, not part of the output card: the
        // upstream counts them inside completion_tokens, so adding them again would
        // inflate the total. The tooltip says so, because a user who sees "out 2K"
        // and "thinking 1.5K" will otherwise assume 3.5K was billed.
        var reasoningReported = s.reasoning_reported_calls
        var reasoningKnown = typeof reasoningReported === 'number' && reasoningReported > 0
        if (reasoningKnown) {
          stats.push([t('reasoning'), fmtC(s.reasoning_tokens), STAT_COLORS.reasoning, t('reasoningTip')])
        }
        // Calls whose tokens were estimated (upstream never returned usage) are a
        // real caveat, not noise - surface them only when they exist.
        if ((s.estimated_calls || 0) > 0) {
          stats.push([t('est'), fmtC(s.estimated_calls), STAT_COLORS.est, t('estTip')])
        }
        // Failed calls appear only when something actually failed.
        if ((s.errors || 0) > 0) {
          stats.push([t('fail'), fmtC(s.errors), STAT_COLORS.errs])
        }
        // Cost card only appears once at least one model has a price entered.
        if (usage.priced && typeof s.cost === 'number') {
          stats.push([t('cost'), (usage.currency || '¥') + ' ' + fmtMoney(s.cost), STAT_COLORS.cost])
        }
        body = '<div class="ow-stats">'
        for (var i = 0; i < stats.length; i++) {
          var sc = stats[i][2] ? ' style="--ow-sc:' + stats[i][2] + '"' : ''
          var tip = stats[i][3] ? ' title="' + esc(stats[i][3]) + '"' : ''
          body += '<div class="ow-stat"' + sc + tip + '><div class="v">' + esc(stats[i][1]) + '</div><div class="l">' + esc(stats[i][0]) + '</div></div>'
        }
        body += '</div>'
        if (!cacheKnown && cacheFieldPresent && s.calls) {
          body += '<p class="ow-muted ow-cache-note">' + esc(t('cacheNote')) + '</p>'
        }
        body += trendHtml(usage.daily)
        // Per-model usage as a compact "share bar" leaderboard - a 7-column table
        // does not fit a 468px overlay. Top 6 models by tokens; the rest fold into
        // "Other N"; hover a row for the full per-model breakdown.
        var rows = usage.per_model || []
        if (rows.length) {
          var list = rows.map(function (m) {
            return { model: m.model, calls: m.calls || 0, in: m.in_tokens || 0, out: m.out_tokens || 0, cached: m.cached_tokens || 0, lat: m.latency_ms || 0, err: m.errors || 0, cost: (typeof m.cost === 'number' ? m.cost : null), ttft: m.ttft_ms || 0, ttftCalls: m.ttft_calls || 0, reasoning: m.reasoning_tokens || 0, reasoningCalls: m.reasoning_reported_calls || 0 }
          })
          list.sort(function (a, b) { return (b.in + b.out) - (a.in + a.out) })
          var total = 0
          for (var gi = 0; gi < list.length; gi++) total += list[gi].in + list[gi].out
          var shown = list.slice(0, 6)
          var restN = list.length - shown.length
          if (restN > 0) {
            var o = { model: t('others').replace('{0}', restN), calls: 0, in: 0, out: 0, cached: 0, lat: 0, err: 0, cost: 0, ttft: 0, ttftCalls: 0, reasoning: 0, reasoningCalls: 0, other: true }
            for (var gj = 0; gj < restN; gj++) { var x = list[shown.length + gj]; o.calls += x.calls; o.in += x.in; o.out += x.out; o.cached += x.cached; o.lat += x.lat; o.err += x.err; o.ttft += x.ttft; o.ttftCalls += x.ttftCalls; o.reasoning += x.reasoning; o.reasoningCalls += x.reasoningCalls; if (x.cost != null) o.cost += x.cost }
            shown.push(o)
          }
          body += '<div class="ow-mbar-list">'
          for (var gk = 0; gk < shown.length; gk++) {
            var mm = shown[gk]
            var tk = mm.in + mm.out
            var pct = total ? (tk / total * 100) : 0
            var avgs = mm.calls ? fmtDur(mm.lat / mm.calls) : '-'
            var title = (mm.model || '') + ' · ' + fmtC(mm.calls) + ' ' + t('calls') + ' · ' + t('inTok') + ' ' + fmtC(mm.in) + ' · ' + t('outTok') + ' ' + fmtC(mm.out)
            if (cacheKnown) title += ' · ' + t('cached') + ' ' + fmtC(mm.cached)
            title += ' · ' + t('latency') + ' ' + avgs
            // Per-model first-token time, over the model's own measured samples only.
            var mTtft = ttftAverage({ ttft_ms: mm.ttft, ttft_calls: mm.ttftCalls })
            if (mTtft !== null) title += ' · ' + t('ttft') + ' ' + fmtDur(mTtft)
            if (mm.reasoningCalls > 0) title += ' · ' + t('reasoning') + ' ' + fmtC(mm.reasoning)
            if (mm.err) title += ' · ' + t('fail') + ' ' + fmtC(mm.err)
            if (usage.priced && mm.model && mm.cost != null && mm.model.indexOf(t('others').split('{0}')[0]) !== 0) {
              title += ' · ' + t('cost') + ' ' + (usage.currency || '¥') + fmtMoney(mm.cost)
            }
            var barVar = mm.other ? '' : ' style="--ow-bar:' + BAR_COLORS[gk % BAR_COLORS.length] + '"'
            body += '<div class="ow-mbar"' + barVar + ' title="' + esc(title) + '">' +
              '<div class="ow-mbar-top"><span class="ow-mbar-nm">' + esc(mm.model || '-') + '</span>' +
              '<span class="ow-mbar-tk">' + fmtC(tk) + '</span>' +
              '<span class="ow-mbar-pct">' + Math.round(pct) + '%</span></div>' +
              '<div class="ow-mbar-track"><div class="ow-mbar-fill" style="width:' + Math.max(0.5, Math.min(100, pct)) + '%"></div></div>' +
              '</div>'
          }
          body += '</div>'

          // Price table editor: what you pay per million tokens, per model seen
          // in the current range. Folds up like the process log by default (open
          // state is remembered). Unpriced models stay in the stats but cost
          // nothing - their count is surfaced as a chip on the fold line.
          var pr = prices || { currency: '¥', prices: {} }
          var pmap = pr.prices || {}
          var pRows = ''
          for (var pj = 0; pj < list.length; pj++) {
            var pm = list[pj].model
            var pv = pmap[pm] || {}
            pRows += '<div class="ow-price-row">' +
              '<span class="ow-price-nm" title="' + esc(pm) + '">' + esc(pm) + '</span>' +
              '<input class="ow-price-in" type="number" min="0" step="any" inputmode="decimal" data-pm="' + esc(pm) + '" data-pf="input" value="' + (pv.input === undefined || pv.input === null ? '' : String(pv.input)) + '">' +
              '<input class="ow-price-in" type="number" min="0" step="any" inputmode="decimal" data-pm="' + esc(pm) + '" data-pf="cached" value="' + (pv.cached === undefined || pv.cached === null ? '' : String(pv.cached)) + '">' +
              '<input class="ow-price-in" type="number" min="0" step="any" inputmode="decimal" data-pm="' + esc(pm) + '" data-pf="output" value="' + (pv.output === undefined || pv.output === null ? '' : String(pv.output)) + '">' +
              '</div>'
          }
          var unpricedN = (usage.unpriced || []).length
          body += '<details class="ow-fold ow-price"' + (priceOpen ? ' open' : '') + '>' +
            '<summary class="ow-price-sum"><span class="ow-log-sum-lbl">' + esc(t('pricing')) + '</span>' +
              (unpricedN ? '<span class="ow-badge warn" title="' + esc(t('unpricedNote').replace('{0}', unpricedN)) + '">' + unpricedN + '</span>' : '') +
            '</summary>' +
            '<div class="ow-fold-body ow-price-body">' +
              '<div class="ow-price-h"><span class="ow-hint">' + esc(t('currencyLbl')) + '</span>' +
                '<input class="ow-price-cur" type="text" maxlength="8" data-price-currency="1" value="' + esc(pr.currency || '¥') + '" title="' + esc(t('currencyLbl')) + '"></div>' +
              '<div class="ow-price-cols"><span></span><span>' + esc(t('priceIn')) + '</span><span>' + esc(t('priceCached')) + '</span><span>' + esc(t('priceOut')) + '</span></div>' +
              pRows +
              '<div class="ow-price-foot"><span class="ow-hint">' + esc(t('priceHint') + (unpricedN ? ' ' + t('unpricedNote').replace('{0}', unpricedN) : '')) + '</span>' +
              '<button class="ow-btn ow-btn-ghost" data-save-prices="1">' + ic('device-floppy') + esc(t('save')) + '</button></div>' +
            '</div>' +
          '</details>'
        } else {
          body += '<p class="ow-muted">' + esc(t('noCalls')) + '</p>'
        }
      }

      // Per-request detail: the same numbers the summary adds up, one row each, so a
      // single expensive or interrupted call is findable instead of only showing up as
      // a slightly larger total. Rendered even when the summary is missing, because it
      // is a separate read: a broken aggregate does not make the rows unavailable.
      // Folded by default - it is the one read whose cost grows with call count.
      body += '<details class="ow-fold ow-req"' + (detailOpen ? ' open' : '') + '>' +
        '<summary class="ow-req-sum"><span class="ow-log-sum-lbl">' + esc(t('requests')) +
          (recent ? ' · ' + recent.length : '') + '</span>' +
          '<button type="button" class="ow-log-btn" data-req-csv="1" title="' + esc(t('exportCsv')) + '"' +
            (recent && recent.length ? '' : ' disabled') + '>' + ic('download') + '</button>' +
        '</summary>' +
        '<div class="ow-fold-body ow-req-body">' + renderRequestRows() + '</div>' +
      '</details>'
    }

    var tabs = ''
    var ranges = ['today', 'yesterday', 'month', 'cumulative']
    for (var i2 = 0; i2 < ranges.length; i2++) {
      tabs += '<button class="ow-tab' + (ranges[i2] === range ? ' on' : '') + '" data-rg="' + ranges[i2] + '">' + esc(t(ranges[i2])) + '</button>'
    }

    // Carry unsaved in-progress values across the rebuild so a user who typed
    // but clicked elsewhere (no save yet) does not lose the numbers either.
    var prior = {}
    try {
      secUsage.querySelectorAll('input[data-pm],input[data-price-currency]').forEach(function (el) {
        prior[el.getAttribute('data-price-currency') ? '@cur' : (el.getAttribute('data-pm') + '|' + el.getAttribute('data-pf'))] = el.value
      })
    } catch (e) { /* fresh render, nothing to carry */ }

    secUsage.innerHTML =
      viewHead('usage', t('usage')) +
      '<div class="ow-card ow-usage">' +
        '<div class="ow-tabs">' + tabs + '</div>' + notes + body +
      '</div>'
    // Re-apply carried-over values onto the freshly built inputs. Only
    // non-empty old values count as an in-progress draft: an empty input in
    // the previous render just means "no price data had loaded yet", and
    // carrying it would wipe freshly loaded saved prices.
    try {
      secUsage.querySelectorAll('input[data-pm]').forEach(function (el) {
        var v = prior[el.getAttribute('data-pm') + '|' + el.getAttribute('data-pf')]
        if (v && el.value !== v) el.value = v
      })
      var curEl = secUsage.querySelector('input[data-price-currency="1"]')
      if (curEl && prior['@cur'] && curEl.value !== prior['@cur']) curEl.value = prior['@cur']
    } catch (e) { /* nothing carried */ }
    secUsage.querySelectorAll('button[data-rg]').forEach(function (b) {
      b.addEventListener('click', function () { range = b.getAttribute('data-rg'); usage = null; loadUsage() })
    })
    var sp = secUsage.querySelector('[data-save-prices="1"]')
    if (sp) sp.addEventListener('click', savePricesAction)
    var pe = secUsage.querySelector('.ow-price')
    if (pe) pe.addEventListener('toggle', function () {
      priceOpen = pe.open
      try { localStorage.setItem('dsh-owui-priceopen', priceOpen ? '1' : '0') } catch (e) { /* ignore */ }
    })
    var re = secUsage.querySelector('.ow-req')
    if (re) re.addEventListener('toggle', function () {
      // A re-render rebuilds this element with the same `open` attribute, which
      // fires toggle again. Ignoring an unchanged value is what stops that from
      // looping; it also means only a real user gesture gets here.
      if (detailOpen === re.open) return
      detailOpen = re.open
      try { localStorage.setItem('dsh-owui-detailopen', detailOpen ? '1' : '0') } catch (e) { /* ignore */ }
      // First open is what triggers the read; after that the usage refresh keeps it
      // current. Either way only the fold body is replaced, so the arrow that is
      // currently rotating is not thrown away mid-animation.
      if (detailOpen && !recent && !recentErr) loadRecent()
      else refreshReqBody()
    })
    var cb = secUsage.querySelector('[data-req-csv="1"]')
    if (cb) cb.addEventListener('click', function (ev) { ev.preventDefault(); exportCsvAction() })
  }
  function refreshUsage() { renderUsageRegion() }

  // The request fold updates in place. Re-rendering the whole page for a toggle
  // replaced the <details> node in the same task that opened it, so the chevron
  // was rebuilt already-rotated and never played its transition - which is why
  // this fold animated differently from the price fold right above it.
  function refreshReqBody() {
    var body = secUsage.querySelector('.ow-req-body')
    if (!body) { refreshUsage(); return }
    body.innerHTML = renderRequestRows()
    var sum = secUsage.querySelector('.ow-req-sum .ow-log-sum-lbl')
    if (sum) sum.textContent = t('requests') + (recent ? ' · ' + recent.length : '')
    var btn = secUsage.querySelector('[data-req-csv="1"]')
    if (btn) btn.disabled = !(recent && recent.length)
  }

  // Per-line severity for the process log: errors and warnings get a coloured
  // side dot + tinted text so a crash/traceback stands out from the normal tail.
  function logSev(line) {
    if (/error|traceback|exception|failed|fail|refused|denied|could not|couldn't|not found|invalid|fatal|timed out|spawn/i.test(line)) return 'err'
    if (/warning|warn|attention|deprecat|exited|crash|skip/i.test(line)) return 'warn'
    return ''
  }

  function copyText(txt) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(String(txt)).catch(function () {})
        return
      }
    } catch (e) { /* fall through to textarea path */ }
    try {
      var ta = document.createElement('textarea')
      ta.value = String(txt)
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      if (document.execCommand) document.execCommand('copy')
      document.body.removeChild(ta)
    } catch (e) { /* ignore */ }
  }

  function renderLogRegion() {
    var lines = (snap && snap.log) || []
    if (!lines.length) {
      secLog.innerHTML =
        viewHead('log', t('log')) +
        '<div class="ow-card"><p class="ow-muted">' + esc(t('noLog')) + '</p></div>'
      return
    }
    // Preserve scroll across the 3s re-render: remember where the user is, and
    // stick to the tail when they were already at the bottom (or follow is on).
    var box = secLog.querySelector('.ow-log-body')
    var prevTop = box ? box.scrollTop : 0
    var wasBottom = box ? (box.scrollTop + box.clientHeight >= box.scrollHeight - 8) : true

    var rows = ''
    for (var i = 0; i < lines.length; i++) {
      var sev = logSev(lines[i])
      rows += '<div class="ow-log-line' + (sev ? ' ow-log-line-' + sev : '') + '">' +
        '<span class="ow-log-dot"></span><span class="ow-log-txt">' + esc(lines[i]) + '</span></div>'
    }

    secLog.innerHTML =
      viewHead('log', t('log')) +
      '<details class="ow-fold ow-log"' + (logOpen ? ' open' : '') + '>' +
        '<summary class="ow-flex ow-gap ow-between"><span class="ow-log-sum-lbl">' + esc(t('log')) + ' · ' + lines.length + '</span>' +
          '<span class="ow-log-acts">' +
            '<button type="button" class="ow-log-btn' + (logFollow ? ' on' : '') + '" data-lg-act="follow" title="' + esc(t('followLog')) + '">' + ic('arrow-down') + '</button>' +
            '<button type="button" class="ow-log-btn" data-lg-act="copy" title="' + esc(t('copyLog')) + '">' + ic('copy') + '</button>' +
          '</span></summary>' +
        '<div class="ow-fold-body ow-log-body">' + rows + '</div>' +
      '</details>'

    var de = secLog.querySelector('.ow-log')
    if (de) {
      de.addEventListener('toggle', function () {
        logOpen = de.open
        try { localStorage.setItem('dsh-owui-logopen', logOpen ? '1' : '0') } catch (e) { /* ignore */ }
      })
      var body = de.querySelector('.ow-log-body')
      if (body) body.scrollTop = (logFollow || wasBottom) ? body.scrollHeight : prevTop
      var fb = de.querySelector('[data-lg-act="follow"]')
      if (fb) fb.addEventListener('click', function (ev) {
        ev.preventDefault()
        logFollow = !logFollow
        try { localStorage.setItem('dsh-owui-logfollow', logFollow ? '1' : '0') } catch (e) { /* ignore */ }
        renderLogRegion()
      })
      var cp = de.querySelector('[data-lg-act="copy"]')
      if (cp) cp.addEventListener('click', function (ev) {
        ev.preventDefault()
        copyText(lines.join('\n'))
        var old = cp.textContent
        cp.textContent = t('copied')
        setTimeout(function () { cp.textContent = old }, 1200)
      })
    }
  }

  function refreshDynamic() {
    renderNotice()
    // Only the page on screen is rebuilt. Rendering the five hidden pages every 3 s
    // was both wasted work and the reason the whole dashboard used to be one long
    // scroll: nothing was ever really off screen.
    if (view === 'home') renderHome()
    else if (view === 'usage') renderUsageRegion()
    else if (view === 'models') renderModelsRegion()
    else if (view === 'guide') renderGuideRegion()
    else if (view === 'log') renderLogRegion()
  }
  function renderAll() {
    applyView()
    renderHeader()
    renderNotice()
    renderHome()
    renderConfigRegion()
    renderUsageRegion()
    renderModelsRegion()
    renderGuideRegion()
    renderLogRegion()
  }
  // Tabler Icons v3 (MIT license, https://tabler.io/icons) - inner markup of
  // the outline 24x24 set, inlined so the panel makes zero external requests.
  // stroke="currentColor" follows the DSH theme; size comes from CSS (.ow-ic).
  var ICONS = {
    'activity': '<path d="M3 12h4l3 8l4 -16l3 8h4" />',
    'arrow-down': '<path d="M12 5l0 14" /><path d="M18 13l-6 6" /><path d="M6 13l6 6" />',
    'bolt': '<path d="M13 3l0 7l6 0l-8 11l0 -7l-6 0l8 -11" />',
    'chart-bar': '<path d="M3 13a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -6" /><path d="M15 9a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -10" /><path d="M9 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v14a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -14" /><path d="M4 20h14" />',
    'chevron-left': '<path d="M15 6l-6 6l6 6" />',
    'chevron-right': '<path d="M9 6l6 6l-6 6" />',
    'copy': '<path d="M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666" /><path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1" />',
    'cpu': '<path d="M5 5m0 1a1 1 0 0 1 1 -1h12a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-12a1 1 0 0 1 -1 -1z" /><path d="M9 9h6v6h-6z" /><path d="M3 10h2" /><path d="M3 14h2" /><path d="M10 3v2" /><path d="M14 3v2" /><path d="M21 10h-2" /><path d="M21 14h-2" /><path d="M14 21v-2" /><path d="M10 21v-2" />',
    'device-floppy': '<path d="M6 4h10l4 4v10a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2" /><path d="M10 14a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M14 4l0 4l-6 0l0 -4" />',
    'download': '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 11l5 5l5 -5" /><path d="M12 4l0 12" />',
    'file-text': '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" /><path d="M9 9l1 0" /><path d="M9 13l6 0" /><path d="M9 17l6 0" />',
    'key': '<path d="M16.555 3.843l3.602 3.602a2.877 2.877 0 0 1 0 4.069l-2.643 2.643a2.877 2.877 0 0 1 -4.069 0l-.301 -.301l-6.558 6.558a2 2 0 0 1 -1.239 .578l-.175 .008h-1.172a1 1 0 0 1 -.993 -.883l-.007 -.117v-1.172a2 2 0 0 1 .467 -1.284l.119 -.13l.414 -.414h2v-2h2v-2l2.144 -2.144l-.301 -.301a2.877 2.877 0 0 1 0 -4.069l2.643 -2.643a2.877 2.877 0 0 1 4.069 0" /><path d="M15 9h.01" />',
    'player-play': '<path d="M7 4v16l13 -8l-13 -8" />',
    'player-stop': '<path d="M5 7a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2l0 -10" />',
    'refresh': '<path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4" /><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />',
    'settings': '<path d="M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065" /><path d="M9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />',
    'shield-check': '<path d="M11.46 20.846a12 12 0 0 1 -7.96 -14.846a12 12 0 0 0 8.5 -3a12 12 0 0 0 8.5 3a12 12 0 0 1 -.09 7" /><path d="M15 19l2 2l4 -4" />',
  }
  function ic(name, cls) {
    var body = ICONS[name]
    if (!body) return ''
    return '<svg class="ow-ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>'
  }

  // Accent hues: one colour family per section (header + its data), plus a
  // cycling palette for the per-model share bars. Fixed pastel-400 tones that
  // stay legible on both the light and dark DSH themes; everything tints via
  // CSS vars (--ow-hc / --ow-sc / --ow-bar) so the neutral layers keep using
  // the DSH theme tokens.
  var SEC_COLOR = { status: '#60a5fa', config: '#a78bfa', usage: '#34d399', models: '#f472b6', guide: '#22d3ee', log: '#fbbf24' }
  var SEC_ICON = { status: 'activity', config: 'settings', usage: 'chart-bar', models: 'cpu', guide: 'key', log: 'file-text' }
  var BAR_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#f472b6', '#22d3ee']
  var STAT_COLORS = { calls: '#60a5fa', inTok: '#34d399', outTok: '#f472b6', cached: '#a78bfa', cacheHit: '#a78bfa', latency: '#94a3b8', ttft: '#22d3ee', reasoning: '#c084fc', errs: '#f87171', est: '#fb923c', cost: '#fbbf24' }
  function secHead(key, label) {
    var c = SEC_COLOR[key]
    return '<div class="ow-sec-h"' + (c ? ' style="--ow-hc:' + c + '"' : '') + '>' + ic(SEC_ICON[key] || '') + esc(label) + '</div>'
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }
  function fmt(n) { return (n || 0).toLocaleString() }
  // Money formatter for cost values: 0.42 -> "0.42", 12.5 -> "12.5", 130 -> "130".
  function fmtMoney(n) {
    n = Number(n) || 0
    if (n >= 100) return n.toFixed(0)
    if (n >= 1) return n.toFixed(2).replace(/\.?0+$/, '')
    return (n.toFixed(4).replace(/\.?0+$/, '')) || '0'
  }
  // Duration with unified short units: 800 ms / 12 s / 2.3 min (never a long
  // "130,000 ms"). Trade ~1% precision for a readable number.
  function fmtDur(ms) {
    ms = Number(ms) || 0
    if (ms < 1000) return Math.round(ms) + ' ms'
    if (ms < 60000) return (Math.round(ms / 100) / 10) + ' s'
    return (Math.round(ms / 6000) / 10) + ' min'
  }
  // Compact formatter for the per-model table: 139,062 -> 139.1K, 58,132,042 -> 58.1M.
  function fmtC(n) {
    n = n || 0
    if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B'
    if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M'
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.?0+$/, '') + 'K'
    return String(n)
  }

  // ---- boot ----
  // Follow the DSH shell's light/dark flag (toggled on <body data-ds-dark-theme>);
  // the panel switch picks its colours per mode and stays in sync at runtime.
  function isDark() {
    return !!(document.body && document.body.hasAttribute('data-ds-dark-theme'))
  }
  function applyMode() {
    var d = isDark()
    panel.classList.toggle('ow-dark', d)
    panel.classList.toggle('ow-light', !d)
  }
  var destroyed = false
  var timers = []
  var themeObserver = null
  applyMode()
  if (typeof MutationObserver !== 'undefined' && document.body) {
    try {
      themeObserver = new MutationObserver(function () { applyMode(); if (mode === 'overlay') anchorOverlay() })
      themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    } catch (e) { themeObserver = null /* ignore */ }
  }
  renderAll()
  poll()
  if (mode === 'overlay') {
    anchorOverlay()
    var repin = setTimeout(anchorOverlay, 400) // re-pin once layout/fonts have settled
    timers.push(repin)
    // Boot-only anchor poll: the shell mounts after this script, so re-anchor
    // every 800ms until the real scroller has been seen on 5 consecutive ticks,
    // then STOP the timer. Afterwards ResizeObserver + the window resize listener
    // keep the overlay pinned - no perpetual timer ever runs.
    var anchorHits = 0
    var anchorTimer = setInterval(function () {
      if (document.hidden) return
      if (anchorOverlay()) {
        anchorHits += 1
        if (anchorHits >= 5) { clearInterval(anchorTimer) }
      } else {
        anchorHits = 0 // shell lost (remount/reload): keep polling until stable again
      }
    }, 800)
    timers.push(anchorTimer)
  }
  // Polling policy: full re-render every 3s ONLY while the panel is open; the
  // closed panel keeps just the pill dot honest with a slow 10s status fetch;
  // usage refreshes every 8s while open; everything pauses when the page is
  // hidden behind other windows/tabs. The embedded panel is always "open".
  function usageTick() {
    if (destroyed || document.hidden || !panel.classList.contains('open')) return
    var cfg = (snap && snap.config) || form || {}
    if (!String(cfg.baseUrl || '').trim()) return
    loadUsage()
    // The model table is a slower read (three sources) and only changes when the user
    // acts, so it rides the same tick but is only fetched once per open panel - the
    // toggles refresh it themselves.
    loadModels(false)
  }
  timers.push(setInterval(function () {
    if (destroyed || document.hidden || !panel.classList.contains('open')) return
    poll()
  }, 3000))
  if (mode === 'overlay') {
    timers.push(setInterval(function () {
      if (destroyed || document.hidden || panel.classList.contains('open')) return
      api('status').then(function (r) {
        snap = r || snap
        updatePill(stateMeta())
      }).catch(function () { /* keep last known */ })
    }, 10000))
  }
  timers.push(setInterval(usageTick, 8000))

  // Tear one instance down completely: timers, observers, listeners, DOM.
  // Used by the client half when the sidebar tab unmounts (plugin stop/update).
  function destroyInstance() {
    destroyed = true
    for (var i = 0; i < timers.length; i++) { try { clearInterval(timers[i]) } catch (e) {} }
    if (shellObserver) { try { shellObserver.disconnect() } catch (e) {} shellObserver = null }
    if (themeObserver) { try { themeObserver.disconnect() } catch (e) {} themeObserver = null }
    for (var j = 0; j < tracked.length; j++) {
      try { tracked[j][0].removeEventListener(tracked[j][1], tracked[j][2]) } catch (e) {}
    }
    tracked.length = 0
    try { if (btn && btn.parentNode) btn.parentNode.removeChild(btn) } catch (e) {}
    try { if (panel.parentNode) panel.parentNode.removeChild(panel) } catch (e) {}
  }
  return { destroy: destroyInstance, setLang: setLang }
}

/* ---------------------------------------------------------------------------
 * The two decisions the dashboard must never get wrong, kept as pure functions
 * outside the factory so they can be tested without a DOM.
 *
 * 1. usageView - what the usage card is allowed to claim.
 *
 *    The naive renderer collapses four situations into two, and three of the four
 *    collapse into "0", which is a lie in all three:
 *
 *      range really had no calls        -> "0 calls" is TRUE
 *      read failed, no data ever       -> "0 calls" is a LIE ("unknown" is honest)
 *      read failed, older data on hand -> old numbers are TRUE but not CURRENT
 *      proxy answered without summary  -> the range is UNKNOWN, not empty
 *
 * 2. whyAction - why a control is unavailable.
 *
 *    A greyed button with no explanation is a dead end: the user can see it will
 *    not respond and has no way to learn what would make it respond.
 * ------------------------------------------------------------------------- */

/**
 * Average time to first token, or null when nothing was measured.
 *
 * The stored column is a sum of measured samples and a zero for every call that
 * never produced a chunk. Dividing that sum by all calls would report a fast start
 * for calls that never started, so the divisor is the count of MEASURED samples,
 * and no measured samples means the honest answer is "we do not know" (null), not
 * a confident 0 ms.
 *
 * @param {object} summary  a usage summary (ttft_ms sum, ttft_calls count)
 * @returns {number|null} milliseconds, or null when there is nothing to average
 */
export function ttftAverage(summary) {
  const s = summary || {}
  const measured = Number(s.ttft_calls) || 0
  if (measured <= 0) return null
  const total = Number(s.ttft_ms) || 0
  return total / measured
}

/**
 * @param {object} input
 * @param {boolean} input.configured  a backend URL is set, so a read is meaningful
 * @param {boolean} input.hasData     a successful read is currently on screen
 * @param {string}  input.err         why the newest read failed ('' when it did not)
 * @param {number}  input.readAt      when the data on screen was read (ms epoch)
 * @param {number}  input.now         now (ms epoch)
 * @param {boolean} input.hasSummary  the payload carried a summary object
 * @returns {{state: string, reason: string, agoMs: number}}
 *   state: 'unconfigured' | 'loading' | 'unknown' | 'stale' | 'no-summary' | 'fresh'
 */
export function usageView(input) {
  const i = input || {}
  const err = String(i.err || '')
  const now = Number(i.now) || 0
  const readAt = Number(i.readAt) || 0
  const agoMs = readAt > 0 && now >= readAt ? now - readAt : 0
  if (!i.configured) return { state: 'unconfigured', reason: '', agoMs: 0 }
  if (!i.hasData) {
    // No data yet: either the first read is still in flight, or it failed. Different
    // words on screen, and neither of them is "0".
    return err
      ? { state: 'unknown', reason: err, agoMs: 0 }
      : { state: 'loading', reason: '', agoMs: 0 }
  }
  // Data is on screen. A failed refresh does not invalidate it - it dates it.
  if (err) return { state: 'stale', reason: err, agoMs }
  if (i.hasSummary === false) return { state: 'no-summary', reason: '', agoMs: 0 }
  return { state: 'fresh', reason: '', agoMs: 0 }
}

/**
 * Why a control is unavailable, or '' when it is available.
 *
 * @param {string} action 'start' | 'stop' | 'login' | 'install-deps'
 * @param {object} facts  { busy, running, pythonOk, installing }
 * @param {(key: string) => string} say  message lookup
 */
export function whyAction(action, facts, say) {
  const f = facts || {}
  const t = (key) => (typeof say === 'function' ? say(key) : key)
  if (action === 'install-deps') {
    // "installing" is the more specific answer, so it wins over busy.
    if (f.installing) return t('installDepsRunning')
    if (f.busy) return t('whyBusy')
    if (f.pythonOk === false) return t('whyNoPython')
    return ''
  }
  if (f.busy) return t('whyBusy')
  if (action === 'start' && f.running) return t('whyRunning')
  if (action === 'stop' && !f.running) return t('whyNotRunning')
  return ''
}

/**
 * One CSV field, quoted only when it has to be.
 *
 * Two things here are not cosmetic:
 *
 * 1. A cell that starts with = + - @ (or a tab/CR) is a FORMULA to Excel and
 *    Sheets, and a model name is attacker-influenced text as far as this file is
 *    concerned - a name like `=HYPERLINK(...)` would execute on open. Prefixing
 *    with an apostrophe makes the cell text again; Excel hides the apostrophe.
 * 2. Only numbers skip that treatment, because a leading minus on a number is a
 *    sign, not an injection.
 *
 * @param {*} value  cell value
 * @returns {string} the field, ready to be joined with commas
 */
export function csvCell(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  let s = String(value)
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"'
  return s
}

/**
 * The per-request table as CSV text.
 *
 * Columns are fixed rather than derived from the first row: a request that failed
 * before any token was counted still has to line up with the ones that did, and a
 * column that vanishes when every value is empty would make two exports of the same
 * range have different shapes.
 *
 * `status` is written as words ("ok" / "interrupted"), not as the stored 200 / 0:
 * the proxy stores 0 for "the answer was cut", which in a spreadsheet reads like a
 * failed HTTP call, and "200" says nothing about whether the stream finished.
 *
 * @param {Array<object>} rows  rows from /v1/usage?range=recent
 * @param {object} [opts]       { currency, priceOf(model,row) -> number|null }
 * @returns {string} CSV text, CRLF line endings, no BOM
 */
export function requestsCsv(rows, opts) {
  const o = opts || {}
  const priceOf = typeof o.priceOf === 'function' ? o.priceOf : () => null
  // The currency lives in the header, not in every cell: a cost column of bare
  // numbers is unreadable a week later, and repeating the symbol 50 times makes
  // the column impossible to sum without cleaning it first.
  const costHead = o.currency ? 'cost (' + String(o.currency).replace(/"/g, '') + ')' : 'cost'
  const head = ['time', 'model', 'status', 'stream', 'in_tokens', 'out_tokens',
    'cached_tokens', 'reasoning_tokens', 'ttft_ms', 'latency_ms', costHead, 'estimated', 'error']
  const lines = [head.join(',')]
  for (const row of Array.isArray(rows) ? rows : []) {
    const r = row || {}
    const cost = priceOf(r.model, r)
    lines.push([
      csvCell(timeOf(r.ts)),
      csvCell(r.model || ''),
      csvCell(Number(r.status) === 200 ? 'ok' : 'interrupted'),
      csvCell(r.is_stream ? 'stream' : 'json'),
      csvCell(Number(r.in_tokens) || 0),
      csvCell(Number(r.out_tokens) || 0),
      csvCell(Number(r.cached_tokens) || 0),
      csvCell(Number(r.reasoning_tokens) || 0),
      // An unmeasured first-token time is empty, never 0: 0 would sort as the
      // fastest request in the file and average down every column built on it.
      csvCell(Number(r.ttft_ms) > 0 ? Number(r.ttft_ms) : ''),
      csvCell(Number(r.latency_ms) || 0),
      csvCell(cost === null || cost === undefined ? '' : Number(cost)),
      csvCell(r.estimated ? 'yes' : ''),
      csvCell(r.error || ''),
    ].join(','))
  }
  return lines.join('\r\n') + '\r\n'
}

/** Unix seconds -> local `YYYY-MM-DD HH:MM:SS`, or '' when the row has no time. */
export function timeOf(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n * 1000)
  const p = (v) => String(v).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

/** `YYYY-MM-DD` or '' when the value is not a plain date. */
function dayKeyOf(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''))
  return m ? m[1] + '-' + m[2] + '-' + m[3] : ''
}

// Day labels are dates, not instants: step them in UTC space so a daylight-saving
// change can never turn "the next day" into "the same day plus 23 hours".
function dayMsOf(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN
}

function keyOfMs(ms) {
  const d = new Date(ms)
  const p = (v) => String(v).padStart(2, '0')
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate())
}

/**
 * Turn the proxy's `daily` series into a drawable one, or say why it cannot be drawn.
 *
 * The proxy only returns days that have rows, so a missing day is absent from the
 * array rather than present as zero. Those two are different claims - "nothing was
 * recorded" versus "we measured nothing" - and filling the gap with 0 would draw a
 * dip that never happened. Gaps therefore become explicit empty slots, and the count
 * is reported so the reader knows part of the axis is silence, not traffic.
 *
 * `state`:
 *   'insufficient' - fewer than two days with rows; one value is not a curve.
 *   'zero'         - two or more days, but no tokens on any of them.
 *   'drawn'        - at least one day carried tokens.
 */
export function trendSeries(daily, opts) {
  const maxBars = Math.max(2, Number((opts && opts.maxBars) || 30))
  const rows = (Array.isArray(daily) ? daily : [])
    .filter((r) => r && dayKeyOf(r.day))
    .sort((a, b) => dayMsOf(dayKeyOf(a.day)) - dayMsOf(dayKeyOf(b.day)))
  if (rows.length < 2) return { state: 'insufficient', bars: [], max: 0, gaps: 0 }
  const byDay = new Map()
  for (const r of rows) byDay.set(dayKeyOf(r.day), r)
  const end = dayMsOf(dayKeyOf(rows[rows.length - 1].day))
  let start = dayMsOf(dayKeyOf(rows[0].day))
  // Cap the window to the most recent `maxBars` days: a year of history would
  // otherwise become a 365-wide stripe nobody can read.
  if (Math.round((end - start) / 86400000) + 1 > maxBars) {
    start = end - (maxBars - 1) * 86400000
  }
  const bars = []
  let gaps = 0
  for (let ms = start; ms <= end; ms += 86400000) {
    const key = keyOfMs(ms)
    const row = byDay.get(key)
    if (!row) {
      gaps++
      bars.push({ day: key, missing: true, calls: 0, tokens: 0 })
      continue
    }
    bars.push({
      day: key,
      missing: false,
      calls: Number(row.calls) || 0,
      tokens: (Number(row.in_tokens) || 0) + (Number(row.out_tokens) || 0),
    })
  }
  const max = bars.reduce((m, b) => (b.missing ? m : Math.max(m, b.tokens)), 0)
  return { state: max > 0 ? 'drawn' : 'zero', bars, max, gaps }
}

/* ------------------------------------------------------------------------- *
 * The connection guide
 *
 * Everything here is derived from the config the proxy is actually running with,
 * never written out as a literal. A guide that says 127.0.0.1:8000 while the
 * proxy listens somewhere else is worse than no guide: it is wrong with the full
 * authority of a document. The same reason applies to the model list - a snippet
 * naming a model the backend stopped serving sends the reader chasing a 404.
 *
 * The other thing the guide has to say out loud is that the proxy does not check
 * the Authorization header it receives. That is safe only because it binds to
 * loopback, so the moment `host` is changed the safety argument changes with it
 * and the guide says so instead of staying quiet.
 * ------------------------------------------------------------------------- */

/** Is this bind address reachable from another machine? */
function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true
  // 127.0.0.0/8 is loopback in its entirety, not just 127.0.0.1.
  if (/^127\./.test(h)) return true
  return false
}

/**
 * What to tell a client that wants to use this proxy.
 *
 * @param {object} cfg  the resolved config ({host, port, baseUrl}) or null
 * @param {object} [opts]  { models: string[] } - ids the backend serves right now
 * @returns {object} the guide, ready to render
 */
export function connectGuide(cfg, opts) {
  const c = cfg || {}
  const o = opts || {}
  const bindHost = String(c.host || '').trim() || '127.0.0.1'
  // A port outside 1..65535 is not a port: clamping it to 1 would print a guide
  // pointing at the telnet port, which looks authoritative and is useless.
  const rawPort = Math.floor(Number(c.port))
  const port = Number.isFinite(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 8000
  // 0.0.0.0 and :: are bind addresses. A client cannot dial them on every OS
  // (Windows resolves 0.0.0.0 to the local machine, macOS does not), so the guide
  // shows the loopback address as the dial target and says what the bind is.
  const wildcard = bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '[::]'
  const dialHost = wildcard ? '127.0.0.1' : bindHost
  const base = 'http://' + dialHost + ':' + port + '/v1'
  const loopback = isLoopbackHost(bindHost)
  const models = Array.isArray(o.models) ? o.models.filter((m) => typeof m === 'string' && m) : []
  const model = models.length ? models[0] : 'your-model-id'

  // `what` and `note` are translation KEYS, not sentences: this function stays pure
  // and locale-free, and the renderer turns them into words. A guide that says
  // "max_tokens is required" inside a Chinese panel is the same bug as a hardcoded
  // port - correct in one language only.
  const endpoints = [
    { method: 'POST', path: '/v1/chat/completions', what: 'epChat' },
    { method: 'POST', path: '/v1/messages', what: 'epMessages', note: 'epMessagesNote' },
    { method: 'POST', path: '/v1/responses', what: 'epResponses' },
    { method: 'GET', path: '/v1/models', what: 'epModels' },
    { method: 'GET', path: '/v1/usage', what: 'epUsage' },
    { method: 'GET', path: '/health', what: 'epHealth' },
  ]

  // Every snippet carries the two facts it needs to be runnable as-is: the address
  // this proxy is actually on, and a model id the backend actually serves.
  const snippets = [
    {
      id: 'curl-chat',
      title: 'snipCurl',
      lang: 'bash',
      body: 'curl ' + base + '/chat/completions \\\n' +
        "  -H 'Content-Type: application/json' \\\n" +
        "  -H 'Authorization: Bearer anything' \\\n" +
        "  -d '{\"model\":\"" + model + '\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}\'',
    },
    {
      id: 'curl-anthropic',
      title: 'snipCurlAnthropic',
      lang: 'bash',
      body: 'curl ' + base + '/messages \\\n' +
        "  -H 'Content-Type: application/json' \\\n" +
        "  -d '{\"model\":\"" + model + '\",\"max_tokens\":64,' +
        '"messages":[{"role":"user","content":"hi"}]}\'',
    },
    {
      id: 'dsh',
      title: 'snipDsh',
      lang: 'yaml',
      body: 'chat2api:\n' +
        '  api: openai-completions\n' +
        '  baseURL: ' + base + '\n' +
        '  headers:\n' +
        '    Authorization: Bearer chat2api-local\n' +
        '  models:\n' +
        '    - id: ' + model + '\n',
    },
  ]

  // Only the caveats that are actually true of this process are listed, and only one
  // of the two: "no inbound auth is safe because loopback" is a contradiction when
  // the process is bound to 0.0.0.0, so the exposed wording (which carries the
  // same fact) replaces it rather than appearing beside it.
  const warnings = []
  if (!loopback) warnings.push({ id: 'exposed', severity: 'warn' })
  else warnings.push({ id: 'no-auth', severity: 'info' })

  return {
    base,
    bindHost,
    dialHost,
    port,
    wildcard,
    loopback,
    // True when the bind address is reachable from another machine, i.e. when the
    // "no inbound auth" fact stops being harmless.
    exposed: !loopback,
    models,
    endpoints,
    snippets,
    warnings,
  }
}
