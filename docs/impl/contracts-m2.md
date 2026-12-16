# Computer Use MCP 系统内部接口契约

本文档定义 Computer Use MCP 跨进程与跨模块内部接口、线协议、共享状态边界及默认值，对应架构说明见 [独立架构设计](../design/final-v2.md)，公开功能清单见 [内部功能清单](../design/parity-matrix.md)。内部 Broker 线协议版本为 `1`，公开 MCP 工具 Schema、26 项工具目录、默认权限与错误语义保持稳定。

## 1. 共享值、模块导出与进程边界

```ts
type RpcId = string | number // 合法 JSON-RPC 字符串或有限数值，保留原始 JSON 类型
type Generation = number // 正整数，单调递增；溢出视为状态损坏并拒绝启动
type StopGeneration = number // STOP 代次初始为 0，每次有效换代递增
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }
type Transport = 'stdio-legacy' | 'stdio-modern' | 'http-legacy' | 'http-modern'
type Identity =
  | { platform: 'win32', windowsSid: string, logonSessionId: string, sessionId: number, identityKey: string }
  | { platform: 'posix', uid: number, pidNs: string, identityKey: string }
type Id = string // 服务端生成的不可预测 ID（除非字段另有约定）
type Principal = `local-user:${string}` | `http-client:${string}`
type Scope = { principal: Principal, connectionId: Id, browserSession: string | null }
type RequestContext = Scope & {
  requestId: RpcId, turnId: string | null, trustedTurn: boolean,
  configRevision: Generation, stopGeneration: StopGeneration,
  deadlineMs: number, deadlineMonoMs: number, signal: AbortSignal, sampleMessage?: SampleMessage
}
type Failure = {
  code: string, message: string, retryable: boolean,
  dispatch: 'not-started' | 'started' | 'unknown',
  details?: Record<string, unknown> // 仅含已授权、脱敏且可序列化字段
}
```

- **主体与作用域隔离**：传输层完成认证后生成 `principal` 与 `connectionId`，并按优先级解析 `browserSession`（工具显式参数 → `computer-use-mcp/browserSession` → 环境/有效配置默认值），保留大小写，`default` 或缺省归一化为 `null`，在剥离内部保留参数后传入域适配器。stdio 主体来源于本机认证身份键；Streamable HTTP 主体来源于 §5 的配对安装标识。工具参数、请求头自定义用户字段与普通 MCP `_meta` 均无权替换主体、连接、可信轮次或代次。
- **请求身份与取消表**：请求身份由 `(connectionId, typeof requestId, requestId)` 唯一确定；内部 `rid` 与票据 ID 独立分配。各连接取消表相互隔离。工作区所有权绑定完整 `Scope`，同一本机用户的不同 HTTP 配对安装相互隔离。跨会话显式共享、全局组件天花板、审批与经验笔记公共库按策略执行。
- **可信轮次**：服务端与各域统一以 `trustedTurn === true && turnId !== null` 识别受信轮次。本机控制通道的 `session begin/end --turn N` 沿用正整数输入校验，并在入口规范化为十进制字符串；缺省时由服务端分配。隐式轮次可拥有字符串 ID，但 `trustedTurn` 为 `false`。急停恢复、审批绑定、活动展示及学习结算共享同一规范 `turnId`。当 `session.requireInitialPlan` 开启且受信轮次首调缺计划时，返回 `PLAN_REQUIRED`。
- **期限与单调时钟**：`deadlineMs` 为发送端 Unix 毫秒，仅用于跨进程关联记录；各进程接纳时必须以本进程单调时钟建立 `deadlineMonoMs`。跨进程调用前按本地单调剩余预算计算整数 `remainingMs`，子调用逐跳缩短。接收方拒绝非正或非法预算，并以 `monotonicNow() + min(remainingMs, 本操作预算上限)` 建立本地期限。Windows 与 WSL2 时钟可独立偏移，发送方在自身期限触发取消并忽略迟到回包。
- **规范编码与进程标识**：内部签名 JSON 采用 RFC 8785 规范化后的 UTF-8 编码，摘要为小写十六进制 SHA-256。所有绑定结构拒绝重复键、非有限数及未知协议版本；进程标识同时包含 PID 与进程启动时间（`processStarted`）。

### 核心模块导出契约

| 模块 | 冻结导出与调用形状 |
| --- | --- |
| `mcp/app-runtime.mjs` | 导出 `createApplication({startup,identity,createDomainAdapter}) -> Application`（其中 `Application = {createSession({principal,connectionId,transport,supportedVersions?}), close(): Promise<void>}`）、`createBrokerDesktopExecutor({startup,services}) -> (call: ToolCall, ctx: RequestContext) => Promise<ToolResult>` 及 `resolveLlmConfig`。会话工厂封装独立 `executor/createContext/catalog` 与协议钩子，传输层负责 `initialize`，各域按需附着。 |
| `mcp/policy.mjs` | 负责 §4 授权快照编解码（`serializeApprovalGrants` / `deserializeApprovalGrants`），在 `assertOperation` 使用的 `Set`/`Map` 索引与可序列化传输条目之间双向转换，并执行目标与端口保护。 |
| `mcp/protocol.mjs` | 导出 `createLegacyProtocol({...会话选项, supportedVersions?})`，保留 JSON-RPC 2.0 生命周期与协商行为，支持 §5 传入非空有序协议版本表覆盖。现代会话适配通过 `mcp/mcp-stdio-modern.mjs` 与 `mcp/mcp-http-modern.mjs` 对接同一应用会话工厂。 |
| `mcp/management-service.mjs` | 导出 `createManagementService({startup,identity,hostPorts,env,...}) -> {invoke({command,payload,actor,signal}): Promise<Json>, close(): Promise<void>}` 与 `createManagementLearningHandlers`。`actor = {principal: Principal, source: 'cli' \| 'ui' \| 'http'}` 必须由本机控制、管理 UI 或私有管理 API 认证后构造，主体严格为本机 `local-user:<identity.identityKey>`；MCP HTTP Bearer 无任何管理权限。 |
| `mcp/control-channel.mjs` | 导出 `createControlChannelServer`、`listControlInstances`、`sendControlCommand`、`createHostPortRegistry`、`createRecentDiagnostics`、`resolveControlTransport`。HTTP 实例注册 `onHttpRevoke?: ({clientId}) => Promise<{closedSessions: number}>`，并支持 `http.revoke` 与 `diagnostics.recent` 命令。各监听器独立持有 `hostPorts`，通过 `setPending/registerPort/unregisterPort` 管理自有端口，仅撤销自身登记。 |
| `mcp/broker.mjs`、`mcp/broker-protocol.mjs` | Broker 入口导出 `startBroker({startup,identity,configProvider,createDesktopExecutor}) -> Promise<{endpoint,brokerGeneration,close():Promise<void>}>` 与 `registerDomain(name, createDomain)`。协议模块导出 `encodeBrokerFrame(frame): Uint8Array`、`createBrokerFrameReader({maxFrameBytes}, onFrame, onError)`、`canonicalJson`、`parseBrokerJson`、`registrationMac` 等。 |
| `mcp/broker-client.mjs` | 导出 `probeWindowsIdentity`、`probeWindowsProcess`、`listenWindowsEndpoint`、`createBrokerAdapter`、`createDirectAdapter`、`createConfiguredDomainAdapter`、`revokeExistingBroker`。两种适配器工厂接受相同选项 `{startup,identity,configProvider,transportInfo,createDesktopExecutor}` 并返回 §3 的 `DomainAdapter`。`transportInfo` 由应用层提供受信 `{transport,principal,connectionId}`。 |
| `mcp/experience-learner.mjs` | 导出 `createManagementHandlers({env?,paths?,owner?,learner?,getSettings?,getLocale?,now?,review?,getLlmConfig?})`。`paths` 默认取 `resolveDataPaths(env)`，`owner` 绑定两步删除与作用域校验。提供 `workflows.{list,show,edit,enable,disable,clearRecheck,prepareDelete,confirmDelete,deleteLegacy}`、`notes.{list,showApp,show,edit,enable,disable,prepareDelete,confirmDelete,deleteLegacy}`、`learn.{status,reviewNow,settleTurn,settled}`。版本冲突抛出 `WORKFLOW_CONFLICT` / `EXPERIENCE_CONFLICT`（CLI 映射 409），并在详情返回锁内实测的 `actualRevision` 与原 `revision` 回执；删除令牌与修订在锁内原子消费。 |
| `mcp/mcp-http.mjs` | 导出 `serveHttp({startup,host,port,protocol,appFactory,managementService,hostPorts,signal}) -> Promise<{url,host,port,instanceId,close(): Promise<void>}>`（`protocol` 为 `legacy\|modern`）及 `createHttpPairingStore({controlRoot,now?,env?}) -> {pair,list,revoke,authenticate}`。`revoke` 幂等返回 `{clientId,revokedAt}`，`authenticate` 返回 `{clientId}` 或 `null`。管理服务在账本提交后触发跨进程撤销通知。 |
| `mcp/management-ui.mjs` | 导出 `createLocalUiServer({managementService,startup,host,port,locale,hostPorts,signal,...}) -> Promise<{url,launchUrl,port,sessionToken,close(): Promise<void>}>`、`buildUiSchemaDescriptor`、`validateUiConfigField`、`validateLlmConfig`。 |
| `mcp/cli-commands/{http,ui,doctor,update}.mjs` | 各自导出 `run({managementService,startup,appFactory,hostPorts,paths,flags,positionals,env,signal}) -> Promise<CliCommandResult>`。`paths` 来自 `resolveDataPaths`，`flags` 保留原始 kebab-case 键。返回普通 JSON 回执或 `{result: Json, close(): Promise<void>}`，由 CLI 统一序列化并在退出时释放监听器。 |

### 内部点分管理命令集

管理服务统一路由并校验以下点分命令：

- 配置与会话：`config.{show,get,set,reset,validate,migrate}`、`session.{status,set,begin,end}`、`stop`、`resume`、`approve`、`overlay.preview`
- 工作流与笔记：`workflows.{list,show,edit,enable,disable,clearRecheck,prepareDelete,confirmDelete}`、`notes.{list,showApp,show,edit,enable,disable,prepareDelete,confirmDelete}`、`learn.{status,reviewNow}`、`workflow.{import,values,intent,inspectDraft}`
- 浏览器、视觉与运维：`browser.{check,extension,signins.list,signins.prepareClear,signins.clear}`、`vision.prepare`、`diagnostics.recent`、`http.{pair,list,revoke,stop}`、`update.{check,apply}`

公开 CLI 命令保留简明拼写并映射至内部方法（例如 `workflows recheck` → `workflows.clearRecheck`、`notes show` → `notes.showApp`、`notes delete` → `notes.confirmDelete`、`learn review` → `learn.reviewNow`）。

## 2. Windows Broker 与控制面

### 2.1 身份、互操作与选主

Windows 默认运行 `scripts/native/wcu-ipc-netfx.exe`。它与 [脚本入口](../../scripts/win-ipc-bridge.ps1) 采用同一份 C# 实现，包含身份解析、进程核对、命名管道监听与连接、服务启动监督。每次启动前均按 [原生清单](../../scripts/native/manifest.json) 核对脚本源码和程序的 SHA-256。文件缺失、摘要不匹配、设置 `WCU_DISABLE_PRECOMPILED=1`、指定自定义解释器路径或从 WSL2 调用时，通信桥走脚本入口。两条路径采用相同的进程身份与连接协议。Windows 本机还可通过已校验的通信程序读取浏览器进程的 UTC 启动时间并检查控制实例目录的访问权限。

[急停监听](../../mcp/stop-ledger.mjs)、[进度浮窗](../../mcp/takeover.mjs)和[桌面协调](../../mcp/desktop-arbiter.mjs)默认通过 [wcu-control-netfx.exe 的入口](../../scripts/win-control-host.cs) 调用 `wcu-takeover-netfx.dll`。桌面协调器调用 `wcu-native-netfx.dll` 和 `wcu-clipboard-netfx.dll` 恢复未完成的输入和剪贴板事务。在 Windows 上，`WINDOWS_CU_POWERSHELL` 设为 `powershell.exe` 或 `pwsh` 时，桌面操作仍由选定的 PowerShell 工作进程运行 [windows-uia.ps1](../../scripts/windows-uia.ps1)，通信桥和桌面协调器可继续使用原生程序。

低干扰模式通过独立的只读进程检查按键和前台窗口状态。原生入口使用 `-Role input-state`，只接受 `input_state` 请求。协调器核对握手和请求编号，并保留 5 秒探测时限。持久后台桌面中启动的应用由桌面所有者的 Job 管理，工作进程重连时保留应用，桌面所有者退出时清理应用。

[启动检查](../../mcp/native-helpers.mjs)会核对程序、当前角色需要的依赖库以及对应源码。条件不满足时使用 [PowerShell 入口](../../scripts/windows-takeover.ps1)。只用于桌面恢复的组件缺失时，急停和进度角色仍可独立运行。原生测试使用隔离的标记文件，不访问真实桌面或剪贴板恢复组件。两个辅助程序通过标准流读写消息，不为每条连接创建独立控制台。

[急停观察器](../../scripts/windows-takeover.cs)在正常运行时同时等待本地管道和共享停止事件。空闲时检查内存计数器，并每秒复核落盘状态。停止信号发出后，观察器最多等待 25 毫秒获取状态锁，若发布者仍在保存则继续等待下一次读取。停止期间，手动复位事件保持置位，观察器改用管道唤醒和 15 毫秒轮询。连续停止、恢复和仅允许显式恢复的策略变化都会通知本地订阅者。该时间间隔用于协调读取，不能作为端到端延迟保证。

1. **Windows 令牌身份与命名管道**：Windows 桥从当前访问令牌解析 `{ windowsSid, logonSessionId, sessionId }`，其中 `logonSessionId` 为 16 位小写十六进制 LUID（AuthenticationId），`sessionId` 为数值 WTS Session ID。身份键 `identityKey` 取该三元组规范 JSON 的 SHA-256 前 32 位十六进制字符。Broker 与控制通道分别监听 `\\.\pipe\wcu-broker-v1-<key>` 与 `\\.\pipe\wcu-control-v1-<key>-<instanceId>`，同时强制 SID DACL、拒绝远端客户端及连接端令牌身份校验。同一命名空间内的原生桌面事务通过 `Local\WCU-Input-v1-<SID>` 与 `WCU-AllStop-v1` 协调。非 Windows POSIX 环境按 `{uid, pidNs}` 规范 JSON 计算身份键，使用私有目录权限与 Unix Domain Socket。
2. **WSL2 互操作桥**：WSL2 前端经 Windows interop 启动随包 `scripts/win-ipc-bridge.ps1`（独立 argv 传参），支持 `identity`、`probe-process`、`ensure-broker`、`connect broker|control <instanceId>`。`identity` 返回单次 `Identity` JSON；`probe-process` 返回 `ProcessProbe = { state: 'alive' | 'dead' | 'unknown', pidNs: string, processStarted?: string }`。每个 `connect` 进程通过 stdin/stdout 字节流透明转发经身份校验的 Windows 命名管道，stderr 输出诊断，EOF 双向关闭。Windows Broker 由 Windows Node ≥22 启动（标准入口 `node mcp/broker.mjs --from-bridge`，通过私有继承句柄引导）。跨端控制与 Broker 均零监听 TCP。WSL2 缺少 interop、合法 Windows 路径或交互令牌时返回 `WCU_IPC_UNAVAILABLE`，请求保持 `dispatch: 'not-started'`。
3. **控制根、描述符与防误清**：控制根的 Windows 权威视图位于支持 ACL 的 Windows 用户目录，WSL2 使用映射路径；传给 Windows 侧的实际路径逐项经 `windowsPath()` 转换并按 `WSLENV /w` 传递（清除同名旧 `/p`），管道名与密钥永不投影为路径。描述符 `{ v: 1, instanceId, identityKey, pid, pidNs, processStarted, brokerGeneration?, endpoint, heartbeatAt }` 以私有 ACL 原子写入。`pidNs` 在 Windows 上为 `win:<bootId>`，在 Linux 上为 `linux:<bootId>:<pid namespace inode>`。PID 仅由对应命名空间探针校验；探针返回 `unknown` 时保留描述符，仅确认进程已死或 PID 复用且描述符 CAS 未变时才清理 `.json`/`.token`，管道探测超时不视作进程死亡。 在 Windows 上，服务每 5 秒扫描一次实例记录。清理时通过常驻桥的私有通道发送 `probe-control-owner`，按 PID、启动命名空间和创建时间核对实例。只有旧实例确认退出或 PID 已复用，并且记录内容未变时，才能移除描述符和令牌。桥断开、超时或返回值异常时保留记录。
4. **选主与启动退避**：Windows 候选进程初始化前获取 `Local\WCU-Broker-v1-<key>` 独占 Named Mutex 并持有至退出，独占创建命名管道首实例；桥进程通过 Windows Job 对象约束 Broker 子进程并按销毁确认顺序释放互斥锁。POSIX 使用原子文件锁与独占 socket 绑定，按进程起始身份回收死主。胜出者持锁读取并原子递增 `broker-generation.json`（新根从 `1` 起，损坏即拒绝启动），完成遗留事务恢复、端点绑定与 StopBus 启动后才发布 ready 描述符。客户端未就绪时以 25–250ms 抖动退避在 `min(5s, 请求剩余预算)` 内重连，超时返回 `WCU_BROKER_UNAVAILABLE`。
5. **`auto` 模式懒附着与限定降级**：`concurrency.brokerMode = 'auto'` 仅在首次需要域操作或显式控制附着时进入选主，`initialize`、`tools/list` 与资源读取不启动 Broker。仅当 WSL2 已验证 interop、身份、端点与宿主路径，确认无现任或启动中 Broker，且宿主缺失可用 Windows Node ≥22 时，新请求才允许使用 `createDirectAdapter`（走原生仲裁与本地 StopLedger），并在 `health.configNotices` 记录 `Windows Broker unavailable (no Windows Node >=22); using direct native arbitration`。端点未知、启动竞争失败、ACL/验签/版本/代次/指纹错误均严禁降级。最后一个前端离开后，仅当审批、恢复任务及共享租约全部清空才启动 120s 空闲退出计时。
6. **WSLg Linux 专用浏览器本地域**：在 WSL2 环境下选中 Linux 专用浏览器（含 WSLg）时，前端在本地持有 `BrowserLane`，保留 Linux 原生 CDP 管道、进程命名空间与 profile 生命周期；Windows 专用浏览器、个人 CDP 连接与 MV3 扩展仍由 Windows Broker 持有。两侧共享 StopBus 与 Windows 原生桌面租约，文件上传在源端校验真实路径与 `allowedUploadRoots`，仅发往 Windows 侧的路径执行 `windowsPath()` 投影。
7. **桥内通道封装**：监听侧桥进程为每条管道分配 `channelId`，与 Node 之间使用 UTF-8 NDJSON LF 帧转发 `{type:"open", channelId, peer:{identityKey,pid,processStarted,pidNs}}`、`{type:"message", channelId, value:Json}`、`{type:"close", channelId, reason}`。含封装与换行在内，Broker 通道帧上限 36 MiB，Control 通道帧上限 256 KiB；超限前单独关闭违规通道。

### 2.2 Broker 线协议、凭据、配置指纹与断连清理

线协议为 UTF-8 NDJSON（一行一个 JSON 对象，尾随 LF），每帧非空且上限 36 MiB（可容纳 24 MiB PNG 的 Base64 编码）。单连接内 `rid` 唯一，所有帧携带 `v: 1`，`hello` 成功后其余帧必须携带 `bg: brokerGeneration`。每个带 `rid` 的请求恰有一个终态响应。

| 方向 | `type` | 字段与语义 |
| --- | --- | --- |
| → | `hello` | `{ rid, versions:[1], role:"frontend" \| "local-management", nonce }` |
| ← | `helloAck` | `{ rid, nonce, proofExpiresAt, brokerPid, processStarted, pidNs, identityKey, bg, heartbeatMs:2000 }`。Broker 以本地单调时钟维护 5s 一次性挑战 nonce。 |
| → | `register` | `{ rid, frontendId, pid, pidNs, processStarted, transport, principal, connectionId, fingerprint, keyHashes, explicitSharedKeys, transportProof, managementToken? }`。每个应用会话对应独立逻辑通道；管理角色使用 `transport:"local-control"` 并附 `managementToken`。 |
| ← | `result` | `{ rid, value }`（注册成功返回 `{ frontendId, configRevision }`）。 |
| → | `subscribe` | `{ rid, topic:"stop" \| "config", afterSeq?:number }`。注册后发送，Broker 在同一锁序下返回快照并登记订阅。 |
| ← | `subscribed` | `stop`: `{ rid, topic:"stop", seq, stopGeneration, latched, cooldownUntilMs }`；`config`: `{ rid, topic:"config", seq, state:ConfigState }`。先排 ACK 再排后续 `push`。 |
| → / ← | `heartbeat` / `heartbeatAck` | `{ seq, lastStopSeq }` / `{ seq, stopSeq }`。任意有效帧刷新存活，连续 3 次心跳缺失（最长 6s）视同断连。 |
| → | `request` | `{ rid, domain, op, scope, requestId, turnId, trustedTurn, stopGeneration, configRevision, deadlineMs, remainingMs, payload }`。Broker 校验通道拥有该 `scope`、权限、代次与剩余预算。 |
| → | `cancel` | `{ rid, targetRid, reason:"client-cancel" \| "session-close" }`。ACK 确认取消已接收，目标请求仍保持单一终态。 |
| ← | `error` | `{ rid, error: Failure }`。版本协商失败时以 v1 返回错误并关闭连接。 |
| ← | `push` | `{ topic:"stop" \| "domain" \| "health" \| "config", seq, payload, scope? }`。各 topic 序号独立严格递增，域事件仅发往授权 `scope`。 |
| → | `closeScope` | `{ rid, scope, reason }`。释放该通道对应工作区/前端引用，返回 `{ closed: true }`。 |
| → | `status` | `{ rid }`。返回 `{ brokerPid, brokerGeneration, configRevision, domains }`；前端仅见自身投影，管理角色获脱敏全局视图。 |
| → | `shutdown` | `{ rid, reason:"user-request" }`，仅 `local-management` 可调用。停止接纳新写操作，完成恢复/释放后回执并关闭端点。 |
| → | `revokePrincipal` | `{ rid, principal, reason:"revoked" }`，仅 `local-management` 可撤销 `http-client:<clientId>`，关闭该主体全部通道并启动逐 `scope` 取消与回收，返回 `{ closedChannels: number }`。 |

- **双凭据体系**：Broker 启动持锁时以不覆盖语义原子创建 `<controlRoot>/broker/frontend.key`（32 字节随机密钥，私有 ACL）。`transportProof = { expiresAt, mac }` 使用小写 64 字符 HMAC-SHA256，前缀 `wcu-broker-register-v1\n` 覆盖 `{bg,identityKey,nonce,role,frontendId,pid,pidNs,processStarted,transport,principal,connectionId,fingerprint,keyHashes,explicitSharedKeys,expiresAt}` 的规范 JSON，并由 Broker 单次消费挑战与核验 HTTP 配对账本。`local-management` 额外要求本代私有原子生成的 `<controlRoot>/broker/<identityKey>/management.token`（32 字节无填充 base64url），恒时校验后仅开放心跳与 `status/shutdown/revokePrincipal`。
- **共享配置指纹与热更新冲突**：指纹覆盖共享域有效配置（组件全局开关、`desktopTarget`/`workMode`、`vision`、Windows 侧 `browser`、`concurrency` 共享配额、`privacy`、`policy`、`guard`、`overlay`/`indicator`/`failsafe`/`control.stopShortcut`，以及 Windows 视图的 `controlRoot` 和 `nativeCacheDir`）。前端专属路径（本地 `dataRoot`、WSLg 浏览器设置、未显式指定 OS locale、`imageMode`、目录预设、会话默认工作区标签、协议与端口）不计入共享指纹。敏感叶值在同 SID 派生密钥下做定域 HMAC 后计算 `fingerprint` 与 `keyHashes`。前端上报排序去重的 `explicitSharedKeys`；冲突时返回 `WCU_BROKER_CONFIG_CONFLICT` 及 `{brokerPid,brokerGeneration,activeFingerprint,requestedFingerprint,differingKeys}`。需重启的键在热更新期间保留运行中实际值并记录期望值。
- **StopBus 同步与断连清理**：前端必须收到 `subscribed(stop)` 快照后才可派发。收到 `stop` 推送先更新本地快照再取消关联队列；断线、漏帧、序号倒退或代次变化立即关闭派发门。Broker 接纳与派发前均复验 StopBus，停止态下操作返回 `COMPUTER_USE_STOPPED_BY_USER`。`health` 与 `list_windows` 可以继续读取状态和本工作区的标签。全局急停期间查询会跳过桌面，调用方仍可单独取消。EOF 或连续 3 次心跳缺失后，Broker 原子取消该前端全部未派发票据，标记在途请求需清理并按看门狗回收，已失主临时上下文在确认关闭后于 ≤5s 扫描周期内回收（到期后最多两周期）。

## 3. 域服务与直连接口

```ts
type Domain = 'desktop' | 'browser' | 'vision' | 'activity'
type SessionCapabilities = { computerUse: boolean, browser: boolean }
type EffectiveConfigSnapshot = {
  config: JsonObject, settings: JsonObject, workMode: 'quiet' | 'fast' | 'direct',
  env: Record<string, string>, revision: Generation
}
type ConfigProvider = {
  current(): EffectiveConfigSnapshot
  subscribe(listener: (snapshot: EffectiveConfigSnapshot) => void): () => void
}
type ConfigState = {
  revision: Generation, applying: boolean,
  blocked: ('WCU_BROWSER_SIGNIN_APPLYING' | 'WCU_DESKTOP_SWITCHING')[],
  restartRequired: string[], sharedConfig: JsonObject
}
type StopSnapshot = { seq: number, stopGeneration: StopGeneration, latched: boolean, cooldownUntilMs: number }
type DesktopLease = {
  ticket: Id, writeGeneration: number, signal: AbortSignal, release(): Promise<void>
}
type DesktopTransaction = Omit<DesktopLease, 'release'> & {
  dispatch(action: string, arguments: JsonObject, options?: JsonObject): Promise<JsonObject>
}
interface BrokerServices {
  identity: Identity
  config: ConfigProvider & { revision(): Generation }
  stopBus: {
    snapshot(): StopSnapshot
    subscribe(listener: (snapshot: StopSnapshot | null, error?: Error) => void): () => void
    admit(source: string): Promise<StopSnapshot>
    check(expected: StopGeneration): Promise<StopSnapshot>
  }
  paths: ReturnType<typeof resolveDataPaths>
  desktop: {
    runTransaction<T>(options: {
      target: 'current' | 'background', mode: 'read' | 'write' | 'batch' | 'approval',
      ctx: RequestContext, immediate?: boolean,
      revalidate?: (lease: DesktopTransaction) => Promise<boolean>, writeGeneration?: number
    }, run: (lease: DesktopTransaction) => Promise<T>): Promise<T>
    tryAcquire(options: { target: 'current' | 'background', mode: 'read' | 'write', ctx: RequestContext }):
      Promise<DesktopLease | null>
    runBrowserConsent<T>(ctx: RequestContext, options: {
      pid: number, app: string, trigger: (onDispatched: () => void, signal: AbortSignal) => Promise<T>
    }): Promise<T>
    queryBusy(): Promise<{ busy: boolean, queued: number, writeGeneration: number }>
    waitForSafeMoment?(options: {
      signal: AbortSignal, targetWindow?: number, composing?: () => Promise<boolean>,
      deadline: number, started: number
    }): Promise<number>
  }
  emit(scope: Scope, event: { kind: string, data: Json }): void
  now(): number // 进程内单调毫秒
}
interface DomainAdapter {
  attach(options?: { deadlineMonoMs?: number, signal?: AbortSignal }): Promise<{
    brokerPid: number | null, brokerGeneration: Generation, configRevision: Generation
  }>
  subscribeStop(listener: (snapshot: StopSnapshot) => void): Promise<{ snapshot: StopSnapshot, unsubscribe(): void }>
  subscribeConfig(listener: (state: ConfigState) => void): Promise<() => void>
  onDomainEvent(listener: (scope: Scope, event: { kind: string, data: Json }) => void): () => void
  request(domain: Domain, op: string, payload: Json, ctx: RequestContext): Promise<Json>
  closeScope(scope: Scope, reason: string): Promise<void>
  diagnostics(): Promise<Json>
  close(): Promise<void>
}
type Handler = {
  prepare(op: string, payload: Json, ctx: RequestContext): Promise<{ invoke(): Promise<Json>, release(): Promise<void> }>,
  applyConfig?(next: EffectiveConfigSnapshot): Promise<{ restartRequired: string[] }>,
  closeScope(scope: Scope, reason: string): Promise<void>,
  snapshot(): Json,
  close(): Promise<void>
}
```

- **域注册与生命周期**：`mcp/broker.mjs` 独占 `registerDomain(name, createDomain)` 并拒绝重名。`desktop` 与 `activity` 由 Broker 内建，`browser`（`mcp/browser-broker-domain.mjs`）与 `vision`（`mcp/vision-broker-domain.mjs`）各自导出 `createDomain(services)` 按需动态加载，每域单例。Handler 的 `prepare` 负责排队、验权与取票，所有副作用必须在复验通过后的 `invoke` 内执行，`release` 保证幂等并在 `finally` 中调用。
- **配置热更新与即时门禁**：普通配置变更经约 700ms 防抖后提交；一旦检测到持久登录白名单收紧或工作模式（`desktopTarget`/`workMode`）切换，Broker 立即封闭对应派发门并广播 `applying: true`（分别标记 `WCU_BROWSER_SIGNIN_APPLYING`、`WCU_DESKTOP_SWITCHING`）。随后串行调用受影响域的 `applyConfig(next)`，汇总规范点分路径 `restartRequired`，最后原子发布新快照、`configRevision`、指纹与 `sharedConfig`（不含密钥与原始环境变量）。若 `applyConfig` 失败，受影响路径保持受限直至恢复一致快照。
- **桌面仲裁与 `off` 直连同构**：`runTransaction({ immediate: true }, run)` 忙时立即返回 `COMPUTER_USE_BUSY`；`quiet` 前台输入在租约外执行 `waitForSafeMoment`，升级后持新租约复验目标与写代次。当 `concurrency.brokerMode = 'off'` 时，`createDirectAdapter` 在进程内复用同一组域 Handler 与原生锁，返回 `brokerPid: null` 与本地代次。公共工具保留 `COMPUTER_USE_BUSY`、`COMPUTER_USE_CANCELLED`、`COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED`；内部诊断使用 `WCU_BROKER_VERSION`、`WCU_BROKER_STALE_GENERATION`、`WCU_BROKER_SCOPE`、`WCU_BROKER_DEADLINE`、`WCU_BROKER_DISCONNECTED`。

### 四域操作表

| 域 | 操作与输入 / 输出契约 |
| --- | --- |
| `desktop` | `tool.call(ToolCall) -> ToolResult`（调用 `createBrokerDesktopExecutor`，支持健康缓存与独占批量）；`lease.status({}) -> { busy, queued, writeGeneration }`；`lease.acquire({ target, mode, wait }) -> { ticket, writeGeneration } \| null` 与 `lease.release({ ticket }) -> { released }`（供 WSLg 原生段按 FIFO 借用，禁止插队）；`consent.show({ attemptId, channel:'native', prompt }) -> { outcome }`。 |
| `browser` | `workspace.resolve({ browserSession }) -> { workspaceId, workspaceGeneration }`、`workspace.close({ workspaceId }) -> { closed }`、`discovery.list({ includeInvisible?, sessionCapabilities }) -> { tabs, candidates }`、`health({}) -> JsonObject`、`target.resolveApproval({ name, arguments, sessionCapabilities }) -> BrowserApprovalTarget \| null`、`recording.start(ToolCall)` / `recording.stop(ToolCall)`、`tool.call(ToolCall) -> ToolResult` 及 §7 的 `replay.*`。按物理控制器、连接代次与目标排队，允许合并同一物理附着并逐前端独立核验授权。 |
| `vision` | `parse(VisionParseRequest) -> { controls: JsonObject[], device: 'cuda' \| 'cpu', parserGeneration: Generation }`、`status({ backendKey }) -> { running, queued, parserGeneration }`。每个真实后端维护单一串行解析器与默认最多 8 名 FIFO 等待者，队满返回 `WCU_VISION_QUEUE_FULL`，总时长上限 15 分钟。纯像素计算在桌面锁外执行，点击前仍复验图像、窗口与目标；保持 2 分钟空闲回收、取消终止与 CPU 回退。 |
| `activity` | `publish(ActivityFrame) -> { accepted, seq }`、`clear({ turnId }) -> { cleared }`，按 §6 聚合与展示。 |

```ts
type VisionBox = [number, number, number, number] // 归一化 [left, top, right, bottom]
type VisionParseRequest = {
  backendKey: string,
  image: { kind: 'base64', data: string },
  bounds: { x: number, y: number, width: number, height: number }, imageScale: number,
  region?: VisionBox, knownControls: VisionBox[], words: { text: string, box: VisionBox }[],
  mode: 'auto' | 'explicit'
}
```

桌面采样侧在边界读取 PNG 字节并转为 Base64 进入视觉域，解码后校验 PNG 文件头且上限 24 MiB。外部 `imageMode`（`inline` / `file`）与视觉域内部入参相互独立。

## 4. 授权快照、目标复验与安全边界

```ts
type SerializedApprovalGrants = {
  launches: string[], fileUrls: string[], connectTargets: string[], userTabs: string[],
  uploads: JsonObject[], workflows: JsonObject[],
  workflowActions: JsonObject[], guardedActions: string[]
}
type ToolCall = {
  name: string, arguments: JsonObject, targetRef?: TargetRef | JsonObject,
  grants: SerializedApprovalGrants | null, sessionCapabilities: SessionCapabilities,
  browserNativeConsent?: boolean
}
```

- **单次调用最小权限投影**：应用层认证后按单次工具调用、请求 `Scope` 与目标投影 `ToolCall`。`uploads`/`workflows`/`workflowActions` 分别对应策略中的 `uploadEntries`/`workflowRunEntries`/`workflowActionEntries`，字符串数组保留 `launches`/`fileUrls`/`connectTargets`/`userTabs`/`guardedActions`。批量子步仅获得自身绑定的授权子集。会话能力始终与全局配置天花板取交集。仅 `b…:connect` 原生许可分支允许 `browserNativeConsent: true`，仍须通过浏览器侧本地同意与目标复验。
- **浏览器审批目标防漂移（TOCTOU）**：`target.resolveApproval` 返回 `BrowserApprovalTarget`（含 `kind`、`browser`、`browserTab`、`document`、`generation`、`elementId`、`workspaceGeneration`、`url`、`documentVersion`、内部 `targetRef` 与 `policyTabs`）。应用层在审批前与批准后复查目标指纹及上传/工作流元数据；浏览器域在派发前于目标租约内再次比对，任何 origin 或文档代次漂移即拒绝执行。发现与健康视图严格按 `Scope` 过滤，防止跨连接泄露私有标签或候选浏览器。
- **原生审批弹窗槽（`consent.show`）**：通过认证域帧传递 `prompt: { title, message, allowLabel, denyLabel, locale: 'zh' | 'en' | 'ru', timeoutMs: number }`。Broker 以 `attemptId` 与 `Scope` 在内存登记短队列显示槽，取 `prompt.timeoutMs` 与请求剩余预算较小者，保持桌面→原生输入锁顺序与 `pendingNativeConsent` 登记。结果为 `allow | deny | timeout | cancelled | unavailable`，必须确认 helper 进程关闭后才清理显示槽，弹窗文案不落日志。
- **隐私档位边界**：`privacy.discovery = 'anonymous'` 在窗口发现、错误候选与混合路由上执行匿名投影，匿名引用仍可正常定向操作。`privacy.windowCapture` 在 `screenshot`、`snapshot`、`ocr` 与视觉复验共同采样点强制执行 `standard` / `no-occluded-fallback` / `print-window-only` 三档策略，严格档无法获取合法无遮挡像素时明确失败。

## 5. 双时代回环 Streamable HTTP 与多实例诊断

- **入口与互斥**：生产入口为 `computer-use-mcp serve --http [--host 127.0.0.1|::1] [--port 0..65535] [--protocol=legacy|modern]`（默认 `127.0.0.1`、端口 `0`、`legacy`），与 `--stdio` 互斥；`node mcp/server.mjs --http ...` 路由至同一启动器。就绪后在 stderr 打印监听 URL。收到停止信号或同用户 `http stop --instance <id>` 时，先停止接纳新请求，再异步关闭活跃应用会话、传输监听器并注销端口。
- **配对与账本**：`http pair --name <label> [--out <private-file>]` 生成唯一 `clientId` 与 32 字节无填充 base64url Bearer 令牌，单次输出至 stdout 或以私有权限、拒覆盖方式原子写入 `--out` 文件。`http list` 只读返回 `clientId/label/createdAt/revokedAt`。`<controlRoot>/http-pairings.json` 通过 `<controlRoot>/http-pairings.lock` 原子更新，全链路采用当前用户私有权限；`tokenDigest` 为完整 Bearer UTF-8 字符串的小写 64 字符 SHA-256，校验使用恒时比较，账本损坏或不可读时拒绝放行：

```json
{
  "v": 1,
  "pairings": [
    {
      "clientId": "example",
      "label": "Example client",
      "tokenDigest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "createdAt": 0,
      "revokedAt": null
    }
  ]
}
```

- **撤销级联与兜底**：`http revoke <clientId>` 先原子写入 `revokedAt`，再经实例私有 token 向同控制根存活 HTTP 实例发送 `http.revoke { clientId }`（终止该安装所有 SSE 流、反向请求与应用会话，返回 `{ closedSessions }`），若 Broker 存活则同步通过 `local-management` 发送 `revokePrincipal`。HTTP 监听器与 Broker 在每次接纳/派发前均核验实时账本，并结合文件监视与 ≤1s 周期复读兜底主动关闭漏通知通道。撤销后的下一次 HTTP 请求直接返回 `401`（`WWW-Authenticate: Bearer`）。
- **传输边界与 UI 隔离**：仅 `/mcp` 接受合法请求，未知路径 `404`、不支持方法 `405`、不支持媒体类型 `415`、非法头或会话参数 `400`。`Host` 必须精确匹配真实回环地址与端口，拒绝代理转发头（`X-Forwarded-*`、`Forwarded`、`X-Real-IP`），Origin 仅允许缺省（本机客户端）或同端点 Origin，跨站 `Sec-Fetch-Site` 同样返回 `403`。端口绑定遵循 `hostPorts.setPending(true)` → 绑定并注册端口 → 清 pending → 对外就绪的顺序。管理 UI 运行在独立监听器与路径下，强制 `x-wcu-request` 与 `x-wcu-session`，MCP Bearer 与 UI 会话令牌相互拒绝（UI 收到 `Authorization` 返回 `403 WCU_CROSS_TOKEN_REJECTED`）。
- **Legacy HTTP（`mcp/mcp-http-legacy.mjs`）**：协商版本表为 `['2025-03-26', '2025-06-18', '2025-11-25']`（未匹配时回退至 `2025-11-25`；stdio 默认保留含 `2024-11-05` 的四版本）。POST 要求 `Content-Type: application/json`，`Accept` 必须同时接受 `application/json` 与 `text/event-stream`（不满足返回 `406`）；通知/响应返回 `202`，GET 仅提供 SSE。首次认证 `initialize` 建立会话并签发随机 `Mcp-Session-Id`，未知/过期/跨主体会话统一返回 `404`，合法 `DELETE` 结束会话并返回 `204`。SSE 短断支持 `GET + Last-Event-ID` 在同主体同会话同流内重放遗漏事件（每流有界保留最近 256 事件与 60s，游标过期返回 `410`，绝不重派工具）。空闲 15 分钟、DELETE 或撤销时关闭应用会话。
- **Modern HTTP（`mcp/mcp-http-modern.mjs`）**：动态加载锁定的可选依赖 `@modelcontextprotocol/server@2.5.0` 处理 `2026-07-28` Streamable HTTP。不签发 legacy 会话头，携带 legacy `Mcp-Session-Id` 返回 `400`，legacy `DELETE` 返回 `405`。同一配对安装最多保持一个活跃应用会话（15 分钟空闲或撤销释放）；单次请求流断开仅取消该请求及其反向调用，不影响同一安装的其他请求。缺失可选 SDK 时输出明确安装诊断，不影响默认零依赖 stdio 入口。
- **多实例近况诊断（`diagnostics.recent`）**：复用同用户控制通道与 256 KiB 帧上限，返回脱敏后的已完成调用与日志记录：

```ts
type RecentDiagnostics = {
  instanceId: Id,
  calls: {
    tool: string, completedAt: number, durationMs: number,
    outcome: 'ok' | 'error' | 'cancelled' | 'stopped' | 'timeout', errorCode?: string
  }[],
  logs: { loggedAt: number, line: string }[]
}
```

单实例上限 30 条调用与 200 行日志（`durationMs` 由单调时钟计算）。`doctor --instance <id>` 查询指定实例；缺省枚举同控制根全部存活实例并设置逐实例有界超时，归并时附加 `instanceId` 并按时间保留最近 30 条调用与 200 行日志，部分实例失联时保留其余结果与错误说明，二次脱敏后输出或写入 `--export` 文件。

## 6. 活动帧聚合与展示仲裁

```ts
type ActivityFrame = {
  frameVersion: 1, connectionId: Id, principal: Principal, browserSession: string | null,
  turnId: Id, seq: number, updatedAt: number,
  status: 'running' | 'waiting' | 'done' | 'failed' | 'stopped',
  desktopLeaseActive: boolean,
  steps: { label: string, status: 'running' | 'done' | 'failed' }[],
  display?: { mode: 'source' | 'summary', text: string },
  counts: { total: number, completed: number, failed: number }, terminalUntil: number | null
}
```

- **脱敏约束**：前端 `publishActivity` 仅发送脱敏操作标签与计数，最多 8 条步骤（每条 ≤120 字符），可选 `display.text` 上限 512 字符（按有效配置选择 `source` 或 `summary`），禁止携带原始用户提示、截图、URL 查询串、凭据或工具参数。
- **仲裁与时钟**：Broker 按 `(connectionId, turnId)` 要求 `seq` 严格递增并校验 `Scope`、连接存活与合法状态迁移。`desktopLeaseActive` 由 Broker 依据自身租约表核实，新鲜度与 20s 终态展示均以 Broker 本地单调接收时间计算。展示优先级为：持有桌面租约的活动帧 → 最近收到的其他活动帧 → 最近终态帧（同时间按 `connectionId/turnId` 确定排序）。无新活动 30s 后结束当前槽位，各槽终态仅清理自身，不覆盖其他前端；指示器 `indicator.idleMs` 保持独立。
- **唯一写者与外部文件兼容**：Broker 是 `ProgressFrame` 与布局文件的唯一写者。前端断连时撤销其活动帧，已确认终态可保留至原截止时间。直连模式下显式 `WCU_ACTIVITY_FILE` 保持原外部读源；Broker 模式下仅所属前端读取该文件并经同一脱敏规则发布至自身槽位，不覆盖用户文件也不替代其他连接。

## 7. 浏览器与工作流回放独占租约

```ts
type TargetRef = { controllerId: Id, controllerGeneration: Generation, targetId: string, documentVersion: number }
type PersonalReplayGrant = {
  operation: 'run', name: string, digest: string, expectedOrigin: string, allowedOrigin: string,
  riskySteps: number[], personalReplay: true, browserSource: 'extension', tabKey: string,
  browserKey: string, connectionId: string, tabGeneration: string, tabOrigin: string, documentVersion: number
}
type ReplayRequest = {
  target: TargetRef, workflowName: string, revision: string, digest: string, recordingId?: Id,
  grants: SerializedApprovalGrants | null, personalGrant?: PersonalReplayGrant,
  sessionCapabilities: SessionCapabilities, needsDesktop: boolean
}
type ReplayStepName =
  | 'click' | 'double_click' | 'move' | 'drag' | 'scroll' | 'type_text' | 'keypress'
  | 'focus' | 'invoke' | 'set_value' | 'wait_for' | 'activate_window'
  | 'navigate' | 'tab.state' | 'element.publish' | 'selector.resolve' | 'input.inspect' | 'click.inspect'
  | 'WCU.workflowTabState' | 'WCU.workflowResolveSelector' | 'WCU.workflowInspectInput'
  | 'WCU.workflowInspectClick' | 'WCU.workflowNavigate' | 'WCU.workflowClick'
  | 'WCU.workflowSetValue' | 'WCU.workflowKeypress'
type ReplayStep = {
  index: number, workflowStepIndex: number | null, name: ReplayStepName,
  arguments: JsonObject, expectedDocumentVersion: number
}
type ReplayResult = { result: Json, documentVersion: number }
interface ReplayHandle {
  leaseId: Id
  target: TargetRef
  assertDocumentVersion(expectedVersion: number): Promise<void>
  step(input: ReplayStep): Promise<ReplayResult>
  capture(input: { options: JsonObject, expectedDocumentVersion: number }): Promise<ReplayResult>
}
// mcp/browser-broker-domain.mjs 导出供工作流执行器使用的进程内门面
withExclusiveTarget<T>(
  adapter: DomainAdapter, request: ReplayRequest, ctx: RequestContext,
  run: (lease: ReplayHandle) => Promise<T>
): Promise<T>
```

- **域操作与排他队列**：浏览器域暴露 `replay.acquire`、`replay.step`、`replay.assert`、`replay.capture` 与 `replay.release({ leaseId, outcome: 'ok' | 'error' | 'cancelled' })`。租约期限继承顶层请求的单调预算（上限 15 分钟），并共享物理目标队列：接纳时若有排队或在途写操作立即返回 `COMPUTER_USE_BUSY`，可等待在途只读操作完成。租约生效期间拒绝同目标外部派发，单次顶层回放计入 1 次在途配额。
- **文档代次与授权绑定**：工作流身份由 `workflowName/revision/digest` 组成并绑定 `Scope` 与物理目标。`documentVersion` 为非负整数，MV3 扩展路径取扩展上报值，专用浏览器路径由浏览器域按控制器/目标代次从 `0` 起随顶层文档更替递增。非预期文档/帧漂移按既有错误终止并返回部分回执。`personalGrant` 必须与同次调用已核准的工作流条目完全一致，浏览器域在授票前与派发边界双重校验 `workflowName/revision/digest`、来源、物理目标、初始 origin、documentVersion 与 `riskySteps`（忽略调用方自带的 `allowRisky`）。步骤白名单严格限定为上述 26 项 `ReplayStepName`，禁止泛化为任意 CDP 命令。
- **混合桌面步骤与清理**：已知包含原生桌面段的回放先等待标签槽位，再获取桌面锁后试取标签，失败立刻归还桌面锁；独占期间临时遇到的原生步骤仅允许非阻塞 `tryAcquire`，无法立即取得时以部分回执结束并释放租约。租约过期返回 `WCU_REPLAY_LEASE_EXPIRED`，`finally` 保证释放，前端断连按 §2.2 统一回收。

## 8. MCP Sampling 与外部 LLM 提供者

```ts
type SampleMessage = (input: {
  systemPrompt?: string,
  messages: { role: 'user' | 'assistant', content: { type: 'text', text: string } }[],
  maxTokens: number, signal: AbortSignal
}) => Promise<{ role: 'assistant', content: { type: 'text', text: string }, model?: string }>
```

- **请求级 Sampling 注入**：仅当当前真实连接已协商出 Sampling（或现代协议等价多轮能力）且反向传输可用时，应用层在构造 `RequestContext` 时注入 `sampleMessage`，并绑定当前已认证连接与原始 typed `requestId`。legacy 传输（含 legacy HTTP SSE 会话）使用独立关联的 `sampling/createMessage` ID 与取消/回包校验；modern 传输使用 SDK 本次请求的反向句柄。句柄仅在父请求生命周期内有效，绝不跨客户端、工作区或请求复用。客户端拒绝、取消、超时或能力缺失分别映射为 `WCU_SAMPLING_DENIED`、`COMPUTER_USE_CANCELLED`、`WCU_SAMPLING_TIMEOUT` 与 `WCU_SAMPLING_UNAVAILABLE`。
- **显式外部 LLM 配置（`llm.*`）**：以下 6 项配置键已纳入 `mcp/settings-schema.mjs` 注册表（共 92 条路径）与管理 UI 校验，默认关闭：

| 配置键 | 类型、默认值与边界 |
| --- | --- |
| `llm.provider` | `'off' \| 'openai-compatible'`，默认 `'off'`。 |
| `llm.endpoint` | URL 或空字符串，默认 `''`。必须为完整 chat-completions HTTPS URL；仅本机字面回环 `127.0.0.1` 或 `[::1]` 允许 HTTP，禁止携带用户信息、查询串、片段及重定向。 |
| `llm.model` | 1–128 字符模型名，默认 `''`。 |
| `llm.credentialRef` | `'' \| 'env:WCU_LLM_API_KEY' \| 'file:llm-key'`，默认 `''`。`file:llm-key` 对应 `<controlRoot>/credentials/llm-key`（UTF-8 单行去首尾空白，拒绝符号链接与宽 ACL）。生产日志、配置导出、诊断、端口与镜像投影均不泄露凭据。 |
| `llm.maxTokens` | 整数 `1..4096`，默认 `512`（进度摘要使用更小的用途上限）。 |
| `llm.timeoutMs` | 整数 `100..30000`，默认 `8000`（受请求及用途剩余预算约束）。 |

- **提供者解析与回退规则**：启用 `openai-compatible` 时必须配置合法 `endpoint` 与 `model`；非本机回环 HTTPS 必须具备可解析的非空凭据，否则抛出 `WCU_LLM_CONFIG_INVALID`。关联请求内的进度摘要（`mcp/progress-summary.mjs`）与学习复盘（`mcp/experience-learner.mjs`）优先使用显式外部 HTTP provider，其次使用本次请求的 `sampleMessage`；若用户或客户端明确拒绝或取消，则不降级改走其他模型。请求外定时学习复盘仅使用显式外部 provider。无可用模型能力时，进度浮窗自动回退至 `source` 原文模式，学习复盘保留待处理状态，手动 `learn review` 入口继续可用。摘要保持 1.5s/10s/8s 节流与最近 8 条窗口，学习复盘保持 `daily`/`weekly`/`tasks20` 调度、至少 5 轮阈值与失败 1 小时退避。
