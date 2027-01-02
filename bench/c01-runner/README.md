# C01 paired client runner 0.1

Run the [measurement protocol](../c01-scorer/protocol.json) with Bun 1.3.14 and native PTYs. Register each series before block 1. Freeze the targets in `C01-METRICS-FREEZE-V5` before any scored candidate trial. The harness uses only Bun and operating system facilities. Use Linux x86-64 for matched measurements. macOS is useful for development and replay.

The tests compile a small mock client once in a temporary directory with `cc`. They use CommonCrypto on macOS and OpenSSL development headers and `libcrypto` on Linux. Tests run sequentially, including two full 33-block comparisons with real PTYs and fresh processes. Only these comparisons inject latency. The slower mock Prime waits 160 ms for cold start and 16 ms for warm actions. The slower mock Codedive waits 4 ms. Throughput divides that delay across 25 selections per client.

Each score-withholding test runs one faulty trial and substitutes it into a copy of a complete control run. Running just these tests builds one shared control with zero added latency.

```sh
bun test bench/c01-runner/runner.test.ts bench/c01-scorer/score.test.ts
bun bench/c01-runner/cli.ts --config manifest.json --out observations.json --score report.json
bun bench/c01-scorer/cli.ts observations.json
```

Use fresh output paths. The runner writes `codedive.c01-observations.v3` before the optional report. Exit 0 means scoring completed, even when the target is unfrozen or the score misses it. The 10.0× version 1 reference is informational. Exit 1 means invalid observations. If trial directory allocation or process cleanup fails, the runner saves the completed prefix, the failure and remaining `not_run` rows. Exit 2 indicates an invocation, initial configuration or I/O error. Preserve the input manifest, fixture tree, adapter sources, binaries and outputs together.

## Exercise the native client

Run the Codedive arm once per scenario before starting a paired series.
Use a disposable Linux x86-64 PID namespace with an init process, a writable
private temporary directory, network access limited to loopback, PTYs,
procfs and the process and Unix socket visibility described below.
The smoke process must be a direct child of init. Run the following as a
single command, with the executable, the intact release catalog and the
source tree ID used to build the executable.

```sh
bun --no-env-file bench/c01-runner/codedive-smoke.ts "$bin" "$bundle" "$tree_id"
```

The check opens the terminal with `--sync --catalog`, starts the session
manager with `--socket {socket} serve {state}` on warm trials and uses a
private configuration with a loopback endpoint. No inference is required.
The disposable profile permits shell jobs. Only reconnect invokes one.
It starts `!sleep 777` and verifies the original process identity after
reattachment. Check each JSON row and the process exit status. This small
corpus tests the adapter. The 33-block comparison still requires matched
medium corpora, both verified packages and functional parity.

## Input

The commands in this example stand for local, instrumented launchers for the two products. Supply your own commands, medium corpus and actual source revision. Leave `functional_parity_passed` false until executable parity has been established separately.

The current runner supplies diagnostic observations. It does not yet collect the [five Pillar 1 receipts and renderer measurements](../c01-scorer/README.md#input). Its cold usage marker and reconnect transcript checks alone cannot establish scripted editor acceptance or zero duplicate provider POSTs. Its reports therefore withhold a frozen pass.

```json
{
  "environment_id": "matched-linux-01",
  "seed": 42,
  "fixtures": "medium",
  "bundle": "prime-package/models.bundled.json",
  "prime_release_sha256": "e9296ca88b4a452d2557b43121d9ef13854ea879cf64cb4bd2a92adc73c2a8e2",
  "codedive_source_sha": "0000000000000000000000000000000000000000",
  "functional_parity_passed": false,
  "prime": {
    "command": ["./prime-observer"],
    "roster": "navigate",
    "clear": "\u0015",
    "jobCommand": "!sleep 777",
    "jobProcess": "sleep",
    "client_args": {
      "switch": ["--daemon-socket", "{socket}", "--resume", "{state}/sessions/switch-a.jsonl"],
      "reconnect": ["--daemon-socket", "{socket}", "--resume", "{state}/sessions/reconnect.jsonl"]
    }
  },
  "codedive": {
    "command": ["./codedive"],
    "ready": "0 (0%)",
    "switchReady": "ready>",
    "paint": "Codedive",
    "prompt": "ready>",
    "roster": "Sessions",
    "clear": "\u0015",
    "jobCommand": "!sleep 777",
    "jobProcess": "sleep",
    "daemon_args": ["--socket", "{socket}", "serve", "{state}", "--offline", "--thinking", "medium"],
    "client_args": {
      "cold": ["--socket", "{socket}", "ui", "{state}", "--sync", "--catalog"],
      "tui": ["--socket", "{socket}", "ui", "{state}", "--sync", "--catalog"],
      "switch": ["--socket", "{socket}", "ui", "{state}", "--sync", "--catalog", "--resume", "{state}/sessions/switch-a.jsonl"],
      "reconnect": ["--socket", "{socket}", "ui", "{state}", "--sync", "--catalog", "--resume", "{state}/sessions/reconnect.jsonl"],
      "throughput": ["--socket", "{socket}", "ui", "{state}", "--sync", "--catalog"]
    }
  }
}
```

Paths are relative to the invoking directory. Commands are trusted argument arrays, executed without a shell. The runner resolves the executable before switching to the isolated project directory. Additional command arguments must make sense from that directory. Both arms support the same options.

* To preserve absolute project paths in saved v3 headers, set the optional `trial_parent` to the same dedicated directory for both arms. Create it first with mode 0700. Use its absolute canonical path, with no trailing slash or symlinks. Before freezing both state trees, give every corresponding session the same `cwd` of `<trial_parent>/trial/project`. Keep all fixtures outside this directory. The runner creates `trial` exclusively for each trial. A pre-existing trial blocks the run. Each arm receives fresh copies, and the runner never edits a session header. Omitting the setting retains random temporary paths.
* Configure `switchReady` for clients that preview saved history before their worker is attached. The runner waits for the starting tail and this live marker in one complete frame. It still measures from Enter on the filtered destination.
* Prepare `project/` with a visible `src/` match and `prime/` and `codedive/` with equivalent client state under the fixture root. Use regular files and directories only. Include onboarding settings, switch transcripts, the durable reconnect job and the 100 indexed sessions. Omit generated cache and proof files. Each trial gets a fresh copy of the project and its own arm's state.
* By default the runner appends `--daemon-socket {socket}` to the client command. A scenario entry in `client_args` replaces those arguments. Outside cold start, the runner launches the same command with `daemon_args` defaulting to `["--mode","daemon","--daemon-socket","{socket}"]` and waits for its Unix socket. Both argument lists expand `{socket}` and `{state}`.
* If the socket pathname would exceed 103 bytes on macOS or 107 on Linux, the runner creates a private directory under `/tmp` for that socket alone. The trial keeps its original home, state and project paths. Cleanup checks the identity of each directory before removing it.
* Use `exec` in client launchers so each PTY process owns its socket. Both ends of a live Unix connection must still permit reads and writes. For a prestarted daemon the server socket must belong to that daemon or a live descendant. Linux requires access to the trial processes' socket descriptors and peer and shutdown information via `NETLINK_SOCK_DIAG`. macOS uses socket handles and state flags from libproc. Missing peer or shutdown evidence invalidates the connection.
* Launchers receive `C01_SOCKET`, `C01_STATE`, `C01_SCENARIO` and, for clients, zero-based `C01_CLIENT`. The runner sets an isolated home and temporary directory, `PRIME_AGENT_CODING_AGENT_DIR`, `PI_OFFLINE=1`, `DO_NOT_TRACK=1`, a UTF-8 locale and Ghostty terminal settings. Run only offline fixtures. Arrange host allocation, network isolation and resource limits externally.
* The observer inherits the runner's `PATH` unless the client supplies `path`. Include the utilities used by the observer and daemon job in that search path. A launcher that sets its own `PATH` must preserve those entries.
* Use the intact Prime Agent v0.10.10 package and point `bundle` at its shipped file. The runner verifies its byte count and digest before and after each trial. Each block gets one new public snapshot, copied byte for byte into all ten isolated `models/provider-model-catalog.v1.json` files. Check the snapshot digest, file identity and change time. Block timestamps cannot decrease. Actual wall time minus `fetchedAt` must stay in [0, 3,600,000) ms at both boundaries and cannot decrease within a block and arm.

Prime retains filter text across searches and can hide the inactive heading. The example waits for its footer and sends Ctrl+U before each query. Clients that reset the filter can omit `clear` and use the default `Inactive (` heading. Prime's corpus generator can repeat a switch marker turn. In a copy of the fixture, replace earlier repetitions with neutral text so only the final A or B marker remains. Preserve event identities and ordering.

## Required observations

The unmodified Prime CLI does not emit all the benchmark evidence. A product-specific observer must expose the following evidence from the actual clients. The harness rejects missing evidence. The [test fixture](runner.test.ts) illustrates the contract with synthetic clients and a real Unix socket.

The observer must write `catalog-use.json` in the isolated state directory before the final frame. Record `snapshot_sha256` for the exact snapshot consumed, boolean `cache_hit` and boolean `refresh_or_fallback` covering the whole trial. Verify the actual cache decision. A file's presence alone cannot establish a hit. Never substitute a hardcoded success.

Each 120×36 PTY has its own persistent screen. The runner applies cursor movement, erasure and incremental UTF-8 updates, answers the Kitty probe and matches markers against 36 trimmed rows separated by newlines. It checks synchronized output when `ESC[?2026l` closes the paint begun by `ESC[?2026h`. For plain output it waits for 2 ms of quiet. Switching to the alternate screen saves the primary grid and cursor, then restores them on return. Optional per-arm `paint`, `ready`, `prompt` and `roster` strings identify equivalent UI states.

| Scenario | Trigger and verification |
| --- | --- |
| Cold | Start the client with no daemon. Record the first splash `▗▄▄█▀` separately. End on the attached session usage indicator `0 (0%)` and verify a live client connection to a daemon on the assigned socket. |
| TUI | After readiness, time `@` until `src/` gains the selection indicator or first appears alongside a newly selected entry in the same uninterrupted block of nonempty rows. Edits to an existing prompt row and echoes of the typed `@` cannot qualify a bare path. A separate picker row can use the same arrow as the prompt. |
| Switch | Resume A with `corpus switch marker a <hex seed>`. Open the roster with Left, wait for `Inactive (`, then type `target zqmark`. Time Enter on the unique `switch target zqmark` row through `corpus switch marker b <hex seed>`. |
| Reconnect | Show `[session:reconnect]`, ordered unique `[event:...]` identifiers, `[tail:reconnect]` and a ready prompt. Detach on Ctrl-D with exit 0. Time a fresh attach through the same evidence and prompt. Verify the same live job under the daemon before detach, while detached and after reattachment. |
| Throughput | Four attached clients share a start barrier. Each uses Left, filter, Enter for 25 distinct sessions. Client 0 gets `c01-000` through `c01-024`, continuing through client 3 and `c01-099`. The row is `session <key>`. Independently verify both `[session:<key>]` and `[tail:<key>]` for every result. End after the last verified tail. |

Use the default launch arguments for throughput. The runner verifies live connections at initial chat readiness. Prime Agent v0.10.10 can replace the chat connection on the first Left, so switch and throughput record the roster connections after filtering, immediately before the first Enter. Each later check retains only pairs of client endpoint, server endpoint and server process ID that survived every check since then. At least one pair must remain for each client, regardless of descriptor order.

TUI tracks the same connection from readiness through completion. Switch checks the roster connection after the verified tail. Throughput checks all four clients at the barrier, each client at completions 1, 13 and 25, and all four at the shared endpoint. Clients cannot share a client or server endpoint. Reconnect deliberately exits one client and verifies the fresh client's own connection to the same daemon. On macOS the kernel can reuse handles after detach, so the runner checks for release before launching the new client.

For a client that displays a real job PID, use `[job:<pid>:running]`. For Prime, supply both `jobCommand` and `jobProcess` as above. The runner types the command and Enter before detach, finds a single new daemon descendant with that executable name and checks its PID and process start time. This works when the fresh client omits job status. A saved job label alone is insufficient. Process checks run outside the measured attach interval.

Cold, TUI and switch views can display one matching `[session:<key>]` and `[tail:<key>]` pair for the active session. Throughput accepts an initial pair before the start barrier, but a preloaded `c01-NNN` target fails the trial. After the barrier only the requested target can become the next active session.

The runner tracks writes to individual terminal cells, including erasures and cursor-addressed updates. Once part of a marker changes, the runner preserves its value before an overwrite or an insertion splits it, even if the client restores the original text before the paint closes. A header, footer or transcript scroll can redraw the current pair when the rendered screen changes. Rewriting markers on an identical screen, emitting a second copy or showing a foreign key fails verification. At an action boundary an unfinished paint that touches an old or new marker also fails. All four throughput clients remain subject to these checks after their own 25th completion.

After reconnect readiness, the runner checks each queued transcript for missing or duplicate event IDs and changes in event order. The fresh client must still show the same event sequence, job, session tail and prompt after pending output drains.

## Interpretation

The runner keeps all 330 rows across three warmups and 30 measured pairs. Codedive starts every odd block and Prime starts every even block, including block 4, the first measured pair. A single monotonic origin covers the run. Only throughput overlaps clients within a run. Each attempt has a 120-second watchdog including setup of the live processes. Failed trials retain diagnostics and partial counts without retries. A preflight failure has no fabricated timing.

Resource figures include setup. Linux uses process statistics and macOS uses libproc. The runner samples aggregate RSS and each process's own CPU time every 100 ms, retaining descendants by PID and start time across launcher exits. It reports the larger of two CPU estimates. One sums sampled self time. The other combines the roots' final resource usage, which can include reaped children, with samples from workers still alive after the roots exit. Short-lived workers and brief RSS peaks can escape sampling.

Keep workers within the trial's process groups and private working directories. On success and failure the runner scans for detached workers in the trial directory, stops the process tree and rescans before starting another trial. The cleanup loop has a five-second deadline. A cleanup failure stops the series.

The manifest records hashes of the command executables, harness and fixtures. With a launcher, retain the underlying product hashes separately. The pinned Prime release digest, source identities, allocation and parity are operator declarations. A score cannot establish their provenance or independent acceptance. The offline tests exercise both sides of the version 1 reference and failure handling. Their timings describe mock clients only.

## Test data license

The offline test embeds the public `models.bundled.json` from Prime Agent v0.10.10 as Brotli-compressed Base64. The runner verifies the original bytes against the frozen digest. The package carries the following notice.

The MIT License (MIT)

Copyright (c) 2025-2026 Prime Intellect Ltd.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

This software is a port of the Prime Agent TypeScript product, originally
Copyright (c) 2025 Mario Zechner, used under the MIT License.
