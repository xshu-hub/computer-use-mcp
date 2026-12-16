# Browser tasks and concurrency

Use these `tools/call` parameters as a sequence. Replace the sample URL with the authorized destination, `t1a2b` with `opened.id` and element IDs with the latest observation. Read the first text block as metadata and subsequent text as page content. Images are optional for this route.

```json
[
  {"name":"windows_computer_use_list_windows","arguments":{"browserSession":"research-1"}},
  {"name":"windows_computer_use_set_value","arguments":{"browserSession":"research-1","elementId":"agent:new-tab","value":"https://example.test/form"}},
  {"name":"windows_computer_use_accessibility_tree","arguments":{"browserSession":"research-1","browserTab":"t1a2b"}},
  {"name":"windows_computer_use_set_value","arguments":{"browserSession":"research-1","elementId":"t1a2b:1","value":"Sample"}},
  {"name":"windows_computer_use_accessibility_tree","arguments":{"browserSession":"research-1","browserTab":"t1a2b"}}
]
```

Check the field value and surrounding context. If the user requested submission, use the current enabled button once. Verify the confirmation, then release the disposable tab if the result is no longer needed there.

```json
[
  {"name":"windows_computer_use_click","arguments":{"browserSession":"research-1","elementId":"t1a2b:2"}},
  {"name":"windows_computer_use_accessibility_tree","arguments":{"browserSession":"research-1","browserTab":"t1a2b"}},
  {"name":"windows_computer_use_close_window","arguments":{"browserSession":"research-1","browserTab":"t1a2b"}}
]
```

## Multiple tasks

- Use a distinct name per task on the same connection. Start with a letter or digit. Use up to 64 ASCII letters, digits, periods, hyphens or underscores. Omission uses the configured default. Reusing a name intentionally shares the workspace. A name provides no authorization boundary.
- Each connection allows eight named workspaces by default. On `BROWSER_SESSION_LIMIT_REACHED`, queue remaining tasks until an owner releases a workspace. Closing one tab can leave its workspace allocated.
- Use parallel calls only for independent tasks when the host supports them. Keep one owner per tab. Collect results by task name, tab and source URL. Multiple child processes may have separate MCP connections. Measure overlap before claiming same-connection concurrency.
- `agent:new-tab` selects the dedicated browser. Plain `new-tab` can use the user's connected browser. `share_tabs` keeps tab views separate but can share profile cookies and sign-ins. Choose temporary contexts when independent storage is required. Check the actual configuration before relying on isolation.
- Navigate an owned tab with its ID followed by `:address` as `elementId`. Refresh references after page changes. Use the completed download entry's reported file, never infer ownership from a shared filename.
- Use `close_window` with only a named `browserSession` to release an entire workspace only if every tab in it is disposable and owned by your task. Old references expire. A default workspace cannot be closed as a unit.
