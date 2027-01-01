# Prime Agent v0.10.10 comparison

Every row is open until the corresponding executable check has passed with a pinned build and independent evidence. Source inspection alone establishes no parity.

| Capability | Acceptance check | Status |
|---|---|---|
| Platform | Verify guest resources, exact cat bytes, stack test and project smoke | Unverified |
| CLI and journal | Run a fixed task, exit, verify two restores, reject corruption and races | Planned |
| TUI and input | Measure prompt readiness, repaint and session switch on a PTY | Open |
| Processes and PTY | Verify arguments, split streams, status, deadlines, reaping and terminal control | Standard library launch gap |
| Persistent CodeAct | Execute two cells, restore variables and enforce tool permissions | [Native cell probes](cells.md#test-the-native-runner) cover a live namespace, callbacks and interpreter death. The [background probe](../crates/codedive-sys/cpython/probe/background.ts) checks a second cell, wakeup and cancellation. Durable variable restore remains open. |
| File tools | Read in one route and edit in the other. Reject stale edits and invalid multi-file patches. | [Function probe](../crates/codedive-sys/cpython/probe/functions.ts) covers live calls, journal agreement and policy. Independent patch comparison remains open. |
| Recursive calls | Spawn, enforce depth and spending limits, collect once, cancel descendants | [Child session probe](../crates/codedive-sys/cpython/probe/spawn.ts) checks two workers, release order, one full follow-up after detach and separate usage. [Depth and grants](cells.md#start-a-child-session) are configurable. The [group probe](../crates/codedive-sys/cpython/probe/groups.ts) covers ten tasks with eight active requests, snapshots, deadlines, FIFO order and mixed selectors. Cost caps and full-tree shutdown remain open. |
| Daemon | Detach mid-job, reattach after supervisor restart and verify one completion | [Two displays](../crates/codedive-cli/probe/attach.ts) and [50 joins](../crates/codedive-cli/probe/attach-many.ts) cover detach, live recovery, drafts and cancellation. Automatic manager and worker restart remain open. |
| Interactive commands | Compare slash spellings and visible panels. Confirm shell inclusion, exclusion, cancellation and reconnection. | [Command probe](../crates/codedive-cli/probe/slash-pty.ts), [shell probe](../crates/codedive-cli/probe/bang-pty.ts) and [live-job replay](../crates/codedive-cli/probe/reconnect.ts) cover a subset. Other menu actions and multi-agent usage remain open. |
| Multi-session concurrency | Isolate state, test fairness, measure successful throughput | [Picker](../crates/codedive-cli/probe/list-pty.ts), [project identity](../crates/codedive-cli/probe/choose.ts) and [four-client switching](../crates/codedive-cli/probe/switch.ts) cover discovery, preview and selection. Matched timing and scheduling fairness remain open. |
| Context | Compact a long session and verify references and usage across turns | Open |
| Fully Rattle delivery | Verify dependency inventory, install from clean source and run offline | Open |
| Client speed | Compare cold start, TUI, switch, reconnect and throughput with matched hardware | Unmeasured |
| Swarm mode | Replay ON and OFF, enforce aggregate caps and verify fallback | Open |
| Harness quality | Run matched Prime and Harbor tasks with all failures included | Unmeasured |

## Offline checks available on assembled sources

The table above tracks full parity. Use the smaller checks below to locate failures while each capability remains open.

* Session commands exercise the journal, deterministic child operations, completion and restart.
* The terminal controls cover line input, damaged rows, file selection, detach and a fresh attachment. They use a fixed ASCII viewport.
* A private socket fixture forces a lost response and service restart. Supervisor tests separately verify child termination and reaping.
* A loopback HTTPS peer exercises certificate policy and bounded event streaming. The offline client accepts a complete framed response as text.
* An optional recursive workload checks budget reservations, immutable context, trajectory export and ordinary fallback.

## Assembled CLI controls

Follow the [native test instructions](../README.md#build-and-test). Run
`offline.ts` for fixed-input replay and corruption, `init03.ts` for a
recorded tool result after two exits, and `files-pty.ts` for completion in
the selected project. Run the [C01 smoke check](../bench/c01-runner/README.md#exercise-the-native-client)
for real terminal, manager and process continuity. Keep the compiled binary
digest, exit codes, fixture outputs and cleanup results. Independent native
execution, real provider tasks and matched comparisons remain separate.
