# 扩展架构模块说明与分层门禁规范（M2 / M3）

本文档说明 Computer Use MCP 在基础运行层（[基础运行层模块说明](workplan.md)）之上构建的扩展架构模块（M2 多前端共享 Broker、回环 Streamable HTTP、个人浏览器与 MV3 扩展、本地视觉队列、独占回放租约；M3 Firefox BiDi 并发、Sampling 与外部 LLM 摘要/复盘、双语管理控制台、受管自更新与原生测试钩子隔离），并定义 **§4 分层验收门禁规范**。

- 系统架构与公开契约：[独立架构设计](../design/final-v2.md)
- 完整能力索引：[内部功能清单](../design/parity-matrix.md)
- 跨进程与域接口契约：[系统内部接口契约](contracts-m2.md)
- 完整验收步骤与实机清单：[全量分层验收手册](verification-m2m3.md)
- 启动与浏览器并发实测：[浏览器并发与性能实测](browser-performance.md)

## 1. 扩展能力实现覆盖总览

以下能力均已在当前代码库实现并纳入对应离线门禁或授权实机清单。配置注册表共 **77 条路径**（`mcp/settings-schema.mjs`），包含 **43 个可持久化客户端设置**与 **2 个临时命令令牌**（`progressPreviewToken`、`previewToken`）。

### 1.1 Broker、原生桌面与隐藏桌面

| 能力领域 | 内部编号索引 | 当前实现入口与行为要点 |
| --- | --- | --- |
| Windows Broker 与 WSL2 互操作桥 | `C-075`、`ENV-034` | `mcp/broker.mjs`、`mcp/broker-client.mjs`、`mcp/broker-protocol.mjs` 与 `scripts/win-ipc-bridge.ps1` 实现同用户多前端共享单一 Broker（Named Mutex 选主、单调代次、36 MiB NDJSON 线协议、双凭据 HMAC 校验、共享配置指纹与热更新门禁）。跨前端持有隐藏桌面宿主与共享 StopBus。 |
| 隐藏桌面与原生低打扰交互 | `C-064`、`C-074`、`C-155`、`ENV-033`、`ENV-040`、`ENV-043`–`ENV-046` | `mcp/background-desktop.mjs`、`scripts/background-desktop.ps1` 与 `scripts/windows-uia.ps1` 提供隐藏桌面 Job 生命周期、平滑指针 `GlideCursor`、角落急停参数化配置（MCP 默认关闭、支持显式开启）及 stderr 追踪日志。 |
| 共享进度浮窗、指示器与三语提示 | `C-159`、`C-160`、`C-161`、`C-163`、`CFG-027`、`CFG-029`–`CFG-037`、`CFG-042`、`CFG-055`、`ENV-014`–`ENV-016` | `mcp/takeover.mjs`、`mcp/overlay-strings.mjs` 与 `scripts/windows-takeover.cs` 实现 Broker 唯一写者的 `ProgressFrame` 与 `PointerFrame`、1.8s 提示条预览与 60s 浮窗预览、拖拽布局持久化与负坐标回读、中/英/俄三语及系统语言回退。 |
| 硬终止剪贴板恢复与原生缓存 | `C-181`、`ENV-041` | `scripts/windows-clipboard.cs`、`scripts/native-loader.ps1` 与 `mcp/desktop-arbiter.mjs` 实现独立 NTFS 原生缓存、4 个预编译 DLL 源码哈希校验、`WCU_DISABLE_PRECOMPILED` 开发回退，以及基于 Windows DPAPI CurrentUser 加密与短 TTL 的硬崩溃剪贴板状态安全恢复。 |
| PowerShell 7 OCR 桥接与测试钩子隔离 | `C-047`、`ENV-087`–`ENV-092` | `scripts/windows-uia.ps1` 支持 `pwsh` 自动拉起单次 PowerShell 5.1 `-OcrReader` 桥接。全部测试态变量（worker 空闲超时、禁用接管、StopBus 测试组、窗口定位及安全等待上限覆盖）仅在 `NODE_ENV=test` 下生效，生产态一律忽略。 |

### 1.2 浏览器共享控制器、MV3 扩展与 Firefox BiDi

| 能力领域 | 内部编号索引 | 当前实现入口与行为要点 |
| --- | --- | --- |
| 持久登录与按站域名隔离 | `C-098`–`C-101`、`C-111`、`CFG-018`–`CFG-021`、`ENV-056`–`ENV-059` | `mcp/browser-signin-policy.mjs`、`mcp/browser-signin-store.mjs`、`mcp/browser-profile-lock.mjs`、`mcp/public-suffix-list.mjs` 与 `mcp/browser-check.mjs` 实现按站独立/隔离 profile、跨站与弹窗围栏、热收紧即时阻断、外置 MPL-2.0 PSL 解析、活跃 profile 拒删与两步清理令牌。 |
| 个人浏览器 CDP 与 MV3 扩展域 | `C-102`–`C-108`、`C-187`、`CFG-022`–`CFG-024`、`ENV-060`–`ENV-069` | `mcp/browser-broker-domain.mjs`、`mcp/browser-extension.mjs`、`mcp/browser-extension-install.mjs`、`extension/**`、`extension-host/{host.mjs,browser-host.cs}` 实现多前端共享单一 MV3 监听与个人 CDP 控制器、按物理目标 FIFO 排队、源级授权与撤权、MCP 任务标签组、按源站过滤任务下载及库审查单次消费。 |
| 独立扩展身份与受控自动准备 | `C-103`、`C-104`、`C-187` | 扩展采用独立开发版 ID（`egojadnfbihmhoigbhnplgicggnjpkde`，由 `extension/manifest.json` 公钥派生）、Native Messaging 宿主名 `com.wcu.computer_use`、HMAC 域 `wcu-browser-v1`、`WCU.*` 协议方法与 `globalThis.wcuPageOperations`。支持默认管道/密钥/状态自动投影、`WCU_BROWSER_EXTENSION_SETUP=0/1` 控制与手动 `browser extension install|status|uninstall`，安装与卸载严格仅操作本项目登记项。 |
| 工作流扩展录制与独占回放 | `C-115`、`C-116`、`C-121` | `mcp/workflow-recorder.mjs`、`mcp/browser-broker-domain.mjs` 与 `extension/sw.js` 实现基于 `documentVersion` 的文档漂移守卫与 26 项白名单步骤的 `withExclusiveTarget` 独占回放租约。 |
| Firefox WebDriver BiDi 并发 | `C-109`、`ENV-055` | `mcp/browser-bidi.mjs` 与 `mcp/browser-bidi-dom.mjs` 实现每连接独立 BiDi 会话下的多标签并发重叠执行、浏览器内节点筛选、输入释放成对隔离、上下文隔离及外部 `WCU_BROWSER_BIDI_URL` 端点/旧版降级。 |

### 1.3 本地视觉解析器与图像回验

| 能力领域 | 内部编号索引 | 当前实现入口与行为要点 |
| --- | --- | --- |
| Broker 视觉队列与模型资产 | `C-131`–`C-138`、`CFG-005`–`CFG-007`、`ENV-002`、`ENV-003`、`ENV-076`–`ENV-079` | `mcp/vision-broker-domain.mjs`、`mcp/visual-controls.mjs`、`mcp/vision-check.mjs` 与 `scripts/{visual-controls,vision-parser,vision_glyphs}.py` 实现每真实后端单一串行解析器与有界 FIFO 队列（默认最多 8 名等待者，队满返回 `WCU_VISION_QUEUE_FULL`）、纯像素推理移出桌面锁、TorchScript/Florence-2/Segoe MDL2 字形模板检测、五文件哈希校验、CPU/CUDA 自动选择与回退、2 分钟空闲回收，以及点击前像素与目标复验（`Confirm-VisualPoint`）。 |

### 1.4 工作流、活动、学习复盘与进度摘要

| 能力领域 | 内部编号索引 | 当前实现入口与行为要点 |
| --- | --- | --- |
| 工作流与经验笔记统一管理 | `C-113`、`C-114`、`C-117`–`C-126`、`C-129`、`C-130`、`ENV-071`–`ENV-075` | `mcp/test-cases.mjs`、`mcp/workflow-schema.mjs`、`mcp/workflow-refs.mjs`、`mcp/devtools-importer.mjs`、`mcp/experience.mjs`、`mcp/experience-learner.mjs`、`mcp/learned-index.mjs` 与 `mcp/scoped-state.mjs` 统一 CLI、管理 UI 与工具执行器的底层存储，强制锁内修订校验、两步原子删除、`sourceStamp` 双语意图检索与连接级轨迹隔离。 |
| 活动帧聚合、Sampling 与外部 LLM | `C-127`、`C-128`、`C-162`、`C-171`、`CFG-026`、`CFG-028`、`CFG-051`、`CFG-052` | `mcp/activity.mjs`、`mcp/progress-summary.mjs`、`mcp/experience-learner.mjs` 与 `mcp/config.mjs` 实现可信轮次首调计划门禁、Broker 侧脱敏活动帧仲裁、关联请求的 MCP Sampling 反向调用与 6 项 `llm.*` 外部 OpenAI-compatible 提供者配置、1.5s/10s/8s 摘要节流与 `daily`/`weekly`/`tasks20` 定时复盘调度（无可用模型时自动回退至 `source` 原文模式）。 |

### 1.5 双时代回环 HTTP、双语管理控制台、诊断与自更新

| 能力领域 | 内部编号索引 | 当前实现入口与行为要点 |
| --- | --- | --- |
| 双时代回环 Streamable HTTP | `C-176`、`C-183`、`C-185`、`CFG-003` | `mcp/mcp-http.mjs`、`mcp/mcp-http-legacy.mjs`、`mcp/mcp-http-modern.mjs` 与 `mcp/cli-commands/http.mjs` 实现回环专用 legacy（`2025-03-26`/`2025-06-18`/`2025-11-25` + SSE 断线重放）与 modern（`@modelcontextprotocol/server@2.5.0` / `2026-07-28`）监听器、Bearer 配对账本、跨进程撤销级联与兜底复读、边界防护及与管理 UI 的强令牌隔离。 |
| 双语本地管理控制台 | `C-188` | `mcp/management-ui.mjs`、`mcp/cli-commands/ui.mjs` 与 `client/strings/{en,zh}.json` 提供独立回环中英文设置页：顶部呈现 **4 组常用设置**，并配套 **可搜索的 7 组高级选项**（支持按完整路径定位 77 条配置），支持逐键校验、防抖批量保存、单项与全局重置、浏览器/扩展/视觉/LLM/浮窗预览/更新向导。 |
| 多实例脱敏诊断与受管自更新 | `C-186`、`C-189`、`CFG-049`、`CFG-050` | `mcp/diagnostics.mjs`、`mcp/cli-commands/doctor.mjs`、`mcp/npm-update.mjs`、`mcp/update-guard.mjs` 与 `mcp/cli-commands/update.mjs` 实现跨同用户存活实例归并最近 30 条脱敏调用与 200 行日志，以及官方/腾讯/淘宝多镜像版本检查、隔离暂存、占用锁检测与失败回滚（默认 `update.check=true`、`update.auto=false`）。 |

## 2. 扩展子系统模块与文件归属

以下按子系统列出当前代码库中的核心文件与对应 M2 / M3 专项测试目录，便于定位改动影响面与回归边界：

| 子系统 | 生产源码路径 | 专项测试路径 |
| --- | --- | --- |
| Broker 与原生桌面 | `mcp/{broker,broker-client,broker-protocol,background-desktop,desktop-arbiter,stop-ledger,takeover,overlay-strings,approval}.mjs`、`scripts/{background-desktop,windows-uia,windows-takeover,native-loader,wcu-data-paths,win-ipc-bridge,build-native}.ps1`、`scripts/{windows-clipboard,windows-takeover}.cs`、`scripts/native/*` | `test/m2/broker/**`、`test/m2/native/**`、`test/m3/native/**` |
| 浏览器、扩展与 BiDi | `mcp/browser*.mjs`、`mcp/{page-values,public-suffix-list,workflow-recorder}.mjs`、`extension/**`、`extension-host/{host.mjs,browser-host.cs}`、`scripts/check-extension-storage.ps1` | `test/m2/browser/**`、`test/m3/bidi/**` |
| 核心入口、配置与策略 | `mcp/{server,entrypoint,cli,standalone-runtime,app-runtime,management-service,config,settings,settings-schema,stdio-config,data-paths,control-channel,control-directory,session-tools,catalog,protocol,tool-executor,mcp-request-context,mcp-stdio-modern,schema-compat,observation-budget,policy,file-lock}.mjs` | `test/m2/core/**`、`test/m2/w0/**`、`test/m3/core/**` |
| HTTP、管理页、诊断与更新 | `mcp/{mcp-http,mcp-http-legacy,mcp-http-modern,management-ui,diagnostics,npm-update,update-guard}.mjs`、`mcp/cli-commands/{http,ui,doctor,update}.mjs`、`client/strings/{en,zh}.json` | `test/m2/transport/**`、`test/m3/operations/**` |
| 本地视觉 | `mcp/{visual-controls,vision-check,vision-broker-domain}.mjs`、`scripts/{visual-controls,vision-parser,vision_glyphs}.py` | `test/m2/vision/**` |
| 工作流、活动与学习 | `mcp/{activity,progress-summary,experience,experience-learner,learned-index,scoped-state,test-cases,workflow-schema,workflow-refs,devtools-importer}.mjs`、`scripts/workflow-local.mjs` | `test/m2/workflow/**`、`test/m3/learning/**` |
| 集成门禁与发布打包 | `package.json`、`package-lock.json`、`.github/workflows/{ci,release}.yml`、`scripts/check-build.mjs`、`docs/design/tools/**`、`docs/wiki/**`、`{README.md,README.en.md,CHANGELOG.md,LICENSE,THIRD_PARTY.md}` | `test/{run-tests,m1-gates,m2-gates,m3-gates,m1-client-matrix,measure-tool-context}.mjs`、`test/m2/integration/**`、`test/e2e/**` |

## 3. 原生构建与发布分发检查点

1. **原生 `.NET Framework 4` 程序集检查点**：任何修改 `scripts/windows-takeover.cs`、`scripts/windows-clipboard.cs`、`scripts/windows-uia.ps1` 内嵌 C#、`scripts/win-ipc-bridge.ps1`、`scripts/win-control-host.cs` 或原生哈希清单的变更，必须在 Windows 上运行 `npm run build:native` 重新生成四个目标 DLL（`wcu-native-netfx.dll`、`wcu-ocr-netfx.dll`、`wcu-clipboard-netfx.dll`、`wcu-takeover-netfx.dll`）、`wcu-ipc-netfx.exe`、`wcu-control-netfx.exe` 及 `scripts/native/manifest.json`，并在同一变更中提交源码与二进制产物。合入前须通过：
   ```powershell
   powershell -NoProfile -File scripts/build-native.ps1 -Check
   npm run check:pack
   ```
   构建与完整性校验不启动任何交互式桌面辅助进程。
2. **分发清单与依赖闭包**：`package.json` 的 `files` 字段仅允许精确相对文件路径（禁止通配符），`wcuPackaging.fileSlots` 声明的 16 个扩展模块插槽均已落地并入包；`dependencies` 与 `peerDependencies` 为空，仅 `@modelcontextprotocol/server@2.5.0` 作为锁定版本的 `optionalDependencies`。默认 stdio 与 CLI 入口的静态导入图仅含 Node.js 内置模块与随包 ESM。项目许可与署名详见 [LICENSE](../../LICENSE) 及 [THIRD_PARTY.md](../../THIRD_PARTY.md)。

## 4. 分层验收与门禁规范

M2 与 M3 门禁编排器（`test/m2-gates.mjs`、`test/m3-gates.mjs`）统一执行三档分层模型，完全基于当前独立仓库运行，从项目根目录直接执行。默认运行 `npm run test:m2:strict` 与 `npm run test:m3:strict` 时强制 `WCU_RUN_LIVE_DESKTOP=0`，仅执行适用离线门禁；M3 自动继承同候选的 W0 / M2 离线门禁。共享开发机与自动化 CI 一律使用分档命令或 `npm run test:safe`，禁止使用宽泛 `npm test` 替代已审核入口。

### 4.1 三档 `--strict` 语义

| 档位 (`tier`) | `--strict` 判定语义 | 允许的运行边界 |
| --- | --- | --- |
| `OFFLINE-ALL-OS` | 所有支持平台（Windows / Linux）均须 `PASS`。夹具缺失、超期、未接线（`PENDING_WIRING`）或断言失败即 `FAIL`。 | 仅使用协议替身、隔离进程、本机回环与无头浏览器夹具；零真实桌面输入、窗口切换或系统剪贴板访问。 |
| `OFFLINE-WIN32-NATIVE` | Windows (`win32`) 必须 `PASS`；非 Windows 平台按实际 `platform` 记录结构化 `SKIP`（`skipCategory: "platform"`）。 | 允许私有命名管道、合成内存位图、DPAPI 夹具与隔离测试子进程；杜绝 OS 真实鼠标/键盘/剪贴板与可见窗口。 |
| `LIVE-AUTHORIZED` | 仅在用户明确授权的独享会话中同时传入 `WCU_RUN_LIVE_DESKTOP=1` 与 `--gate=<id>` 时执行；默认记录 `SKIP`（`skipCategory: "not-authorized"`）。 | 授权实机验收期间缺设备/环境即 `FAIL`；发布签收要求同候选必需项全部 `PASS`（详见 [verification-m2m3.md §5](verification-m2m3.md#5-需授权的真实系统验收清单)）。 |

### 4.2 M2 / M3 全量门禁定义与通过标准

| `gateId` | 阶段 / 档位 | 通过标准 |
| --- | --- | --- |
| `W0-ENTRY` | W0 / `OFFLINE-ALL-OS` | CLI 与直启默认目录、空配置/无配置双起点、嵌套与扁平配置覆盖、`session.defaultEnabled=off`、可信轮次首调计划、三语提示、笔记并发修订竞态及 E2E 共用夹具全部通过。 |
| `W0-PRIVACY-NATIVE` | W0 / `OFFLINE-WIN32-NATIVE` | 合成像素覆盖 `privacy.windowCapture` 三档、OCR 与视觉回验（零真实桌面采集）；验证浮窗预览载荷、布局读写、安全等待上限覆盖、PowerShell 引号边界与独立原生缓存路径。 |
| `M2-M1-REGRESSION` | M2 / `OFFLINE-ALL-OS` | 同候选执行 M1 严格离线回归（`pendingWiring=0`），覆盖 8 具名工作区各 20 轮、至少 4 目标并发重叠、20 步批量/回放原子边界、标签配额与迟到上下文清理。 |
| `M2-PARITY-PACK` | M2 / `OFFLINE-ALL-OS` | 26 项工具 Schema/注解与 20 项可选 `browserSession`、配置注册表 77 条路径、18 项契约与行为负例拦截、6 份 Wiki 资源、外置 MPL-2.0 PSL、精确包清单与 16 插槽、零必装依赖静态导入图、离线解包及 `npm exec` 冒烟、独立扩展身份审计全部通过。 |
| `M2-BROKER-4` | M2 / `OFFLINE-ALL-OS` | 4 个零注入真实 stdio 进程并发冷启并触发域操作，验证共享同一非空 `brokerPid`、进程启动身份与代次一致、单一 MV3 listener / 个人 CDP owner / 视觉队列；强杀 1 个前端后其余 3 个前端与持有资源保持正常；覆盖 104 次 FIFO 入列、队满/超期/取消、`off` 直连同构、指纹冲突与旧代次负例。 |
| `M2-NATIVE-SHARE` | M2 / `OFFLINE-WIN32-NATIVE` | 真实 Windows 命名管道与同用户 SID ACL、异身份/错 `pidNs` 拒绝与防误清；隔离 fixture 下验证唯一 `ProgressFrame` helper 进程被 4 前端共享、端口登记顺序一致，以及 WSL2 桥默认差异共享与限定降级边界。 |
| `M2-LEAK-60S` | M2 / `OFFLINE-ALL-OS` | 真实子进程与回环夹具持续至少 60 秒建连/断连、取消、配额饱和、随机硬终止前端与重新选主；停止接纳并走完临时 TTL 回收窗口（到期后 ≤10s）且同用户 `shutdown` 后，孤儿进程、管道/Socket、活跃会话、票据/令牌、临时 context 与失效目标租约均为 0。 |
| `M2-VISION-WORKFLOW` | M2 / `OFFLINE-ALL-OS` | Broker 视觉域有界 FIFO 队列、越界/图像校验、模型资产核对，以及浏览器工作流独占回放租约、26 项步骤白名单、文档代次守卫与录制生命周期全部通过。 |
| `M2-HTTP` | M2 / `OFFLINE-ALL-OS` | 双时代真实回环 Streamable HTTP：配对/列出/吊销级联、丢失通知时的账本复读兜底、版本协商、跨令牌与边界防护（401/403/404/405/406/410/415）、`DELETE` 与 SSE `Last-Event-ID` 重放、多实例脱敏诊断归并；`--strict` 要求可选 SDK `@modelcontextprotocol/server@2.5.0` 实包通过。 |
| `M2-PROD-ENTRY` | M2 / `OFFLINE-ALL-OS` | 从源码与零 `node_modules` tarball 分别启动真实 CLI、直启 stdio 与 HTTP（零依赖注入），验证工作流/笔记统一存储、`doctor` 最近 30 条调用与 200 行日志有界采集及默认无桌面副作用。 |
| `M2-EXT-INSTALL` | M2 / `OFFLINE-WIN32-NATIVE` | 在隔离注册表环境下验证扩展自动准备、独立身份共存（`com.wcu.computer_use` / `wcu-browser-v1` / 开发版 ID）、宿主 `--probe` 自检、`WCU_BROWSER_EXTENSION_SETUP=0/1` 条件矩阵与卸载仅清理自身登记项。 |
| `M2-GOLDEN` | M2 / `OFFLINE-ALL-OS` | 通过 `bench:golden` 与多模式基准覆盖 stdio `auto/off`、legacy/modern HTTP 与默认懒启，记录工具目录 UTF-8 字节量、10 次冷启中位数、5 组各 50 次预热调用合并后的 P95，以及 4 组交替空闲和繁忙场景的合并 P95。每次占用桌面 5 秒，并行核对 4 个预热 CDP 目标、窗口列表与 `wait`。 |
| `M2-NATIVE-HARD-EXIT` | M2 / `OFFLINE-WIN32-NATIVE` | 校验 4 个原生 DLL、两个辅助程序与 `manifest.json` 完整性、并发缓存损坏修复；通过真实子进程强终止（`TerminateProcess` / `SIGKILL`）验证 Windows DPAPI CurrentUser 剪贴板恢复材料、短 TTL（≤5min）、归属校验（不明不恢复、不覆盖用户后续写入）及过期清理。 |
| `M2-LIVE-{DESKTOP,BROWSER,VISION,CLIENTS,COEXIST}` | M2 / `LIVE-AUTHORIZED` | 分别对应 [verification-m2m3.md §5](verification-m2m3.md#5-需授权的真实系统验收清单) 的桌面、浏览器、视觉、六客户端与多实例共存实机项。 |
| `M3-M2-INHERITED` | M3 / `OFFLINE-ALL-OS` | 同候选完整执行 W0 与 M2 的全部适用离线门禁（13 项，要求 `failed=0, pendingWiring=0`）。 |
| `M3-BIDI` | M3 / `OFFLINE-ALL-OS` | 回环 BiDi 服务端验证双标签通过屏障真实并发重叠、同标签串行、BrowserContext 存储隔离、局部取消、输入状态成对释放、外部端点降级与旧版回退。 |
| `M3-PROD-ENTRY` | M3 / `OFFLINE-ALL-OS` | 零注入生产入口验证关联请求 MCP Sampling 与回环外部 LLM 提供者（进度摘要、取消、错作用域与 `source` 回退）、双进程学习复盘调度幂等、双语管理控制台（4 组常用设置 + 可搜索 7 组高级选项与 77 条配置路径校验）及受管多镜像更新/占锁/回滚。 |
| `M3-NATIVE-HOOKS` | M3 / `OFFLINE-WIN32-NATIVE` | 4 个原生 DLL 与两个辅助程序检查点、PS7→5.1 模拟 OCR 桥接、1.8s/60s 浮窗预览与多屏切换，以及逐项验证 `ENV-087`–`ENV-092` 生产态忽略、测试态生效。 |
| `M3-PARITY-PACK` | M3 / `OFFLINE-ALL-OS` | 全量包审计（`scripts/check-build.mjs --pack`）、16/16 模块插槽闭环、独立扩展身份零违规、非 Wiki 文档排除与敏感路径零泄漏。 |
| `M3-LIVE-{NATIVE,BIDI,OPS,LEARNING}` | M3 / `LIVE-AUTHORIZED` | 分别对应 [verification-m2m3.md §5](verification-m2m3.md#5-需授权的真实系统验收清单) 的原生 OCR/浮窗、真实 Firefox BiDi、管理界面与更新、真实客户端 Sampling/LLM 实机项。 |

### 4.3 静态防回退与打包校验

`scripts/check-build.mjs --pack` 在每次打包与门禁中强制检查：

- `extension/manifest.json` 公钥派生的开发版 ID 等于 `egojadnfbihmhoigbhnplgicggnjpkde`，与 `extension/sw.js`、`mcp/browser-extension-install.mjs` 的 `com.wcu.computer_use` 及三端 HMAC 域 `wcu-browser-v1`、`MCP` 任务标签组一致。
- 发布包 `docs/` 目录严格仅允许 6 份 Wiki 与 `docs/wiki/ATTRIBUTION.md`，5 份非 Wiki 用户文档（`docs/{computer-use-settings,browser-setup,browser-extension-privacy,browser-bidi,workflow-recording-design}.md`）保留在仓库内但禁止打入 tarball。
- 扫描随包代码与文档，确保无本机绝对路径泄漏、无废弃路由或已移除模块残留。

## 5. 需授权实机验收概览

真实交互式桌面操作、物理 `Esc` 急停、个人浏览器扩展实装、真实 Python CPU/CUDA 视觉模型、真实 Firefox Gecko BiDi、六大外部 MCP 客户端（Claude Desktop、Claude Code、Codex、Cursor、Antigravity、Gemini CLI）联调以及多实例共存与迁移验证，均归属 `LIVE-AUTHORIZED` 档位，必须在用户明确书面授权的独享测试会话中执行。完整的授权头模板、逐 Gate 检查表、六客户端矩阵、多实例协调检查项及签收红线见 [verification-m2m3.md §5](verification-m2m3.md#5-需授权的真实系统验收清单)；本地浏览器并发与启动耗时实测脚本与复现方法见 [浏览器并发与性能实测](browser-performance.md)。
