# ![Computer Use MCP](assets/cover.png)

[简体中文](README.md) · [Client guide](docs/wiki/clients/README.md) · [Settings](docs/computer-use-settings.md) · [Changelog](CHANGELOG.md)

Let your AI assistant operate Windows apps and web pages. It can check orders across several tabs and enter the results in a desktop spreadsheet.

## Get started

1. On Windows with Node.js 22 or later, extract the project to a folder you plan to keep.
2. Double-click **Install.cmd** and select your AI client.
3. Restart the client and ask the assistant to open example.org in the dedicated browser, read the title and close the tab.

The dedicated browser uses your installed Chrome or Edge. To work with existing tabs in your personal browser, run the installer again, choose Chrome or Edge and follow the [extension setup](docs/browser-setup.md#连接个人浏览器).

![Checking an order in the dedicated browser](assets/browser/window-en.png)

<details>
<summary>Command-line installation</summary>

Run `node .\mcp\cli.mjs install` to choose a client. You can also specify a target directly, for example `node .\mcp\cli.mjs install opencode` or `node .\mcp\cli.mjs install edge`.

</details>

[Parallel tabs](docs/impl/browser-performance.md) · [Recording](docs/workflow-recording-design.md) · [Notes](docs/learning.md) · [Tools](docs/wiki/mcp-tools.md) · [Development](docs/impl/verification.md) · [Third-party notices](THIRD_PARTY.md)
