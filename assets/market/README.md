# Computer Use MCP 项目配图

[配图清单](../../screenshots.json) 对应六张 1500 × 1000 像素的中文介绍图。订单复核和采购申请使用本地演示数据。截图中的金额、物品和操作仅用于演示，采购申请停留在草稿状态。

| 输出 | 主题 | 画面来源 |
| --- | --- | --- |
| [第 1 张](market-1.png) | 在一条 MCP 连接中并行处理多个任务 | 三个命名浏览器工作区的示意图 |
| [第 2 张](market-2.png) | 定位订单 42，勾选并核对结果 | [订单复核页](../browser/orders-zh.png) |
| [第 3 张](market-3.png) | 批量填写采购申请并检查金额 | [采购申请页](../browser/form-zh.png) |
| [第 4 张](market-4.png) | 桌面输入排队、Esc 和屏幕角落急停 | 桌面输入与等待队列示意图 |
| [第 5 张](market-5.png) | 允许操作已有标签页，单独授权示范录制 | Computer Use MCP 扩展 授权流程示意图 |
| [第 6 张](market-6.png) | 选择工具预设和学习方式 | [本机工具设置页](../ui/tools-zh.png) |

[矢量标志](../icon.svg) 沿用[首页封面](../cover.png)的深蓝色切角 C 和亮蓝色方块，在小尺寸图标上使用浅蓝底色。渲染脚本从这份源文件生成 [1024 像素透明底图标](../logo.png)、[180 像素图标](icon-180.png) 和扩展所需的 16、32、48、128 像素图标。示意图由 [market.html](market.html) 中的 HTML 与 SVG 绘制。

## 重新生成

需要 Node.js 22 或更新版本、本机 Chrome 或 Edge 和中文字体。Windows 默认使用微软雅黑。如果浏览器未安装在常见位置，请将 `CHROME_PATH` 设为浏览器程序的绝对路径。

完整生成请在项目根目录运行 `npm run assets:render`，然后运行 `npm run check:assets`。以下命令仅用于调试中文配图，会复用表中列出的三张源截图，不会改写完整清单。

```powershell
node assets/market/render.mjs
```

只需更新部分输出时，在命令后添加图号或 `icon`。例如 `node assets/market/render.mjs 2 3 icon` 只更新订单、表单和图标。直接打开 [market.html](market.html) 可查看第一张图，在地址后添加 `?slide=3` 切换到第三张。

源截图需要刷新时，先运行[浏览器演示脚本](../browser/render.mjs)和[管理页截图脚本](../ui/render.mjs)，再运行配图脚本。请在替换演示数据后同步核对图中订单号、金额、校验结果和草稿状态。

[配图脚本](render.mjs) 使用临时浏览器配置，在无头模式下加载本地页面。它检查图片能否加载、宽高比、文字换行、画面边界和输出 PNG 的尺寸。所有选中项检查通过后才替换对应文件。
