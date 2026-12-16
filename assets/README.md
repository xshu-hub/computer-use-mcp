# Computer Use MCP 界面与操作示例

[项目首页](../README.md) · [English overview](../README.en.md) · [设置指南](../docs/computer-use-settings.md) · [介绍图](market/README.md) · [透明底主标志](logo.png) · [矢量标志](icon.svg) · [PNG 图标](market/icon-180.png)

![常用设置首页，只显示桌面操控、操作方式、浏览器和进度提示](ui/general-zh.png)

[项目封面](cover.png) · [专用浏览器的操作提示](../docs/browser-setup.md#识别正在操作的窗口和标签页)

## 管理页 · Settings

四个常用页面提供日常开关。需要调节并行上限、超时或浮窗样式时，在高级设置中按名称或路径搜索。截图采用实际管理页、内置默认配置和本地化文本，未读取个人配置。

| 页面 / Page | 中文 | English |
| --- | --- | --- |
| 常用设置 / General | [查看](ui/general-zh.png) | [View](ui/general-en.png) |
| 浏览器 / Browser | [查看](ui/browser-zh.png) | [View](ui/browser-en.png) |
| 工具与学习 / Tools & learning | [查看](ui/tools-zh.png) | [View](ui/tools-en.png) |
| 权限与急停 / Permissions & stop | [查看](ui/failsafe-zh.png) | [View](ui/failsafe-en.png) |
| 高级设置中的并发限制 / Concurrency limits | [查看](ui/concurrency-zh.png) | [View](ui/concurrency-en.png) |
| 高级设置中的浮窗 / Overlays | [查看](ui/overlay-zh.png) | [View](ui/overlay-en.png) |

## 浏览器任务 · Browser tasks

[中文专用窗口](browser/window-zh.png) · [English browser window](browser/window-en.png)

两张窗口截图取自使用临时配置的 Chrome。操作时标签页显示项目图标，浅蓝色指针指向订单 42。下面的页面截图通过 MCP 获取，指针会自动隐藏。

[演示脚本](browser/render.mjs)通过同一条 MCP 连接并行操作四个命名工作区。它在本机页面上查找目标行、修改表单、等待结果并核对截图。演示使用虚构数据，采购申请停留在草稿状态。

| 订单复核 · Order review | 采购申请 · Purchase request |
| --- | --- |
| ![勾选订单 42](browser/orders-zh.png) | ![两件单价 640 的物品，合计 1,280](browser/form-zh.png) |
| [English screenshot](browser/orders-en.png) | [English screenshot](browser/form-en.png) |

These examples use local demo pages and separate browser workspaces. No purchase is submitted. The settings screenshots show the built-in defaults.

## 运行原理与安装入口 · How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/how-it-works-zh-dark.png">
  <img src="diagrams/how-it-works-zh-light.png" alt="多个任务如何复用 MCP 连接并协调浏览器和桌面资源">
</picture>

| 图片 / Figure | 浅色 | 深色 | Light | Dark |
| --- | --- | --- | --- | --- |
| 架构 / Architecture | [中文](diagrams/architecture-zh-light.png) | [中文](diagrams/architecture-zh-dark.png) | [EN](diagrams/architecture-en-light.png) | [EN](diagrams/architecture-en-dark.png) |
| 操作流程 / Request flow | [中文](diagrams/how-it-works-zh-light.png) | [中文](diagrams/how-it-works-zh-dark.png) | [EN](diagrams/how-it-works-en-light.png) | [EN](diagrams/how-it-works-en-dark.png) |
| Chrome 安装入口 / Chrome guide | [中文](diagrams/store-chrome-zh-light.png) | [中文](diagrams/store-chrome-zh-dark.png) | [EN](diagrams/store-chrome-en-light.png) | [EN](diagrams/store-chrome-en-dark.png) |
| Edge 安装入口 / Edge guide | [中文](diagrams/store-edge-zh-light.png) | [中文](diagrams/store-edge-zh-dark.png) | [EN](diagrams/store-edge-en-light.png) | [EN](diagrams/store-edge-en-dark.png) |

<a href="../docs/browser-setup.md#使用-browser-connector">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="diagrams/store-chrome-zh-dark.png">
    <img width="206" src="diagrams/store-chrome-zh-light.png" alt="Chrome 扩展安装指南">
  </picture>
</a>
<a href="../docs/browser-setup.md#使用-browser-connector">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="diagrams/store-edge-zh-dark.png">
    <img width="206" src="diagrams/store-edge-zh-light.png" alt="Edge 扩展安装指南">
  </picture>
</a>

两个安装入口均指向 [Browser Connector 安装指南](../docs/browser-setup.md#使用-browser-connector)。操作个人浏览器标签页前需在扩展中授权。

## 介绍图 · Project overview

[1 并行任务](market/market-1.png) · [2 订单复核](market/market-2.png) · [3 表单填写](market/market-3.png) · [4 桌面输入](market/market-4.png) · [5 标签授权](market/market-5.png) · [6 工具与学习](market/market-6.png)

## 重新生成与校验 · Rebuild and verify

在项目根目录使用 Node.js 22 或更新版本运行。生成需要本机 Chrome 或 Edge 和中文字体，可用 `CHROME_PATH` 指定可执行文件。生成过程使用独立的临时配置。[首页封面](cover.png) 和两张专用窗口截图是静态素材，脚本会校验尺寸和摘要。字体和浏览器版本会影响排版及图片字节，更新后请检查[文件清单](manifest.json)与对应图片。

```powershell
npm run assets:render
npm run check:assets
```

The first command rebuilds the UI, browser demos, diagrams and project images in order. The second runs offline without launching a browser or rewriting files. It checks [slide order](../screenshots.json), dimensions, PNG checksums, duplicate images and the recorded source and image hashes.
