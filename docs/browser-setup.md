# 浏览器选择与排障

[设置指南](computer-use-settings.md) · [Firefox 使用说明](browser-bidi.md) · [扩展隐私说明](browser-extension-privacy.md) · [工作流指南](workflow-recording-design.md) · [订单与表单示例](../assets/README.md) · [并发实测](impl/browser-performance.md)

Computer Use MCP 既可以启动专用浏览器，也可以通过 Computer Use MCP 扩展 连接用户明确授权的个人浏览器标签页。需要在多个任务中并行操作时，优先使用专用浏览器并配合独立的 `browserSession`；仅当任务依赖个人浏览器的已有登录时，再选择扩展连接。

下文命令默认使用安装后的 `cu-mcp`；在源码目录中可将 `cu-mcp` 替换为 `node .\mcp\cli.mjs`。

## 查看并行任务

给每个任务使用独立的 `browserSession`。专用 Chromium 默认以 1600×900 的窗口启动。多个窗口可能重叠，可以手动调整位置和大小。

使用独立模式时，进度浮窗按会话显示当前操作。“操作已空闲”表示暂时没有工具调用，客户端可能仍在整理答案。要将某个可见标签页带到前台，可向 `activate_window` 传入 `browserTab` 和打开该页时使用的 `browserSession`。

## 选择浏览器

| `browser.app` 或 `WCU_BROWSER_APP` | 选择方式 |
| --- | --- |
| `default` | 优先使用 Windows 默认的 Chrome 或 Edge，否则从已安装的兼容 Chromium 浏览器中选择。Firefox 需显式选择。 |
| `chrome` / `edge` | 只启动指定的浏览器。找不到时会提示检查安装路径。 |
| `firefox` | 查找已注册的 Firefox 系浏览器（优先检查 Windows 默认浏览器 ProgId，再查找 `App Paths`）。 |
| `custom` | 在 `browser.path` 指定可执行文件绝对路径，或设置 `WCU_BROWSER_EXE`。便携版通常需选此项。 |

在 Chrome 和 Edge 之间切换后，新建的专用标签页（`agent:new-tab`）使用新设置，已打开的标签页留在原浏览器。普通 `new-tab` 会优先使用已连接的个人浏览器，专用浏览器设置不会切换个人浏览器的扩展连接。

服务会读取程序旁或其 `browser` 子目录中的 `application.ini`，依据应用 ID 识别 Firefox 系程序。Firefox 自动启动仅支持无头模式；需要可见窗口或手工登录时请选择 Chromium。详情见[Firefox 使用说明](browser-bidi.md)。

```powershell
cu-mcp config show
cu-mcp browser check "C:\Program Files\Google\Chrome\Application\chrome.exe"
cu-mcp doctor
```

请将示例路径替换为本机安装路径。`browser check` 会使用临时配置检测可执行文件能否启动并提供自动化连接。`health` 与 `list_windows` 会报告当前浏览器连接状态；专用浏览器尚未启动时显示 `notStarted` 属正常状态。

## 先打开一个专用标签页

在 MCP 客户端中调用 `set_value`，传入独立 `browserSession` 与 `agent:new-tab`：

```json
{"browserSession":"orders-a","elementId":"agent:new-tab","value":"https://example.com/"}
```

从返回结果读取 `opened.id`。后续调用 `accessibility_tree`、`snapshot`、`click` 或 `batch` 时，继续使用同一个 `browserSession` 并将该 ID 填入 `browserTab`。第二个并行任务可使用 `orders-b`；不要跨会话混用标签页 ID 或元素 ID。

- `agent:new-tab` 明确在专用浏览器中新建标签页；默认工作区中的 `new-tab` 可优先使用已连接的个人浏览器。
- `list_windows` 返回各浏览器及当前工作区可见的标签页（每个浏览器最多展示前 40 项，超出由 `moreTabs` 标明）。指定某个浏览器新建标签页时，使用该条目公布的 `newTab` 标识（`<browserId>:new-tab`）。
- 不同标签页可并发执行；同一标签页上的操作按序排队。独立的 `wait_for` 会在轮询间隙释放队列，`batch` 执行期间持续持有该标签页。
- 命名会话中的 `screenshot` 与带图 `snapshot` 按浏览器共享 并发配额（每个浏览器最多同时处理 4 个请求）。
- 任务结束后，向 `close_window` 仅传入具名 `browserSession` 可关闭并释放该工作区。若连接异常断开，先核查上次操作是否已生效，再决定是否重做。

## 识别正在操作的窗口和标签页

![专用浏览器正在勾选本地演示页面上的订单 42](../assets/browser/window-zh.png)

在支持自定义主题的 Chromium 浏览器中，专用窗口使用浅蓝色边框。浏览器版本和系统主题可能影响颜色。登录前请核对窗口和地址栏中的站点。

- **正在操作**的标签页临时显示 Computer Use MCP 图标。浅蓝色指针标出目标，点击时会出现圆环。系统启用“减少动态效果”后，指针直接定位并省略圆环动画。
- **操作结束**后，指针消失，标签页恢复网站图标。网页弹窗可能让恢复时间延后。指针不会拦截鼠标操作，也不会出现在 MCP 返回的网页截图里。
- **个人浏览器**保留自己的主题。扩展会将它新建的任务标签页放入青色 `MCP` 组，已有标签页保留原来的分组。
- **无头模式**没有窗口。通过 `list_windows` 核对工作区和标签页，用 `snapshot` 检查页面结果。

## 选择是否保留登录

专用浏览器默认使用临时配置（`browser.signIn=false`）。如需在专用浏览器中保留登录状态，请按最小信任范围配置：

- 开启 `browser.signIn=true` 保留登录；默认范围 `browser.signInMode="all"`。
- 推荐设置 `browser.signInMode="allowlist"` 并通过 `browser.signInSites` 限定站点，域名匹配方式由 `browser.signInMatch` 控制（默认 `subdomains`，可选 `exact`、`site`）。
- 白名单模式下默认各站点相互隔离（`browser.signInIsolation="isolated"`）。确需跨域单点登录时，再显式设置 `browser.signInIsolation="shared"`，并将应用站点与身份提供方同时加入白名单；切勿让不互信的站点共享同一配置。
- 默认临时模式下，不同命名 `browserSession` 使用独立的浏览器上下文，同一工作区内的标签页按浏览器规则共享 Cookie。
- 开启持久化后，默认的 `concurrency.signInPolicy="share_tabs"` 允许命名工作区使用同一配置的登录态。若命名任务需要独立的临时环境，可设为 `"ephemeral_context"`。若多个账号都要保留登录，请为每个账号使用单独的 `WCU_BROWSER_PROFILE` 目录。
- 短时运行的客户端应在退出前等待 `close_window` 完成。专用无头浏览器仅剩启动空白页且没有其他客户端或命名工作区使用时，会在返回前正常关闭，便于浏览器保存最近的站点状态。
- 自定义路径的 Chromium / Firefox 程序按可执行文件路径区分持久化配置，更换路径后可能需要重新登录。

查看或清理已保留的登录配置：

```powershell
cu-mcp browser signins list
cu-mcp browser signins prepare-clear
cu-mcp browser signins clear
```

## 连接个人浏览器

1. 双击 `Install.cmd`，选择 Chrome 或 Edge。命令行用户可运行 `node .\mcp\cli.mjs install chrome` 或 `node .\mcp\cli.mjs install edge`。安装程序会注册本机通信组件，首次安装还会打开扩展目录。
2. 在个人浏览器地址栏输入 `chrome://extensions` 或 `edge://extensions`。首次安装时，Chrome 开启「开发者模式」并点击「加载未打包的扩展程序」，Edge 开启「开发人员模式」并点击「加载解压缩的扩展」。选择上一步打开的目录。
3. 在 MCP 客户端中启动 Computer Use MCP。在浏览器工具栏打开 **Computer Use MCP**，确认「允许 AI 操作此浏览器」已开启，状态为「已连接」。
4. 在「已有标签页授权范围」中选择模式。默认逐页授权，收到请求时核对网站并点击「允许操作当前标签页」。按网站授权一次可用于本次连接的所有同来源标签页。

**不想反复确认时**，选择「本次连接全部允许」或「始终全部允许」，再点击「确认允许全部网页」。两者都允许 AI 读取和操作此浏览器配置下所有普通网页，包括已登录页面。前者在停止、暂停或断开后失效，后者重启后仍有效。要撤销，切回「逐页授权（默认）」并点击「应用更改」。操作录制仍需单独确认。详见[扩展隐私说明](browser-extension-privacy.md)。

**更新已有扩展**　任务结束后，重新运行安装程序并选择原浏览器。在工具栏点击「应用扩展更新」，或在扩展管理页重新加载本地扩展。当前版本为 `0.1.5`。运行 `cu-mcp browser extension status` 可检查本地连接服务。

授权标签页支持 `extract_table` 和 `evidence_bundle`。若出现 `BROWSER_EXTENSION_UPDATE_REQUIRED`，请更新本地扩展文件并在任务结束后重新加载。浏览器可能缓存同版本的旧后台脚本，服务会核对实际读表能力。读表沿用现有标签页授权。

- 若扩展显示「等待本地服务连接」，请确认 MCP 客户端已启动服务且已开启「浏览器扩展」。运行 `cu-mcp browser extension status` 查看连接状态。若旧版连接程序持续显示 `waiting_for_server`，而服务已在监听，请在任务结束后到扩展管理页重新加载 Computer Use MCP。
- 使用已解压的开发版时，若 Edge 重启后找不到扩展，请在同一个配置的 `edge://extensions/` 页面检查开发人员模式和扩展开关。仅通过启动参数加载的开发版在下次启动时可能被 Edge 停用。扩展标签页沿用该浏览器配置的 Cookie，已有标签页断连后仍需重新授权。
- **WCU-ACL** 安装时，若当前账户拥有的默认目录 `%LOCALAPPDATA%\computer-use-mcp` 继承了其他用户组的只读权限，安装程序会在该目录内收紧权限并复查。它不会修改上级目录或自定义数据目录。若仍报错，请检查提示中的路径，确保使用当前账户专用的本地 NTFS 目录。显式共享、共享写入等情况需要自行处理。
- 停用扩展时，先运行 `cu-mcp browser extension uninstall` 移除本机主机注册，再在浏览器中移除扩展。

## 读取和导出表格

`extract_table` 读取输入框和文本域的当前值、下拉框已选项的显示文字，以及复选框和单选框的 `checked`、`unchecked` 或 `mixed` 状态。若有控件未读取，请检查 `warnings`。发现 `coverage.legacy_reader` 时，需在任务结束后更新并重新加载扩展。

`next_offset` 只用于读取当前页面上的下一块数据。检测到网页分页控件时，`coverage.external_pagination` 为真，Agent 需要另行翻页并核对结果。`dataset_complete` 为假时，请检查警告后再判断数据是否齐全。

单行过长时，`extract_table` 会提示使用 `evidence_bundle`。从第 0 行开始导出，服务会自动分段读取长行。需要续传时，保持标签页和导出名称不变，传入上次的 `checkpoint` 和 `next_offset` 对应的 `offset`。预览过大时返回 `preview_omitted: "size"`，实际写入行数见 `bundle.metadata.row_count`。若表格在读取中变更或超过扫描上限，本次导出不会提交空文件。

## 启动与连接故障

| 现象 / 错误码 | 排查方式 |
| --- | --- |
| 找不到可执行文件 | 核对 `browser.app`、`browser.path` 与当前账户安装路径；便携版请直接运行 `browser check` 验证。 |
| `BROWSER_POLICY_BLOCKED` | Firefox 的 `DisableDeveloperTools` 等策略会阻止 WebDriver BiDi 启动。打开 `about:policies` 核对生效策略，受管设备联系管理员。 |
| 退出码 `3221225781` / `0xC0000135` | 缺少运行库 DLL，请安装或修复 Microsoft Visual C++ 2015–2022 x64 运行库。 |
| `spawn UNKNOWN` | 核对可执行文件签名及 Windows 应用控制策略，优先使用已签名且允许运行的版本。 |
| `BROWSER_PROFILE_BUSY` / `BROWSER_PROFILE_IN_USE` | 确认是否仍有其他任务或残留浏览器进程占用该配置；等待原任务正常退出或改用空闲目录，勿手工删除使用中的锁文件。 |
| `BROWSER_VISIBILITY_CONFLICT` | 已运行的持久化专用浏览器处于另一种窗口可见模式。确认共享任务全部结束后，再切换 `browser.visible`。 |
| `BROWSER_TAB_NOT_FOUND` | 在同一连接和 `browserSession` 下重新调用 `list_windows` 获取标签页 ID。 |
| `BROWSER_ELEMENT_STALE` | 扩展空闲后会释放调试连接。重连时，同一文档内仍存在的原节点可以继续使用原 ID。页面刷新、重定向、框架移除或组件替换了节点时，用 `accessibility_tree` 或 `find` 获取新 ID。 |
| `BROWSER_FILE_CHOOSER_GUARD` | 浏览器未能启用文件选择框拦截，本次单独的点击或按键没有发出。该错误不表示点中了上传按钮。页面稳定后重新观察目标。 |
| `BROWSER_NO_FOCUSED_FIELD` | `type_text` 需要一个已聚焦的可编辑字段。可用 `set_value` 直接填写输入框，或先按元素 ID 聚焦再输入。 |
| 无名图标按钮 | 扩展的 `snapshot` 和 `accessibility_tree` 标出 `button (unnamed)` 和 `generic (focusable)`，对前 8 个有布局信息的候选项尝试提供视口中心 `center=(x,y)`。结合截图辨认目标后，优先按 ID 点击。中心位置为 CSS 像素，截图缩放后需换算。 |
| `BROWSER_SESSION_LIMIT_REACHED` | 同一连接默认允许 16 个具名工作区。满时自动回收空工作区并最多等待 2 秒。每个子任务复用自己的 `browserSession`，同一任务可打开多个标签页。确认整个任务结束且无需保留页面时，用 `close_window({browserSession})` 释放。回收会清除临时上下文中的登录态。 |
| `BROWSER_BUSY` / `BROWSER_TAB_LIMIT_REACHED` | 检查长批次和标签页数量。浏览器调用名额不足时会短暂排队。每个具名工作区默认最多 8 个标签页，每个浏览器默认最多 32 个计入配额的标签页。 |
| `COMPUTER_USE_STOPPED_BY_USER` | 本轮任务已被用户急停。停止继续操作，等用户明确要求恢复后再继续。 |

### 其他连接方式与环境注意

- **远程调试连接（`browser.attachUser`）**：默认关闭。开启后连接运行中的 Chrome / Edge 需在浏览器内明确确认，且开放范围大于扩展按页授权；日常应优先使用 Computer Use MCP 扩展。
- **外部端点（`browser.cdpUrl` / `browser.bidiUrl`）**：仅建议指向本机专用自动化实例，不要暴露给不可信程序或指向日常个人配置。
- **WSL2 环境**：在 WSL 中启动可见 Linux 浏览器需要可用的显示环境；若将文件交给 Windows 浏览器上传，须提供该浏览器可访问且位于 `browser.allowedUploadRoots` 允许范围内的路径。

导出或分享诊断信息前，请先检查并清除个人路径、站点地址、账号信息与含敏感内容的截图。数据根目录位置见[设置指南](computer-use-settings.md)。
