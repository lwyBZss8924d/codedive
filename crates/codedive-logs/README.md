# Local logs and health checks

The door, session and command hosts share `codedive_logs`. Pass the existing
private state directory and the same per-file byte limit to every writer.
Use UTC milliseconds since the Unix epoch. Opening the handle writes nothing.

```rust
let mut logs = Logs::new(state_dir, DEFAULT_CAP)?;
logs.protect(marker);
logs.record(now, Event::DoorStarted, std::process::id(), &[])?;
logs.record(now, Event::ProviderErrorCode, pid, &[("code", "429")])?;
let report = logs.run(&["incident", "--since", "15m", "--json"], now, &Local)?;
```

Call `record` at lifecycle boundaries. A supervisor that observes an exit can
record `DoorDied` or `SessionDied` with the exit time. Use `TurnStarted` with
an empty field list. The only optional field retained is a numeric HTTP code
from 100 through 599 on `ProviderErrorCode`. No prompt, transcript, provider
body, arbitrary string or lease token is serialized. A second check rejects
credential patterns and registered markers in the outgoing line.

## Storage

The private `logs` directory has mode 0700. Each 0600 JSONL stream
(`door.jsonl`, `session.jsonl`) has one same-size archive with suffix `.1`.
A common file lock serializes rotation and writes. The limit includes the
newline. A record larger than the limit fails before rotation. The default
is 1 MiB per file, with a 16 MiB maximum. Existing oversized files and
unexpected links cause errors. Choose one limit before the first write.

## Command interface

Pass words without the executable name to `Logs::run`. Every form accepts
`--json`. The embedding CLI or slash-command dispatcher prints the return value.

* `/logs` lists the canonical directory and each file's current byte count.
* `status` reports the door and individual socket and lease observations.
  A stale socket means the door is gone. PID zero denotes missing PID data.
* `doctor` lists stale and indeterminate resources. Only `doctor --fix`
  removes confirmed stale entries. A death inferred during repair carries
  `observed: true` and the detection time. A repair ending in
  `_audit_failed` succeeded but could not write all the corresponding records.
* `incident [--since TIME] [--until TIME]` reads a bounded snapshot, counts
  malformed lines, orders valid events by time and reports deaths, door
  restarts following observed deaths, and reclamations. The default is the
  last 24 hours. Both endpoints are inclusive. Use ISO dates, timestamps
  with up to three fractional digits, or today's `HH:MM`. A missing zone
  means UTC. The start also accepts elapsed windows like `30s`, `15m`,
  `2h` and `1d` relative to now.
* `telemetry`, `telemetry status` and `telemetry off` report off. There is
  no usage collector, upload path or enable switch.

## Repair assumptions

Use a trusted private root shared by cooperating processes in the same PID
and mount namespaces. The Linux probe checks listening Unix sockets and
process start ticks. An unconfirmed socket needs a refused connection before
cleanup. The host may inject a `LivenessProbe`. Return an error on uncertainty.
No chat request is sent and no service is started.

The scanner recognizes `door.sock` and `daemon.sock` with optional sibling
PID files, digest-named chat, control and worker sockets, and version 1
`session-leases/<digest>.lock/owner.json` directories. It checks ownership
again under the existing socket owner lock or the lease guard. It preserves
unknown entries and never opens the transcript named by a lease.

## Verification

Run `bazel build //crates/codedive-logs:log_policy //crates/codedive-logs:codedive_logs`
and `bazel test //crates/codedive-logs:logs_test` with the pinned toolchain.
The total policy contracts cover the append bound and rotation decision,
the reclaim predicate, field admission and telemetry. Tests exercise the
host assumptions, including probes, locking, rotation and file identity.
The policy proof takes liveness and sensitivity classifications as inputs.
