# Computer Use MCP 架构与技术说明

本文档基于当前代码库整理 Computer Use MCP 的总体架构、关键调用路径、并发与隔离权衡、多传输协议行为、桌面与浏览器执行边界、批量工作流与自主学习机制，以及权限、热更新、安装与运维能力，并提供对应代码入口与离线可复验方法。

相关文档：
- 产品总览与快速接入：[README.md](../../README.md)
- 内部能力清单：[parity-matrix.md](./parity-matrix.md)
- 跨模块接口与协议契约：[contracts-m2.md](../impl/contracts-m2.md)
- 配置说明与数据目录：[computer-use-settings.md](../computer-use-settings.md)
- 浏览器选择与排障：[browser-setup.md](../browser-setup.md)
- 浏览器并发与性能实测：[browser-performance.md](../impl/browser-performance.md)
- 验证记录与门禁台账：[verification.md](../impl/verification.md) · [verification-m2m3.md](../impl/verification-m2m3.md)
- 回归审查指南：[docs/review/README.md](../review/README.md)

---

## 1. 架构总览与技术栈

Computer Use MCP 是独立运行的 Windows 桌面与浏览器自动化 MCP 服务，采用 **Node.js ≥ 22 原生 ESM（`.mjs`）** 编写。默认 `stdio` 与旧版回环 HTTP 入口的静态依赖图仅包含 Node 内置模块与随包 ESM，零必装第三方运行时依赖，兼容 `ELECTRON_RUN_AS_NODE=1`。

- **原生桌面层**：Windows PowerShell 5.1（兼容 PowerShell 7 桥接 OCR）+ 4 个预编译 .NET Framework 4 原生程序集（`wcu-native-netfx.dll`、`wcu-ocr-netfx.dll`、`wcu-clipboard-netfx.dll`、`wcu-takeover-netfx.dll`），覆盖 UI Automation、截屏、WinRT OCR、安全剪贴板、低级输入钩子与覆盖层显示。
- **浏览器执行层**：内置零依赖原生 Chromium CDP 客户端、随包 MV3 扩展（`Browser Connector`）与 C#/Node Native Messaging 宿主、实验性 Firefox WebDriver BiDi 适配器，以及 WSL2 / WSLg 互操作路径。
- **本地视觉层**：可选按需拉起的串行 Python 视觉解析器（`LocalVisualParser`），纯推理运行在桌面锁外。
- **可选现代协议适配**：`@modelcontextprotocol/server@2.5.0` 声明在 `optionalDependencies`，仅在显式启用 `--protocol=modern` 时动态 `import()`。

```mermaid
flowchart TD
  Client["MCP 客户端 (stdio / Streamable HTTP)"] --> Transport["传输与协议层 (protocol.mjs / mcp-stdio-modern.mjs / mcp-http*.mjs)"]
  CliUi["CLI 与本机回环 UI (cli.mjs / management-ui.mjs)"] --> Mgmt["统一管理服务 (management-service.mjs / control-channel.mjs)"]
  Transport --> App["应用运行时与目录 (app-runtime.mjs / server.mjs / catalog.mjs)"]
  App --> Policy["策略分类与审批链 (policy.mjs / approval.mjs)"]
  Policy --> Router{"域路由与工作区解析"}
  Router -->|"桌面与活动 / 共享域"| Broker["本机 Broker 或直连适配器 (broker.mjs / broker-client.mjs)"]
  Router -->|"前端本地工作流与经验"| LocalStore["工作流 / 经验 / 索引 (test-cases.mjs / experience.mjs / learned-index.mjs)"]
  Broker --> Desktop["桌面仲裁与原生后端 (desktop-arbiter.mjs / stop-ledger.mjs / windows-uia.ps1)"]
  Broker --> Browser["Browser 域 (browser-broker-domain.mjs / browser.mjs / browser-bidi.mjs / extension)"]
  Broker --> Vision["Vision 域 (vision-broker-domain.mjs / visual-controls.mjs)"]
  Broker --> Overlay["唯一接管与进度浮窗 (takeover.mjs / windows-takeover.cs)"]
  Mgmt --> Broker
  Mgmt --> LocalStore
```

---

## 2. 关键路径剖析

### 2.1 冷启动与工具发现路径

- **进程入口统一**：`computer-use-mcp` / `wcu-mcp` 指向 [mcp/cli.mjs](../../mcp/cli.mjs)，经 [mcp/entrypoint.mjs](../../mcp/entrypoint.mjs) 解析符号链接与参数路由。进入 MCP 服务模式时直接同进程加载 [mcp/server.mjs](../../mcp/server.mjs)，不额外派生子进程。
- **零重资源冷启**：`initialize`、`tools/list`、`tools(describe)`、`resources/list` 与 `resources/read` 仅读取静态声明（[mcp/catalog.mjs](../../mcp/catalog.mjs)、[mcp/workflow-schema.mjs](../../mcp/workflow-schema.mjs)）与随包文档，不启动 PowerShell 桌面 Worker、不拉起浏览器、不连接 Broker、不加载视觉模型。
- **首次域调用懒附着**：仅在首个需要桌面、浏览器、视觉或活动域的实际工具调用到达时，才触发 Broker 选主/连接或直连域初始化。

### 2.2 桌面工具执行路径

1. **传输解包与作用域绑定**：认证后构造服务端 `RequestContext`（含 `principal`、`connectionId`、`browserSession`、单调时钟 `deadlineMonoMs`、`AbortSignal`、`configRevision`、`stopGeneration`）。
2. **参数校验与策略审批**：按 [mcp/catalog.mjs](../../mcp/catalog.mjs) 校验参数并剥离内部展示参数；经 [mcp/policy.mjs](../../mcp/policy.mjs) 分类与 [mcp/approval.mjs](../../mcp/approval.mjs) 完成白名单、硬拒绝或交互确认，签发单次 HMAC-SHA256 授权。
3. **急停检查与桌面仲裁**：非发现类调用核对 `StopBus` / `StopLedger`；经 [mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs) 按 `smart_queue` 或 `fail_fast` 取得 Windows 桌面租约，涉及真输入时在租约外等待安全时机（`waitForSafeMoment`），获锁后复验 `writeGeneration` 与目标窗口身份。
4. **原生派发与结果投影**：在固定执行线程内由 [scripts/windows-uia.ps1](../../scripts/windows-uia.ps1) 与 4 个预编译 DLL 完成观察或动作；返回前按 [mcp/observation-budget.mjs](../../mcp/observation-budget.mjs) 做预算压缩/差分、按前端 `imageMode` 投影图像，并向 `activity` 域与内存轨迹环写入脱敏记录。

### 2.3 浏览器工具执行路径

1. **目标解析与工作区校验**：按 `browserTab`、浏览器元素 ID（`t…:<idx>` / `t…:address`）或伪元素（`new-tab`、`agent:new-tab`、`b…:new-tab`、`b…:connect`、`b…:library-*`）路由至 Browser 域，并核对当前 `Scope` 是否拥有目标引用。
2. **审批与锁内 TOCTOU 复验**：涉及本地文件、上传、个人已有标签、连接确认、录制或高风险工作流回放时，审批前采集 `BrowserApprovalTarget` 指纹，批准后与物理标签租约内再次复验 URL、origin、文档版本与文件身份。
3. **目标排队与协议执行**：经 [mcp/browser-target-queue.mjs](../../mcp/browser-target-queue.mjs) 按物理标签串行排队、受在途调用与并发截图配额约束；经专用 Chromium CDP、个人 CDP、MV3 扩展管道、Firefox BiDi 或 WSLg 本地 `BrowserLane` 执行并返回 `pageChange` 与可选截图。

### 2.4 本地管理与控制路径

- CLI 与本机回环 UI（[mcp/management-ui.mjs](../../mcp/management-ui.mjs)）统一调用 [mcp/management-service.mjs](../../mcp/management-service.mjs)（`actor.principal` 必须为本机 `local-user:<identityKey>`，MCP Bearer 令牌无管理权限）。
- 针对运行中实例的命令（`session`、`stop`、`resume`、`approve`、`overlay preview`、`diagnostics.recent`、`http.revoke`）通过 [mcp/control-channel.mjs](../../mcp/control-channel.mjs) 经同用户命名管道或私有 Unix socket 与实例私有令牌通信。

---

## 3. 工具目录、动态加载与跨客户端 Schema

### 3.1 工具预设与动态目录

所有公开工具名称统一为 `windows_computer_use_<短名>`，权威定义位于 [mcp/catalog.mjs](../../mcp/catalog.mjs)。

| 预设（`tools.preset` / `WCU_TOOL_MODE`） | 启动公布数量 | 行为说明 |
| --- | ---: | --- |
| `full`（默认，`auto` 解析为 `full`） | **26** | 启动即公布全部可用工具。 |
| `lite` | **12** | 公布精简常用集合：`list_windows`、`find`、`click`、`scroll`、`type_text`、`keypress`、`ocr`、`screenshot`、`wait_for`、`launch_app`、`batch`、`tools`。 |
| `lazy` | **1** | 仅公布 `tools` 管理入口；调用方按需 `describe` / `enable` / `disable` / `reset` 业务工具，目录变化时推送 `notifications/tools/list_changed`。 |
| `custom` | 按清单 | 按 `tools.enabledTools` 或 `WCU_ENABLED_TOOLS`（短名 JSON 数组）加载。 |

动态目录受全局组件开关（`computerUseEnabled`、`browser.enabled`）与配置白名单共同约束，运行期 `tools(enable)` 不能突破组件或配置天花板。`tools(describe)` 仅返回声明式 Schema，不启动任何后端。

### 3.2 26 个全量工具与通道归属

- **仅桌面通道（3 项）**：`ocr`、`move_window`、`launch_app`。
- **双通道与工作区路由（20 项支持顶层可选 `browserSession`）**：`snapshot`、`accessibility_tree`、`list_windows`、`find`、`element_info`、`click`、`double_click`、`move`、`drag`、`scroll`、`type_text`、`keypress`、`focus`、`invoke`、`set_value`、`activate_window`、`screenshot`、`wait_for`、`close_window`、`batch`。
- **通用与管理（3 项不接受 `browserSession`）**：`health`（双通道健康）、`wait`（Node 可取消纯延时，不占桌面锁）、`tools`（动态目录管理）。

其中 `element_info`、`focus`、`invoke` 通过浏览器元素 ID 自动路由网页通道，不声明 `browserTab` 参数；`browserTab: "desktop"` 明确指向 Windows 桌面且不得混用网页元素 ID。

### 3.3 Schema 约束、条件投影与静态资源

- **跨客户端安全形状**：所有 `inputSchema` 顶层均为闭合对象（`additionalProperties: false`），零顶层 `oneOf` / `anyOf` / `allOf` / `not`；条件必填在执行器统一校验。每项工具均附带 4 项布尔注解（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）。
- **按能力动态裁剪**：
  - `pruneToolSchemaForComponents` 在关闭桌面或浏览器时自动裁剪对应专属参数（关闭浏览器时移除 `browserTab` 与 `browserSession`，纯浏览器下 `wait_for.condition` 仅保留 `element` / `text`）。
  - `vision.enabled=true` 时为 `snapshot`、`accessibility_tree`、`find` 注入 `visualRegion`，仅为 `snapshot` 注入 `vision`。
  - `taskListMode` 默认 `auto`；显式设为 `plan` 时为除 `health`、`tools` 外的 24 项工具注入可选展示字段 `plan`、`task`。
  - `learning.mode=off` 时从 `batch` 移除 `experience` 分支。
- **兼容模式 `--schema-compat=relaxed`**：仅投影 `tools/list` 输出（省略零参工具的空 `properties` 与 `batch.steps[].arguments` / 工作流键值映射的 `additionalProperties: true`），用于适配旧版 OpenAPI 转换器；服务端严格输入校验与 `tools.describe` 保持原契约。
- **内置 MCP 资源与提示**：
  - 6 份内置 Wiki 资源：`computer-use-mcp://wiki/{home,architecture,windows-platform,app-technology-matrix,mcp-tools,safety}`，逐一映射到随包 `docs/wiki/*.md`。
  - 经验与工作流召回入口：Prompt `learned-recall` 与 Resource `wcu://learned-recall`（[mcp/learned-index.mjs](../../mcp/learned-index.mjs)）。

---

## 4. 不同传输行为与协议适配

服务支持 4 种传输模式，均收敛到同一 [mcp/app-runtime.mjs](../../mcp/app-runtime.mjs) 会话工厂与工具执行器，确保目录、权限、审批、活动帧与域路由一致。

| 传输模式 | 入口与模块 | 协议版本 | 会话与主体归属 | 反向能力与重连语义 |
| --- | --- | --- | --- | --- |
| `stdio-legacy`（默认） | `computer-use-mcp` / `node mcp/server.mjs` · [mcp/protocol.mjs](../../mcp/protocol.mjs) | `2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25` | 单连接对应单一服务端 `connectionId`，主体 `local-user:<identityKey>` | 同时兼容 NDJSON 与 `Content-Length` 帧（上限 16 MiB）；按 `(typeof id, id)` 拒绝重复 in-flight ID；支持 `elicitation/create` 与关联请求的 `sampling/createMessage`。 |
| `stdio-modern` | `--protocol=modern` · [mcp/mcp-stdio-modern.mjs](../../mcp/mcp-stdio-modern.mjs) | `2026-07-28`（动态加载 `@modelcontextprotocol/server@2.5.0`） | 同上，由 SDK 管理连接生命周期与订阅 | 使用 SDK `serveStdio` 与多轮请求状态；`createModernSampling` 挂起原执行而非重派已完成动作，避免重复副作用。 |
| `http-legacy` | `serve --http --protocol=legacy` · [mcp/mcp-http.mjs](../../mcp/mcp-http.mjs)、[mcp/mcp-http-legacy.mjs](../../mcp/mcp-http-legacy.mjs) | `2025-03-26`、`2025-06-18`、`2025-11-25`（不含 `2024-11-05`） | Bearer 配对认证映射 `http-client:<clientId>`；`initialize` 建立随机 `Mcp-Session-Id` 并绑定主体 | 仅服务 `/mcp`，POST 要求 `Accept` 同时含 `application/json` 与 `text/event-stream`（缺则 406）；未知/跨主体会话统一 404，`DELETE` 返回 204，15 分钟空闲回收；SSE 支持 `Last-Event-ID` 有限重放（逐事件 256 条与 60s 双上限，过期返回 410，永不重派工具）；活跃会话 SSE 支持反向 Sampling。 |
| `http-modern` | `serve --http --protocol=modern` · [mcp/mcp-http-modern.mjs](../../mcp/mcp-http-modern.mjs) | `2026-07-28`（动态加载 `@modelcontextprotocol/server@2.5.0`） | 按已认证 `http-client:<clientId>` 复用最多一个活跃应用会话（15 分钟空闲或撤销结束） | 不下发旧版 `Mcp-Session-Id`，带旧会话头返回 400，`DELETE` 返回 405；单条请求流断开仅中止该请求及其关联反向请求，不误杀同主体的其他并发请求。 |

**HTTP 安全边界与配对生命周期**：
- 仅允许绑定回环地址 `127.0.0.1` 或 `::1`；严格校验 `Host` 与真实监听端口一致，拒绝代理转发头（`x-forwarded-*`、`forwarded`、`x-real-ip`）与跨站 `Origin` / `Sec-Fetch-Site`。
- 配对凭据经 `http pair --name <label> [--out <private-file>]` 签发，仅在 `<controlRoot>/http-pairings.json`（私有权限与文件锁保护）中存储完整 Bearer 的 SHA-256 摘要，认证采用恒时比对；缺失或损坏账本一律 fail-closed。
- `http revoke <clientId>` 原子提交撤销时间，经本机控制通道通知存活 HTTP 监听器关闭该主体的全部 SSE 与会话，同时向 Broker 发送 `revokePrincipal` 回收其全部域资源；监听器与 Broker 另以 ≤1s 周期复读账本作为通知丢失兜底。

---

## 5. 并行隔离与调度权衡

并发设计的核心权衡是：**网页操作按物理目标最大化并行，Windows 交互桌面在同一用户会话内严格串行且可中断恢复**。接口定义见 [contracts-m2.md](../impl/contracts-m2.md)。

### 5.1 单连接工作区隔离（`browserSession`）

- **解析优先级**：工具参数 `browserSession` > `params._meta["computer-use-mcp/browserSession"]` > `WCU_BROWSER_SESSION` / `concurrency.defaultBrowserSession` > 默认工作区（`null` / `default`）。
- **命名与隔离**：允许 1–64 位 ASCII（首字符字母或数字，其余可含 `.`、`_`、`-`），区分大小写；磁盘工作区目录以 `workspace-<sha256(connectionId + \0 + name)>` 哈希映射，规避 NTFS 大小写与保留名冲突。
- **引用边界**：同连接内跨工作区使用有效标签/元素引用返回 `BROWSER_SESSION_MISMATCH`（错误文本不回显真实工作区名）；跨连接、跨主体或已回收引用统一按 `BROWSER_TAB_NOT_FOUND` / `BROWSER_ELEMENT_STALE` 处理。
- **整工作区释放**：`close_window` 在参数校验前检查显式原始键（剥离允许的 `plan`/`task` 后）若**恰好仅为** `browserSession`，即路由为关闭该具名工作区、取消排队与录制并回收标签/上下文与配额；对 `default` 返回 `INVALID_ARGUMENTS`，不存在则返回 `BROWSER_SESSION_NOT_FOUND`。

### 5.2 本机 Windows Broker 与直连模式权衡

| 维度 | `concurrency.brokerMode: "auto"`（默认） | `concurrency.brokerMode: "off"` |
| --- | --- | --- |
| 适用场景 | 多 stdio 进程、HTTP 多会话、Windows/WSL2 混合并发 | 单进程隔离运行、离线直连排障 |
| 选主与传输 | 通过与 [scripts/win-ipc-bridge.ps1](../../scripts/win-ipc-bridge.ps1) 共用 C# 源码的 `wcu-ipc-netfx.exe` 解析 Windows 令牌三元组 `{windowsSid, logonSessionId, sessionId}` 的 `identityKey`，以 Named Mutex `Local\WCU-Broker-v1-<key>` 与 Job 监督唯一选主，发布 `\\.\pipe\wcu-broker-v1-<key>`（UTF-8 NDJSON，单帧上限 36 MiB） | 进程内实例化同一套域 Handler（`createLocalDomainAdapter`），仍走 Windows 原生互斥锁与 `StopLedger` |
| 认证与配置一致 | 一次性 5s 挑战 nonce + HMAC-SHA256 `transportProof`（密钥 `<controlRoot>/broker/frontend.key`）；管理角色额外校验本代 `management.token`；启动与重连核对共享配置指纹，显式冲突报 `WCU_BROKER_CONFIG_CONFLICT` | 读取本进程已提交配置快照，通过同一 `subscribeConfig` 推送热收紧门禁 |
| 共享资源收益 | 多前端共享单一 MV3 扩展管道、单个人 CDP 连接、严格 FIFO 桌面队列、唯一 `ProgressFrame` 与每后端一台串行视觉解析器 | 跨进程无法共享单一 MV3 扩展监听端与个人 CDP 进程内状态 |
| WSL2 降级规则 | 优先经 Windows 桥连接现任或新启 Windows Broker；仅当确认无现任且 Windows 缺可用 Node ≥22 时允许有限降级为本地直连并在 `health.configNotices` 提示；ACL/验签/冲突/损坏一律阻断降级 | 直接使用本进程直连适配器 |

Broker 采用 2s 心跳、连续 3 次缺失（≤6s）按死亡回收该前端票据与临时上下文；全部前端离开且无保留隐藏桌面/待清资源后，经过 120s 空闲退出。

### 5.3 浏览器并发调度与配额

- **物理标签队列**：[mcp/browser-target-queue.mjs](../../mcp/browser-target-queue.mjs) 以 `(controller, controllerGeneration, targetId)` 建队。不同标签页并行读写与交互，同标签操作 FIFO 串行；`batch` 与工作流回放独占标签直至清理结束；单独的 `wait_for` 在每次轮询采样后释放队列，允许同页其他请求推进条件。
- **配额体系**（均位于 `config.concurrency.*`，详见 [computer-use-settings.md](../computer-use-settings.md)）：
  - 默认值：`maxBrowserSessions=8`、`maxTabsPerSession=8`、`maxTotalTabs=32`、`maxBrowserProcesses=4`、`maxInFlightBrowserCalls=16`、`maxConcurrentScreenshots=4`、`browserSessionIdleMs=600000`、`namedBrowserVisibility="headless"`。
  - 超限分别返回 `BROWSER_SESSION_LIMIT_REACHED`、`BROWSER_TAB_LIMIT_REACHED` 或 `BROWSER_BUSY`。
  - 具名临时浏览器进程槽（[mcp/browser-profile-lock.mjs](../../mcp/browser-profile-lock.mjs)）按 PID 命名空间、PID、启动时间与代次登记，先写 `intent` 再升级 `running`，回收时校验真实进程退出身份（含崩溃遗留的 `intent` 槽位回收）。
- **捕获锁序**：统一按 **标签队列 → 截图槽 → 同窗 reveal 锁** 获取并逆序释放；等待截图槽时不持有窗口锁，普通 reveal 禁止反向申请截图槽或桌面租约。

### 5.4 Windows 桌面单实例仲裁、让路与崩溃恢复

- **两级原生锁序**：
  1. 桌面事务租约 `Local\WCU-Desktop-Lease-v1-<SID>`（由 [mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs) 与 [scripts/windows-takeover.cs](../../scripts/windows-takeover.cs) 协调主桌面、隐藏桌面与触及桌面的浏览器原生段）。
  2. 原生输入互斥体 `Local\WCU-Input-v1-<SID>`（**仅由实际执行键鼠/焦点的固定 Windows 线程取得与释放**，协调器与 Node 不代持）。
- **浏览器与桌面跨边界防死锁**：已知同时需要桌面与标签时，先等标签可用通知再按 **桌面租约 → 标签队列** 尝试入场；桌面持有者对标签只允许非阻塞试取，失败先释放桌面；浏览器批量持有标签独占时对桌面仅允许非阻塞试锁，失败即按部分结果返回，绝不重发已派发步骤。
- **争用受理策略**：
  - `smart_queue`（默认）：普通只读可按 `desktopQueueTimeoutMs=15000`、`desktopMaxWaiters=8` 有界排队；写入可排在只读之后，但在途或已排队写入存在时新写立即报 `COMPUTER_USE_BUSY`；`batch` 允许等待进行中的普通只读收尾后进入独占。
  - `fail_fast`：普通桌面争用零等待直接报 `COMPUTER_USE_BUSY`。
  - **非阻塞发现与纯延时**：混合 `list_windows` 与 `health` 仅在桌面立即可用时采样，桌面忙时立刻返回浏览器视图并标记 `desktopSkipped: "busy"` / `desktopBusy: true`（不阻塞前端）；MCP `wait` 使用可取消 Node 定时器，完全不占桌面锁。
- **`writeGeneration` 复验与 `quiet` 用户让路**：
  - 每次桌面写操作在产生副作用前持久推进 `writeGeneration`；排队后获锁的写入必须复验 `writeGeneration` 与窗口/元素身份，已变更则拒绝并要求重观察。
  - `quiet` 模式下 `waitForSafeMoment`（按键持有 ≤10s `WCU_USER_INPUT_HELD`、IME 组词 ≤5s、全屏 ≤20s `WCU_USER_FULLSCREEN`）在租约外执行，获锁后快检 `_wcuCheckUserInput`，未就绪或后台尝试返回 `WCU_NEEDS_INPUT` 时释放租约回到锁外等待并重验升级。
- **崩溃清扫与剪贴板恢复**：
  - 桌面 Worker 纳入带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Windows Job；输入日志按 `<workerPid>-<workerStartTime>-<generation>.json` 分片先落盘后按键。
  - 剪贴板粘贴恢复记录使用 Windows DPAPI `CurrentUser` 并绑定 `Entropy(id, sequence)` 与 4 项所有权证据（`sequence`/`ownerPid`/`owner`/`marker`），防止强杀恢复覆盖用户新复制内容。
  - 新租约获锁或 Broker 就绪（`recoverBeforeReady`，遇瞬时占用在 3s 窗口内重试 `COMPUTER_USE_CLIPBOARD_CLEANUP_PENDING`）先确认旧 Worker 退出并执行清扫，首个后续桌面写优先消费待报告中断并返回 `COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED`。

### 5.5 活动帧聚合与唯一 `ProgressFrame`

[mcp/activity.mjs](../../mcp/activity.mjs) 仅产出脱敏操作标签（最多 8 步、每步 ≤120 字符、可选 `source`/`summary` 展示文本 ≤512 字符，强制按 URL 结构剥离 `userinfo`/`query`/`fragment`）。Broker 侧 `activity` 域按 `(connectionId, turnId)` 接受严格递增 `seq`，以本机单调时钟计算新鲜度（30s 空闲结束、20s 终态保留），排序为 **持桌面租约的活动帧 > 最近收到的活动帧 > 最近终态**，写入唯一原生 `ProgressFrame` 浮窗，互不覆盖。

---

## 6. 浏览器与桌面执行边界

### 6.1 Windows 桌面观察、图像与 OCR

- **UIA 引擎（[scripts/windows-uia.ps1](../../scripts/windows-uia.ps1)）**：注册 Client-Side Provider、`CacheRequest` 批读、6000 条/5 分钟元素缓存（`uia:rt:` / `uia:hwnd:...:pid:...:rt:`）与即时点位复验；支持 `control`/`content`/`raw` 三视图、`summary`/`compact`/`full` 三档详细度、Chromium/Gecko 懒预热、透明布局面板 +16 层深度豁免、Per-Monitor V2 DPI 与 DWM 阴影剥离。
- **三段窗口截屏链**：
  1. Checked `screen-region`（允许窗口自有菜单与弹窗，前后复验前景与 Z 序）；
  2. `PrintWindow(PW_RENDERFULLCONTENT=2)`（DPI 校准 + 采样网格全暗检测）；
  3. 兜底 `screen-region`（显式标记 `occludedPossible: true`）。
  可通过 `privacy.windowCapture` 切换 `no-occluded-fallback` 或 `print-window-only`；图像回传支持 `imageMode: "inline"`（默认 base64 PNG）与 `"file"`（落盘 PNG 路径 + 读取提示）。
- **WinRT 离线 OCR（`wcu-ocr-netfx.dll`）**：BCP-47 语言标签匹配、CJK `JoinWords` 无空格拼接、小字自动放大重识（汇报 `ocrScale`）、`query` 跨词检索、`resolveControl` 反查 UIA 控件、`find` 稀疏结果自动 `ocrFallback`，以及 PowerShell 7 下的 PS 5.1 子进程 OCR 桥接。
- **观察预算与增量差分（[mcp/observation-budget.mjs](../../mcp/observation-budget.mjs)）**：按 `maxBytes` 渐进裁减（树：`summary` → `keepActionable` → `cutTree` → `fileOnly`；OCR：去词框 → 去全文 → 裁行 → 落盘），`lazy` 预设默认 64 KiB 预算；`treeDeltaBase` 按作用域维护 6 组基线（变动超 40% 回退全量）；UIA 看门狗超时退休卡死 Worker 并由替换 Worker 自动补拍诊断截图。

### 6.2 Windows 桌面输入、工作方式与隐藏桌面

- **工作方式与双起点**：无配置文件且未显式指定模式时默认 `direct`；存在配置文件时默认 `quiet`；另支持前台保持的 `fast`（`desktopTarget` / `WCU_WORK_MODE`）。
- **后台与前台输入**：`quiet` 优先走无焦点 Win32 消息（`BM_CLICK`、`EM_REPLACESEL`、双轴滚动）与 7 种 UIA Pattern（`Invoke-Guarded` 保护性借还）；需真输入时经 `WcuInputHold` 暂存并回放用户输入、平滑指针轨迹 `GlideCursor`、虚拟屏像素中心映射、`Assert-PointOnTarget`（`POINT_COVERED`）、最多 20 组连续和弦 `thenKeys`、64 事件分块 Unicode 及私有 STA 延迟渲染剪贴板粘贴（`wcu-clipboard-netfx.dll`，跳过 27 种不安全格式并写 Win11 隐私排除格式）。显式 32 位十六进制 `observationToken` 提供 5 分钟窗口平移补偿。
- **隐藏桌面（[mcp/background-desktop.mjs](../../mcp/background-desktop.mjs)、[scripts/background-desktop.ps1](../../scripts/background-desktop.ps1)）**：同会话 `CreateDesktop` + 随关闭清理 JobObject + 双 PowerShell Worker 按 HWND 路由，支持 `launch_app(desktop: "background")` 与跨重启 `WCU_BACKGROUND_FILE` 所有权协调。

### 6.3 Browser Lane：专用 Chromium、个人连接、MV3 扩展与 Firefox BiDi

| 通道 | 实现入口 | 隔离与边界 |
| --- | --- | --- |
| 专用 Chromium CDP | [mcp/browser.mjs](../../mcp/browser.mjs)、[mcp/browser-pipe.mjs](../../mcp/browser-pipe.mjs)、[mcp/browser-frames.mjs](../../mcp/browser-frames.mjs) | 零依赖 WebSocket（`ws`/`wss`/`ws+pipe`）与 FD 3/4 私有管道；默认无登录隔离临时态，具名工作区独立 CDP `BrowserContext`；AX 扁平大纲、敏感字段并发检查（上限 32 并发，失败即遮蔽）、跨站 OOPIF/Shadow DOM 路由、CSS 视口坐标与 `cssScale`、受控下载暂存原子落盘、本地文件与上传路径复验。 |
| 专用持久登录 | [mcp/browser-signin-store.mjs](../../mcp/browser-signin-store.mjs)、[mcp/browser-signin-policy.mjs](../../mcp/browser-signin-policy.mjs)、[mcp/public-suffix-list.mjs](../../mcp/public-suffix-list.mjs) | `browser.signIn` 默认关闭；`allowlist` 借外置 MPL-2.0 PSL 归一最多 64 个 HTTPS 域，支持 `subdomains`/`exact` 匹配与 `isolated`（默认每站独立 profile）/ `shared`（显式跨域 SSO）；具名工作区按 `concurrency.signInPolicy` 选 `share_tabs`（共享 profile、隔离标签与下载）或 `ephemeral_context`（独立临时上下文）。 |
| MV3 扩展 `Browser Connector` | [mcp/browser-extension.mjs](../../mcp/browser-extension.mjs)、[mcp/browser-extension-install.mjs](../../mcp/browser-extension-install.mjs)、[extension/](../../extension/manifest.json)、[extension-host/](../../extension-host/host.mjs) | 默认开启自动准备本机宿主 `com.wcu.computer_use`（解压开发 ID 固定为 `egojadnfbihmhoigbhnplgicggnjpkde`，要求版本 ≥ `0.1.3` 且 `tabPolicy: 2`）；双向 HMAC-SHA256 认证（域 `wcu-browser-v1`）；静态 `chrome.debugger` 与 `globalThis.wcuPageOperations` 白名单，按 `tabId+origin` 授权、青色 `MCP` 任务标签组、60s 闲时 detach、10s 用户停止锁、浏览器库预览单次取回（`b…:library-*`）。 |
| 个人浏览器远程调试 CDP | [mcp/browser.mjs](../../mcp/browser.mjs) | `browser.attachUser` 默认关闭；开启后只读发现调试端口，`b…:connect` 合并同端点握手并走显式确认；既有个人标签按 `(workspace, tab, origin)` 隔离授权，不跨工作区隐式共享。 |
| Firefox WebDriver BiDi（实验） | [mcp/browser-bidi.mjs](../../mcp/browser-bidi.mjs)、[mcp/browser-bidi-dom.mjs](../../mcp/browser-bidi-dom.mjs) | 需显式选 `browser.app=firefox` 或 `browser.bidiUrl`；自动启动仅无头模式；Gecko ≥ 128 验证后开启多标签并发与 `browser.createUserContext` 临时隔离，不支持或外部端点受限时自动降级串行并报告 `perTabConcurrency`。 |

### 6.4 WSL2 互操作边界

- **混合归属**：Windows 桌面、Windows 专用浏览器、个人 CDP 与 MV3 扩展由 Windows Broker 持有；WSL2 Linux / WSLg 专用浏览器由前端本地 `BrowserLane` 持有，同时订阅并执行 Broker 已提交的共享登录与停止策略。
- **路径与环境投影（[mcp/data-paths.mjs](../../mcp/data-paths.mjs)）**：仅对 `WSL_PATH_ENV_WHITELIST` 中实际交给 Windows 子进程的路径变量执行 `windowsPath()` 转换，并通过 `WSLENV` 的 `/w` 传递（同时清除同变量旧 `/p` 防止二次转换）；IPC 管道名、密钥与普通字符串原样透传；原生 .NET 编译缓存固定落在 Windows 本地 NTFS `%LOCALAPPDATA%\computer-use-mcp\native-cache` 并校验私有 ACL。

### 6.5 本地视觉边界

[mcp/visual-controls.mjs](../../mcp/visual-controls.mjs) 与 [mcp/vision-broker-domain.mjs](../../mcp/vision-broker-domain.mjs) 默认关闭（`vision.enabled=false`）。开启后按真实后端复用一台串行 Python worker（[scripts/visual-controls.py](../../scripts/visual-controls.py)、[scripts/vision-parser.py](../../scripts/vision-parser.py)、[scripts/vision_glyphs.py](../../scripts/vision_glyphs.py)），默认 8 名 FIFO 等待者、15 分钟推理上限、2 分钟空闲退出、CUDA 失败自动回退 CPU。视觉解析严格在桌面锁外运行，暂存 PNG（≤24 MiB）落于当前用户私有 ACL 目录并先原子预留配额；`visual-*` 元素点击前复验局部像素摘要、窗口边界、缩放比与 PID，不符返回 `WCU_VISUAL_STALE`。离线模型准备与 5 文件 SHA-256 校验通过 `vision prepare <dir>` 与 `doctor --vision` 完成。

---

## 7. 批量、工作流与自主学习

### 7.1 原子批量（`batch.steps`）

- 支持单目标 1–20 步、11 种原子动作（桌面与网页共用，网页侧包含带定位条件的 `expect` 与 `click`）。
- 执行前完成全量 Schema 与参数预校验；运行期独占目标（桌面租约或物理标签），遇目标变更、弹窗、导航、未验证派发或失败立即停止，绝不重放已执行步；末步通过 `afterLastStep` 合并一次最终观察；预算默认 30,000ms（100–60,000ms，支持 `WCU_BATCH_BUDGET_MS`）。

### 7.2 参数化工作流（`batch.testCase`）

- 完整支持 10 项操作：`list`、`show`、`save`、`run`、`start_record`、`stop_record`、`save_draft`、`discard_draft`、`list_drafts`、`import_devtools`（Schema 定义见 [mcp/workflow-schema.mjs](../../mcp/workflow-schema.mjs)，存储与执行见 [mcp/test-cases.mjs](../../mcp/test-cases.mjs)）。
- **双格式兼容**：v1 Markdown 流程（≤20 步、64 KiB、原子写与 OCR 区域断言）与 v2 参数化工作流（≤100 步、256 KiB、规范内容摘要 `digest`、最多 12 个触发词别名、`revision` 乐观锁与漂移自动置 `needsRecheck`）。
- **单标签录制与导入**：[mcp/workflow-recorder.mjs](../../mcp/workflow-recorder.mjs) 与 MV3 扩展录制均限制单目标活动录制（15 分钟上限、密码/OTP/验证码与弹窗触发 `WORKFLOW_MANUAL_BARRIER`）；[mcp/devtools-importer.mjs](../../mcp/devtools-importer.mjs) 净化 DevTools Recorder JSON（≤512 KiB、深度 ≤32、≤100 步，剥离敏感值）。
- **一次性本机引用（[mcp/workflow-refs.mjs](../../mcp/workflow-refs.mjs)）**：CLI `workflow import/values/intent/inspect-draft` 生成绑定作用域、摘要与操作的一次性引用（`importRef` / `valuesRef` / `intentRef`，默认 5 分钟、最长 15 分钟）。消费采用同卷 `open('wx')` 独占认领守卫，避免 Windows NTFS 并发 `rename` 双成功，崩溃后按“先删源、再删守卫”清扫。
- **回放租约**：Broker 环境下 [mcp/browser-broker-domain.mjs](../../mcp/browser-broker-domain.mjs) 与前端执行器通过 `replay.acquire/step/assert/capture/release` 协同独占物理标签、校核 `documentVersion` 与实时 DOM 风险，并在 `finally` 中幂等释放租约与临时桌面票据。

### 7.3 自主学习与召回

- **模式与接口**：`learning.mode` 支持 `off`、`explicit`（默认）与 `auto`；`batch.experience` 提供 `list`、`save`、`forget`、`recent`（[mcp/experience.mjs](../../mcp/experience.mjs)、[mcp/experience-learner.mjs](../../mcp/experience-learner.mjs)）。
- **持久化笔记与作用域轨迹**：
  - 经验笔记按 `win:<exe>` / `web:<host>` 归类（上限 300 应用×12 条、每条 ≤200 字、`do`/`avoid`），跨进程文件锁保护并备份损坏文件。
  - 纯内存脱敏轨迹环由 [mcp/scoped-state.mjs](../../mcp/scoped-state.mjs) 按 `(principal, connectionId, browserSession)` 隔离维护（默认 16 桶、具名 64 桶、每桶 40 步、15 分钟 TTL、`recent` 最多 30 条，不含输入文本/选择器/截图/凭据）；默认独立连接可直接读自身 `recent`，也可开启 `learning.requireExplicitIntent=true` 要求本机显式意图。
- **轻量索引与权威复验（[mcp/learned-index.mjs](../../mcp/learned-index.mjs)）**：索引版本 v3 仅存匹配元数据（不含笔记正文与步骤选择器），支持中英应用同义词与中文二字切词；每次观察自动召回前 3 条（用户优先 → 胜率 → 时间）前均向权威文件复验，也可由调用方主动查询 `learned-recall` Prompt / Resource。
- **轮次结算与复盘**：
  - 轮次结束、连接断开或空闲窗口按 `(scope, turnId)` 唯一键去重结算胜败：锁内先持久化 staging 凭据再清空 `calls.jsonl`，取消/急停按规则扣分，连续 3 次失败自动停用。
  - 定时复盘（`learning.frequency`: `daily`/`weekly`/`tasks20`，至少 5 轮触发，失败退避 1 小时）与 `learn review` 优先使用显式配置的外部 `openai-compatible` 文本模型（[mcp/progress-summary.mjs](../../mcp/progress-summary.mjs) 共用客户端），或在活跃请求的关联上下文中使用客户端协商的 MCP Sampling；无可用模型时保留待审队列不丢数据。

---

## 8. 权限、急停、配置、热更新、安装与运维

### 8.1 权限策略与通用审批

- **策略档位（`config.policy.mode`）**：
  - `standard`（默认）：普通桌面读写与专用浏览器常规操作直接放行，敏感动作（带参启动、本地文件读取、非白名单上传、个人浏览器连接与既有标签、录制、高风险工作流回放等）按规则进入审批；
  - `guarded`：对桌面/浏览器写入启用额外审批与范围约束；
  - `strict`：最小权限受限档。
- **硬拒绝优先**：UIPI 提权目标、危险 URL scheme、云元数据地址、本机受保护控制端口（自动包含本服务的 UI/HTTP/审批端口及 `WCU_HOST_PORTS`）、UNC 路径与 26 种命令宿主禁参均在白名单与 `full-access` 之前硬拒绝。
- **审批通道与 TOCTOU 防线**：
  - `policy.approvalMode`（`prompt` 默认 / `full-access`）与 `policy.approvalChannel`（`auto` / `elicitation` / `native`），所有渠道共享同一截止时间（默认 `policy.approvalTimeoutMs=45000`，与调用剩余预算取更短）。
  - `auto` 优先尝试客户端 Elicitation 或现代多轮交互，不可用时回退至当前 Windows 交互用户的轻量 WinForms 审批窗口（支持中/英/俄，经 `DesktopArbiter` 短显示槽与 `pendingNativeConsent` 保护）；无交互桌面时快速返回 `WCU_APPROVAL_REQUIRED`；本机也可经 CLI `approve` 预授权。
  - 多轮交互与弹窗审批均冻结首次展示的目标指纹、上传文件身份、工作流摘要与配置代次，批准后二次复验一致才签发跨进程账本单次消费的 HMAC-SHA256 授权。

### 8.2 急停与恢复机制

- **触发渠道**：物理 `Esc`（恒有效）、可选 `control.stopShortcut`、屏幕角落急停（`failsafe.cornerEnabled` 默认开启）、扩展 `Stop` 按钮与 CLI `stop` 命令。仅后台浏览器活动时默认透传 `Esc`，可通过 `failsafe.armEscForBrowser=true` 按需武装原生钩子。
- **跨进程共享账本（[mcp/stop-ledger.mjs](../../mcp/stop-ledger.mjs)）**：`Local\WCU-AllStop-v1-<SID>` 共享停止总线与 `<controlRoot>/stop-ledger.json`（由 `Local\WCU-AllStop-v1-<SID>-lock` 保护单调 `stopGeneration`）确保同用户同会话内所有前端（含纯浏览器与 WSL2 前端）感知急停并即时取消排队、在途操作、审批与录制。
- **恢复状态机**：停止后首个受限调用返回 `COMPUTER_USE_STOPPED_BY_USER` 并原子写入 `reportedBy`；默认满 30 秒冷却后的下一次调用自动恢复，或经可信新轮 / CLI `resume --generation <代次>` 提前恢复；开启 `policy.stopLatchUntilResume=true` 后仅允许显式 `resume` 解锁。只读发现（`health`、`list_windows`）与活动终态帧不消费 `reportedBy`。

### 8.3 配置注册表与热更新

- **完整注册表（[mcp/settings-schema.mjs](../../mcp/settings-schema.mjs)）**：包含 **92 个规范配置路径**（`CONFIG_SCHEMA` / `CONFIG_PATHS`），覆盖桌面、会话、视觉、浏览器（19 项）、浮窗与提示（17 项）、工具目录（3 项）、策略与隐私（13 项）、宿主防护（3 项）、急停（2 项）、并发与 Broker（14 项）、外部 LLM（6 项）、学习与更新（5 项）等全部能力；同时保留 45 项持久化 + 2 项临时预览令牌的客户端平铺兼容映射（`SETTINGS_SCHEMA`）。
- **加载优先级（低 → 高）**：Schema 默认值 → `config.json`（`--config` > `WCU_CONFIG_FILE` > 默认数据根目录）→ `WCU_SETTINGS_JSON` → 专用 `WCU_*` 环境变量（含 15 项并发覆写 `CONCURRENCY_ENV_MAP`）→ 显式 CLI 参数 → 受管锁定 `policy.lockedSettings`（全量 `config reset` 保留锁定项及锁定值，环境投影显式清空被锁空白名单）。
- **热重载与同步门禁（[mcp/config.mjs](../../mcp/config.mjs)、[mcp/broker.mjs](../../mcp/broker.mjs)）**：
  - 普通配置改动默认 **700ms 防抖**监听，合并并发候选并绑定各自代次应答，已提交快照经 `ConfigProvider` 与 Broker `config` 主题同步至所有订阅者与 `BrowserLane`。
  - 检测到登录白名单收紧或工作方式切换时**零防抖立即封门**（分别发布 `WCU_BROWSER_SIGNIN_APPLYING` / `WCU_DESKTOP_SWITCHING`），待受影响域串行完成 `applyConfig` 并汇总 `restartRequired` 后原子提交恢复派发。
- **外部 LLM 安全约束**：`llm.provider` 默认 `off`；启用 `openai-compatible` 时，`llm.endpoint` 仅允许 HTTPS 或字面回环 `127.0.0.1` / `[::1]` 的 HTTP（禁止 userinfo、query、fragment 与重定向），凭据仅通过 `llm.credentialRef`（`env:WCU_LLM_API_KEY` 或私有 ACL 的 `file:llm-key`）按需解析，不写入日志与配置摘要。
- **数据目录与显式迁移**：Windows 默认 `%LOCALAPPDATA%\computer-use-mcp`，Linux/WSL 默认 `~/.local/share/computer-use-mcp`（支持 `WCU_DATA_DIR`）。常规启动不扫描外部目录；需要导入既有数据时通过 `config migrate --from <目录> [--to <目录>] [--dry-run]` 显式执行，采用无覆盖原子发布并逐项报告跳过与冲突。

### 8.4 本机管理 UI（常用设置 4 组 + 高级页 14 分区）

运行 `computer-use-mcp ui` 启动独立回环管理页（[mcp/management-ui.mjs](../../mcp/management-ui.mjs)）：

- **安全隔离**：仅绑定回环地址，URL fragment 传递一次性引导令牌并经 `POST /ui/session` 换取 `x-wcu-session`，强制校验精确 `Host`、无代理头、同源 `Origin` / `Sec-Fetch-Site` 与 `x-wcu-request`；`/mcp` 返回 404，携带 `Authorization: Bearer` 立即拒绝（403 `WCU_CROSS_TOKEN_REJECTED`），与 MCP HTTP 端口及令牌完全隔离。
- **双层设置布局**：
  - **常用设置（4 组）**：面向日常高频配置的精简视图，隐藏底层配置路径并按开关联动显隐依赖项：
    1. `general`（常用设置）：桌面操控开关、工作方式、浏览器开关、进度浮窗；
    2. `browser`（浏览器）：专用浏览器选择、窗口可见性、保留登录及按站隔离、浏览器扩展；
    3. `tools`（工具与学习）：工具加载预设与自定义列表、自我学习模式与频率；
    4. `failsafe`（权限与急停）：审批模式、接管提示、角落急停、自定义停止快捷键。
  - **高级页（14 分区）**：按 `SECTION_ORDER` 完整覆盖 92 个注册表路径并提供全路径实时搜索、逐项校验、防抖批量保存、单项重置与交互向导：
    `general`、`browser`、`extension`、`vision`、`llm`、`overlay`、`update`、`tools`、`policy`、`privacy`、`concurrency`、`learning`、`failsafe`、`guard`。

### 8.5 安装、原生组件、诊断与安全更新

- **原生组件构建与校验（[scripts/build-native.ps1](../../scripts/build-native.ps1)、[scripts/native-loader.ps1](../../scripts/native-loader.ps1)）**：发布包随附 4 个预编译 .NET Framework 4 DLL、通信程序 `wcu-ipc-netfx.exe`、桌面协调、急停与进度程序 `wcu-control-netfx.exe` 及 [scripts/native/manifest.json](../../scripts/native/manifest.json)（记录源码与产物 SHA-256）；设置 `WCU_DISABLE_PRECOMPILED=1` 时，DLL 使用受私有 ACL 保护的本机编译缓存，两个辅助程序改用随包脚本。
- **发布包审计（[scripts/check-build.mjs](../../scripts/check-build.mjs)）**：强制 `package.json:files` 无通配符精确清单、校验 4 个 DLL 与两个辅助程序的完整性、核对 6 份 Wiki + `ATTRIBUTION.md` 白名单、扫描默认入口零第三方静态导入图、验证外置 MPL-2.0 PSL 与 MIT 许可声明，以及三端扩展标识一致性。
- **诊断导出（[mcp/diagnostics.mjs](../../mcp/diagnostics.mjs)、[mcp/cli-commands/doctor.mjs](../../mcp/cli-commands/doctor.mjs)）**：`doctor [--instance <id>] [--vision] [--export <path>]` 汇总系统/浏览器/扩展/视觉环境，并经控制通道跨同用户存活实例归并最近 30 条脱敏调用与 200 行日志，导出前执行二次正则与结构脱敏。
- **受管自更新（[mcp/npm-update.mjs](../../mcp/npm-update.mjs)、[mcp/update-guard.mjs](../../mcp/update-guard.mjs)、[mcp/cli-commands/update.mjs](../../mcp/cli-commands/update.mjs)）**：默认 `update.check=true`、`update.auto=false`；支持 `status`/`check`/`stage`/`apply`/`rollback`，具备纯 JS SemVer、官方 npm → 腾讯 → 淘宝三镜像回退、SRI/SHA-1 校验、`probeReplaceable` 占用探测、原子替换与失败自动回滚。

---

## 9. 代码入口索引

| 子系统 | 核心文件 |
| --- | --- |
| CLI、入口路由与管理服务 | [mcp/cli.mjs](../../mcp/cli.mjs)、[mcp/entrypoint.mjs](../../mcp/entrypoint.mjs)、[mcp/management-service.mjs](../../mcp/management-service.mjs)、[mcp/control-channel.mjs](../../mcp/control-channel.mjs)、[mcp/cli-commands/http.mjs](../../mcp/cli-commands/http.mjs)、[mcp/cli-commands/ui.mjs](../../mcp/cli-commands/ui.mjs)、[mcp/cli-commands/doctor.mjs](../../mcp/cli-commands/doctor.mjs)、[mcp/cli-commands/update.mjs](../../mcp/cli-commands/update.mjs) |
| MCP 运行时、目录与协议 | [mcp/server.mjs](../../mcp/server.mjs)、[mcp/app-runtime.mjs](../../mcp/app-runtime.mjs)、[mcp/catalog.mjs](../../mcp/catalog.mjs)、[mcp/protocol.mjs](../../mcp/protocol.mjs)、[mcp/mcp-stdio-modern.mjs](../../mcp/mcp-stdio-modern.mjs)、[mcp/mcp-http.mjs](../../mcp/mcp-http.mjs)、[mcp/mcp-http-legacy.mjs](../../mcp/mcp-http-legacy.mjs)、[mcp/mcp-http-modern.mjs](../../mcp/mcp-http-modern.mjs)、[mcp/schema-compat.mjs](../../mcp/schema-compat.mjs) |
| 配置、路径与本机管理 UI | [mcp/settings-schema.mjs](../../mcp/settings-schema.mjs)、[mcp/settings.mjs](../../mcp/settings.mjs)、[mcp/config.mjs](../../mcp/config.mjs)、[mcp/data-paths.mjs](../../mcp/data-paths.mjs)、[mcp/management-ui.mjs](../../mcp/management-ui.mjs)、[client/strings/zh.json](../../client/strings/zh.json)、[client/strings/en.json](../../client/strings/en.json) |
| Broker、桌面仲裁与原生引擎 | [mcp/broker.mjs](../../mcp/broker.mjs)、[mcp/broker-client.mjs](../../mcp/broker-client.mjs)、[mcp/broker-protocol.mjs](../../mcp/broker-protocol.mjs)、[mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs)、[mcp/stop-ledger.mjs](../../mcp/stop-ledger.mjs)、[mcp/takeover.mjs](../../mcp/takeover.mjs)、[mcp/background-desktop.mjs](../../mcp/background-desktop.mjs)、[scripts/win-ipc-bridge.ps1](../../scripts/win-ipc-bridge.ps1)、[scripts/windows-uia.ps1](../../scripts/windows-uia.ps1)、[scripts/windows-takeover.cs](../../scripts/windows-takeover.cs)、[scripts/windows-clipboard.cs](../../scripts/windows-clipboard.cs) |
| Browser Lane 与 MV3 扩展 | [mcp/browser-broker-domain.mjs](../../mcp/browser-broker-domain.mjs)、[mcp/browser.mjs](../../mcp/browser.mjs)、[mcp/browser-target-queue.mjs](../../mcp/browser-target-queue.mjs)、[mcp/browser-workspaces.mjs](../../mcp/browser-workspaces.mjs)、[mcp/browser-profile-lock.mjs](../../mcp/browser-profile-lock.mjs)、[mcp/browser-signin-policy.mjs](../../mcp/browser-signin-policy.mjs)、[mcp/browser-signin-store.mjs](../../mcp/browser-signin-store.mjs)、[mcp/browser-bidi.mjs](../../mcp/browser-bidi.mjs)、[mcp/browser-wsl.mjs](../../mcp/browser-wsl.mjs)、[mcp/browser-extension.mjs](../../mcp/browser-extension.mjs)、[mcp/browser-extension-install.mjs](../../mcp/browser-extension-install.mjs)、[extension/manifest.json](../../extension/manifest.json)、[extension-host/host.mjs](../../extension-host/host.mjs) |
| 工作流、学习与进度摘要 | [mcp/workflow-schema.mjs](../../mcp/workflow-schema.mjs)、[mcp/test-cases.mjs](../../mcp/test-cases.mjs)、[mcp/workflow-recorder.mjs](../../mcp/workflow-recorder.mjs)、[mcp/workflow-refs.mjs](../../mcp/workflow-refs.mjs)、[mcp/devtools-importer.mjs](../../mcp/devtools-importer.mjs)、[mcp/experience.mjs](../../mcp/experience.mjs)、[mcp/experience-learner.mjs](../../mcp/experience-learner.mjs)、[mcp/learned-index.mjs](../../mcp/learned-index.mjs)、[mcp/scoped-state.mjs](../../mcp/scoped-state.mjs)、[mcp/activity.mjs](../../mcp/activity.mjs)、[mcp/progress-summary.mjs](../../mcp/progress-summary.mjs) |
| 策略、审批、视觉、诊断与更新 | [mcp/policy.mjs](../../mcp/policy.mjs)、[mcp/approval.mjs](../../mcp/approval.mjs)、[mcp/observation-budget.mjs](../../mcp/observation-budget.mjs)、[mcp/visual-controls.mjs](../../mcp/visual-controls.mjs)、[mcp/vision-broker-domain.mjs](../../mcp/vision-broker-domain.mjs)、[mcp/diagnostics.mjs](../../mcp/diagnostics.mjs)、[mcp/npm-update.mjs](../../mcp/npm-update.mjs)、[mcp/update-guard.mjs](../../mcp/update-guard.mjs)、[scripts/check-build.mjs](../../scripts/check-build.mjs) |

---

## 10. 可复验方法

以下标准命令均在当前仓库根目录直接运行；离线门禁默认运行于 `WCU_RUN_LIVE_DESKTOP=0` 隔离模式，不触碰真实用户桌面或数据。

| 类别 | 命令 | 验证覆盖 |
| --- | --- | --- |
| 契约与目录校验 | `npm run test:parity` | 校验 26 工具目录、Schema、4 项注解、20 项可选 `browserSession`、配置注册表与能力清单一致性。 |
| Schema 负例自检 | `npm run test:parity:negatives` | 验证非法必填字段、越权 `browserSession`、约束篡改、嵌套字段篡改与非法注解均被精准拦截。 |
| 阶段严格门禁 | `npm run test:m1:strict` | 打包闭包、离线解包烟测、协议与客户端矩阵、并发隔离、故障恢复与核心回归。 |
| 阶段严格门禁 | `npm run test:m2:strict` | Broker 选主与四域并发、Win32 原生共享与硬终止 DPAPI 恢复、60s 泄漏压力、双时代 HTTP 与扩展安装隔离。 |
| 阶段严格门禁 | `npm run test:m3:strict` | 继承 M2 离线门禁，叠加 Firefox BiDi 并发、双语 UI、关联 Sampling / LLM 复盘、原生钩子与受管更新回归。 |
| 性能与上下文基准 | `npm run bench:golden` | 核对工具 Schema 字节数、冷启动中位数与预热调用 P95。 |
| 零桌面安全全集 | `npm run test:safe` | 运行零桌面副作用隔离回归套件（`test/run-tests.mjs --tier=zero-desktop`）。 |
| 打包与原生完整性 | `npm run check:pack` · `powershell -NoProfile -File scripts/build-native.ps1 -Check` | 校验 `package.json:files` 零通配符清单、零必装运行时依赖、6 份 Wiki、4 个预编译 DLL 与两个辅助程序的源码和产物哈希。 |
| 并发与专项基准 | `npm run bench:startup` · `npm run bench:broker` · `npm run bench:browser` · `npm run bench:firefox` | 分别实测入口冷启、多客户端 Broker 附着、Chromium 多会话并发与 Firefox BiDi 大页面性能（方法见 [browser-performance.md](../impl/browser-performance.md)）。 |

涉及真实键鼠输入、剪贴板、真实窗体、多屏 DPI、物理 `Esc` 与已安装外部客户端的实机验收项，仅在授权独享 Windows 会话中通过 `WCU_RUN_LIVE_DESKTOP=1` 显式执行，并按 [verification-m2m3.md](../impl/verification-m2m3.md) 记录签收证据。
