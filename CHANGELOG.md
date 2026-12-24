# Changelog

## 0.6.1

- Chromium 连续操作会结合输入事件、画面刷新和字段读回判断何时继续。点击后观察请求、页面变化和预期文字，减少等待，同时保留延迟校验与跳转检查。
- Windows 后台操作减少了命令等待和查找控件时的重复处理。达到指定的查找数量时，不再误报控件树不完整。
- 浏览器和 Windows 虚拟指针会从当前位置平滑转向，连续输入时保留高亮，并适配减少动态效果设置。
- 随包扩展更新至 0.1.7，无需新增浏览器权限。个人浏览器用户请在任务结束后重新运行扩展安装程序，在工具栏应用更新或在扩展管理页重新加载。

## 0.6.0

- 浏览器默认在导航、滚动和部分点击后返回视口预览。相同标签页内自动省略近期重复画面。需要新图时可显式设置 `includeScreenshot: true`。
- 网页单次点击可传 `expectText` 核对回执。`textCheck` 区分新出现的内容、已有内容和未观察到的结果。检查时不会重复点击。
- 优化 Chromium 页面加载和异步表单等待，修复图标被误判为遮挡、动态子框架消失导致开页失败等问题。
- 随包扩展 0.1.6 让任务标签分组在两次操作之间保持稳定，并更新了指针、滚动提示和中英文弹窗。升级后请重新运行扩展安装程序，在工具栏应用更新或重新加载扩展。

## 未发布 / Unreleased

### 界面与文档

- 统一使用 Computer Use MCP 名称和项目图标。专用 Chromium 窗口、活动标签页、指针和扩展采用浅蓝色。个人浏览器的窗口主题保持不变。
- MCP 初始化时返回的服务名为 `computer-use-mcp`，6 份内置文档统一使用 `computer-use-mcp://wiki/` 地址。旧书签仍可读取。工具名和客户端启动参数保持不变。

### 独立客户端与管理功能

- 增加仅使用工具调用的接入示例，以及跨进程共享一条 stdio 连接的宿主示例。
- 管理页支持查看和编辑工作流说明、别名及应用笔记，清除保留的登录状态时会检查版本。连续拖动进度浮窗会保存最后一次位置。
- 修复具名工作区保留登录时的标签页查找、跨进程工作流回放、Firefox 临时实例启动中断和直连恢复后的停止状态同步。
- 优化原生取消轮询和小字 OCR。更新与发布前核对包名及仓库，新增离线安装、替换、占用和回滚验证。

### 设置与学习

- 本机管理页首页仅保留四项常用设置。浏览器、工具与学习、权限与急停可分别设置。高级页支持按名称和配置路径搜索，未展示的参数沿用已保存的值或默认值。
- 默认按明确请求保存经验。自动复盘按数据目录协调并发任务，避免重复调用模型。复盘期间新写入的记录留待下一次处理。读取索引时合并重复工作，限制同时读取的文件数。
- 工具目录按当前会话的计划模式、组件和视觉能力生成，修复不同客户端之间的参数说明相互影响。
- 新增本地接口清单、工具性能基线和中英文配图生成与校验命令。
- 命令行返回的版本冲突详情使用 `causeCode` 标记具体原因。文本模型服务返回 5xx 时，进度摘要记录可重试的 `provider_error`。

### 启动与并发

- Chromium 的临时具名无头工作区会关闭内置扩展的后台页面，减少多工作区并发时的进程和内存开销。默认工作区、可见窗口和保留登录状态的浏览器沿用原有启动参数。
- Windows 通信默认使用随包编译的 `wcu-ipc-netfx.exe`。桌面协调器、急停监听与进度浮窗使用 `wcu-control-netfx.exe`，减少多客户端并行时的常驻内存。启动前校验源码、程序和依赖库，文件缺失或不一致时使用脚本入口。共享服务复用常驻进程核对实例状态。配置热更新、端口和标签授权仍按请求核对。
- 急停通过 Windows 事件唤醒各客户端。空闲时减少共享状态文件的读取，连续急停和恢复条件变化也会发出通知。
- 桌面被占用时，混合查询立即返回可用的浏览器标签。急停会中断操作并保留只读标签列表，调用方可以单独取消查询。
- 命令行通过 stdio 启动服务时，直接在当前 Node.js 进程接收请求，省去每条连接常驻的启动进程。
- 首次列出工具时只加载工作流参数定义和任务计划校验，工作流执行器及进度汇总按需加载。
- 多个 Windows 客户端同时首次连接时，由一个客户端请求启动共享服务。若该客户端退出，其他客户端可接手。若启动卡住，等待中的客户端在短暂等待后可以自行尝试。
- 修复外部 Firefox 连接列出标签页时缺少进程号可能导致请求失败的问题。Chromium 和 Firefox 均先按工作区过滤，再列出至多 40 个标签页。超出部分返回数量。长标题和控件名称在截短时保留完整字符。
- 客户端允许执行时，服务仍会保留本地策略要求的确认。无人值守配置仍由独立服务管理。
- 优化浏览器启动和批量操作。多个标签页可并发读取，单独的 `wait_for` 在两次检查之间释放操作队列。弹窗、关页和网络请求结束会及时唤醒等待任务。
- 限制大型表单与多框架页面的并发读取量。专用浏览器和个人浏览器扩展每次读取最多并行检查 32 个字段。按控件类型查找时跳过无关字段。Firefox 的截图与带图快照也遵循命名会话的截图并发配置。
- 修复超大页面上刚返回的控件 ID 已失效、深层页面读取可能失败的问题。连续保存截图和超出预算的观察结果时，共用临时文件清理任务。
- Firefox 截图和带图快照支持 `maxWidth` 等比缩小。传入 `0` 可保留原始分辨率，页面视口不会随截图调整。
- 共享服务和直连模式统一异步保存截图，文件交付包含路径、字节数和查看提示。各目录分别清理过期的临时图片。
- Firefox 在页面内筛选查找结果，按请求行数返回页面内容，限制长时间运行时保留的控件引用数量。
- 增加 `npm run bench:startup`、`npm run bench:broker`、`npm run bench:browser` 和 `npm run bench:firefox`，可分别测量工具目录启动、多客户端连接、多会话操作和多标签页读取的耗时。
- 修复共享代理列出已连接扩展时可能断开的问题。单个响应编码失败时，同一连接上的其他任务可继续执行。
- 修复扩展工具栏停止被当作普通取消的问题。停止操作会中断等待并阻止本轮后续操作。
- 修复未请求后台桌面时误启动辅助进程、导致仅操作浏览器的代理无法空闲退出的问题。
- 修复原生辅助进程退出期间新请求可能写入旧管道的问题。

### 浏览器与桌面功能更新

- 学习记录增加跨进程互斥、重复结算保护和退出前写入等待。浏览器断开后可在尚未发送导航时重试打开页面。
- Chromium 批量操作支持按行定位、多选、结果断言、点击修饰键和长按。增加可选的白名单共享登录、坐标与 DPI 信息、角落急停设置及 WSL 路径修正。
- 增加自定义浏览器扩展注册、安装指引和连接诊断。
- 修复多个任务同时等待同一标签页时可能相互阻塞的问题。取消或超时后，浏览器迟到的错误不会再触发未处理的异常。临时浏览器退出时释放旧会话绑定。
- 修复桌面操作恢复后误用旧停止状态的问题。Windows 诊断连接超时调整为 2 秒，关闭连接时不再向已结束的管道写入。

Changes for standalone MCP and parallel sessions include concurrent learning writes, browser recovery, batch locators and assertions, input controls, opt-in shared sign-ins, DPI reporting, WSL paths and extension setup diagnostics.

Fixed contention between tasks waiting for the same tab, late browser errors after cancellation, and stale session bindings after browser exit. Desktop operations now use the latest verified resume state. Windows diagnostics allow two seconds for the control bridge and avoid writes after shutdown.

### 升级提示 / Upgrade notes

- 先完成当前任务，关闭所有旧版客户端、代理和浏览器服务，再一起更新服务与原生组件，避免不同版本使用不同的桌面输入互斥量或浏览器锁。
- Windows 默认数据目录为 `%LOCALAPPDATA%\computer-use-mcp`。可用 `WCU_DATA_DIR` 指定独立目录。旧服务停止后，运行 `computer-use-mcp config migrate --from "<旧数据根目录>" --dry-run` 预览，确认后去掉 `--dry-run` 再执行。
- 通过 `agent:new-tab` 打开专用浏览器。请为每个并行任务使用独立的 `browserSession`，后续请求复用该工作区返回的标签页 ID。
- Computer Use MCP 浏览器扩展已更新到 `0.1.5`。新增按网站、本次连接全部允许与始终全部允许。默认逐页授权，录制仍需单独确认。扩展清单未新增权限。可从扩展工具栏应用更新，或在扩展管理页重新加载已更新的解压版扩展。

The package now includes lightweight Windows helpers for broker communication, desktop coordination, stop monitoring and progress. The server checks their files before each launch and uses the script entry points if the checks fail.

Close all older clients, agents and browser services. Upgrade the server and native components together so they use the same desktop input mutex and browser locks. Windows now defaults to `%LOCALAPPDATA%\computer-use-mcp`. To import data after stopping the old service, run `computer-use-mcp config migrate --from "<previous data root>" --dry-run`. Review the preview, then repeat without `--dry-run`.

Open dedicated tabs with `agent:new-tab`. Give each parallel task a separate `browserSession` and reuse its returned tab ID. The Computer Use MCP extension 0.1.5 adds per-site, connection-wide and persistent all-pages access. Per-tab approval remains the default and recording requires separate consent. Apply the update from the toolbar or reload the updated unpacked extension.
