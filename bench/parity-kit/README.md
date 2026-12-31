# Parity kit

Both Cargo adapters run the same 29 checks and measurements against a 120×36 terminal and a scripted loopback provider.

## Build and test

From `bench/parity-kit`, use Rust, Cargo, a C toolchain, pkg-config and OpenSSL 3 headers and CLI.
Fetch or vendor dependencies before going offline.

```sh
cargo fetch --locked
cargo test --locked --offline
cargo test --locked --offline --features codedive
```

Run one installation at a time in disposable Linux with external networking disabled, a private PID namespace,
a reaping init, writable scratch storage, PTYs, procfs, setsid and GNU timeout.
Row 66 requires strace append mode and a traced loopback call.
The kit acts as a child subreaper and checks ancestry before signalling workers.
Nonblocking input and output share a 60-second print deadline or five-second service deadline.
Each output stream is capped at 8 MiB. A timeout or writer holding a pipe open over 100 ms after exit fails the row, including during shutdown.

## Check a product

For Prime Agent v0.10.10 use an unpacked release, prepared Python kernel environment and private scratch home.
`SAVED_CATALOG=1` seeds the saved catalog from the release.

```sh
export PI_PACKAGE_DIR="$(realpath ./release)"
export PRIME_AGENT_KERNEL_VENV="$(realpath ./kernel-venv)"
export SAVED_CATALOG=1
cargo build --locked --offline
target/debug/parity-kit check 4
```

Rebuild when switching adapters. Both use the same filename.
Codedive lookup tries `CODEDIVE_BIN`, `CODEDIVE_PACKAGE_DIR/codedive`, then `codedive` on PATH.
To run only rows verified on both products, use this shell snippet from the kit directory.

```sh
export CODEDIVE_BIN="$(realpath ./package/codedive)"
cargo build --locked --offline --features codedive
sh -fc 'rows=$(cat done-rows) && set -- $rows && [ "$#" -gt 0 ] && target/debug/parity-kit check "$@"'
```

`parity-kit check` alone runs all 29 rows. Unregistered IDs stop the whole selection before any trial.
Check every JSON verdict even on exit 0. Missing capabilities, absent evidence and timeouts yield `DIFFERS`.
Save each new Prime result in a private `results.jsonl` since terminal text and paths may appear.

Row 4 checks the complete answer and each word's timing. Row 33 checks all turns after resume by ID and by absolute path.
Row 57 requires an HTTP 400 and application failure, excluding signals and exit 124.

Codedive starts `serve` on a private socket and the provider's loopback port. The kit opens `ui --sync --catalog`,
waits for `ready>` and sends plain text and Enter. Escape stops a turn. Ctrl-D detaches the display.
The resume path forwards the complete ID or file argument. Session discovery reads v3 JSONL files.

The Codedive terminal has a model header and a separate activity bar. On a complete
120×36 chat screen the adapter presents those two fields together to the shared
single-status-row check. Only the first user line loses its leading `› ` decoration.
The echoed prompt text and every answer row remain in the comparison. A different model,
a different context limit, an unrecognized footer or extra answer text fails the check.
Frame completion and the send, delay and final-answer checks are shared with Prime.
Each trial seeds a two-model catalog and shares one private folder between `CODEDIVE_HOME` and `CODEDIVE_STATE_DIR`.
The kit exercises print, live list and stop. Saved journals cannot prove liveness and relay workers do not count as sessions.

### Select Codedive capabilities

The Codedive adapter creates a new private settings file for each trial. By default it selects no Python runner and grants no shell, edit or child-agent access. To exercise optional features, build the CLI and the matching [native extension](../../docs/cells.md#use-stock-cpython-311) first. In the disposable Linux guest, use absolute paths and only the permissions you intend to test.

```sh
export CODEDIVE_BIN=/opt/example/codedive
export CODEDIVE_KIT_PYTHON=/opt/example/bin/python3.11
export CODEDIVE_KIT_LIBRARY=/opt/example/cells-311
export CODEDIVE_KIT_SHELL=1
export CODEDIVE_KIT_EDIT=1
target/debug/parity-kit check 4 15 16 19 21 23 26 33 43 44 45 46 47 57
```

For a client that supports child sessions, set `CODEDIVE_KIT_CHILDREN=1` to enable `tools.allowSubagents` in the fixture. Child sessions can make additional model requests. Set the same limits for the entire session tree. Leave this variable unset for the ordinary controls above.

Supply the two interpreter paths together as absolute UTF-8 paths. Invalid input ends the run with status 2 before the adapter creates a trial directory or launches the client. The diagnostic names the variable or pairing rule and omits its value. Use the same settings throughout a comparison. A fixture that supplies its own cell program cannot also use the interpreter overrides. Each host permission is independent. The kit rejects conflicting grants. Shell and Python execution give the tested client real access to its account. Keep unrelated files and credentials outside the guest.

A saved conversation opens through `--resume`. A live observer uses `attach ID`. To check whether a manager recovered without assistance, the kit sends a bounded list request to the existing Unix listener and checks the peer against the trial's process tree and response PID. An absent or busy listener yields no live evidence. Explicit error replies are ignored even when they include the expected PID and a session list. The observer never starts a manager to answer that query. The CLI's normal list command has its own integration tests.

The kit recognizes a native Python process by trial ancestry, the configured interpreter path and the initial cell-runner arguments. Use the direct [interpreter probes](../../docs/cells.md#test-the-native-runner) for executable identity, callback details and cancellation. A kit pass measures only the behavior specified by that row. Adding a capability to this adapter does not add a row to `done-rows`.

After the Codedive build, expect 29 differences from this control in a fresh shell.

```sh
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
printf '#!/bin/sh\nexit 0\n' > "$d/stub"
chmod 700 "$d/stub"
CODEDIVE_BIN="$d/stub" target/debug/parity-kit check
```

## Provider scripts

`Provider::start()` serves HTTP. `Provider::start_tls()` returns the HTTPS provider and temporary certificate owner.
Trust `paths.root_ca` only in the test client. The normal leaf covers localhost and 127.0.0.1.
`paths.serve(true)` uses the same CA with a wrong hostname. Dropping the owner removes the files.

`on(needle, parts)` queues one response. `Think` sends reasoning, `Tool` a named call and `Cell` the client's advertised tool.
A leading `Raw` owns the response including framing. Later `Raw` parts inject exact bytes into SSE.
`HoldAfterDone(name)` sends `[DONE]` and withholds the final HTTP chunk until `release(name)`, disconnect or 60 seconds.
