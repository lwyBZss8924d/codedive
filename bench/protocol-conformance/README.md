# C01 protocol conformance

This suite compares Prime Agent v0.10.10 (protocol 7, schema 31) with a running
Codedive session. It has two independent results. The offline result covers
wire examples. The live receipt records what the selected binary actually did.

## Offline checks

Use Bun 1.3.14 on Darwin or Linux. No install, network, daemon, or second
checkout is required.

```sh
bun test bench/protocol-conformance
bun bench/protocol-conformance/conformance.ts
```

An optional read-only audit uses Git objects from a local Prime checkout.
It requires the release tag to resolve to
`f607828c5d60fb5d49470f638a214855f30857ff`. It compares the typed variants,
field layouts, command names, diagnostic table, planes, admission lists,
protocol identity and reference frame limit. The checkout can stay on any branch.

```sh
bun bench/protocol-conformance/conformance.ts --prime-repo "$PRIME_REPO"
```

### Reference evidence

* `shapes.json` freezes the output of `reference()` in `prime.ts`. The typed
  declarations are in `crates/pa-types/src/daemon`. The server parser,
  update gate and line reader are in `crates/pa-daemon/src`.
* `fixtures.json` contains synthetic wire objects serialized by the pinned
  `pa-types` crate. The ordering matches the Phase 1 command, event and error
  tables. The test pins their combined name digest and both data digests.
  No other benchmark directory is needed.
* To reproduce the reference comparison, deserialize each command both bare
  and in a v7 command envelope through `DaemonCommandWire`. Deserialize each
  event and each failure response through `DaemonOutbound`. Use
  `serde_json::from_value` followed by `serde_json::to_value` for both types.
  Compare JSON values, preserving array order. For the fallback case, put
  `future_code` in the final error's `errorInfo.code` before deserializing.
  The output must have only `{"code":"unknown"}` in that field.
* The Bun comparison checks wire to typed value and typed value to wire
  separately for 128 commands in both forms, 20 events and 11 errors.
  `factory_activity` and `worker_idle_passivation` are typed even though
  malformed instances get the unknown-command diagnostic.
  The validator covers the envelope, variant fields and selected nested
  records. Opaque JSON, message bodies and application semantics remain
  outside this fixture comparison.
* JSONL lengths count the LF. Codedive requires it within 131,072 bytes.
  Prime permits 33,554,432 bytes. This bound is the `documented_safety_fix`.
  EOF handling is compared separately. A missing final LF can change
  whether a complete command is dispatched.

## Live probe

Use a disposable Linux x86-64 container with a private PID namespace, cgroup
v2 memory accounting, Bun and a Stage 5 build of the CLI. See the
[build instructions](../../README.md#build-and-test). Give the probe a writable
temporary directory. The binary and checkout can be mounted read-only.
For example, with Bun in the image and an absolute binary path on the host,

```sh
docker run --rm --platform linux/amd64 --init --network none --cpus 2 --memory 4096m \
  -v "$PWD/bench/protocol-conformance:/suite:ro" -v "$CODEDIVE_BIN:/bin/codedive:ro" \
  --entrypoint bun "$IMAGE" /suite/live-daemon-probe.ts --codedive-bin /bin/codedive
```

Inside an equivalent container, run the following from the checkout root.

```sh
bun bench/protocol-conformance/live-daemon-probe.ts --codedive-bin "$CODEDIVE_BIN"
```

The probe starts a private manager and a scripted loopback HTTP provider.
It opens a worker through the management socket and keeps four observers
attached to its session socket. The first writer loses its reply and rejoins
during a paused stream. A second turn races two cancellations after a visible
delta. Each observer must see the same contiguous stream up to the final
snapshot's saved completion sequence. The rejoined client must receive the
exact suffix after its snapshot. The probe checks both process identities,
POST contents and counts, descriptor recovery, manager exit, panic diagnostics,
output pipe EOF within 100 ms of exit, surviving PIDs and `oom_kill`.
Run it alone because the PID comparison covers the container.

The probe checks native malformed requests and stale recovery selection
separately from v7 envelopes and replay. Rejecting an unknown command or
field cannot demonstrate a generation fence. The live command sample covers
`list`, `factory_activity`, `worker_idle_passivation` and three `attach`
cursors. The full counts in `wire_coverage` belong to the offline codec.

Stdout is one JSON receipt. To verify `receipt_sha256`, remove that field,
serialize the remaining object in its emitted key order using
`JSON.stringify`, and hash the UTF-8 bytes with SHA-256 without a trailing
newline. Process identifiers, paths and timings are excluded. Exit 1 and
`protocol_parity_passed=false` indicate a failed observation or an
unclassified difference. Inspect both arrays even when all native stream
checks pass. The suite makes no claim of release or full behavioral parity.
