# Windows Platform Capability and Authorization Model

This page summarizes how **Computer Use MCP** maps observation, control interaction, browser automation, and user authorization onto native Windows and browser interfaces. It is published at the stable MCP resource URI `computer-use-mcp://wiki/windows-platform`.

## Observation on Windows

The server separates structured inspection from pixel capture so that a slow accessibility provider does not block read-only fallbacks:

- **Structured UI inspection**: uses Microsoft UI Automation (`System.Windows.Automation`) through a persistent Windows PowerShell worker (`scripts/windows-uia.ps1`) with cached properties, bounded depth/node caps, and a traversal time budget.
- **Window and screen capture**: uses native Windows capture without requiring UIA element resolution—a checked foreground screen crop when the target window is unobstructed, `PrintWindow` for covered windows, and a screen-region fallback marked with `occludedPossible` when needed.
- **Optical character recognition (OCR)**: uses `Windows.Media.Ocr` to read visible text in physical screen coordinates independently of UIA.
- **Optional local visual controls**: when `vision.enabled` is turned on, an optional Python worker supplements sparse desktop captures with local OCR, Windows font-glyph matching, and icon detection.

## Desktop action dispatch

Actions choose the least intrusive Windows mechanism that fits the target:

1. **Background UIA and window messages**: Win32/WinForms buttons accept `BM_CLICK`, plain Win32 edits accept `EM_REPLACESEL`, scrollable controls accept `WM_VSCROLL`/`WM_HSCROLL`, and other controls use UI Automation patterns (`Invoke`, `Toggle`, `SelectionItem`, `ExpandCollapse`, `Value`, `Scroll`, `ScrollItem`).
2. **Guarded physical input**: coordinate clicks, drags, wheel scrolls without an element, foreground key chords, and clipboard pastes acquire the shared Windows-session input lease, show the takeover indicator, arm the stop shortcut and corner failsafe, recheck foreground and process integrity, and restore the pointer and previous foreground window when safe.
3. **Hidden background desktop**: `launch_app` with `desktop: "background"` (the default for executables in `quiet` mode) opens an application on a hidden desktop inside the same Windows session for UIA and window-message automation without occupying the user's screen. Physical pointer and keyboard calls on background-desktop windows fail explicitly with `WCU_BACKGROUND_DESKTOP_LIMIT`.

## Browser automation layer

For web applications, the Node.js server operates inside the browser instead of driving desktop mouse and keyboard input:

- **Dedicated Chromium (CDP)**: started on demand via `set_value` on `agent:new-tab`, using an isolated temporary profile by default (`browser.signIn` defaults to `false`). Multiple tasks can share one MCP connection using distinct `browserSession` workspaces.
- **Personal Chromium tabs (Computer Use MCP extension 0.1.5)**: connects over native messaging (`com.wcu.computer_use`) with mutual HMAC authentication. The toolbar defaults to per-tab approval and offers site, connection-wide or persistent all-pages access, and recording requires separate consent.
- **Experimental Firefox-family support (WebDriver BiDi)**: explicitly selected via `browser.app: "firefox"`, a custom Gecko executable, or a loopback `WCU_BROWSER_BIDI_URL`. Automatic launches are headless and cover a narrower feature subset than Chromium CDP.

## Policy, authorization, and user control

Windows does not provide an OS-wide per-app prompt for standard same-integrity UI Automation calls, so **Computer Use MCP** enforces its own policy and safety boundaries:

- **Privilege boundary**: desktop input checks process identity and Windows integrity level and refuses elevated targets (`ELEVATED_TARGET_DENIED`).
- **Approval gates**: `policy.approvalMode` defaults to `prompt` via `policy.approvalChannel` (`auto`, `elicitation`, or `native`). Argument-bearing launches, shortcuts, unapproved `file://` navigation, uploads outside allowed roots, remote-debugging browser attachment, workflow recording/saving, and risky v2 workflow steps require explicit approval or narrow operator allowlists.
- **Emergency stop and failsafe**: desktop foreground input is guarded by `Esc` (or `control.stopShortcut`) and the physical top-left corner failsafe (`failsafe.cornerEnabled` defaults to `true`). Connected browsers can be stopped from the Computer Use MCP extension toolbar or debugging banner, and `computer-use-mcp stop` / `resume` manage local stop generations.
- **Self-learning default**: `learning.mode` defaults to `explicit`, so notes are recorded only when the user asks.

See [Architecture](architecture.md), [Safety](safety.md), and [MCP tools](mcp-tools.md) for implementation details and tool contracts.
