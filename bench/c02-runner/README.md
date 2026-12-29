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
  array. Use trusted adapter executables. For example, an entry could be
  `["./adapter", "{stratum}", "{taskId}", "{seed}", "{arm}"]`. The adapter
  resolves tasks in the appropriate Prime Envs or Harbor installation, invokes
  the pinned client and runs the external verifier. Use the same Codedive build
  with the swarm switch off or on, and the same Prime release with default
  settings or high subagent effort. Disable client retries.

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
  "inputMicrosPerMillion": 2000000,
  "cachedMicrosPerMillion": 500000,
  "outputMicrosPerMillion": 3000000
}
```

Set `manifest.relayPolicySha256` to the output of the first command before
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

## Adapter interface

Commands run without a shell in fresh temporary directories. A relative
executable starting with a dot resolves from the launch directory. Whole
arguments may be replaced with `{stage}`, `{runId}`, `{environmentId}`,
`{stratum}`, `{taskId}`, `{seed}`, `{arm}`, `{attemptId}`, `{rootUrl}` or
`{childUrl}`. The adapter gets PATH, isolated HOME and TMPDIR, plus
`CODEDIVE_ATTEMPT_ID`, `OPENAI_BASE_URL` and `CODEDIVE_CHILD_BASE_URL`.
Use the latter base for all descendant requests. The adapter and relay must
share a loopback namespace. Keep all processes in the adapter process group.
The custodian must independently prevent direct provider access and process
escape. A temporary directory alone provides no sandbox.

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
  references. A deterministic dispatch (`llm_call_count: 0`) requires tool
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
Only the relay supplies upstream authorization. It requests final chat SSE
usage. Responses JSON must report `completed`, `incomplete`, `failed` or
`cancelled`. A terminal Responses SSE event must match the embedded status.
Interim counters cannot release reservations. Any reported reasoning count
must be a nonnegative integer no larger than total output.

All calls share 524,288 billed tokens and 500,000 microdollars. Reserve the
provider-enforced maximum input at the higher input rate and the requested
output ceiling before dispatch. Omitted output limits use the frozen maximum.
Verify the provider's hard input bound and token-only pricing before use.
The relay has no tokenizer and cannot undo an upstream overcharge. A provider
that exceeds its reservation invalidates the run. Cached tokens are part of
input, and reasoning is part of output. Apply the ordinary input rate to
uncached input, add cached and output charges, then round up once per call
using integer arithmetic. Missing or ambiguous bills block score output.

At 600,000 ms the controller closes admission and sends SIGTERM to the group,
then SIGKILL to survivors after 100 ms. Only cleanup and settlement of existing
requests are allowed. The relay aborts any provider request still active at
cutoff and invalidates the run. A downstream disconnect alone does not
cancel metering. The audit records elapsed milliseconds through confirmed
group shutdown (`workStoppedMs`) and settlement (`finalReceiptMs`). A late
`fail` or `error` retains its outcome and full penalty with `postCutoffWork: false`
only when shutdown was timely, the ATIF export verified and the relay confirmed
every dispatched call had a terminal bill and ended before cutoff
(`providerStoppedByCutoff`). Only receipt processing may lag. Missing proof
invalidates a late failure. Controller timeouts
keep their full penalty. The audit reports eligible `cleanupLagMs`, count and
maximum. A late pass always breaches the deadline. Post-cutoff calls or ATIF
steps set `postCutoffWork: true` and block score output. An adapter crash or
absent export earns no credit. External verification of provider cancellation,
trajectory authenticity, actual isolation and replay independence is still required.

If a process group remains visible after shutdown, the controller checks
its members with `ps`. Only a group consisting entirely of unreaped zombies
counts as stopped. A remaining live process or unverifiable group blocks the run.
