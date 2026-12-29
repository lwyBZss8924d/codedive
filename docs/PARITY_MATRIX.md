# Prime Agent v0.10.10 comparison

Every row is open until the corresponding executable check has passed with a pinned build and independent evidence. Source inspection alone establishes no parity.

| Capability | Acceptance check | Status |
|---|---|---|
| Platform | Verify guest resources, exact cat bytes, stack test and project smoke | Unverified |
| CLI and journal | Run a fixed task, exit, verify two restores, reject corruption and races | Planned |
| TUI and input | Measure prompt readiness, repaint and session switch on a PTY | Open |
| Processes and PTY | Verify arguments, split streams, status, deadlines, reaping and terminal control | Standard library launch gap |
| Persistent CodeAct | Execute two cells, restore variables and enforce tool permissions | Open |
| Recursive calls | Spawn, enforce depth and spending limits, collect once, cancel descendants | Open |
| Daemon | Detach mid-job, reattach after supervisor restart and verify one completion | Open |
| Multi-session concurrency | Isolate state, test fairness, measure successful throughput | Open |
| Context | Compact a long session and verify references and usage across turns | Open |
| Fully Rattle delivery | Verify dependency inventory, install from clean source and run offline | Open |
| Client speed | Compare cold start, TUI, switch, reconnect and throughput with matched hardware | Unmeasured |
| Swarm mode | Replay ON and OFF, enforce aggregate caps and verify fallback | Open |
| Harness quality | Run matched Prime and Harbor tasks with all failures included | Unmeasured |
