# Ultra print-turn driver

This Rattle library runs one print turn through [the swarm coordinator](../codedive-ultra-swarm/README.md).
It has no CLI registration. Only the exact setting `1` enables planning. Any
other value runs the ordinary handler with the original prompt.

## Calling the driver

```rust
use codedive_ultra_driver::{Config, run};
use codedive_ultra_swarm::{Cancel, ULTRA_SWARM_CODE_MODE, replay_jsonl};

let cfg = Config::from_env(model, thinking, project_root).expect("invalid relay configuration");
let task = cfg.task(prompt);
let setting = std::env::var(ULTRA_SWARM_CODE_MODE).ok();
let report = run(cfg, &task, setting.as_deref(), Cancel::default());
assert_eq!(replay_jsonl(&task, setting.as_deref(), &report.jsonl()).unwrap(), report);
```

`Config::from_env` reads `OPENAI_BASE_URL`, `CODEDIVE_ATTEMPT_ID`, optional
`C02_SEED` and `CODEDIVE_CHILD_BASE_URL`. Use `Config::new` for an explicit
root URL, model, attempt and project directory. It also defaults the child
URL from the environment. Missing or empty child URLs use the root URL.

Point both URLs at plain HTTP loopback relays, including the API prefix
such as `/root/v1` or `/child/v1`. The driver appends `/chat/completions`.
It sends no credentials and follows no redirects. The relay owns upstream
authentication. Treat the task, ledger and read results as private.

Set `cfg.ordinary_fallback` to a boxed handler before calling `run` to
delegate ordinary turns to a host loop. The handler receives a call and
permit, must honor the reservation, and returns one receipt covering its
entire turn or `None` for unknown usage. Set `task.prior` and adjust
`task.ordinary` when budgeting a multi-turn handler. The coordinator takes
a function pointer, so the driver serializes print turns within one process.
Workers in a turn run concurrently. Do not re-enter `run` from the handler.

## Plans and local reads

A planner can return a plain answer, `DIRECT: answer`, or an object with
`"children":[]` and an answer. Reduction then returns the billed answer
locally. For a decomposition the planner emits a JSON object.

```json
{
  "context": "Find the documented default and check its implementation.",
  "children": [
    {"kind": "read", "path": "README.md"},
    {"kind": "agent", "prompt": "Extract the default.", "after": [0]},
    {"kind": "agent", "prompt": "Explain the implications.", "after": [1], "prediction": "off"}
  ]
}
```

An agent may emit another plan. Only the parent context and listed inputs
travel with its focused prompt. Each index refers to an earlier sibling in
this expansion. Predictions cover the last dependency. The coordinator
publishes a speculative value only on an exact match and reruns a miss
with the actual value.

Reads return up to 8,192 bytes of UTF-8 text or sorted visible directory
entries. Directories with more than 1,024 entries fail closed. Absolute and
parent paths, dotfiles, symlinks, special files, multiply linked files and
common credential filenames are denied. Use an isolated project containing
only data the relay may receive. A filename filter cannot detect secrets
embedded in ordinary source files.

## Optional execution evidence

The CLI can use `cfg.run_with_verification(&task, setting, stop, verify)`.
The original `run`, constructors and `Config` fields are unchanged. Only
an enabled turn with this callback advertises verification. The planner
or an agent can add a leaf such as
`{"kind":"verify","command":"check","after":[0]}`. The command is data
for the host. It is limited to 4,096 UTF-8 bytes and must contain no NUL.

`Verification` takes `&ExecutionPermit`. Its `call` supplies the admitted
node, inputs and reservation. Its `command` is the requested check.
The CLI must approve the command and workspace, run it in isolation,
enforce `permit.remaining()` and `max_stream_bytes`, and cancel and reap
any children. The permit covers up to 30 seconds of local work and
authorizes zero model tokens and zero spend. The driver starts no process.

* Return `Execution::Observed(WorkspaceObservation { ... })` with the exit
  status, stdout and stderr text, separate truncation flags and a timeout
  flag. Only a timeout permits a missing status. Nonzero exits are evidence.
  The driver keeps at most 1,024 UTF-8 bytes per stream. It commits the
  command and observation to a source-labelled value before reduction.
* Return `Execution::Denied` for a refused grant or `Execution::UnknownUsage`
  for missing accounting. Both halt the turn without retry or fallback.
  Missing callbacks, predictions on verification nodes and duplicate
  commands are refused. The host remains responsible for recognizing
  different commands with equivalent effects.

Verification uses the coordinator's local `ReadTool` leaf with a reserved
NUL prefix that file paths cannot supply. Receipts and clock samples suffice
for replay. A replay never calls the host. The three protocol prompts use
1,273 UTF-8 bytes combined with verification enabled.

## Committed inputs and local ranges

Agent and Reduce messages keep the original task or subtask followed by
one JSON object per `[input N]` label, including the planner's context.
The ledger retains the original value. Each committed value has a
`view` with its numeric `source`, lowercase `sha256` and `bytes` over the exact
UTF-8 ledger value. The digest covers the value before message escaping.
Predictions have no digest. Ordinary values appear under `text`, even if
the contents look like a check. Only a host observation can supply
`command`, `exit_status`, `timed_out`, `stdout`, `stderr` and the two stream capture
flags at the top level.

When `view.view_truncated` is true, each shortened field keeps its head
and a separate `<field>_tail` when space permits. `view.omitted.<field>`
gives `start_byte`, exclusive `end_byte` and `bytes` in the **original ledger
value**, including any JSON escapes in an observation. A fully omitted
field has an empty head and no tail. Capture flags never change to signal
view loss. The driver counts all labels and escapes against the 32,768
Reduce input bytes or the 12,000-byte Agent body. If a complete record
cannot fit, it sends no partial request.

A non-speculative Agent can request a range of a direct input before
Reduce. Return a plan containing a child like the following, copying the
source and digest from the input. A later sibling can depend on its index.

```json
{"kind":"range","source":1,"sha256":"<64 lowercase hex digits>","start_byte":0,"end_byte":256}
```

The five fields are required. Both endpoints must be UTF-8 boundaries
and the slice must contain 1–8,192 bytes. The result is the exact slice
as text. This local `ReadTool` leaf has only the requesting Agent as parent,
reserves 5,000 ms with zero tokens and cost, and consumes a normal DAG
slot and node. Wrong pins, missing grants and invalid ranges cancel the
turn. No check, file read or provider call runs to reconstruct a value.
The host calls `run_with_verification` as before. Range reads require no
extra callback, session path or persistent handle.

## Admission and settlement

| Call | Affinity | Maximum output tokens |
| --- | --- | ---: |
| Plan | `<attempt>-root` | 1,024 |
| Agent | `<attempt>-child-<node>` | 1,536 |
| Reduce | `<attempt>-root` | 2,048 |
| Ordinary HTTP | `<attempt>-root` | 4,096 |

The default task allows 600,000 ms, 524,288 tokens and 500,000 micro-USD,
with eight worker slots and one funded retry. Each child body fits in
12,000 UTF-8 bytes including JSON escaping. At $2.50 per million input
tokens and $10 per million output tokens, four maximum-size requests
reserve $0.18144. This uses the [evaluation protocol](../../docs/EVAL_SPEC_0_2.md)
example rates. The driver charges all input at the full input rate.
The relay remains authoritative for the actual tariff. Local reads and
local reduction consume elapsed time only.

JSON completions need a valid bill. Streamed usage remains provisional
until `[DONE]`. On canonical `/attempt/<id>/{root,child}/v1` routes, swarm
requests opt in to the [relay's settlement protocol](../../bench/c02-runner/README.md#http-error-settlement).
The driver checks the exact attempt, route, serial, status and canonical
body under a unique fixed length of at most 512 bytes. Ordinary requests
keep their original bytes and cannot use this opt-in receipt.

Only an attested local capacity refusal can retry. An attested validation
failure or a billed error may use funded ordinary recovery. An attested
cutoff cancels. For billed errors the driver debits the relay's actual
input, output and microdollars. An unbound, malformed or missing bill
burns the reservation and blocks recovery. A locally interrupted
speculative POST retains its full hold. The coordinator's worker type
requires a concrete receipt, so the adapter uses an overrun marker to
fence the wave and exports the missing receipt as `None` for replay.

## Offline tests

With the [pinned toolchain](../../docs/ARCHITECTURE.md#toolchain-layout),
run the following from the repository root.

```sh
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-ultra-driver:ultra_driver_test
```

The loopback tests hold four child requests open before replying, exercise
JSON and chunked event streams, and compare the replayed ledger byte for
byte. These fixtures measure admission and accounting only. A speed or
quality claim requires separate matched evaluation runs.
