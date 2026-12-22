# ![Computer Use MCP](assets/cover.png)

[English](README.en.md) · [使用指南](docs/wiki/clients/README.md) · [设置](docs/computer-use-settings.md) · [更新记录](CHANGELOG.md)

让 AI 助手操作 Windows 应用和网页。它可以同时核对多个标签页里的订单，再把结果填进桌面表格。

## 开始使用

1. 准备 Windows 和 Node.js 22 或更高版本，将项目解压到固定目录。
2. 双击 **Install.cmd**，选择你的 AI 客户端。
3. 重启客户端，试着让助手「用专用浏览器打开 example.org，读出标题并关闭标签页」。

使用专用浏览器只需本机装有 Chrome 或 Edge。要操作个人浏览器里的现有标签页，再运行一次安装程序，选择 Chrome 或 Edge，按提示[加载扩展](docs/browser-setup.md#连接个人浏览器)。

![专用浏览器核对订单](assets/browser/window-zh.png)

## 核对表格和查看进度

可以让助手“逐页核对订单金额，导出每页 CSV，并标明未覆盖的数据”。`extract_table` 会报告表格范围、重复列、合并单元格和分页情况。`evidence_bundle` 将 CSV、原始 JSON 和校验清单保存到本地数据目录的 `evidence` 下。分块导出需保持同一连接与标签页，已有同名结果会保留。

运行 `node .\mcp\cli.mjs ui`，进入“运行中心”，按浏览器会话查看步骤、标签页来源、恢复记录和导出摘要。遇到未确认的提交，先在目标页面核对结果。停止会话会中断该会话内的浏览器操作。

<details>
<summary>命令行安装</summary>

通过 npm 全局安装后，运行 `cu-mcp install`，或直接运行 `cu-mcp install opencode`。使用源码时运行 `node .\mcp\cli.mjs install`。

</details>

[并行浏览器任务](docs/impl/browser-performance.md) · [工作流录制](docs/workflow-recording-design.md) · [操作笔记](docs/learning.md) · [工具手册](docs/wiki/mcp-tools.md) · [开发与验证](docs/impl/verification.md) · [第三方许可](THIRD_PARTY.md)
