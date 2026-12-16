# ![Computer Use MCP](assets/cover.png)

[English](README.en.md) · [接入客户端](docs/wiki/clients/README.md) · [浏览器指南](docs/browser-setup.md) · [Firefox 支持范围](docs/browser-bidi.md) · [设置](docs/computer-use-settings.md) · [工具手册](docs/wiki/mcp-tools.md) · [更新记录](CHANGELOG.md)

**Computer Use MCP** 让支持 MCP 的助手在本机操作 Windows 应用和网页。例如，可以在多个标签页中并行核对订单，再把结果填入桌面程序。一条连接就能承载多个任务，同一标签页上的操作会按顺序执行。

| 你想做什么 | 从这里开始 |
| --- | --- |
| 在独立窗口中操作网页 | 用 `agent:new-tab` 打开[专用浏览器](docs/browser-setup.md#先打开一个专用标签页)。在设置中关闭窗口显示即可无头运行。 |
| 使用个人浏览器中已打开的页面 | 安装 [Browser Connector](docs/browser-setup.md#使用-browser-connector)，在目标标签页单独授权。 |
| 查找并操作桌面控件 | 先读取 [Windows 控件树](docs/wiki/app-technology-matrix.md)，必要时使用截图和 OCR。服务会协调鼠标、键盘和剪贴板的使用。 |
| 重复一套固定操作 | [录制示范](docs/workflow-recording-design.md)，检查步骤并保存后再回放。 |

## 快速开始

在交互式 Windows 会话中使用 Node.js 22 或更新版本和 Windows PowerShell。从仓库根目录检查环境，再在客户端中配置启动命令。默认 stdio 入口无需安装第三方运行时依赖。

```powershell
node .\mcp\cli.mjs doctor
```

客户端启动 `node .\mcp\server.mjs` 后，服务会等待 MCP 请求。连接成功时，默认可发现 **26 个工具和 6 份内置 Wiki**。可以先试试这个只读任务。

> 用专用浏览器打开 https://example.org/，读取页面标题，然后关闭刚才打开的标签页。

[查看三次工具调用的完整参数](docs/wiki/clients/README.md#只支持-mcp-tools-的客户端) · [查看界面与操作示例](assets/README.md)

<details>
<summary>本地打包和升级</summary>

如需验证 npm 安装入口，从仓库根目录打包并启动本地 tarball。

```powershell
npm pack
npx --yes --package ./computer-use-mcp-0.1.0.tgz computer-use-mcp
```

### 从旧版本升级

1. 完成正在运行的任务，退出所有旧版客户端、代理和浏览器服务，再一起更新 MCP 服务和原生组件。混用不同版本时，多个进程可能无法共用同一个桌面输入互斥量或浏览器锁。
2. 首次启动使用独立的数据目录。如需导入数据，先运行 `computer-use-mcp config migrate --from "<旧数据根目录>" --dry-run`，核对预览后去掉 `--dry-run` 再执行。
3. 专用浏览器入口为 `agent:new-tab`。如需操作个人浏览器，先将 Browser Connector 更新到 `0.1.3`。在工具栏中应用更新，或在扩展管理页重新加载已更新的解压版扩展。

</details>

## 客户端接入

配置客户端时，建议使用 `node.exe` 和 `mcp\server.mjs` 的绝对路径以避免 GUI 客户端 `PATH` 差异。服务通过 stdin/stdout 收发 MCP JSON-RPC 消息（同时兼容 NDJSON 与 `Content-Length` 帧），诊断日志写入 stderr。完整配置样例见 [客户端接入指南](docs/wiki/clients/README.md)。

| 客户端 | 接入方式 | 样例文件 |
| --- | --- | --- |
| Claude Desktop | Settings -> Developer -> Edit Config (`%APPDATA%\Claude\claude_desktop_config.json`) | [claude-desktop.json](docs/wiki/clients/claude-desktop.json) |
| Claude Code | `claude mcp add --transport stdio --scope user computer-use -- "C:\Program Files\nodejs\node.exe" "C:\Tools\computer-use-mcp\mcp\server.mjs"` | [claude-code.json](docs/wiki/clients/claude-code.json) |
| Codex | `codex mcp add computer-use -- "C:\Program Files\nodejs\node.exe" "C:\Tools\computer-use-mcp\mcp\server.mjs"` 或 `~/.codex/config.toml` | [codex.toml](docs/wiki/clients/codex.toml) |
| Cursor | 项目 `.cursor/mcp.json` 或用户 `~/.cursor/mcp.json` | [cursor.json](docs/wiki/clients/cursor.json) |
| Antigravity | `~/.gemini/config/mcp_config.json` 或项目 `.agents/mcp_config.json`（`agy mcp list` 核对） | [antigravity.json](docs/wiki/clients/antigravity.json) |
| Gemini CLI | `~/.gemini/settings.json` 或项目 `.gemini/settings.json`（`/mcp` 核对） | [gemini-cli.json](docs/wiki/clients/gemini-cli.json) |
| WSL2 | 通过 `wsl.exe` 调用发行目录内的 Node ESM | [wsl2-bridge.json](docs/wiki/clients/wsl2-bridge.json) |

以下示例适用于使用 JSON 注册 stdio 服务的客户端。

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Tools\\computer-use-mcp\\mcp\\server.mjs"]
    }
  }
}
```

- 仅当客户端的旧 OpenAPI 转换器拒绝空 `properties` 或开放映射 `additionalProperties: true` 时，在 `args` 追加 `--schema-compat=relaxed`。
- 不支持内联图片块的客户端可设置 `WCU_IMAGE_MODE=file`。
- 多子代理共享单条 stdio 连接时，可按子代理实例传递可选参数 `browserSession` 或 `params._meta["computer-use-mcp/browserSession"]`。省略时使用配置指定的默认工作区，未配置时使用当前连接的默认工作区。

### 只支持工具调用的客户端与可选 Skill

客户端能列出工具、调用工具并读取文本结果，就能完成网页任务。[三次调用示例](docs/wiki/clients/README.md)演示了打开、读取和关闭独立标签页的过程。支持 Skill 的宿主可以加载包内 [computer-use](skills/computer-use/SKILL.md)，请保留整个目录及其参考文件。安装包不会改写宿主配置。

需要 HTTP 时，用 `computer-use-mcp serve --http` 启动回环服务，通过 `computer-use-mcp http pair --name <名称>` 为每个客户端单独配对。用 `http list` 查看客户端，使用 `http revoke <clientId>` 撤销配对。多任务共用一条连接需要宿主按任务分配工作区并匹配请求与响应。仅仅安装 Skill 不会让独立启动的进程共用连接。

## 工具目录

| 预设 | 启动方式 |
| --- | --- |
| `full` | 默认列出全部 26 个工具。 |
| `lite` | 设置 `WCU_TOOL_MODE=lite`，启动时列出 12 个工具。 |
| `lazy` | 设置 `WCU_TOOL_MODE=lazy`，启动时仅列出 1 个管理工具，按需加载其他工具。 |
| `custom` | 设置 `WCU_ENABLED_TOOLS`，值为短工具名的 JSON 数组。 |

默认 `taskListMode=auto`。设置 `WCU_SETTINGS_JSON` 为 `{"taskListMode":"plan"}` 可为支持显示任务计划的客户端启用可选的 `plan` 和 `task` 参数。

## 并行浏览器任务

![专用 Chrome 窗口中的本地演示，助手已勾选订单 42，右侧显示复核金额](assets/browser/window-zh.png)

图中展示的是本地示例数据。操作时，标签页显示项目图标，浅蓝色指针标出目标。通过 MCP 获取的[网页截图](assets/browser/orders-zh.png)会隐藏指针。

每个并行任务使用独立的 `browserSession`，并在后续调用中传入该会话打开的 `browserTab`。不同标签页可以并行执行，同一标签页上的操作按顺序执行。以下 `batch` 示例在 Chromium 页面上等待指定行的复选框出现，再勾选其中尚未选中的项。

```json
{"browserSession":"orders-a","browserTab":"<打开页面时返回的标签页 ID>","steps":[
  {"action":"expect","arguments":{"target":{"rowText":"订单 42","controlType":"checkbox"},"timeoutMs":3000}},
  {"action":"click","arguments":{"target":{"rowText":"订单 42","controlType":"checkbox","checked":false,"match":"all"}}}
]}
```

批量定位、`expect`、点击修饰键和按键长按的适用范围见 [工具说明](docs/wiki/mcp-tools.md)。浏览器断开后，重新打开页面前请先确认上次操作是否已生效。

单独调用 `wait_for` 时，两次检查之间允许同一标签页上的其他操作执行，例如等待提交结果时由另一条请求点击按钮。需要连续执行一组操作时，使用同一标签页上的 `batch`。在命名会话中，Chromium 和 Firefox 的截图及带图快照按浏览器共享 `concurrency.maxConcurrentScreenshots` 配额，默认值为 4。

- 保留登录默认关闭。使用 `browser.signInMode=allowlist` 时，站点默认各自隔离。跨域单点登录需显式配置 `browser.signInIsolation=shared`，并将应用和身份提供方加入允许列表。仅让相互信任的站点共享配置。
- 桌面角落急停默认开启。仅在已有其他停止方式时考虑设置 `failsafe.cornerEnabled=false` 或 `WCU_FAILSAFE=0`。

### 自定义浏览器与扩展 [WCU-ACL]

保存 `browser.app=custom` 和 `browser.path` 后，在管理页安装扩展主机。打开对应浏览器的扩展管理页，启用开发者模式并加载安装结果中 `extension` 指向的目录，再检查扩展状态。若提示目录权限过宽，请使用当前账户专用的 NTFS 目录，检查父目录继承的权限。状态页和 `doctor` 提供扩展连接诊断。

## 本机配置与诊断

在源码目录运行 `node .\mcp\cli.mjs config show` 查看生效配置，运行 `node .\mcp\cli.mjs doctor` 检查环境。`node .\mcp\cli.mjs ui` 启动本机管理页。默认配置文件为 `%LOCALAPPDATA%\computer-use-mcp\config.json`，可通过 `WCU_DATA_DIR` 指定独立的数据根目录。

[常用设置首页](assets/ui/general-zh.png)只显示桌面开关、桌面操作方式、浏览器开关和进度提示。浏览器、工具与学习、权限与急停各有独立页面。选择自定义工具或自动学习后才会展开相关选项。需要限制截图并发时，到**高级设置**搜索“截图”或 `concurrency.maxConcurrentScreenshots`。未修改的选项沿用已保存的值或默认值。

### 让助手记住操作方法

默认 `learning.mode=explicit`，可明确要求助手记住当前应用或网站中的一条操作方法。用 `computer-use-mcp notes list` 查看笔记。选择 `off` 可关闭学习，选择 `auto` 可启用定期复盘。自动整理需要可用的模型连接。同一数据目录中的任务可以共享同一应用或网站的笔记。保存、停用与隐私范围见[学习指南](docs/learning.md)。

- [设置与数据目录](docs/computer-use-settings.md)
- [浏览器选择与排障](docs/browser-setup.md) · [Firefox 支持范围](docs/browser-bidi.md) · [扩展隐私说明](docs/browser-extension-privacy.md)
- [工作流录制与重放](docs/workflow-recording-design.md) · [工具加载与上下文开销](docs/tool-context.md)

### 管理工作流、笔记和保留的登录状态

在管理页查看工作流步骤、编辑说明和别名，也可按应用管理经验笔记。清除登录状态前请核对浏览器与站点范围，共享配置中的站点会一起退出登录。若另一窗口已改动记录，请刷新后再确认。服务会在检查更新和安装时核对包名与项目仓库。

<details>
<summary>开发者参考 · 性能基准与验证命令</summary>

## 浏览器并发基准测试

在安装了 Chromium 内核浏览器的 Windows 开发机上，从源码目录运行以下命令。

```powershell
npm run bench:browser -- auto 4 5 orders
npm run bench:browser -- off 4 5 forms
npm run bench:browser -- auto 8 10 frames
```

四个参数依次为连接模式（`auto` 自动代理，`off` 直连）、会话数（1–8）、轮数（1–100）和页面类型（`orders` 订单表格、`forms` 表单、`frames` 多框架）。默认在 Windows 上运行 `auto 4 5 orders`。测试启动专用无头浏览器，使用本机临时站点和独立数据目录，结束后清理。每轮检查会话与标签页的对应关系、批量操作结果和截图文件。

`wavesMs` 统计从同时发出一组请求到最后一个会话完成所用的毫秒数。重复步骤输出中位数、P95 和各轮样本。冷启动、首次查找、再次开页及关闭会话每次运行只采样一次。比较版本时请在同一台机器上交替运行多次，避免同时运行其他负载测试。

用 `npm run bench:startup -- --cold-runs=32` 交替启动命令行和服务入口，测量从创建进程到首次返回工具列表的耗时。每轮使用新进程和独立数据目录，两个入口必须返回相同的初始化信息和工具定义。

在 Windows 上运行 `npm run bench:broker -- 8 4`，可单独测量 8 个客户端同时连接的表现。每轮使用全新的服务端点，共运行 4 轮。输出分别记录初始化、首次连接、重复连接耗时，以及每轮启动器数量。

安装 Firefox 后，可用 `npm run bench:firefox -- 4 10 2000` 测试多个标签页同时查找末尾按钮、读取前 50 行和等待控件出现。参数依次为标签页数（1–8）、预热后的轮数（1–100）和每页按钮数（50–9,000）。该测试直接调用 BiDi，耗时不含 MCP 传输和浏览器启动。输出中的 `perTabConcurrency` 表示当前浏览器能否并行处理多个标签页。可选的第 4 个参数为截图宽度上限。例如 `npm run bench:firefox -- 1 12 2000 320` 会额外对照原图和 320 像素预览的耗时及 PNG 字节数。

测试环境、前后对照与适用范围见[浏览器性能记录](docs/impl/browser-performance.md)。

## 验证

普通分支推送会运行快速检查，PR 和 `master` 的代码改动还会运行 Windows 核心回归。需要验证两个 PowerShell 版本和真实桌面时，在 GitHub 的 **Actions → CI → Run workflow** 中选择分支并运行。详见 [CI 分级规则](docs/impl/verification.md#ci-分级规则)。

```powershell
npm ci
node test/install-electron.mjs
npm run test:safe
npm run check:pack
npm run test:clients
npm run test:concurrency
```

- `test:safe` 在不操作交互桌面的条件下执行回归测试，覆盖并发浏览器读取。浏览器进程异常退出后的恢复、跨域登录等场景归入 `live-desktop` 测试组。仅在允许真实桌面输入的专用测试会话中设置 `WCU_RUN_LIVE_DESKTOP=1`。
- 安装 Python 和 Node.js 后，用 `npm run test:parity` 检查[本地接口契约](docs/design/parity-matrix.md)，用 `npm run test:parity:negatives` 验证 18 项反例均会被拦截。
- `npm run test:m1` 和 `npm run test:m1:strict` 使用同一套严格检查，涵盖打包、离线安装、客户端矩阵、并发、故障恢复和性能基线。
- `npm run test:m3:strict` 包含基础层与服务层的离线检查，并验证浏览器并发、HTTP、管理命令和原生组件。
- `npm run check:docs` 检查本地链接、操作示例和工具数据。
- `npm run check:assets` 离线校验示例图片。使用本机 Chrome 或 Edge 运行 `npm run assets:render` 可重新生成界面截图、示意图和扩展图标。封面和专用窗口截图保留原图。

</details>

参见[架构说明](docs/design/final-v2.md)、[模块说明](docs/impl/workplan.md)、[验收手册](docs/impl/verification.md)、[客户端接入指南](docs/wiki/clients/README.md)和[第三方许可](THIRD_PARTY.md)。
