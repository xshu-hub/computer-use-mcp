# ![Computer Use MCP](https://raw.githubusercontent.com/xshu-hub/computer-use-mcp/master/assets/cover.png)

[简体中文](https://github.com/xshu-hub/computer-use-mcp/blob/master/README.md) · [Client guide](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/wiki/clients/README.md) · [Settings](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/computer-use-settings.md) · [Changelog](https://github.com/xshu-hub/computer-use-mcp/blob/master/CHANGELOG.md)

Let your AI assistant operate Windows apps and web pages. It can check orders across several tabs and enter the results in a desktop spreadsheet.

## Get started

On Windows, install Node.js 22 or later. Run these commands in a terminal and select your AI client when prompted.

```powershell
npm install -g @xshu/computer-use-mcp
cu-mcp install
```

For OpenCode, you can use `cu-mcp install opencode` on the second line. Restart your client and ask the assistant to call `health` in a new session to check the connection.

### Alternative installation methods

- **npx** lets you skip the global installation. For OpenCode, run `npx -y @xshu/computer-use-mcp install opencode` and restart the client. In the commands below, replace `cu-mcp` with `npx -y @xshu/computer-use-mcp`.
- **From source**, clone or extract the repository to a folder you plan to keep. Double-click [Install.cmd](https://github.com/xshu-hub/computer-use-mcp/blob/master/Install.cmd) in the repository root or run `node .\mcp\cli.mjs install`. Choose your client and restart it. In the commands below, replace `cu-mcp` with `node .\mcp\cli.mjs`.

### Try the browser

With Chrome or Edge installed, ask the assistant to open example.org in the dedicated browser, read the title and close the tab. To work with existing tabs in your personal browser, run `cu-mcp install` again, choose Chrome or Edge and follow the [extension setup](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/browser-setup.md#连接个人浏览器).

![Checking an order in the dedicated browser](https://raw.githubusercontent.com/xshu-hub/computer-use-mcp/master/assets/browser/window-en.png)

## Check tables and track progress

Ask the assistant to check order amounts across pages and export each page to CSV. `extract_table` reports coverage, repeated column names, merged cells and pagination. `evidence_bundle` saves CSV, JSON and checksums under `evidence` in the local data directory. Continue a partial export on the same connection and tab. Existing bundles are preserved.

Run `cu-mcp ui` to open the Run Center. Filter by workspace to see steps, tab origin, recovery and export summaries. Verify uncertain submissions on the destination page before acting again. Stopping a browser workspace interrupts operations in that workspace.

[Parallel tabs](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/impl/browser-performance.md) · [Recording](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/workflow-recording-design.md) · [Notes](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/learning.md) · [Tools](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/wiki/mcp-tools.md) · [Development](https://github.com/xshu-hub/computer-use-mcp/blob/master/docs/impl/verification.md) · [Third-party notices](https://github.com/xshu-hub/computer-use-mcp/blob/master/THIRD_PARTY.md)
