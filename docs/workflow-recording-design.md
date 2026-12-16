# 浏览器工作流录制、导入与重放

[浏览器选择与排障](browser-setup.md) · [扩展隐私说明](browser-extension-privacy.md) · [设置指南](computer-use-settings.md) · [工具目录](wiki/mcp-tools.md)

Computer Use MCP 支持在单个可见浏览器标签页中录制人工示范、导入 Chrome DevTools Recorder 导出的 JSON，以及在显式指定的标签页上重放已保存的工作流。**录制与导入都只生成本地草稿**，须经本地审查并确认保存后方可重放。

下文命令行默认使用安装后的 `computer-use-mcp`；在源码目录中请替换为 `node .\mcp\cli.mjs`。所有准备命令必须与运行中的 MCP 服务使用同一数据根目录。

## 录制人工示范

1. **准备可见标签页**：通过 `agent:new-tab` 打开可见的专用 Chromium 标签页，或通过 **Computer Use MCP 扩展 0.1.5** 授权已打开的 Chrome / Edge 标签页。若使用具名临时工作区，须在开页前将 `concurrency.namedBrowserVisibility` 设为 `inherit` 且 `browser.visible` 设为 `true`。无头浏览器无法录制示范。
2. **启动录制**：传入浏览器返回的 `browserTab` 与同一 `browserSession`，调用 `windows_computer_use_batch` 并设置 `testCase.operation` 为 `start_record`，按提示确认。个人标签页还须在扩展菜单中点击「允许录制当前标签页」（普通标签页控制权限不足以启动录制）。
3. **手动完成示范**：在目标标签页手动操作。示范期间录制器会拦截针对该标签页的自动输入（返回 `RECORDING_INPUT_BLOCKED`）；其他工作区可继续正常执行任务。
4. **结束录制并审查草稿**：在同一 `browserSession` 下调用 `stop_record` 获取 `draftId`，通过本地 CLI 查看草稿步骤；若包含误操作，可调用 `discard_draft` 丢弃。
5. **保存与重放**：调用 `save_draft`（传入已审查的 `draftId` 与工作流 `name`）并确认，保存为 v2 工作流。重放时显式指定目标 `browserTab` 并调用 `run`，通过本地准备的 `valuesRef` 传入运行参数。

以下为两次独立的 `windows_computer_use_batch` 调用参数示例（请替换为实际的会话名与标签页 ID）：

```json
{
  "browserSession": "catalog",
  "browserTab": "<returned-tab-id>",
  "testCase": { "operation": "start_record" }
}
```

```json
{
  "browserSession": "catalog",
  "browserTab": "<returned-tab-id>",
  "testCase": { "operation": "stop_record" }
}
```

注意：普通远程调试连接（`browser.attachUser`）不能启动录制，也不能重放 v2 工作流。若使用旧版扩展，请先更新到 `0.1.5` 并重新加载，详见[浏览器选择与排障](browser-setup.md)与[扩展隐私说明](browser-extension-privacy.md)。

## 本地审查、导入与参数准备（CLI）

```powershell
computer-use-mcp workflow inspect-draft "<draft-id>"
computer-use-mcp workflows list
computer-use-mcp workflows show "catalog-search"
computer-use-mcp workflow import "C:\Work\recording.json"
computer-use-mcp workflow values "catalog-search" --file "C:\Work\inputs.json"
```

- **导入 DevTools 录制**：`workflow import` 校验本地录制文件并返回 `importRef`，将其传给 `testCase.operation="import_devtools"` 即可生成草稿。请妥善保管原始录制文件（其中可能含导入器已自动剥离的私密信息）。
- **准备运行参数**：`workflow values` 从本地 JSON 文件或 `--stdin` 读取参数键值对（上限 256 KiB）并生成 `valuesRef`，供 `run` 消费。切勿将密码、业务敏感值直接写入 MCP 参数、日志或对话。
- **本地显式授权意图**：可通过 `computer-use-mcp workflow intent start_record --tab "<tab-id>"` 或 `computer-use-mcp workflow intent save_draft --draft "<draft-id>" --name "catalog-search"` 在本地签发绑定操作与目标的 `intentRef`（个人标签页仍须在扩展内完成录制授权）。
- **本地引用生命周期**（见 [workflow-refs.mjs](../mcp/workflow-refs.mjs)）：`importRef`、`valuesRef`、`intentRef`（格式 `wcu-ref-...`）均保存在本地、短时有效且一次性消费，默认有效期 5 分钟（最长 15 分钟）。过期或已消费时需重新生成；若绑定了请求作用域（`connectionId` / `principal` / `browserSession`），消费请求必须一致。
- **管理已保存工作流**：注意复数 `workflows` 用于管理已保存对象（`list`、`show`、`edit`、`enable`、`disable`、`recheck`、`prepare-delete`、`delete`），单数 `workflow` 用于本地准备与草稿审查。出现异常结果时可先用 `workflows disable` 停用该流程。

## MCP 操作契约

以下操作全部通过 `windows_computer_use_batch` 的 `testCase` 对象调用；目标标签页放在顶层 `browserTab` 字段：

| `testCase.operation` | 适用目标与结果 |
| --- | --- |
| `list` / `show` | 列出已保存工作流，或查看指定名称的脱敏详情。 |
| `save` | 保存 v1 固定工作流（1–20 步，支持桌面或浏览器目标；末步必须为 `expect` 或 `expectText`）。 |
| `start_record` / `stop_record` | 在显式指定的可见专用标签页或已授权扩展标签页上开始/结束示范录制并生成本地草稿。 |
| `list_drafts` / `discard_draft` | 列出待审查草稿元数据，或按 `draftId` 丢弃草稿。 |
| `save_draft` | 确认并将审查后的草稿按 `draftId` 与 `name` 保存为 v2 工作流。 |
| `import_devtools` | 消费可信 `importRef` 并生成本地草稿。 |
| `run` | 重放工作流：v1 支持桌面或浏览器目标及可选 `values`；v2 必须指定显式 `browserTab`，并通过 `valuesRef` 传参。 |

v2 工作流保存为 `kind: "browser_workflow"`，包含目标来源（origin）、来源类型、参数定义、风险元数据与 `1–100` 步动作，支持 `navigate`、`click`、`set_value`、`wait_for`、`keypress`（仅 `Enter`）和 `manual_barrier`。录制中的输入值会自动参数化；每个交互步骤在派发前都必须校验预期来源并解析出唯一控件。

## 录制与重放实现约束

- **隔离捕获与撤销**（[workflow-recorder.mjs](../mcp/workflow-recorder.mjs)）：仅在顶层框架捕获可信用户事件，跟踪页面导航并在结束时卸载监听器。并发停止请求共用同一清理流程；停止录制时扩展会立即撤销该标签页的录制授权。
- **选择器优先级与唯一性**：优先选用唯一测试属性、稳定 ID、无障碍标签/名称，其次才是简短相对 CSS 选择器，最多保留 3 个回退选择器。重放时目标缺失或命中多个元素会立即中止；查找与派发之间文档变更也会使解析结果失效。
- **来源校验、风险与人工屏障**（[test-cases.mjs](../mcp/test-cases.mjs)、[policy.mjs](../mcp/policy.mjs)）：交互前核对当前页面来源，并实时检测控件敏感度与风险。遇到密码、一次性验证码、支付信息或人工校验点会暂停为 `manual_barrier`。重放仍完全受当前安全策略约束，个人浏览器重放、高风险点击与上传可要求单独审批。
- **作用域与共享配置**：服务端（[server.mjs](../mcp/server.mjs)）与浏览器代理域（[browser-broker-domain.mjs](../mcp/browser-broker-domain.mjs)）会将本地引用、请求作用域与审批态传入执行层。具名 `browserSession` 隔离标签页归属，但共享持久化配置时仍可能共用同一已登录账号。

## DevTools Recorder 导入规则

导入器（[devtools-importer.mjs](../mcp/devtools-importer.mjs)）仅接受**本机常规 JSON 文件**（最大 512 KiB，非空标题且 ≤ 200 字符，1–100 步，最大 JSON 嵌套深度 32）。自动拒绝远程/UNC/`file://` 路径、iframe（含 `frame` 字段）、非 `main` 目标、`waitForExpression` 等脚本表达式、以及不支持的按键组合。

| DevTools 步骤类型 | 转换结果 |
| --- | --- |
| `navigate` | 剥离凭据、查询字符串与片段的 URL 模板；疑似令牌路径段自动替换。 |
| `click` / `doubleClick` | 受支持的 CSS、无障碍或有界文本选择器；导航断言可转为 `wait_for` 检查点；提交、支付、下单、发送、删除与确认类控件会被标记待审查。 |
| `change` | 转为唯一参数键，原始输入值直接丢弃。 |
| `waitForElement` | 转为带超时上限的 `wait_for` 步骤。 |
| `setViewport` | 记录为视口元数据。 |
| `keyDown` / `keyUp` | 成对的 `Enter` 转为一次可能触发提交的 `keypress`；其他按键与修饰组合键直接拒绝。 |

不支持多段穿透选择器链、XPath 与 `pierce/` 选择器。批准保存前请逐项复核转换后的草稿，尤其是导航目标与提交类按钮。

## 常见错误排查

| 错误码 | 处理建议 |
| --- | --- |
| `WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER` | 改用可见的专用 Chromium 标签页（`browser.visible=true`，具名工作区 `namedBrowserVisibility="inherit"`）或已授权的个人标签页。 |
| `WORKFLOW_EXTENSION_UPDATE_REQUIRED` | 将 Computer Use MCP 扩展 更新至 `0.1.5` 并在扩展管理页重载，再重新授权标签页。 |
| `RECORDING_INPUT_BLOCKED` | 等待手动示范完成并调用 `stop_record` 后，再对该标签页发送自动操作。 |
| `WORKFLOW_REF_INVALID` | 核对数据根目录、操作类型、目标与会话作用域，重新生成一次性引用。 |
| `WORKFLOW_PAGE_DRIFT` | 核对当前页面 URL 与页面状态后再决定是否重试。 |
| `WORKFLOW_TARGET_NOT_FOUND` | 检查目标控件是否仍然唯一；若页面改版，请重新录制修正后的流程。 |
| `WORKFLOW_MANUAL_BARRIER` | 请用户亲自核对或完成受保护步骤，再检查页面状态决定后续操作。 |
| `WORKFLOW_RECORDING_ALREADY_ACTIVE` / `WORKFLOW_RECORDING_NOT_ACTIVE` | 检查当前活动录制所在的标签页，先停止已有录制再开启新录制。 |

## 经验笔记与回顾

已保存的工作流与本地经验笔记分开存储：

- `windows_computer_use_batch` 的 `experience` 字段提供 `list`、`save`、`forget` 与 `recent` 操作。
- `recent` 仅可在可信会话上下文中调用，且只返回服务在有效窗口内实际观察到的动作，不能重构此前未观察的私密操作（若开启 `learning.requireExplicitIntent`，还须显式意图）。
- 自我学习模式 `learning.mode` 默认为 `explicit`（可选 `off`、`explicit`、`auto`）；可通过 `computer-use-mcp notes list` 查看已存笔记。跨任务共享、复盘频率和删除说明见[学习指南](learning.md)。[learned-index.mjs](../mcp/learned-index.mjs) 保存检索元数据，可随时重建。

有关学习频率、外部文本模型配置与其他浏览器操作契约，参见[设置指南](computer-use-settings.md)和[内置工具契约](wiki/mcp-tools.md)。
