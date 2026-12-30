# C01 client benchmark scorer

This dependency-free Bun tool evaluates the proposed offline client benchmark. It reads one JSON document and writes one JSON report. Keep the original manifest and raw observations with the report.

```sh
bun bench/c01-scorer/cli.ts observations.json > report.json
bun bench/c01-scorer/cli.ts - < observations.json > report.json
bun test bench/c01-scorer/score.test.ts
```

Exit `0` means a complete run was scored, including a run that missed the point target. Exit `1` gives an `invalid` JSON report with the validation reason and raw input. Exit `2` means an input file, JSON parse or usage error. Read `meets_point_target` to check the numeric result.

## Input

The root object uses `schema` equal to `codedive.c01-observations.v3`, plus `manifest` and `blocks`. The standalone scorer keeps the parsed input, including any additional evidence fields, under `raw_input`. Preserve v1 and v2 observations with their original scorers. Revision 3 requires snapshot identity on every trial.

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

The scorer excludes exactly the three warmups from the estimate. It takes the nearest-rank p50 of the 30 paired ratios per scenario, using Prime divided by Codedive latency and Codedive divided by Prime throughput. Throughput uses 100 verified completions and the arm elapsed time. The point estimate is the geometric mean with five weights of 0.20. The threshold is exactly 10×. The gate compares exact ratio products, even when floating-point display cannot distinguish a value just below the threshold.

`interval95` uses 10,000 resamples of whole paired blocks with replacement and a shared index draw across scenarios. It uses Mulberry32 seed 12345 and nearest-rank percentiles at 2.5% and 97.5%. Each scenario reports its paired median ratio, regression flag, both arms' p50 and p95, CPU quantiles, and peak RSS. The report retains all measured and warmup observations with their manifest.

`independent_acceptance` always reads `UNVERIFIED`. A scored report establishes the calculation from the supplied records. Runnable parity evidence, the 100% Rattle product source and dependency review, matched conditions, and a separate independent run on the frozen inputs still require review. Both point estimates must reach 10×. Keep real-model end-to-end performance and usage in a separate report.
