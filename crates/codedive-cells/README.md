# Background cells and variable snapshots

Drive `Supervisor` from a single worker event loop with monotonic millisecond
timestamps. Keep one private directory per session under a trusted parent.
Only one supervisor may own it. Drop a failed writer and reopen the directory
to reconcile an uncertain commit.

1. Call `start(now, seconds)` at the request write. Zero selects 60 seconds.
   Overrides stop at 180. Keep the returned cell ID through all worker events.
   Call `promote_due` at the deadline or drive `tick` on a timer. The detached
   ID stays live alongside the next foreground cell.
2. Call `finish` with the ID, completion time, success flag, output and
   variable changes. A detached completion publishes a notice with a bounded,
   escaped output tail. A fresh session reports orphaned background work
   as interrupted. It never runs it again.
3. Route `stop_cell` to the requested detached ID. Send the interrupt through
   the callback. A settled cell leaves its namespace intact. After 1,000 ms,
   `tick` requests a kernel restart if that ID is still live. Return success
   only after retiring the old worker. Before sending the restart, the
   supervisor syncs a ledger with no selected snapshot, no live background
   IDs and one `restart_unconfirmed` loss notice per active cell. Reopening
   replays those notices if confirmation never reached disk. Success replaces
   them with `restarted` notices carrying the same IDs. Return an error only
   when the worker is known to be intact so the old ledger can be restored.
4. Feed `pending()` to the session writer. Use the notice ID and session as
   the durable deduplication key and call `ack` after acceptance. Reopening
   retries unacknowledged notices. A sink that commits before the ack must
   deduplicate the retry. `Notice::message` emits a user-role message.

## Persistence

The Python adapter owns serialization, execution and process control. Supply
each changed variable as opaque dill bytes, an unserializable name or a
deletion. Never deserialize bytes from an untrusted directory. The supervisor
does no Python evaluation. Its saved payload uses the Prime v0.10.10 V2 magic,
then repeated little-endian u32 name length, UTF-8 name, little-endian u64
blob length and blob. `decode_snapshot` checks framing before copying.

A new successful result or variable change resets the 1,500 ms quiet period.
Call `tick` when due. Saving waits for idle. When the owner pipe closes or
the session stops, quiesce the worker and call `session_ended` immediately.
This final flush requires a surviving worker with the latest settled changes.

Each blob may use 16 MiB. The complete payload may use 256 MiB including
headers. Skipped variables are named and smaller subsequent values still
qualify. The synced ledger selects one of two atomically replaced payloads.
The inactive slot may retain an older snapshot. The checksum detects
accidental damage. Missing, oversized, malformed or damaged payloads yield
one warning and an empty namespace. An unreadable ledger fails closed.

## Checks

    bazel test //crates/codedive-cells:cells_test
    bazel run //crates/codedive-cells:cells_probe
    bazel run //crates/codedive-cells:cells_probe -- quota

The default probe uses a logical clock and controlled worker callbacks.
The quota probe writes and restores a full-size fixture. For process tests
run the executable with one operation and a private state directory.

* `hold DIR` publishes one completion, prints `ready` and waits for EOF.
  Kill that process and run `drain DIR` twice. The second output is empty.
* `owner DIR` reads one V2 fixture with a little-endian u64 byte count,
  prints `ready` after settlement and saves on stdin EOF. Kill the pipe
  writer before debounce and compare the selected payload with the fixture.

The total policy proves deadline selection, promotion, interrupt and restart
decisions, loss disclosure, snapshot timing and byte admission. Mutation
controls change each bound or comparison, remove the live-ID, foreground
or idle condition, substitute stop outcomes, invert disclosure, remove the
EOF bypass and undercharge framing. Filesystem durability and worker behavior
are exercised separately at runtime.
