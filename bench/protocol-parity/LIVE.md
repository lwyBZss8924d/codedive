# Prime v7 wire parity

Run the contract checks from the repository root with Bun 1.3.14.

```sh
bun bench/protocol-parity/verify.ts
bun test bench/protocol-parity/
bash crates/codedive-wire-spec/dialect.sh
```

The manifest pins Prime Agent v0.10.10 at
`f607828c5d60fb5d49470f638a214855f30857ff`, protocol 7, schema 31.
The verifier checks unique spellings in both directions against the Rattle
and AnTT tables. The test joins those tables to the existing
[Prime serde fixtures](../protocol-conformance/README.md) and checks decoding
and encoding of bare commands, command envelopes, events and refusals.
The two additional typed commands beyond the 126-name diagnostic table are
`factory_activity` and `worker_idle_passivation`. An unfamiliar error code
decodes as `Unknown`. An absent error object earns no error coverage.

For an independent audit of the release objects, supply a local Prime Git
checkout. These commands read the pinned commit regardless of checkout HEAD.

```sh
bun bench/protocol-parity/verify.ts "$PRIME_REPO"
bun bench/protocol-conformance/conformance.ts --prime-repo "$PRIME_REPO"
```

The kernel proves discriminant lookup and spelling, command admission, frame
boundaries, cursor precedence and contiguous progress. JSON parsing, payload
validation, live identity and effects remain with the host. The 128 KiB bound
including LF is a `documented_safety_fix` relative to Prime's 32 MiB bound.
Only Stage 5 checks the original proof obligations.

## Measure the binary

Use a disposable, otherwise idle Linux x86-64 container with init, a private PID
namespace, cgroup v2, loopback only, and a writable temporary directory.
Prepare the [pinned Rattle toolchain](../../README.md#build-and-test) and
offline dependencies first. Use a fresh disk-backed build directory.

```sh
set -eu
harness=workspace/harness-tooling/repo-harness-cli
"$harness" bazel build //crates/codedive-wire-spec:codedive_wire_spec //crates/codedive-cli:codedive
"$harness" bazel test --nocache_test_results //crates/codedive-wire-spec:wire_spec_test
bin="$PWD/bazel-bin/crates/codedive-cli/codedive"
sha256sum "$bin"
bun bench/protocol-parity/live-daemon-probe.ts --codedive-bin "$bin"
```

The native control runs first. The 128 command cases and 11 additional
refusal cases each get a fresh manager, worker, private directory and
loopback provider. Cases run serially
and check process cleanup before continuing. A prompt can receive an immediate
stream without touching the native control. Stopping a worker or manager
affects only that case. Each process image must match the requested binary.

The 139 measured envelopes have distinct IDs. Each exchange must have one
terminal reply. A negative case can earn only its expected error code,
with a matching request ID and command. An uncertain result must also echo
the client and command IDs inside its error payload. A successful negative
case cannot replace a missing command success. Setup exchanges are unscored.

The probe uses a missing directory, an absent import, a held session file,
overlapping recovery and shutdown reads, a prepared update and a competing
update ID, a repeated pending read, an unauthenticated model, a busy worker
and an invalid mode. Races may miss a transient state. An absent or different
refusal leaves that code missing. A disconnected or ambiguous exchange fails
the run. The controlled sweep in the tests establishes that all three counts
can be complete together. Only the binary probe supplies live evidence.

Each v7 envelope goes to the manager's Unix socket. Only a definitive
native rejection permits a second attempt for a session command
over the worker socket. A timeout, malformed frame or ambiguous reply fails
the run. The separate native control drops a split, exactly 128 KiB prompt's
reply, reconnects mid-turn and checks four readers against the saved tail.
One loopback POST must suffice. Native snapshots, deltas and errors never earn
v7 coverage.

Read the single JSON receipt on stdout, preserving the exit code.

* `offline` counts the frozen contract. `live` lists distinct observed names
  as counts and enumerates every remaining name under `MISSING`. Inbound
  credit requires a matching response ID and command with success or one of
  the two exact reference refusals, or a matching lifecycle event. An attach
  can complete with a typed `session_attached` for the requested session on
  its dedicated connection. Any supplied request ID must agree. A list success must carry sessions.
  The outbound and error counts require decoded frames from the binary.
  Missing means this run has no qualifying evidence for that name.
* `observations` reports measured requests on each socket, provider POSTs, duplicate
  POSTs, stream delivery, process exit, panic diagnostics, leaked PIDs and
  OOM kills. Check `failures` before interpreting any partial observations.
* Exit 0 means complete wire coverage and clean controls. Exit 1 means
  `MISSING` with clean controls. Exit 2 means `FAILED`, including non-starts.
  Neither nonzero result passes parity. The receipt covers this wire sweep,
  with the [other edge cases](../protocol-conformance/README.md#live-probe)
  and full behavioral acceptance checked separately.
* To verify `receipt_sha256`, remove that field and hash the remaining
  UTF-8 JSON using `JSON.stringify` in the original key order without LF.
