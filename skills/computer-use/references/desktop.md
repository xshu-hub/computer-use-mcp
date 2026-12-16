# Desktop and visual checks

Work on the specified application. Verify its title, process and `nativeWindowHandle` from a fresh listing. Replace the example handle and field label. When multiple windows match, resolve the ambiguity before typing.

```json
[
  {"name":"windows_computer_use_list_windows","arguments":{"maxWindows":30}},
  {"name":"windows_computer_use_accessibility_tree","arguments":{"nativeWindowHandle":12345}},
  {"name":"windows_computer_use_find","arguments":{"nativeWindowHandle":12345,"query":"Test entry"}}
]
```

Choose the unique UI Automation field. Prefer `set_value` with its current element ID, then read the value back. Focus the exact edit before sending keys if needed. A dispatch receipt alone does not establish success.

- Keep native input serial across agents. A hidden desktop supports a subset of actions. Stop if the target moved to a different desktop.
- Use window-scoped OCR for text missing from UI Automation. Small labels can be misread even after enlargement. Before a consequential click, check the control and its position against an independent observation. Use screenshots for visual state only if your client can inspect images. If neither route is available, describe the limitation.
- Refresh after focus, layout, display or DPI changes. Use only the latest observation token with matching coordinates. Browser CSS pixels and desktop coordinates have different origins.
- Leave unsaved windows open unless the user authorized closing them. Confirm save or discard choices separately when ambiguous.
