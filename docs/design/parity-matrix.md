# Computer Use MCP 功能与接口清单

本清单记录 181 项功能、47 项设置和 81 个环境变量，共 309 项。编号方便按功能定位实现和测试，空号不参与统计。功能验收要点说明应观察到的行为，工具和配置表列明程序实际使用的接口。

## 工具目录

完整工具名由 `windows_computer_use_` 和表内短名称组成。表内展示自动模式，计划模式还会给 `health` 和 `tools` 以外的工具增加 `plan` 与 `task`。嵌套参数、枚举、限制及工具注解见[接口契约](tools/interface-contract.json)。

| 编号 | 工具 | 用途 | 输入参数 |
| --- | --- | --- | --- |
| `C-001` | `health` | 检查桌面、浏览器及工作模式，给出配置修复提示。 | 无 |
| `C-002` | `snapshot` | 读取窗口或网页结构，可附带截图。 | `scope`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`detailLevel`、`treeTimeoutMs`、`maxBytes`、`includeScreenshot`、`captureWindow`、`maxWidth`、`maxDepth`、`maxNodes`、`browserSession` |
| `C-003` | `accessibility_tree` | 读取辅助功能树，可按基线请求变化部分。 | `scope`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`detailLevel`、`treeTimeoutMs`、`maxBytes`、`treeDeltaBase`、`maxDepth`、`maxNodes`、`browserSession` |
| `C-004` | `list_windows` | 枚举可用窗口和标签页，允许限制返回数量。 | `includeInvisible`、`maxWindows`、`browserSession` |
| `C-005` | `find` | 按查询词和控件类型定位元素，支持文字识别回退。 | `query`（必填）、`scope`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`treeTimeoutMs`、`controlType`、`ocrFallback`、`maxDepth`、`maxNodes`、`maxResults`、`browserSession` |
| `C-006` | `element_info` | 按元素标识或坐标查看控件详情。 | `elementId`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`viewMode`、`includeOffscreen`、`detailLevel`、`x`、`y`、`browserSession` |
| `C-007` | `click` | 点击元素或坐标，可指定鼠标键和修饰键。 | `elementId`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`x`、`y`、`button`、`modifiers`、`dispatch`、`browserSession` |
| `C-008` | `double_click` | 对指定目标执行双击。 | `elementId`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`x`、`y`、`button`、`dispatch`、`browserSession` |
| `C-009` | `move` | 移动桌面指针或触发页内悬停。 | `elementId`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`x`、`y`、`browserSession` |
| `C-010` | `drag` | 按至少两个点组成的路径拖动。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`path`（必填）、`button`、`browserSession` |
| `C-011` | `scroll` | 按水平和垂直增量滚动。 | `elementId`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`x`、`y`、`deltaY`、`deltaX`、`browserSession` |
| `C-012` | `type_text` | 向目标输入文本，可选择输入方式并控制剪贴板恢复。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`text`（必填）、`method`、`focusMode`、`restoreClipboard`、`browserSession` |
| `C-013` | `keypress` | 发送组合键。桌面前台支持 `thenKeys`，浏览器可用 `holdMs` 定时按住，两者不能同时使用。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`keys`（必填）、`thenKeys`、`intervalMs`、`holdMs`、`dispatch`、`browserSession` |
| `C-014` | `focus` | 将输入焦点移至指定元素。 | `elementId`（必填）、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`viewMode`、`includeOffscreen`、`browserSession` |
| `C-015` | `invoke` | 调用控件动作，可指定展开、折叠或滚入视口。 | `elementId`（必填）、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`viewMode`、`includeOffscreen`、`action`、`fallbackClick`、`browserSession` |
| `C-016` | `set_value` | 为指定控件写入完整值，可控制输入回退方式。 | `elementId`（必填）、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`viewMode`、`includeOffscreen`、`value`（必填）、`fallbackType`、`restoreClipboard`、`browserSession` |
| `C-017` | `activate_window` | 激活窗口或标签页，需要时还原最小化窗口。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`browserSession` |
| `C-018` | `wait` | 等待指定毫秒数，支持中途取消。 | `milliseconds` |
| `C-019` | `ocr` | 识别屏幕或窗口文字，可查询词组并定位对应控件。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`scope`、`maxWidth`、`language`、`region`、`resolveControl`、`includeScreenshot`、`maxBytes`、`query` |
| `C-020` | `screenshot` | 截取桌面、指定窗口或网页视口，允许限制图片宽度。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`scope`、`maxWidth`、`browserSession` |
| `C-021` | `wait_for` | 等待窗口、控件或文字出现或消失。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`condition`、`query`、`controlType`、`scope`、`viewMode`、`includeOffscreen`、`treeTimeoutMs`、`maxDepth`、`maxNodes`、`appear`、`timeoutMs`、`intervalMs`、`browserSession` |
| `C-022` | `close_window` | 请求关闭指定窗口或浏览器标签页。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`browserSession` |
| `C-023` | `move_window` | 按屏幕坐标移动窗口，保留窗口尺寸。 | `observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`x`（必填）、`y`（必填） |
| `C-024` | `launch_app` | 启动应用，可指定参数、工作目录与目标桌面。 | `target`（必填）、`arguments`、`workingDirectory`、`activate`、`desktop`、`waitMs` |
| `C-025` | `batch` | 在 `steps`、`testCase` 和 `experience` 中选择一类请求。 | `testCase`、`experience`、`observationToken`、`windowTitle`、`processId`、`nativeWindowHandle`、`activate`、`browserTab`、`timeoutMs`、`steps`、`browserSession` |
| `C-026` | `tools` | 列举、描述、启停工具或重置会话工具目录。 | `operation`、`names` |

## 桌面观察与文字识别

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-027` | 辅助功能提供程序 | 初始化 UI Automation 时注册可用的客户端提供程序。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-028` | 控件属性批读 | 一次预取名称、类型、可用状态和边界等常用字段。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-029` | 控件标识缓存 | 为观察到的控件分配标识，限制缓存容量和有效时间。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-030` | 树视图 | 支持 control、content 和 raw 三种视图，可包含屏外节点。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-031` | 详情级别 | 按 summary、compact 或 full 控制节点字段和返回体积。 | [observation-budget.mjs](../../mcp/observation-budget.mjs) |
| `C-032` | Chromium 窗口预热 | 在遍历预算内请求网页可访问内容，区分尚在初始化和内容为空。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-033` | Gecko 窗口预热 | 对 Firefox 窗口按需请求辅助功能数据。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-034` | 布局层级 | 透明布局节点单独计深度，限制无意义的深层遍历。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-035` | 窗口消歧 | 按完整标题、前缀、子串依次匹配，多个候选时返回可区分的窗口信息。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-036` | 窗口响应探测 | 对目标窗口执行限时探测，避免无响应窗口阻塞枚举。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-037` | 多显示器坐标 | 按显示器 DPI 处理窗口边框和负坐标。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-038` | 前台窗口采集 | 检查可见区域及所属菜单、对话框，标记画面采集方式。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-039` | 后台窗口采集 | 对被遮挡的目标尝试窗口级渲染并校准图像边界。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-040` | 截图回退 | 渲染失败时按隐私策略决定是否使用屏幕区域，指出可能的遮挡。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-041` | 区域裁剪与缩放 | 按归一化区域裁剪并按宽度缩放，保留坐标换算比例。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-042` | 图片交付 | 按配置返回内联图片或本地文件信息。 | [server.mjs](../../mcp/server.mjs) |
| `C-043` | 离线文字识别 | 通过系统 OCR 返回全文、分行和词级位置。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-044` | 语言选择 | 按语言标签匹配系统已安装的识别语言，允许合适的语言回退。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-045` | 小字识别 | 在图像预算内放大小字号区域再识别，结果还原为屏幕坐标。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-046` | 多语言文本拼接 | 合并中日韩词块，保留英文和数字之间必要的间隔。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-047` | PowerShell 识别桥接 | PowerShell 7 可通过 Windows PowerShell 调用系统文字识别。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-048` | 词组查询 | 忽略大小写和空白查找连续词组，返回匹配行和中心点。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-049` | 识别结果关联控件 | 按命中文字的位置反查可用的辅助功能控件。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-050` | 查询回退 | 控件树稀疏或截断且未命中时，按参数决定是否调用 OCR。 | [server.mjs](../../mcp/server.mjs) |
| `C-051` | 观察预算 | 超过字节上限时逐步裁剪树或识别结果，保留可执行线索。 | [observation-budget.mjs](../../mcp/observation-budget.mjs) |
| `C-052` | 树变化 | 在窗口和视图一致时报告新增、移除和变动节点，基线不可用则返回完整结果。 | [observation-budget.mjs](../../mcp/observation-budget.mjs) |
| `C-053` | 遍历超时恢复 | 停止卡住的工作进程，后续请求可使用替换进程。 | [server.mjs](../../mcp/server.mjs) |

## 输入、窗口与并发控制

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-054` | 桌面工作方式 | 无配置启动使用 direct，有配置时默认 quiet，也可显式选择 fast。 | [config.mjs](../../mcp/config.mjs) |
| `C-055` | 后台优先 | 可后台完成的动作优先使用后台通道，确需输入时再协调桌面。 | [catalog.mjs](../../mcp/catalog.mjs) |
| `C-056` | 原生控件操作 | 对支持的按钮、编辑框和滚动条发送相应窗口消息。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-057` | 控件动作模式 | 按控件支持的模式执行调用、切换、选择、展开和滚动。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-058` | 后台派发 | 为指定窗口派发受支持的鼠标或字符消息。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-059` | 控件调用后的恢复 | 控件自行改变前台或指针位置时，按工作模式恢复。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-060` | 前台输入借用 | 协调焦点和指针，结束后按约定交还前台。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-061` | 工作窗口记忆 | 记录当前任务的目标窗口，在回执中说明实际投递目标。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-062` | 用户输入协调 | 需要独占输入期间跟踪用户操作，完成后及时交还控制。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-063` | 安全时机 | 检测持续按键、输入法组词与全屏状态，超过等待上限时返回原因。 | [desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs) |
| `C-064` | 平滑指针移动 | 按连续轨迹移动指针，移动期间允许取消。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-065` | 像素定位 | 将多屏像素中心映射到系统输入坐标并核对目标。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-066` | 组合键编码 | 支持修饰键、功能键、常用编辑键和键盘布局相关字符。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-067` | 按键序列 | 逐步核对目标和取消状态，失败后停止其余按键。 | [server.mjs](../../mcp/server.mjs) |
| `C-068` | Unicode 输入 | 分块发送文本，执行期间检查焦点并在适用时回读结果。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-069` | 主输入区域 | 按焦点模式查找窗口中的主编辑控件或文档区域。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-070` | 窗口位移修正 | 提供有效观察令牌时修正窗口移动造成的坐标偏移。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-071` | 剪贴板暂存 | 仅备份可安全恢复的字符串格式，跳过不适合延迟渲染的格式。 | [windows-clipboard.cs](../../scripts/windows-clipboard.cs) |
| `C-072` | 剪贴板恢复 | 临时粘贴后默认恢复剪贴板，可为当前操作明确关闭恢复。 | [server.mjs](../../mcp/server.mjs) |
| `C-073` | 应用解析 | 支持可执行文件、快捷方式、系统注册应用和已安装应用标识。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-074` | 后台桌面 | 按窗口将操作分派到当前会话的前台或后台桌面。 | [background-desktop.mjs](../../mcp/background-desktop.mjs) |
| `C-075` | 后台应用生命周期 | 通过协调文件管理后台桌面进程，使应用可在服务重启后继续运行。 | [server.mjs](../../mcp/server.mjs) |
| `C-076` | 窗口身份 | 结合窗口句柄和进程核对标题目标，避免同名窗口切换导致误操作。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-077` | 并发桌面输入 | 对共享物理输入协调排队与拒绝，允许独立观察任务继续。 | [desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs) |

## 浏览器工作区与网页交互

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-078` | 独立组件开关 | 桌面与浏览器可分别启停，工具目录随有效组件调整。 | [catalog.mjs](../../mcp/catalog.mjs) |
| `C-079` | 网页路由 | 网页任务可优先使用浏览器，显式桌面目标仍走桌面通道。 | [settings.mjs](../../mcp/settings.mjs) |
| `C-080` | 调试协议连接 | 支持本地管道及 WebSocket 形式的 Chromium 调试连接。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-081` | 浏览器进程管道 | 专用浏览器可通过继承管道通信，无需监听调试端口。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-082` | 持久配置共享 | 复用持久浏览器进程时按连接和工作区隔离可见标签。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-083` | 浏览器发现 | 按配置、系统默认关联和已安装程序查找可用浏览器。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-084` | 可见性控制 | 支持可见和无头运行，允许在后台建立标签页。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-085` | 具名工作区 | 不同名称的工作区独立跟踪标签页，按配置限制并发数和空闲时间。 | [browser-workspaces.mjs](../../mcp/browser-workspaces.mjs) |
| `C-086` | 外部调试端点 | 可使用已明确配置的 WebSocket 地址或 HTTP 调试端点。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-087` | 标签与元素路由 | 按连接及工作区解析标签、网页元素和地址栏标识，拒绝失效目标。 | [catalog.mjs](../../mcp/catalog.mjs) |
| `C-088` | 网页辅助功能树 | 输出可操作的网页大纲，对受保护的输入内容脱敏。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-089` | 网页变化 | 比较动作前后的大纲，返回新增、删除、变动或无变化状态。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-090` | 嵌套页面 | 汇总页面框架及嵌套文档的可访问元素，保留交互所属上下文。 | [browser-frames.mjs](../../mcp/browser-frames.mjs) |
| `C-091` | 网页稳定与调度 | 同一目标的动作有序执行，按页面加载、请求和文档变化等待稳定。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-092` | 标签生命周期 | 支持页面导航、激活、关闭和对话框处理，报告页面不可用状态。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-093` | 表单控件 | 处理文本、日期、选项等控件，按网页事件机制提交值变化。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-094` | 视口截图 | 后台标签页截图无需切换桌面焦点，并发截图受配额控制。 | [browser-workspaces.mjs](../../mcp/browser-workspaces.mjs) |
| `C-095` | 本地文件导航 | 解析实际文件位置，依据允许目录和授权结果决定能否访问。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-096` | 文件上传 | 处理网页文件选择请求，按允许目录和授权结果校验文件。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-097` | 下载归属 | 关联下载事件与发起任务，报告进度和可用的结果路径。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-098` | 持久登录 | 仅在明确开启后使用持久配置，按浏览器区分数据目录。 | [browser-signin-policy.mjs](../../mcp/browser-signin-policy.mjs) |
| `C-099` | 站点范围 | 按允许的域名以及精确或子域匹配方式选择登录范围。 | [browser-signin-policy.mjs](../../mcp/browser-signin-policy.mjs) |
| `C-100` | 域名边界 | 按公共后缀和私有后缀规则确定可注册域名边界。 | [public-suffix-list.mjs](../../mcp/public-suffix-list.mjs) |
| `C-101` | 登录数据管理 | 列出本地登录数据，清理前核对目录状态及一次性确认。 | [browser-signin-store.mjs](../../mcp/browser-signin-store.mjs) |
| `C-102` | 已有浏览器接入 | 按设置发现并连接用户允许接入的浏览器窗口。 | [browser.mjs](../../mcp/browser.mjs) |
| `C-103` | 浏览器扩展 | 通过扩展管理标签页及限定的调试操作。 | [sw.js](../../extension/sw.js) |
| `C-104` | 原生消息通信 | 在浏览器扩展和本地服务之间传递经校验的消息。 | [browser-host.cs](../../extension-host/browser-host.cs) |
| `C-105` | 标签访问许可 | 现有个人标签按标签和站点确认，处理过期、撤销及导航变化。 | [tab-access.js](../../extension/tab-access.js) |
| `C-106` | 工作状态标记 | 展示由任务管理的浏览器标签组和操作状态。 | [task-tab-groups.js](../../extension/task-tab-groups.js) |
| `C-107` | 扩展下载记录 | 按任务跟踪触发的下载，仅提供必要的名称、状态和进度。 | [task-downloads.js](../../extension/task-downloads.js) |
| `C-108` | 浏览器资料分享 | 由用户审阅选中的书签、历史记录等资料，再交给当前请求。 | [library-requests.js](../../extension/library-requests.js) |
| `C-109` | Firefox 通道 | 通过 WebDriver BiDi 执行支持的页面观察和交互。 | [browser-bidi.mjs](../../mcp/browser-bidi.mjs) |
| `C-110` | WSL 浏览器 | 识别本地 Linux 与 Windows 浏览器通道并转换所需路径。 | [browser-wsl.mjs](../../mcp/browser-wsl.mjs) |
| `C-111` | 浏览器检测 | 检查自定义浏览器的引擎和启动能力，给出可操作的诊断。 | [browser-check.mjs](../../mcp/browser-check.mjs) |

## 批量操作、工作流与经验学习

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-112` | 批量动作 | 执行前校验整组步骤和时间预算，按目标顺序执行并报告失败位置。 | [server.mjs](../../mcp/server.mjs) |
| `C-113` | 断言工作流 | 保存、查看和运行包含窗口或网页断言的本地工作流。 | [test-cases.mjs](../../mcp/test-cases.mjs) |
| `C-114` | 参数化工作流 | 记录网页步骤和参数占位符，校验版本、步骤限制与内容摘要。 | [test-cases.mjs](../../mcp/test-cases.mjs) |
| `C-115` | 示范录制 | 在指定标签页记录示范，敏感输入使用待填参数表示。 | [workflow-recorder.mjs](../../mcp/workflow-recorder.mjs) |
| `C-116` | 扩展录制 | 独立确认录制许可，显示录制标识，录制期间限制冲突操作。 | [sw.js](../../extension/sw.js) |
| `C-117` | 工作流草稿 | 草稿可列出、确认保存或丢弃，仅保存后可用于回放。 | [workflow-recorder.mjs](../../mcp/workflow-recorder.mjs) |
| `C-118` | 录制文件导入 | 解析开发者工具导出的录制文件，检查步骤并清理输入值。 | [devtools-importer.mjs](../../mcp/devtools-importer.mjs) |
| `C-119` | 短期参数引用 | 本地导入内容和回放参数可通过限时、一次性引用传递。 | [workflow-refs.mjs](../../mcp/workflow-refs.mjs) |
| `C-120` | 工作流命令行 | 在本地准备录制导入和工作流所需的参数。 | [workflow-local.mjs](../../scripts/workflow-local.mjs) |
| `C-121` | 工作流回放 | 检查启用状态、内容摘要及页面目标。运行时 `values` 与 `valuesRef` 互斥。 | [test-cases.mjs](../../mcp/test-cases.mjs) |
| `C-122` | 回放结果 | 成功更新最近成功时间，发生目标漂移时标记需要复验。 | [test-cases.mjs](../../mcp/test-cases.mjs) |
| `C-123` | 工作流与笔记管理 | 按当前版本修改、启停或删除记录，发生并发冲突时提示重新读取。 | [experience-learner.mjs](../../mcp/experience-learner.mjs) |
| `C-124` | 经验笔记 | 保存时指定目标应用或站点，删除时仅提供笔记标识。 | [experience.mjs](../../mcp/experience.mjs) |
| `C-125` | 观察时召回 | 观察目标时附带适用的已启用工作流和笔记，同一会话轮次去重。 | [server.mjs](../../mcp/server.mjs) |
| `C-126` | 近期动作 | 按连接和工作区隔离短期内存记录，过期后不再返回。 | [scoped-state.mjs](../../mcp/scoped-state.mjs) |
| `C-127` | 经验反馈 | 根据已展示笔记对应的任务结果更新统计，连续失败达到阈值后停用。 | [experience.mjs](../../mcp/experience.mjs) |
| `C-128` | 自动学习 | 仅在自动模式下按设定频率复盘脱敏轨迹，提炼经验建议。 | [experience-learner.mjs](../../mcp/experience-learner.mjs) |
| `C-129` | 经验索引 | 合并同时发起的同源扫描，限制读取并发，源文件读取失败时避免发布残缺索引。 | [learned-index.mjs](../../mcp/learned-index.mjs) |
| `C-130` | 经验查询 | 通过提示和资源按任务意图返回少量线索，展示前核对源记录和当前能力。 | [learned-index.mjs](../../mcp/learned-index.mjs) |

## 本地视觉识别

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-131` | 本地视觉进程 | 按需启动视觉识别进程，处理取消、等待和空闲回收。 | [visual-controls.mjs](../../mcp/visual-controls.mjs) |
| `C-132` | 图标检测 | 用本地检测模型定位候选图标并返回边界。 | [visual-controls.py](../../scripts/visual-controls.py) |
| `C-133` | 系统图标识别 | 将候选区域与本机系统字体图形模板匹配。 | [vision_glyphs.py](../../scripts/vision_glyphs.py) |
| `C-134` | 图标描述 | 按需为候选图标生成简短文字描述。 | [visual-controls.py](../../scripts/visual-controls.py) |
| `C-135` | 多通道观察 | 联合控件树、OCR 与视觉候选，支持自动回退或显式启用。 | [visual-controls.mjs](../../mcp/visual-controls.mjs) |
| `C-136` | 视觉目标复核 | 使用视觉标识操作前复核目标图像，画面变化时要求重新观察。 | [visual-controls.mjs](../../mcp/visual-controls.mjs) |
| `C-137` | 模型准备 | 支持预先准备模型文件，加载时核对文件摘要。 | [visual-controls.py](../../scripts/visual-controls.py) |
| `C-138` | 视觉环境自检 | 检查 Python 运行时、依赖和模型缓存，给出缺失项。 | [vision-check.mjs](../../mcp/vision-check.mjs) |

## 跨平台调用、接管与审批

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-149` | WSL 桌面互操作 | 从 WSL 启动 Windows 桌面后端，转换进程参数与文件路径。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `C-150` | 接管进程 | 按需启动本地接管进程并通过独立通道维护状态。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-151` | 停止快捷键 | 响应物理 Esc 或用户配置的停止键，及时中止操作。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-152` | 多实例急停 | 同一用户会话中的实例共享停止状态，阻止后续未恢复的输入。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-153` | 急停冷却 | 报告停止原因和冷却状态，按策略确定何时允许继续。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-154` | 任务恢复 | 记录任务停止状态，支持按轮次恢复或由用户明确恢复。 | [stop-ledger.mjs](../../mcp/stop-ledger.mjs) |
| `C-155` | 角落急停 | 桌面输入期间检测指针在指定区域停留的时间。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-156` | 取消与清理 | 中途取消或后端退出时清理本次操作持有的输入状态。 | [server.mjs](../../mcp/server.mjs) |
| `C-157` | 多屏接管提示 | 显示当前受控屏幕的边框，并响应显示器或缩放变化。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-158` | 接管横幅 | 按配置展示状态、提示文字和停止按键，结束后延时隐藏。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-159` | 指针反馈 | 显示指针和点击提示，退出时恢复光标状态。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-160` | 提示预览 | 支持分别预览接管提示和进度浮窗。 | [takeover.mjs](../../mcp/takeover.mjs) |
| `C-161` | 进度浮窗 | 支持锁定、点击穿透、调整位置和尺寸并保存布局。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `C-162` | 任务摘要 | 在摘要模式下用脱敏步骤生成进度信息，保留可用的本地回退。 | [progress-summary.mjs](../../mcp/progress-summary.mjs) |
| `C-163` | 多语言提示 | 按所选语言展示接管提示、动作标签和审批说明。 | [overlay-strings.mjs](../../mcp/overlay-strings.mjs) |
| `C-164` | 窗口权限检查 | 确认目标窗口权限符合当前操作条件，权限不足时拒绝执行。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-165` | 受保护窗口 | 识别应受保护的控制进程和审批窗口，避免误操作。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `C-166` | 网页地址策略 | 检查目标地址和协议，拒绝不允许的导航。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-167` | 本机服务隔离 | 阻止浏览器访问受保护的本地控制与审批服务。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-168` | 应用参数限制 | 按应用类别和配置判断能否携带启动参数。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-169` | 精确审批 | 按实际操作分类并将授权绑定到所确认的参数。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-170` | 授权范围 | 按当前策略和明确允许的范围判断是否需要用户确认。 | [policy.mjs](../../mcp/policy.mjs) |
| `C-171` | 任务活动记录 | 按任务汇总脱敏动作和进度，处理并行会话及空闲归还。 | [activity.mjs](../../mcp/activity.mjs) |

## 协议、配置与分发

| 编号 | 功能 | 验收要点 | 实现入口 |
| --- | --- | --- | --- |
| `C-172` | MCP 连接 | 支持标准输入输出与本地 HTTP，初始化时协商协议版本。 | [protocol.mjs](../../mcp/protocol.mjs) |
| `C-173` | 消息分帧 | 解析逐行 JSON 和 Content-Length 消息，处理拆分与连续帧。 | [protocol.mjs](../../mcp/protocol.mjs) |
| `C-174` | 工具行为注解 | 每个工具声明只读、破坏性、幂等性和外部交互四项提示。 | [catalog.mjs](../../mcp/catalog.mjs) |
| `C-175` | 工具预设 | 完整模式提供 26 项，精简模式提供 12 项，按需模式先提供管理工具，自定义模式按选项加载。 | [catalog.mjs](../../mcp/catalog.mjs) |
| `C-176` | 会话能力 | 会话按全局许可启停桌面或浏览器，并裁剪不可用的工具及参数。 | [session-tools.mjs](../../mcp/session-tools.mjs) |
| `C-177` | 文档资源 | 通过 MCP 资源读取随包提供的使用文档。 | [server.mjs](../../mcp/server.mjs) |
| `C-178` | 后端生命周期 | 需要桌面功能时启动后端，核对就绪消息并按序处理工作请求。 | [server.mjs](../../mcp/server.mjs) |
| `C-179` | 运行时选择 | 支持 Windows PowerShell 和 PowerShell 7，允许指定解释器。 | [config.mjs](../../mcp/config.mjs) |
| `C-180` | 本机组件装载 | 加载打包的本机组件前检查对应清单及文件完整性。 | [native-loader.ps1](../../scripts/native-loader.ps1) |
| `C-181` | 本机编译缓存 | 需要时在受控缓存目录构建并复用本机组件。 | [native-loader.ps1](../../scripts/native-loader.ps1) |
| `C-182` | 数据目录 | 统一解析配置、控制文件和业务数据的位置，支持显式指定数据根。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `C-183` | 配置重载 | 合并短时间内的多次修改，及时执行收紧后的浏览器登录策略。 | [config.mjs](../../mcp/config.mjs) |
| `C-184` | 配置修复 | 校验设置类型、取值范围和工具名，记录可修复的无效项。 | [settings.mjs](../../mcp/settings.mjs) |
| `C-185` | 本地管理服务 | 校验本地请求的目标、来源和访问许可。 | [management-ui.mjs](../../mcp/management-ui.mjs) |
| `C-186` | 排障信息 | 导出运行环境、配置摘要和脱敏的最近调用记录。 | [diagnostics.mjs](../../mcp/diagnostics.mjs) |
| `C-187` | 扩展存储检查 | 检查浏览器扩展的安装目录和本地存储状态。 | [check-extension-storage.ps1](../../scripts/check-extension-storage.ps1) |
| `C-188` | 图形设置 | 使用本地设置页面编辑和校验选项，支持保存和重置。 | [management-ui.mjs](../../mcp/management-ui.mjs) |
| `C-189` | 更新管理 | 按配置检查版本并由用户控制安装，处理离线及受管场景。 | [npm-update.mjs](../../mcp/npm-update.mjs) |
| `C-190` | 构建与发布检查 | 验证构建产物、分发文件范围及包内必需资源。 | [check-build.mjs](../../scripts/check-build.mjs) |
| `C-191` | 许可清单 | 随分发包提供项目许可和第三方组件许可说明。 | [THIRD_PARTY.md](../../THIRD_PARTY.md) |

## 设置

设置键可用于 `WCU_SETTINGS_JSON`。下面列出 45 个可保存的设置和 2 个预览命令。无配置启动的桌面工作方式见 `C-054`。完整配置包含策略、隐私、并发和模型等 92 个持久化路径，具体字段与默认值见[接口契约](tools/interface-contract.json)。

| 编号 | 设置键 | 配置路径或用途 | 取值与默认值 |
| --- | --- | --- | --- |
| `CFG-001` | `computerUseEnabled` | `computerUseEnabled` | 布尔值，默认 `true` |
| `CFG-003` | `chatDefault` | `session.defaultEnabled` | on / off，默认 `"on"` |
| `CFG-005` | `visualControlsEnabled` | `vision.enabled` | 布尔值，默认 `false` |
| `CFG-006` | `visualFallbackMode` | `vision.fallbackMode` | auto / explicit，默认 `"auto"` |
| `CFG-007` | `visualPython` | `vision.python` | 文本，最多 1024 个字符，默认 `""` |
| `CFG-008` | `desktopTarget` | `desktopTarget` | quiet / fast，默认 `"quiet"` |
| `CFG-013` | `browserEnabled` | `browser.enabled` | 布尔值，默认 `true` |
| `CFG-014` | `browserFirst` | `browser.first` | 布尔值，默认 `true` |
| `CFG-015` | `browserVisible` | `browser.visible` | 布尔值，默认 `true` |
| `CFG-016` | `browserApp` | `browser.app` | default / edge / chrome / firefox / custom，默认 `"default"` |
| `CFG-017` | `browserPath` | `browser.path` | 文本，最多 1024 个字符，默认 `""` |
| `CFG-018` | `browserSignIn` | `browser.signIn` | 布尔值，默认 `false` |
| `CFG-019` | `browserSignInMode` | `browser.signInMode` | all / allowlist，默认 `"all"` |
| `CFG-020` | `browserSignInMatch` | `browser.signInMatch` | subdomains / exact，默认 `"subdomains"` |
| `CFG-021` | `browserSignInSites` | `browser.signInSites` | 最多 64 个域名，每个不超过 253 个字符，默认 `[]` |
| `CFG-022` | `browserAttachUser` | `browser.attachUser` | 布尔值，默认 `false` |
| `CFG-023` | `browserAttachApp` | `browser.attachApp` | default / chrome / edge，默认 `"default"` |
| `CFG-024` | `browserExtension` | `browser.extension` | 布尔值，默认 `true` |
| `CFG-026` | `taskListMode` | `taskListMode` | plan / auto，默认 `"auto"` |
| `CFG-027` | `progressOverlayEnabled` | `overlay.progressEnabled` | 布尔值，默认 `true` |
| `CFG-028` | `progressOverlayMode` | `overlay.progressMode` | source / summary，默认 `"source"` |
| `CFG-029` | `progressOverlayOpacity` | `overlay.progressOpacity` | 20–100，默认 `60` |
| `CFG-030` | `progressOverlayWidth` | `overlay.progressWidth` | 240–1600，默认 `360` |
| `CFG-031` | `progressOverlayHeight` | `overlay.progressHeight` | 160–1600，默认 `240` |
| `CFG-032` | `progressOverlayPosition` | `overlay.progressPosition` | top-right / top-left / bottom-right / bottom-left / custom，默认 `"top-right"` |
| `CFG-033` | `progressOverlayX` | `overlay.progressX` | -32768–32767，默认 `80` |
| `CFG-034` | `progressOverlayY` | `overlay.progressY` | -32768–32767，默认 `80` |
| `CFG-035` | `progressOverlayLocked` | `overlay.progressLocked` | 布尔值，默认 `true` |
| `CFG-036` | `progressLockShortcut` | `overlay.progressLockShortcut` | 快捷键，默认 `""` |
| `CFG-037` | `progressPreviewToken` | 进度浮窗预览命令 | 0–9007199254740991，默认 `0` |
| `CFG-038` | `mode` | `tools.mode` | lite / full / lazy，默认 `"full"` |
| `CFG-039` | `toolPreset` | `tools.preset` | auto / full / lite / lazy / custom，默认 `"auto"` |
| `CFG-040` | `enabledTools` | `tools.enabledTools` | 工具短名称列表，默认启用全部 26 项 |
| `CFG-041` | `indicatorEnabled` | `indicator.enabled` | 布尔值，默认 `true` |
| `CFG-042` | `cursorIndicatorEnabled` | `indicator.cursorEnabled` | 布尔值，默认 `true` |
| `CFG-043` | `remoteIndicatorVisible` | `indicator.remoteVisible` | 布尔值，默认 `true` |
| `CFG-044` | `indicatorStopHint` | `indicator.stopHint` | 布尔值，默认 `true` |
| `CFG-045` | `indicatorText` | `indicator.text` | 文本，最多 120 个字符，默认 `"Computer Use MCP 正在使用你的电脑"` |
| `CFG-046` | `indicatorPosition` | `indicator.position` | top / bottom，默认 `"top"` |
| `CFG-047` | `indicatorIdleMs` | `indicator.idleMs` | 200–3000，默认 `800` |
| `CFG-048` | `stopShortcut` | `control.stopShortcut` | 快捷键，默认 `""` |
| `CFG-049` | `updateCheck` | `update.check` | 布尔值，默认 `true` |
| `CFG-050` | `autoUpdate` | `update.auto` | 布尔值，默认 `false` |
| `CFG-051` | `learningMode` | `learning.mode` | off / explicit / auto，默认 `"explicit"` |
| `CFG-052` | `learningFrequency` | `learning.frequency` | daily / weekly / tasks20，默认 `"weekly"` |
| `CFG-055` | `previewToken` | 接管横幅预览命令 | 0–9007199254740991，默认 `0` |
| `CFG-056` | `browserSignInIsolation` | `browser.signInIsolation` | isolated / shared，默认 `"isolated"` |

## 并发配置

20 项工具支持可选的 `browserSession` 参数，用于选择当前连接中的工作区。名称以英文字母或数字开头，后面允许字母、数字、点、下划线和短横线，总长 1–64 个字符。默认工作区配置为空时可省略名称。不同目标允许并行，操作同一网页目标时按序执行，物理输入和剪贴板按共享资源协调。

| 环境变量 | 配置路径 | 取值与默认值 |
| --- | --- | --- |
| `WCU_BROWSER_SESSION` | `concurrency.defaultBrowserSession` | 工作区名，最多 64 个字符，默认 `""` |
| `WCU_MAX_BROWSER_SESSIONS` | `concurrency.maxBrowserSessions` | 1–32，默认 `8` |
| `WCU_MAX_TABS_PER_SESSION` | `concurrency.maxTabsPerSession` | 1–32，默认 `8` |
| `WCU_MAX_TOTAL_TABS` | `concurrency.maxTotalTabs` | 1–128，默认 `32` |
| `WCU_MAX_BROWSER_PROCESSES` | `concurrency.maxBrowserProcesses` | 1–16，默认 `4` |
| `WCU_MAX_INFLIGHT_BROWSER` | `concurrency.maxInFlightBrowserCalls` | 1–64，默认 `16` |
| `WCU_MAX_CONCURRENT_SCREENSHOTS` | `concurrency.maxConcurrentScreenshots` | 1–8，默认 `4` |
| `WCU_BROWSER_SESSION_IDLE_MS` | `concurrency.browserSessionIdleMs` | 60000–7200000，默认 `600000` |
| `WCU_NAMED_BROWSER_VISIBILITY` | `concurrency.namedBrowserVisibility` | headless / inherit，默认 `"headless"` |
| `WCU_CONCURRENT_SIGNIN_POLICY` | `concurrency.signInPolicy` | share_tabs / ephemeral_context，默认 `"share_tabs"` |
| `WCU_DESKTOP_CONTENTION` | `concurrency.desktopContentionMode` | smart_queue / fail_fast，默认 `"smart_queue"` |
| `WCU_DESKTOP_QUEUE_TIMEOUT_MS` | `concurrency.desktopQueueTimeoutMs` | 0–60000，默认 `15000` |
| `WCU_DESKTOP_MAX_WAITERS` | `concurrency.desktopMaxWaiters` | 0–32，默认 `8` |
| `WCU_ARM_ESC_FOR_BROWSER` | `failsafe.armEscForBrowser` | 布尔值，默认 `false` |
| `WCU_BROKER_MODE` | `concurrency.brokerMode` | auto / off，默认 `"auto"` |

## 环境变量

下表列出 81 个有固定编号的启动、运行和测试变量。内部事件、状态文件和测试开关由对应组件管理。上表中的 15 个并发变量单独验收。接口检查只记录变量名和映射，使用临时数据目录运行。

| 编号 | 变量 | 用途 | 相关实现 |
| --- | --- | --- | --- |
| `ENV-001` | `WCU_DATA_DIR` | 设定配置、工作流和经验笔记使用的数据根目录。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-002` | `HF_ENDPOINT` | 指定本地视觉模型准备时使用的下载端点。 | [vision-check.mjs](../../mcp/vision-check.mjs) |
| `ENV-003` | `HF_HUB_DISABLE_IMPLICIT_TOKEN` | 视觉工作进程默认关闭隐式凭据读取。 | [visual-controls.mjs](../../mcp/visual-controls.mjs) |
| `ENV-004` | `WINDOWS_CU_POWERSHELL` | 选择 Windows PowerShell 或 PowerShell 7 可执行文件。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-005` | `WCU_TOOL_MODE` | 选择 full、lite 或 lazy 工具模式。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-006` | `WCU_ENABLED_TOOLS` | 以 JSON 数组传入启用的工具短名称。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-007` | `WCU_COMPUTER_USE_ENABLED` | 启停桌面组件。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-008` | `WCU_BROWSER_ENABLED` | 启停浏览器组件。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-009` | `WCU_WORK_MODE` | 指定 quiet、fast 或 direct 桌面工作方式。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-010` | `WCU_IMAGE_MODE` | 选择内联图片或文件交付方式。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-011` | `WCU_SETTINGS_JSON` | 用 JSON 对象提供本次启动的设置。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-012` | `WCU_CONFIG_FILE` | 指定配置文件，命令行显式路径优先。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-013` | `WCU_STATE_FILE` | 指定运行时状态文件。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-014` | `WCU_ACTIVITY_FILE` | 指定操作进度与活动状态文件。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-015` | `WCU_LAYOUT_FILE` | 指定进度浮窗布局保存位置。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-016` | `WCU_LOCALE` | 选择接管提示、审批和操作文案的语言。 | [policy.mjs](../../mcp/policy.mjs) |
| `ENV-017` | `WCU_ADAPTER_NOTICES` | 传递启动期配置修复与诊断提示。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-018` | `WCU_ALLOW_LAUNCH_ARGUMENTS` | 控制是否允许应用启动参数。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-019` | `WCU_ALLOWED_LAUNCH_PROGRAMS` | 提供允许启动的程序列表，多个值用竖线分隔。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-020` | `WCU_ALLOWED_FILE_ROOTS` | 限定浏览器可读取的本地文件根目录。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-021` | `WCU_ALLOWED_UPLOAD_ROOTS` | 限定浏览器可上传文件的根目录。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-022` | `WCU_APPROVAL_SECRET` | 供本地审批流程内部校验使用，不在日志展示值。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-023` | `WCU_APPROVAL_LEDGER` | 指定本地审批记录文件。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-024` | `WCU_HOST_PID` | 标识需要保护的控制进程。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-025` | `WCU_HOST_EXECUTABLE` | 指定应受保护的控制程序路径。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-026` | `WCU_HOST_PORTS` | 传递需要隔离的本机服务端口。 | [policy.mjs](../../mcp/policy.mjs) |
| `ENV-027` | `WCU_HOST_PORT_FILE` | 指定本机服务端口登记文件。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-033` | `WCU_BACKGROUND_DESKTOP` | 标识后台桌面工作进程。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-034` | `WCU_BACKGROUND_FILE` | 指定后台桌面进程的协调文件。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-035` | `WCU_CANCEL_EVENT` | 传递本次操作的取消事件。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-036` | `WCU_READY_EVENT` | 传递后端就绪事件。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-037` | `WCU_INPUT_MARKER` | 为程序生成的输入附加识别标记。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-038` | `WCU_INPUT_RECOVERY_FILE` | 指定异常退出时恢复输入状态的记录文件。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-039` | `WCU_BACKEND_READY_TIMEOUT_MS` | 设置后端就绪等待上限，单位毫秒。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-040` | `WCU_BACKEND_TRACE` | 记录后端各阶段的耗时。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `ENV-041` | `WCU_DISABLE_PRECOMPILED` | 开发调试时使用本机编译、通信和急停脚本入口。 | [native-loader.ps1](../../scripts/native-loader.ps1) |
| `ENV-042` | `WCU_BATCH_BUDGET_MS` | 设置一组批量操作的总时间预算，单位毫秒。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-043` | `WCU_FAILSAFE` | 控制桌面输入的角落急停功能。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-044` | `WCU_FAILSAFE_CORNER` | 指定急停区域的屏幕坐标。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `ENV-045` | `WCU_FAILSAFE_RADIUS` | 指定急停区域半径，单位像素。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `ENV-046` | `WCU_FAILSAFE_HOLD_MS` | 指定急停触发所需停留时间，单位毫秒。 | [windows-uia.ps1](../../scripts/windows-uia.ps1) |
| `ENV-047` | `WCU_BROWSER_LANE` | 选择浏览器通道，off 表示关闭此通道。 | [browser.mjs](../../mcp/browser.mjs) |
| `ENV-048` | `WCU_BROWSER_APP` | 选择默认、指定或自定义浏览器。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-049` | `WCU_BROWSER_EXE` | 设置自定义浏览器可执行文件。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-050` | `WCU_BROWSER_PATH` | 设置备用浏览器程序路径。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-051` | `WCU_BROWSER_HEADLESS` | 控制专用浏览器是否以无头模式运行。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-052` | `WCU_BROWSER_PROFILE` | 指定专用浏览器的配置目录。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-053` | `WCU_BROWSER_DOWNLOADS` | 指定专用浏览器的下载目录。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-054` | `WCU_BROWSER_CDP_URL` | 提供已配置的 Chromium 调试地址。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-055` | `WCU_BROWSER_BIDI_URL` | 提供已配置的 Firefox BiDi 地址。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-056` | `WCU_BROWSER_SIGNIN` | 控制是否使用持久登录数据。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-057` | `WCU_BROWSER_SIGNIN_MODE` | 选择全部站点或允许列表模式。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-058` | `WCU_BROWSER_SIGNIN_MATCH` | 选择精确域名或允许子域名的匹配方式。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-059` | `WCU_BROWSER_SIGNIN_SITES` | 设置允许持久登录的站点列表。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-060` | `WCU_BROWSER_ATTACH_USER` | 控制是否允许发现已有个人浏览器。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-061` | `WCU_BROWSER_ATTACH_APP` | 选择允许连接的已有浏览器类型。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-062` | `WCU_BROWSER_ATTACH_TIMEOUT_MS` | 限定连接已有浏览器的等待时间，单位毫秒。 | [browser.mjs](../../mcp/browser.mjs) |
| `ENV-063` | `WCU_USER_TABS_FILE` | 指定个人浏览器标签归属记录文件。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-064` | `WCU_BROWSER_EXTENSION_PIPE` | 指定浏览器扩展的本地通信管道。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-065` | `WCU_BROWSER_EXTENSION_SECRET_FILE` | 指定扩展通信的本地凭据文件。 | [browser-extension-install.mjs](../../mcp/browser-extension-install.mjs) |
| `ENV-066` | `WCU_BROWSER_EXTENSION_STATE_FILE` | 指定扩展连接状态文件。 | [browser-extension-install.mjs](../../mcp/browser-extension-install.mjs) |
| `ENV-067` | `WCU_BROWSER_EXTENSION_SEEN_FILE` | 指定扩展最近一次可用的记录文件。 | [browser-extension-install.mjs](../../mcp/browser-extension-install.mjs) |
| `ENV-068` | `WCU_BROWSER_EXTENSION_SETUP` | 控制浏览器扩展的本机注册流程。 | [browser-extension-install.mjs](../../mcp/browser-extension-install.mjs) |
| `ENV-069` | `WCU_BROWSER_HOST_PROBE` | 供原生消息通信组件进行本地自检。 | [browser-extension-install.mjs](../../mcp/browser-extension-install.mjs) |
| `ENV-070` | `WCU_WIN_LOCALAPPDATA` | 在 WSL 中指定 Windows 本地应用数据目录。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-071` | `WCU_TEST_CASE_DIR` | 指定本地工作流和录制草稿目录。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-072` | `WCU_EXPERIENCE_DIR` | 指定经验笔记与复盘记录目录。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-073` | `WCU_LEARNED_INDEX_FILE` | 指定工作流和笔记共用的召回索引文件。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-074` | `WCU_LEARNING_MODE` | 选择关闭、明确请求时学习或自动学习。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-075` | `WCU_SESSION_TRACE_TTL_MS` | 设置近期动作内存记录的过期时间，单位毫秒。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-076` | `WCU_VISION_PYTHON` | 指定本地视觉识别使用的 Python。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-077` | `WCU_VISION_MODELS` | 指定已准备的本地视觉模型目录。 | [data-paths.mjs](../../mcp/data-paths.mjs) |
| `ENV-078` | `WCU_VISION_DEVICE` | 选择自动、CPU 或 CUDA 推理设备。 | [visual-controls.mjs](../../mcp/visual-controls.mjs) |
| `ENV-079` | `WCU_VISION_FALLBACK_MODE` | 选择自动回退或显式调用视觉识别。 | [config.mjs](../../mcp/config.mjs) |
| `ENV-087` | `WCU_TEST_BACKEND_IDLE_MS` | 测试中缩短桌面后端的空闲回收时间。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-088` | `WCU_TEST_NO_TAKEOVER` | 离线测试中阻止启动接管提示。 | [approval.mjs](../../mcp/approval.mjs) |
| `ENV-089` | `WCU_TEST_STOP_GROUP` | 隔离并行测试的停止信号组。 | [windows-takeover.cs](../../scripts/windows-takeover.cs) |
| `ENV-090` | `WCU_TEST_WINDOW_X` | 指定浏览器测试窗口的初始横坐标。 | [browser.mjs](../../mcp/browser.mjs) |
| `ENV-091` | `WCU_TEST_HELD_LIMIT_MS` | 测试持续按键时的等待上限。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-092` | `WCU_TEST_FULLSCREEN_LIMIT_MS` | 测试全屏场景中的等待上限。 | [server.mjs](../../mcp/server.mjs) |
| `ENV-094` | `WCU_BROWSER_SIGNIN_ISOLATION` | 选择独立或共享的持久登录配置。 | [config.mjs](../../mcp/config.mjs) |

## 如何验证

在项目根目录运行 `npm run test:parity`。检查器读取固定的[接口契约](tools/interface-contract.json)，通过本地 stdio 查询工具目录、详细说明和按需加载结果，并核对设置、变量绑定和实现入口。12 项行为检查涵盖工作区隔离、同目标排队、截图配额及请求参数组合。所有检查使用临时数据和内存任务，不操作桌面或浏览器。功能行为仍需对应的回归测试和实机验证。

运行 `npm run test:parity:negatives` 可验证检查器会拒绝不兼容的改动。调整接口时，请分别审阅契约、清单及实现。检查命令不会改写契约。
