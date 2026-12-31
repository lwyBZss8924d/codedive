# Codedive 0.2 evaluation runner

Run the offline integration suite from the repository root with Bun on a POSIX
host. Tests compile `mock-adapter.c` once with `cc` in a temporary directory.
The fixture uses CommonCrypto on macOS or OpenSSL development headers and
libcrypto on Linux. The runner itself uses Bun and the local scorer.

```sh
bun test bench/c02-runner
```

The suite starts real loopback servers and fresh mock adapter processes. It runs
48 pilot attempts, then 2,680 primary attempts and 2,680 replay attempts in
sequence. Each attempt has its own process group, workspace and real HTTP
traffic. The native fixture checks group leadership and consumes JSON or SSE
responses, including two concurrent child requests for ON.
The synthetic Prime adapter deliberately fails one held-out seed per task. The
result exercises the numerical gate and provides no product performance evidence.

The [protocol](../c02-scorer/protocol.json) grants no launch or spending authority.
Follow the [evaluation spec](../../docs/EVAL_SPEC_0_2.md) before any live work.
The custodian supplies isolated adapters, approved tasks and verifiers, frozen
controls, model limits, tariff and externally authenticated evidence. Keep run
files and logs private. The runner never issues approvals.

## Inputs and commands

A run config has three required fields.

* `manifest` is the frozen [RunManifest](../c02-scorer/score.ts). Use a diagnostic
  pilot with six tasks per stratum and one seed per task. Use 67 tasks per
  stratum and five seeds per task for each held-out manifest. The primary and
  replay share a cohort disjoint from the pilot. Use distinct run identities
  and independent execution environments.
* `relay` contains the upstream base URL without the final `/v1`, a `keyVariable`
  naming an injected environment variable, and the `tariff` object below. HTTPS
  requires a key. Tests may omit it for an HTTP mock bound to IPv4 loopback.
  Never put the key value in the config or the adapter command.
* `commands` maps each of `prime`, `off`, `on`, `prime_high` to a nonempty argv
  array or a phase object. Use trusted adapter executables. An entry could be
  `["./adapter", "{stratum}", "{taskId}", "{seed}", "{arm}"]`. The adapter
  resolves tasks in the appropriate Prime Envs or Harbor installation, invokes
  the pinned client and runs the external verifier. Use the same Codedive build
  with the swarm switch off or on, and the same Prime release with default
  settings or high subagent effort. Never retry a matrix slot. Each client
  call, including a retry, competes for the same remaining attempt budget.

The optional `mockConcurrency` defaults to 1. Values from 2 through 32 are
limited to keyless HTTP fixtures on IPv4 loopback. The test suite uses this
mode to overlap isolated attempts within a stage. Its timings are synthetic.
Keep real evaluations serial.

Example synthetic tariff in integer microdollars per million tokens

```json
{
  "model": "fixture",
  "maxInputTokens": 100,
  "maxOutputTokens": 20,
  "inputBytesPerToken": 1,
  "inputMicrosPerMillion": 2000000,
  "cachedMicrosPerMillion": 500000,
  "cacheWriteMicrosPerMillion": 2500000,
  "outputMicrosPerMillion": 3000000
}
```

Revision 7 changes the policy digest. Set `manifest.relayPolicySha256` to
the output of the first command before
freezing manifests. Run each authorized stage separately. Preserve the exact
pilot and primary stdout bytes, including the trailing newline. Obtain both
trusted SHA-256 digests from independent authenticated records. Replay requires
the primary file and its lowercase 64-hex digest as the final two arguments.

```sh
bun bench/c02-runner/cli.ts --policy tariff.json
bun bench/c02-runner/cli.ts pilot-config.json > pilot.json 2> pilot.jsonl
bun bench/c02-runner/cli.ts primary-config.json pilot.json approval.json "$TRUSTED_DIGEST" > primary.json 2> primary.jsonl
bun bench/c02-runner/cli.ts replay-config.json pilot.json approval.json "$TRUSTED_DIGEST" primary.json "$TRUSTED_PRIMARY_SHA256" > replay.json 2> replay.jsonl
bun bench/c02-scorer/score.ts primary.json
bun bench/c02-scorer/check.ts primary.json pilot.json approval.json "$TRUSTED_DIGEST"
bun bench/c02-scorer/check.ts replay.json pilot.json approval.json "$TRUSTED_DIGEST" primary.json "$TRUSTED_PRIMARY_SHA256"
```

The runner checks held-out bindings with `preflightHeldOut` before dispatch.
For programmatic replay, pass `primaryRun` and `trustedPrimaryRunSha256` in
`HeldOutEvidence`. Replay must have a distinct run ID. After execution the
gate rejects any reused relay call ID, checks each run's composite target and
ON versus Prime pass count, and requires all three paired, pooled pass-rate
lower bounds to be at least −5 percentage points.

It rotates arm order from the cohort digest, runs each slot once and sends
exactly `{ manifest, observations }` to stdout. Stderr carries per-attempt audit
records and the final `measureThresholds` report. Exit 0 indicates a complete
pilot or numerical eligibility. Exit 1 accompanies a scored run that missed a
gate. Exit 2 indicates refusal or incomplete evidence. A relay violation
such as a duplicate SSE bill produces exit 2 and no score on stdout.
Independent acceptance remains unverified.

## Resuming a matrix

Use a separate private JSONL journal for each stage and run role. Supply it
from the first launch via `RunConfig.resumeJournal` or the CLI. Repeat the
same invocation to continue a stopped run.

```sh
bun bench/c02-runner/cli.ts --resume progress.jsonl pilot-config.json > pilot.json 2> audit.jsonl
```

The runner appends and syncs each completed slot before reporting it to the
caller. A checksum binds the slot, observation and audit to the manifest,
cohort, effective phase commands, upstream, controller settings and external
pins. Restore checks these bindings, usage totals and call IDs before
dispatch. Valid failures and timeouts stay in the matrix. A partial line,
duplicate slot, corrupted entry or recorded violation blocks continuation.
The final stdout includes both restored and new rows. The callback and
stderr report only newly executed attempts plus the CLI's final summary.

Before restoring even a complete journal, the runner resolves every arm's
effective prepare, run and verify executable. The checksum includes each
canonical path and the SHA-256 of its file bytes. Moving to a different
executable or replacing one in place blocks resume. Journals created before
this binding cannot be resumed. Keep executables fixed during a run and
freeze interpreter arguments such as script files and dependencies separately.
Only the executable itself is hashed by file content.

Use one writer and a trusted journal of at most 64 MiB. The checksum detects
accidental changes. It cannot authenticate the writer or detect deletion of a
complete tail. Reconcile any in-flight calls with the provider before restart.
Only completed, durable slots are guaranteed to be skipped.

## Adapter interface

An argv array runs the agent alone. For separate setup and grading, use an
object like this for an arm.

```json
{
  "prepare": ["./stage-task", "{taskId}", "{seed}"],
  "run": ["./adapter", "{arm}", "{taskId}", "{seed}"],
  "verify": ["./grade-task", "{taskId}"]
}
```

Top-level `prepare` and `verify` arrays supply defaults across arms. A
per-arm command overrides its shared default. Each attempt uses one fresh
working directory. Only `run` receives relay environment variables. Its
600,000 ms clock starts after setup and ends after shutdown and final usage
settlement, before grading. Setup and grading each have their own 600,000 ms
default limit, adjustable with `prepareTimeoutMs` and `verifyTimeoutMs`.
Setup must exit zero. Grading exit 0 confirms success, 1 means failed task
and other exits mean error. A grader cannot upgrade an explicit failure.
Setup or grading timeouts are errors. These phase durations are audited
separately. When the grader supplies the verdict, the agent may omit
`outcome` but must still export its trajectory and digest.

Commands run without a shell. Give a fixed executable name in the first
position. Relative paths containing a slash resolve from the launch directory
and bare names use PATH. The runner launches the canonical executable
from the isolated workspace. If a tool selects behavior by symlink name,
use an explicit subcommand or wrapper. Subsequent whole arguments may be replaced
with `{stage}`, `{runId}`, `{environmentId}`,
`{stratum}`, `{taskId}`, `{seed}`, `{arm}`, `{attemptId}`, `{rootUrl}` or
`{childUrl}`. The adapter gets PATH, isolated HOME and TMPDIR, plus
`CODEDIVE_ATTEMPT_ID`, `OPENAI_BASE_URL` and `CODEDIVE_CHILD_BASE_URL`.
Use the latter base for all descendant requests. A client using only the
root base cannot provide distinct child attribution. The adapter and relay must
share a loopback namespace. Keep all processes in the adapter process group.
The custodian must independently prevent direct provider access and process
escape. Use a PID namespace or equivalent containment for detached jobs.
A temporary directory alone provides no sandbox.

Write two regular files of at most 64 MiB each in the working directory.
Exit zero after exporting the verifier result. Standard streams are discarded.

* `trajectory.json` uses a text-only, embedded ATIF v1.8
  profile. Set root `session_id` to the supplied attempt ID. Children inherit
  it or repeat it. Give every document a unique `trajectory_id`, agent name
  and version, and contiguous steps from one, including an agent step.
  Use nondecreasing UTC timestamps in seconds or milliseconds ending in Z.
  Embed children in `subagent_trajectories` and reference each exactly once
  by trajectory ID in the spawning tool's observation result via
  `subagent_trajectory_ref` and matching `source_call_id`. A child may start
  at or after its dispatch step. Every step must fall in the controller window.
  Each observation result must be an object with text content or child
  references. Only agent steps may include model name, reasoning effort or
  content, tool calls, metrics or LLM call counts. User and system steps may
  carry observations. In the [pinned Harbor models](https://github.com/harbor-framework/harbor/tree/40e942491c849dadf9316b6e8ea66e7735ab33ad/src/harbor/models/trajectories),
  an observation allows only `results`. Each result, tool call and child
  reference can carry its own `extra` object. Put custom child metadata
  such as `subagent_type` inside the reference's `extra` object.
  Use objects for `extra` and `metrics`, nonnegative
  integer token counts, cached counts within prompt totals and nonnegative
  finite costs. A deterministic dispatch (`llm_call_count: 0`) requires tool
  calls and excludes LLM metrics and reasoning content.
* `result.json` contains `outcome` (`pass`, `fail` or `error`) and
  `trajectorySha256`, the lowercase SHA-256 of the exact trajectory file bytes,
  including all embedded content. Only a billed root call can support a pass.
  Child calls require child evidence. Archive any required raw material through
  the trusted harness before exit. The runner keeps the digest and counts in
  the audit and removes the temporary workspace.

## Enforcement and limits

The relay binds `127.0.0.1:0`. Clients POST JSON to
`/attempt/<id>/<scope>/v1/chat/completions` or
`/attempt/<id>/<scope>/v1/responses`. Plain `/v1` routes accept
`x-codedive-attempt-id` and `x-codedive-call-scope` (`root` or `child`).
Only the relay supplies upstream authorization. Both JSON and SSE replies
must match the requested endpoint. Chat chunks require a `choices` array
and permit usage only at the top level. Chat SSE accepts only the default
event name or `message`. The empty-choices usage chunk is provisional
until `[DONE]`. Responses SSE accepts `response.*` events with usage in
`response.usage`. It also forwards an unbilled `event: error` with type
`error` and no generated output. A non-default event name must match the
payload type. Only one `response.failed` may follow that error, immediately.
Its valid usage settles the call. If the error stands alone or the failure
has no usage, Rule G charges one reservation.
Responses JSON carries its terminal status and usage at the top level.
The relay rejects repeated JSON keys after decoding escapes, including in
nested objects. Structured items cannot contain another endpoint's envelope
or a misplaced `usage` field. Text and stringified tool arguments stay opaque.

Within a stream, every supplied Responses `response.id` or Chat `id` must
be a nonempty string and agree with the first ID. Input, cached input,
cache writes, output, reasoning tokens and rounded cost must each stay
constant or increase from one usage record to the next. A contradiction
blocks further dispatch and score output. The audit retains at least the
reservation and any higher observed input, output or charge. For ambiguous
payloads it uses the highest input rate on readable counters, even when
event headers disagree. These estimates on invalid attempts cannot qualify
as clean Rule G interruptions.

The relay processes CR immediately and consumes a following LF as part
of the same line break, even across chunks. It forwards only complete,
validated events with LF line endings. Duplicate billing, output after
usage and provisional overruns invalidate the run.
Synchronous Responses JSON requires settled usage and a status of
`completed`, `incomplete` or `failed`. Each Responses SSE lifecycle event
requires a response object with a matching status. Creation may report
`queued` or `in_progress`. Once in progress, the stream cannot return to
queued. Item and delta events may only report `in_progress` when they
include a response status. Terminal events end generation.
Interim counters cannot release reservations. Any reported reasoning count
must be a nonnegative integer no larger than total output.

All calls share 524,288 billed tokens and 500,000 microdollars. Clamp
`max_output_tokens`, `max_completion_tokens` or `max_tokens` to the common
`maxOutputTokens` ceiling (default 8,000). Omission uses the ceiling.
The input reservation uses the larger original or forwarded UTF-8 size
at one token per byte, capped at the provider's hard input limit. The
only allowed `inputBytesPerToken` value is 1. The relay returns 400 before
dispatch on either endpoint for top-level `previous_response_id`,
`conversation` or `prompt`, file and media parts, paid provider tools and
priority service.
A bill above the reservation invalidates the run.

Both endpoints return 400 without a charge for extended cache retention
(`12h`, `24h`) or unknown cache options. The relay checks
[`prompt_cache_options.ttl` and explicit `prompt_cache_breakpoint.ttl` overrides](https://developers.openai.com/api/docs/guides/prompt-caching),
as well as top-level `prompt_cache_retention`, `prompt_cache_ttl`,
`cache_control` and `prompt_cache`. Omitted or null settings and the short
values `30m`, `in_memory`, `5m` and `ephemeral` pass the retention check.
The relay checks structured instructions, messages, tools and content parts,
including `function_call_output.output[]`, before reserving capacity. A short
request default cannot override a longer breakpoint on a part. Text strings,
tool arguments, schemas, metadata and the routing key `prompt_cache_key` do
not set retention.

All four arms share a 524,288-token, USD 0.50 attempt budget. Before dispatch,
each call reserves one token per wire byte plus the forwarded output limit
(clamped to 8,000). At USD 2.50/M input and USD 10/M output, 47,600 bytes
(about 11,000 actual tokens) plus 8,000 outputs reserve USD 0.199. Only two
fit concurrently. Others wait for settlement or receive HTTP 429 if they
still cannot fit. `observation.relay.capacityRefusals` counts only these local
budget refusals. The reported three-subagent baseline took 31.8–37.6 s
with admission and 16.2–17.7 s unthrottled. Version 0.2 measures end-to-end
completion under these caps, rewarding smaller child prompts and per-child
output limits. Version 0.1 measures unthrottled parallel client speed separately.

Reserve input at the highest input rate. Price cache reads and writes separately
as disjoint input subsets. `cacheWriteMicrosPerMillion` defaults to the
ordinary input rate. Round the sum up once per call using integer arithmetic.
The relay checks `cache_write_tokens_details` on usage and under
`input_tokens_details` or `prompt_tokens_details`. The `ttl_30m_tokens` and
`ttl_12h_tokens` counts must be nonnegative safe integers. Their sum cannot
exceed the reported write total and supplies it when omitted. Repeated
counts must agree. Any positive `ttl_12h_tokens`, even on an interim or
failed response, blocks dispatch and scoring. The audit retains at least
the reservation and prices those tokens at 2.5 times the ordinary input
rate, counting each once. The scoring tariff excludes extended writes.
For each affected call the journal records the highest reported count in
`observation.relay.calls[].ttl_12h_tokens`. The standalone scorer rejects
positive or malformed counts even if the reservation covered the charge.
Older receipts without this field remain readable. Retain their original
audits because their cost alone cannot establish the write lifetime.

## HTTP error settlement

A client can send one `x-codedive-receipt-serial` header on an attempt
URL. Use a canonical nonnegative decimal safe integer. The relay never
forwards the header upstream. It builds the following JSON arrays locally,
with no whitespace, an exact content length and media type
`application/vnd.codedive.billing+json`.

| Condition | Response body |
| --- | --- |
| Local rejection before dispatch | `["no_charge",1,attempt,scope,serial,status,reason]` |
| Billed upstream error | `["billed",1,attempt,scope,serial,status,inputTokens,outputTokens,costMicros]` |

Only validation (400), cutoff (410) and capacity (429) can attest zero
usage. The literal reasons are `validation`, `cutoff` and `capacity`.
Local rejections create no provider call row. Unbound requests, aborted
requests and attempts blocked by an accounting violation get no proof.

Revision 7 replaces the earlier zero-usage rule for provider errors.
A complete upstream 400–599 JSON bill with positive token usage keeps
`failed: true`, the actual `httpStatus`, counters and `reservation`.
Restore and offline scoring verify the tariff against the policy digest,
check both token ceilings and recompute the exact charge, including
input-only bills with explicit zero output. Count each bill once. A pass
still requires a separate successful billed root call.

The relay discards provider-supplied proof headers and bodies. A bare
status, zero bill, incomplete counters, contradictory evidence or lost
reply blocks further dispatch. The relay records one `failed: true`,
`unknownUsage: true` estimate with the upstream status when available.
For a buffered HTTP error stream, audit every readable event even after
a fault. Keep the maximum of the reservation and observed values for
each input, output and cost counter independently. Return an empty 502.
Restore and scoring reject unknown usage and legacy failed rows without
the reservation proof. Timeout drain and Rule G remain separate.

## Stream interruption and cutoff

Rule G charges the full reservation once if an HTTP 200 event stream
breaks off before settlement or a matching failed or incomplete Responses
event has no usage. This includes Chat EOF without `[DONE]` and an
unbilled Chat SSE error without choices or contradictory evidence. Incomplete
frames are discarded. The relay sends no synthetic completion or final
marker on a broken call. The client may retry within the remaining budget.
A pass needs an actual billed root call. A completed response without
usage, malformed usage or conflicting stream evidence still blocks scoring.
For every estimate the scorer verifies `reservation.tariff` against the
manifest digest and recomputes charges from `reservation.requestBytes` and
`reservation.outputLimit`. Keep the original traffic for independent checks.

At 600,000 ms the controller closes admission and sends SIGTERM to the group,
then SIGKILL to survivors after `graceMs` (default 10,000). Admission after
cutoff returns 410 and increments `refusedCallsAfterCutoff` without billing
or disqualifying the matrix. Upstream fetch uses the controller deadline.
On a controller timeout, already admitted calls can drain for `relay.drainMs`
(default 120,000) from cutoff, with no more output sent to the agent.
If transport is lost or the window expires without a terminal bill, the
relay charges the entire reservation once with `estimated: true`. This
includes a Chat stream held open after usage without `[DONE]`.
A malformed terminal event immediately disqualifies the run even if the
provider keeps the connection open through the drain window.
An open provider call at any non-timeout cutoff is aborted and disqualifies
the run. A downstream disconnect alone does not cancel metering.
The audit records elapsed milliseconds through confirmed
group shutdown (`workStoppedMs`) and settlement (`finalReceiptMs`). A late
`fail` or `error` retains its outcome and full penalty with `postCutoffWork: false`
only when shutdown was timely, the ATIF export verified and the relay confirmed
every dispatched call had a terminal bill without estimates and ended before cutoff
(`providerStoppedByCutoff`). Only receipt processing may lag. Missing proof
invalidates a late failure. Controller timeouts
keep their full penalty. The audit reports eligible `cleanupLagMs`, count and
maximum. A late pass always breaches the deadline. Continued provider work
on a non-timeout exit or post-cutoff ATIF steps set `postCutoffWork: true`
and block score output. An adapter crash or
absent export earns no credit. External verification of provider cancellation,
trajectory authenticity, actual isolation and replay independence is still required.

If a process group remains visible after shutdown, the controller checks
its members with `ps`. Only a group consisting entirely of unreaped zombies
counts as stopped. A remaining live process or unverifiable group blocks the run.
