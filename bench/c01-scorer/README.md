# C01 client benchmark scorer

This dependency-free Bun tool evaluates the proposed offline client benchmark. It reads one JSON document and writes one JSON report. Keep the original manifest and raw observations with the report.

```sh
bun bench/c01-scorer/cli.ts observations.json > report.json
bun bench/c01-scorer/cli.ts - < observations.json > report.json
bun test bench/c01-scorer/score.test.ts
```

Exit `0` means scoring completed, even when the target is unfrozen or the score misses it. Read `meets_frozen_target` for the comparison. Exit `1` gives an `invalid` JSON report with the validation reason and raw input. Exit `2` means an input file, JSON parse or usage error.

## Input

The root object uses `schema` equal to `codedive.c01-observations.v3`, plus `manifest` and `blocks`. The standalone scorer keeps the parsed input, including any additional evidence fields, under `raw_input`. Preserve v1 and v2 observations with their original scorers. Revision 3 requires snapshot identity on every trial. Observations produced under revision 3 remain valid with that revision. Revision 4 changes the metric and report while keeping the observation format. Never apply a later target to a finished run.

| Manifest field | Required value |
| --- | --- |
| `environment_id` | Nonempty identifier for the pinned environment |
| `fixture_sha256` | 64 lowercase hex digits for the frozen fixture manifest |
| `prime_source_sha` | `f607828c5d60fb5d49470f638a214855f30857ff` |
| `prime_release_sha256` | `e9296ca88b4a452d2557b43121d9ef13854ea879cf64cb4bd2a92adc73c2a8e2` for the Prime Agent v0.10.10 Linux x64 release |
| `codedive_source_sha` | 40 lowercase hex digits for the Codedive source revision |
| `codedive_build_sha256` | 64 lowercase hex digits for the tested Codedive build |
| `profile`, `pty` | `"medium"` and `[120, 36]` |
| `functional_parity_passed` | `true` as recorded by the benchmark runner |
| `protocol_parity_passed` | Only boolean `true` records a passing daemon protocol check. A missing or non-true value prevents a frozen pass but leaves earlier observations readable. |
| `catalog` | Match `reference.catalog` in [protocol.json](protocol.json) on `layout`, `scope`, `url`, `bundled_sha256` and `bundled_bytes` |

Provide exactly 33 `blocks`. Each object has `block` numbered from 1 through 33, `phase`, and an `arms` array in actual execution order. Blocks 1–3 have phase `warmup`. Blocks 4–33 have phase `measured`. Alternate the order throughout the series. Odd blocks begin with `codedive` and even blocks begin with `prime`, so the first measured block starts with `prime`. Arms and blocks execute without overlap.

Each arm contains `arm`, `environment_id`, `fixture_sha256`, and a `trials` array with one row per scenario. Its environment and fixture must match the manifest.

Run scenarios serially within each arm, including warmups. Trial intervals use an inclusive start and exclusive end. Two adjacent trials may share a boundary. The scorer sorts intervals by start time for validation and rejects any overlap. The four clients in the throughput scenario run concurrently inside a single measured interval.

| Trial field | Required value for scoring |
| --- | --- |
| `scenario` | One of `cold`, `tui`, `switch`, `reconnect`, or `throughput` |
| `status` | `"pass"`. Retain failed, missing, timed out and over-budget attempts in the original evidence. Any failed row or incomplete pair withholds the score. |
| `started_ns` | Nonnegative integer nanoseconds from one monotonic origin for the run. Keep values and computed end times in the JSON safe-integer range. |
| `elapsed_ns` | Positive integer time to the verified observable result. The deadline is 120,000,000,000 ns. |
| `cpu_ns` | Nonnegative integer CPU time including descendants |
| `peak_rss_bytes` | Positive integer peak RSS in bytes including descendants |
| `catalog_sha256` | Digest of the source catalog used to seed the verified logical payload in either client |
| `catalog_cache_hit`, `catalog_refresh_or_fallback` | Respectively `true` and `false`, including warmup trials |
| `catalog_fetched_at_ms` | Nonnegative integer Unix milliseconds. Mint one snapshot at the start of each block and use its timestamp for all ten trials. Block timestamps may stay equal or increase. |
| `snapshot_sha256`, `snapshot_end_sha256` | Lowercase SHA-256 of the serialized cache file before and after the trial. All ten copies in a block must agree across both clients. |
| `catalog_age_ms_at_start`, `catalog_age_ms_at_end` | Subtract the block timestamp from actual wall time at each boundary. Both values must be integer milliseconds from 0 through 3,599,999. Reject future or expired snapshots at either boundary. Within each block and arm, require start ≤ end ≤ the next start in chronological order. Reset the comparison at the next block. |
| `bundled_catalog_present` | Prime must report `true` after verifying the bundled file remains present |
| `session_integrity_passed` | `true` on `reconnect` after verifying the tail, ready input, event uniqueness and a live job with the same PID and process start time through detach and reattach |
| `verified_completions_per_client` | `[25, 25, 25, 25]` on `throughput`, measured from the shared start to the last verified result |
| `wrong_session_checks_passed` | `true` on `throughput` after checking for responses from the wrong session |

## Report

For throughput, the slow tail is p5 and the fast tail is p95. Latencies use p95 for the slow tail. Both tails are diagnostic and leave the paired score unchanged.

The scorer excludes exactly the three warmups from the estimate. It takes the nearest-rank p50 of the 30 paired ratios per scenario, using Prime divided by Codedive latency and Codedive divided by Prime throughput. Throughput uses 100 verified completions and the arm elapsed time. The point estimate is the geometric mean with five weights of 0.20. Both comparisons use exact ratio products, even when the displayed estimate rounds to the boundary.

The `codedive.c01-report.v4` report reads `acceptance` from [protocol.json](protocol.json). While `target_status` is `"unfrozen"`, `target_ratio`, `scenario_floors` and `meets_frozen_target` are `null`. Before any scored candidate trial, merge a reviewed `C01-METRICS-FREEZE` revision into `dev`. Set `target_status` to `"frozen"` and supply `target_ratio` and a `scenario_floors` object keyed by all five scenario IDs. Each ratio has positive safe integers `numerator` and `denominator`.

`meets_frozen_target` then requires a passing daemon protocol check, a point estimate at or above the target and a paired median at or above its floor for every scenario. The scorer compares each median by exact cross multiplication.

Every scored report includes `reference_v1.threshold` (10.0× against Prime Agent v0.10.10) and `meets_reference_v1`. The legacy fields `threshold` and `meets_point_target` mirror that reference comparison for older readers. These fields never determine acceptance.

`interval95` uses 10,000 resamples of whole paired blocks with replacement and a shared index draw across scenarios. It uses Mulberry32 seed 12345 and nearest-rank percentiles at 2.5% and 97.5%. Each scenario reports its paired median ratio, regression flag, both arms' p50 and p95, CPU quantiles, and peak RSS. The report retains all measured and warmup observations with their manifest.

`independent_acceptance` always reads `UNVERIFIED`. Acceptance requires functional parity, a source and dependency review confirming a fully Rattle product, and both the primary run and an independent rerun meeting the frozen target on identical frozen inputs. Keep real-model end-to-end performance and usage in a separate report.
