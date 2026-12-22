# ![Computer Use MCP](https://raw.githubusercontent.com/xshu-hub/computer-use-mcp/master/assets/cover.png)

[English](https://github.com/xshu-hub/computer-use-mcp/blob/master/README.en.md) · [使用指南](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/wiki/clients/README.md) · [设置](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/computer-use-settings.md) · [更新记录](https://github.com/xshu-hub/computer-use-mcp/blob/master/CHANGELOG.md)

让 AI 助手操作 Windows 应用和网页。它可以同时核对多个标签页里的订单，再把结果填进桌面表格。

## 开始使用

在 Windows 上安装 Node.js 22 或更高版本。在终端运行以下命令，按提示选择你的 AI 客户端。

```powershell
npm install -g @xshu/computer-use-mcp
cu-mcp install
```

使用 OpenCode 时，第二行可改为 `cu-mcp install opencode`。重启客户端，在新会话中让助手调用 `health` 检查连接。

### 其他安装方式（任选一种）

- **npx** 方式无需全局安装。以 OpenCode 为例，运行 `npx -y @xshu/computer-use-mcp install opencode`，然后重启客户端。管理命令中的 `cu-mcp` 也可替换为 `npx -y @xshu/computer-use-mcp`。
- **源码** 用户请将仓库解压或克隆到固定目录，双击源码根目录下的 [Install.cmd](https://github.com/xshu-hub/computer-use-mcp/blob/master/Install.cmd)，或运行 `node .\mcp\cli.mjs install`。选择客户端后重启。管理命令中的 `cu-mcp` 可替换为 `node .\mcp\cli.mjs`。

### 试用浏览器

本机装有 Chrome 或 Edge 即可试用。让助手「用专用浏览器打开 example.org，读出标题并关闭标签页」。要操作个人浏览器里的现有标签页，再运行 `cu-mcp install`，选择 Chrome 或 Edge，按提示[加载扩展](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/browser-setup.md#连接个人浏览器)。

![专用浏览器核对订单](https://raw.githubusercontent.com/xshu-hub/computer-use-mcp/master/assets/browser/window-zh.png)

## 核对表格和查看进度

可以让助手“逐页核对订单金额，导出每页 CSV，并标明未覆盖的数据”。`extract_table` 会报告表格范围、重复列、合并单元格和分页情况。`evidence_bundle` 将 CSV、原始 JSON 和校验清单保存到本地数据目录的 `evidence` 下。分块导出需保持同一连接与标签页，已有同名结果会保留。

运行 `cu-mcp ui`，进入“运行中心”，按浏览器会话查看步骤、标签页来源、恢复记录和导出摘要。遇到未确认的提交，先在目标页面核对结果。停止会话会中断该会话内的浏览器操作。

[并行浏览器任务](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/impl/browser-performance.md) · [工作流录制](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/workflow-recording-design.md) · [操作笔记](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/learning.md) · [工具手册](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/wiki/mcp-tools.md) · [开发与验证](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/impl/verification.md) · [第三方许可](https://github.com/xshu-hub/computer-use-mcp/blob/master/THIRD_PARTY.md)
