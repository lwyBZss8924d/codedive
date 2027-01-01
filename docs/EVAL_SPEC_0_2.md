# Swarm evaluation protocol v2

This is a pre-trial proposal for Codedive 0.2. Task access, provider access,
expenditure, launch and acceptance retain their own approvals. Keep the mode
off by default and test fallback. Freeze this protocol and the actual run
manifests before collecting candidate results. Require the client parity and
speed gate first.

## Comparison and stages

Compare default Prime Agent v0.10.10, Codedive OFF and Codedive ON. Include the
same Prime release with `--subagent-effort high` and its native swarm tools as
a fourth diagnostic arm. Keep the root model and reasoning fixed and label the
child-effort difference. The primary comparison is ON against default Prime.
OFF and ON must use the same binary and differ only by the experiment switch.

1. **Diagnostic pilot.** Reserve 12 tasks with IDs disjoint from the held-out
   cohort. The proposed balance is six Prime environment tasks, six Harbor
   tasks and one paired seed per task across the four arms. The balance and
   seed count require independent review before a live pilot. This design
   produces 48 attempts. Use it to check execution, usage receipts, relay
   caps and failure capture. A complete and budget-compliant pilot is an input
   to the held-out budget decision. Pilot scores have no eligibility for the
   performance claim. No score floor applies to this diagnostic stage.
2. **Held-out cohort.** Use 134 distinct held-out tasks, 67 per stratum, from
   independently retained Prime environment and Harbor task manifests. Use
   five predetermined seeds per task and all four arms. The primary run and
   its independent replay each contain 2,680 attempts. Freeze both manifests,
   use the same task and seed cohort, and provision replay isolation separately.
   The proposed sample count does not establish statistical power. A separate
   authenticated budget decision must bind the completed pilot, both held-out
   manifests, the shared cohort and the relay policy. The held-out run requires
   that decision before launch.

Freeze the eligible deduplicated sampling frames and licenses without exposing
held-out prompts or answers to builders. Reject overlap with development tasks.
The task custodian verifies evaluator and dataset versions before admission.
Use a fresh workspace for every attempt, balanced seeded arm ordering and no
sharing of adaptive state across tasks, seeds, arms or stages. Pin the model
release, provider endpoint, sampling parameters, reasoning effort, runner,
verifier, prices, images, hardware, renderer, tool permissions, network policy,
timeouts and seeds. Changes to these controls require new frozen manifests and
matched measurements. Preserve all raw attempts, failures and prior decisions.

## Cost and outcomes

Protocol v2 revision 2 clarified deadline accounting before pilot admission.
Revision 3 fixed the timing unit and the inclusive threshold comparison.
Revision 4 binds the primary artifact to replay, separates cleanup from
continued work and pairs the two runs for the quality margins. Revision 5
defines the common relay ceiling, request-sized reservations, cache writes,
timeouts, phase boundaries and resumption. Revision 6 fixes admission at
one token per byte, excludes hidden context and adds Rule G for interrupted
provider streams. Regenerate the relay digest and
freeze fresh manifests and approvals before using the new policy. Earlier
revisions required a nonnegative observed difference for all three pairs
and a separate lower bound strictly above minus five points in each run.
Keep those proposals and any original results. Weights, sample counts,
the speed and quality composite, and spending caps stay unchanged.

Each attempt has a 600-second wall-clock limit, a cumulative billed-token
limit of **524,288**, and a provider-relay-enforced cost limit of **USD 0.50**.
The elapsed limit covers the agent's run phase, including descendants. A
bounded prepare command may set up the task before the clock starts. Close
the relay, terminate the group and collect final receipts before stopping
the clock. Run an optional bounded verifier afterward. Record setup and
verification times separately. A setup failure or phase timeout is an error
with the full penalty. Only an eligible agent result with a verified
trajectory and a billed root call can earn a pass.

Reserve worst-case call usage before launch and reconcile each reservation from
authoritative receipts. Count repeated prompt input on every billed request.
Cache reads and writes are disjoint subsets of input. Subtract both before
pricing ordinary input. Use the frozen cache-write rate, defaulting to the
ordinary input rate when omitted. Sum the four tariff products and round
up once per call to integer microdollars. Include billed
output and reasoning without double counting a reported subset. Include root,
child, parallel and canceled calls in one attempt ledger. Distinct billed
provider requests must have distinct relay call IDs even when their inputs
match. Retain detailed usage and pricing evidence outside the scoring report.

Cap concurrent work against the remaining attempt budgets. Stop before any
cap would be exceeded. An overrun fails the attempt and invalidates the run's
numerical eligibility. Retain paid usage from overruns, canceled work and
other failures.

**[BL-04](../SPEC.md#02-follows-the-bitter-lesson) HTTP error settlement.**
Under [protocol revision 7](../bench/c02-scorer/protocol.json), record the
original provider status in the audit ledger as `httpStatus` when available.
The [relay](../bench/c02-runner/README.md#http-error-settlement) checks
upstream error bodies for usage without forwarding them. It rejects
provider-supplied proofs and binds its own receipts to the attempt, scope,
request serial and response status.

* The driver and runner may record zero usage and cost only for a local
  pre-dispatch denial with a matching `no_charge` receipt and reason.
  Only 400 validation, 410 cutoff and 429 capacity qualify. These denials
  create no provider call. Neither status nor empty output proves zero charge.
* Charge each valid upstream 400–599 bill once, including partial usage,
  an input-only 503 or a billed 429. Record `failed: true`, the reservation,
  positive token usage and the exact tariff charge. A failed call cannot
  satisfy the successful root call requirement. Before cutoff, the relay
  returns the provider status with a local `billed` receipt for a bound
  request. A bill drained after cutoff stays charged even though the
  client gets an empty 502.
* If an upstream error leaves usage unattested or ambiguous, return an
  empty 502 without a receipt. Mark the failed call `unknownUsage: true`
  and withhold the reservation. For input, output and cost, retain the
  larger of the reserved and highest observed values. Block further
  dispatch, restore and offline scoring.

A malformed 2xx receipt, invalid reasoning subset or contradictory terminal
lifecycle also blocks scoring. Only Rule G and controller timeout estimates
are eligible for scoring. Under the proposed limits, the
model-only worst case is USD 24 for the pilot, USD 1,340 for one held-out run
and USD 2,680 for its primary and independent replay together. Compute,
storage and network require separate accounting. None of these ceilings
allocates a budget.

**Common admission policy.** Apply the same output ceiling to every arm,
defaulting to 8,000 tokens. Clamp larger positive requests, preserve smaller
ones and fill missing limits. Reject invalid limits. Reserve one input token
per byte using the larger original or forwarded UTF-8 size, capped at the
provider-enforced input limit. Only `inputBytesPerToken: 1` is valid. Reserve input
at the highest of the three input rates and output at its clamped limit.
When another call holds capacity, wait within the same attempt and recheck
both caps on settlement. If no sibling remains and the call cannot fit,
refuse it with 429. The queue grants no extra time or retries.

All four arms share a 524,288-token, USD 0.50 attempt budget. Before dispatch,
each call reserves one token per wire byte plus the forwarded output limit
(clamped to 8,000). At USD 2.50/M input and USD 10/M output, 47,600 bytes
(about 11,000 actual tokens) plus 8,000 outputs reserve USD 0.199. Only two
fit concurrently. Others wait for settlement or receive HTTP 429 if they
still cannot fit. The reported three-subagent baseline took 31.8–37.6 s
with admission and 16.2–17.7 s unthrottled. Version 0.2 measures end-to-end
completion under these caps, rewarding smaller child prompts and per-child
output limits. Version 0.1 measures unthrottled parallel client speed separately.

The custodian must establish an upper bound for the actual model and
allowed request shapes before admission. Include tokenization overhead.
Reject server-side conversations, prior response IDs, Responses prompt
templates, external references, media, paid provider tools and priority
service with HTTP 400 before reservation or provider dispatch. For example, at
2.50 USD per million worst-case input tokens and 10 USD per million output
tokens, four calls reserving 8,000 outputs each have room for at most
18,000 input bytes apiece. Larger requests may have to wait for siblings.

**Rule G.** When an HTTP 200 event stream ends or loses transport before
settled usage, charge the entire reserved input, output and cost once.
This includes provisional Chat usage without `[DONE]` and matching
`response.failed` or `response.incomplete` events with absent or null usage.
Discard incomplete frames and withhold the completion marker on a broken
call. A client may issue a new call within the same attempt only if it
fits the remaining budgets. Give it a new call ID. No extra time or attempt
retry is granted. A pass still requires a separate settled, billed root call.
An interrupted call cannot prove timely provider shutdown for a late failure.

Process CR immediately, coalescing a following LF even across chunks.
Check provisional usage against every reservation before admitting more
work. Malformed usage, a completed response missing its bill, duplicate
billing, generation after usage, inconsistent status or a reported overrun
invalidates the run. No estimate can clear a violation.

Every assigned task, seed and arm stays in the denominator. Only a verified
pass within all limits counts as success. Timeouts, bad answers, crashes,
invalid outputs, lost children, environment failures and budget failures
score zero and take the full time cap. Keep failure classes and every raw
attempt. Run no attempt retries. Reject missing, extra or duplicate attempts,
unknown outcomes, environment drift and cross-stage evidence reuse.

Use `timeout` only when the supervisor has enforced the cutoff across the
whole tree. Preserve the cutoff signal, task shutdown and final relay receipts.
Close admission immediately. Count requests refused with 410 separately.
They cannot generate provider work or charges. Allow 10 seconds by default
between TERM and KILL for container teardown. The provider fetch has no
independent 300-second timer. Only a controller timeout permits already
admitted calls to drain, for up to 120 seconds by default from cutoff.
Never deliver further generated content to the adapter. Use authoritative
terminal usage when available. If transport remains unsettled, abort it
and charge its full reserved input, output and maximum cost exactly once
with `estimated: true`. A timed-out attempt remains a failure. Preserve
the explicit violations for malformed completed responses and ATIF work
after cutoff. The phase limits, grace and drain must be frozen across arms.
The raw `timeMs` includes cleanup through the final receipt. For example, a
600,037 ms receipt after a 600,000 ms timeout yields a failed attempt charged
600,000 ms and 37 ms of reported lag. `deadlineReceiptLag` gives the count
and maximum excess per arm. Keep the raw time in the elapsed percentiles.
Every billed token and charge still counts. Continued useful work past the
deadline invalidates the run. Record that case as an error with its actual
time and withhold acceptance if the controller evidence is absent. The
scorer cannot independently establish when a process stopped.

For a late `fail` or `error`, require the controller to record
`postCutoffWork: false` after verifying that all work ended on time.
An open provider request at a non-timeout cutoff is canceled and invalidates
the run. Only a terminal bill and timely end of every admitted request,
timely group shutdown and verified ATIF steps can establish this proof.
Retain the outcome, full time penalty, cleanup lag and every charge.
Preserve both the time when work stopped and the final receipt time outside
the scoring report. A missing declaration on a late failure, any late pass,
any `postCutoffWork: true` or any token or cost breach invalidates the run.

**Resumption.** A private, single-writer completion journal may carry finished
slots forward. Bind it to the manifest, cohort, effective commands, controller
settings and approval and replay pins. Validate slot identities, checksums,
receipts and cross-run call IDs before dispatch. Preserve failures and timeouts
as completed slots. Stop on duplicate, damaged or mismatched evidence. Reconcile
an interrupted in-flight call separately before resuming. A completion journal
alone cannot prove its billing status or authenticate its writer.

## Score and quality guard

Let P be passes divided by all assigned attempts. Let T be mean charged
milliseconds, using actual time for passes and the full cap for failures.

```text
ratio(ON, B) = sqrt((P_ON / P_B) * (T_B / T_ON))
```

With a zero comparator rate or zero elapsed denominator, the ratio is
undefined. A zero ON pass rate against a valid comparator scores zero.
Use no smoothing. Fewer than 30 Prime passes across the 670 held-out attempts
leaves that run's primary comparison inconclusive. The primary ratio and its
one-sided 95% lower bound must each reach 1.30 in **each** run. ON must
match or exceed the observed Prime pass count in each run. Even one fewer
pass blocks acceptance. With equal underlying accuracy, independent runs,
exchangeable outcomes and few ties, a speed-only improvement clears this
observed-count rule in roughly 25% of two-run evaluations.

The controller rounds elapsed time up once to whole milliseconds. Supply
`timeMs` as a nonnegative safe integer. The scorer rejects fractional inputs.
For a defined primary ratio, the sample counts cancel. Sum penalized times
in integer milliseconds and check the following inequality exactly for the
point estimate and each draw.

```text
100 × ON_passes × Prime_penalized_total ≥ 169 × Prime_passes × ON_penalized_total
```

The displayed square roots are approximate. Use `point.primaryMeetsTarget`
and `bootstrap.primaryLowerMeetsTarget` for the two numerical decisions.
The lower comparison requires all 10,000 draws to be defined and fewer
than 500 strictly below the target. The report retains this count in
`bootstrap.primaryBelowTargetDraws`.

Resample paired task clusters within each stratum. Keep all seeds and arms
for each draw of a task. Use 10,000 replicates, Mulberry32 seed 12345 and the
nearest-rank fifth percentile. Report undefined ratio draws explicitly. An
undefined draw leaves the corresponding lower bound undefined.

Report all three observed pass-rate differences separately for each run.
The primary-only check screens their per-run one-sided 95% lower bounds.
The replay check applies the quality margins to the **pooled** lower bounds
of ON minus Prime, ON minus OFF and OFF minus Prime. Each must be at least
minus five percentage points. Draw a matched task once within its stratum
and carry its five seeds, four arms and both runs together. Each arm then
has 1,340 attempts per replicate. The two measurements of one task share a
cluster. Use `pooledPassRateDifferenceLowerBounds` for this decision. Keep
the per-run composite thresholds and observed ON versus Prime rule above.

Report denominators and outcomes by stratum and arm, pooled uncertainty,
ON/OFF and ON/Prime-high gains, p50 and p95 raw latency, penalized duration,
budget usage, canceled work, failure classes and evidence digests. Keep
source provenance, isolation, fallback, parity and independent acceptance
separate from the score.

## External scorer and evidence gate

The [machine-readable proposal](../bench/c02-scorer/protocol.json) defines the
stages and limits. The Bun scorer runs offline. It has no launch or spend
capability.

```sh
bun test ./bench/c02-scorer
bun bench/c02-scorer/score.ts pilot.json
bun bench/c02-scorer/check.ts pilot.json
bun bench/c02-scorer/check.ts --preflight held-manifest.json pilot.json approved-budget.json trusted-approval-sha256
bun bench/c02-scorer/check.ts held-run.json pilot.json approved-budget.json trusted-approval-sha256
bun bench/c02-scorer/check.ts --preflight replay-manifest.json pilot.json approved-budget.json trusted-approval-sha256 primary.json trusted-primary-sha256
bun bench/c02-scorer/check.ts replay.json pilot.json approved-budget.json trusted-approval-sha256 primary.json trusted-primary-sha256
```

- A run document has `manifest` and `observations`. Its manifest has `protocol`
  set to `codedive.harness-metric.v2`, `stage` as `pilot` or `held_out`, and
  `runRole` as `diagnostic` for the pilot or `primary` or `replay` for held-out.
  It also contains `runId`, `environmentId`, `relayPolicySha256` and `tasks`.
  Each task has a globally unique `taskId`, its `stratum` (`prime_envs` or
  `harbor`) and a list of unique nonnegative integer `seeds`.
- Each observation repeats the manifest `stage`, `runId` and `environmentId`.
  It supplies `taskId`, `stratum`, `seed`, `arm` (`prime`, `off`, `on` or
  `prime_high`), `outcome` (`pass`, `fail`, `timeout` or `error`), `timeMs`,
  `tokens` and `costMicros`. The `relay` object specifies `policySha256`,
  `enforcedCostCapMicros` and `calls`. Each call supplies a relay-qualified
  `callId`, `scope` (`root` or `child`), `inputTokens`, `cachedInputTokens`,
  `outputTokens` and `costMicros`. Revision 5 adds optional `cacheWriteTokens`,
  `failed` with `httpStatus`, and `estimated`. Under revision 6 every
  `estimated: true` call includes a `reservation` object with
  `requestBytes` (larger original or forwarded byte count), `outputLimit`
  (clamped per-call limit) and `tariff` (normalized frozen rates and bounds).
  Verify the tariff against the manifest policy digest, recompute both token
  ceilings and the rounded worst-case charge, and require exact positive
  integer totals with zero cache reads and writes. The custodian verifies
  request sizes and limits against private provider traffic. The
  relay records `refusedCallsAfterCutoff` outside the billed calls array.
  Arm reports include the three event counts in `relaySummary`. Input and output totals already include
  their reported cached and reasoning subsets, respectively. The scorer
  verifies ledger sums against the observation totals and checks receipt
  consistency. A pass requires a root call with billed tokens. A recorded
  failure may have zero calls when its root and descendants made no calls. The operator verifies that the logs are complete and the
  pinned relay actually enforced its stated cap.
- The held-out checker requires the exact pilot JSON bytes and an approval
  record with `schema` set to `codedive.harness-budget-approval.v2`, `stage`
  set to `held_out` and `status` set to `approved`. The record contains
  `approvedMaxCostMicros` covering the primary and replay model-cost ceilings,
  `relayPolicySha256`, `pilotRunSha256`, `heldOutCohortSha256` and
  `heldOutManifestSha256` with distinct `primary` and `replay` digests.
  Take `trusted-approval-sha256` out of band from the authenticated decision.
  Pinning an approval file cannot authenticate its issuer. The checker never
  makes an approval or accepts a digest declared inside the run itself.
- `manifestSha256` hashes UTF-8 JSON with object keys sorted recursively and
  array order preserved. `cohortSha256` hashes the ordered task ID, stratum
  and seed roster with tasks sorted by ID and seeds sorted numerically. Both
  helpers are exported by `check.ts`. The budget record binds the same roster
  to both independent manifest digests. The pilot digest and trusted approval
  digest cover the exact artifact bytes. The checker rejects overlapping
  pilot and held-out task IDs, reused run IDs and reused relay call IDs.
- For replay, pass the exact primary file as `primaryRun` and its digest
  from an authenticated, independent record as `trustedPrimaryRunSha256`.
  The checker verifies the primary's budget, complete matrix, approved
  manifest, cohort and relay policy. The run IDs must differ. After replay
  the checker compares all root and child call IDs across every observation.
  Preflight checks only the records that already exist. Separate credentials
  or renamed files alone cannot establish independent execution.

A passing `--preflight` reports coherent evidence bindings for the frozen
held-out manifest before observations exist. It explicitly records
`runAuthority: false`. An ordinary pilot check can report `pilotComplete`
while keeping `numericConditionsMet` false. The scoring check exits 0 only
for held-out numerical eligibility, 1 for unmet conditions or a diagnostic
pilot, and 2 for unusable input. Independent acceptance remains unverified.
The custodian and reviewers still verify manifest signatures, actual relay
enforcement, provider usage, separate environments and independent replay.
