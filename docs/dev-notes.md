# Computer Use MCP 开发与维护笔记

[README](../README.md) · [内置工具契约](wiki/mcp-tools.md) · [设置指南](computer-use-settings.md) · [浏览器并发性能](impl/browser-performance.md)

本文记录 Computer Use MCP 在桌面自动化、浏览器并发、观察校验与本地回归测试中的实现约束与排查入口。

## 按问题定位模块

| 问题域 | 优先查看 |
| --- | --- |
| 客户端初始化、工具目录、加载预设与路由 | [server.mjs](../mcp/server.mjs)、[catalog.mjs](../mcp/catalog.mjs)、[工具加载与上下文](tool-context.md) |
| 配置合并、目录解析、管理页与数据导入 | [config.mjs](../mcp/config.mjs)、[data-paths.mjs](../mcp/data-paths.mjs)、[management-ui.mjs](../mcp/management-ui.mjs)、[设置指南](computer-use-settings.md) |
| 多客户端共享本机代理与桌面争用调度 | [broker.mjs](../mcp/broker.mjs)、[desktop-arbiter.mjs](../mcp/desktop-arbiter.mjs)、[browser-broker-domain.mjs](../mcp/browser-broker-domain.mjs) |
| 浏览器目标队列、工作区回收与配置目录锁 | [browser-target-queue.mjs](../mcp/browser-target-queue.mjs)、[browser-workspaces.mjs](../mcp/browser-workspaces.mjs)、[browser-profile-lock.mjs](../mcp/browser-profile-lock.mjs) |
| Firefox BiDi 实验通道与本地截图缩放 | [browser-bidi.mjs](../mcp/browser-bidi.mjs)、[browser-png.mjs](../mcp/browser-png.mjs)、[Firefox 说明](browser-bidi.md) |
| 原生 UIA 观察、截图、键鼠与剪贴板 | [windows-uia.ps1](../scripts/windows-uia.ps1)、[takeover.mjs](../mcp/takeover.mjs) |
| 安全策略、审批与工作流录制重放 | [policy.mjs](../mcp/policy.mjs)、[approval.mjs](../mcp/approval.mjs)、[workflow-recorder.mjs](../mcp/workflow-recorder.mjs)、[工作流指南](workflow-recording-design.md) |

服务默认通过 stdio 传输 MCP JSON-RPC 消息（同时兼容 NDJSON 与 `Content-Length` 帧），诊断日志仅写入 stderr，避免污染 stdout。Windows 上默认 `concurrency.brokerMode="auto"`，用于协调同一交互会话内的多个客户端。提交故障复现时，请记录客户端连接数、工作区名称、浏览器引擎、是否开启保留登录以及代理模式。

### Windows 原生组件

修改 [通信桥](../scripts/win-ipc-bridge.ps1)、[急停与进度入口](../scripts/win-control-host.cs)、桌面辅助代码或 C# 组件后，在 Windows PowerShell 5.1 执行 `npm run build:native` 和 `npm run check:pack`。构建生成 4 个 DLL、`wcu-ipc-netfx.exe`、`wcu-control-netfx.exe` 和[摘要清单](../scripts/native/manifest.json)。使用 `$env:WCU_DISABLE_PRECOMPILED='1'` 可在当前终端验证脚本路径。测试后用 `Remove-Item Env:WCU_DISABLE_PRECOMPILED` 恢复默认选择。通信程序与脚本共用一份 C# 源码。急停监听、进度浮窗和桌面协调器复用桌面控制 DLL。协调器还使用输入与剪贴板恢复库。[程序选择逻辑](../mcp/native-helpers.mjs)会按所需角色校验 DLL 和源码。诊断时请保留客户端实例数与运行模式。

## 并发任务与资源隔离

### 浏览器通道

- **工作区与标签页**：为每个并行任务分配独立 `browserSession`，用 `agent:new-tab` 创建专用标签页并复用返回的 `opened.id`。复用同一持久化登录配置时，工作区隔离的是标签页引用，不隔离网站账号；测试应同时覆盖页内结果、工作区可见性与登录隔离范围。
- **目标队列**：不同标签页可并行读写，同一标签页上的操作按序排队。独立 `wait_for` 在两次轮询之间释放目标队列，允许同页其他请求触发预期变化；单页 `batch` 在执行期间持续持有目标，争用时返回 `COMPUTER_USE_BUSY`。请求取消或超时后，排队项必须立即退出且不再操作页面。
- **桌面与浏览器协同**：桌面事务需要浏览器目标时，先检查队列可用性再尝试立即获取；观察者不能向同一队列注入会阻塞其他观察者的读取请求。涉及前台键鼠时同时遵守桌面调度规则。
- **截图并发配额**：命名工作区中的 `screenshot` 与带图 `snapshot` 共用每个浏览器的 `concurrency.maxConcurrentScreenshots` 配额（默认 4）。调用方取消后，底层尚未结束的捕获或缩放操作仍占用槽位直至完成或超时；性能统计需区分客户端返回、底层完成与配额释放。
- **失效与断线恢复**：浏览器退出、标签页关闭或文档导航后，旧元素 ID 立即失效（`BROWSER_ELEMENT_STALE` / `BROWSER_TAB_NOT_FOUND`）。测试应覆盖多框架导航、后台标签页截图、断线重连、进程崩溃退出、旧引用失效与迟到响应。
- **引擎差异**：Chromium 使用 CDP；Firefox 系浏览器使用 WebDriver BiDi（实验性），启动时探测按标签页并发能力（Gecko ≥ 128 且通过并发探针）与 `userContext` 隔离能力，输入动作（`input.performActions` / `input.releaseActions`）始终在会话级串行队列执行，截图在服务端本地按 `maxWidth` 缩放（见 [browser-bidi.md](browser-bidi.md)）。个人标签页通过 Computer Use MCP 扩展 `0.1.5` 连接，需同时校验四种授权范围、录制单独授权与能力协商。

### 桌面通道

鼠标、键盘、剪贴板和前台焦点是同一 Windows 交互会话内的共享物理资源，增加客户端数不会增加物理输入通道。优先使用 UI Automation 模式与后台窗口消息；确需真实输入时先取得桌面租约，再复核目标窗口与前台归属。

- **窗口定位**：同时存在多个同名窗口时优先传 `nativeWindowHandle` 与 `processId`；窗口重建后旧句柄可能失效或被复用。
- **前台与焦点**：Windows 可能拒绝前台切换，前台校验后仍须核对编辑控件焦点。`type_text` 默认保留当前焦点，仅在 `focusMode: "main"` 时尝试推断主控件；若用户切换了焦点或弹出新对话框，不应强行覆盖。
- **控件消息与回执**：`BM_CLICK`、`EM_REPLACESEL`、`WM_VSCROLL` 适用于部分传统控件，另一些应用仅支持 UIA 的 `Invoke`、`Toggle`、`Value`、`Scroll` 等模式；WinUI 应用可能忽略投递的字符消息。`verification: "sent"` 仅表示已发送，须用 `wait_for` 或后续观察验证结果。
- **剪贴板与取消清理**：临时粘贴涉及文本、位图、文件列表与延迟渲染，复查时需确认原有剪贴板可恢复并妥善处理外部并发修改。取消或超时须释放已按下的按键和鼠标键，且不得重放已派发输入。
- **争用与急停**：`smart_queue` 受排队时长与等待者上限约束，`fail_fast` 立即返回争用错误。用户急停后未完成的旧请求不得跨越 `resume` 继续派发；复查应覆盖停止前排队、停止中释放按键、恢复后新请求以及目标变更四种路径。

## 观察结果校验

### UI Automation、OCR 与截图

- UIA 视图：`control` 用于常规控件，`content` 聚焦内容节点，`raw` 用于排查提供程序结构。遍历受深度、节点数与超时约束；属性缓存可减少跨进程调用，但单次同步提供程序调用仍可能卡顿。后端超时需明确区分 UIA 读取失败与兜底截图可用性。
- `uia:rt:…` 形式的 RuntimeId 由最近观察建立缓存并绑定窗口与进程归属；控件重建、缓存过期或归属变更后需重新观察。OCR 仅提供文字与物理坐标，不代表控件角色；当 UIA 截断或截图可能遮挡时，未命中目标不能证明目标不存在。
- `PrintWindow` 在部分现代窗口上可能返回局部白帧或残缺内容，前台无遮挡裁剪会校验窗口归属、Z 序与几何边界，兜底屏幕区域截图会标记 `occludedPossible`。排障应保存同一时刻的图像、捕获方式、窗口范围、焦点状态与 OCR 输出；严格模式请核对 `privacy.windowCapture`。

### 多屏与 DPI

- Windows 桌面工具全部采用**有符号物理屏幕像素**，副屏可能出现负坐标，多屏可存在不同缩放比例。图像坐标换算公式为：`屏幕坐标 = 截图范围原点 + 图像坐标 / imageScale`。窗口移动、跨屏或更改缩放后须重新截图。浏览器工具则使用页面 CSS 视口像素。
- 排查点击偏移时，记录 `health` 返回的 `monitors[]`、DPI 感知状态、截图 `bounds`、`imageScale` 以及采样指针 `at`。原生进程须在创建窗口与图形对象前初始化 DPI 感知。
- 在 Windows PowerShell 5.1 环境下，包含非 ASCII 字符的 `.ps1` 脚本须保留 UTF-8 BOM，避免按系统默认代码页错误解析。

## 本地验证与回归命令

以下命令均基于**项目本地文件**运行。

### 离线与零桌面校验（不发送真实键鼠输入）

```powershell
node test/run-tests.mjs --list-tiers
node test/measure-tool-context.mjs
npm run test:safe
npm run check:build
npm run check:pack
npm run check:docs
npm run check:assets
npm run test:parity
npm run test:parity:negatives
npm run bench:golden
```

- **文档校验**　`npm run check:docs` 只读检查项目内链接、标题锚点、JSON 示例和 npm 命令，并核对工具数据表和测试分档数量。执行前无需启动服务。
- **资产与配图**：`npm run check:assets` 校验本地配图与图示资产；需要刷新时运行 `npm run assets:render`。
- **契约与门禁**：`npm run test:parity`、`npm run test:parity:negatives`、`npm run test:m1:strict`、`npm run test:m2:strict`、`npm run test:m3:strict` 与 `npm run bench:golden` 全部直接使用项目本地基线和规范文件执行。
- **专项基准**：`npm run bench:startup -- --cold-runs=32`、`npm run bench:broker -- 8 4`、`npm run bench:browser -- auto 4 5 orders`、`npm run bench:firefox -- 4 10 2000`。

### 真实原生与桌面测试（仅限专用交互会话）

以下测试会打开测试窗口或操控浏览器，请在允许桌面操作的独立 Windows 会话中运行，结束后恢复环境变量：

```powershell
$previous = $env:WCU_RUN_LIVE_DESKTOP
try {
  $env:WCU_RUN_LIVE_DESKTOP = "1"
  node test/run-tests.mjs --tier=win32-native
  node test/run-tests.mjs --tier=live-desktop
} finally {
  $env:WCU_RUN_LIVE_DESKTOP = $previous
}
```

### 专项测试索引

| 复查主题 | 测试脚本 |
| --- | --- |
| 工具目录与配置矩阵 | [measure-tool-context.mjs](../test/measure-tool-context.mjs)、[settings-matrix.mjs](../test/settings-matrix.mjs) |
| 浏览器并发、工作区与崩溃恢复 | [browser-read-pressure.mjs](../test/browser-read-pressure.mjs)、[m1-browser-workspaces.mjs](../test/m1-browser-workspaces.mjs)、[browser-crash-recovery.mjs](../test/browser-crash-recovery.mjs) |
| 登录隔离、扩展授权与配置生命周期 | [browser-signin-sso.mjs](../test/browser-signin-sso.mjs)、[browser-extension-tab-access.mjs](../test/browser-extension-tab-access.mjs)、[browser-profile-lifecycle.mjs](../test/browser-profile-lifecycle.mjs) |
| Firefox BiDi 与基准 | [browser-bidi.mjs](../test/browser-bidi.mjs)、[bench-firefox.mjs](../test/bench-firefox.mjs) |
| 批量操作与坐标契约 | [batch-browser.mjs](../test/batch-browser.mjs)、[batch-page-targets.mjs](../test/batch-page-targets.mjs)、[coordinate-contract.mjs](../test/coordinate-contract.mjs) |
| 自动学习、会话记录和索引 | [学习指南](learning.md)、[复盘与容量](../test/learning-review.mjs)、[会话结算](../test/learning-scope.mjs)、[并发索引](../test/learned-index-concurrency.mjs) |
| 真实窗口观察与剪贴板 | [uia-native-smoke.mjs](../test/uia-native-smoke.mjs)、[uia-chromium-smoke.mjs](../test/uia-chromium-smoke.mjs)、[clipboard-windows-apps-live.mjs](../test/clipboard-windows-apps-live.mjs) |

记录性能与验收结果时，请写明软件版本、Windows 内部版本、浏览器版本、并发任务数、目标分布、是否带图、冷启动或预热状态、样本量、中位数、P95、失败与取消次数，并明确区分离线模拟、无头浏览器、可见浏览器与真实桌面输入。对比单步与 `batch` 时保持页面和业务目标一致，逐项核验最终值、勾选状态、结果文字与提交次数（末步会引发页面变化时关注 `afterLastStep`）。
