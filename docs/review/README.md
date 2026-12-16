# Computer Use MCP 回归审查指南

本指南提炼自本仓库多轮功能与集成审查中反复出现的高价值缺陷模式，用于变更前自查、代码评审与发布前定向回归。架构与设计依据见 [架构与技术说明](../design/final-v2.md)、[内部能力清单](../design/parity-matrix.md) 与 [跨模块接口契约](../impl/contracts-m2.md)。

> [!IMPORTANT]
> **实证纪律**：本文件仅提供可复用的检查项与离线复验方法，**不代表任何候选提交的通过结论**。每次审查或发布签收都必须在当前候选提交上实际执行对应命令并记录原始输出，验收记录与台账见 [verification.md](../impl/verification.md) 与 [verification-m2m3.md](../impl/verification-m2m3.md)。

---

## 1. 审查执行纪律与隔离底线

- **绝不触碰真实环境**：离线审查与复现脚本必须显式保持 `WCU_RUN_LIVE_DESKTOP=0`，使用独立临时 `WCU_DATA_DIR`、端口 `0` 回环监听、内存注册表替身与无头/合成夹具，不得操作真实用户桌面、剪贴板、个人浏览器配置或真实 `HKCU` 注册表。
- **不污染工作树**：需要做故障注入或反向突变验证时，在隔离临时副本中执行，并在结束时删除临时目录、核对工作树干净。
- **不以替身自洽代替真实接线**：单元测试的 mock 若伪造了真实模块不存在的字段或方法，会直接掩盖集成断口；涉及跨模块边界的改动必须至少有一条经真实入口（`mcp/server.mjs` / `mcp/cli.mjs`）发出的端到端离线验证。

---

## 2. 高价值回归检查清单

### 2.1 权限策略、审批链与同机权限隔离

| 检查项 | 高危反例与常见漏检点 | 必查代码入口 | 离线复验 / 突变方法 |
| --- | --- | --- | --- |
| 多轮审批快照冻结（TOCTOU） | 第一轮展示待审批工作流或上传文件后，目标在两轮交互间隙被替换；若第二轮重建快照而非复用首轮摘要与配置代次，会为新内容签发并消费有效授权。 | [mcp/approval.mjs](../../mcp/approval.mjs)、[mcp/standalone-runtime.mjs](../../mcp/standalone-runtime.mjs)、[mcp/policy.mjs](../../mcp/policy.mjs) | 使用 modern stdio 多轮夹具，在首轮请求与第二轮接受之间替换工作流/文件内容，断言拒绝签发授权且不派发。 |
| 白名单单一裁决与硬拒绝优先 | 审批层对启动白名单额外接受 basename 导致放宽匹配；`allowTemporaryPaste=false` 检查了错误参数名（漏查 `method: "clipboard"` 与 `auto`）；`full-access` 绕过硬拒绝。 | [mcp/policy.mjs](../../mcp/policy.mjs)、[mcp/approval.mjs](../../mcp/approval.mjs)、[mcp/server.mjs](../../mcp/server.mjs) | 构造同名异路径启动程序、硬拒绝目标（UIPI/危险 scheme/受保护端口）与 `allowTemporaryPaste: false` 用例，断言硬拒绝始终先行、白名单严格精确匹配。 |
| CLI 预授权与 MCP 规范化一致 | CLI `approve` 按原始 JSON 序列化匹配，而 MCP 执行路径先注入 Schema 默认值并剥离 `plan`/`task`，导致预授权无法命中或缺少目标指纹绑定。 | [mcp/cli.mjs](../../mcp/cli.mjs)、[mcp/control-channel.mjs](../../mcp/control-channel.mjs)、[mcp/server.mjs](../../mcp/server.mjs) | 省略默认字段提交 CLI `approve`，再经 stdio/HTTP 发起工具调用并测试目标变更与急停失效。 |
| 个人浏览器连接 ID 解析一致 | 审批回退正则只匹配纯数字 `b1:connect`，而真实发现返回 16 位十六进制 `b<hex>:connect`，导致合法连接回退失效。 | [mcp/approval.mjs](../../mcp/approval.mjs)、[mcp/catalog.mjs](../../mcp/catalog.mjs)、[mcp/browser.mjs](../../mcp/browser.mjs) | 用真实长度且含十六进制字母的 `b…:connect` ID 覆盖审批回退、拒绝不重试与取消路径。 |
| 同机多用户 ACL 与跨提权 Owner | 1) 回环 UI 直接在 `GET /` 暴露会话令牌导致同机其他账户越权；2) Windows 下新建私有目录/锁/视觉暂存 PNG 仅传 POSIX `0600`/`0700` 而继承父目录 `Users` 读权限；3) 管理员提权会话创建文件 Owner 为 `BUILTIN\Administrators`，非提权进程严格比对 `owner == userSid` 导致二次启动或读账本死锁；4) 本机命名管道客户端发私有 token 前未核验服务端 PID 令牌身份；5) 多 UI 实例共用 `host-ports.json` 时互相覆写。 | [mcp/management-ui.mjs](../../mcp/management-ui.mjs)、[mcp/control-channel.mjs](../../mcp/control-channel.mjs)、[mcp/mcp-http.mjs](../../mcp/mcp-http.mjs)、[mcp/vision-broker-domain.mjs](../../mcp/vision-broker-domain.mjs)、[scripts/win-ipc-bridge.ps1](../../scripts/win-ipc-bridge.ps1) | 在显式附带可继承 `Users` 读 ACE 的隔离 NTFS 父目录中创建暂存图像、配对账本与锁，检查最终 DACL；验证 `Authorization: Bearer` 投向 UI 返回 403 `WCU_CROSS_TOKEN_REJECTED`；验证双 UI 实例任意顺序启停不丢失另一端口登记。 |
| Broker 验签负例覆盖 | 仅测正常注册流程时，若将 `validSecret` 改为恒返 `true`，全部正例仍可通过，形成认证盲区。 | [mcp/broker-protocol.mjs](../../mcp/broker-protocol.mjs)、[mcp/broker.mjs](../../mcp/broker.mjs) | 在隔离副本对伪造 HMAC、过期 challenge、错误 `managementToken` 与前端越权调用 `shutdown`/`revokePrincipal` 做负例检查。 |

### 2.2 急停（StopBus）、桌面仲裁与崩溃恢复

| 检查项 | 高危反例与常见漏检点 | 必查代码入口 | 离线复验 / 突变方法 |
| --- | --- | --- | --- |
| 发现类与活动终态不消费 `reportedBy` | 急停锁存态下，`health`、`list_windows` 或 `activity` 终态帧误走 `stop.admit()`，不仅导致发现报错，还会提前写入 `reportedBy`，使 30 秒冷却后下一条真实写动作在未向会话报错 `STOPPED` 的情况下静默恢复执行。 | [mcp/server.mjs](../../mcp/server.mjs)、[mcp/broker.mjs](../../mcp/broker.mjs)、[mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs)、[scripts/windows-takeover.cs](../../scripts/windows-takeover.cs) | 在隔离 fixture 中发布急停（确认 `reportedBy === null`），依次调用 `health`、`list_windows` 与发布 `activity` 终态帧，断言均成功且 `reportedBy` 保持 `null`。 |
| 单一 StopBus 真相源 | `brokerMode: "auto"` 下前端保留独立 `StopLedger` 实例，既为每个前端多派生原生进程，又在代次短暂不一致时误报 `COMPUTER_USE_STOPPED_BY_USER`；审批期间急停错误文本偏离统一前缀 `COMPUTER_USE_STOPPED_BY_USER`。 | [mcp/server.mjs](../../mcp/server.mjs)、[mcp/approval.mjs](../../mcp/approval.mjs)、[mcp/stop-ledger.mjs](../../mcp/stop-ledger.mjs) | 模拟 Broker StopBus 与前端状态交互，确认急停错误前缀统一且不额外派生前端原生 stop helper。 |
| 原生审批弹窗握手与优雅释放 | 未等审批进程确认拿到原生输入锁并进入显示边界就提前释放桌面租约；取消/超时直接 `SIGKILL` 持锁 PowerShell 进程，使 `Local\WCU-Input-v1-<SID>` 进入 `WAIT_ABANDONED`，导致下一次合法桌面写误报 `COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED`。 | [mcp/approval.mjs](../../mcp/approval.mjs)、[mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs)、[scripts/windows-uia.ps1](../../scripts/windows-uia.ps1) | 用审批夹具触发取消与超时，确认先走握手与优雅退出 `ReleaseMutex()`，后续正常写不误报中断。 |
| 桌面崩锁回收与 `interrupted` 优先消费 | `DesktopCoordinator` 用 `owner != null` 而非 `liveOwner` 判 `waited`，导致前代写崩溃后的下一次无竞争写（尤其是无窗口目标的 `launch_app` 或坐标写）先撞 `needsValidation` 报 `COMPUTER_USE_BUSY`，而未消费 `state["interrupted"]`。 | [scripts/windows-takeover.cs](../../scripts/windows-takeover.cs)、[mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs)、[mcp/server.mjs](../../mcp/server.mjs) | 模拟写事务已派发后强杀协调器，下一次发起**不传 `revalidate` 或无窗口目标**的写操作，断言确定返回 `COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED` 且清除磁盘标记。 |
| 租约接缝防派生野后端 | `services.desktop.tryAcquire` 丢失 `lease.dispatch`，或 `createBrokerDesktopExecutor` 缺失 `waitForSafeMoment`，导致 `health`/`list_windows`/`quiet` 输入绕过 `DesktopArbiter` 直接派生未受管的 `windows-uia.ps1`。 | [mcp/broker.mjs](../../mcp/broker.mjs)、[mcp/server.mjs](../../mcp/server.mjs)、[mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs) | 在隔离副本用报错桩替换 `scripts/windows-uia.ps1`，经真实 `createBrokerDesktopExecutor` 调用 `health`、`list_windows` 与 `quiet` 前台动作，断言零野进程派生。 |
| 让路、长超时、隐藏桌面与剪贴板恢复 | 1) `waitForSafeMoment` 放在租约内阻塞并发只读；2) 租约默认 30s 硬截断 `wait_for(60s)` / `snapshot(40s)` 或丢失 `error.backendTimeout = true` 破坏超时补图；3) `desktopMaxWaiters` 配置未透传、`batch` 被在途 `read` 误拒；4) 隐藏桌面 `nativeWindowHandle` 未命中 1s 缓存未刷新；5) `recoverBeforeReady` 未捕获重试 `COMPUTER_USE_CLIPBOARD_CLEANUP_PENDING`；6) 剪贴板 DPAPI 恢复忽略 `sequence` 绑定。 | [mcp/server.mjs](../../mcp/server.mjs)、[mcp/desktop-arbiter.mjs](../../mcp/desktop-arbiter.mjs)、[scripts/windows-takeover.cs](../../scripts/windows-takeover.cs)、[scripts/windows-clipboard.cs](../../scripts/windows-clipboard.cs) | 逐项用隔离夹具验证锁外等待、45s `wait_for`、配置 `desktopMaxWaiters=2` 限流、`recoverBeforeReady` 首试异常次试成功，以及运行 `test/m2/native/hard-exit.mjs`。 |

### 2.3 并发隔离、浏览器与跨传输一致性

| 检查项 | 高危反例与常见漏检点 | 必查代码入口 | 离线复验 / 突变方法 |
| --- | --- | --- | --- |
| 传输与模式装配等价（`stdio` vs `http`、`auto` vs `off`） | 1) HTTP 入口漏接 `approval`（连 `full-access` 也全部报 `WCU_APPROVAL_REQUIRED`）、漏接 `activity` 或 `routeLocal`（仅浏览器模式下 `batch` 工作流/经验库报 `TOOL_DISABLED_IN_SETTINGS`，双开模式误路由至 Broker 孤立状态）；2) `executeBrokerBrowserBatch` 漏传 `defaultEnabled: "on"`，导致 `session.defaultEnabled: "off"` + 显式开启会话后 `off` 与 `auto` 行为分叉；3) `createLocalDomainAdapter.subscribeConfig` 漏推 `applying/blocked` 热收紧状态。 | [mcp/cli.mjs](../../mcp/cli.mjs)、[mcp/server.mjs](../../mcp/server.mjs)、[mcp/broker.mjs](../../mcp/broker.mjs) | 通过真实 `serve --http`（legacy/modern）与 `stdio` 分别在 `auto`/`off`、仅浏览器、`session.defaultEnabled: "off"` 与 `approvalMode: "full-access"` 组合下执行真实 `tools/call`。 |
| 混合发现与跨主体状态隔离 | 1) `health`/`list_windows` 在 Broker 内误起第二套 `BrowserLane` 导致丢失前端标签或具名工作区报错；2) 多主体/多连接共享 `TreeDeltas`、`nativeAffinity` 或同 `turn` 的 `ActivityFrame` 工作区计数串扰；3) 工作区关闭、TTL 或断连未清理 `ScopedStateStore`（如方法名拼错被可选链吞掉）。 | [mcp/server.mjs](../../mcp/server.mjs)、[mcp/scoped-state.mjs](../../mcp/scoped-state.mjs)、[mcp/activity.mjs](../../mcp/activity.mjs)、[mcp/browser-workspaces.mjs](../../mcp/browser-workspaces.mjs) | 双主体交替调用 `accessibility_tree` 并交叉传对方 `treeDeltaBase` 断言未命中；同连接跨工作区交错记录动作并测试显式关闭/TTL 后同名重开 `recent` 为空。 |
| 浏览器截止时间、审批与资源回收 | 1) `deadline` vs `deadlineAt` 字段名不一致导致标签队列永不超时；2) 具名工作区对 `user` 个人标签无限重复审批、对外部 `configured` 标签永久死锁；3) `close()` 失败遗留已 `aborted` 僵尸工作区；4) `BrowserProcessSlots.reap()` 永不回收崩溃遗留的 `intent` 槽位；5) 回放租约与临时桌面票据在取消/超期时未登记或漏出 `try/finally`；6) WSLg 本地域未订阅 Broker 已提交共享策略。 | [mcp/browser-target-queue.mjs](../../mcp/browser-target-queue.mjs)、[mcp/browser-workspaces.mjs](../../mcp/browser-workspaces.mjs)、[mcp/browser-profile-lock.mjs](../../mcp/browser-profile-lock.mjs)、[mcp/browser-broker-domain.mjs](../../mcp/browser-broker-domain.mjs)、[mcp/browser.mjs](../../mcp/browser.mjs) | 注入短 `WCU_BATCH_BUDGET_MS` 验证阻塞队列准时 `BROWSER_TIMEOUT`；注入 `close()` 瞬时失败与 `intent` 崩溃槽位检查配额回收；注入取消与超期验证临时桌面票据 `release` 必被调用。 |
| Legacy / Modern HTTP 协议细节 | Legacy SSE 的 60s 窗口仅在流结束后检查，导致长阻塞**活跃流**的陈旧游标返回 `200` 而非 `410`；Modern HTTP 接受旧版 `Mcp-Session-Id` 或 `DELETE`；已撤销配对在丢控制通知后未在 1s 内由账本兜底切断。 | [mcp/mcp-http.mjs](../../mcp/mcp-http.mjs)、[mcp/mcp-http-legacy.mjs](../../mcp/mcp-http-legacy.mjs)、[mcp/mcp-http-modern.mjs](../../mcp/mcp-http-modern.mjs) | 在工具尚未结束时断开 POST SSE、等待超过 TTL 后持旧 `Last-Event-ID` 发起 GET 断言返回 `410` 且工具仅派发一次；核对撤销后新请求 401 与存活流终止。 |

### 2.4 配置、热更新、WSL2 投影与持久化原子性

| 检查项 | 高危反例与常见漏检点 | 必查代码入口 | 离线复验 / 突变方法 |
| --- | --- | --- | --- |
| 受管配置锁与空值投影 | 全量 `config reset` 清空了 `policy.lockedSettings` 或其锁定值；被锁定的空白名单在环境投影中被省略，启动时回落继承进程旧环境变量导致绕过锁。 | [mcp/config.mjs](../../mcp/config.mjs)、[mcp/settings.mjs](../../mcp/settings.mjs)、[mcp/server.mjs](../../mcp/server.mjs) | 锁定 `policy.mode` 与空白名单后执行全量 `reset`，并在带旧 `WCU_ALLOWED_*` 环境变量的 stdio 进程中核对实际分类结果。 |
| 热重载代次应答与静态常量残留 | 并发候选 B 在防抖期被候选 A 的 `finally` 提前结算；`browser.enabled`、`concurrency` 或 `failsafe.cornerEnabled` 在启动时被拷贝为静态常量，热改后不生效。 | [mcp/config.mjs](../../mcp/config.mjs)、[mcp/standalone-runtime.mjs](../../mcp/standalone-runtime.mjs)、[mcp/server.mjs](../../mcp/server.mjs) | 并发提交两次热改并校验各自 Promise 结算时的已提交值；覆盖从禁用热启、配置文件删除及并发配额动态生效。 |
| WSL2 路径投影与隐式路径隔离 | `projectConfigToEnv` 在无 WSL 标记的新投影对象上调转换器导致漏转路径与缺失 `WSLENV`；无显式配置时把 Linux 默认配置路径当成 `--config` 覆盖传给 Windows Broker。 | [mcp/data-paths.mjs](../../mcp/data-paths.mjs)、[mcp/config.mjs](../../mcp/config.mjs)、[mcp/broker-client.mjs](../../mcp/broker-client.mjs) | 在模拟 WSL2 环境下检查投影后的 `WCU_DATA_DIR` 与 `WSLENV /w`（不含旧 `/p`），并验证无配置启动不向 Broker 传 Linux 隐式路径。 |
| Windows NTFS 并发认领与先写后删 | 1) Windows NTFS 上多进程并发 `fs.rename` 同一源文件可出现多次成功，导致一次性引用或删除令牌重复消费；2) `open('wx')` 后崩溃留下空锁或 `.pending-*` 临时文件永不清理，或两恢复者竞争误删第三者新锁；3) 草稿发布先写工作流再写收据、或 `settleTurn` 先删 `calls.jsonl` 再写 staging 凭据，中途失败导致无法幂等重试或丢账；4) 配置迁移存在性检查与可覆盖写分离导致覆盖并发新数据；5) 视觉图像仓在异步 I/O 后才计配额，`close()` 不等在途写入。 | [mcp/workflow-refs.mjs](../../mcp/workflow-refs.mjs)、[mcp/test-cases.mjs](../../mcp/test-cases.mjs)、[mcp/experience.mjs](../../mcp/experience.mjs)、[mcp/learned-index.mjs](../../mcp/learned-index.mjs)、[mcp/policy.mjs](../../mcp/policy.mjs)、[mcp/config.mjs](../../mcp/config.mjs)、[mcp/vision-broker-domain.mjs](../../mcp/vision-broker-domain.mjs) | 运行多进程 32 路并发认领（`test/m1-workflow-claims.mjs`）；在收据写前、staging 写前、发布前各点注入失败验证幂等恢复；并发以 `maxEntries=1` 暂存两张 PNG 并与 `close()` 竞跑。 |

### 2.5 脱敏隐私、打包闭包与门禁真实性

| 检查项 | 高危反例与常见漏检点 | 必查代码入口 | 离线复验 / 突变方法 |
| --- | --- | --- | --- |
| 活动帧与诊断全量脱敏 | `ActivityFrame` 仅剥离 URL `query`/`fragment` 而保留 `https://user:pass@host` 中的凭据；诊断导出或配置摘要泄漏外部 LLM 凭据或本机用户名路径。 | [mcp/activity.mjs](../../mcp/activity.mjs)、[mcp/diagnostics.mjs](../../mcp/diagnostics.mjs)、[mcp/config.mjs](../../mcp/config.mjs) | 构造含合成 URL userinfo、query、Bearer 与 API Key 的标签和日志，断言序列化帧与导出诊断中零残余。 |
| 打包清单、4 个 DLL、两个辅助程序与扩展状态 | `package.json:files` 混入通配符、非白名单文档或测试目录；修改 C# 后忘重编预编译 DLL；`prepareBrowserExtension` 在全部浏览器注册表写入失败时仍报告 `prepared: true`。 | [package.json](../../package.json)、[scripts/check-build.mjs](../../scripts/check-build.mjs)、[scripts/build-native.ps1](../../scripts/build-native.ps1)、[mcp/browser-extension-install.mjs](../../mcp/browser-extension-install.mjs) | 运行 `npm run check:pack` 与 `scripts/build-native.ps1 -Check`；用始终失败的内存 `reg` 替身验证扩展准备如实报告失败。 |
| 防止门禁假绿与分档绕过 | 1) 严格门禁中缺可选 `@modelcontextprotocol/server@2.5.0` 时把跳过的互操作项记为 `PASS`；2) 集成门禁仅靠文件存在或硬编码 `toolResultOk: true` 过关；3) `WCU_TEST_SUITES` 绕过 `--tier=zero-desktop` 安全护栏；4) 在无 `.git` 的归档/tarball 副本跑测试时误把测试目录判为正式安装而探测真实 `%LOCALAPPDATA%`。 | [test/run-tests.mjs](../../test/run-tests.mjs)、[test/m1-gates.mjs](../../test/m1-gates.mjs)、[test/m2-gates.mjs](../../test/m2-gates.mjs)、[test/m3-gates.mjs](../../test/m3-gates.mjs) | 审查新增/改动门禁的子断言与退出码逻辑；检查 `WCU_TEST_SUITES` 叠加 `--tier=zero-desktop` 不得越界；在隔离解包 tarball 上跑零 `node_modules` 烟测。 |

---

## 3. 标准回归验证顺序

以下命令均在仓库根目录直接执行：

1. **打包与原生完整性**：
   - `npm run check:pack`
   - `powershell -NoProfile -File scripts/build-native.ps1 -Check`
2. **工具目录、Schema 与负例防线**：
   - `npm run test:parity`
   - `npm run test:parity:negatives`
3. **零桌面安全全集**：
   - `npm run test:safe`
4. **分阶段离线严格门禁**：
   - `npm run test:m1:strict`
   - `npm run test:m2:strict`
   - `npm run test:m3:strict`
5. **上下文与性能基准**：
   - `npm run bench:golden`
6. **按改动域选跑的专项压力与基准**（适用范围见 [browser-performance.md](../impl/browser-performance.md)）：
   - `node test/browser-read-pressure.mjs`
   - `node test/m2/broker/contracts.mjs --leak-60s`
   - `npm run bench:startup` · `npm run bench:broker` · `npm run bench:browser` · `npm run bench:firefox`

**实机验收边界**：涉及真实桌面输入、剪贴板、物理 `Esc`、多屏 DPI、真实扩展安装与外部客户端互操作的检查项，不得以离线门禁替代；须在授权独享 Windows 会话中显式设置 `WCU_RUN_LIVE_DESKTOP=1` 单独执行并登记签收结论。
