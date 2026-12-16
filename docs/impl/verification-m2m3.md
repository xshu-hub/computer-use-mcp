# 全量分层验收手册、套件分档与需授权实机清单（M2 / M3）

本手册为 Computer Use MCP 的全量可复现验收手册，涵盖三档门禁命令、结构化报告与签收模板、打包审计标准、`test/run-tests.mjs` 测试套件分档，以及 **§5 需授权的真实系统验收清单**。全部自动化离线测试均基于当前独立仓库运行，**从项目根目录直接执行**。

- 架构设计与功能清单：[独立架构设计](../design/final-v2.md) · [内部功能清单](../design/parity-matrix.md)
- 内部契约与模块规范：[系统内部接口契约](contracts-m2.md) · [扩展架构与分层门禁说明](workplan-m2m3.md)
- 基础层验收与性能实测：[基础能力验收手册](verification.md) · [浏览器并发与性能实测](browser-performance.md)

---

## 1. 验收命令入口与门禁目录

`npm run test:m2:strict` 与 `npm run test:m3:strict` 默认以 `WCU_RUN_LIVE_DESKTOP=0` 执行适用离线门禁（三档 `--strict` 判定语义见 [workplan-m2m3.md §4](workplan-m2m3.md#4-分层验收与门禁规范)）。M3 编排器自动继承同候选的 W0 / M2 离线门禁。共享开发机与 CI 环境一律使用分档入口，避免直接执行无过滤全量 `npm test`。

### 1.1 标准 npm 命令速查

| 命令 | 覆盖范围与用途 |
| --- | --- |
| `npm run test:safe` | 零桌面安全白名单（`test/run-tests.mjs --tier=zero-desktop`，111 套零桌面接触隔离回归，强制 `WCU_RUN_LIVE_DESKTOP=0`）。 |
| `npm run test:win32-native` | Windows 原生窗口/浮窗/钩子分档（`test/run-tests.mjs --tier=win32-native`，50 套原生套件，缺 `WCU_RUN_LIVE_DESKTOP=1` 自动拒跑）。 |
| `npm run check:docs` 与 `npm run check:assets` | 校验仓库内的文档、示例和配图，仅读取文件与套件清单。 |
| `npm run check:pack` | 4 个原生 DLL 与两个辅助程序的源码和产物哈希、`package.json:files` 无通配检查、`wcuPackaging` 16 插槽与锁定版本审计、静态导入图、许可与署名（详见 [LICENSE](../../LICENSE)）及扩展独立身份审计。 |
| `npm run test:parity` | 校验 26 项工具定义与注解、20 项可选 `browserSession`、配置注册表（92 条路径、45 个可持久化客户端设置与 2 个临时命令令牌）、15 项并发环境变量及功能清单覆盖。 |
| `npm run test:parity:negatives` | 运行 18 项契约与行为负例突变拦截自检。 |
| `npm run test:m1:strict` | M1 基础运行层全部严格门禁（要求 `failed=0, pendingWiring=0`）。 |
| `npm run test:m2:strict` | M2 三档门禁编排器（`test/m2-gates.mjs --strict`；支持 `--json`、`--tap`、`--tier=`、`--gate=`、`--out=`）。 |
| `npm run test:m3:strict` | M3 三档门禁编排器（`test/m3-gates.mjs --strict`；自动继承同候选 W0 / M2 离线门禁）。 |
| `npm run bench:golden` | 工具目录 UTF-8 字节量与冷启/预热调用延迟测量（支持 `--enforce-latency`）。 |
| `npm run bench:startup` / `bench:broker` / `bench:browser` / `bench:firefox` | 本地启动、Broker 多客户端并发、Chrome 四/八会话与 Firefox BiDi 大页面实测，详见 [浏览器并发与性能实测](browser-performance.md)。 |

### 1.2 M2 / M3 全量门禁目录与测试落点

| `gateId` | 阶段 | 档位 | 测试脚本与编排落点 | 验证要点 |
| --- | --- | --- | --- | --- |
| `W0-ENTRY` | W0 | `OFFLINE-ALL-OS` | `test/m2/w0/{entry,notes,vision,e2e-helpers}.mjs`、`test/m2/integration/frameworks-selftest.mjs` | 双起点配置、扁平/嵌套覆盖、笔记修订竞态、视觉优先级与 E2E 辅助 |
| `W0-PRIVACY-NATIVE` | W0 | `OFFLINE-WIN32-NATIVE` | `test/m2/w0/native.mjs`、`test/window-capture-contract.ps1` | 合成像素三档隐私策略、浮窗预览载荷、引号边界与原生缓存路径 |
| `M2-M1-REGRESSION` | M2 | `OFFLINE-ALL-OS` | `test/m1-gates.mjs --strict --skip-bench --skip-pack-smoke` | 同候选 M1 离线全量回归（8 工作区并发、原子认领与双时代 stdio） |
| `M2-PARITY-PACK` | M2 | `OFFLINE-ALL-OS` | `test:parity`、`test:parity:negatives`、`scripts/check-build.mjs --pack`、tarball 解包与 `stdio-smoke` | 26 项工具、92 项配置、16 插槽、独立扩展身份与零 `node_modules` 冒烟 |
| `M2-BROKER-4` | M2 | `OFFLINE-ALL-OS` | `test/m2/integration/broker-pid-framework.mjs`、`test/m2/{browser,vision}/broker-domain.mjs` | 4 前端零注入共享同 `brokerPid`、强杀容错与多域共享所有权 |
| `M2-NATIVE-SHARE` | M2 | `OFFLINE-WIN32-NATIVE` | `test/m2/broker/contracts.mjs`、`test/m2/native/native-share.mjs`、`test/m2/browser/broker-domain.mjs`、`test/m2/transport/http-legacy.mjs` | Win32 管道 ACL、100 票 FIFO、共享 `ProgressFrame` helper 与 WSL2 桥协议 |
| `M2-LEAK-60S` | M2 | `OFFLINE-ALL-OS` | `test/m2/broker/contracts.mjs --leak-60s`、`test/m2/integration/leak-60s-framework.mjs` | 60 秒真实子进程与 HTTP 抖动/取消/强杀压测及 ≤10s 零残留回收 |
| `M2-VISION-WORKFLOW` | M2 | `OFFLINE-ALL-OS` | `test/m2/{vision,workflow,browser}/*`（不含 `b5-coexistence`） | 视觉有界 FIFO 队列、模型校验与浏览器工作流独占回放租约 |
| `M2-HTTP` | M2 | `OFFLINE-ALL-OS` | `test/m2/transport/{pairing-store,http-legacy,http-modern,diagnostics-ops}.mjs` | 双时代回环 HTTP、配对撤销级联、SSE 重放、多实例诊断（`--strict` 要求 SDK `2.5.0` 实包通过） |
| `M2-PROD-ENTRY` | M2 | `OFFLINE-ALL-OS` | `test/m2/core/{application,management-security}.mjs`、`test/m2/integration/prod-entry-framework.mjs`（`prod-entry-m2-modes.mjs`） | 源码与零 `node_modules` tarball 零注入生产入口差分验收 |
| `M2-EXT-INSTALL` | M2 | `OFFLINE-WIN32-NATIVE` | `test/m2/browser/b5-coexistence.mjs` | 隔离注册表环境验证扩展自动准备、独立身份共存与 `ENV-068` 开关矩阵 |
| `M2-GOLDEN` | M2 | `OFFLINE-ALL-OS` | `test/measure-tool-context.mjs`、`test/m2/integration/golden-modes.mjs` | stdio `auto/off`、legacy/modern HTTP 与 5 秒忙桌面 4 预热 CDP 目标并发基准 |
| `M2-NATIVE-HARD-EXIT` | M2 | `OFFLINE-WIN32-NATIVE` | `scripts/build-native.ps1 -Check`、`test/m2/native/hard-exit.mjs` | 4 个 DLL 与两个辅助程序的完整性与强终止后 DPAPI CurrentUser 剪贴板恢复/过期清理 |
| `M2-LIVE-{DESKTOP,BROWSER,VISION,CLIENTS,COEXIST}` | M2 | `LIVE-AUTHORIZED` | 见 §5 | 需授权独享实机验收（默认 `SKIP/not-authorized`） |
| `M3-M2-INHERITED` | M3 | `OFFLINE-ALL-OS` | `test/m2-gates.mjs` 继承执行 | 同候选完整重跑 W0 与 M2 全部适用离线门禁 |
| `M3-BIDI` | M3 | `OFFLINE-ALL-OS` | `test/m3/bidi/bidi-concurrency.mjs` | 回环 BiDi 双标签并发重叠、上下文隔离、输入释放与旧版/外部端点降级 |
| `M3-PROD-ENTRY` | M3 | `OFFLINE-ALL-OS` | `test/m2/integration/prod-entry-framework.mjs`（`prod-entry-m3-modes.mjs`）、`test/m3/operations/ui-and-updater.mjs`、`test/m3/learning/sampling-and-review.mjs` | 零注入生产入口验证 Sampling/外部 LLM、学习复盘调度、双语管理 UI 与受管更新 |
| `M3-NATIVE-HOOKS` | M3 | `OFFLINE-WIN32-NATIVE` | `scripts/build-native.ps1 -Check`、`test/m3/native/hooks-and-env.mjs` | 4 个 DLL 与两个辅助程序检查点、PS7→5.1 OCR 桥、1.8s/60s 预览与 `ENV-087`–`ENV-092` 生产忽略验证 |
| `M3-PARITY-PACK` | M3 | `OFFLINE-ALL-OS` | `scripts/check-build.mjs --pack` | 16/16 模块插槽闭环、扩展独立身份与包规范终审 |
| `M3-LIVE-{NATIVE,BIDI,OPS,LEARNING}` | M3 | `LIVE-AUTHORIZED` | 见 §5 | 需授权独享实机验收（默认 `SKIP/not-authorized`） |

### 性能门禁的测量口径

- `bench:golden` 校验工具目录大小、10 次冷启中位数和 5 组各 50 次调用合并后的 P95。多模式测试另外对 stdio、legacy HTTP 和已安装 SDK 的 modern HTTP 分别测量 10 对进程。每对交替启动共享服务和直连客户端，预热各 20 次，正式测量各 50 次，按配对的 P95 比值取中位数。
- 桌面负载测试预热 4 个 CDP 标签页，交替安排 4 对空闲与繁忙场景。每个场景并行执行 25 轮查找，同时核对一次窗口列表和一次 `wait`。每种场景合并全部 400 次查找计算 P95，保留首轮与各组耗时。每次持有桌面写入权 5 秒，这段时间内所有查询必须完成，列表需标记 `desktopSkipped: "busy"` 并保留全部 4 个标签。
- `node test/m2/integration/golden-modes.mjs --busy-only --samples --enforce-latency` 可单独复核每次查找的耗时。多模式子进程总超时为 420 秒，包括启动和清理。各项性能与大小预算仍为 15%。

---

### 指定四客户端测试使用的浏览器

`M2-BROKER-4` 中的[服务行为对照](../../test/m2/integration/broker-equivalence.mjs)默认使用自动发现的 Chromium 浏览器。需要固定浏览器版本或减少测试机器的内存占用时，可以在独立终端设置 `WCU_BROWSER_APP=custom` 和 `WCU_BROWSER_EXE`，后者指向本机可信 Chromium 或 Chrome Headless Shell 的可执行文件绝对路径。测试会使用新建的临时用户目录，不连接个人浏览器。记录所用版本和程序类型。常规 Chrome、Edge 的配置目录和页面兼容性需另外验证。

以下命令在 PowerShell 子进程中设置测试变量，使用前将示例路径改为实际路径。

```powershell
powershell.exe -NoProfile -Command {
  $env:WCU_BROWSER_APP = 'custom'
  $env:WCU_BROWSER_EXE = 'C:\tools\chrome-headless-shell\chrome-headless-shell.exe'
  node test/m2-gates.mjs --strict --gate=M2-BROKER-4
  exit $LASTEXITCODE
}
```

控制程序通过标准流通信，不为每个连接打开控制台。显式配置 `WINDOWS_CU_POWERSHELL` 或设置 `WCU_DISABLE_PRECOMPILED=1` 时保留脚本路径。检查多客户端超时前，先核对操作名、客户端编号、浏览器版本和系统可提交内存。任务管理器的物理内存空闲量不足以判断进程能否继续分配内存。

## 2. 结构化报告规范与候选签收模板

### 2.1 结构化 JSON 报告格式（`schemaVersion: 2`）

执行 `node test/m2-gates.mjs --strict --json --out <path>` 或 `node test/m3-gates.mjs --strict --json --out <path>` 生成统一报告结构：

- **顶层元数据**：`suite`、`milestone`、`version`、`mode`（`infra` / `strict`）、`candidateGitSha`、`packageSha256`、`entry`、`environment`（OS/arch/release/Node/PowerShell/WSL/CI/liveDesktopEnabled）、`durationMs`、`summary`（含 `byTier` 与 `skipByCategory`）、`pendingGates`、`unexecutedEnvironmentTasks`、`evidencePaths`。
- **逐 Gate 条目**：`gateId`、`phase`、`tier`、`owners`、`matrixIds`、`status`（`PASS` / `FAIL` / `SKIP` / `PENDING_WIRING`）、`skipCategory`（`device` / `account` / `platform` / `not-authorized`）、`wiringTarget`、`reason`、`error`、`durationMs`、`metrics`。

### 2.2 候选版本签收台账模板

每次发布或重要里程碑复测时按本次实际运行结果填写：

| 字段 | 候选填写项 |
| --- | --- |
| 发布候选标签与版本 | `v<x.y.z>-rc.<n>` |
| Candidate Git SHA | `<40-hex>` |
| Tarball 文件名与 SHA-256 | `xshu-computer-use-mcp-<version>.tgz` / `<64-hex>` |
| 验证环境与依赖版本 | OS Build、Node.js、npm、PowerShell 5.1 / 7、Python、可选 SDK `@modelcontextprotocol/server@2.5.0` |
| 配置与界面基线核对 | 注册表 92 条路径（45 项可持久化客户端设置 + 2 个临时命令令牌）；管理 UI 4 组常用设置 + 可搜索的 14 组高级选项 |
| `OFFLINE-ALL-OS` 汇总 | `passed / failed / pendingWiring`（签收要求 `failed=0, pendingWiring=0`） |
| `OFFLINE-WIN32-NATIVE` 汇总 | `passed / failed / skipped(platform)`（Win32 签收要求 `failed=0, pendingWiring=0`） |
| `LIVE-AUTHORIZED` 汇总 | 逐 `gateId` 记录 `PASS` 或按 §5.5 登记条件 `SKIP` |
| 门禁报告路径 | `m1-strict.json` / `m2-strict.json` / `m3-strict.json` / `test-safe-results.json` |
| 签收裁决与责任人 | `GO` / `HOLD` / `NO-GO`（附阻断项） |

### 2.3 关键扩展能力离线复现速查

定位单项功能回归时可直接运行对应离线门禁或套件：

| 验证主题 | 内部编号 | 直接复现命令 |
| --- | --- | --- |
| Firefox BiDi 多标签并发与降级 | `C-109`、`ENV-055` | `node test/m3-gates.mjs --strict --gate=M3-BIDI` |
| MCP Sampling、外部 LLM 摘要与学习复盘 | `C-128`、`C-130`、`C-162`、`CFG-028`、`CFG-052` | `node test/m3/core/sampling-and-llm.mjs` 与 `node test/m3/learning/sampling-and-review.mjs` |
| 双语管理页（4 组常用 + 3 组资料管理 + 可搜索 14 组高级）与多镜像更新 | `C-188`、`C-189`、`CFG-049`、`CFG-050` | `node test/m3/operations/ui-and-updater.mjs` 与 `node test/m3-gates.mjs --strict --gate=M3-PROD-ENTRY` |
| PS7 OCR 桥、浮窗预览、DLL 检查与 `ENV-087`–`ENV-092` | `C-047`、`C-160`、`C-181`、`CFG-037`、`CFG-055`、`ENV-041`、`ENV-087`–`ENV-092` | `node test/m3-gates.mjs --strict --gate=M3-NATIVE-HOOKS` |
| 双时代回环 HTTP、配对撤销与多实例诊断 | `C-176`、`C-185`、`C-186`、`CFG-003` | `node test/m2-gates.mjs --strict --gate=M2-HTTP` |
| Broker 4 前端共享与 60 秒零泄漏压测 | `C-075`、`C-102`、`C-103`、`C-131`、`C-183` | `node test/m2-gates.mjs --strict --gate=M2-BROKER-4` 与 `--gate=M2-LEAK-60S` |
| 视觉队列与工作流独占回放租约 | `C-116`、`C-121`、`C-131` | `node test/m2-gates.mjs --strict --gate=M2-VISION-WORKFLOW` |

---

## 3. 分发清单与打包审计规则

发布清单定义于 [package.json](../../package.json) 的 `files` 与 `wcuPackaging` 字段，由 [scripts/check-build.mjs](../../scripts/check-build.mjs) 强制校验：

1. **精确文件清单**：`package.json:files` 仅允许精确相对路径（无通配符与 `..`），每一项必须存在且进入 `npm pack`。
2. **零必装运行时依赖与精确锁版本**：`dependencies` 与 `peerDependencies` 均为空；`optionalDependencies`（`@modelcontextprotocol/server@2.5.0`）与 `devDependencies`（`electron@44.0.0`、`semver@7.8.5`）均精确锁定版本并与 `package-lock.json`（`lockfileVersion: 3` 含 `integrity`）逐项一致。
3. **16 项扩展模块插槽闭环（`wcuPackaging.fileSlots`）**：
   - Broker 与原生桥：`mcp/broker.mjs`、`mcp/broker-client.mjs`、`mcp/broker-protocol.mjs`、`scripts/win-ipc-bridge.ps1`
   - 浏览器域：`mcp/browser-broker-domain.mjs`
   - 运行时与管理服务：`mcp/app-runtime.mjs`、`mcp/management-service.mjs`
   - HTTP、UI 与运维命令：`mcp/mcp-http.mjs`、`mcp/mcp-http-legacy.mjs`、`mcp/mcp-http-modern.mjs`（动态加载可选 SDK）、`mcp/management-ui.mjs`、`mcp/cli-commands/{http,ui,doctor,update}.mjs`
   - 视觉域：`mcp/vision-broker-domain.mjs`
4. **文档白名单、扩展身份与许可**：tarball 中 `docs/` 仅允许 6 份 Wiki 与 `docs/wiki/ATTRIBUTION.md`，5 份非 Wiki 用户文档保留在仓库内但不入包；开发版扩展 ID、宿主名 `com.wcu.computer_use` 与 HMAC 域 `wcu-browser-v1` 全链路一致；MIT 许可与项目署名见 [LICENSE](../../LICENSE)，第三方与外置 MPL-2.0 PSL 声明见 [THIRD_PARTY.md](../../THIRD_PARTY.md)。

---

## 4. 测试套件三档分档台账

[suite-tiers.mjs](../../test/m2/integration/suite-tiers.mjs) 与 [run-tests.mjs](../../test/run-tests.mjs) 在启动时校验所有已注册测试套件的互斥分档。运行 `node test/run-tests.mjs --list-tiers` 可输出实时完整清单（当前共注册 **188 组**）：

| 分档 | 套件数量 | 入口命令 | 执行边界 |
| --- | ---: | --- | --- |
| `zero-desktop` | 111 | `npm run test:safe` | 强制 `WCU_RUN_LIVE_DESKTOP=0`。覆盖协议、配置、策略、浏览器并发、模拟后端、视觉/工作流/HTTP/BiDi/Sampling/UI/更新离线测试及 M1/M2/M3 离线集成套件。 |
| `win32-native` | 50 | `npm run test:win32-native` | 覆盖可见测试窗体、浮窗渲染、桌面枚举、`WH_KEYBOARD_LL` 钩子或原生辅助进程测试（缺 `WCU_RUN_LIVE_DESKTOP=1` 自动拒跑）。 |
| `live-desktop` | 27 | `node test/run-tests.mjs --tier=live-desktop` | 覆盖真实桌面输入、浏览器扩展、持久登录生命周期及实机 OCR / UIA 套件。 |

- **隔离约定**：凡会创建可见 WinForms 窗口、枚举真实桌面或安装 `WH_KEYBOARD_LL` 钩子的套件（含 `native-host-guard`、`update-guard`、`activity-unicode`、`activity-series`、`security-regressions` 等）均划归 `win32-native`，禁止进入 `zero-desktop`。`test/stdio-smoke.mjs` 与 `test/install-host-fixture.mjs` 在 `WCU_RUN_LIVE_DESKTOP !== '1'` 时默认经控制通道关闭桌面组件执行离线 `health`，确保零真实桌面探测。
- **四层 E2E 边界**：`test/e2e/run-e2e.mjs` 按 `tier1-feature-coverage`、`tier2-boundary-corners`、`tier3-cross-feature`（可离线执行）与 `tier4-real-world`（仅授权独享实机执行）四层组织场景。

---

## 5. 需授权的真实系统验收清单

> **使用前置**：本节所有项目均属 `LIVE-AUTHORIZED` 档位，**仅允许在用户明确书面授权的独享 Windows 10/11 测试会话及独立测试配置中执行**，严禁在共享开发机运行。执行前须填写 §5.1 授权头，再逐项运行 `WCU_RUN_LIVE_DESKTOP=1 node test/m2-gates.mjs --strict --gate=<id>`（或 `test/m3-gates.mjs`）或对应实机验证命令，并保存 JSON 报告、日志与实测证据。

九项入口中，`M3-LIVE-BIDI` 在授权后运行自动化场景，其余八项检查操作员提交的证据。可用 `node test/m4/live-wiring.mjs` 离线验证入口和证据格式。手工项请先按[证据流程](verification-m4.md)生成并填写清单，每项单独执行。

### 5.1 实机授权头模板

```yaml
milestone: M2 | M3 | Release
candidateGitSha: "<40-hex>"
packageTarball: "xshu-computer-use-mcp-<version>.tgz"
packageSha256: "<64-hex>"
authorizedBy: "<user>"
authorizationWindow: "<YYYY-MM-DD HH:MM - HH:MM TZ>"
dedicatedMachine:
  os: "Windows 11 Pro 23H2 / 24H2 (build <num>)"
  monitorsAndDpi: "e.g. Primary 1920x1080@125% + Secondary left -1920x1080@100%"
  nodeVersion: "v24.x.x"
  powershellVersions: ["5.1.x", "7.x"]
  pythonAndGpu: "Python 3.x / CPU | CUDA <version>"
  wsl2Distro: "Ubuntu 24.04 (interop enabled, Linux Node >=22)"
  dedicatedTestProfile: "<isolated profile/account path>"
allowedActions:
  - real-mouse
  - real-keyboard
  - foreground-focus
  - clipboard
  - hidden-desktop
  - browser-extension
  - multi-instance-coexist
```

### 5.2 M2 / M3 实机 Gate 验收检查表

| Gate ID | 必验动作与通过标准 | 执行命令 | 结果 (`PASS`/`FAIL`/`SKIP`) | 证据路径与实测指标 |
| --- | --- | --- | --- | --- |
| `M2-LIVE-DESKTOP` | Win10/11 无配置 `direct` 与空配置 `quiet` 各执行一次真实输入与隐藏桌面；混合 DPI 与多屏负坐标布局重启回读；浮窗锁快捷键同会话唯一；接管 helper 与 4 前端共享同 `brokerPid`，强杀 1 前端后隐藏桌面与另 3 前端保持；原生审批弹窗显示/关闭/焦点；Office/Edit/Chromium 剪贴板三类归属与键鼠焦点清扫；物理 `Esc` 与 MV3 急停跨 Windows/WSL2 30 次预热 p95 `≤ 150ms`、健康 worker `≤ 2s`、停止后新派发 = 0；5s 忙桌面下预热 CDP 并发不受阻；30 分钟压力后零孤儿会话/管道/票据/context/租约。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m2-gates.mjs --strict --gate=M2-LIVE-DESKTOP --evidence=manifest.json` | `[ ]` | |
| `M2-LIVE-BROWSER` | Chrome / Edge 解压扩展（及已配置商店 ID）分别留证；实测 Chrome/Edge/Brave/Chromium 探测路径；4 前端各授权不同标签，授权/撤权/重连发现 `≤ 5s`；单 MV3 listener；detach/录制/回放/库单取/下载归属正确；单会话 ≥4 子代理实际并发重叠且桌面同时写事务 `≤ 1`。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m2-gates.mjs --strict --gate=M2-LIVE-BROWSER --evidence=manifest.json` | `[ ]` | |
| `M2-LIVE-VISION` | 真实 Python CPU/CUDA、5 文件哈希校验与 Segoe 字形、CJK 与小字/混合 DPI/遮挡 OCR、窗口平移回验；`no-occluded-fallback` 与 `print-window-only` 覆盖 `screenshot`/`snapshot`/`ocr`/`Confirm-VisualPoint` 显式拒错；`privacy.discovery=anonymous` 匿名定向且无隐私泄漏。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m2-gates.mjs --strict --gate=M2-LIVE-VISION --evidence=manifest.json` | `[ ]` | |
| `M2-LIVE-CLIENTS` | 完成 §5.3 全部 6 客户端矩阵；Windows/WSL2 同交互用户共享同 `brokerPid`、SID/会话隔离、异账户拒绝、控制命令互通、空格/CJK/盘符/Linux 根路径；WSLg 专用浏览器本地路由与共享 StopBus；legacy 与 modern 两时代 HTTP 认证/会话/取消/重连及管理 UI 令牌交叉拒绝。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m2-gates.mjs --strict --gate=M2-LIVE-CLIENTS --evidence=manifest.json` | `[ ]` | |
| `M2-LIVE-COEXIST` | 完成 §5.4 全部多实例协调与数据迁移检查项。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m2-gates.mjs --strict --gate=M2-LIVE-COEXIST --evidence=manifest.json` | `[ ]` | |
| `M3-LIVE-NATIVE` | PowerShell 7 / 5.1 OCR 桥接、语言包、含空格路径、取消退出；1.8s 提示条与 60s 浮窗预览、拖拽位置持久化、输入穿透与锁定快捷键恢复。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m3-gates.mjs --strict --gate=M3-LIVE-NATIVE --evidence=manifest.json` | `[ ]` | |
| `M3-LIVE-BIDI` | 真实 Firefox Gecko BiDi 两标签动作实际并发重叠、旧版/外部端点降级、BrowserContext 与输入释放、局部取消。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m3-gates.mjs --strict --gate=M3-LIVE-BIDI` | `[ ]` | |
| `M3-LIVE-OPS` | 双语管理控制台（4 组常用设置 + 可搜索 14 组高级选项）与浮窗预览；隔离受管目录中验证占用拒更、`update.check=false`/离线跳过、官方/腾讯/淘宝镜像回退与受管回滚。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m3-gates.mjs --strict --gate=M3-LIVE-OPS --evidence=manifest.json` | `[ ]` | |
| `M3-LIVE-LEARNING` | 真实客户端 Sampling/多轮能力、用户配置的外部 HTTP LLM 提供者、请求外定时复盘、手动 `learn review` 入口、脱敏与无模型回退 `source`。 | `WCU_RUN_LIVE_DESKTOP=1 node test/m3-gates.mjs --strict --gate=M3-LIVE-LEARNING --evidence=manifest.json` | `[ ]` | |

### 5.3 六客户端实机验收矩阵模板（`M2-LIVE-CLIENTS`）

每个客户端均须记录：客户端版本、注册配置入口、协商协议版本、原生与 `--schema-compat=relaxed` 投影、进程数量与同 `brokerPid`，以及下表 8 项必验操作（若客户端 UI 不展示某能力，记录能力发现结果与可执行替代路径如 `WCU_IMAGE_MODE=file` 或终端读取）：

| 客户端 | 配置与注册入口 | 版本 & 协商协议 | `health` & `list_windows` | 内联图 & `file` PNG | 6 项 Wiki 资源 | 动态 `tools/list_changed` | 有 / 无 Elicitation | 复杂 Schema（`batch.steps[].arguments` / `testCase.parameters,values` / `keypress.thenKeys`） | `--schema-compat=relaxed` | 进程数 / `brokerPid` / 证据 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Claude Desktop** | `claude_desktop_config.json`，工具/资源面板与重启刷新 | | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | | `[ ]` |
| **Claude Code** | stdio 注册、`/mcp`、用户/项目作用域与权限回退 | | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | | `[ ]` |
| **Codex** | CLI / TOML stdio 注册、`codex mcp list` 与实际会话工具调用 | | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | | `[ ]` |
| **Cursor** | 项目或用户 MCP JSON，设置面板核查运行版本、目录与刷新 | | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | | `[ ]` |
| **Antigravity** | MCP 注册配置、`agy mcp list` 或 `/mcp` 与真实工具调用 | | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | | `[ ]` |
| **Gemini CLI** | 用户或项目 `settings.json`、`/mcp` 与两种 Schema 投影 | | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | `[ ]` | | `[ ]` |

### 5.4 多实例协调与数据迁移实机验收模板（`M2-LIVE-COEXIST`）

| 编号 | 验证项 | 通过标准 | 结果 | 证据与备注 |
| --- | --- | --- | --- | --- |
| `COEX-01` | 同一 Windows 会话的多前端连接 | 两个客户端连接到同一个 Broker，连接上下文、具名工作区与私有状态相互隔离。 | `[ ]` | |
| `COEX-02` | `WCU-Input-v1` 原生输入互斥 | 同一用户交互会话中的进程按序持有和释放写事务，键鼠与焦点操作不交错。 | `[ ]` | |
| `COEX-03` | `WCU-AllStop-v1` 跨进程急停互通 | 任一实例触发急停后，同一命名空间内其余实例在时限内停止，新派发为零。 | `[ ]` | |
| `COEX-04` | 独立注册表与存储边界 | 安装、更新与卸载均不修改其他应用的原生消息注册项、扩展存储与数据目录。 | `[ ]` | |
| `COEX-05` | Native Messaging 宿主注册 | 在 Chrome 与 Edge 验证 `com.wcu.computer_use` 注册清单与 `allowed_origins` 匹配开发版 ID，卸载仅移除指向本安装的登记项。 | `[ ]` | |
| `COEX-06` | 商店版扩展 ID 并存（若已发布） | 若维护者已发布商店版扩展，单独验证其并存；未发布前记 `SKIP (account)`，不阻断解压版验证。 | `[ ]` | |
| `COEX-07` | `config migrate --from <目录>` | 迁移前关闭占用进程并验证操作幂等、源目录不被改写，遇到活跃使用中的浏览器 profile 时明确拒绝覆盖。 | `[ ]` | |

### 5.5 条件跳过分类与签收红线

| 跳过项 | `skipCategory` (`device`/`account`/`platform`/`not-authorized`) | 环境条件说明 | 补验责任人 | 是否阻断签收 |
| --- | --- | --- | --- | --- |
| *(示例)* 商店版扩展安装 | `account` | Chrome Web Store / Edge Add-ons 商店发布账号尚未启用 | 维护者 | 否（解压版必验） |

> **不可豁免红线**：任何涉及实际连接/工作区隔离、桌面写冻结与恢复，或浏览器扩展源级授权隔离的验证项未满足时，**禁止签收**发布候选。
