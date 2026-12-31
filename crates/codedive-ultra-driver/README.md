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
until `[DONE]`. HTTP 429 requests a retry. Other HTTP errors and invalid
billed plans fail the call and allow funded ordinary recovery. A locally
interrupted speculative POST consumes its full token and cost reservation.
Missing or malformed bills stop recovery. The coordinator's worker type
requires a concrete receipt, so the adapter uses an overrun marker to stop
the wave and exports the missing receipt as `None` for replay.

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
