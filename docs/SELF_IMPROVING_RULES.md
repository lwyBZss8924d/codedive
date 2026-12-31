# Engineering rules backed by failures

Keep the original failure or a minimal synthetic reproduction, the exact revision, the changed behavior and a check that fails if the defect returns. Record which compiler and operating system ran the check. Keep initial results when a later test supersedes them. Publish only sanitized fixtures.

## Reproduce a user-visible outcome

| Observation | Rule | Regression check |
|---|---|---|
| One released client produced substantially different cold-ready times with a refreshed cache, a missing cache and a stripped package. | Freeze both the packaged catalog and the fresh public cache before timing. Check both arms and all warmups for drift. | The C01 scorer rejects the first-start and no-catalog layouts, a missing bundled file, changed payloads, expired snapshots and refreshes. |
| A parser accepted the terminal carriage return, then rejected the matching line feed when the transport split the two bytes. | Accept exactly one optional paired line feed after the final carriage return. Fail closed on extra bytes and on an incomplete choice. | `final_crlf_across_buffers_settles_exactly_once` and `incomplete_filtered_or_rejected_content_cannot_commit` in the CodeAct tests. |
| Reconnecting after a lost reply can apply a command a second time. | Preserve the original result, bind it to the request bytes and reject a different command at the same sequence. Reconcile uncertain external effects separately. | `duplicate_after_lost_reply_keeps_the_exact_record` compares journal bytes. `hot_reconnect_replays_reply_after_write_failure` exercises a local socket. |
| A worker replacement may share a session number with a dead worker. | Reject stale worker generations and earlier daemon epochs. Never infer recovery of missing state from a successful attach. | `fresh_generation_and_daemon_epoch_fence_out_old_requests` and the worker supervision probe. |
| A failed process launch can have platform-specific cleanup timing. | Verify the target libc ABI and prove every controlled child was reaped. A host timing allowance must not weaken the target check. | The worker probe checks missing executable, isolation, cancellation and final `ECHILD`. The target requires immediate cleanup on failed launch. |
| A short terminal write can leave an incomplete escape or a held synchronized update. | Invalidate the snapshot on write or flush failure. Reset and fully redraw on retry. Check row payloads on a terminal. | Renderer unit tests inject output failures. The PTY fixture checks four complete frames and rejects repainting the stable heading. |
| An indexed filename test guessed an internal document number that changed after sorting. | Assert returned paths, ranking and full substring matches. Include a false match with all trigrams in different locations. | Picker unit tests cover ordering, repeated trigrams, short queries and path filtering. |
| A saved transcript could appear before the active session had used the model catalog. | Require the warm prompt and starting transcript together before searching for another session. | The C01 runner rejects a preview-only switch, checks the catalog receipt and starts timing at Enter. |
| A clean terminal environment dropped user Git ignore settings. | Give completion only its absolute home and configuration roots. | The file menu probe checks the screen environment, home lookup, user excludes and unchanged request bytes. |

## Replay the assembled client

Use the [compiler setup](ARCHITECTURE.md#toolchain-layout). The external
fixtures need Bun and a Linux x86-64 host with glibc. Use a disposable
environment for the [terminal and worker tests](../README.md#build-and-test).

```sh
bun test bench/c01-scorer bench/c02-scorer bench/c01-runner/runner.test.ts
harness=workspace/harness-tooling/repo-harness-cli
"$harness" bazel test --test_env=PATH //crates/codedive-tui:editor_test \
  //crates/codedive-session:session_test //crates/codedive-cli:print_test
"$harness" bazel build -c opt //:codedive
bin="$PWD/bazel-bin/crates/codedive-cli/codedive"
bun crates/codedive-cli/probe/offline.ts "$bin"
bun crates/codedive-cli/probe/init03.ts "$bin"
bun crates/codedive-cli/probe/print-wire.ts "$bin" --extended
```

Keep pending recursion, real-provider, matched speed and held-out evaluation
requirements open until their own checks pass.

## Preserve evidence boundaries

* Hash the exact transferred bytes before parsing. A local helper once appended a newline to a valid JSON file and broke its digest. Preserve the mismatch and compare the raw length and final byte at each endpoint before deciding what changed.
* Check the committed program in the target toolchain. Tests of a shared syntax subset on a host compiler can find logic errors. Keep those results separate from native compilation, process readiness and performance.
* Verify the expected task, workspace, ownership and resulting artifact after any scheduled run. A completed scheduler record can describe an empty workspace. Stop a misrouted check before it can duplicate work.
* Capture failures, timeouts, absent measurements and unreviewed changes. A claim can advance only after its original acceptance checks run on the exact candidate and an independent reviewer verifies the evidence.

## Check target compatibility

* A host build accepted platform-specific conditional attributes that the pinned Rattle parser rejects. Keep operating-system adaptations in the external verifier. Check the exact committed source for conditional attributes other than item-level test selection.
* Keep the parser and policy libraries independent of foreign symbols. Every binary that reaches the hosted OpenSSL or worker backend must declare the foreign dependency path and disable proof claims for that target. Check the linked library versions. Run a real handshake and test a silent peer before treating transport as usable.
* The pinned toolchain uses Bazel 9.3.1 and `rules_cc` 0.2.18. A source-only Bazel declaration cannot prove native linkage. Exercise the integrated targets with `bazel test --test_env=PATH //crates/codedive-tls:handshake_test //crates/codedive-http:sse_stream_test` through the repository helper.
