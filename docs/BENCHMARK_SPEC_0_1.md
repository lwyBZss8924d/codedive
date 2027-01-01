# Codedive 0.1.* acceptance protocol

All three pillars are required. The [external scorer](../bench/c01-scorer/README.md) checks one set of observations. Reviewers verify the underlying receipts, sampling provenance, independent replay and standalone delivery. This document records requirements only.

## Freeze and revision rules

* **PF-T1.** Register every pre-freeze diagnostic and every post-freeze matched series in TeamLoom before block 1. Every started or aborted series counts irrevocably, even without a score. Never relabel it unscored. In `C01-TARGET-PROPOSAL` disclose all four prior sets by the full SHA-256 values in [`excluded_diagnostics_sha256`](../bench/c01-scorer/protocol.json). Exclude them from fitting. Never fit targets or floors to any candidate comparison.
* **PF-T2.** Keep `measurements_admitted` false and `target_ratio` and `scenario_floors` null in revision 4. The scorer returns `meets_frozen_target: null` unless explicitly admitted, completely frozen and passing every Pillar 1 receipt and Pillar 2 check. Run the C01 runner tests alongside both scorer suites in CI whenever present.
* **PF-T3.** Calibrate from repeated 30-block Prime-only traces on the quiet matched Linux host. Raise the minimums wherever variance and non-kernel headroom justify it. Require one LAW-05 preflight exchange with the Pair within 15 minutes, independent arithmetic and protocol verification, then a four-seat `C01-METRICS-FREEZE-V5` PR merged into `dev` before scored trials. Update the metric protocol and goal contract, recording the previous protocol's `amends_sha256` and owner directive digests. Keep Builder, active Header, Verifier and Delivery Reviewer distinct. Founders can never serve as Verifier or Delivery Reviewer on freeze, benchmark-gate or hillclimb PRs, across all epochs.
* **PF-T4.** After the first post-freeze trial starts, team changes may only tighten Pillars 1 and 2. Preserve or raise proof, mutation and parity counts, target, floors and throughput guard. Preserve or lower memory and latency caps. Forbid flipping `proved = True` to false, introducing `axioms` or `unproved`, or weakening `ensures`. Exceptions require a written owner `direct_human_hitl` order or a hardware or Prime pin change with a new baseline. Preserve the constitutional minimums. Version every change for future runs and keep historical runs under their original rules.

## Pillar 1A. Proof completeness and mutation refusal

`C01-RATTLE-PROOF-HARNESS` must check every target in `crates/**/BUILD.bazel` for explicit `proved = True` or `proved = False`. Require zero `axioms`, `unproved` or `#[unconfined]` in proved decision kernels. Match every false target to a machine-checked `docs/PROOF_INVENTORY.json` entry naming its OS, FFI or probe effect, paired proved policy kernel and executable oracle. Allow at most 30 thin shells. Non-FFI, non-probe glue in false targets may occupy at most 15% of non-test `.rt` lines.

Require at least 36 critical `proved = True` `#[total]` contracts across all eight families. Specify behavior against Prime Agent v0.10.10 with explicit `ensures` in `specs/Lib.antt` and proofs in `proofs/Lib.antt`.

| Family | Required decisions and invariants |
|---|---|
| K1. CLI, daemon and UI | Epoch and worker-generation fences, five-step backoff, 32-turn steering/followUp/parked queue CAS, live-ID attach, profile conflicts, replay cursor, Saved prefix, legacy `function_call` and duplicate tool-ID refusal, catalog freshness |
| K2. Session | v3 JSONL parent chain, lease epoch and generation, torn-tail and checkpoint digest replay, queue and ticket ordering |
| K3. MCP and MCP HTTP | Version negotiation from 2024-11-05 through 2025-11-25, JSON-RPC correlation, registry merge and admission, reflected-secret protection |
| K4. OAuth | Grant expiry, redirect and header checks, nonempty PKCE postconditions |
| K5. Settings | Model API, effort and tier validation, multi-root precedence |
| K6. TLS and system policy | Offline, loopback and SNI origin pinning, startup records ≤ 16 KiB, process deadlines, environment allowlist |
| K7. JSON and TUI | RFC 8259 byte-preserving `INVALID_JSON` refusal, UTF-8 cursor and slice invariants |
| K8. Swarm and driver | Acyclic DAGs, JSON-escaped byte slicing, microdollar and token reservation and settlement, sPTC fences, secret and dotfile confinement |

`C01-PROOF-MUTATION-GATE` requires a hashed receipt from `tools/proofs/mutation-gate.sh`. Start with a passing baseline. For every critical contract mutate the body in both directions, relaxing a guard or boundary and producing a wrong state, effect or witness. Run at least 72 well-typed mutants covering K1..K8. Require 100% refusal and zero survivors. Each mutant must pass parsing, dialect type checks and warnings, then fail with a nonzero exit specifically on the intended Stage-5 `rattlec` or `antt` proof obligation. Missing inputs, unrelated failures, timeouts and out-of-memory exits invalidate the check. An independent non-founder verifier must replay without stale proof caches.

## Pillar 1B. Behavior, wire parity and self-hosting

Reconcile all 67/67 [behavioral rows](PARITY_MATRIX.md) with zero `DIFFERS` and zero post-exit pipe holds over 100 ms. `C01-PROTOCOL-PARITY` must test Prime v0.10.10 in both directions. Exercise all 128 typed inbound commands, including `factory_activity` and `worker_idle_passivation` beyond the 126-name error list, all 20 outbound events and all 11 error envelopes (10 typed plus `Unknown`).

Cover legal and invalid edges, split frames, the 128 KiB bound, at least four attached clients, stale cursor and epoch fencing, cancellation races and lost-reply reconnects. Tag intentional hardening `documented_safety_fix` and test both behaviors. Require zero unclassified differences, duplicate provider POSTs, dropped durable events, daemon panics or leaked child PIDs.

For `C01-DOGFOOD` the builder and an independent non-founder verifier must each complete six real multi-turn tasks using the same standalone Stage-5 candidate SHA on disposable repository copies.

1. Diagnose a build or test failure.
2. Author a patch and a regression.
3. Detach mid-stream, reconnect and run `resume --verify`.
4. Scroll at least 100 turns and over 150 KB, then run `/compact`.
5. Cancel a tool's grandchild tree and recover after forced worker termination.
6. Recover from MCP and `INVALID_JSON` errors with two clients attached together.

Commit a failing-then-passing regression for every defect before the final 12/12 clean runs.

## Pillar 2. Client speed and resource use

### Reference and workload

Revision 3 fixes the catalog state for each paired block. The series can run longer than the one-hour freshness window. Both clients must still see the same fresh snapshot in every pair. Keep first-launch and stripped-package layouts as separate diagnostics. Preserve historical observations with the corresponding scorer revision. Weights, sample counts and estimators stay unchanged.

Use the packaged catalog and a valid saved copy in Prime's public cache. Seed both clients from the identical frozen catalog listed in [the protocol](../bench/c01-scorer/protocol.json). In Prime use its public source URL, public scope, fresh millisecond timestamp and parsed payload in the saved snapshot. Verify the payload against the decoded fixture. Record the raw snapshot digest, actual timestamps and evidence of cache use outside each timing window. Check freshness from start to finish. Reject a future snapshot, an age of one hour or more, a missing bundle, any refresh or any fallback. Keep all client processes cold for the cold-start case. A populated model catalog does not imply a warm daemon.

Use [Prime Agent v0.10.10](https://github.com/PrimeIntellect-ai/prime-agent/releases/tag/v0.10.10), commit `f607828c5d60fb5d49470f638a214855f30857ff`. The Linux x64 release archive SHA-256 is `e9296ca88b4a452d2557b43121d9ef13854ea879cf64cb4bd2a92adc73c2a8e2`. Record extracted binary hashes too. Use the same x86-64 AVX2 Linux machine class and the same boot within each pair. Isolate the sessions, sockets, stores and cache state of the two clients. Match the resource ceilings, CPU set, filesystem, locale, terminal, renderer and input data. Keep competing builds and services off the reserved CPUs. A platform change requires a new baseline.

Prepare equivalent logical data from Prime's medium corpus and a 120 by 36 terminal. Freeze fixture, harness, order, binary and environment digests in the run manifest. Verify feature behavior and the expected observable end state for each measurement before timing candidates. Use a monotonic nanosecond clock. Never time a wrapper exit as the end of a user action.

| Scenario | Weight | Timing boundary |
|---|---:|---|
| Cold start | 20% | Exec until the attached session's editor accepts a scripted keystroke. Report splash paint separately. |
| TUI | 20% | Send `@` to a completed frame containing the first actionable path match. |
| Session switch | 20% | Select session B to its verified transcript tail on screen. |
| Daemon reconnect | 20% | Attach a fresh client to the same live daemon. Verify the durable prefix and tail and accept input. Reject duplicate POSTs, repeated events and lost jobs. |
| Throughput | 20% | Four attached clients each verify 25 specified session tails. Divide 100 successful completions by seconds from the common start to the last correct result. |

Use 3 recorded warm-up blocks followed by 30 measured paired blocks. Alternate the first client across all 33 blocks. Codedive goes first in odd blocks and Prime in even blocks, including block 4, the first measured block. The two arms never run simultaneously. Save raw observations and failure details. Each scenario has 120 seconds. A timeout, failure, duplicate, missing measurement, nonpositive value, fixture mismatch, budget breach or unpaired result invalidates the performance claim. No retries or data-dependent removals.

At the start of each block, including warmups, serialize one snapshot. Both arms must receive the identical bytes, `fetchedAt` and `snapshot_sha256` for all five trials. Check the digest again at trial end. Timestamps must never decrease across blocks. Compute age using wall time minus `fetchedAt` at both trial boundaries. Each age must be in [0, 3,600,000) milliseconds. Within each block and arm, require start ≤ end ≤ next start in chronological order. Use monotonic nanoseconds for performance intervals.

Cold readiness requires a live client attached to a live daemon. A completion must become actionable after the measured keystroke. Monitor all four throughput clients through the shared endpoint, rejecting extra tails. On reconnect, verify the same live daemon job by process ID and start time before detach, during detachment and after reattachment. Verify process cleanup before starting the next trial.

### Calculation and acceptance

Run the five scenario intervals in each arm sequentially. Overlapping scenarios invalidate the run even if the other product is idle. Simultaneous clients belong only inside the throughput interval. Include throughput p5 for the slow tail alongside p50 and p95.

For each paired block divide Prime latency by Codedive latency. Divide Codedive throughput by Prime throughput. For each scenario take the nearest-rank median of the 30 ratios. The score is the exponential of the mean of the five log medians. Compare exact ratio products before rounding. Resample whole paired blocks together, with replacement, across all five scenarios. Use 10,000 replicates from Mulberry32 seed 12345. The one-sided 95% lower confidence bound (LCB) is the nearest-rank 5th percentile. Also report the two-sided interval at percentiles 2.5 and 97.5.

`C01-BENCH-GATE` requires the primary run and an independent non-founder rerun on identical frozen inputs to pass each of the checks below. Preserve the 10.0× version 1 reference against Prime as a separate, non-gating comparison in every scored report.

| Check | Requirement in each run |
|---|---|
| Composite | Point ≥ frozen rational target ≥ 5/4 (1.25×). LCB strictly > 1.00× and ≥ any higher frozen LCB floor. |
| Scenario floors | Each paired p50 for cold, TUI, switch, reconnect and throughput ≥ its own exact rational floor ≥ 1/1. |
| Latency tails | For each latency scenario, Codedive p95 ≤ max(1.05 × Prime p95, Codedive p50 + 15 ms). |
| Throughput tail | Codedive p05 ≥ 0.95 × Prime p05. |
| Tree memory | Sample simultaneous summed RSS across each process tree including descendants. Compare measured peaks per matched scenario. Codedive must use ≤ 1.00 × Prime. |
| Renderer memory | At 5,000 messages (156 pages), maximum minus minimum RSS across tail, middle and top must be < 10 MiB (10,485,760 bytes). |

Report all raw samples, p50, p95, tree-wide peak RSS and CPU time, renderer spread, full installed bytes, idle cost, uncertainty, per-scenario regressions and independent observations. Report model-backed end-to-end time and usage separately. Paging, first paint and additional corpus sizes are secondary diagnostics.

After Pillar 2 acceptance, continue `C01-HILLCLIMB` in four-seat measured iterations while gains remain. Pursue 2×, 3× and 4× or higher where physically achievable. These are optimization goals.

## Pillar 3. Standalone delivery

Require four distinct seats to verify a clean, reproducible air-gapped build from public sources, Stage-5 theorem checks, mutation refusals and CLI execution. Review source and dependencies for a 100% Rattle product. Require no private checkout, machine-local path, credentials or hidden service. Keep installation evidence separate from benchmark scores.

The [0.2.* Bitter Lesson rules](../SPEC.md#02-follows-the-bitter-lesson) apply separately. BL-01 through BL-06 preserve the held-out ON / Prime ≥ 1.30× point and one-sided 95% LCB with no pass-count loss in both runs. Changes require a written `direct_human_hitl` order.
