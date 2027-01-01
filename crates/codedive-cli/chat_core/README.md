# Chat, manager and child session decisions

This standalone library accepts decoded values, poll observations and committed
history. The CLI still owns descriptors, clocks, JSON decoding, file identity,
leases, publication and process control. No live command imports this package yet.

## Integration map

| Module | Adapter entry points | Order to preserve |
| --- | --- | --- |
| `requests` | Chat creation, request dispatch, context reports, deadlines, queue publication and print | Handle side and cell requests before steering. Validate a compact or shell request before checking for an idle session. Check prompt permission before admission. |
| `turns` | Admission, cancellation, edits, group promotion, summaries, tools, stream consumption, persistence and polling | Apply each effect once. Resample before asking for the next poll step. Retain a completed tool result until its journal row has synced. |
| `door` | Manager command and provider options, launch, recovery, observer notifications, client polling and shutdown | Resolve paths and validate provider options in the adapter. Only a confirmed abnormal exit starts a retry. Match the observer allocation independently of the PID and session name. |
| `children` | Depth and family binding, spawn arguments, permits, outcomes, delivery and usage | Check duplicate fields in the decoder. Supply the random name suffix from the host. Replay permit rows newest first. Reconcile usage only after publishing any pending outcome. |
| `wire` | Chat snapshots, events, replies, manager exchanges, child binding and outcome records | Pass validated raw JSON for route, queue, paths and event fields. Pass ordinary text unescaped. Socket records include one LF. File receipts and field fragments have no terminator. |

For a queue layout change, persist the layout before installing the proposed
state. A failed write discards the proposal. For a stopped worker, a pending
launch with the wrong birth identity is retired before reading its permit.
A missing usage component leaves the breakdown unknown. Never bill cache tokens
twice or sum inclusive subtotals from successive generations.

## Checks

Run the package checks from the repository root.

```sh
bun crates/codedive-cli/chat_core/probe/mutations.ts
bun tools/proofs/inventory.ts --require-explicit-proved
```

The external probe uses the repository's pinned Rust nightly. It compiles a
fresh test program in a temporary directory, runs the baseline, then selects
one altered expression per run. Each production function has a pair of changes.
The report contains source, compiler and executable digests and the tests that
detected each change. The probe checks executable behavior only.

For native contracts and tests use the configured Linux Stage 5 toolchain.

```sh
harness=workspace/harness-tooling/repo-harness-cli
"$harness" bazel build //crates/codedive-cli/chat_core:codedive_cli_chat_core
"$harness" bazel test --test_env=PATH --nocache_test_results //crates/codedive-cli/chat_core:cli_chat_core_test
```
