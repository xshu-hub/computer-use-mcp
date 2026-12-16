# 工具加载与上下文开销

[本版本测量数据](tool-context-sizes.json) · [内置工具契约](wiki/mcp-tools.md) · [设置指南](computer-use-settings.md)

桌面与浏览器组件均启用时，Computer Use MCP 默认暴露全部 **26** 个工具。可根据客户端是否支持动态刷新工具列表、以及单次对话所需能力选择启动方式。

## 选择启动方式

| 预设 | 环境变量 | 初始工具数 | 适用场景 |
| --- | --- | ---: | --- |
| 全量（默认） | `WCU_TOOL_MODE=full` | 26 | 客户端在启动时缓存静态工具列表，或任务经常跨桌面与网页多工具协作。 |
| 精简 | `WCU_TOOL_MODE=lite` | 12 | 仅暴露 11 个常用工具加工具管理入口（省略 `accessibility_tree`、`snapshot`、`element_info` 等观察工具，可按需启用）。 |
| 按需 | `WCU_TOOL_MODE=lazy` | 1 | 仅暴露管理工具 `windows_computer_use_tools`，适合支持动态刷新列表且希望最小化首轮定义的客户端。 |
| 自定义 | `WCU_ENABLED_TOOLS` | 按列表 | 传入短工具名 JSON 数组，严格限定允许使用的工具集合（允许空数组 `[]`）。 |

示例：在客户端的 MCP 服务器 `env` 中以按需模式启动，同时将允许加载的工具限定为指定范围（组合 `lazy` 与 `WCU_ENABLED_TOOLS` 时必须包含 `tools`）：

```json
{
  "env": {
    "WCU_TOOL_MODE": "lazy",
    "WCU_ENABLED_TOOLS": "[\"tools\",\"list_windows\",\"set_value\",\"snapshot\",\"click\",\"wait_for\"]"
  }
}
```

- `WCU_TOOL_MODE` 仅接受 `full`、`lite`、`lazy`；也可在配置文件或管理页通过 `tools.preset`（`full`、`lite`、`lazy`、`custom`）与 `tools.enabledTools` 持久化配置。
- 未在允许列表中的工具不会出现在 `tools/list`，直接调用会返回 `TOOL_DISABLED_IN_SETTINGS`，且无法通过管理工具绕过限制重新启用。
- 工具列表动态变化仅影响当前会话后续请求，不会清除客户端已有的对话历史或工具返回值，也不会改写磁盘上的配置文件。

## 运行时管理工具目录

调用 `windows_computer_use_tools`（支持短工具名或完整的 `windows_computer_use_*` 名称）：

| 参数 | 行为 |
| --- | --- |
| `{"operation":"list"}` | 列出所有操作工具及其 `available`（策略允许）与 `enabled`（当前已加载）状态。 |
| `{"operation":"describe","names":["snapshot"]}` | 返回单个工具的完整说明与参数定义（不启动 PowerShell，不触碰桌面）。 |
| `{"operation":"enable","names":["list_windows","set_value","snapshot"]}` | 加载指定工具；传入单独的 `["*"]` 可加载全部允许的操作工具。 |
| `{"operation":"disable","names":["snapshot"]}` | 临时卸载指定工具；传入单独的 `["*"]` 可卸载全部操作工具（始终保留管理工具本身）。 |
| `{"operation":"reset"}` | 恢复启动时的工具集合（不接受 `names` 参数）。 |

- 列表发生实际变化时，服务发送标准 MCP `notifications/tools/list_changed` 通知；幂等调用不重复发送通知，非法名称不会造成部分生效。
- 若客户端不处理 `list_changed` 通知，需重新请求 `tools/list`，或改用 `full` / 固定自定义列表。
- 若客户端旧版 OpenAPI 转换器拒绝空 `properties` 或开放对象映射（`additionalProperties: true`），启动时追加 `--schema-compat=relaxed`。

## 组件开关与定义裁剪

- **仅启用浏览器**（`computerUseEnabled=false, browser.enabled=true`）：隐藏 3 个桌面专属工具（`launch_app`、`ocr`、`move_window`），保留 23 个工具，并裁剪其他工具中的桌面专属参数与说明。
- **仅启用桌面**（`computerUseEnabled=true, browser.enabled=false`）：保留 26 个工具，裁剪 `browserTab`、`browserSession`、`click.modifiers` 及浏览器相关引导说明。
- **两项均关闭**：仅保留管理工具（1 项），无法通过 `enable` 启用已关闭组件的工具。

## 当前测量数据（v0.1.0）

下表汇总自 [tool-context-sizes.json](tool-context-sizes.json)，口径为 `JSON.stringify({ tools })` 的精确字节与字符统计（`initialize.instructions` 单独统计，不做估算 token 换算）：

| 配置 | 工具数 | `tools/list` UTF-8 字节 | `tools/list` UTF-16 字符 | `instructions` UTF-16 字符 |
| --- | ---: | ---: | ---: | ---: |
| `full` | 26 | 34,866 | 34,848 | 4,853 |
| `lite` | 12 | 17,790 | 17,772 | 3,922 |
| `lazy` | 1 | 703 | 703 | 5,321 |
| `browserOnly` | 23 | 16,524 | 16,508 | 3,369 |
| `browserOnlyLazy` | 1 | 701 | 701 | 3,751 |
| `desktopOnly` | 26 | 29,371 | 29,355 | 1,735 |
| `disabled` | 1 | 515 | 515 | 716 |

注意：按需加载会把能力引导放进 `initialize.instructions`，且实际使用时需额外发起 `enable` 调用并刷新工具列表（可能影响提示词缓存命中）；计算真实 token 消耗请使用目标模型分词器与客户端实际请求。

## 复现与性能基线

在源码根目录执行以下命令：

```powershell
node test/measure-tool-context.mjs
node test/measure-tool-context.mjs --write
npm run bench:startup -- --cold-runs=32
npm run bench:golden
```

- `node test/measure-tool-context.mjs` 在隔离临时目录中依次启动上述 7 种配置，输出 `tools`、`utf8Bytes`、`utf16CodeUnits` 与 `instructionsUtf16CodeUnits`；附加 `--write` 会同步刷新 [tool-context-sizes.json](tool-context-sizes.json)。
- `npm run bench:startup -- --cold-runs=32` 在全新进程与独立数据目录中交替启动命令行入口与服务入口，测量首次返回 `tools/list` 的冷启动耗时，并校验两个入口的初始化响应与工具定义摘要完全一致。
- `npm run bench:golden` 使用[项目基线](../test/tool-baseline.json)对比 `full` / `lite` / `lazy` 工具定义字节数、10 次冷启动中位数与 5 组各 50 次预热调用合并后的 P95（默认回归预算 15%，工具定义超限即失败；附加 `-- --enforce-latency` 同时对延迟超限返回失败）。真实浏览器并发测量见[浏览器并发性能](impl/browser-performance.md)。

基线记录了本项目优化前的本地构建、平台与 Node.js 版本，包含 32 次冷启动和 5 组各 50 次预热调用的原始耗时。更新基线时，先在相同机器上独立运行 `node test/measure-tool-context.mjs --sample-baseline --cold-runs=32`，检查完整输出和运行环境。命令只输出 JSON，不会自动替换基线文件。测量期间避免并行启动其他基准任务。不同 CPU 和系统负载会影响延迟，尤其是亚毫秒级的预热请求。
