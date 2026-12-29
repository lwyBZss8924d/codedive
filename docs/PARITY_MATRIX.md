# Prime Agent v0.10.10 comparison

Every row is open until the corresponding executable check has passed with a pinned build and independent evidence. Source inspection alone establishes no parity.

| Capability | Acceptance check | Status |
|---|---|---|
| Platform | Verify guest resources, exact cat bytes, stack test and project smoke | Unverified |
| CLI and journal | Run a fixed task, exit, verify two restores, reject corruption and races | Offline fixture available |
| TUI and input | Measure prompt readiness, repaint and session switch on a PTY | Row damage and picker fixture only |
| Processes and PTY | Verify arguments, split streams, status, deadlines, reaping and terminal control | Standard library launch gap |
| Persistent CodeAct | Execute two cells, restore variables and enforce tool permissions | Bounded text commands and observation replay only |
| Recursive calls | Spawn, enforce depth and spending limits, collect once, cancel descendants | Offline job tree only |
| Daemon | Detach mid-job, reattach after supervisor restart and verify one completion | Local replay and controlled worker fixtures |
| Provider transport | Authenticate TLS and service identity, stream HTTP events and reconcile model usage | Loopback TLS and streaming fixtures, no live parity |
| Multi-session concurrency | Isolate state, test fairness, measure successful throughput | Open |
| Context | Compact a long session and verify references and usage across turns | Open |
| Fully Rattle delivery | Verify dependency inventory, install from clean source and run offline | Open |
| Client speed | Compare cold start, TUI, switch, reconnect and throughput with matched hardware | Unmeasured |
| Swarm mode | Replay ON and OFF, enforce aggregate caps and verify fallback | Default-off pure work experiment only |
| Harness quality | Run matched Prime and Harbor tasks with all failures included | Unmeasured |

## Assembled CLI controls

Run `bash crates/codedive-cli/test.sh`, `bash crates/codedive-cli/session.sh` and `bash crates/codedive-cli/daemon.sh` with the absolute path to the unified executable as the only argument. Keep the compiled binary digest, exit codes, fixture outputs and cleanup results. The daemon suite uses an isolated local socket and kills only its own test process. Independent native execution and a real provider task are still required.
