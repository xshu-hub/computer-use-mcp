# ![Computer Use MCP](assets/cover.png)

[简体中文](README.md) · [Clients](docs/wiki/clients/README.md) · [Browser guide](docs/browser-setup.md) · [Firefox support](docs/browser-bidi.md) · [Settings](docs/computer-use-settings.md) · [Tools](docs/wiki/mcp-tools.md) · [Changelog](CHANGELOG.md)

**Computer Use MCP** lets an MCP client operate Windows applications and web pages on your machine. For example, an assistant can check orders in several tabs at once and enter the results in a desktop app. Tasks share one connection while actions on each tab run in sequence.

| Task | Getting started |
| --- | --- |
| Work in a dedicated browser | Open a [dedicated tab](docs/browser-setup.md#先打开一个专用标签页) with `agent:new-tab`. Turn off the visible window in settings for headless operation. |
| Work with a page in your personal browser | Install [Browser Connector](docs/browser-setup.md#使用-browser-connector) and approve the specific tab. |
| Operate a desktop control | Read the [Windows accessibility tree](docs/wiki/app-technology-matrix.md) first. Use screenshots and OCR as needed. The service coordinates pointer, keyboard and clipboard access. |
| Repeat a routine | [Record a demonstration](docs/workflow-recording-design.md), review the steps and save the workflow for replay. |

## Quick start

Use Node.js 22 or later and Windows PowerShell in an interactive Windows session. Check your environment from the repository root, then configure the launch command in your client. The default stdio entry point needs no third-party runtime dependencies.

```powershell
node .\mcp\cli.mjs doctor
```

Once the client starts `node .\mcp\server.mjs`, the server waits for MCP requests. The default configuration exposes **26 tools and six built-in Wiki pages**. Try this read-only task first.

> Open https://example.org/ in a dedicated browser, read the page title, then close the tab you opened.

[See the three tool calls](docs/wiki/clients/README.md#只支持-mcp-tools-的客户端) · [Browse the gallery](assets/README.md)

<details>
<summary>Local packaging and upgrades</summary>

To exercise the npm launcher, pack the checkout and run the local tarball.

```powershell
npm pack
npx --yes --package ./computer-use-mcp-0.1.0.tgz computer-use-mcp
```

### Upgrading

1. Finish active tasks and close all older clients, agents and browser services. Update the MCP server and its native components together. Different versions may use different mutexes for desktop input or different browser locks.
2. The service starts with its own data directory. To import data, run `computer-use-mcp config migrate --from "<previous data root>" --dry-run`. Review the preview, then repeat without `--dry-run`.
3. Use `agent:new-tab` for the dedicated browser. To control personal tabs, update Browser Connector to `0.1.3`. Apply the update in the toolbar or reload an updated unpacked copy from the extensions page.

</details>

## Client integration

Point your MCP client at the absolute paths to `node.exe` and `mcp/server.mjs` to avoid GUI `PATH` differences. The server exchanges MCP JSON-RPC messages over stdin/stdout (supporting both NDJSON and legacy `Content-Length` framing) and writes diagnostics to stderr. Full samples and notes live in [docs/wiki/clients/README.md](docs/wiki/clients/README.md).

| Client | Configuration / Registration | Sample |
| --- | --- | --- |
| Claude Desktop | Settings -> Developer -> Edit Config (`%APPDATA%\Claude\claude_desktop_config.json`) | [claude-desktop.json](docs/wiki/clients/claude-desktop.json) |
| Claude Code | `claude mcp add --transport stdio --scope user computer-use -- "C:\Program Files\nodejs\node.exe" "C:\Tools\computer-use-mcp\mcp\server.mjs"` | [claude-code.json](docs/wiki/clients/claude-code.json) |
| Codex | `codex mcp add computer-use -- "C:\Program Files\nodejs\node.exe" "C:\Tools\computer-use-mcp\mcp\server.mjs"` or `~/.codex/config.toml` | [codex.toml](docs/wiki/clients/codex.toml) |
| Cursor | Project `.cursor/mcp.json` or user `~/.cursor/mcp.json` | [cursor.json](docs/wiki/clients/cursor.json) |
| Antigravity | `~/.gemini/config/mcp_config.json` or `.agents/mcp_config.json` (verify with `agy mcp list`) | [antigravity.json](docs/wiki/clients/antigravity.json) |
| Gemini CLI | `~/.gemini/settings.json` or `.gemini/settings.json` (verify with `/mcp`) | [gemini-cli.json](docs/wiki/clients/gemini-cli.json) |
| WSL2 | Launch Node ESM inside WSL2 via `wsl.exe` | [wsl2-bridge.json](docs/wiki/clients/wsl2-bridge.json) |

Use this example for clients that register stdio servers in JSON.

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Tools\\computer-use-mcp\\mcp\\server.mjs"]
    }
  }
}
```

- Append `--schema-compat=relaxed` only for clients whose OpenAPI bridge rejects empty `properties: {}` or open-object `additionalProperties: true`.
- Set `WCU_IMAGE_MODE=file` for clients without inline MCP image rendering.
- Multi-subagent orchestrators sharing one stdio connection can pass `browserSession` or `params._meta["computer-use-mcp/browserSession"]` per subagent. Omitting the session uses the configured default or the connection’s default workspace.

### Tools-only clients and the optional Skill

A client that lists tools, calls them and reads text results can run the [open, inspect and close example](docs/wiki/clients/README.md). Hosts with Skill support can load the bundled [computer-use Skill](skills/computer-use/SKILL.md). Keep the whole directory, including its references. Installing the package leaves host configuration unchanged.

For HTTP, start the loopback service with `computer-use-mcp serve --http` and pair each client with `computer-use-mcp http pair --name <label>`. Use `http list` to inspect clients and `http revoke <clientId>` to revoke a pairing. Sharing one connection requires the host to assign workspaces and match requests to responses. Installing the Skill alone leaves independent processes on separate connections.

## Tool presets

| Preset | Configuration |
| --- | --- |
| `full` | Default. Advertises all 26 tools. |
| `lite` | Set `WCU_TOOL_MODE=lite` to advertise 12 tools initially. |
| `lazy` | Set `WCU_TOOL_MODE=lazy` to load tools on demand through the management tool. |
| `custom` | Set `WCU_ENABLED_TOOLS` to a JSON array of short tool names. |

The default is `taskListMode=auto`. Set `WCU_SETTINGS_JSON` to `{"taskListMode":"plan"}` to expose the optional `plan` and `task` fields for clients that display task plans.

## Parallel browser tasks

![Dedicated Chrome window with order 42 checked and its total visible in the review pane](assets/browser/window-en.png)

This local demo uses sample data. The tab shows the project icon during work and a light blue pointer marks the current target. [MCP screenshots](assets/browser/orders-en.png) hide the pointer.

Give each concurrent task its own `browserSession` and pass the `browserTab` returned in that session to subsequent calls. Different tabs can run concurrently. Operations on one tab run in order. This Chromium `batch` waits for a checkbox in the specified row and checks any boxes that are still unchecked.

```json
{"browserSession":"orders-a","browserTab":"<tab ID returned when opening the page>","steps":[
  {"action":"expect","arguments":{"target":{"rowText":"Order 42","controlType":"checkbox"},"timeoutMs":3000}},
  {"action":"click","arguments":{"target":{"rowText":"Order 42","controlType":"checkbox","checked":false,"match":"all"}}}
]}
```

See the [tool reference](docs/wiki/mcp-tools.md) for locator, `expect`, click modifier and key hold support. After a disconnect, check whether the last action took effect before repeating it.

A standalone `wait_for` lets other actions use the same tab between polls. For example, another request can click a button while the first one waits for the result. Use a single-tab `batch` for steps that must stay together. In named sessions, screenshots and snapshots with images share the per-browser `concurrency.maxConcurrentScreenshots` limit on Chromium and Firefox. The default is 4.

- Keeping sign-ins is off by default. In `browser.signInMode=allowlist`, each site has its own profile by default. For cross-domain single sign-on, explicitly set `browser.signInIsolation=shared` and allow both the application and the identity provider. Only group mutually trusted sites.
- The desktop corner failsafe is on by default. Only consider `failsafe.cornerEnabled=false` or `WCU_FAILSAFE=0` if you have another way to stop actions.

### Custom browsers and extensions [WCU-ACL]

Save `browser.app=custom` and `browser.path`, then install the extension host in the management UI. In that browser, enable developer mode on the extensions page and load the unpacked folder shown in the `extension` field of the install result. Check extension status. For permission errors, use a private NTFS folder and review permissions inherited from its parent. The status page and `doctor` provide connection diagnostics.

## Local settings and diagnostics

From the checkout, use `node .\mcp\cli.mjs config show` to inspect the effective configuration, `node .\mcp\cli.mjs doctor` to check the environment and `node .\mcp\cli.mjs ui` to start local management. The default Windows configuration file is `%LOCALAPPDATA%\computer-use-mcp\config.json`. Set `WCU_DATA_DIR` to use a separate data directory.

The [General page](assets/ui/general-en.png) shows four controls for desktop access, desktop mode, browser access and progress. Browser, Tools & learning, and Permissions & stop have their own pages. Selecting a custom tool list or automatic review reveals its options. Search **Advanced settings** by name or key to adjust limits such as `concurrency.maxConcurrentScreenshots`. The other options retain their saved values or use the defaults.

### Remembering a procedure

The default `learning.mode=explicit` saves notes when requested. To try it, ask the assistant to remember a non-sensitive step for the current app or website. Use `computer-use-mcp notes list` to inspect saved notes. Switch to `off` to stop learning or opt in to `auto` for periodic reviews. Review requires a supported model connection. Tasks using the same data directory can share notes for the same app or host. See the [learning guide](docs/learning.md) for details.

- [Settings and data directories](docs/computer-use-settings.md)
- [Browser setup and troubleshooting](docs/browser-setup.md) · [Firefox support](docs/browser-bidi.md) · [Extension privacy](docs/browser-extension-privacy.md)
- [Recording and replay](docs/workflow-recording-design.md) · [Tool loading and context size](docs/tool-context.md)

### Workflows, notes and saved sign-ins

Use the local UI to inspect workflow steps, edit descriptions and aliases, and manage notes by application. Check the browser and site list before clearing saved sign-ins. Clearing a shared profile affects every site in it. If another window changed the record, refresh before confirming. Update checks and installation verify the package name and project repository.

<details>
<summary>Developer reference · Benchmarks and verification</summary>

## Browser concurrency benchmark

Run these commands from the source checkout on a Windows machine with a Chromium browser installed.

```powershell
npm run bench:browser -- auto 4 5 orders
npm run bench:browser -- off 4 5 forms
npm run bench:browser -- auto 8 10 frames
```

The arguments select the connection mode (`auto` for automatic broker selection or `off` for direct calls), sessions (1–8), rounds (1–100) and page (`orders` for a table, `forms` for a form or `frames` for multiple frames). Windows defaults to `auto 4 5 orders`. Each run uses a dedicated headless browser, a loopback site and a temporary data directory, then cleans up. Each round checks tab ownership, batch results and screenshot files.

`wavesMs` measures the elapsed time in milliseconds from dispatching a group of concurrent requests until the last session finishes. Repeated steps include the median, P95 and individual samples. Cold start, first lookup, opening another page and closing workspaces each have one sample per run. Alternate versions on the same machine and avoid other load tests during measurements.

Run `npm run bench:startup -- --cold-runs=32` to alternate between the CLI and server entry points and time startup through the first tool list. Each run uses a new process and data directory. Both entries must return the same initialization response and tool definitions.

On Windows, run `npm run bench:broker -- 8 4` to measure eight simultaneous clients over four rounds. Each round uses a fresh broker endpoint. The report separates initialization, initial attachment and reattachment times, and counts launcher processes per round.

With Firefox installed, run `npm run bench:firefox -- 4 10 2000` to find the last button, read the first 50 rows and wait for a matching element across multiple tabs. Arguments specify the tab count (1–8), measured rounds after warm-up (1–100) and buttons per page (50–9,000). This benchmark calls BiDi directly and excludes MCP transport and browser startup. The `perTabConcurrency` flag reports whether the browser can run tabs in parallel. To include screenshot times and PNG sizes, add a maximum width as a fourth argument, for example `npm run bench:firefox -- 1 12 2000 320`.

See the [browser performance report](docs/impl/browser-performance.md) for the test environment, measurements and limitations.

## Verify

Branch pushes run quick checks. Code changes in pull requests and on `master` also run the Windows core suite. To test both PowerShell versions and the interactive desktop, select a branch under **Actions → CI → Run workflow** on GitHub. See the [CI tiers](docs/impl/verification.md#ci-分级规则).

```powershell
npm ci
node test/install-electron.mjs
npm run test:safe
npm run check:pack
npm run test:clients
npm run test:concurrency
```

- `test:safe` runs without interactive desktop input and covers concurrent browser reads. Browser crash recovery and cross-domain sign-in belong to the `live-desktop` tier. Set `WCU_RUN_LIVE_DESKTOP=1` only in a dedicated test session where such input is allowed.
- With Python and Node.js installed, run `npm run test:parity` for the [local contract](docs/design/parity-matrix.md) and `npm run test:parity:negatives` to check that 18 deliberate changes are rejected.
- `npm run test:m1` and `npm run test:m1:strict` run the same strict checks for packaging, offline installation, client compatibility, concurrency, failure recovery and performance.
- `npm run test:m3:strict` includes the earlier test stages and checks browser concurrency, HTTP, management commands and native components.
- `npm run check:docs` validates local links, examples and tool data.
- `npm run check:assets` verifies the gallery offline. Run `npm run assets:render` with Chrome or Edge to rebuild UI captures, diagrams and extension icons. The cover and full-window screenshots use static source images.

</details>

See the [architecture guide](docs/design/final-v2.md), [module index](docs/impl/workplan.md), [test guide](docs/impl/verification.md), [client setup guide](docs/wiki/clients/README.md), and [third-party notices](THIRD_PARTY.md).
