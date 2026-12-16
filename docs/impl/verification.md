# 基础能力可复现验收手册（M1）

本手册提供 Computer Use MCP 基础运行层（对应 [基础运行层模块说明](workplan.md)）的可复现离线验收命令、覆盖门禁清单及记录模板。全部离线命令均在隔离临时目录运行，默认 `WCU_RUN_LIVE_DESKTOP=0`，**从项目根目录直接执行**，也不触发真实鼠标、键盘、前台切换或系统剪贴板写入。

扩展能力（M2 / M3）的三档门禁与需授权实机清单见 [全量分层验收手册](verification-m2m3.md)；启动与浏览器并发耗时基准复现见 [浏览器并发与性能实测](browser-performance.md)；系统架构与公开工具定义见 [独立架构设计](../design/final-v2.md) 与 [内部功能清单](../design/parity-matrix.md)。

## CI 分级规则

在 GitHub Actions 的运行摘要中查看 `CI scope`。每次运行都先在 Ubuntu 上检查分级规则、文档和图片。代码改动额外检查 JavaScript 语法。

| 范围 | 触发条件 | 额外验证 |
| --- | --- | --- |
| `docs` | 仅修改 README、变更日志、普通 Markdown 文档、图库图片或截图清单 | 无需安装依赖或启动 Windows |
| `quick` | 普通分支推送代码 | Ubuntu 上运行 stdio 协议、工具目录、接口契约及反例检查。未安装可选 SDK 的两项协议用例留给 Windows 回归 |
| `core` | PR 或 `master` 推送包含代码 | Windows PowerShell 5.1 的 `zero-desktop` 回归、M1 严格检查（跳过基准）、安装包升级、共享 stdio 会话及现代 HTTP 浏览器并发 |
| `full` | 手动运行 CI 或推送正式版本标签（如 `v1.2.3`） | 保留核心检查，使用 Windows PowerShell 5.1 与 PowerShell 7 分别运行 `zero-desktop`、`win32-native`、`live-desktop`，另跑 M3 严格离线检查。发布前还会校验版本和发布包 |

推送按推送前后的提交比较，PR 按测试合并结果与目标分支比较。新分支或无法比较时按代码改动处理。打包的 Wiki、接口覆盖矩阵、脚本和配置都按代码处理。连续推送会取消同一开发分支或同一 PR 的旧运行。`master` 只替换同类 Windows 任务，后续文档提交不会中断代码回归。手动运行和版本发布相互独立。

本地使用 Node.js 24 运行 `node --test .github/scripts/ci-scope.test.mjs` 可验证分级规则。

## 1. 运行前置与核心验收命令

- **基础环境**：Node.js ≥22、npm、Windows 10/11（离线原生检查需 Windows PowerShell 5.1）或 Linux（执行全平台离线项）；Python 3（执行 `test:parity` 与 `test:parity:negatives`）。
- **安全边界**：在共享开发机或 CI 环境中保持 `WCU_RUN_LIVE_DESKTOP=0`，使用下列审核入口运行验收，禁止直接用无过滤全量 `npm test` 触及交互桌面。

| 验收命令 | 验证范围与通过标准 |
| --- | --- |
| `npm run check:docs` | 检查页面链接、示例、命令和数据表。 |
| `npm run check:assets` | 离线校验配图清单、源文件、图像尺寸和内容。 |
| `npm run test:parity` | 校验 26 项公开工具的名称、顺序、JSON Schema 与 4 项注解、20 项白名单工具的可选 `browserSession`、配置注册表（92 条路径、45 个可持久化客户端设置与 2 个临时命令令牌）、15 项并发环境变量及内部功能清单覆盖，退出码 `0`。 |
| `npm run test:parity:negatives` | 运行 18 项契约与行为负例突变自检（覆盖工具参数、嵌套字段、设置范围、并发与会话行为等），验证每项均被精准拦截，退出码 `0`。 |
| `npm run check:pack` | 校验 4 个原生 DLL 与两个辅助程序的源码和产物哈希、精确 `package.json:files`（无通配符）、零必装运行时依赖、静态导入图零第三方包、6 份 Wiki 资源与 `ATTRIBUTION.md` 白名单、外置 MPL-2.0 PSL、MIT 许可与项目署名（详见 [LICENSE](../../LICENSE)）及扩展独立身份，退出码 `0`。 |
| `npm pack` + `npm run test:smoke -- ./xshu-computer-use-mcp-0.1.0.tgz` | 在隔离临时目录通过离线 `npm exec` 启动打包产物，完成 `initialize`、`notifications/initialized`、`tools/list`（26 项）、6 项 Wiki 资源读取与离线 `health` 校验，stdin 关闭后正常退出。 |
| `node test/install-host-fixture.mjs --self-test --tarball ./xshu-computer-use-mcp-0.1.0.tgz` | 解包 tarball 并在零 `node_modules` 条件下验证独立启动与协议响应，退出码 `0`。 |
| `npm run test:m1:strict` | 一键执行 M1 全部严格门禁（支持 `--json`、`--tap`、`--gate=<id>`、`--out=<file>`），要求 `failed=0` 且 `pendingWiring=0`。 |
| `npm run bench:golden` | 测量 `full`/`lite`/`lazy` 工具目录 UTF-8 字节量、10 次冷启至 `tools/list` 中位数及 5 组各 50 次预热调用合并后的 P95；完整启动与并发测量可结合 `npm run bench:startup` 及 [浏览器并发与性能实测](browser-performance.md)。 |
| `npm run test:safe` | 运行零桌面接触的隔离安全回归全集（`test/run-tests.mjs --tier=zero-desktop`，强制 `WCU_RUN_LIVE_DESKTOP=0`），退出码 `0`。 |

## 2. M1 门禁项与覆盖明细

`npm run test:m1:strict`（入口脚本 `test/m1-gates.mjs`）依次执行以下 23 项门禁：

| Gate ID | 对应脚本 / 机制 | 核心验证内容 | 默认离线状态要求 |
| --- | --- | --- | --- |
| `G-PARITY` | `docs/design/tools/check_parity_coverage.py --expect-browser-session` | 26 项工具契约、20 项 `browserSession`、配置与功能清单覆盖 | `PASS` |
| `G-PARITY-NEG` | `docs/design/tools/check_parity_coverage.py --self-test-negatives` | 18 项契约与行为负例突变拦截 | `PASS` |
| `G-PACK` | `scripts/check-build.mjs --pack` | 4 个 DLL 与两个辅助程序的完整性、打包清单、零必装依赖与许可/身份审计 | `PASS` |
| `G-TARBALL-SMOKE` | `npm pack` + `test/install-host-fixture.mjs` + `test/stdio-smoke.mjs` | 零 `node_modules` 解包与离线 `npm exec` 冒烟 | `PASS` |
| `G-BUNDLE` | `test/bundle-startup.mjs` | Node.js 与 Electron Node 模式下的零依赖启动 | `PASS` |
| `G-DISCOVERY` | `test/host-client-discovery.mjs` | 包入口、`full`/`lite`/`lazy`/`custom` 预设与 6 项 Wiki 资源发现 | `PASS` |
| `G-PEER-COMPAT` | `test/peer-compatibility.mjs --strict` | 多客户端协议协商、NDJSON + `Content-Length` 双帧及现代协议适配 | `PASS` |
| `G-CLIENT-MATRIX` | `test/m1-client-matrix.mjs --json --strict` | 协议客户端矩阵与 `--schema-compat=relaxed` 投影夹具 | `PASS` |
| `G-CONCURRENCY` | `test/e2e/m1-concurrency-scenarios.mjs --json --strict` | 并发隔离与故障注入模拟场景 | `PASS` |
| `G-GOLDEN-BENCH` | `node test/measure-tool-context.mjs --compare-baseline --enforce-latency` | 目录 UTF-8 字节量、冷启中位数与预热 p95 基准 | `PASS` |
| `G-W1-CONFIG` | `test/m1-config.mjs` | 无配置/空配置双起点、优先级、迁移幂等、热收紧与修复通告 | `PASS` |
| `G-W1-APPROVAL` | `test/m1-approval.mjs` | 审批需求收集、Elicitation/原生渠道选择、拒绝/取消与降级 | `PASS` |
| `G-W1-CONTROL` | `test/m1-control.mjs` | 同用户控制通道、实例路由、会话开关与可信轮次 | `PASS` |
| `G-W2-DESKTOP-LEASE` | `test/m1-desktop-lease.mjs` | 原生桌面租约互斥、队列资格、崩溃恢复与事务隔离 | `PASS` |
| `G-W2-STOP-GEN` | `test/m1-stop-generation.mjs` | 跨进程持久急停代次、局部取消不升代次与恢复门禁 | `PASS` |
| `G-W3-BROWSER-WS` | `test/m1-browser-workspaces.mjs` | 8 具名工作区并发、多标签真实重叠与同物理标签串行 | `PASS` |
| `G-W3-BROWSER-RES` | `test/m1-browser-resources.mjs` | 并发截图配额、下载暂存、空闲/显式回收与引用隔离 | `PASS` |
| `G-W4-SHARED-STATE` | `test/m1-shared-state.mjs` | 跨进程授权账本排他消费、应用上限与索引并发写保护 | `PASS` |
| `G-W4-WORKFLOW-STATE` | `test/m1-workflow-state.mjs` | v1/v2 工作流与经验笔记版本冲突、幂等结算与召回隔离 | `PASS` |
| `G-W4-WORKFLOW-CLAIMS` | `test/m1-workflow-claims.mjs` | Windows NTFS / POSIX 并发 `open('wx')` 一次性引用恰消费一次与崩溃清扫 | `PASS` |
| `G-W5-PROTOCOL` | `test/m1-protocol.mjs` | 双时代 stdio 握手、typed `requestId`、取消与权限天花板 | `PASS` |
| `G-W5-ROUTING` | `test/m1-target-routing.mjs` | `_meta`/参数优先级、命名引用、工作区关闭、批量边界与独立 `wait` | `PASS` |
| `G-LIVE-HEALTH` | `test/e2e/m1-concurrency-scenarios.mjs --scenario=M1-LIVE-01` | 授权实机下验证 `direct` 与 `quiet` 真实桌面只读 `health` | 默认 `SKIP`（需 `WCU_RUN_LIVE_DESKTOP=1`） |

可使用 `--gate=<id>` 单独复现任意单项，例如：

```powershell
node test/m1-gates.mjs --strict --gate=G-W4-WORKFLOW-CLAIMS
```

## 3. 专项基础能力复现要点

1. **双起点只读验证**：分别在空白临时数据目录（无配置文件）与含空 JSON 配置文件的目录启动服务，调用 `windows_computer_use_health`，确认无配置默认 `workMode` 为 `direct`、有配置文件默认 `workMode` 为 `quiet`，且均返回 `ok: true`。
2. **双时代协议与 Schema 兼容投影**：通过 `node test/m1-protocol.mjs`、`node test/peer-compatibility.mjs --strict` 与 `node test/schema-compatibility.mjs` 验证 `2024-11-05`–`2025-11-25`（默认零依赖 stdio）与 `2026-07-28`（`--protocol=modern`，需可选 SDK `@modelcontextprotocol/server@2.5.0`），以及 `--schema-compat=relaxed` 仅调整 `tools/list` 广告而不放松服务端校验。
3. **NTFS 一次性引用原子认领**：运行 `node test/m1-workflow-claims.mjs`，在多进程高并发下验证 `mcp/workflow-refs.mjs` 通过固定路径 `open('wx')` 守卫保证每轮仅一个调用者成功消费负载，且独占创建后、移动前崩溃时源引用不会被二次消费。
4. **四层 E2E 套件**：运行 `node test/e2e/run-e2e.mjs` 执行分级端到端测试；`tier1`（功能覆盖）、`tier2`（边界角落）与 `tier3`（跨功能组合）支持无头离线运行，`tier4`（真实交互场景）仅在授权独享设备下启用。

## 4. 验收记录模板与实机边界

每次在目标环境复现基础验收时，按需记录如下信息（可用 `--out <path>` 保存机器可读 JSON 报告）：

| 记录项 | 填写内容 |
| --- | --- |
| 验收日期与环境 | OS 版本、架构、Node.js 版本、npm 版本、PowerShell 版本、Python 版本 |
| 候选版本 / Tarball SHA-256 | `<version>` / `<64-hex>` |
| `npm run test:parity` & `test:parity:negatives` | `PASS` / `FAIL`（附退出码） |
| `npm run check:pack` & Tarball 冒烟 | `PASS` / `FAIL`（包文件数、零必装依赖确认） |
| `npm run test:m1:strict` | `passed / failed / skipped / pendingWiring`（报告路径） |
| `npm run test:safe` | `passed / failed`（套件总数与耗时） |
| `npm run bench:golden` | `full/lite/lazy` Schema 字节量、冷启中位数、热调用 p95 |

涉及真实鼠标、键盘、焦点借还、剪贴板恢复、物理 `Esc` 急停、隐藏桌面交互、个人浏览器扩展、WSL2 混合多进程及外部桌面客户端联调的实机验收，均统一纳入 [verification-m2m3.md §5](verification-m2m3.md#5-需授权的真实系统验收清单) 履行书面授权与签收流程。
