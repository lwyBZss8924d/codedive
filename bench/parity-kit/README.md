# Parity kit

Both Cargo adapters run the same 67 checks and measurements against a 120×36 terminal and a scripted loopback provider.
The registry in `src/checks.rs` describes the acceptance condition for each check.
`done-rows` lists the subset observed to pass on both products. A pass covers the stated scenario.
It does not certify every behavior in that feature or establish a performance result.

## Build and test

From `bench/parity-kit`, use Rust, Cargo, a C toolchain, pkg-config and OpenSSL 3 headers and CLI.
Fetch or vendor dependencies before going offline.

```sh
cargo fetch --locked
cargo test --locked --offline
cargo test --locked --offline --features codedive
```

Run one installation at a time in disposable Linux with external networking disabled, a private PID namespace,
a reaping init, writable scratch storage, PTYs, procfs, setsid, GNU date, Python 3 and GNU timeout.
Row 66 requires strace append mode and a traced loopback call.
The kit acts as a child subreaper and checks ancestry before signalling workers.
Command input and output share one deadline. The default is 60 seconds for print and five for management.
The key, update and TLS probes set explicit limits of 20, 30 and 40 seconds.
Each output stream is capped at 8 MiB. A timeout or writer holding a pipe open over 100 ms after exit fails the row, including during shutdown.

## Check a product

For Prime Agent v0.10.10 use a disposable release, prepared Python kernel environment and private scratch home.
For row 50 install the pinned archive with its offline installer in scratch and point `PI_PACKAGE_DIR` at the
installed payload. A bare unpacked executable refuses ownership before inspecting the corrupted archive.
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

`parity-kit check` alone runs all 67 rows. Unregistered IDs stop the whole selection before any trial.
Check every JSON verdict even on exit 0. Missing capabilities, absent evidence and timeouts yield `DIFFERS`.
Save each product's JSON lines in a separate private file since terminal text and paths may appear.
Use a fresh home, the same kit sources, the pinned Prime release and the same capability settings throughout a comparison.
Reconcile by numeric row ID and reject missing or duplicate receipts before changing `done-rows`.

Row 4 checks the complete answer and each word's timing. Row 33 checks all turns after resume by ID and by absolute path.
Row 54 requires gaps of at least one and five seconds for the respective Retry-After responses.
Row 57 requires an HTTP 400 and application failure, excluding signals and exit 124.

Row 6 requires the held request to disconnect within one second of Escape. The screen must mark the stop.
The next request must carry the partial answer and the following tool response must match its call ID.
Row 46 waits up to five seconds for a new manager process before sending a management command.
Reattachment must use the same worker and session. The journal must contain the answer exactly once.
Row 47 kills session workers with and without queued input. Each queued request must run once.
An interrupted prompt must stay stopped until the user retries. The check also requires a visible interruption
marker and a successful manual reopen without an automatic send after at most five restarts.

### Additional scenarios

| Rows | What the kit observes |
| --- | --- |
| 1, 2, 3 | Version and help aliases, cold input with an unresponsive manager, and Unicode typed before readiness |
| 8, 9 | Local recognition of 41 command names and five aliases, typo and literal dispatch, and insertion of a non-ignored project path at two cursor positions |
| 10, 11 | Shell output in the next turn, exclusion with `!!`, cancellation and resume, and a side conversation while the main response is held |
| 12, 24 | PNG bytes, refusal and image model fallback in print mode, plus invalid and valid multi-file patches through a cell |
| 36, 37, 38, 39 | A version 3 fixture with an unknown record, incomplete tails, traced sync and crash recovery, and two openers of one live session |
| 48 | A temporary chat without a saved transcript and release of its worker after exit |

Rows 2 and 3 start the interactive executable with no arguments. The startup check measures each prompt
before that opening creates a new journal. The file picker can insert one separator after a completed file.
Prime adds it before the existing suffix. Codedive uses the existing space when present.
Row 38 needs strace with file descriptor paths (`-y`). The crash follows a completed frame and checks
for a successful journal sync after the provider received the request. This does not simulate power loss.

For an ordinary interactive trial Codedive starts `serve` on a private socket and the provider's loopback port. The kit opens `ui --sync --catalog`,
waits for `ready>` and sends plain text and Enter. Escape stops a turn. Ctrl-D detaches the display.
The resume path forwards the complete ID or file argument. Session discovery reads v3 JSONL files.

The Codedive terminal has a model header and a separate activity bar. On a complete
120×36 chat screen the adapter presents those two fields together to the shared
single-status-row check. The decorated user line must contain the submitted prompt.
The assistant answer is compared separately against all remaining transcript lines. A different model,
a different context limit, an unrecognized footer or extra answer text fails the check.
Frame completion and the send, delay and final-answer checks are shared with Prime.
Each trial seeds a two-model catalog and shares one private folder between `CODEDIVE_HOME` and `CODEDIVE_STATE_DIR`.
The kit exercises print, live list and stop. Saved journals cannot prove liveness and relay workers do not count as sessions.

### Reading the complete registry

A verdict tests the specific scenario in `expected`. Registration does not certify every option of a command.
The following checks use synthetic data and loopback services throughout.

| Rows | Required evidence |
| --- | --- |
| 7, 13, 14 | Persist model, effort and tier across resume, compare project and user settings and change the quit key, verify header-only use of a marker from the environment |
| 30 | Run a Python child chain with default depth 2 and configured depth 3. Match each tool call and its result, the exact limit error and zero requests for the refused child. Quit, shut down, reopen the same parent with prior model history and repeat with distinct task names. |
| 32, 34, 35 | Rename and delete a held child and reject a duplicate, browse 100 saved chats beside a live turn, page through 5,000 messages with client RSS spread below 10 MiB |
| 40, 41, 42 | Fork from a middle prompt without changing the source, observe a live rename from another display and search, export and re-import a transcript and verify inert HTML data |
| 49, 50 | Recover Python state in a fresh worker after idle eviction, reject a damaged archive without losing a live response |
| 52, 53 | Execute a cell through each of nine formats and inspect usage and the next request, reject untrusted and wrong-host TLS and accept the trusted host including TLS 1.2 |
| 55, 56 | Fail over after bounded retries, switch back and cancel a retry, then in a separate chat compact on request while retaining the journal |
| 58, 59, 60 | JSON and RPC turns, ACP initialization and an A2A streaming card, a budgeted goal and failing gate, scheduled delivery and cancellation after detach |
| 61, 62 | Call a local stdio MCP peer, then check search results and an HTTP error through a test-only HTTPS endpoint |
| 63, 64, 65, 67 | Expand a skill and report a broken one, compare prompt layers and context opt-out, verify the factory switch, clean a stale manager socket while preserving work |

Row 3 sends Enter before raw mode. The Kitty encoding avoids a carriage return becoming a line feed.
Row 8 distinguishes menu entries from error echoes. Prime hides the fast shortcut on some models, so the
kit requires a local mode response there. If Prime advertises a side tool in row 11, a real call must be
rejected without the file appearing. Codedive must keep the side tool list empty.
Row 39 checks the busy display, writer identity, exact request count and both clients' turns in one journal.
Row 44 independently requires the already streamed text while the response is held.

Run these checks only in an isolated environment. Row 52 uses local protocol fixtures including an event
stream over HTTP/2 or HTTP/1.1 and the Codex HTTP fallback. Both transports pass the same check of method, path,
Content-Type and Accept. Prime Agent uses HTTP/2 by default. Set `AWS_BEDROCK_FORCE_HTTP1=1` to check it over HTTP/1.1.
The receipt names the observed transport, and a forced run over HTTP/2 fails. Row 62 accepts a single search destination on
loopback and never forwards the connection. No live accounts, successful release upgrade or production service are tested.

### Select Codedive capabilities

The Codedive adapter creates a new private settings file for each trial. Without any `CODEDIVE_KIT_` variable it does what a user does. It starts the program once in an empty home, answers the first question with yes and uses the saved permissions for every trial. If a step of this start fails or the saved permissions are incomplete, the run ends with status 2 and no verdict. Prime Agent allows the same tools without a question, so both products run with what they offer by themselves. For Python, put the matching [native extension](../../docs/cells.md#use-stock-cpython-311) as `cells-311` next to the program and `python3.11` on your `PATH`.

Any of the variables below replaces this choice. `CODEDIVE_KIT_SHELL=0` alone allows nothing. In the disposable Linux guest, use absolute paths and only the permissions you intend to test.

```sh
export CODEDIVE_BIN=/opt/example/codedive
export CODEDIVE_KIT_PYTHON=/opt/example/bin/python3.11
export CODEDIVE_KIT_LIBRARY=/opt/example/cells-311
export CODEDIVE_KIT_SHELL=1
export CODEDIVE_KIT_EDIT=1
target/debug/parity-kit check 4 15 16 19 21 23 26 33 43 44 45 46 47 57
```

For a client that supports child sessions, set `CODEDIVE_KIT_CHILDREN=1` to enable `tools.allowSubagents` in the fixture. Child sessions can make additional model requests. Set the same limits for the entire session tree. Leave this variable unset for the controls above.

Supply the two interpreter paths together as absolute UTF-8 paths. Invalid input ends the run with status 2 before the adapter creates a trial directory or launches the client. The diagnostic names the variable or pairing rule and omits its value. Use the same settings throughout a comparison. A fixture that supplies its own cell program cannot also use the interpreter overrides. Each host permission is independent. The kit rejects conflicting grants. Shell and Python execution give the tested client real access to its account. Keep unrelated files and credentials outside the guest.

A saved conversation opens through `--resume`. A live observer uses `attach ID`. To check whether a manager recovered without assistance, the kit sends a bounded list request to the existing Unix listener and checks the peer against the trial's process tree and response PID. An absent or busy listener yields no live evidence. Explicit error replies are ignored even when they include the expected PID and a session list. The observer never starts a manager to answer that query. The CLI's normal list command has its own integration tests.

The kit recognizes a native Python process by trial ancestry, the configured interpreter path and the initial cell-runner arguments. Use the direct [interpreter probes](../../docs/cells.md#test-the-native-runner) for executable identity, callback details and cancellation. A kit pass measures only the behavior specified by that row. Adding a capability to this adapter does not add a row to `done-rows`.

### Additional diagnostics

With the Codedive feature and `CODEDIVE_KIT_SHELL=1`, run `parity-kit direct` or select IDs from
`6 16 19 20 21 43 51 66` to exercise direct shell tools. These diagnostics have a separate output
field `"form":"direct tool"`. They never qualify a shared row for `done-rows`.

`parity-kit measure 1 1` runs a kernel, turn and four-client measurement. The standalone kernel uses
standard streams for Prime and the native control socket on descriptor 3 for Codedive. Readiness,
each cell and exit each have a ten-second deadline. Each cell must return the expected value and
finish successfully with its own ID. The kit emits kernel timings only after a clean exit.

After the Codedive build, expect 67 differences from this control in a fresh shell.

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
