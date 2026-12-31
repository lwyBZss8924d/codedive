# Client speed and parity

This is the pre-trial rule set for Codedive 0.1. The [external scorer](../bench/c01-scorer/README.md) consumes observations. It cannot attest parity, sampling provenance or an independent rerun. There are no candidate performance results here.

## Reference and workload

Revision 3 fixes the catalog state for each paired block. The series can run longer than the one-hour freshness window. Both clients must still see the same fresh snapshot in every pair. Keep first-launch and stripped-package layouts as separate diagnostics. Preserve historical observations with the corresponding scorer revision. Weights, sample counts and estimators stay unchanged.

Use the packaged catalog and a valid saved copy in Prime's public cache. Seed both clients from the identical frozen catalog listed in [the protocol](../bench/c01-scorer/protocol.json). In Prime use its public source URL, public scope, fresh millisecond timestamp and parsed payload in the saved snapshot. Verify the payload against the decoded fixture. Record the raw snapshot digest, actual timestamps and evidence of cache use outside each timing window. Check freshness from start to finish. Reject a future snapshot, an age of one hour or more, a missing bundle, any refresh or any fallback. Keep all client processes cold for the cold-start case. A populated model catalog does not imply a warm daemon.

Use [Prime Agent v0.10.10](https://github.com/PrimeIntellect-ai/prime-agent/releases/tag/v0.10.10), commit `f607828c5d60fb5d49470f638a214855f30857ff`. The Linux x64 release archive SHA-256 is `e9296ca88b4a452d2557b43121d9ef13854ea879cf64cb4bd2a92adc73c2a8e2`. Record extracted binary hashes too. Use the same x86-64 AVX2 Linux machine class and the same boot within each pair. Isolate the sessions, sockets, stores and cache state of the two clients. Match the resource ceilings, CPU set, filesystem, locale, terminal, renderer and input data. Keep competing builds and services off the reserved CPUs. A platform change requires a new baseline.

Prepare equivalent logical data from Prime's medium corpus and a 120 by 36 terminal. Freeze fixture, harness, order, binary and environment digests in the run manifest. Verify feature behavior and the expected observable end state for each measurement before timing candidates. Use a monotonic nanosecond clock. Never time a wrapper exit as the end of a user action.

| Scenario | Weight | Timing boundary |
|---|---:|---|
| Cold start | 20% | Exec to ready, after creating and attaching a session. Report splash paint separately. |
| TUI | 20% | Send `@` to a completed frame containing the first actionable path match. |
| Session switch | 20% | Select session B to its verified transcript tail on screen. |
| Daemon reconnect | 20% | Attach a fresh client to the same live daemon, recover the intended session, show a verified tail and accept input. Reject duplicate events and lost jobs. |
| Throughput | 20% | Four attached clients each verify 25 specified session tails. Divide 100 successful completions by seconds from the common start to the last correct result. |

Use 3 recorded warm-up blocks followed by 30 measured paired blocks. Alternate the first client across all 33 blocks. Codedive goes first in odd blocks and Prime in even blocks, including block 4, the first measured block. The two arms never run simultaneously. Save raw observations and failure details. Each scenario has 120 seconds. A timeout, failure, duplicate, missing measurement, nonpositive value, fixture mismatch, budget breach or unpaired result invalidates the performance claim. No retries or data-dependent removals.

At the start of each block, including warmups, serialize one snapshot. Both arms must receive the identical bytes, `fetchedAt` and `snapshot_sha256` for all five trials. Check the digest again at trial end. Timestamps must never decrease across blocks. Compute age using wall time minus `fetchedAt` at both trial boundaries. Each age must be in [0, 3,600,000) milliseconds. Within each block and arm, require start ≤ end ≤ next start in chronological order. Use monotonic nanoseconds for performance intervals.

Cold readiness requires a live client attached to a live daemon. A completion must become actionable after the measured keystroke. Monitor all four throughput clients through the shared endpoint, rejecting extra tails. On reconnect, verify the same live daemon job by process ID and start time before detach, during detachment and after reattachment. Verify process cleanup before starting the next trial.

## Calculation

Run the five scenario intervals in each arm sequentially. Overlapping scenarios invalidate the run even if the other product is idle. Simultaneous clients belong only inside the throughput interval. Include throughput p5 for the slow tail alongside p50 and p95.

For each paired block divide Prime latency by Codedive latency. Divide Codedive throughput by Prime throughput. For each scenario take the nearest-rank median of the 30 ratios. The score is the exponential of the mean of the five log medians. Keep unrounded values. Equal weights avoid guessing a usage distribution. Resample whole paired blocks together, with replacement, across all five scenarios. Use 10,000 replicates from Mulberry32 seed 12345 and report nearest-rank percentiles 2.5 and 97.5.

Require functional parity, daemon protocol parity and a source and dependency review confirming a fully Rattle product. Both the primary run and an independent rerun on identical frozen inputs must meet the composite target and every scenario floor frozen in `C01-METRICS-FREEZE`. Report the version 1 reference of 10.0× without gating.

Report all raw samples, p50, p95, tree-wide peak RSS and CPU time, idle cost, uncertainty, per-scenario regressions and the independent observations. Report model-backed end-to-end time and usage separately. Paging, first-paint and additional corpus sizes are useful secondary diagnostics. They do not change these weights.

Neither a compilation time, one PTY peak, a historical CI number nor the scorer's synthetic fixtures can establish this outcome.

### Target amendment

Prime Agent v0.10.10 is already a Rust build. The project withdrew the fixed speed requirement so the team can set a target from measurements of that baseline. Revision 4 leaves the target unfrozen. The team must freeze it in `C01-METRICS-FREEZE` before any scored candidate trial. Any later change requires a new revision. Preserve the previous revision, apply the change only to later runs and never reinterpret a finished run.

Each scenario floor must be at least 1.0× unless an external limit independent of the candidate bounds it, and once any matched post-freeze trial starts, the team may only tighten the target or floors unless the project owner orders otherwise in writing or a platform change requires a new baseline.
