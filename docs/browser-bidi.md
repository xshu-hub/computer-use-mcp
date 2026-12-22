# Firefox 系浏览器自动化（实验性）

[浏览器选择与排障](browser-setup.md) · [设置指南](computer-use-settings.md) · [工具目录](wiki/mcp-tools.md) · [Firefox capability matrix](wiki/firefox-capabilities.md)

当显式选择 Firefox 系浏览器时，Computer Use MCP 通过 WebDriver BiDi 后端进行控制；Chrome 与 Edge 继续使用 CDP。默认选项 `browser.app="default"` 不会自动切换到 Firefox。

下文命令默认使用安装后的 `cu-mcp`；在源码目录中可替换为 `node .\mcp\cli.mjs`。

## 自动无头启动

- 设置 `browser.app="firefox"`（或 `WCU_BROWSER_APP=firefox`）即可选择已安装的 Firefox 系浏览器。
- 如需指定具体可执行文件（含便携版），设置 `browser.app="custom"` 与 `browser.path`，或设置环境变量 `WCU_BROWSER_EXE`。
- 使用 `cu-mcp browser check "<浏览器可执行文件绝对路径>"` 可在临时配置下验证程序能否正常启动并提供 BiDi 端点。

### 浏览器发现与识别规则

1. 若 Windows 默认浏览器的 ProgId 属于 Firefox 系（`FirefoxURL-…`），优先使用该默认程序（包括设为主浏览器的 Firefox 分支浏览器）。
2. 否则按注册表 `HKCU`、`HKLM` 的 `App Paths` 顺序查找候选程序。
3. 候选程序旁或其 `browser` 子目录下的 `application.ini` 必须包含 Firefox 应用 ID（`{ec8030f7-c20a-464f-9b0e-13a3a9e97384}`），不要求可执行文件名或 `browserName` 必须为 `firefox`。
4. 注册表查询输出按系统 OEM 代码页解码，可正确识别中文等非 ASCII 路径下的安装位置。

### 独立配置目录与锁保护

- 自动启动始终以无头模式运行（`health` 与 `list_windows` 中报告 `visible: false`）。Windows 下可见 Firefox 启动会抢占键盘焦点，若请求可见自动启动会返回 `BROWSER_BIDI_VISIBLE_UNVERIFIED`。需要可见窗口或手工登录时，请使用 Chromium 浏览器。
- 服务在配置根目录（`browser.profileDir` / `WCU_BROWSER_PROFILE`，Windows 默认 `%LOCALAPPDATA%\computer-use-mcp\agent-browser`）下使用专用配置，不修改用户日常 Firefox 配置。默认每次使用临时配置目录。
- 开启 `browser.signIn=true`（或 `WCU_BROWSER_SIGNIN=1`）时，按可执行文件路径哈希创建独立持久化配置目录（`kept-firefox-...`），并在正常关闭时通过 `browser.close` 刷新 Cookie。
- 持久化配置同时只能由一个控制器持有：发生冲突时返回 `BROWSER_PROFILE_BUSY`；若前一控制器已退出但 Firefox 进程仍未释放配置，启动前会检测 `parent.lock`（最多等待 3 秒），占用时直接返回 `BROWSER_PROFILE_IN_USE`。浏览器运行期间请勿手工删除配置目录或锁文件。

## 连接已独立启动的 BiDi 端点

如需连接自行启动的 Firefox，请使用**专用自动化配置目录**附加 `--remote-debugging-port 9222` 启动，然后在配置中设置 `browser.bidiUrl` 或环境变量 `WCU_BROWSER_BIDI_URL=ws://127.0.0.1:9222/session`。

- 仅允许本机回环 `ws://` 地址（`127.0.0.1`、`[::1]`、`localhost`），拒绝携带用户名、密码或片段（`#`）；根路径 `/` 会自动规范化为 `/session`。
- 显式配置 BiDi 端点后直接启用 BiDi 后端，无需额外设置 `browser.app`。切勿将该端点指向日常个人配置目录。
- 每次仅创建一个 BiDi 会话并通过 `list_windows` 发现现有标签页。会话存活期间其他控制器会被拒绝；若创建会话失败（已被他人占用），不会强行结束对方会话。
- 正常退出时仅调用 `session.end` 结束自身会话，不关闭外部浏览器或其标签页。断线重连后标签页与元素 ID 会重新分配。外部可见窗口未验证焦点保持。

## 支持的工作流与限制

- **打开与定位标签页**：调用 `set_value`，传入 `elementId: "agent:new-tab"`（或浏览器条目公布的 `<browserId>:new-tab`）与目标 URL，读取返回的 `opened.id` 并传入后续 `browserTab`。并行任务请分配独立 `browserSession`。
- **页面观察与交互**：`list_windows` 列出当前标签页；`accessibility_tree` 与 `snapshot` 返回基于 DOM 启发式规则的大纲（`outlineSource: "DOM heuristics"`），所得元素 ID 支持点击、双击、移动、聚焦、输入、设值、滚动与详情查询。
- **导航与失效**：页面导航会清空旧文档的元素 ID（复用旧 ID 返回 `BROWSER_ELEMENT_STALE`）。导航超过 15 秒时结果可返回 `stillLoading: true` 与 `navigatingTo`，可继续观察同一标签页。
- **弹窗处理**：遇到浏览器原生对话框时，使用 `keypress` 发送 `Enter`（确认）或 `Escape`（取消）；`prompt` 弹窗可先用 `type_text` 设置回复文字。
- **当前限制**：
  - 无法检查 iframe 内部或 closed shadow root。
  - 不支持 Canvas 命中测试、文件上传与下载管理。
  - `click` 修饰键与 `keypress` 的 `holdMs` 仅支持 Chromium 标签页，在 BiDi 上返回 `BROWSER_BIDI_UNSUPPORTED`。
  - 不支持跨控制器共享同一 BiDi 会话、崩溃自动恢复或页面接管提示条。
  - 发送输入后仅报告 `verification: "sent"`，请再次观察页面核实实际变化。

### 截图缩放与并发配额

- `screenshot` 与带图 `snapshot`（`includeScreenshot: true`）均计入当前浏览器的 并发配额（每个浏览器最多同时处理 4 个请求）。
- `maxWidth` 默认 `1600`，有效范围 `0–7680`；设为 `0` 返回原图。超出宽度时，服务端在本地按比例缩放 PNG（见 [browser-png.mjs](../mcp/browser-png.mjs)），不改变页面视口或滚动位置，返回的 `width`、`height` 为编码后的 PNG 实际尺寸。继续使用元素 ID 与页面交互。
- 本地缩放支持非隔行 8 位 RGB / RGBA PNG；若外部浏览器返回其他编码，会报错 `BROWSER_SCREENSHOT_FORMAT`，可改传 `maxWidth: 0` 获取原图。
- 快速概览可尝试 `maxWidth: 320`，但文字抗锯齿可能增加颜色数，缩小宽度不保证 PNG 字节数必然更小。设置 `imageMode="file"`（`WCU_IMAGE_MODE=file`）可改为本地文件交付，避免在工具响应中内联图片。

### 大页面与并发探测

- 单次页面观察最多遍历 10,000 个 DOM 节点（包含 open shadow root），大纲按 `maxNodes`（默认 500）返回。
- `find` 与 `wait_for` 先在页内筛选目标再分配元素引用，可命中大纲截断范围之外的控件；但当扫描因上限截断时，不能据此断定目标不存在。动态页面上旧引用失效时，重新运行 `find` 或观察页面刷新。
- 启动时服务会探测运行时并发能力（可在 `health` 的 `concurrency` 字段核对）：
  - Gecko 主版本 ≥ 128 且通过并发命令探针时启用按标签页并发（`perTabConcurrency: true`）；否则退化为会话级串行队列。
  - 受管临时实例会尝试使用 `browser.createUserContext` 隔离工作区存储；不支持时回退为独立进程。
  - 即使退化到单会话队列，独立的 `wait_for` 仍会在轮询间隙释放队列；同一标签页上的 `batch` 在执行期间持续持有队列。
  - 键盘与指针动作（`input.performActions` 与 `input.releaseActions`）始终在会话级串行队列中执行。

### Capability / degraded matrix

`health` 的 `concurrency.capabilityMatrix` 是启动探测后的机器可读矩阵；每项
都有 `status`：

- `verified`：已由当前 BiDi 会话的只读探针或无副作用往返验证，不代表其他
  Firefox 版本或外部控制器也具备该能力。
- `unsupported`：端点明确拒绝该能力，或该操作在 Firefox 上有意不提供；必须
  使用同一项的 `fallback`，不得猜测成功。例如 `userContextIsolation` 不支持
  时，受管临时实例回退到独立进程；外部端点则保持共享会话并报告限制。
- `degraded`：能力可用性未达到安全并发条件（例如输入释放隔离未验证），服务
  采用更保守的会话级串行队列或要求再次观察页面。
- `unknown`：会话尚未完成探测；在状态变成 `verified` 前按 `fallback` 处理。

矩阵同时列出顶层 `verified`、`degraded`、`unsupported` 和 `safeFallbacks`，方便
健康检查或 UI 直接展示。关键安全降级是：

1. 未通过并发探针时，页面操作按会话串行，不并发重放命令。
2. `input.performActions` 后始终在同一会话发送 `input.releaseActions`，未验证按标签
   隔离时不放宽队列。
3. 不支持 `browser.createUserContext` 时，只对受管临时浏览器使用独立进程回退；
   对配置的外部端点不关闭、不接管对方浏览器，保留共享会话提示。
4. 可见 Firefox 启动保持 `unsupported`，避免 Windows 键盘焦点抢占；需要可见窗口
   时选择 Chromium。

矩阵的纯函数定义位于 `mcp/firefox-capabilities.mjs`，离线契约测试为
`node test/firefox-capabilities.mjs`；这组测试不启动浏览器。

## 启动故障排查

先运行 `cu-mcp doctor` 与 `cu-mcp browser check "<路径>"` 定位问题，再对照下表排查：

| 现象 / 错误 | 排查方式 |
| --- | --- |
| `BROWSER_POLICY_BLOCKED` | 企业策略 `DisableDeveloperTools` 会同时阻止 WebDriver BiDi 监听。服务会检查程序旁的 `distribution\policies.json` 及注册表 `HKLM/HKCU\SOFTWARE\Policies\Mozilla\<应用名>`。请在浏览器打开 `about:policies` 核对生效策略，受管设备联系管理员。 |
| 退出码 `3221225781`（`0xC0000135`） | 可执行文件缺少运行库 DLL，请安装或修复 Microsoft Visual C++ 2015–2022 x64 运行库。 |
| `spawn UNKNOWN` | Windows 拒绝启动该程序，请检查文件签名及「Windows 安全中心 -> 应用和浏览器控制」策略。 |
| `BROWSER_PROFILE_BUSY` / `BROWSER_PROFILE_IN_USE` | 持久化配置正被另一控制器或残留 Firefox 进程占用。等待原任务退出或结束残留进程后重试，勿直接删除使用中的锁文件。 |

提示：Cookie 持久化测试通过，并不代表所有站点的交互式登录流程都已验证通过。更多通用浏览器配置见[浏览器选择与排障](browser-setup.md)。

## 测试与基准

```powershell
node test/browser-bidi.mjs
node test/browser-bidi.mjs --live
npm run bench:firefox -- 4 10 2000
npm run bench:firefox -- 1 12 2000 320
```

- `test/browser-bidi.mjs` 默认运行离线单元测试；附加 `--live` 会使用本机测试页和独立临时配置启动本地无头 Firefox。可通过 `WCU_TEST_OUTPUT` 指定隔离输出目录；若 Firefox 未注册在标准位置，通过 `WCU_BROWSER_EXE` 指定路径。
- `bench:firefox` 直接经 BiDi 测试多标签并发读取（参数依次为：标签数 `1–8`、测量轮数 `1–100`、每页按钮数 `50–9000`、可选截图 `maxWidth` `1–7680`），输出 `perTabConcurrency`、各波次耗时及原图/缩放 PNG 的平均字节数。
