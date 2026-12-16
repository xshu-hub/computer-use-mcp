# Architecture

Clients start `mcp/server.mjs` with Node.js 22 or later. The default transport is stdio with zero third-party runtime dependencies, supporting both NDJSON and `Content-Length` framing. Optional flags enable the modern stdio transport (`--protocol=modern`) or Streamable HTTP (`computer-use-mcp http`). The server validates arguments against its advertised schemas (`full` 26 tools by default, `lite` 12, `lazy` 1, or `custom`) and routes each request to the desktop, browser, or local vision backend.

The CLI (`computer-use-mcp` / `mcp/cli.mjs`) and loopback management interface (`computer-use-mcp ui`) share configuration and diagnostics. The management UI presents 4 groups of common settings (with 4 default home items) plus searchable advanced settings, while the complete configuration API and schema (`mcp/settings-schema.mjs`) retain all 92 configuration paths.

On Windows, `concurrency.brokerMode` defaults to `auto`. A shared broker coordinates the interactive Windows session across clients. With `off`, the server handles calls directly. Desktop physical input always coordinates around the same Windows session resources, while independent browser targets can proceed concurrently in both modes.

## Observation

UIA trees (`scripts/windows-uia.ps1`) use cached properties, a node cap, a depth cap, and a traversal time budget. Because a single synchronous provider call can still block, the server watchdog allows the traversal budget plus 10 seconds, retires a stuck worker, and may capture a native screenshot from a replacement worker as supplemental context. The response preserves the explicit UIA failure; an image is not treated as a successful accessibility tree.

Window enumeration, `screenshot`, default `ocr`, coordinate targeting, and window management operate without resolving UIA elements. For a fully visible foreground window, capture verifies foreground ownership, Z order, and geometry before and after a screen crop so owned dialogs and menus remain visible. Covered windows use `PrintWindow`, and a last-resort screen-region capture reports `occludedPossible` because unrelated windows may overlap. Each capture path has its own timeout.

Empty sparse or incomplete `find` results attach OCR automatically unless `ocrFallback: false` or `controlType` is set. OCR candidates carry `source: "ocr"`, recognized text, and physical screen-space bounds. Literal OCR text does not prove a control role. Explicit `resolveControl: true` requests a UIA hit-test, whose result may represent a whole document. Screenshot image pixels map back to physical screen pixels via `screen = bounds origin + image / imageScale`.

## Actions and evidence

When possible, element actions run in the background using UI Automation patterns or window messages such as `BM_CLICK`, `EM_REPLACESEL`, and `WM_VSCROLL`/`WM_HSCROLL`. If an action requires physical input, the background attempt stops (`WCU_NEEDS_INPUT`) before sending input. The server then acquires the Windows-session input lease, shows the takeover indicator, arms the stop shortcut and corner failsafe, and rechecks target identity, integrity level, and foreground state before dispatch. Afterward it restores the pointer and previous foreground window when safe, preserving newly opened menus, dialogs, or user-initiated focus changes.

An operation series remembers the last window that received input; supply an explicit `nativeWindowHandle` when working across multiple windows. `type_text` keeps the current keyboard focus by default (`focusMode: "preserve"`) so it can follow a coordinate or visual click. Use `focusMode: "main"` only to request heuristic main-control focus.

Observed RuntimeId references are cached with HWND/PID ownership for 5 minutes (up to 6,000 entries). Unseen or stale IDs require a fresh scoped observation; the backend does not globally search the desktop for them. Fallback tree-path references remain view-dependent.

Actions report `verification: "sent"`. A UIA pattern call or native input acceptance does not prove the user's objective. `wait_for` supports native window presence, bounded UIA element queries, and literal OCR text, reporting `verification: "observed"` when satisfied. Truncated UIA absence and occluded OCR remain inconclusive.

Input cancellation allows key and button release cleanup before worker retirement, and timed-out input is never replayed. Clipboard formats are materialized before replacement. A private STA owns delayed-render text in `scripts/windows-clipboard.cs`; restoration follows a confirmed target read and clipboard close, or completion of synchronous `WM_PASTE` in a native Edit/RichEdit control (handling clipboard monitors that render text first). Other controls use `Ctrl+V`; when an unknown reader prevents confirmation, the pasted text stays available and the result reports `clipboardRestored: false`. Pasted text sets `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory=0`, and `CanUploadToCloudClipboard=0` to stay out of clipboard history and cloud sync. Drag button release is also attempted in `finally`.

## Browser lane

`mcp/browser.mjs` drives Chromium browsers over the Chrome DevTools Protocol (CDP). Dedicated sessions (`agent:new-tab`) use a private browser pipe transport with temporary profiles by default (`browser.signIn` defaults to `false`). An operator-configured endpoint (`WCU_BROWSER_CDP_URL`), **Computer Use MCP extension 0.1.5** (native messaging host `com.wcu.computer_use` with mutual HMAC domain `wcu-browser-v1` and user-selected tab access), and an opt-in user-approved existing browser (`browser.attachUser`) each use separate connection paths. `mcp/browser-bidi.mjs` provides experimental Firefox-family automation over WebDriver BiDi (automatic launches are headless; explicit endpoints use a loopback `WCU_BROWSER_BIDI_URL`).

`mcp/browser-workspaces.mjs` isolates each named `browserSession` per connection and principal, owning its tab and element references. The workspace manager enforces admission quotas (`maxBrowserSessions`, `maxTabsPerSession`, `maxTotalTabs`, `maxBrowserProcesses`, `maxInFlightBrowserCalls`), profile bindings, visibility (`concurrency.namedBrowserVisibility`, default `headless`), idle reclamation (`browserSessionIdleMs`, default 10 minutes), and per-browser screenshot concurrency (`maxConcurrentScreenshots`, default 4). A per-tab FIFO queue (`mcp/browser-target-queue.mjs`) preserves action order on a tab without blocking other tabs. Standalone `wait_for` releases its tab ticket between polls, whereas a single-tab `batch` holds the reservation until it finishes or is interrupted.

Chromium reads the accessibility tree across same-origin, cross-origin, and nested frames, redacts protected field values via `mcp/page-values.mjs`, and binds element IDs (up to 20,000 per document) to the document and frame. Navigation, tab closure, or reference eviction requires a fresh observation. The Firefox BiDi backend filters matches in-page before returning DOM references and advertises whether distinct tabs can run concurrently.

Visible dedicated Chromium windows can display a subtle frame, task icon, and pointer indicator; screenshots hide the pointer, and capturing an inactive tab does not bring its window to the front. Browser calls normally use a quiet lease without arming global desktop `Esc` unless `failsafe.armEscForBrowser` is enabled; stop and cancellation controls still apply. See [Safety](safety.md) and [MCP tools](mcp-tools.md#browser-lane).

## Local vision

Optional local visual recognition (`vision.enabled`, off by default; `vision.fallbackMode` defaults to `auto`, with `explicit` available) adds OCR text and local icon detection to sparse desktop observations. A Python worker (`scripts/visual-controls.py`, `scripts/vision-parser.py`, `scripts/vision_glyphs.py`) receives window images over stdio, skips named native controls, matches local Windows font outlines, and optionally captions unknown icons. The MCP process caches visual observations and resolves selected IDs. Immediately before sending input, the Windows backend rechecks the target window, frame dimensions, and image digest, mapping the point to the window's current position.

See [Local visual controls](mcp-tools.md#local-visual-controls) for configuration, offline model preparation, and text-only snapshots.

## Self-learning and saved workflows

- **Self-learning** (`mcp/experience.mjs`, `mcp/experience-learner.mjs`): `learning.mode` defaults to `explicit`, storing short per-app or per-site notes only when the user explicitly requests `batch.experience` (`save` / `list` / `forget` / `recent`). In `auto` mode, sanitized operational turn summaries are recorded locally under `%LOCALAPPDATA%\computer-use-mcp\experience` with file locks and reviewed periodically when a reviewer or external text model (`llm.provider`, default `off`) is configured.
- **Saved workflows** (`mcp/test-cases.mjs`, `mcp/workflow-recorder.mjs`, `mcp/workflow-refs.mjs`): supports version 1 verified flows and version 2 recorded or DevTools-imported browser workflows stored under `%LOCALAPPDATA%\computer-use-mcp\test-cases`. Recording, DevTools import, saving drafts, and supplying runtime values use local single-use, short-lived references (`importRef`, `valuesRef`, `intentRef`) and explicit approval gates.

## Approval and control state

`mcp/policy.mjs` classifies sensitive operations (argument-bearing launches, shortcuts, local file navigation/uploads, existing-browser attachment, workflow recording/saving, and risky v2 replay steps). `mcp/approval.mjs` applies `policy.approvalMode` (default `prompt`) through `policy.approvalChannel` (`auto`, `elicitation`, or `native`) and rechecks the approved target before dispatch.

The control directory holds local instance, broker, and stop-generation state (`mcp/stop-ledger.mjs`). A shared stop generation interrupts active work and prevents older requests from proceeding after a stop; with `policy.stopLatchUntilResume` enabled, work remains paused until explicit `computer-use-mcp resume`. The keyboard stop listener runs independently from the visual overlay, clipboard restoration errors are reported separately from action results, and `mcp/page-values.mjs` provides protected field redaction for both Chromium and Firefox.
