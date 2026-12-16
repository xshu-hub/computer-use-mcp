# MCP 客户端接入指南与配置样例

双击 `Install.cmd` 或运行 `node .\mcp\cli.mjs install`。选择客户端后，安装程序会把 `computer-use` 加入当前用户的配置，保留其他服务。修改现有文件前会在原目录创建备份。遇到同名但不同的配置时会停止。用 `install opencode --dry-run` 可预览目标文件。

需要自定义路径或手动配置时，用 `node .\mcp\cli.mjs setup` 获取 JSON。OpenCode 和 Codex 分别追加 `opencode`、`codex`。移动项目后需更新客户端中记录的路径。

未指定配置文件时可省略 `--config`，服务将以独立默认模式启动（`workMode: "direct"`、`full` 26 项工具目录、`taskListMode: "auto"`、`WCU_IMAGE_MODE=inline`、`learning.mode: "explicit"`）。使用配置文件且未显式指定工作模式时，默认采用低打扰模式（`workMode: "quiet"`），可在 `args` 中追加 `--config` 与配置文件绝对路径。

## 只支持 MCP Tools 的客户端

由用户一次性配置服务。Agent 只需 `initialize`、`tools/list`、`tools/call` 与读取文本结果的能力。服务支持 stdio 和已配对的 HTTP，测试时没有要求客户端响应服务端回调。初始化指引和工具描述会给出当前可用的入口。图像、文件、Skill、Resources、Prompts、Sampling 和 Elicitation 都是按需使用的能力。

以独立网页任务为例，先检查 `tools/list`，再按顺序发起以下调用。每个对象是一次 `tools/call` 的 `params`。先把示例网址替换为已授权的目标。后两次调用中的 `TAB_FROM_OPEN` 要替换为第一次返回的 `opened.id`。若还要操作页面，先用观察到的元素 ID 完成任务，核对结果后再关闭自己的临时标签。

```json
[
  {
    "name": "windows_computer_use_set_value",
    "arguments": { "browserSession": "report-1", "elementId": "agent:new-tab", "value": "https://example.org/" }
  },
  {
    "name": "windows_computer_use_accessibility_tree",
    "arguments": { "browserSession": "report-1", "browserTab": "TAB_FROM_OPEN" }
  },
  {
    "name": "windows_computer_use_close_window",
    "arguments": { "browserSession": "report-1", "browserTab": "TAB_FROM_OPEN" }
  }
]
```

- 读取 `content` 中的文本块。先检查 `isError`。目标变动时重新观察。提交结果不明时先核对状态，不要重复提交。
- 若只列出 `windows_computer_use_tools`，先查询 `{"operation":"list"}`，按宿主授权启用所需工具并重新列目录。组件关闭或需要批准时向用户说明。Skill 不会改变工具权限。
- 可通过 `windows_computer_use_batch` 的 `testCase` 查询已有工作流，通过 `experience` 查询或按明确请求保存学习笔记。列最近经验用 `{"experience":{"operation":"recent"}}`，不要附带查询或应用参数。需要可信本地引用的回放仍由用户侧准备。没有外部模型也可保留原文。
- 不支持文件或图像的客户端优先读结构树和文字。纯视觉目标需要能检查图像的宿主。OCR 对小字有误读，关键操作前核实控件和位置。

## 可选 Skill 和管理入口

支持文件型 Skill 的宿主可以显式加载包内 [skills/computer-use](../../../skills/computer-use/SKILL.md) 整个目录，保留 `agents` 和 `references` 的相对位置。若宿主需要复制目录，请使用其支持的项目级位置，先检查同名冲突。重新加载后查看实际命中的 Skill 路径。配对研究发现可用的 Skill 并非每次均被读取。未加载时可继续走 Tools 流程。

`node .\mcp\cli.mjs --help` 显示运行和管理命令。`node .\mcp\cli.mjs ui` 启动本地管理页。工作流、应用与站点笔记、已保存登录的清理都在管理页操作。确认信息过期时刷新列表、核对范围后再确认。CLI 尚未提供跨终端通用 `call` 和 Skill 自动安装。

## 客户端对照表

| 客户端 | 配置文件 / 注册命令 | 样例文件 | 验证方式 |
| --- | --- | --- | --- |
| OpenCode | `~/.config/opencode/opencode.json` 或已有的 `opencode.jsonc` | `node .\mcp\cli.mjs install opencode` | 重启后让助手打开专用标签页 |
| Claude Desktop | Settings -> Developer -> Edit Config (`%APPDATA%\Claude\claude_desktop_config.json`) | [claude-desktop.json](claude-desktop.json) | 重启后核对 26 项工具与 6 项 `computer-use-mcp://wiki/` 资源 |
| Claude Code | `claude mcp add --transport stdio --scope user computer-use -- "C:\Program Files\nodejs\node.exe" "C:\Tools\computer-use-mcp\mcp\server.mjs"` | [claude-code.json](claude-code.json) | 在会话中运行 `/mcp` 核对连接、工具与资源目录 |
| Codex | `codex mcp add computer-use -- "C:\Program Files\nodejs\node.exe" "C:\Tools\computer-use-mcp\mcp\server.mjs"` 或 `~/.codex/config.toml` | [codex.toml](codex.toml) | 运行 `codex mcp list` 核对 |
| Cursor | 项目 `.cursor/mcp.json` 或用户 `~/.cursor/mcp.json` | [cursor.json](cursor.json) | 在 MCP 设置面板确认连接与 26 项工具 |
| Antigravity | MCP 配置界面打开 `~/.gemini/config/mcp_config.json` 或项目 `.agents/mcp_config.json` | [antigravity.json](antigravity.json) | 运行 `agy mcp list` 或 `/mcp` 核对 |
| Gemini CLI | 用户 `~/.gemini/settings.json` 或项目 `.gemini/settings.json` | [gemini-cli.json](gemini-cli.json) | 运行 `/mcp` 验证工具与资源发现 |
| WSL2 桥接 | 通过 `wsl.exe` 启动发行目录内的 Node ESM，再经 WSL2 互操作调用 Windows worker | [wsl2-bridge.json](wsl2-bridge.json) | 验证 `health` 与跨边界路径转换 |
| 多子代理与宽松 Schema 兼容 | 显式启用 `--schema-compat=relaxed`、`WCU_IMAGE_MODE=file` 与具名工作区配额 | [multi-subagent-relaxed.json](multi-subagent-relaxed.json) | 运行 `node test/m1-client-matrix.mjs` 校验 |

## 可选启动参数与环境变量

### 1. 工具预设（`WCU_TOOL_MODE` / `WCU_ENABLED_TOOLS`）

- `full`（默认）：暴露全部 26 项 `windows_computer_use_*` 工具。
- `lite`：设置 `WCU_TOOL_MODE=lite`，启动时暴露 12 项工具（11 项常用操作工具加 `windows_computer_use_tools`）。
- `lazy`：设置 `WCU_TOOL_MODE=lazy`，启动时仅暴露 1 项管理入口 `windows_computer_use_tools`，运行中按需启用允许的工具。
- `custom`：设置 `WCU_ENABLED_TOOLS` 为短工具名 JSON 数组（与 `lazy` 同用时必须包含 `"tools"`）。

### 2. Schema 兼容投影（`--schema-compat=relaxed`）

默认广告使用原生 JSON Schema。仅当客户端或特定 OpenAPI 桥接器拒绝 `health` 的空 `properties: {}` 或三个开放对象映射（`batch.steps[].arguments`、`batch.testCase.parameters`、`batch.testCase.values`）上的 `additionalProperties: true` 时，为该客户端追加 `--schema-compat=relaxed`：

- 仅投影 `tools/list` 的广告结果；
- `tools.describe` 完整 schema、服务端严格校验与 `keypress.thenKeys` 二维数组契约保持不变。

### 3. 新版协议入口（`--protocol=modern`）

默认 stdio 入口零第三方静态依赖，支持 `2024-11-05`、`2025-03-26`、`2025-06-18` 与 `2025-11-25`（同时支持 NDJSON 与 `Content-Length` 双帧格式）。仅在客户端要求 `2026-07-28` 协议生命周期时追加 `--protocol=modern`（动态加载可选依赖 `@modelcontextprotocol/server`）。

### 4. 图像交付模式（`WCU_IMAGE_MODE=file`）

默认返回 MCP 内联 PNG 图像块（`WCU_IMAGE_MODE=inline`）。若客户端不支持内联图像块，可设置 `WCU_IMAGE_MODE=file`，使截图类工具落盘并返回 PNG 绝对路径与读取提示。

### 5. 单会话多子代理与浏览器并发（`browserSession`）

- 共享同一条 MCP stdio 连接的多子代理编排器，应为每个子代理实例稳定传递工具参数 `browserSession` 或请求元数据 `params._meta["computer-use-mcp/browserSession"]`（名称规则：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`）。
- 使用 `set_value` 与 `elementId: "agent:new-tab"` 打开专用浏览器标签页，并在后续调用中复用同一 `browserSession` 和返回的 `browserTab`。操作个人标签页需安装并启用 **Computer Use MCP 扩展 0.1.5**，在扩展中选择已有标签页的授权范围。
- 独立启动多个 stdio 进程时，每个连接天然隔离；如需为某进程固定默认具名工作区，可配置环境变量 `WCU_BROWSER_SESSION`。
- 未指定 `browserSession`、请求元数据或默认工作区时，当前连接使用默认工作区。
- Firefox 系浏览器通过 WebDriver BiDi 提供实验性支持，自动启动为无头模式，也可通过环回 `WCU_BROWSER_BIDI_URL` 连接专用自动化配置。
- Windows 桌面物理输入在同一用户交互会话内始终单实例仲裁（默认 `WCU_DESKTOP_CONTENTION=smart_queue`），并受角落急停（默认开启）与 `Esc` / `computer-use-mcp stop` 安全停止控制保护。

## 本机管理页与配置

运行 `computer-use-mcp ui`（或在源码目录运行 `node .\mcp\cli.mjs ui`）打开本机环回管理页：

- 界面将日常选项组织为 4 组常用设置（默认首页展示 4 项），并提供可搜索的高级设置视图；
- 完整配置接口与 schema 保留全部 92 条配置路径，可与 `computer-use-mcp config show / get / set / validate / reset` 协同使用；
- 自我学习（`learning.mode`）默认为 `explicit`，仅在用户明确要求时记录经验笔记。

完整工具契约、安全策略与 6 项内置 Wiki 资源说明见 [Home.md](../Home.md)、[mcp-tools.md](../mcp-tools.md) 与 [safety.md](../safety.md)。

## 自动化核验

```powershell
# 校验全部配置样例、多客户端 Schema 投影与协议互操作矩阵
node test/m1-client-matrix.mjs

# 校验客户端矩阵的 JSON / TAP 输出
node test/m1-client-matrix.mjs --json
node test/m1-client-matrix.mjs --tap
```
