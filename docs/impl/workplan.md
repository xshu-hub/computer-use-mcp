# 基础运行层模块划分与实现说明

本文档说明 Computer Use MCP 基础运行层（M1 架构层）六大子系统的职责边界、核心源码路径、模块协作方式及对应回归测试入口。系统架构与公开工具定义见 [独立架构设计](../design/final-v2.md)，完整能力条目见 [内部功能清单](../design/parity-matrix.md)，多前端 Broker / HTTP / BiDi / 运维扩展层见 [扩展架构与分层门禁说明](workplan-m2m3.md)，跨进程接口细节见 [系统内部接口契约](contracts-m2.md)，基础验收步骤见 [基础能力验收手册](verification.md)。

## 1. 基础子系统总览

基础运行层六大子系统均已完成实现并接入统一门禁编排器（`test/m1-gates.mjs`）：

| 子系统 | 核心职责 | 主要源码入口 | 基础验收入口 |
| --- | --- | --- | --- |
| 1. 配置、CLI 与审批交互 | 配置加载与优先级、数据目录迁移、同用户控制通道、活动与审批适配、CLI 入口 | `mcp/cli.mjs`、`mcp/config.mjs`、`mcp/settings-schema.mjs`、`mcp/control-channel.mjs`、`mcp/approval.mjs` | `node test/m1-config.mjs`、`node test/m1-approval.mjs`、`node test/m1-control.mjs` |
| 2. 桌面仲裁、急停与取消 | Windows/SID 原生桌面租约、FIFO 受理队列、崩溃恢复、输入清扫与持久急停代次 | `mcp/desktop-arbiter.mjs`、`mcp/stop-ledger.mjs`、`mcp/takeover.mjs`、`scripts/windows-uia.ps1`、`scripts/native/*` | `npm run build:native`、`node test/m1-desktop-lease.mjs`、`node test/m1-stop-generation.mjs` |
| 3. Browser Lane 并发与工作区 | 具名 Chromium 工作区、独立临时 context、物理标签串行队列、持久 profile 与资源配额 | `mcp/browser.mjs`、`mcp/browser-workspaces.mjs`、`mcp/browser-target-queue.mjs`、`mcp/browser-signin-policy.mjs`、`mcp/public-suffix-list.mjs` | `node test/m1-browser-workspaces.mjs`、`node test/m1-browser-resources.mjs` |
| 4. 授权、工作流与学习状态 | 策略分类、一次性引用原子认领、v1/v2 工作流录制与回放、经验笔记与召回索引 | `mcp/policy.mjs`、`mcp/workflow-refs.mjs`、`mcp/test-cases.mjs`、`mcp/experience.mjs`、`mcp/experience-learner.mjs`、`mcp/learned-index.mjs` | `node test/m1-shared-state.mjs`、`node test/m1-workflow-state.mjs`、`node test/m1-workflow-claims.mjs` |
| 5. MCP 协议与执行器接线 | 双时代 stdio 传输、请求上下文、26 项工具目录、兼容 Schema 投影与多目标分发 | `mcp/server.mjs`、`mcp/entrypoint.mjs`、`mcp/protocol.mjs`、`mcp/catalog.mjs`、`mcp/tool-executor.mjs`、`mcp/schema-compat.mjs` | `node test/m1-protocol.mjs`、`node test/m1-target-routing.mjs`、`npm run test:parity` |
| 6. 打包、多客户端兼容与门禁 | 零必装依赖发布清单、原生 DLL 与两个辅助程序完整性校验、客户端兼容矩阵与四层 E2E 编排 | `package.json`、`scripts/check-build.mjs`、`test/run-tests.mjs`、`test/m1-gates.mjs`、`test/m1-client-matrix.mjs` | `npm run check:pack`、`npm run test:m1:strict`、`npm run test:safe` |

## 2. 配置、CLI 与审批交互

- **实现范围**：
  - 提供独立配置加载（`loadStartup({ argv, env })`），支持无配置（`direct`）与有配置（`quiet`）双起点、嵌套与扁平 JSON 覆盖、配置修复通告、`config migrate --from` 幂等迁移、运行中配置热监听与收紧门禁。
  - 当前配置注册表包含 **92 条配置路径**（`mcp/settings-schema.mjs` 的 `CONFIG_PATHS`），兼容层提供 **45 个可持久化客户端设置**（`FLAT_TO_NESTED_PATH`）与 **2 个临时命令令牌**（`progressPreviewToken`、`previewToken`），以及 **15 项并发环境变量**映射（`CONCURRENCY_ENV_MAP`）。
  - 提供同用户本地控制通道（Windows 命名管道 / POSIX 私有 Unix Socket），支持按实例和会话定位、`session status|set|begin|end`、`stop` / `resume`、`approve`、`overlay preview`、工作流与经验笔记管理及诊断导出。
  - 提供标准审批适配器，按客户端能力与配置选择 MCP Elicitation 或 Windows 原生弹窗，并在原生桌面槽与停止代次约束下完成审批交互。
- **源码路径**：`mcp/{cli,config,control-directory,control-channel,data-paths,settings,settings-schema,stdio-config,approval,activity,progress-summary,diagnostics,npm-update,update-guard}.mjs`、`client/strings/{en,zh}.json`。
- **专项测试**：`test/{m1-config,m1-approval,m1-control,settings-schema,settings-matrix,control-dir-recovery,data-paths,activity-series,activity-unicode,progress-summary,diagnostics,host-settings-integration,host-settings-legacy,legacy-settings,client-settings-contract,update-guard,npm-update-links}.mjs`。

## 3. 桌面仲裁、急停与取消

- **实现范围**：
  - `DesktopArbiter`（`mcp/desktop-arbiter.mjs`）提供 `runTransaction(options, run)` 与只读忙态查询 `queryBusy()`，支持 `read`、`write`、`batch`、`approval` 四类事务模式，在同一 Windows 用户交互会话下通过 `Local\WCU-Input-v1-<SID>` 保证物理写操作串行与崩溃恢复。
  - `StopLedger`（`mcp/stop-ledger.mjs`）实现跨进程持久停止代次（`WCU-AllStop-v1`）、独立 30 秒冷却与显式 `resume` 解锁；局部请求取消与全局急停分离，取消单次调用不会升级全局停止代次。
  - 原生层保留主桌面与隐藏桌面双后端、UIA 遍历与缓存、WinRT OCR、三段窗口截图链、低打扰前景借还、延迟渲染剪贴板保真恢复以及四个预编译 `.NET Framework 4` 程序集（`wcu-native-netfx.dll`、`wcu-ocr-netfx.dll`、`wcu-clipboard-netfx.dll`、`wcu-takeover-netfx.dll`）。
- **源码路径**：`mcp/{desktop-arbiter,stop-ledger,takeover,overlay-strings,background-desktop,visual-controls,vision-check}.mjs`、`scripts/{windows-uia,windows-takeover,background-desktop,native-loader,wcu-data-paths,build-native}.ps1`、`scripts/{windows-takeover,windows-clipboard}.cs`、`scripts/native/*`。
- **专项测试**：`test/{m1-desktop-lease,m1-stop-generation,shared-stop,takeover-native,takeover-restart,takeover-remote,presentation-failure,stop-key-release,input-mutex,input-compose,overlay-strings,cancellation-event-mcp,launch-app,batch-actions,work-modes-live,work-mode-contract}.mjs` 及原生 PowerShell 契约脚本。

## 4. Browser Lane 并发与工作区

- **实现范围**：
  - `BrowserLane` 与 `browser-workspaces.mjs` / `browser-target-queue.mjs` 实现每连接隔离的具名 Chromium 工作区（`browserSession`）、独立临时 BrowserContext、按物理目标排队的标签串行执行与批量目标独占。
  - 后台纯网页操作直接走 CDP，涉及原生窗口激活、视觉回退或系统级同意交互时通过 `DesktopArbiter` 获取桌面租约。
  - 支持多工作区配额、并发截图限流、下载暂存与空闲/显式回收；持久登录支持按站域名白名单与独立外置的 MPL-2.0 公共后缀表（`mcp/public-suffix-list.mjs`）；WSL2 环境下支持专用浏览器路由与文件上传根校验。
- **源码路径**：`mcp/browser*.mjs`、`mcp/{page-values,public-suffix-list,workflow-recorder}.mjs`、`extension/**`、`extension-host/**`、`scripts/check-extension-storage.ps1`。
- **专项测试**：`test/browser-*.mjs`、`test/{batch-browser,m1-browser-workspaces,m1-browser-resources,wsl-browser-lane,extension-workflow-recording,ui-copy}.mjs`。

## 5. 授权、工作流与学习持久状态

- **实现范围**：
  - `mcp/policy.mjs` 提供操作分类（`classifyOperation`）、审批需求收集（`collectApprovalRequirements`）、端口与路径保护，以及排他文件锁（`mcp/file-lock.mjs`）保护下的授权账本消费。
  - `mcp/workflow-refs.mjs` 在 Windows NTFS 与 POSIX 上采用 `open(..., 'wx')` 独占认领守卫，确保一次性工作流引用在高并发多进程场景下严格“恰被消费一次”，并在移动前崩溃时安全清扫。
  - `mcp/test-cases.mjs`、`mcp/workflow-schema.mjs` 与 `mcp/devtools-importer.mjs` 支持 v1/v2 工作流规范校验、摘要计算、漂移标记（`needsRecheck`）、录制草稿裁剪保存与 DevTools Recorder JSON 导入。
  - `mcp/experience.mjs`、`mcp/experience-learner.mjs`、`mcp/learned-index.mjs`、`mcp/scoped-state.mjs` 与 `mcp/observation-budget.mjs` 负责作用域隔离的调用轨迹、观测字节预算与树增量差分、应用上限管理、索引版本校验与幂等轮次结算。
- **源码路径**：`mcp/{policy,file-lock,workflow-refs,workflow-recorder,workflow-schema,test-cases,devtools-importer,experience,experience-learner,learned-index,observation-budget,scoped-state}.mjs`、`scripts/workflow-local.mjs`。
- **专项测试**：`test/{m1-shared-state,m1-workflow-state,m1-workflow-claims,wsl-policy-ui,policy,host-policy,host-learned-recall,security-regressions,workflow-recording,test-cases,learned-recall-and-learning,learned-index-concurrency,experience,observation-budget,atomic-json}.mjs`。

## 6. MCP 协议与执行器接线

- **实现范围**：
  - 默认 stdio 入口（`mcp/server.mjs` / `mcp/entrypoint.mjs` / `mcp/protocol.mjs`）零第三方运行时依赖，支持 NDJSON 与 `Content-Length` 双帧格式，协商 `2024-11-05`、`2025-03-26`、`2025-06-18` 与 `2025-11-25` 四版协议；显式 `--protocol=modern` 通过 `mcp/mcp-stdio-modern.mjs` 动态加载可选 SDK `@modelcontextprotocol/server@2.5.0` 支持 `2026-07-28`。
  - 统一目录（`mcp/catalog.mjs`）公布 26 项 `windows_computer_use_*` 工具、4 项标准注解及 4 档预设（`full` 26 / `lite` 12 / `lazy` 1 / `custom`），并在 20 项白名单工具上提供可选 `browserSession` 参数；`--schema-compat=relaxed` 为旧式 OpenAPI 转换客户端提供无损广告投影，不改变服务端校验契约。
  - 提供 6 项静态随包 Wiki 资源（`computer-use-mcp://wiki/*`）及学习召回 Prompt/Resource；统一执行器按请求上下文隔离取消、进度通知、作用域状态与独立 `wait` 定时器。
- **源码路径**：`mcp/{server,entrypoint,protocol,catalog,session-tools,mcp-stdio-modern,mcp-request-context,schema-compat,tool-executor,standalone-runtime}.mjs`。
- **专项测试**：`test/{m1-protocol,m1-target-routing,rpc-protocol,catalog-contract,protocol-validation,tool-context,lazy-tools,component-decoupling,session-tools-contract,schema-compatibility,session-tool-toggle,host-conversation-replay,series-results}.mjs`。

## 7. 构建打包、多客户端兼容与门禁

- **实现范围**：
  - `package.json` 以精确相对路径清单声明发布内容（禁止通配符），`dependencies` 与 `peerDependencies` 均为空，`@modelcontextprotocol/server@2.5.0` 作为精确锁定的 `optionalDependencies`。
  - `scripts/check-build.mjs` 强制校验 4 个原生 DLL 与两个辅助程序的源码和产物哈希、静态导入图零第三方依赖、6 份 Wiki 与 `ATTRIBUTION.md` 文档白名单、外置 MPL-2.0 PSL 模块、MIT 许可与项目署名（署名详见项目 [LICENSE](../../LICENSE) 及 [THIRD_PARTY.md](../../THIRD_PARTY.md)）。
  - 提供统一门禁编排器（`test/m1-gates.mjs`）、多客户端协议与配置矩阵（`test/m1-client-matrix.mjs`）、并发场景套件（`test/e2e/m1-concurrency-scenarios.mjs`）、基准测量（`test/measure-tool-context.mjs`）以及四层 E2E 套件（`test/e2e/run-e2e.mjs`）。
- **核心验证命令**：`npm run check:pack`、`npm run test:parity`、`npm run test:parity:negatives`、`npm run test:m1:strict`、`npm run bench:golden`、`npm run test:safe`。详细复现流程见 [基础能力验收手册](verification.md)。
