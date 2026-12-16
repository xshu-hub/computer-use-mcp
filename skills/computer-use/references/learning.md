# Workflows and learning

Use `batch` with one of `testCase`, `experience` or `steps` per call. Inspect its advertised schema first. These queries work in Tools-only hosts.

```json
[
  {"name":"windows_computer_use_batch","arguments":{"testCase":{"operation":"list"}}},
  {"name":"windows_computer_use_batch","arguments":{"testCase":{"operation":"show","name":"Example form"}}},
  {"name":"windows_computer_use_batch","arguments":{"experience":{"operation":"list"}}}
]
```

Substitute an actual saved name for the example. Compare the expected app, page, field labels, required inputs, effects and final expectation with a fresh observation. If any conflict, stop replay. For a matching approved case, use operation `run` with its `name`, passing the current target and workspace at the top of `batch`. Omit inputs for a case without parameters. Version 1 takes `values`. For a version 2 browser workflow, use only a trusted `valuesRef` supplied for this request. If one is required and unavailable, stop and ask for authorized inputs. Verify the final state. Do not repeat steps that might already have taken effect.

## When the user explicitly asks to learn

After a verified task, inspect `recent` only for this request if permitted. It can contain user data. Save a short reusable rule scoped to the current app. Substitute a live tab and a rule supported by the actual result.

```json
[
  {"name":"windows_computer_use_batch","arguments":{"browserSession":"research-1","browserTab":"t1a2b","experience":{"operation":"recent"}}},
  {"name":"windows_computer_use_batch","arguments":{"browserSession":"research-1","browserTab":"t1a2b","experience":{"operation":"save","kind":"do","note":"Check the Saved confirmation before closing the form."}}},
  {"name":"windows_computer_use_batch","arguments":{"browserSession":"research-1","browserTab":"t1a2b","experience":{"operation":"list"}}}
]
```

For `list` and `recent`, include only `operation` inside `experience`. Keep the target and `browserSession` on `batch`. Use `kind` and `note` only when saving, and `id` only when forgetting. Verify the saved rule is retrievable. Omit credentials, copied values, identifiers and private data. Without Sampling, preserve the verified original wording where appropriate. Do not claim automated review occurred.

For a requested demonstration, select one authorized tab. Use `testCase` operations `start_record` and `stop_record`. Review the draft with the user. Use `save_draft` only after confirmation, or `discard_draft` when requested. Parameterize changing values. A recorded draft is not approval to replay it.
