# Computer Use MCP 设置指南

[浏览器选择与排障](browser-setup.md) · [工作流录制与重放](workflow-recording-design.md) · [工具加载与上下文](tool-context.md) · [安全说明](wiki/safety.md)

本文说明 Computer Use MCP 的本机管理页、命令行配置、数据目录、并发配额与常用选项。安装后使用 `computer-use-mcp`；在源码目录中可将下文的 `computer-use-mcp` 替换为 `node .\mcp\cli.mjs`。

## 本机管理页与命令行

### 本机管理页（`computer-use-mcp ui`）

运行 `computer-use-mcp ui` 可启动仅监听本机回环地址的管理页。页面采用**4 个常用分组 + 可搜索高级设置**结构，高频开关直达，业务参数按需展开：

- **常用**：集中展示 4 项最核心开关与模式——`computerUseEnabled`（启用桌面操控）、`desktopTarget`（桌面工作方式）、`browser.enabled`（启用浏览器操控）、`overlay.progressEnabled`（思考与操作浮窗）。
- **浏览器**：配置浏览器引擎、窗口可见性、保留登录范围及 Computer Use MCP 扩展安装与状态检查，细项参数按需展开。
- **工具与学习**：选择工具加载预设（默认全量 26 项 / `lite` 12 项 / `lazy` 1 项 / `custom`）与自定义清单，配置[学习模式](learning.md)（默认 `explicit`）。自定义清单只在选择 `custom` 后展示，复盘频率只在选择 `auto` 后展示。
- **权限与急停**：选择审批模式，设置接管提示、角落急停和停止快捷键。应用、启动与按键限制在高级设置的策略分区内调整。
- **可搜索高级设置**：保留全部 **14 个完整分区** 与全部 **92 个配置路径**（`general`、`browser`、`extension`、`vision`、`llm`、`overlay`、`update`、`tools`、`policy`、`privacy`、`concurrency`、`learning`、`failsafe`、`guard`），支持按名称或路径快速搜索、实时校验、批量保存和单项恢复默认值。

修改会在短暂停顿后自动保存，切换页面或语言会保留尚未保存的输入。清空高级搜索框可返回分区浏览。只想还原某一项时，使用该项旁的重置按钮。恢复全部默认值的按钮只在高级设置中显示，操作前会要求确认。

### 命令行配置

建议先查看生效配置；修改启动项后重启客户端的 MCP 连接，核对生效模式和工具列表：

```powershell
computer-use-mcp config show
computer-use-mcp config get concurrency.maxConcurrentScreenshots
computer-use-mcp config set concurrency.maxConcurrentScreenshots 2
computer-use-mcp config validate
computer-use-mcp doctor
```

- `computer-use-mcp config reset <路径>` 恢复单项默认值；省略路径会重置全部配置。
- `computer-use-mcp config validate --file <文件>` 可单独校验待部署的 JSON 配置文件。

以下配置示例允许 2 个具名无头浏览器工作区并行运行，将同时截图上限设为 2，并保留静默桌面操作入口：

```json
{
  "desktopTarget": "quiet",
  "browser": {
    "enabled": true,
    "app": "edge",
    "signIn": false
  },
  "concurrency": {
    "maxBrowserSessions": 2,
    "maxConcurrentScreenshots": 2,
    "namedBrowserVisibility": "headless",
    "desktopContentionMode": "smart_queue"
  }
}
```

并行调用时请为每个任务传入独立的 `browserSession`，使用 `agent:new-tab` 打开专用标签页，并在后续请求复用同一会话与返回的 `browserTab`。参见[工具调用示例](wiki/clients/README.md#只支持-mcp-tools-的客户端)。

## 数据目录、优先级与升级

- **配置文件与目录**：Windows 默认数据根目录为 `%LOCALAPPDATA%\computer-use-mcp`，配置文件为 `%LOCALAPPDATA%\computer-use-mcp\config.json`。设置绝对路径 `WCU_DATA_DIR` 可指定完整数据根目录；设置 `WCU_CONFIG_FILE` 可仅指定配置文件；命令行 `--config <文件>` 优先级高于环境变量与默认文件。
- **加载优先级**：默认值 -> 配置文件 -> `WCU_SETTINGS_JSON` -> 专用环境变量 -> 命令行参数；受管策略锁定的路径（`policy.lockedSettings`）始终拥有最终优先级。环境变量覆盖仅作用于对应进程。
- **子目录用途**：数据根目录下，`agent-browser` 保存专用浏览器配置，`downloads` 保存下载文件，`test-cases` 与 `experience` 保存工作流和本地经验，`control` 保存实例控制信息。`WCU_BROWSER_PROFILE`（或 `browser.profileDir`）与 `WCU_BROWSER_DOWNLOADS`（或 `browser.downloadsDir`）可分别改写浏览器配置与下载目录。Windows 原生编译缓存保留在本机文件系统。
- **升级步骤**：升级前先完成运行中的任务，退出正在运行的客户端、本机代理与相关专用浏览器，再同步更新 MCP 服务与原生组件，避免不同进程混用输入互斥量或浏览器锁。个人标签页连接需使用 **Computer Use MCP 扩展 0.1.5**，请在扩展工具栏应用更新或在浏览器扩展管理页重新加载。
- **数据导入（可选）**：服务启动时只读取当前独立数据根目录，不会自动扫描其他目录。如需从备份或既有数据目录导入配置与本地数据，先备份并用 `--dry-run` 预览（源目录须包含 `config.json` 或 `settings.json`，可用 `--to` 指定目标目录；迁移命令亦接受绝对路径 `WCU_LEGACY_DATA_DIR` 作为来源，常规启动不读取该变量）：

```powershell
computer-use-mcp config migrate --from "D:\BackupData" --dry-run
computer-use-mcp config migrate --from "D:\BackupData"
computer-use-mcp config show
```

## 并发与资源限制

除 `failsafe.armEscForBrowser` 外，下表字段均位于 `concurrency` 命名空间下。可通过 `config get <路径>` 查询，或按客户端进程设置对应环境变量。不同并发配额下的实测表现见[浏览器并发性能](impl/browser-performance.md)。

| 配置路径 | 默认值 | 范围与含义 | 环境变量 |
| --- | --- | --- | --- |
| `concurrency.defaultBrowserSession` | 空 | 默认具名工作区。1–64 字符，首字符为字母或数字，其余可含 `.`、`_`、`-` | `WCU_BROWSER_SESSION` |
| `concurrency.maxBrowserSessions` | `8` | `1–32`，每条连接的最大具名工作区数 | `WCU_MAX_BROWSER_SESSIONS` |
| `concurrency.maxTabsPerSession` | `8` | `1–32`，每个工作区的最大标签页数 | `WCU_MAX_TABS_PER_SESSION` |
| `concurrency.maxTotalTabs` | `32` | `1–128`，每个浏览器控制器的总标签页上限 | `WCU_MAX_TOTAL_TABS` |
| `concurrency.maxBrowserProcesses` | `4` | `1–16`，最大临时专用浏览器进程数 | `WCU_MAX_BROWSER_PROCESSES` |
| `concurrency.maxInFlightBrowserCalls` | `16` | `1–64`，同一浏览器在途具名请求数上限 | `WCU_MAX_INFLIGHT_BROWSER` |
| `concurrency.maxConcurrentScreenshots` | `4` | `1–8`，同一浏览器并发截图与带图快照共享配额 | `WCU_MAX_CONCURRENT_SCREENSHOTS` |
| `concurrency.browserSessionIdleMs` | `600000` | `60000–7200000`，空闲工作区回收时间（毫秒） | `WCU_BROWSER_SESSION_IDLE_MS` |
| `concurrency.namedBrowserVisibility` | `headless` | 具名临时工作区可见性；`inherit` 继承 `browser.visible`（受浏览器实现限制） | `WCU_NAMED_BROWSER_VISIBILITY` |
| `concurrency.signInPolicy` | `share_tabs` | 持久登录配置按任务分标签页；`ephemeral_context` 请求临时隔离上下文 | `WCU_CONCURRENT_SIGNIN_POLICY` |
| `concurrency.desktopContentionMode` | `smart_queue` | 桌面争用处理：`smart_queue` 排队等待，`fail_fast` 立即报错 | `WCU_DESKTOP_CONTENTION` |
| `concurrency.desktopQueueTimeoutMs` | `15000` | `0–60000`，桌面排队最长等待时间（毫秒） | `WCU_DESKTOP_QUEUE_TIMEOUT_MS` |
| `concurrency.desktopMaxWaiters` | `8` | `0–32`，桌面等待队列最大长度 | `WCU_DESKTOP_MAX_WAITERS` |
| `concurrency.brokerMode` | `auto` | Windows 自动协调同一交互会话内的多客户端；`off` 关闭共享代理 | `WCU_BROKER_MODE` |
| `failsafe.armEscForBrowser` | `false` | 仅存在后台浏览器活动时是否武装全局 Esc 急停 | `WCU_ARM_ESC_FOR_BROWSER` |

同一标签页上的操作按序执行；独立 `wait_for` 会在轮询间隙让出标签页，单页 `batch` 在整批完成前持续持有目标。多个工作区可并行读写各自页面，但复用同一持久化登录配置时可能共用账号态。真实键鼠、前台焦点和剪贴板仍由当前 Windows 交互会话统一串行协调。调高并发值前，请先评估浏览器内存、CPU 与排队耗时；仅需页面文字时可关闭截图以减少开销。

## 常用配置速查

| 类别 | 关键路径与默认行为 |
| --- | --- |
| 操控范围 | `computerUseEnabled`（默认 `true`）、`browser.enabled`（默认 `true`）、`browser.first`（默认 `true`，网页优先走浏览器通道）。仅需网页自动化时可关闭 `computerUseEnabled`。`session.defaultEnabled` 默认 `on`，`session.requireInitialPlan` 默认 `false`。 |
| 桌面工作方式 | `desktopTarget`（`WCU_WORK_MODE`）支持 `quiet`、`fast`、`direct`。无配置文件且未显式指定时默认 `direct`；存在配置文件且未指定时默认 `quiet`。 |
| 专用浏览器 | `browser.app` 支持 `default`、`edge`、`chrome`、`firefox`、`custom`（配 `browser.path`）。`browser.visible` 默认 `true`；具名临时工作区可见性由 `concurrency.namedBrowserVisibility` 单独控制。[Firefox](browser-bidi.md) 自动启动仅支持无头模式。 |
| 保留登录 | `browser.signIn` 默认 `false`。开启后 `browser.signInMode` 默认 `all`；推荐 `allowlist` + `browser.signInSites`，`browser.signInMatch` 默认 `subdomains`。`browser.signInIsolation` 默认 `isolated`，仅在互信站点跨域单点登录时显式设为 `shared`。 |
| 个人浏览器与外部端点 | `browser.extension` 默认 `true`（需安装扩展，默认逐页授权，可在扩展中更改范围）；`browser.attachUser` 远程调试默认 `false`；`browser.cdpUrl` 与 `browser.bidiUrl` 可指向外部专用端点。详见[浏览器选择与排障](browser-setup.md)和[扩展隐私说明](browser-extension-privacy.md)。 |
| 本地文件白名单 | `browser.allowedFileRoots`（`WCU_ALLOWED_FILE_ROOTS`）限制本地文件读取根目录；`browser.allowedUploadRoots`（`WCU_ALLOWED_UPLOAD_ROOTS`）限制上传根目录。按任务保持最小路径范围。 |
| 工具与输出 | `tools.preset` 支持 `auto`、`full`、`lite`、`lazy`、`custom`（配合 `tools.enabledTools`）；`tools.mode` 支持 `full`、`lite`、`lazy`（默认 `full`，26 项）。`taskListMode` 默认 `auto`，设为 `plan` 暴露 `plan`/`task`。`imageMode` 默认 `inline`，可改 `file`。 |
| 视觉与浮窗 | `vision.enabled` 默认 `false`，`vision.fallbackMode` 支持 `auto`（默认）和 `explicit`，`vision.python` 指定 Python。`indicator.*` 管理接管提示条与光标，`overlay.*` 管理进度浮窗内容（`source` / `summary`）、位置、尺寸、透明度与锁定。 |
| 策略与审批 | `policy.mode` 默认 `standard`（可选 `guarded`、`strict`）；`policy.approvalMode` 默认 `prompt`（可选 `full-access`）；`policy.approvalChannel` 默认 `auto`（可选 `elicitation`、`native`）；`policy.approvalTimeoutMs` 默认 `45000`。 |
| 应用与隐私 | `policy.allowedApps`、`policy.allowedLaunchPrograms`、`policy.allowLaunchArguments`、`policy.blockedHotkeys`、`policy.allowTemporaryPaste` 控制应用与输入边界；`guard.protectParentHost` 保护父进程；`privacy.discovery` 支持 `native` / `anonymous`；`privacy.windowCapture` 支持 `standard` / `no-occluded-fallback` / `print-window-only`。 |
| 急停与恢复 | `failsafe.cornerEnabled` 默认 `true`；`failsafe.armEscForBrowser` 默认 `false`；`control.stopShortcut` 设置自定义停止键；`policy.stopLatchUntilResume` 开启后急停须显式 `resume`。 |
| 自我学习、外部模型与更新 | `learning.mode` 默认 `explicit`（可选 `off`、`explicit`、`auto`）；`learning.frequency` 默认 `weekly`（可选 `daily`、`weekly`、`tasks20`）；`learning.requireExplicitIntent` 默认 `false`。`llm.provider` 默认 `off`（可选 `openai-compatible`，通过 `llm.credentialRef` 引用 `env:WCU_LLM_API_KEY` 或 `file:llm-key`）。`update.check` 默认 `true`，`update.auto` 默认 `false`。 |

完整字段类型、取值范围与默认值定义见 [settings-schema.mjs](../mcp/settings-schema.mjs)（共 92 个规范配置路径，并兼容 45 个持久化平铺键；另有 `previewToken` 与 `progressPreviewToken` 两个临时预览命令令牌，预览浮窗与提示条请直接运行 `computer-use-mcp overlay preview` 或 `computer-use-mcp overlay preview --progress`）。

## 常用运维与诊断命令

- **会话与急停**：`computer-use-mcp session status` 查看运行实例；`computer-use-mcp stop --instance <实例>` 停止指定实例，或 `stop --session <工作区>` 停止具名浏览器工作区；确认停止原因和目标后再执行 `computer-use-mcp resume --instance <实例> --generation <代次>`。
- **浏览器与扩展**：`computer-use-mcp browser extension status` 检查扩展连接；`computer-use-mcp browser signins list` 查看保留登录的配置，清理前先用 `browser signins prepare-clear` 确认影响范围。
- **诊断与视觉**：`computer-use-mcp doctor --vision` 检查本地视觉依赖；`computer-use-mcp doctor --export <路径>` 导出诊断报告（分享前请移除本地私密路径与敏感环境信息）。
- **工作流、笔记与更新**：`computer-use-mcp workflows list` 与 `computer-use-mcp notes list` 查看本地工作流与经验笔记（详见[工作流指南](workflow-recording-design.md)）；`computer-use-mcp update --check` 检查可用更新。
