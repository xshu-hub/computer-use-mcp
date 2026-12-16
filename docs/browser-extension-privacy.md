# 浏览器连接扩展隐私说明 / Browser Connector Privacy Notice

本说明适用于 **Computer Use MCP 浏览器连接扩展**（英文名 **Computer Use MCP Browser Connector**）`0.1.3` 版本。安装、更新与连接排查见[浏览器选择与排障](browser-setup.md)。

[English](#english)

## 简体中文

### 连接与标签页授权

浏览器连接扩展通过 Windows 当前账户注册的本机消息主机 `com.wcu.computer_use`，将受支持的 Chromium 浏览器连接至本地 Computer Use MCP 服务。工具栏菜单会显示控制开关与连接状态；启用后，服务或浏览器重启时可自动重新连接。

- **已有标签页需逐页授权**：首次授权已有标签页前，请切换到该标签页并在扩展菜单中核对站点来源，再点击「允许操作此标签页」。授权仅针对当前标签页和当前来源（`http:` / `https:`，不包含浏览器扩展商店页）。待确认请求 5 分钟后过期。
- **自动撤销条件**：跨来源导航、关闭标签页、点击停止、暂停控制或断开连接后，原授权立即失效。
- **任务新建标签页**：服务为任务新建的标签页无需弹出已有标签页授权提示。
- **示范录制单独授权**：浏览器工作流录制需要单独点击「允许示范录制此标签页」，仅记录步骤而不授予普通自动控制权，且跨来源或结束录制时自动撤销。
- **排除范围与账号权限**：扩展不在无痕/隐私窗口运行（`incognito: not_allowed`）。操作已登录网站时，动作使用该标签页当前登录账号的权限。

### 处理的数据

- **标签页发现**：扩展向本地服务报告浏览器类型、扩展版本和随机生成的配置标识。在允许读取页面内容之前，服务即可看到符合条件的标签页标题与地址；发现阶段会自动移除地址中的用户名、密码、查询字符串和片段，但标题和路径本身仍可能包含敏感信息。
- **页面操作**：服务发送操作与参数后，扩展通过浏览器调试接口（`debugger`）及内置页面操作脚本返回结果，可能包含地址、页面文本、控件结构、表单内容、截图、导航和交互详情。结构化读取会过滤密码、验证码、银行卡等受保护字段，但无法遮盖页面其他区域或截图中的全部隐私内容。转发的网络请求通知仅含请求 ID 与资源类型，不包含请求正文、Cookie 和认证头。
- **工作流录制**：单独授权后，示范录制会生成包含路由、选择器和动作类型的本地草稿，用户输入的值以参数或人工步骤代替。保存或分享草稿前，请务必核对控件名称、选择器和地址。
- **文件上传与下载**：上传文件必须由用户在浏览器文件选择器中手动选取，扩展拒绝按本地路径无人值守选文件。对受支持的下载，服务可能收到建议文件名、字节数和传输状态；最终保存位置由浏览器决定，实际文件名可能不同。
- **浏览器本地存储**：扩展存储仅保存控制开关、随机配置标识及更新/重载状态，不独立归档页面正文或截图。本地 MCP 服务会按配置另行保存连接状态、诊断信息、任务输出和工作流文件。

### 可选搜索与分享

书签（`bookmarks`）、历史记录（`history`）、最近关闭的页面（`sessions`）、常用网站（`topSites`）和下载记录（`downloads`）各自使用独立的可选浏览器权限，侧边栏和右键菜单入口也可分别控制。

- **用户自行搜索**：用户在扩展内发起的搜索完全留在本地浏览器中；下载搜索可在本机显示完整路径并在文件管理器中定位。
- **客户端请求搜索**：当客户端发起搜索请求（限定单一来源与 2–160 字符关键词）时，请先在扩展审查页本地核对来源、关键词与匹配项，再决定拒绝或勾选最多 10 项分享（单次预览上限 50 项）。网页结果仅含审查过的标题与站点/路径，移除凭据、查询字符串和片段，并将疑似令牌或长标识符路径收敛到站点来源；下载结果仅分享显示文件名与状态。待处理请求 3 分钟后过期，或在领取结果、停止、暂停、断开连接后立即清除。打开搜索结果不会自动授予页面控制权。

### 数据去向与用户控制

- **数据流向**：扩展通过本机消息与本地 Computer Use MCP 服务通信。MCP 客户端可在对话中保存返回结果，并将其发送给客户端配置的模型提供方；若用户启用了可选复核/摘要功能，也可能调用所配置的模型。任务期间提交给网站的内容会发送至对应网站。客户端与模型提供方的数据保留策略由各自设置决定。扩展不包含任何开发者统计、广告或数据售卖服务。
- **随时中断与停用**：点击扩展菜单中的「停止」或浏览器调试提示栏中的「取消」可中断本轮操作（已提交的动作可能仍已生效）。关闭「允许电脑操控控制这个浏览器」可在重启后保持暂停。也可在 Computer Use MCP 中关闭 `browser.extension`、运行 `computer-use-mcp browser extension uninstall` 卸载本机主机注册，或在浏览器扩展管理页移除扩展（移除会清除扩展自身存储）。已有任务输出、保存的工作流、客户端对话记录和模型提供方副本需分别清理。
- **隔离与反馈脱敏**：同一 Windows 账户下的其他程序可能访问本地资源。如需将个人标签页、已登录会话与自动化任务隔离，请使用独立浏览器配置。反馈问题前，请先从诊断文件中清除私密页面内容、账号信息、本地路径和敏感截图。

---

## English

This notice applies to **Computer Use MCP Browser Connector** version `0.1.3`. See [browser setup](browser-setup.md) for installation, updates, and troubleshooting.

### Connection and tab access

Browser Connector connects a supported Chromium browser on Windows to the local Computer Use MCP service through the per-user native messaging host `com.wcu.computer_use`. The toolbar menu shows the control switch and connection status. When enabled, the extension can reconnect automatically after a browser or service restart.

- **Existing tabs require per-tab consent.** Switch to the tab, verify the site origin shown in the popup, and choose **Allow this tab**. Grants apply only to that tab and its current `http:` / `https:` origin (browser extension stores are excluded). Pending requests expire after 5 minutes.
- **Automatic revocation.** Navigating to another origin, closing the tab, choosing **Stop**, pausing control, or disconnecting clears the grant.
- **Task-created tabs.** Tabs opened by the service for a task can be used without the existing-tab prompt.
- **Separate recording consent.** Workflow demonstration recording requires separate approval (**Allow demo recording on this tab**), never implies normal automated control, and is revoked on off-origin navigation or when recording stops.
- **Exclusions and account permissions.** Incognito windows are excluded (`incognito: not_allowed`). Actions on signed-in websites use that account's existing permissions.

### Information processed

- **Discovery.** The extension reports the browser type, connector version, and a random profile ID to the local service. It can list titles and URLs of eligible tabs before page-content access is approved; embedded credentials, URL queries, and fragments are stripped, though titles and paths may still be sensitive.
- **Page operations.** The service sends an operation and its arguments; the extension uses the browser `debugger` API and packaged page scripts to return URLs, page text, controls, form values, screenshots, navigation, and interaction results. Redacting protected fields (passwords, OTPs, payment card fields) does not mask private data elsewhere on the page or in screenshots. Forwarded network notifications include only request IDs and resource types, omitting request bodies, cookies, and authentication headers.
- **Workflow recording.** A separately authorized demonstration produces a local draft containing routes, selectors, and action types; typed values are replaced by parameters or manual steps. Review recorded names, selectors, and addresses before saving or sharing a draft.
- **Files.** Uploads must be selected manually in the browser's file picker; unattended local path selection is refused. For supported downloads, the service may receive a suggested filename, byte count, and transfer status; the browser controls the destination and final filename.
- **Browser storage.** Extension storage holds only the control switch, random profile ID, and update/reload state; it does not keep a separate archive of page text or screenshots. The local MCP service separately stores connection state, diagnostics, task outputs, and workflow files according to your configuration.

### Optional search and sharing

Bookmarks, history, recently closed tabs (`sessions`), top sites (`topSites`), and downloads each use an optional permission. Searches you initiate stay inside the browser (local download search can display full paths and reveal files locally). The side panel and right-click menu entry are optional.

When a client requests a search (one source and a 2–160 character query), inspect the source, query, and matches locally in the extension review page, then decline or share up to 10 selected items (up to 50 previewed). Shared web items keep only the reviewed title and origin/path without credentials, queries, or fragments (token- or ID-like paths are reduced to the site origin). Shared download items include only the displayed filename and status. Pending requests expire after 3 minutes or are discarded upon collection, stop, pause, or disconnect. Opening a result does not grant page control.

### Data destinations and user controls

Native messaging delivers commands and results only to the local Computer Use MCP service. An MCP client may store results in your conversation and transmit them to its configured model provider; optional review or summary features may also call a configured model. Data submitted to websites during a task goes to those websites. Retention by clients and model providers is governed by their respective settings. The extension contains no developer analytics, advertising, or data-sale services.

Choose **Stop** in the toolbar menu or **Cancel** in the browser debugging banner to interrupt the current round (previously submitted actions may remain effective). Turn off **Let Computer Use control this browser** to stay paused across restarts. You can also disable `browser.extension` in Computer Use MCP, run `computer-use-mcp browser extension uninstall`, or remove the extension in your browser. Removing the extension clears its browser-local settings; manage task outputs, saved workflows, transcripts, and provider copies separately.

Other software running under the same Windows account may access local resources. Prefer a dedicated browser profile when personal tabs and signed-in sessions should remain isolated, and redact private content, account details, local paths, and sensitive screenshots before sharing diagnostics.
