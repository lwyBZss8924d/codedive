# Client speed and parity

This is the pre-trial rule set for Codedive 0.1. The [external scorer](../bench/c01-scorer/README.md) consumes observations. It cannot attest parity, sampling provenance or an independent rerun. There are no candidate performance results here.

## Reference and workload

Revision 2 fixes the catalog state before any candidate trial. A pilot with one release showed that opening a session on a first offline launch, using a refreshed cache and removing the packaged catalog each measured different work. Keep the first launch and stripped layouts as separate diagnostics. Historical v1 records remain available in Git. They cannot qualify for this gate. All weights and estimators stay unchanged.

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

The revision 2 validation correction applies the same checks from the first warm-up through the last measurement. Keep one frozen snapshot timestamp per client. In execution order, a trial's start age must equal or exceed that client's previous end age, even across blocks. Preserve earlier reports under their original scorer revision. This correction leaves the measured arm sequence, weights, estimator and acceptance threshold unchanged.

## Calculation

Run the five scenario intervals in each arm sequentially. Overlapping scenarios invalidate the run even if the other product is idle. Simultaneous clients belong only inside the throughput interval. Include throughput p5 for the slow tail alongside p50 and p95.

For each paired block divide Prime latency by Codedive latency. Divide Codedive throughput by Prime throughput. For each scenario take the nearest-rank median of the 30 ratios. The score is the exponential of the mean of the five log medians. Keep unrounded values. Equal weights avoid guessing a usage distribution. Resample whole paired blocks together, with replacement, across all five scenarios. Use 10,000 replicates from Mulberry32 seed 12345 and report nearest-rank percentiles 2.5 and 97.5.

Require functional parity, a fully Rattle product source and dependency review, and a score of at least 10.0 in both the primary run and an independent run using identical frozen inputs. Report all raw samples, p50, p95, tree-wide peak RSS and CPU time, idle cost, uncertainty, per-scenario regressions and the independent observations. Report model-backed end-to-end time and usage separately. Paging, first-paint and additional corpus sizes are useful secondary diagnostics. They do not change these weights.

Neither a compilation time, one PTY peak, a historical CI number nor the scorer's synthetic fixtures can establish this outcome.
