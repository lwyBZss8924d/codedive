# Door schedules

`//crates/codedive-schedule:codedive_schedule` supplies the command handlers,
persistent timer and session handoff. The CLI and daemon link this library at
integration time. The separate `schedule_probe` executable exercises the same
handlers and prints one JSON delivery per line in place of a session inbox.

## Commands

Pass arguments starting with `schedule` to `Door::cli(args, now_ms)`.
Examples for the integrated CLI follow.

```sh
codedive schedule add worker 2030-01-02T03:04:05Z -- review pending changes
codedive schedule list
codedive schedule list --json
codedive schedule cancel s1
```

Use the ID returned by add. One-shots require a future calendar timestamp,
optionally prefixed with `at `. Date, time through seconds, and `Z` or a numeric
offset such as `+05:30` are mandatory. Relative text like `in 5s` is rejected.
Times are Unix milliseconds through the end of UTC year 9999. Fractions round
up to the next millisecond. Leap seconds are outside this clock's range.

Pass the active session and the complete input line to `Door::slash`.
`/heartbeat every 10s tick60` sets or replaces the user's repeating prompt.
Intervals are whole seconds, minutes or hours (`s`, `m`, `h`) with a ten-second
minimum. `/heartbeat` shows session status and `/heartbeats` lists all timers.
`/heartbeat off`, `cancel`, `stop` and `clear` clear the user's heartbeat.
Explicit session stop calls `Door::stop(session)` to remove every outstanding
job for that session, including pending retries. Closing the UI leaves jobs active.

`tool_definitions()` returns the five schemas. Pass a trusted session ID and
JSON arguments to `Door::tool`. The model can manage only its own jobs within
that session and has a separate heartbeat.

| Function | Arguments |
| --- | --- |
| `schedule.add` | `time` and `prompt` |
| `schedule.list` | Empty object |
| `schedule.cancel` | `id` |
| `heartbeat.set` | `interval` and `prompt` |
| `heartbeat.clear` | Empty object |

## Delivery and recovery

Call `Door::open` with a dedicated 0700 directory under a trusted parent on a
local filesystem supporting directory locks, atomic rename and directory sync.
Each operation locks the directory and reloads `schedules.v1.json` (0600).
A writer syncs the private sibling `.schedules.v1.pending`, renames it and syncs
the directory. Recovery discards that reserved sibling. A malformed snapshot
fails closed. The snapshot limit is 8 MiB. Admission reserves 20 bytes for
generation growth and 40 per job for deadlines, epochs and pending flags.
If an older full snapshot outgrows that limit during delivery, the writer
uses version 2 rows in the same file, omitting repeated field names. Older
readers cannot load these rows. Writes return to version 1 when it fits.
Listing shows outstanding jobs in deadline order. Cancellation and completion
remove jobs without reusing IDs.

Run `Door::serve(shutdown, enqueue)` on the door timer thread without waiting for
a UI. For each job the callback must wake its session and durably enqueue the
prompt using `Job::firing_id()` as an idempotency key. Acknowledge only after
the inbox commits. Keep this operation short and do not reenter the scheduler
or wait for model execution while holding the lock.

The scheduler persists the firing epoch before handoff. A crash between inbox
commit and acknowledgement can repeat the handoff with the same ID. Exactly-once
turn execution across that gap requires the receiving inbox to deduplicate it.
A failed enqueue stays pending while other sessions can proceed. The live loop
polls every 200 ms and waits one second after an enqueue error. Storage errors
return to the supervisor. A missed heartbeat runs once, then waits a full
interval from acceptance. There is no backlog of intervals after sleep.

## Verification

```sh
bazel build //crates/codedive-schedule:schedule_policy
bazel test //crates/codedive-schedule:schedule_test
bazel build //crates/codedive-schedule:schedule_probe
probe=bazel-bin/crates/codedive-schedule/schedule_probe
state=$(mktemp -d)
"$probe" "$state" slash worker '/heartbeat every 10s tick60'
"$probe" "$state" serve
```

A second shell can invoke `"$probe" "$state" stop worker` with the same paths.
The AnTT policy covers the minimum interval, due and suppression conditions,
and a single future advance even at integer boundaries. Disk operations,
timing, callback behaviour and crash recovery have separate executable tests.
