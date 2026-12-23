# 浏览器操作的视觉连续性

2026-12-23 · Computer Use MCP 扩展体验调研

**用户应当一眼看出任务在哪个标签页、刚才操作了哪里、现在由谁控制。** 三个问题的答案持续时间不同。标签页归属要稳定，控制入口要容易找到，动作反馈只在操作附近短暂出现。模型两次调用之间，用户仍然可以凭原来的标签和页面位置找到任务。

## 从一段表单操作看起

对 [BrowserSkill 官方中文演示 MP4](https://raw.githubusercontent.com/Tencent/BrowserSkill/e311bc6d8d057e08551ef2efde761b9c17e96968/docs/assets/demo/browserskill-demo-zh-CN.mp4) 用系统媒体解码器按时间抽帧。视频长 81 秒，画面为 1920 × 1080。片中标注 `main 6a582a03`，弹窗显示 CLI / Ext 0.3.3。下节源码固定于另一版本 `e311bc6`。下面只记录实际查看过的画面。

| 时间 | 能看到什么 | 对我们最有用的细节 |
| --- | --- | --- |
| 00:09 | 功能概览并置两张界面。首页有连接状态、当前浏览器、控制提示开关、自动化设置和当前任务。录制、调试、长截图和审计另列在快捷功能页 | 先让用户找到当前任务。低频功能不必占据首页的操作区 |
| 00:18 | 搜索和状态筛选已生效。网页右下角卡片显示 `Agent is syncing`，下面有一句解释及 `Pause Agent`、`Stop task` | 解释当前在读取页面，用户无需理解协议名 |
| 00:24、00:27 | 表格菜单展开，随后页面底部出现复制成功提示。控制卡片仍在右下角 | 任务控制和网站自己的结果提示各有位置 |
| 00:33、00:36 | 页面中间弹出创建表单，焦点边框从 Owner 换到 Priority。右下角卡片及两枚按钮仍在同一位置 | 保持控制入口稳定，让当前字段成为视觉焦点。画面不足以判断紫色边框是网站还是扩展绘制 |
| 00:45 | 回到表格，原位卡片改为 `Agent is ready` 和可随时接管的提示 | 就绪状态也提供可操作的信息，避免让人误以为任务已完成 |
| 01:00、01:10 | 调试详情有独立页面。任务录像示例里只有网页和网站的保存提示，未见右下角控制卡片 | 诊断明细和干净录像各有用途，不能从录像反推当时用户屏幕有无提示 |

演示包含剪辑和本地示例数据。右侧的命令与结果解说、底部七段进度线属于演示外框。上述操作镜头没有完整浏览器标签栏，无法据此判断调试提示条是否反复出现、分组是否移动、是否抢焦点，也无法测量真实调用间隔或断言指针全程沿曲线移动。[仓库中的商店宣传图](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/docs/assets/browserskill-chrome-web-store-screenshot-1280x800.png) 使用黑底橙色和更早的版本号，只适合参考品牌层级。

## BrowserSkill 源码解释了哪些现象

以下是静态代码证据。没有安装或执行竞品代码，参数也没有作为本项目的性能测量值。

| 机制 | 源码事实 | 本项目可采用的做法 |
| --- | --- | --- |
| 窗口与标签 | [Agent Window](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/session-manager/agent-window.ts#L56-L128) 创建函数缺省 `focused=false`，是否最小化由选项决定。指定尺寸时可能先创建再最小化。[后台状态推送](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/entrypoints/background.ts#L414-L498) 检查受控标签，按标签合并正在发送期间的新更新 | 仅给确属任务的标签展示控制状态。同组的手动标签不自动取得权限。重连期间合并旧消息，避免旧的空闲通知盖掉新动作 |
| 卡片与交还 | [控制卡片](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/ControlOverlay.tsx#L96-L227) 在共享控制模式按状态显示暂停或恢复，另有停止，状态区使用 `aria-live="polite"`。[样式](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/overlay.css#L53-L83) 宽 300 px，右下距边 20 px，详情可滚动。[收起后](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/overlay.css#L259-L275) 只剩宽 32 px、高至少 44 px 的展开入口 | 先使用已有工具栏和弹窗。若加入页内控制卡，保留可收起状态和浏览器自身的停止入口，避免在小窗口遮住结算按钮 |
| 有限的边缘提示 | [ControlGlow](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/ControlGlow.tsx#L1-L48) 使用两层固定内阴影。亮层只改变透明度，每轮 3 秒，共两轮。系统要求减少动态效果时禁用动画，底层仍在 | 若需提示刚进入控制状态，在首次进入时播放短提示。读取、刷新状态和同文档重连都不重启动画 |
| 短时定位 | [协作控制器](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/cooperation/controller.ts#L3012-L3032) 对有坐标的 `pointerdown` 准备设置 650 ms 过期时间。[目标组件](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/ControlOverlay.tsx#L31-L55) 到期即隐藏。[样式](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/overlay.css#L322-L364) 为 22 px 圆环、2 px 描边、5 px 淡光晕和操作者标签，有深色配色 | 坐标标记只说明操作位置。后续校验仍可能失败，不能把圆环画成成功勾。避免把输入内容或敏感元素名贴在指针上 |
| 防止闪回 | [状态控制器](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/overlay-controller.ts#L127-L180) 在帮助和录制期间抑制一般控制提示，录制结束到会话销毁之间继续抑制，并核对会话后才清理 | 录制、等待、操作、停止要明确优先级。保留真实停止路径，避免退出录制时先回闪一次“正在操作” |
| 让位与截图 | [命中样式](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/content/overlay.css#L4-L36) 分开控制鼠标命中和截图隐藏。[点击逻辑](https://github.com/Tencent/BrowserSkill/blob/e311bc6d8d057e08551ef2efde761b9c17e96968/apps/extension/src/tools/click-overlay.ts#L105-L168) 会复查自身遮挡，最后释放临时状态 | 纯视觉元素一律不接收点击。若加入可交互控件，单独处理控件与网页重叠。截图失败同样要恢复显示，不改变网页本身 |

## 另外三种做法

### Claude in Chrome 把较长的信息放到侧栏

实际查看 [Chrome 商店](https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn) 的[周报图](https://lh3.googleusercontent.com/u-q7Shf2QOfatXQjVJnhg5huw2bo3037BOhyyVrflS8IRGmi2VoQISSqNYD7XIQzgVBA_7gcNFlNLtDRmTjt1AFSnR8=s0)和[多发票图](https://lh3.googleusercontent.com/bnD-3tJEoNXfq5MZpxbMT4eE9EzHBjv7mPN6nPuCvoevZni0iNsXnTITqqmWYZNvbtAcA7HJ7w-96CDrmVQ61riMTQ=s0)。左侧是仪表盘或账单，右侧侧栏展示请求、结果链接或汇总表。第二张图顶部能看到多个网站标签以及一条橙色细线。[官方使用说明](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome) 明确提到彩色分组、拖入分组后可供 Claude 操作、切换标签后继续工作、按需启用通知。

可以借鉴侧栏收纳长内容和后台任务按需通知。我们的分组只表达归属，保留原有逐页权限规则。用户主动展开详情更合适，自动反复打开侧栏会改变网页可用宽度。静态商店图无法证明指针动画和切换耗时。

### Operator 和 ChatGPT agent 把活动记录放到网页之外

[Operator 发布页](https://openai.com/index/introducing-operator/) 的[罗马行程界面](https://images.ctfassets.net/kftzwdyauwt9/3cQsY6yjEbfwLV6ES50Zqt/3b9ed9be32e57174fc686bc7ffcbd02c/Product_Blog_-_Wayfinding_Static.png?w=1600) 左侧显示请求、经过时间和逐步操作摘要，右侧保留浏览器画面。可见步骤包括处理弹窗、关闭标签并继续搜索。用户重新看屏幕时能知道为何页面换了。

[ChatGPT agent 发布说明](https://openai.com/index/introducing-chatgpt-agent/) 描述屏幕旁白、中途打断、接管和部分结果，页面已标明过时。[当前云浏览器帮助](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) 说明进度和确认留在对话内，可通过链接接管远程浏览器。远程计算机和本地浏览器扩展的运行环境不同。可以借鉴“最近完成什么、接下来需要谁操作”的摘要，不能据此承诺本地浏览器不会显示调试提示条。

### BrowserOS 为两步之间单独设计状态

[官网示例](https://www.browseros.com/) 用任务名标记不同工作组，在客户端展示 `tabs`、`run`、`read`、`act`。这部分按网页描述取证。[源码](https://github.com/browseros-ai/BrowserOS/blob/83e4f228d8e10f68b7ade7cc8d7cdb8d20e29f00/agent/crates/browseros-core/src/assets/agent-overlay.js#L416-L439) 将 `working`、`between` 和 `finished` 分开。进入间隔时隐藏目标框，保留接管按钮。进入结束态才改成关闭并安排淡出。[边缘效果](https://github.com/browseros-ai/BrowserOS/blob/83e4f228d8e10f68b7ade7cc8d7cdb8d20e29f00/agent/crates/browseros-core/src/assets/agent-overlay.js#L39-L64) 在间隔把透明度调至 0.6，旋转周期从 4.8 秒延至 8 秒。[辅助功能规则](https://github.com/browseros-ai/BrowserOS/blob/83e4f228d8e10f68b7ade7cc8d7cdb8d20e29f00/agent/crates/browseros-core/src/assets/agent-overlay.js#L121-L129) 支持减少动画及透明度。

[宿主开关](https://github.com/browseros-ai/BrowserOS/blob/83e4f228d8e10f68b7ade7cc8d7cdb8d20e29f00/agent/crates/browseros-core/src/overlay.rs#L26-L46) 控制覆盖层是否启用，不能推断所有安装都显示。源码中[波纹的一个触发点](https://github.com/browseros-ai/BrowserOS/blob/83e4f228d8e10f68b7ade7cc8d7cdb8d20e29f00/agent/crates/browseros-core/src/assets/agent-overlay.js#L449-L469) 是用户触碰控制遮罩。建议只借鉴间隔降噪和原位换字。持续旋转、全屏着色和拦截用户输入都不适合作为本项目的默认体验。

## 如何落到 Computer Use MCP

对应开发树入口为[任务分组](../../extension/task-tab-groups.js)、[工具栏状态](../../extension/sw.js)、[浏览器动作与休息计时](../../mcp/browser.mjs)、[页面绘制](../../extension/page-operations.js)、[扩展指示器协议](../../extension/debug-policy.js)及[运行中心](../../mcp/management-run-center.mjs)。下表是验收建议，不代表已发布版本或实测结果。

| 用户看到的场景 | 保留 | 短暂出现或退出 | 要防止的误解 |
| --- | --- | --- | --- |
| 连续读取、两次调用之间 | 原分组、原位置、网站辨识度、可找到的控制入口 | 指针和旧高亮退场，面板可写“等待下一步” | 没有宿主信号就无法知道模型是否正在思考。超时也无法证明任务成功 |
| 点击、输入、滚动 | 页面原焦点逻辑和真实命中点 | 点击提示落点，输入只描边，滚动短提示方向。新动作取消前一动作的视觉残留 | 输入无需等待动画结束。动效不增加真实移动、键入及滚动事件，不按字符重播输入 |
| 用户切到另一页 | 原任务继续在自己的标签工作，当前页保持干净 | 用户主动查看时再展示详情 | 其他任务还在执行时，一个空闲页不能把整个扩展标为空闲 |
| 请求用户处理、录制、停止 | 真实可执行的控制入口和作用范围 | 优先显示当前最重要状态，停止或撤销后立即清除相关提示 | 区分“暂停扩展”“停止任务”“停止录制”。不承诺尚未接线的恢复动作 |

### 同一任务的复验方法

1. **完整窗口和网页内容分开看。** 用隔离配置打开固定布局表单，观察整个浏览器窗口的标签位置、调试提示条和地址栏，同时记录页面可视高度与目标坐标。另存 MCP 截图检查无指针和遮罩。干净的 MCP 截图不能证明用户没有看到闪烁。
2. **穿过空闲边界。** 做一次读取、点击、填表和再次读取，依次插入 1、3、8、15 秒间隔。记录分组 ID、索引、活动标签、当前窗口、站点图标、调试连接变化次数和可视高度变化。空闲与重新连接引起的退组、重排和抢焦点目标均为零。浏览器原生提示条单独计数。
3. **验证视觉反馈不改操作。** 同一页分别开启和关闭动效，比较提交次数、表单值、真实事件数和耗时分布。快速连续点击、离屏目标、跨框架滚动、导航以及中途截图失败后，都不应有旧目标残影或重复提交。
4. **检查可读性与干扰。** 浅色、深色、减少动态效果、窄窗和高缩放下各检查一次。将网页按钮放到右下角，验证没有被装饰层挡住。任务间隔能找到停止入口，用户手动移组后不会被移回。以两个并行任务交错结束检验状态归属。

优先比较用户能直接觉察的变化次数。每一步都增加动画会掩盖真正的问题，例如一次网页重新排版就足以让人失去正在阅读的行。
