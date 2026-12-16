# Recovery

| Signal | Response |
| --- | --- |
| Only the tool manager is visible | Discover allowed tools. Enable only the needed subset and refresh the catalog. |
| `TOOL_DISABLED_IN_SETTINGS` or a disabled component | Explain which capability is missing. Keep the user's policy unchanged. |
| `BROWSER_SESSION_MISMATCH` | Return to the task's assigned name. List its own tabs again. Never switch to a different task's name to make a reference work. |
| `BROWSER_TAB_NOT_FOUND` or `BROWSER_ELEMENT_STALE` | Check the connection, workspace and target. Read fresh IDs. Reopen only a disposable page if that is safe. |
| `WORKFLOW_DOCUMENT_CHANGED` | Recheck the destination and expected page before continuing. Stop replay on mismatch. |
| Timeout, disconnect, or uncertain dispatch | Look for a receipt, saved state or other durable effect. Retry only if the first operation demonstrably had no effect and authorization still holds. |
| User stop, refusal or cancellation | End that task immediately. Do not resume or bypass a stop. |
| Unavailable model or optional protocol feature | Continue with observable text and explicit tool calls where possible. Report missing evidence. |

A lazy host can expose just the manager at startup. Check availability before enabling any names.

```json
[
  {"name":"windows_computer_use_tools","arguments":{"operation":"list"}},
  {"name":"windows_computer_use_tools","arguments":{"operation":"describe","names":["list_windows"]}},
  {"name":"windows_computer_use_tools","arguments":{"operation":"enable","names":["list_windows","accessibility_tree"]}}
]
```
