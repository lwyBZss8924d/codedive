# Swarm evaluation protocol

Pre-trial proposal for Codedive 0.2. This protocol grants no access to tasks or providers and authorizes no expenditure. Keep the experiment off by default and test fallback. Freeze this version and the actual run manifest before collecting candidate results. Require the client parity and speed gate first.

## Comparison

Compare the default Prime Agent v0.10.10 release, Codedive OFF and Codedive ON. Include a fourth diagnostic reference, the same Prime release with `--subagent-effort high` and its native swarm tools. Keep the root model and reasoning fixed. Label this child-effort difference explicitly. Only ON against default Prime counts toward the primary target. OFF and ON must be the same binary, differing only by the experiment switch.

Use 134 distinct held-out tasks, 67 per stratum, from independently retained Prime environments and Harbor task manifests. Use five predetermined seeds per task. Freeze the eligible, deduplicated sampling frame and licenses without exposing held-out prompts or answers to builders. Reject overlap with development tasks. A custodian must verify the versioned evaluator and dataset before admission. Use one fresh workspace per attempt. Use balanced, seeded arm ordering and no sharing of adaptive state across tasks, seeds or arms. The same 2,680 attempts are required for an independent replay with separately provisioned isolation. The estimate is a proposed sample count, not proof of statistical power.

Pin model release, provider endpoint, sampling parameters, reasoning effort, runner and verifier versions, prices, image digests, hardware, renderer, tool permissions, network policy, timeouts and seeds. Hardware, versions or task changes require a new manifest and new measurements for all arms. All raw attempts, failures and prior decisions survive revisions.

## Cost and outcomes

Per task, seed and arm, cap wall time at 600 seconds, aggregate tokens at 65,536 and cost at USD 0.50. These are ceilings, not spending authority. Respect any tighter task deadline and exclude incompatible configurations before freezing. No paired trial may start unless the entire cohort has separate budget approval. At these maxima the model-only upper bound is USD 1,340 for one run, USD 2,680 with its replay. Compute, storage and network require separate accounting.

Use a single per-attempt ledger for all children, retries inside a task, parallel branches, canceled work and root calls. Reserve the worst-case additional call before launch. Count the actual usage of each unique provider request exactly once, including reported input, reasoning and output usage without double counting. Reconcile reservations to authoritative receipts. Bound concurrent branches by the remaining total. Stop work before crossing a cap. Record an overrun as a failure and invalidate the run for acceptance. Preserve component and total cost. Keep unverified cost as unknown.

Every assigned task and seed remains in the denominator. Only a passing verifier within all limits counts as success. Timeouts, bad answers, crashes, invalid or missing tool results, lost children, environment failures and budget failures score zero and take the full time cap. Keep failure classes. Never use an upstream mean that omits invalid trials. No retries. Reject a missing, extra or duplicate attempt, unknown outcome or environment drift. Keep the attempted run available for diagnosis.

## Score and quality guard

Let P be passes divided by all assigned attempts. Let T be mean charged milliseconds, using actual time for passes and the full cap for failures. Compare ON with each baseline B using

```text
ratio(ON, B) = sqrt((P_ON / P_B) * (T_B / T_ON))
```

A zero comparator rate gives an undefined ratio. Never add a smoothing constant. A zero ON rate against a positive comparator scores zero. Fewer than 30 Prime passes across the 670 attempts leaves the primary comparison inconclusive. Compute pooled results from the balanced design. Report each stratum separately. A credible gain requires a primary ratio of at least 1.30, a one-sided 95% lower bound of at least 1.30, and no observed ON pass-rate decline against either Prime or OFF. To preserve normal mode, also require OFF's observed rate to match or exceed Prime's.

Resample task clusters within each stratum, retaining all five seeds and all arms together. Use 10,000 replicates, Mulberry32 with seed 12345, and the nearest-rank fifth percentile for a one-sided lower bound. Report undefined replicates and withhold the primary claim if its interval is undefined. Require the lower bounds of ON minus Prime, ON minus OFF and OFF minus Prime to exceed minus five percentage points. These bounds guard uncertainty in addition to the observed-quality floor. Apply every rule independently to the primary and replay runs.

Report all denominators, quality and uncertainty by stratum and arm, ON/OFF and ON/Prime-high gains, p50 and p95 raw latency, penalized duration, budget consumption, canceled work, failure classes and evidence digests. A scorer can calculate these statistics. It cannot certify isolation, parity, the release build or independent acceptance.

## External scorer

The [machine-readable proposal](../bench/c02-scorer/protocol.json) fixes the comparison inputs. Run the separate scorer with Bun outside the product. No authentication is required for local fixtures.

```sh
bun test ./bench/c02-scorer
bun bench/c02-scorer/score.ts run.json
bun bench/c02-scorer/check.ts run.json
```

Provide one JSON document. Its `manifest` contains a nonempty `environmentId` and a `tasks` array. Each task has a globally unique `taskId`, a `stratum` of `prime_envs` or `harbor`, and a `seeds` array of distinct nonnegative integers. Each row in `observations` identifies one `taskId`, `stratum`, `seed`, `arm` and `environmentId`. Arm names are `prime`, `off`, `on` and `prime_high`. Supply the `outcome` as `pass`, `fail`, `timeout` or `error`. Record elapsed `timeMs`, aggregate `tokens` and `costMicros` (millionths of a US dollar) across all descendants. Preserve more detailed failure receipts separately.

A small synthetic matrix can test the scoring code. Only a complete locked cohort plus its independent replay can support a performance claim.

The `check.ts` command adds the numerical cohort, score and quality guards for one run. Exit 0 means the numerical conditions were met, 1 means at least one failed, and 2 means the input was unusable. It does not verify the manifest signature, task identity against a custodian, raw provider usage or independent replay. The same checks must be applied to the independent run.
