# Computer Use MCP

**Computer Use MCP** runs on your Windows machine. Start it with Node.js 22 or later and Windows PowerShell 5.1. The default stdio transport needs no third-party npm packages.

## Choose a workspace

| Where to work | How to start |
| --- | --- |
| Dedicated browser | Open a URL with `agent:new-tab`. Chromium supports visible and headless windows. Automatic Firefox launch uses the experimental headless BiDi backend. |
| Personal browser | Choose access by tab, site, connection or browser profile in the Computer Use MCP extension. |
| Windows desktop | Inspect the active window or select a specific window handle before sending input. |

## Guides

- The optional [computer-use Skill](../../skills/computer-use/SKILL.md) includes task examples and recovery guidance. The server also supports clients that only list and call tools.
- [Architecture](architecture.md) covers native capture, UI Automation (UIA), OCR, worker lifecycle, parallel browser workspaces, local vision, learning, and action verification.
- [MCP tools](mcp-tools.md) describes tool schemas, presets (`full` 26 / `lite` 12 / `lazy` 1 / `custom`), parameters, and examples. Check `tools/list` for the active tool definitions in your connection.
- [App technology matrix](app-technology-matrix.md) compares Windows UI frameworks and recommends observation and interaction fallbacks.
- [Safety](safety.md) explains approval gates, browser authorization, stop and failsafe controls, clipboard handling, and private-data boundaries.
- [Windows platform model](windows-platform.md) summarizes Windows accessibility, capture, input, and authorization mechanics behind the server.

## Quick guidance

- **Parallel browser tasks**: use a distinct `browserSession` per concurrent task, open dedicated tabs with `set_value` (`elementId: "agent:new-tab"`), reuse each returned `browserTab` inside its own workspace, and read the [parallel task rules](mcp-tools.md#parallel-tasks) before sharing a browser or persistent profile.
- **Scoped desktop observation**: prefer a scoped UIA query (`active_window` or an explicit `nativeWindowHandle`). If UIA is sparse or truncated, `find` supplements empty results with OCR when `controlType` is unset. Inspect actual visible text when a literal query misses. Use `screenshot` for visual controls, preserve focus after coordinate clicks (`focusMode: "preserve"`), and confirm outcomes with `wait_for` or a follow-up observation.
- **Local settings and management**: run `computer-use-mcp ui` to open the loopback management interface, which organizes common options into 4 groups (with 4 default home items) alongside searchable advanced settings while the full configuration API retains all 92 paths. Self-learning (`learning.mode`) defaults to `explicit`.

## Built-in MCP resources

MCP clients that support static resources can list and read the six built-in documentation pages via `resources/list` and `resources/read`:

- `computer-use-mcp://wiki/home` — [Home.md](Home.md)
- `computer-use-mcp://wiki/architecture` — [architecture.md](architecture.md)
- `computer-use-mcp://wiki/windows-platform` — [windows-platform.md](windows-platform.md)
- `computer-use-mcp://wiki/app-technology-matrix` — [app-technology-matrix.md](app-technology-matrix.md)
- `computer-use-mcp://wiki/mcp-tools` — [mcp-tools.md](mcp-tools.md)
- `computer-use-mcp://wiki/safety` — [safety.md](safety.md)
