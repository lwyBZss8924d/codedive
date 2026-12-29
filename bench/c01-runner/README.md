# C01 paired client runner 0.1

Run the [frozen protocol](../c01-scorer/protocol.json) with Bun 1.3.14 and native PTYs. The harness uses only Bun and operating system facilities. Use Linux x86-64 for matched measurements. macOS is useful for development and replay.

The tests compile a small mock client once in a temporary directory with `cc`. They use CommonCrypto on macOS and OpenSSL development headers and `libcrypto` on Linux. The two independent synthetic runs can execute concurrently. Each still measures all 33 blocks with real PTYs and fresh processes.

```sh
bun test bench/c01-runner/runner.test.ts bench/c01-scorer/score.test.ts
bun bench/c01-runner/cli.ts --config manifest.json --out observations.json --score report.json
bun bench/c01-scorer/cli.ts observations.json
```

Use fresh output paths. The runner writes `codedive.c01-observations.v2` before the optional report. Exit 0 means scored, including a miss on the 10× target. Exit 1 means invalid observations. Exit 2 indicates an invocation, setup or I/O error. Preserve the input manifest, fixture tree, adapter sources, binaries and outputs together.

## Input

The commands in this example stand for local, instrumented launchers for the two products. Supply your own commands, medium corpus and actual source revision. Leave `functional_parity_passed` false until executable parity has been established separately.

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
    "client_args": {
      "switch": ["--daemon-socket", "{socket}", "--resume", "{state}/sessions/switch-a.jsonl"],
      "reconnect": ["--daemon-socket", "{socket}", "--resume", "{state}/sessions/reconnect.jsonl"]
    }
  },
  "codedive": { "command": ["./codedive-observer"] }
}
```

Paths are relative to the invoking directory. Commands are trusted argument arrays, executed without a shell. The runner resolves the executable before switching to the isolated project directory. Additional command arguments must make sense from that directory. Both arms support the same options.

* Prepare `project/` with a visible `src/` match and `prime/` and `codedive/` with equivalent client state under the fixture root. Use regular files and directories only. Include onboarding settings, switch transcripts, the durable reconnect job and the 100 indexed sessions. Omit generated cache and proof files. Each trial gets a fresh copy of the project and its own arm's state.
* By default the runner appends `--daemon-socket {socket}` to the client command. A scenario entry in `client_args` replaces those arguments. Outside cold start, the runner launches the same command with `daemon_args` defaulting to `["--mode","daemon","--daemon-socket","{socket}"]` and waits for its Unix socket. Both argument lists expand `{socket}` and `{state}`.
* Launchers receive `C01_SOCKET`, `C01_STATE`, `C01_SCENARIO` and, for clients, zero-based `C01_CLIENT`. The runner sets an isolated home and temporary directory, `PRIME_AGENT_CODING_AGENT_DIR`, `PI_OFFLINE=1`, `DO_NOT_TRACK=1`, a UTF-8 locale and Ghostty terminal settings. Run only offline fixtures. Arrange host allocation, network isolation and resource limits externally.
* Use the intact Prime Agent v0.10.10 package and point `bundle` at its shipped file. The runner verifies its byte count and digest before and after each trial. It freezes one public snapshot with a single `fetchedAt` timestamp at run start and copies those bytes into each isolated `models/provider-model-catalog.v1.json`. It checks the snapshot digest, file identity and change time. Both arms use elapsed monotonic milliseconds from the same origin for cache age, including across the warmup boundary.

## Required observations

The unmodified Prime CLI does not emit all the benchmark evidence. A product-specific observer must expose the following evidence from the actual clients. The harness rejects missing evidence. The [test fixture](runner.test.ts) illustrates the contract with synthetic clients and a real Unix socket.

The observer must write `catalog-use.json` in the isolated state directory before the final frame. Record `snapshot_sha256` for the exact snapshot consumed, boolean `cache_hit` and boolean `refresh_or_fallback` covering the whole trial. Verify the actual cache decision. A file's presence alone cannot establish a hit. Never substitute a hardcoded success.

Each 120×36 PTY has its own persistent screen. The runner applies cursor movement, erasure and incremental UTF-8 updates, answers the Kitty probe and matches markers against 36 trimmed rows separated by newlines. It checks synchronized output when `ESC[?2026l` closes the paint begun by `ESC[?2026h`. For plain output it waits for 2 ms of quiet. Switching to the alternate screen saves the primary grid and cursor, then restores them on return. Optional per-arm `paint`, `ready`, `prompt` and `roster` strings identify equivalent UI states.

| Scenario | Trigger and verification |
| --- | --- |
| Cold | Start the client with no daemon. It must launch one on the assigned socket. Record the first splash `▗▄▄█▀` separately. End on the attached session usage indicator `0 (0%)`. |
| TUI | After readiness, time `@` through the first actionable `src/` row. |
| Switch | Resume A with `corpus switch marker a <hex seed>`. Open the roster with Left, wait for `Inactive (`, then type `target zqmark`. Time Enter on the unique `switch target zqmark` row through `corpus switch marker b <hex seed>`. |
| Reconnect | Show `[session:reconnect]`, ordered unique `[event:...]` identifiers, one `[job:...:running]`, `[tail:reconnect]` and `ready>`. Detach on Ctrl-D with exit 0. Time a fresh attach through the same evidence and prompt. Keep the daemon and socket alive, preserve the prior event sequence and the same running job. |
| Throughput | Four ready clients share a start barrier. Each uses Left, filter, Enter for 25 distinct sessions. Client 0 gets `c01-000` through `c01-024`, continuing through client 3 and `c01-099`. The row is `session <key>`. Independently verify both `[session:<key>]` and `[tail:<key>]` for every result. End after the last verified tail. |

## Interpretation

The runner keeps all 330 rows across three warmups and 30 measured pairs. Codedive starts every odd block and Prime starts every even block, including block 4, the first measured pair. A single monotonic origin covers the run. Only throughput overlaps clients within a run. Each attempt has a 120-second watchdog including setup of the live processes. Failed trials retain diagnostics and partial counts without retries. A preflight failure has no fabricated timing.

Resource figures cover the full process lifetime including setup. The runner combines reaped child usage with live descendants at teardown. It samples aggregate RSS every 250 ms and at teardown using Linux process statistics or macOS process groups and child IDs with a `ps` fallback, retaining individual high-water marks too. Short-lived peaks between samples and workers that leave the process tree can escape observation. Keep workers owned until teardown.

The manifest records hashes of the command executables, harness and fixtures. With a launcher, retain the underlying product hashes separately. The pinned Prime release digest, source identities, allocation and parity are operator declarations. A score cannot establish their provenance or independent acceptance. The offline tests exercise both directions of the threshold and failure handling. Their timings describe mock clients only.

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
