# Agent 浏览器自动化项目调研与 Computer Use MCP 优化建议

2026-12-22

本次调研覆盖 browser-use、BrowserSkill、Stagehand、Skyvern、BrowserGym，以及公开 GitHub Issues/PR 中反复出现的可靠性问题。目标是为 `@xshu/computer-use-mcp` 提炼可验证的交互设计、执行编排、恢复机制和工程防线。

## 1. 结论摘要

优秀项目的共同做法是把浏览器任务做成可观察、可暂停、可恢复的运行对象，而不是一串孤立工具调用。最值得借鉴的能力有六类。

本项目的首要原则需要明确为 **autonomy-first**。只要现有页面信息、任务目标、权限、目标元素和副作用验证条件足够，Agent 应继续完成任务。Assist 只用于缺少外部事实或无法安全推断的情况，不能因为存在潜在风险就默认把任务停住。

### 信息充分时的自动执行门槛

Agent 可以继续执行的条件应同时满足以下项目。

- 目标和下一步动作可以从当前 observation、workflow、用户指令或已批准计划中确定
- target、frame、documentVersion 和页面状态已经验证
- 动作权限和 origin policy 已满足
- 动作的副作用可以通过 read-only verify 或业务断言确认
- 没有未解决的 sensitive input、登录、OTP、CAPTCHA 或用户专属决定
- 之前的 effect state 不是无法核对的 unknown

满足条件时的处理顺序应为 `observe → verify readiness → act → verify → continue`。遇到 stale、加载中或短暂连接错误，先由系统自动 fresh observe、有限重试和重新规划。只有下面几类情况才进入阻塞 Assist。

- 页面要求用户提供 Agent 不掌握的外部事实
- 登录、OTP、CAPTCHA、支付确认等必须由用户完成
- policy 明确禁止自动执行
- effect state 无法通过只读观察或业务校验恢复
- 目标存在不可消除的歧义，继续执行有明显错误副作用

这个原则也适用于 dialog。已知语义、已批准且可验证的标准 dialog 可以自动处理。只有 dialog 内容要求用户判断，或处理结果无法验证时才请求人工。

1. **可见运行状态**。browser-use 的每一步都有 live progress、耗时、token、成本、transcript、workspace 文件和 OpenTelemetry trace。用户能知道当前步骤在做什么，结束后能复盘。
2. **长任务控制面**。browser-use 提供 `max_steps`、timeout、partial result、checkpoint、follow-up、context compaction、retry 和 delivery turn。长任务超时后仍能交付已完成内容。
3. **人机接管**。BrowserSkill 使用独立、可见的 Agent Window，需要时显式 borrow 用户 tab，任务结束归还。browser-use 和 Skyvern 都把登录、验证码、MFA 视为可暂停的人机协作状态。
4. **确定性动作接口**。Stagehand 把 `observe → act → extract` 分层。`observe()` 先给出候选动作，`act(Action)` 可以复用已观察的动作，减少同一意图重复推理。`extract()` 使用 schema 约束结构化结果。
5. **重试与幂等**。Skyvern 使用 `run_id + attempt + retry_pending` 作为幂等键。它区分 retry pending 和最终结果，避免外部系统在重试期间误判任务完成。
6. **浏览器状态就绪与重连**。Stagehand 和 browser-use 的 issues 反复涉及 page/frame 就绪竞态、CDP 断线、重连后事件监听器丢失、浏览器关闭后无限重试。优秀修复都先确认状态，再执行一次有限重连，并恢复监听器。

当前 Computer Use MCP 已经具备 Run Domain、AssistLifecycle、Browser Broker、browserSession、结构化提取、证据包、workflow replay、approval 和 StopLedger。下一阶段应该把已有能力集中成可见的 Run Center，并补齐重试预算、幂等、就绪屏障、trace 和业务结果层。

## 2. 项目能力与交互设计

### 2.1 browser-use

公开资料显示，browser-use 1.0 的运行结果可以提供步骤数、运行时长、usage、成本、完整 transcript、workspace 输出和 OpenTelemetry spans。

- Observability 文档
  - [Observability](https://docs.browser-use.com/open-source/observability)
  - [Monitoring and Observability](https://github.com/browser-use/browser-use/blob/834269609082d187ca0250de2c06d93799dac92d/skills/open-source/references/monitoring.md)
- 长任务文档
  - [Long tasks](https://docs.browser-use.com/open-source/long-tasks)
  - [Agent instructions](https://docs.browser-use.com/open-source/agent.md)
  - [Browser sessions and follow-ups](https://docs.browser-use.com/cloud/agent/sessions)

可借鉴的交互方式

- 每步显示动作首行、失败原因和耗时
- 运行结果显式区分 completed、partial、failed
- checkpoint 既能保存中间结果，也能标记 partial
- follow-up 复用同一浏览器会话和上下文
- 同一 session 可以继续任务，减少重新登录和重复观察
- 运行结束展示 tokens、成本、请求数和 transcript

公开问题及启示

- [Issue #784](https://github.com/browser-use/browser-use/issues/784) 报告 `max_failures` 无法阻止连续失败循环。问题暴露了“失败次数”和“错误次数”语义不清，以及缺少 consecutive failure breaker。
- [Issue #221](https://github.com/browser-use/browser-use/issues/221) 请求 human-in-the-loop，包括 pause/resume、重定义任务、执行前确认和人工接管浏览器。
- [Issue #1275](https://github.com/browser-use/browser-use/issues/1275) 报告 CDP 断线后进入无限重开 context 循环，原因与 failure counter 没有递增有关。
- [PR #3900](https://github.com/browser-use/browser-use/pull/3900) 修复只检查 CDP client 是否存在、却没有检查 WebSocket 是否仍为 OPEN，导致掉线后跳过重连。
- [Release 0.5.4 的 crash recovery 说明](https://newreleases.io/project/github/browser-use/browser-use/release/0.5.4) 展示了页面、context、browser 被用户关闭、浏览器崩溃、profile 锁和启动失败都需要统一恢复路径。

对 Computer Use MCP 的映射

- Run Domain 增加 `consecutiveFailureCount`、`retryBudget`、`failureClass` 和 `loopBreaker`。
- `WCU_BROKER_OPERATION_FAILED` 继续细分为 transient、stale、policy、user_action_required、fatal。
- 重连前检查 CDP、page、frame、session 的实际状态，不能只检查对象是否存在。
- 重连成功后重新安装 dialog、download、network、captcha 和 observation listeners。
- Run 结果增加 `partial`、`checkpointRef`、`followUpAllowed`。

### 2.2 BrowserSkill

BrowserSkill 的 README 强调“你的 Agent，你的浏览器”，使用独立可见 Agent Window，显式 borrow 用户 tab，需要时暂停让用户接管，任务结束归还 tab。它也支持按浏览器 Profile 命名和绑定任务。

- [BrowserSkill README 中文](https://github.com/tencent/browserskill/blob/7ca29ca19157d3c53a636f9019e5ccbcc0cea58f/README.zh-CN.md)
- [BrowserSkill repository](https://github.com/Tencent/BrowserSkill)

可借鉴的交互方式

- Agent Window 独立可见，用户不用猜 Agent 正在控制哪个窗口
- borrow 是显式操作，借用对象、归还状态和权限边界可见
- Profile 用名字选择，用户能理解“哪个浏览器账号正在执行”
- 人工接管是正常流程，不是错误弹窗
- 任务结束主动归还 tab，降低用户浏览环境被污染的风险

公开问题及启示

- [Issue #44](https://github.com/Tencent/BrowserSkill/issues/44) 讨论外部链接误落入 Agent Window，说明 Agent Window 必须维护 tab 白名单、opener 关系和非法 tab 的迁移策略。
- [Issue #273](https://github.com/Tencent/BrowserSkill/issues/273) 报告本地 WebSocket daemon 仅验证 extension origin 形状，未严格验证是否为自家扩展。这是本地控制面必须做强身份认证的例子。

对 Computer Use MCP 的映射

- 当前 browserSession 和 workspace 隔离继续保留，管理 UI 增加可见的 Agent Window、Profile、借用 tab 和归还状态。
- 扩展连接继续使用 compiled host、pipe challenge 和 scope 校验。新增安全回归，确保任意伪造 extension origin 无法接入。
- 为每个 tab 维护 `ownedByRun`、`borrowedFromUser`、`openerTab` 和 `returnPolicy`，把 tab 白名单展示给用户。
- 对外部新 tab 建立默认安全策略。未知 opener 的 tab 进入 pending，而不是自动纳入当前 Run。

### 2.3 Stagehand

Stagehand 明确提供 AI primitives `act`、`extract`、`observe`，并支持把 `observe()` 产生的 Action 直接传给 `act()`，从而避免重复推理。

- [Stagehand introduction](https://docs.stagehand.dev/v4/first-steps/introduction.md)
- [Stagehand act](https://docs.stagehand.dev/v4/basics/act)

可借鉴的交互方式

- observe 是可预览的动作计划
- act 接受自然语言，也接受经过观察确认的确定性 Action
- extract 使用 schema 输出，减少自由文本解析
- 用户可以在 act 前检查候选动作

公开问题及启示

- [Issue #1287](https://github.com/browserbase/stagehand/issues/1287) 报告新页面创建后 5 秒内没有 top-level Page，说明 page 创建成功和 page 可用之间需要就绪屏障。
- [PR #920](https://github.com/browserbase/stagehand/pull/920) 修复新 page 的 root frame id 还未可用就执行 act/extract/observe 的竞态。
- [Issue #623](https://github.com/browserbase/stagehand/issues/623) 报告 Next.js API Route 中 `window.processDom` 未注入，说明运行环境差异需要明确 capability 和降级路径。
- [Issue #313](https://github.com/browserbase/stagehand/issues/313) 报告强制 extraction tool 在空数组时失败并丢失之前结果，说明批量提取必须保留已提交 chunk，并对空结果定义成功语义。

对 Computer Use MCP 的映射

- 在 BrowserLane 增加统一 `pageReady` barrier，至少确认 page、document、root frame、DOM runtime 和 target queue 都可用。
- 将 `find/element_info/click/set_value/extract_table` 的观察结果生成可复用 `observationRef`，后续 act 可以声明复用观察，避免模型重复搜索。
- 提取分页数据时采用 chunk checkpoint，空页是合法结果，不能覆盖已有结果。
- 将 DOM、BiDi、extension、headless 能力矩阵直接返回给 Run Center。

### 2.4 Skyvern

Skyvern 的生产文档和 API 把 retry pending、attempt、webhook 语义写得很清楚。每次重试共享一个 run_id，但外部系统必须使用 `run_id + attempt + retry_pending` 作为幂等键。

- [Skyvern production error handling](https://www.skyvern.com/docs/developers/production.md#error-handling)
- [Skyvern retry_workflow_run](https://www.skyvern.com/docs/llms-full.txt#51)
- [Skyvern CAPTCHA handling](https://github.com/naman06dev/skyvern-docs/blob/b375ba6568ff97c7496e9de9cebfc090ef87838b/docs/going-to-production/captcha-bot-detection.mdx)

可借鉴的交互方式

- retry pending 是可见中间状态，不伪装成失败或完成
- webhook 可选 every_attempt 或 final_only
- 任务可以通过 retry API 继续原 workflow
- CAPTCHA 进入明确的人工介入状态，等待窗口和下一步有契约
- workflow run 保留 attempt 语义，便于 UI 展示和外部幂等

公开问题及启示

- [Issue #278](https://github.com/Skyvern-AI/skyvern/issues/278) 展示 LLM provider 失败会导致步骤重试和最终 failed，说明模型错误必须作为独立 failure class 记录。
- [Issue #733](https://github.com/Skyvern-AI/skyvern/issues/733) 展示 Windows/WSL/Docker 浏览器创建失败，说明浏览器能力、平台依赖和启动诊断需要在 preflight 阶段暴露。

对 Computer Use MCP 的映射

- Run Domain 增加 `attempt`、`retryPending`、`retryAfterMs`、`idempotencyKey`。
- 对重复调用返回稳定的 `runId/stepId/effectId`，禁止调用方仅凭 runId 判断最终结果。
- 预检阶段明确报告 `pwsh`、optional SDK、浏览器 executable、扩展 host、CDP/BiDi、profile lock 等能力。
- human verification、login、OTP、CAPTCHA 统一进入 `assist.required`，不再混用 generic failed。

### 2.5 BrowserGym / ShopGym

BrowserGym 的研究框架强调标准化 observation、action error 和可复现 trace。公开研究资料中常见的 episode 结构包含目标、tab 列表、当前页面内容、上一动作错误和明确的 max steps。ShopGym 使用 think/action/memory 循环，并在达到 max steps 或报告不可行时结束任务。

- [BrowserGym paper](https://export.arxiv.org/pdf/2412.05467v3)
- [ShopGym trajectory details](https://arxiv.org/html/2605.16116v2#A16.T12)

可借鉴的交互方式

- 每次 observation 都携带上一次 action error
- episode 有清晰的 max steps 和终止原因
- trace 可复现，便于模型、页面和执行器分别评估
- 任务结束原因区分 success、infeasible、timeout、step limit

对 Computer Use MCP 的映射

- Run 事件流增加 `lastActionError`、`terminationReason`、`stepBudgetRemaining`。
- 将动作选择质量和执行器可靠性分开统计。
- 为固定夹具保留可重放 trace，并在 benchmark 中输出成功率、平均 steps、恢复次数、人工介入次数和重复动作数。

## 3. 公开 Issues 归纳

| 问题族 | 公开证据 | 对用户的表现 | 当前项目风险 | 建议整改 |
| --- | --- | --- | --- | --- |
| 连续失败循环 | browser-use #784、#1275 | Agent 反复执行同一失败动作，用户只能强制停止 | Run 已有 maxSteps，但缺少失败模式检测和 loop breaker | 连续同类失败阈值、动作指纹、自动暂停并给出三选项 |
| CDP 掉线或浏览器崩溃 | browser-use #1275、PR #3900、#6022 | 页面存在但所有工具调用失败，重连后 dialog/download 也失效 | Broker 有重连和 crash recovery，但监听器恢复需统一审计 | connection state machine、重连后 listener replay、一次性重试预算 |
| Page/Frame 尚未就绪 | Stagehand #1287、PR #920 | 新 tab 已返回但下一步找不到 page/frame | BrowserLane 已有 frame routing，仍需统一 pageReady barrier | 创建、导航、root frame、DOM runtime 四阶段 ready |
| 覆盖层或节点误判 | 当前项目已遇到 Broker `BROWSER_ELEMENT_COVERED` | 用户看到正常按钮，Agent 却拒绝点击 | 整数 node id 与 frame node object 曾产生自误报 | 统一 NodeRef schema，比较前规范化，保留 hit-test evidence |
| 位置器猜测与 timeout | browser-use #1514 及公开 locator 规格 | Agent 猜 selector，等待 30 秒后才失败 | 当前工具会返回 stale/ambiguous，但错误提示仍可更快指导重观察 | locator evidence、0 matches 立即重观察、timeout 预算归一化 |
| 人工接管缺少闭环 | browser-use #221、browser-use web-ui #596、Skyvern CAPTCHA | 用户完成验证码后 Agent 不知道是否继续 | AssistLifecycle 已有基础能力 | 增加 visible pending 状态、fresh sync 结果和恢复按钮 |
| 重试误判完成 | Skyvern production docs | 外部系统把 retry pending 当成最终结果 | Run Domain 需要 attempt 语义 | webhook/event 明确区分 pending、attempt finished、final |
| 扩展或本地 daemon 鉴权 | BrowserSkill #273 | 伪造扩展可能控制真实登录浏览器 | 当前项目已有 pipe challenge 和 host 校验，需要持续回归 | extension identity pinning、challenge、origin、profile、scope 五层校验 |
| Agent Window tab 泄漏 | BrowserSkill #44 | 用户新开的 tab 被 Agent 自动接管 | browserSession 解决了部分隔离问题 | tab ownership、opener allowlist、未知 tab pending |
| 结构化提取丢数据 | Stagehand #313、Skyvern 大表格修复记录 | 分块提取中途失败，之前数据丢失 | 当前 evidence bundle 是原子写入，但分页 checkpoint 仍可增强 | chunk manifest、partial export、resume from page/row |
| 平台启动依赖 | Skyvern #733 | 浏览器或 native worker 启动失败但用户只看到 generic error | 当前 safe suite 已暴露 `pwsh.exe ENOENT` 和 optional SDK 缺失 | preflight capability panel、可执行修复提示、SKIP 与 FAIL 分离 |

## 4. 针对 Computer Use MCP 的整改路线

### P0：Run Center 和执行状态统一

目标是让用户一眼回答“正在做什么、卡在哪里、是否安全继续”。

1. 在管理 UI 增加 Run Center 页面，不只显示 timeline API。
2. 每个 Run 显示当前 phase、current step、elapsed、remaining budget、attempt、last action error、effect state、browser profile、browserSession 和 tab ownership。
3. 将 `assist.required`、`retry.pending`、`policy.blocked`、`browser.reconnecting` 设计成独立状态卡片。`assist.required` 只表示确实缺少外部信息或无法安全推断，不能作为普通错误的统一包装。
4. 为每个状态提供明确动作。
   - 重新观察
   - 继续当前 Run
   - 人工接管
   - 结束并导出证据
5. 运行结束显示业务 verdict、结构化输出、证据包、失败分类和成本摘要。

建议新增接口

- `GET /api/runs/:runId`
- `GET /api/runs/:runId/events?cursor=`
- `POST /api/runs/:runId/pause`
- `POST /api/runs/:runId/resume`
- `POST /api/runs/:runId/reobserve`
- `POST /api/runs/:runId/abort`
- `GET /api/runs/:runId/evidence`

### P1：流畅度和可靠性

1. **统一 ready barrier**。所有 browser action 在执行前确认 page、document、root frame、DOM runtime 和 target queue。ready 通过后直接执行，不因为存在 assist 能力就暂停。
2. **统一 NodeRef**。整数、frame 节点对象、public element id 进入同一个规范化层，避免同一元素被判为覆盖或 stale。
3. **失败分类与有限重试**。
   - transient network、page loading、CDP reconnect 可自动重试一次
   - stale element 先 fresh observe，再重试一次
   - 信息充分且可验证的 unknown 先执行只读 reconciliation，再决定是否继续
   - policy、sensitive input、human verification 直接进入人工或终止状态
   - 同一 action fingerprint 连续失败两次，自动暂停
4. **幂等键**。采用 `runId + stepId + attempt + effectId`，所有写操作记录 dispatch、ack、verify 三个阶段。
5. **listener replay**。CDP 重连后重新安装 dialog、download、network、frame 和 observation 监听器。
6. **快照复用**。`find`、`element_info`、`click.inspect`、`set_value` 允许共享同一个 observationRef，减少重复 DOM/AX 下载和模型推理。
7. **流式进度**。管理 UI 使用 SSE 或 WebSocket 接收事件，不依赖定时轮询。

### P2：交互体验和可恢复长任务

1. Agent Window 和借用 tab 状态可见。
2. Assist 卡片显示接管原因、接管对象、等待时长、fresh sync 结果和下一步建议。
3. workflow replay 支持 checkpoint、partial export、follow-up 和 resume。
4. 表格提取支持分页 chunk checkpoint 和断点续导。
5. 用户可以在任务中修改目标，系统保留原目标和新目标的审计关系。
6. 错误信息采用“发生了什么、为什么、推荐下一步、是否会产生副作用”的四段结构。

### P3：可观测性和性能基准

1. 每个 Run 输出 action latency、observe latency、LLM latency、CDP latency、queue wait 和 retry count。
2. 输出 tokens、cost、cache hit、截图字节、DOM/AX 字节和 evidence bytes。
3. benchmark 固定五类任务。
   - 登录后搜索和表单填写
   - 多页查询
   - 表格提取和 CSV 导出
   - CAPTCHA/OTP 人工接管
   - 页面变化、浏览器崩溃和重连
4. 每次版本对比以下指标。
   - 任务成功率
   - P50/P95 完成时间
   - 平均 steps
   - 人工介入次数
   - 恢复次数
   - 重复写动作数
   - 错误分类准确率
   - 证据完整率

## 5. 推荐的用户交互主流程

```text
创建 Run
  ↓
预检浏览器、Profile、MCP、依赖和权限
  ↓
显示计划与风险动作
  ↓
执行 Observe → Plan → Approve → Act → Verify
  ↓
实时显示当前步骤、耗时、预算和证据
  ├─ transient failure → 有限自动恢复
  ├─ stale/page drift → 重新观察并重新规划
  ├─ login/OTP/CAPTCHA → Assist 卡片并等待人工
  ├─ unknown effect → 禁止重放，要求 fresh sync 或人工确认
  └─ completed → 展示业务 verdict、输出和证据包
```

## 6. 最优先的三个落地改动

### 第一项：Run Center，而不是继续增加孤立工具

已有 Run Domain 和 management timeline 是基础。下一步把 API 变成用户可操作的页面，提供 pause/resume/reobserve/abort 和证据下载。这项改动对用户价值最高，也最能吸收 browser-use 的 live progress、BrowserSkill 的接管体验和 Skyvern 的 retry pending 语义。

### 第二项：统一恢复控制器

把当前散落在 BrowserLane、Broker、AssistLifecycle、workflow replay 的恢复逻辑收敛成 `RecoveryController`。它负责状态分类、重试预算、动作指纹、幂等键、listener replay 和最终 termination reason。这个控制器直接对应公开 Issues 中最频繁的无限循环、掉线、page/frame 竞态和错误重试问题。

### 第三项：把 observation 变成可复用证据

为每次 snapshot/find/selector.resolve/click.inspect 生成带 documentVersion、frame、tab、timestamp 的 observationRef。后续动作显式引用它，页面变化时由系统返回 stale 并要求 fresh observe。这样既减少重复推理，也能把“为什么点击这里”展示给用户和审计系统。

## 7. 验收标准

- Run Center 能展示 100% 的 Run 状态转移，用户可从 UI 继续、重新观察、接管或结束任务。
- 同一 action fingerprint 连续失败达到阈值后，系统不会继续自动循环。
- CDP 断线恢复后，页面、frame、dialog、download 和 network handler 都恢复。
- BrowserSkill 类 tab 泄漏场景会进入 pending 或回收，不会静默纳入 Agent Window。
- 所有重试事件都携带 attempt 和 retry_pending，外部调用方不会把中间状态当最终结果。
- 结构化提取在中途失败时保留已有 chunk，并能从 checkpoint 继续。
- 失败信息包含原因、风险、副作用状态和推荐动作。
- benchmark 每次输出成功率、P50/P95、步骤数、人工介入、恢复次数、重复动作和证据完整率。

## 8. 扩展调研与项目分层

前面的项目已经覆盖 browser-use、BrowserSkill、Stagehand、Skyvern 和 BrowserGym。这个集合足以支撑初步方向判断，不能代表完整同类市场。继续复核后，浏览器 Agent 生态更适合按四层比较。

| 层级 | 代表项目 | 决策者 | 主要价值 | Computer Use MCP 应参考的部分 |
| --- | --- | --- | --- | --- |
| 全自主 Agent 框架 | browser-use、Skyvern、LaVague、AgentQL | 框架内置 Agent loop 或 workflow | 目标到任务完成、视觉/DOM 推理、重试和生产任务 | 长任务、重试预算、人工接管、schema extraction、失败分类 |
| Coding Agent 浏览器工具 | Playwright MCP、Chrome DevTools MCP、BrowserMCP、Vercel agent-browser | 外部 Agent 选择每一步 | MCP/CLI 工具面、低 token 观察、调试、会话管理 | 工具契约、snapshot、dialog、console/network、会话恢复和 CLI 体验 |
| 浏览器运行基础设施 | Browserbase、Steel、Browserless、Hyperbrowser | 外部 Agent 或工作流服务 | session、profile、远程 CDP、容量、隔离和反爬 | preflight、能力矩阵、session 生命周期、容量错误和恢复信号 |
| 评测与研究环境 | BrowserGym、AgentLab、WebArena、WebVoyager、WorkArena | 评测编排器或研究 Agent | 标准 observation、action error、trajectory、终止原因和可复现评测 | trace schema、benchmark、失败分类和回归夹具 |

因此，产品对标不能只问“哪个 Agent 最聪明”。需要分别比较 planner、tool surface、browser runtime、human control 和 evaluation。Computer Use MCP 的定位更接近 coding-agent 工具加本地运行时，Run Domain、Broker、AssistLifecycle、审批和 StopLedger 又补上了生产执行层能力。

## 9. 新增项目的证据与 Issue 剖析

### 9.1 Playwright MCP

Playwright MCP 代表“给外部编码 Agent 提供结构化浏览器工具”的路线。它的优势是基于 Playwright 的可访问性快照、稳定的 element ref、跨 Chromium/Firefox/WebKit 能力，以及较清晰的浏览器工具契约。它没有内置完整任务规划器，任务推进、重试和业务成功判断由上层 Agent 负责。

公开资料

- [Playwright MCP repository](https://github.com/microsoft/playwright-mcp)
- [Issue #595，dialog blocks snapshot](https://github.com/microsoft/playwright-mcp/issues/595)
- [Issue #1113，缺少浏览器二进制安装前置说明](https://github.com/microsoft/playwright-mcp/issues/1113)
- [Playwright MCP v0.0.85 release](https://newreleases.io/project/github/microsoft/playwright-mcp/release/v0.0.85)

Issue #595 的复现路径是 click 触发原生 alert、confirm 或 prompt，后续 snapshot 一直等待。根因是工具调用没有把 dialog 作为第一类结果返回，客户端也没有稳定的 dialog type、message 和处理句柄。用户看到的是调用挂起，Agent 无法判断页面是否停在确认点。对 Computer Use MCP 的映射是保持当前 `dialog` 结构化返回、提供 `dialog_pending` Assist 状态、避免对话框出现时继续等待普通页面观察，并确保已知 dialog 可以自动处理。

Issue #1113 的复现路径是用 `npx @playwright/mcp@latest` 直接启动服务，然后 Agent 调用 browser_install。根因是 npm 临时执行不会替用户安装与当前 Playwright 版本匹配的浏览器二进制。这个问题属于 capability preflight 和文档契约缺失。当前项目应在 health/preflight 明确报告浏览器 executable、CDP/BiDi、native helper、PowerShell 和 optional SDK，而不是等第一次浏览器动作才失败。

v0.0.85 的发布说明还显示 snapshot 语义会受到 inert、modal、container name 和 table header 等可访问性规则影响。可借鉴点是把 snapshot 的 document version、模态状态和过滤规则作为 observation metadata，避免 Agent 把“看不见”误判成“元素不存在”。

### 9.2 Chrome DevTools MCP

Chrome DevTools MCP 代表“把 DevTools 能力暴露给编码 Agent”的路线。它在 console、network、performance、DOM、页面生命周期和调试证据方面强于普通 click/fill 工具，适合诊断复杂页面。它的风险也集中在 CDP 连接、长会话和 DevTools 状态生命周期。

公开资料

- [Chrome DevTools MCP repository](https://github.com/ChromeDevTools/chrome-devtools-mcp)
- [Issue #1094，长会话断连和重复 approval](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/1094)
- [Issue #775，suspended/frozen tabs 无法 auto-connect](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/775)
- [Issue #2466，gone CDP session 同步抛错](https://github.com/ChromeDevTools/chrome-devtools-mcp/pull/2466)
- [Chromium Issue 597107580，navigation 后 stale extraHandles](https://issues.chromium.org/issues/597107580)

Issue #1094 的复现表现是长时间 coding-agent 会话中 Chrome 仍在 remote debugging，MCP 却反复断开重启，并重复弹出 remote debugging approval。根因是连接生命周期和重连策略没有与长会话状态绑定，重连还产生了新的授权交互。用户看到的是工具偶发失效、审批疲劳和浏览器状态漂移。当前项目的 Broker、browserSession 和 StopLedger 应增加 connection generation、reconnect count、approval reuse 和 listener replay 的可见事件。

Issue #775 的复现表现是开启 autoConnect 后连接 frozen 或 suspended tab 超时。根因是 browser target 存在，但它没有及时恢复到可交互状态。这个问题说明“CDP endpoint 存在”不能作为“页面 ready”的充分条件。BrowserLane 的 page、document、root frame、DOM runtime ready barrier 应统一对外暴露。

PR #2466 说明 CDP session 在页面关闭或 source map 仍加载时消失是正常生命周期事件。同步抛错会穿透 Agent 代码并让进程退出。对当前项目的启示是把 session gone 归为可分类的 transient/fatal 结果，给出 retryable、effect state 和 termination reason，而不是只返回 generic broker failure。

Chromium Issue 597107580 的问题是 navigation/reload 后旧 ElementHandle 保留在 extraHandles 中，后续 DOM.describeNode 永久失败。根因是句柄没有在 document generation 变化时清理。它和当前项目曾遇到的 backendNodeId 自误报属于同一个大类。统一 NodeRef、documentVersion 和导航后的引用失效是必要的基础设施。

### 9.3 BrowserMCP

BrowserMCP 代表“浏览器扩展连接到本地 MCP daemon”的路线，用户体验接近 BrowserSkill，但产品目标更偏向多浏览器 profile 和 coding-agent 接入。

公开资料

- [BrowserMCP repository](https://github.com/BrowserMCP/mcp)
- [Issue #222，多 Chrome profile 被拒绝并无限重试](https://github.com/BrowserMCP/mcp/issues/222)
- [BrowserMCP changelog，2.4.0 支持多浏览器](https://browsermcp.io/changelog)

Issue #222 的复现路径是两个 Chrome profile 都装有扩展，daemon 只保留一个，另一个以 `anotherBrowser` 被拒绝并定时重试。profile 交替成为活动浏览器时，旧 tab ref 也会失效。根因是 daemon 的连接所有权模型只支持单一活动浏览器，拒绝端缺少明确 backoff、用户可见状态和 session 迁移语义。对 Computer Use MCP 的映射是继续强化 browserSession、workspace、tab ownership、scope 和 reconnect generation。拒绝连接要返回结构化 `capacity/conflict/retryAfter`，而不是让扩展静默循环。

### 9.4 BrowserOS

BrowserOS 是可见浏览器 Agent 产品，重点是聊天式任务、真实 profile 和用户浏览环境中的连续操作。它提供了用户体验上的重要参照，也暴露了“Agent 与用户共享真实浏览器”带来的安全问题。

公开资料

- [BrowserOS repository](https://github.com/browseros-ai/BrowserOS)
- [Issue #441，chat session 错误使用自己的 tab](https://github.com/browseros-ai/BrowserOS/issues/441)
- [WebPromptTrap analysis](https://www.catonetworks.com/blog/webprompttrap-new-indirect-prompt-injection-vulnerability/)

Issue #441 的复现描述是 Agent 在处理多个链接时，把运行 Agent 的主 tab 导航到了其中一个链接。根因是运行 tab、工作 tab 和用户 tab 的 ownership 关系不够显式，Agent 不能稳定地区分“当前控制面”和“被打开的工作页”。这与 BrowserSkill 的 tab 泄漏问题是同一类风险。当前项目应在 management UI 展示 ownedByRun、borrowedFromUser、openerTab 和 returnPolicy。

WebPromptTrap 进一步展示了更严重的边界。恶意网页内容可以诱导 Agent 生成可信外观的授权摘要，再推动用户完成 GitHub 授权。这里的根因不是单个 selector bug，而是 untrusted page content、模型计划、用户批准和高权限 OAuth 之间缺少清晰的数据边界。当前项目已有 page content boundary、approval 和 scope，应把“页面内容建议”与“用户批准的安全意图”分成独立事件，并在 approval UI 显示原始目标、origin、权限和副作用。

### 9.5 AgentQL

AgentQL 代表“自然语言查询和自愈提取”的路线。它比传统 selector 更适合页面结构变化，提供 Python/JavaScript SDK、REST API、浏览器扩展和自然语言 query。它的优势在 extraction ergonomics，风险在查询可解释性、成本和结果验证。

公开资料

- [AgentQL repository](https://github.com/tinyfish-io/agentql)
- [AgentQL documentation](https://docs.agentql.com/)
- [AgentQL API metadata](https://api.github.com/repos/tinyfish-io/agentql)

本次公开资料核对显示 AgentQL 的主要价值是 queryData、getByPrompt、分页采集、登录和 UI interruption 处理。它没有像 BrowserGym 那样提供标准化 episode，也没有像 Skyvern 那样把 retry pending 作为主要生产契约。对当前项目的可借鉴部分是把 `extract_table` 的 selector 模式扩展为受 schema 约束的自然语言 query，同时必须保留列来源、row ref、documentVersion 和 evidence bundle，避免“自愈”变成不可审计的黑盒。

### 9.6 LaVague

LaVague 代表“自然语言到浏览器动作和检索提取”的开源 Agent 路线。它在 action generation、DOM retrieval 和 workflow 组合方面值得关注，但公开安全问题说明模型输出不能直接变成主机代码。

公开资料

- [LaVague repository](https://github.com/lavague-ai/LaVague)
- [Issue #650，LLM 输出经过 eval 造成潜在 RCE](https://github.com/lavague-ai/LaVague/issues/650)
- [CVE-2026-85694 分析](https://cve.armis.com/CVE-2026-85694)

Issue #650 的攻击路径是恶意网页内容影响 extraction 模型，让模型输出 Python code block，随后 extraction engine 对结果执行 `eval`。根因是把 page-derived model output 当作 trusted program。用户影响是网页内容可跨越浏览器数据边界，直接执行宿主机代码。这个 Issue 对 Computer Use MCP 的价值高于一个普通功能 bug，因为它验证了当前 pageContentBoundary、untrusted data wrapper、safeJson 和“页面内容不可执行”的设计方向。结构化提取必须只接受 schema 数据，禁止任何隐式 code execution。

### 9.7 Steel、Browserbase 和托管浏览器

Steel、Browserbase、Browserless 和 Hyperbrowser 属于运行基础设施层。它们不一定内置完整 Agent loop，但解决了 session 创建、远程 CDP、profile、容量、隐身、录制和长生命周期问题。

公开资料

- [Steel troubleshooting](https://steel.dev/docs/troubleshooting)
- [Browserbase Stagehand](https://github.com/browserbase/stagehand)
- [Browserbase Playwright cloud troubleshooting](https://learn.microsoft.com/zh-tw/azure/app-testing/playwright-cloud-browsers/troubleshoot-remote-mcp-server)
- [Hyperbrowser examples](https://github.com/hyperbrowserai/hyperbrowser-app-examples)

Steel 的公开 troubleshooting 把 session start、capacity、bot detection、CAPTCHA 和 stealth browser 分开。对当前项目的借鉴是 preflight 和错误分类必须区分 browser unavailable、capacity exhausted、dependency unavailable、session expired、forbidden 和 invalid argument。每类错误都应带 retryable、retryAfter 和恢复动作。

Stagehand 的 Issue #1463 还揭示依赖契约问题。v3 宣称 CDP-first，却仍把 Playwright 作为必装依赖，导致 Railway/Vercel 等环境即使使用 cloud browser 也因本地浏览器依赖失败。Issue #1552 则报告 Node 24/Bun 下 `SlowBuffer` 兼容性导致导入阶段直接失败。当前项目已经有 zero runtime dependency、optional SDK 和 pack audit，这些产品问题证明了依赖审计本身就是用户体验的一部分。

## 10. Issues 的系统性结论

这次补充把公开问题按根因重新归类，而不是按项目罗列。

| 根因类别 | 代表证据 | 真实用户影响 | 对 Computer Use MCP 的要求 |
| --- | --- | --- | --- |
| dialog 未成为一等结果 | Playwright MCP #595、Playwright #42817 | 调用挂起，Agent 不知道页面等待什么 | dialog event、类型和消息、自动处理能力、Assist fallback |
| browser ready 与 endpoint 存在混淆 | Chrome DevTools MCP #775、Stagehand #1287/#920 | 新 tab 返回后下一步立即失败 | page/document/frame/DOM runtime ready barrier |
| CDP session 生命周期未分类 | Chrome DevTools MCP #1094/#2466 | 长会话断线、重复 approval、进程退出 | connection state machine、generation、retryable、listener replay |
| 旧节点句柄未失效 | Chromium 597107580、当前项目 covered 误报 | 正常元素被 stale/covered，后续永久失败 | NodeRef normalization、documentVersion、navigation invalidation |
| tab ownership 不清晰 | BrowserSkill #44、BrowserOS #441、BrowserMCP #222 | 用户 tab 被误导航，profile 连接互相抢占 | owned/borrowed/opener/return policy、capacity conflict |
| 依赖与能力前置缺失 | Playwright MCP #1113、Stagehand #1463/#1552、Skyvern #733 | 首次动作才发现浏览器或 runtime 不可用 | preflight capability panel、安装诊断、skip 与 fail 分离 |
| page content 越过代码边界 | LaVague #650、BrowserOS WebPromptTrap | 恶意页面诱导高权限操作或宿主机代码执行 | untrusted content boundary、typed extraction、approval intent isolation |
| 重试没有幂等与终止语义 | browser-use #784/#1275、Skyvern production docs | 无限循环、重复写入、外部系统误判完成 | attempt、retryPending、idempotency、loop breaker、terminationReason |

## 11. 调研可信度与未覆盖边界

本报告现在覆盖 12 个项目或生态组件，分为 Agent 框架、MCP/CLI 工具、浏览器基础设施和评测环境。每个核心方向至少有官方文档或仓库，Issue 结论优先采用官方 Issue、PR、release note 或官方 troubleshooting。聚类结论来自多个项目的重复故障模式。

仍有三个边界需要明确。

1. GitHub Issue 的存在证明了报告过某类故障，不等于每个版本当前仍然有该故障。报告把“复现路径、根因和用户影响”与“修复状态”分开记录，未把 open issue 自动当作现版本缺陷。
2. vendor benchmark 和博客中的成功率属于宣传或自测证据，不能直接和当前项目的本地回归数字混合。后续 benchmark 应统一任务集、浏览器版本、模型、超时和评测器。
3. OpenAI Operator、Anthropic Computer Use、Google Project Mariner 等闭源产品缺少同等粒度的公开 Issue 和内部恢复实现，适合做交互体验参照，不能当作可验证的工程对标样本。

基于这次扩展，当前项目的优先级判断没有改变，但证据基础更完整。P0 仍是 Run Center，P1 仍是 RecoveryController 和 pageReady barrier，P2 仍是 observationRef、tab ownership、partial extraction checkpoint 和 capability preflight。新增的安全优先项是把页面内容、模型计划、用户批准和高权限副作用做成可审计的独立数据边界。
