# Computer Use MCP 可用性基线与整改验收

## 2026-12-22 验收结论

基于 `6e295a1` 的工作树已修复评估中复现的九项 P0 问题。以下结论覆盖当前源码与本地夹具。后文第 1 至 8 节保留整改前的观察与前一次开发记录。

| 复现问题 | 本轮处理和验证 |
| --- | --- |
| 真实 MCP 调用导出失败 | Broker 与直连都保留原工具授权，由浏览器只读表格，前端原子写入并回读校验。拒绝同名覆盖和跨来源续传。 |
| 重复列、跨行、空表 | 同名列保留独立值，跨行展开并标注范围，合法空表与未找到表格分开。虚拟化、外部分页、加载中或超出预算会降低完整性判定。 |
| 工作区混用与预算串扰 | 确定连接、轮次和工作区后开始记录。一个工作区用完预算，其他工作区仍可执行。 |
| 并发步骤丢失 | 按步骤 ID 配对开始和结束事件。测试包含同毫秒开始、正序与倒序完成，以及两个并发 MCP 等待。 |
| 时间线过滤错误 | 先解析记录归属再过滤，冲突归属隔离，仅读取日志尾部 512 KiB 和最近 200 个匹配事件。 |
| 业务副作用被误报 | 只读步骤标为不适用，派发、响应、已验证、未知及外部决定分别记录。业务成功另以表单服务唯一提交和独立读回为准。 |
| 弹窗阻塞 | Agent 可用 `keypress` 和 `type_text` 回答提示框、确认框和输入框。未确认的写操作不会自动重放。 |
| 页面文字误报 | 实时浏览器工具不再根据标题或正文推断必须暂停、关页或换源。已通过本地帮助页验证普通控件仍可用，文档切换造成的暂时读取错误最多重试一次。 |
| 验收缺口 | 新增公开 MCP 业务、运行中心、证据、表格和恢复测试。实测字段写入应答丢失后回读值一致，实际输入一次。 |

### 业务端到端

Windows Broker 下，每轮读取两页随机订单，逐页校验 CSV、JSON 与 SHA-256，填写金额、处理弹窗并提交。再启动独立 MCP 与浏览器配置回读回执。每轮主流程 13 次工具调用，独立验证另用 2 次。下表记录主流程耗时，每种浏览器仅 3 个样本，P95 接近样本最大值。

| 浏览器 | 通过 | 中位数 | P95 | 重复提交 |
| --- | ---: | ---: | ---: | ---: |
| Chrome 159.0.8154.113 | 3/3 | 2261 ms | 2371 ms | 0 |
| Edge 159.0.4402.78 | 3/3 | 2175 ms | 2366 ms | 0 |
| Firefox 162.0.2，实验性 BiDi | 3/3 | 2576 ms | 2752 ms | 0 |

Edge 和 Chrome for Testing 159.0.8154.112 使用独立无头配置、未打包扩展、编译版本机主机。`--shipped` 保留当前工作树的 0.1.5 清单和 10 秒冷却，仅替换临时注册的本机主机名称。已验证既有标签授权、表格分页、跨站框架、浏览器及服务重启重连、权限撤销和工具栏急停。旧清单升级由另一个测试覆盖。原扩展即使版本号相同也需重新加载包含读表能力的工作进程。未测扩展商店分发或用户日常配置。

OpenCode 2.6.6 的脚本化本地模型驱动真实 CLI、Broker、MCP 和浏览器，并发修复后复测订单流程，执行 11 个工具调用，随机订单合计 79，只有一次 POST，独立回读成功。在线免费模型返回 `provider.free-limit` HTTP 429，实际工具调用为零，记为 SKIP。脚本化执行验证客户端协议和业务链路，无法据此推断在线模型自主规划成功率。

### OpenCode 子代理并发与故障归因

OpenCode 2.6.6 的一次主会话和四个子代理共用一条 MCP 连接。11:06:48 有五个页面并发打开成功。随后七个新工作区与一个已有工作区占满当时的八个名额，11:07:17 起新名称被拒绝。按事件和请求参数分别归因如下。

| 现象 | 证据和归因 | 处理 |
| --- | --- | --- |
| 关闭标签后新任务仍然报 `BROWSER_SESSION_LIMIT_REACHED` | 模型每次换用新名称，结束时只关闭标签。旧版将空工作区计入配额，固定脚本无需模型也能复现。 | 满额时按最后使用时间回收空闲的空工作区。保留有标签、在途请求或活跃下载的工作区。名额暂未释放时最多等 2 秒，超时明确报错。 |
| `list_windows` 返回成功且浏览器部分有配额错误 | 工具将具名工作区的失败藏在返回值内。 | 具名工作区满额时返回工具错误，浮窗区分等待和满额。 |
| 11:12:37 有效标签报 `BROWSER_SESSION_MISMATCH` | 调用遗漏会话名，一秒后相同标签补上名称即成功。旧版要求模型重复提供可从标签确定的信息。 | 省略会话时按当前连接和调用者的有效引用查找归属。显式指定的工作区和已绑定会话仍优先。 |
| 11:14:44 标签找不到 | 调用中的标签 ID 比原值多出 `834`，属于模型复制参数错误。 | 保留精确匹配，不猜测其他标签。 |
| 11:10:31 点击报 `BROWSER_ELEMENT_COVERED` | 点击命中另一个区域，属于当时的页面状态。单凭此事件无法判断选择目标是否合理。 | 对点击前已确认被遮挡的单次操作记录为未派发。批次中的较早步骤可能已生效，保留结果未知。 |

默认具名工作区上限从 8 调到 16，既有显式配置继续生效。stdio 连真实浏览器时 16 个不同页面同时到达测试站点。固定旧上限 8 后，stdio、传统 HTTP 和现代 HTTP 都通过两批各 8 个页面的验证。第一批只关标签，第二批全部获准，旧引用失效。同标签操作峰值为 1。另将上限设为 4，通过真实 OpenCode CLI 和本地脚本化模型驱动两批各 4 个页面，读取时省略会话名。修复前第 5 次调用失败，修复后 24 次调用全部成功。该测试验证工具在相同参数下的行为，未测在线模型自主派发子代理的成功率。

### 运行中心和性能

运行 `node .\mcp\cli.mjs ui` 打开运行中心。默认每 3 秒读取近期步骤。配置类型和标签页来源用于区分个人浏览器、持久配置、临时配置及外部浏览器，页面不会推断已登录的账号身份。仅在用户打开表格预览时读取已提交的证据包，校验后最多展示前 5 行、10 列，预览读取上限 16 MiB。真实控制测试停止了 alpha 的等待，beta 随后仍可读取。控制粒度为工作区，运行检查点仅用于定位。导出续作需同一连接、页面和数据源，重启或源变化需重新读取并使用新名称。

零桌面套件一次完整运行 **121/121**，无跳过，包含 PowerShell 7.4.13 原生门禁和可选 SDK 2.5.0 的现代 HTTP 测试。后续扩展、预览、工作区归属和文案改动已分别复测相关套件。另有 50 个 Windows 原生套件和 27 个实时桌面套件，未整档执行。可用性基线 5/5，覆盖表单、订单、目标定位、接管和崩溃恢复。契约 306/306，负例 18/18。归档独立启动能发现 28 个工具和 7 项资源。

千行表测试的单份提取对象为 65,431 字节，MCP 只返回一个文本块。公开全量工具目录 38,682 字节，较历史基线增加 11.93%，满足原 15% 上限。10 次冷启中位数 73.34 ms，250 次预热请求 P95 为 0.1509 ms。这些是本机工具目录开销，不能直接换算成具体模型费用。`--history` 已验证连续写入两轮，可积累版本、耗时、调用数、响应字节和独立验证次数。目前样本不足以确定长期趋势。

### 复测命令

```powershell
npm run test:safe
npm run test:browser-business
npm run test:usability
npm run bench:golden -- --enforce-latency
node test/e2e/browser-business.mjs --matrix --rounds=3 --broker --history=browser-history.jsonl
npm run test:extension-shipped
node test/m4/fanout.mjs
node test/m4/fanout.mjs --modern-http
npm run test:opencode -- --fanout
npm run test:opencode -- --scripted
npm run test:opencode
```

矩阵支持反复指定 `--browser=绝对路径`，或用 `WCU_TEST_FIREFOX_EXE` 指定临时 Firefox。扩展测试默认使用 Edge，`WCU_TEST_CHROME_FOR_TESTING` 可指定 Chrome for Testing。最后一条命令会向所选在线模型提交本地合成订单任务。依赖缺失和模型额度不足单列为跳过。

---

## 历史基线与前期记录

2026-12-21

以工作树干净的 `v0.4.1` / `6e295a1` 为基线，评估易用性、稳定性和故障恢复能力。

## 1. 基线方法

使用当前仓库已有的真实浏览器夹具和真实入口，不修改代码：

- Node.js `v24.24.0`
- 本地回环 HTTP 页面、隔离 Chromium/Edge profile、无真实用户账号
- 直接运行 browser/MCP 测试，并运行 `npm run test:safe`
- 结果分为：`PASS`（任务主路径可完成）、`PARTIAL`（底层能力存在但用户任务仍需手工拼接）、`FAIL`（缺少完成任务所需的一等能力）

## 2. 五个真实任务基线

| 任务 | 当前结果 | 已验证证据 | 用户可用性判断 | 关键缺口 |
| --- | --- | --- | --- | --- |
| 登录后搜索并填写表单 | **PASS** | `test/batch-browser.mjs`：form 单步 5 calls/618ms，batch 1 call/596ms，最终状态 `FORM:Fixture:Taipei:test:true`；扩展实测还通过 typing、dialog、user stop、释放和重连 | 常规填写可用；调用方必须自己组织 observe→act→verify | 没有统一任务结果/业务 verdict；验证码/登录等待仍靠调用方编排 |
| 多页订单查询 | **PARTIAL** | `test/bench-browser.mjs off 1 1 orders`：10 calls；coldOpen 601.8ms、firstFind 22.5ms、batch 224.1ms、warmOpen 263.9ms；`test/batch-page-targets.mjs` 通过 78 项 adversarial matrix、分页/行边界/导航/弹窗/并发工作区检查 | 单页查找、行内操作和多 workspace 可用；多页“继续查下一页直到完成”没有任务级接口 | 没有 maxSteps/deadline/checkpoint/resume；模型要自行维护页码、进度和失败恢复 |
| 表格导出 CSV/JSON | **FAIL（能力缺失）** | 当前 catalog 的 26 工具、20 个 browserSession 工具中没有 `extract/table/list/export`；现有能力是 snapshot/find/accessibility_tree/screenshot/download 等低层操作 | 能看到或逐行操作表格，但不能稳定地“一键导出带来源的数据集” | 缺结构化提取、coverage、row_sources、CSV sidecar、SHA-256 和完整性提示 |
| 弹窗/验证码人工接管 | **PARTIAL** | `test/takeover-turn.mjs`：桌面 indicator turn lifetime passed；`test/takeover-remote.mjs`：agent Esc、remote Esc/custom shortcut parser passed；`test/browser-extension.mjs`：dialog、userStop、releasedAfterTurn、reconnect passed | 停止、弹窗和桌面接管可用；人工完成后恢复浏览器任务不是一等流程 | 缺 browser-scoped assist request/wait/abort、接管前后 observation/context 失效与重新规划契约；验证码没有专门恢复状态 |
| 页面变化后的恢复 | **PASS 核心 / PARTIAL 任务体验** | `test/browser-observation.mjs`：完整 diff、0 次重复 AX 下载、dialog 中断、页面活动延长 idle；`test/browser-frames.mjs`：frame/navigation/removal 使旧 ID 失效；`test/browser-crash-recovery.mjs`：崩溃恢复通过且导航后不重复 replay | 危险重复动作防线较强，页面变化检测可靠；但用户仍需自己决定“重新观察后从哪一步继续” | 缺统一 effect ledger、recovery action、checkpoint/partial/follow-up 和可见失败时间线 |

### 2.1 运行稳定性额外发现

- `npm run test:parity`：304/304，26 tools、20 browserSession tools，PASS。
- `npm run test:parity:negatives`：18 个负例，PASS。
- `npm run test:safe`：核心浏览器、批处理、workflow、学习、Broker、HTTP legacy、M3 相关套件大多 PASS；modern HTTP 因缺少 optional SDK `@modelcontextprotocol/server@2.5.0` SKIP；`m3-native-hooks` 因环境缺 `pwsh.exe` 报 `Error: spawn pwsh.exe ENOENT`，属环境能力缺失。
- 单独运行 `test/workflow-recording.mjs` 时，先后出现 `WCU_POLICY_DENIED: invalid, expired or already used approval grant.` 和 `WCU_BROKER_CONFIG_CONFLICT: 已有后台服务的共享配置与当前客户端不一致。请统一配置。 如需切换，先完成任务并关闭所有相关客户端，等待约 2 分钟后重启。`；同一套件在隔离的 `npm run test:safe` 中 PASS。结论：不是核心 workflow 逻辑已被证明失败，而是“直接启动时被残留共享 Broker/审批状态阻塞”本身是用户体验缺陷。

## 3. 关键失败点（按用户影响排序）

### F0：表格/列表导出是硬缺口

这是五个任务中唯一明确的能力级 FAIL。当前工具适合“找一个控件并操作”，不适合“读取一个数据集并证明读全了”。继续堆 click/find 不能解决问题，应新增只读结构化提取契约，而不是让模型执行任意脚本。

### F1：没有统一的任务运行对象

`activity.mjs` 已有 `turnId/seq/status/steps/counts/terminalUntil`，但它是进度帧，不是可恢复的 Run。动作、观察、验证、审批和证据没有共享 `runId/stepId/effectId`，因此 UI 不能回答：任务为何停下、哪一步已产生副作用、下一步能否安全继续。

### F2：恢复能力分散在各工具

浏览器层已有导航/弹窗/崩溃/旧 element ID 失效防线，workflow 也有 origin/path/敏感字段校验；但恢复决策仍由上层 Agent 临时拼装。结果是底层“不会乱重放”，上层却没有“自动重新观察→给出继续/人工确认/结束”的统一 UX。

### F3：人工接管没有浏览器级协作契约

桌面 Stop/Takeover 已经可靠，但浏览器任务缺少明确的 `assist.request → assist.wait → assist.abort → fresh sync/replan` 生命周期。人工操作后，旧 observation/ref/context 的失效和恢复步骤没有以一等结果返回。

### F4：共享后台状态会阻塞直接使用

共享 Broker 配置冲突和一次性 approval grant 失效，对熟悉测试实现的人可诊断，对普通用户则表现为“任务突然不能开始”。应优先自动隔离、自动清理或把可恢复动作暴露给 UI，而不是要求用户等待约 2 分钟后重启所有客户端。

### F5：任务完成与业务成功没有分层

现有 actionStatus/verification 很好地表达“已派发/已观察/不确定/失败”，但没有稳定的业务 verdict、输出 schema、partial 结果和证据包。调用方仍需自行判断“工具调用成功”是否等于订单真的查到/导出完成。

## 4. 是否需要重构

**需要重构，但只重构上层编排和结果模型，不推倒底层。**

### 保留边界

继续保留并作为基础设施复用：

- `mcp/browser.mjs`、`mcp/browser-bidi*.mjs`：CDP/BiDi 和页面动作
- `mcp/browser-broker-domain.mjs`：会话隔离、FIFO、审批、workflow replay
- `mcp/policy.mjs`、`mcp/approval.mjs`、`mcp/stop-ledger.mjs`：权限、TOCTOU、急停
- `mcp/observation-budget.mjs`：预算、裁剪、spill
- 26 个现有 MCP 工具及现有 schema：先保持兼容

### 重构边界

新增一个位于 `tool-executor/activity` 与管理 UI 之间的 **Run Domain**，让所有任务遵循：

```text
observe → decide → approve → act → verify → recover | evidence
```

建议新增/抽取的模块：

- `mcp/run-domain.mjs`：Run/Step 生命周期、deadline/maxSteps、partial/checkpoint/resume
- `mcp/effect-ledger.mjs`：`effectState = applied | not_applied | unknown`，WAL、幂等查询和禁止盲重放
- `mcp/structured-extract.mjs`：table/list discover→target→extract，coverage 和 provenance
- `mcp/evidence-bundle.mjs`：截图、观察摘要、动作、验证、导出文件和 SHA-256

适配而非重写：`mcp/activity.mjs`、`mcp/tool-executor.mjs`、`mcp/server.mjs`、`mcp/management-service.mjs`。不重写 MCP 协议、CDP/BiDi、Broker 或原生输入栈。

## 5. 分阶段实施顺序

### Phase 0：把基线变成持续门禁（1 个短迭代）

交付：五个固定夹具任务、JSON 结果、每项成功率/耗时/恢复次数/人工介入次数。

- 将本文件五项任务固化为 `test/e2e/usability-baseline.mjs` 或等价入口。
- 强制每次使用独立 `WCU_DATA_DIR`、Broker identity 和 approval ledger，消除残留后台状态干扰。
- 把 `workflow-recording` 的直接启动冲突作为失败的运维 UX 用例，而不是只看隔离套件绿灯。

退出标准：五项任务都能单命令运行；环境缺失显示 `SKIP(platform|dependency)`，不伪装 PASS；工作树和临时状态自动清理。

### Phase 1：Run Domain + 可见任务时间线（最高优先级）

交付：任务详情页和统一事件流。

- 每个请求/步骤补充 `runId/stepId/observationId/contextId/effectId`。
- 将 `activity` 从进度帧扩展为脱敏 JSONL 事件：observe、plan、approval、act、verify、recovery、evidence。
- 统一返回 `actionStatus/effectState/recovery`，并把 `status completed` 与 `businessVerdict` 分开。
- UI 显示当前步骤、耗时、失败原因、下一步建议和“重新观察/继续/停止并锁定”。

退出标准：表单、弹窗、页面导航和浏览器崩溃四类已有夹具都能在同一 Run 时间线中回放，且危险动作没有重复派发。

### Phase 2：结构化提取与证据包（直接解决 FAIL）

交付：`extract_discover`、`extract_table`、`extract_list` 或一个等价的结构化 API；CSV/JSON 导出。

- 只读、loaded DOM only，不点击、不滚动、不分页隐式改变页面。
- 输出 `schemaVersion/kind/columns/rows/source/row_sources/spans/coverage/warnings`。
- 明确 `dataset_complete` 只能由证据支持，默认预算限制 rows/columns/bytes/time。
- CSV 旁带 metadata JSON、来源 URL/frame、coverage、SHA-256、原子写入。

退出标准：订单任务可从分页夹具导出结构化数据；用户能看到“导出了多少行、哪些页未加载、是否完整”。

### Phase 3：浏览器级人工协作与长任务恢复

交付：验证码/登录/弹窗的可用恢复流程。

- `assist.request/wait/abort`，并返回接管前后的 observation/context 代次。
- 人工操作后自动 fresh sync，旧 refs 全部失效；不允许自动重放写动作。
- 增加 `checkpointRef/partial/followUp/resume`，支持超时、取消、浏览器重启后继续。
- 让共享 Broker 冲突自动转为“隔离新 Run / 清理旧 lease / 可操作提示”，不再让用户等待固定 2 分钟。

退出标准：人工完成验证码后可继续原任务；页面漂移或 unknown effect 时系统能给出安全的三个选择：重新观察、人工确认、结束并导出证据。

### Phase 4：调试与体验增强

交付：只在前述能力稳定后实施。

- operation→request→console→page-change 的 debug evidence graph
- operation audit（脱敏、可删除、可配置保留期）
- 独立任务视频/Trace（与语义事件分离）
- Firefox capability/degraded matrix
- 真实网站 benchmark 和用户可读 showcase

## 6. 最终裁决

- **不建议全量重写。** 现有底层对表单、页面定位、frame、弹窗、崩溃恢复、权限和急停已经可用，且测试覆盖很深。
- **建议立即进行有边界的结构性重构。** 当前最大问题不是“动作做不到”，而是“任务做完后用户无法快速知道结果、无法导出可信数据、失败后不知道能否继续”。
- **第一刀不是重写浏览器层，而是 Run Domain + 结构化提取。** Phase 1 解决可见性和恢复，Phase 2 解决五项任务中的硬 FAIL；之后再做 assist 和长任务。
- 只有当 Phase 0/1 证明现有 `tool-executor`、Broker 事件和管理 UI 无法承载统一 Run，才把执行器进一步拆分；在此之前不要替换 CDP/BiDi、MCP 协议或安全策略栈。

## 7. 已落地实现（本轮）

### Phase 0：完成

新增 `test/e2e/usability-baseline.mjs` 与 `npm run test:usability`。每个任务使用独立临时 `WCU_DATA_DIR`、`WCU_APPROVAL_LEDGER`、`WCU_HOST_PORT_FILE`、state/activity/run-events 文件，并在结束时清理。当前五项结果均为 PASS：form、orders、table-targeting、takeover、recovery。

### Phase 1：Run Domain 与时间线已接入

新增 `mcp/run-domain.mjs` 和 `npm run test:run-domain`：

- 以 `connectionId + turnId + browserSession` 复用 Run，生成 `runId/stepId/eventId`。
- 记录 `run.started`、`step.started`、`tool.started`、`tool.finished`、`step.finished`、`run.finished` 事件。
- 支持 `maxSteps`、deadline 检查、显式 turn/connection 结算、`observationId/contextId/effectId`、`effectState`（`applied`/`not_applied`/`unknown`/`not_applicable`）、快照和事件列表。
- 可通过 `WCU_RUN_EVENTS_FILE` 追加脱敏 JSONL 事件。
- MCP 工具结果（通过 `WCU_RUN_DOMAIN_METADATA=1`）增加 `computer-use-mcp/runId`、`stepId`、观察/上下文/效果 ID，失败结果也保留标识。
- 管理 UI 提供 `/api/runs/timeline` 与 Runs 页面，限制大小并对 secrets、凭据和 URL 查询参数脱敏。

### Phase 2/3：结构化提取、证据包与协作恢复基础能力已落地

- `mcp/structured-extraction.mjs` 提供 discover/list/table 契约；`dataset_complete` 必须由逐行 `row_sources` 证据支持。
- `mcp/evidence-bundle.mjs` 提供确定性 CSV、meta sidecar、manifest、SHA-256、原子 staging/rename 和读取校验。
- `mcp/assist-lifecycle.mjs` 提供 request/wait/abort、人工介入后的 fresh sync/replan，以及 unknown/dialog/timeout 状态下禁止盲目重放写动作。
- `mcp/firefox-capabilities.mjs` 提供 verified/degraded/unsupported/unknown 能力矩阵和安全 fallback。
- Phase 0 隔离夹具清除继承的 approval secret、host endpoint 和 extension pipe，并输出残留诊断。

### 回归验证

- `npm run test:usability`：五项 PASS。
- `npm run test:run-domain`：PASS，6 个事件、2 个隔离 Run。
- `npm run test:smoke`：PASS，26 tools、7 resources。
- `npm run test:parity`：304/304 PASS。
- `npm run test:parity:negatives`：18/18 PASS。
- `npm run check:docs`：33 文档、804 链接 PASS。

### 当前回归验证补充

- 新增单测：structured extraction、evidence bundle、assist lifecycle、Firefox capability matrix、management timeline 均 PASS。
- `npm run check:docs`：35 文档、805 链接 PASS；`npm run check:pack`：144 发布文件、零必装运行时依赖 PASS。
- `npm run test:safe` 当前唯一失败是环境缺少 `pwsh.exe` 的 `m3-native-hooks`（精确错误 `Error: spawn pwsh.exe ENOENT`）；modern HTTP 仍因 optional SDK 缺失 SKIP。

## 8. 前一次整改验收（历史记录）

本轮将基线中记录的三项能力缺口接入产品路径，并完成 Broker 与 direct adapter 的隔离回归。

- 工具目录从 26 项扩展到 28 项，新增 `extract_table` 与 `evidence_bundle`。Parity 覆盖为 306/306，browserSession 工具 22 项，负例 18/18。
- Run Domain 已接入服务端工具事件，按 `connectionId + turnId + browserSession` 隔离 Run，并由管理接口提供按 browserSession 过滤的时间线。
- AssistLifecycle 已绑定浏览器工作区与浏览器动作，支持 request/wait/abort、人工介入后的 fresh sync/replan，以及 unknown effect、dialog 和 timeout 下的写入重放保护。
- autonomy-first 路径已接入服务端。正常浏览器结果没有未解决状态时会继续执行，不创建泛化阻塞 Assist。只有 human verification、dialog、`unconfirmed`、`stillLoading`、页面关闭或明确无法核对的 effect 才会进入人工介入。`test/autonomy-first.mjs` 与隔离 runner 套件通过。
- 结构化提取使用只读 DOM/BiDi 路径返回列、行引用和来源信息。证据包使用受限目录、原子写入、CSV sidecar、manifest 和 SHA-256 校验。
- `node test/browser-policy.mjs` 通过 30 项检查。`node test/workflow-recording.mjs` 在 Broker 与 direct adapter 下均通过，包含真实 Chromium replay、单次引用、origin drift 和隐私脱敏检查。
- `node test/browser-assist-integration.mjs`、`node test/browser-lane.mjs`（102 steps）、`node test/mcp-test.mjs`（28 tools）、`node test/assist-lifecycle.mjs` 均通过。
- Broker 专有的 `BROWSER_ELEMENT_COVERED` 误报已修复。命中测试返回结构化节点引用，而工作流传入整数 backend node id 时，两者数值相同也会被视为同一节点。`batch` 中的 workflow `run` 也会在会话能力检查前进入浏览器域，从而返回预期的显式 `browserTab` 参数错误。
- `npm run test:parity`、`npm run test:parity:negatives`、`npm run check:docs` 和 `npm run check:pack` 均通过。当前 safe suite 的环境限制仍是 optional SDK 缺失导致 modern HTTP SKIP，以及缺少 `pwsh.exe` 导致 `Error: spawn pwsh.exe ENOENT`。
