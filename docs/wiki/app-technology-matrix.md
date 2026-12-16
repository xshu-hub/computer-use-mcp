# App Technology Matrix

Windows desktop applications expose accessibility trees through different provider stacks. **Computer Use MCP** uses Microsoft UI Automation (UIA) as its shared desktop observation layer, while web pages in supported browsers are best handled through the browser lane (`browserTab`).

## UIA views and defaults

Microsoft UI Automation provides three tree views:

- `control`: UI elements that matter as interactive controls. This is the default because it maps cleanly to buttons, lists, tabs, menus, text boxes, and windows.
- `content`: end-user content. Useful for reading-oriented tasks, though it can omit structural controls needed for actions.
- `raw`: provider internals. Useful for debugging sparse or unusual applications, though it often includes hidden menus, inactive tabs, layout panels, and implementation nodes.

By default, tree tools use `viewMode="control"`, `includeOffscreen=false`, and `detailLevel="compact"`. When diagnosing missing controls or inspecting full provider metadata, request `viewMode="raw"`, `includeOffscreen=true`, and `detailLevel="full"` on a scoped window target.

## Desktop technology notes

| App technology | Typical UIA shape | Recommended default | Practical notes and fallbacks |
| --- | --- | --- | --- |
| Win32 common controls | Stable windows and controls, often shallow | `control` | Strong fit for `find`, `invoke` (`BM_CLICK`), `set_value` (`EM_REPLACESEL`), and `scroll` (`WM_VSCROLL`/`WM_HSCROLL`). |
| WinForms | Exposes named controls and values | `control` | Control IDs and class names can be verbose; observed RuntimeIds remain cached for 5 minutes while the control exists. |
| WPF | Rich UIA roles and patterns | `control` or `content` | Use `content` for reading-heavy views and `control` before interaction. |
| UWP / WinUI | Rich tree, sometimes hosted inside `ApplicationFrameWindow` | `control` | The launched process can differ from the top-level host window; prefer `nativeWindowHandle` targeting. |
| Electron / Chromium / CEF / WebView2 / Tauri | Browser accessibility tree inside a native host window (`Chrome_WidgetWin*`, `Chrome_RenderWidgetHostHWND`) | Browser lane when available; otherwise scoped `control` | Chromium constructs a page's UIA tree only after a client reads a property on the page root under `Chrome_RenderWidgetHostHWND`. Window-scoped observations warm each visible renderer automatically and report `webContent` (`state` and `contentState`), while unnamed Chromium layout panes do not count toward `maxDepth`. Cached lazy traversal enforces node and time budgets, though a single synchronous provider call can still block. If a call truncates or times out, check responsiveness before retrying and fall back to `screenshot` or `ocr`. Use `raw` only to diagnose missing nodes. |
| Gecko / Mozilla desktop apps (Firefox, Thunderbird, XUL) | Browser-like tree with hidden menus and inactive panels | Experimental BiDi browser lane for Firefox web tasks; scoped `control` with `includeOffscreen=false` for desktop UIA | In window-scoped desktop reads, unnamed Gecko layout panes do not count toward `maxDepth`, allowing page controls to appear within default depth while desktop overviews stay bounded. Avoid `raw` unless debugging, because hidden popups and panels add substantial noise. |
| Custom canvas, game, media, and PDF views | Sparse or visual-only UIA tree | `screenshot`, `ocr`, or optional local visual controls | Target the window via UIA (`nativeWindowHandle`), then use `ocr`, `screenshot`, or opt-in `vision: true` with explicit coordinate actions (`dispatch: "foreground"`) and `focusMode: "preserve"` for follow-up typing. |

## Recommended fallback order

1. **Web pages in supported browsers**: use the browser lane (`agent:new-tab` or a tab approved in the Computer Use MCP extension for Chromium; experimental WebDriver BiDi for explicitly selected Firefox-family browsers) instead of desktop UIA.
2. **Native desktop controls**: start with a window-scoped `accessibility_tree`, `snapshot`, or `find` in `control` view. Use `detailLevel: "summary"`, `maxBytes`, or `treeDeltaBase` to keep large trees compact.
3. **Sparse or truncated UIA**: let `find` attach its default OCR fallback (when `controlType` is unset), or call `ocr` with `region` on an explicit window handle. Enable `vision.enabled` if icon detection is needed.
4. **Visual-only surfaces**: capture `screenshot`, map image coordinates back to physical screen pixels via `screen = bounds origin + image / imageScale`, and verify outcomes with `wait_for` or a follow-up capture.

## Automated test coverage

Automated verification runs disposable WinForms, WPF, and Electron/Chromium fixtures using isolated windows and no physical input:

- **CI fixtures**: verify cached value, pattern, and RuntimeId reads; `control`, `content`, and `raw` tree views; node and time budgets; renderer responsiveness; first-observation page accessibility warm-up on standard Electron windows without forced accessibility flags; and hung-window rejection and recovery when a UI thread stalls. A broken third-party UIA/CEF provider can still block an individual synchronous provider call until the worker watchdog retires the worker.
- **Safe live smoke targets**: Notepad (Win32), Calculator (UWP/WinUI), Paint (native drawing), File Explorer (Win32 shell), and local .NET WinForms and WPF fixtures. Live tests intentionally avoid network-modifying utilities, proxy/VPN clients, download managers, and unrelated third-party desktop applications.
