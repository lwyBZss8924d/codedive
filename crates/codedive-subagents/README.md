# Subagent sessions

This package provides a scheduling library and a Linux process adapter. Run the
offline probe on x86-64 Linux with procfs, glibc, a reaping init, and the Rattle
checkout pinned in `MODULE.bazel`. Use a private temporary directory. The probe
runs local shell fixtures and terminates its own disposable launcher.

```sh
bazel build //crates/codedive-subagents:all
bazel test //crates/codedive-subagents:all
bazel-bin/crates/codedive-subagents/subagents_probe
```

The probe admits ten children, keeps one busy while nine answer, and prints
admission time and the held worker's resident memory. It also exercises a
failed launch, a child killed by SIGKILL, repeated collection, depth changes,
recursive spend, deletion during a command and shutdown without a live door.
It explicitly releases the surviving shell and waits for its exit. It then
polls procfs through 160 child exits and collects six batches of eight short
workers using only snapshots, checking every answer and the combined usage.
The timings describe this fixture only.

## Calling the pool

Open one `Pool` per session tree. The owner holds an exclusive lock on its
private mode-0700 directory. Use a trusted local filesystem that supports
atomic rename, file locks and directory sync. The root session has ID zero.
A caller drives the scheduler with `tick` while serving other work or with
`collect` during a bounded wait.

* `spawn` and `spawn_many` return stable IDs in input order. Each `Spec` has a
  parent ID, name and prompt. The parent must be running and its depth must
  be strictly below the persisted maximum. The default is two. Use
  `set_max_depth` for an explicit override. It affects future admissions.
* A direct tool can pass its own parent ID and a JSON array to
  `Spec::parse_many`, then pass the resulting specs to `spawn_many`. Only
  string `name` and `prompt` fields are accepted. A wire error returns the
  original text under `INVALID_JSON`. All semantic checks run before staging
  any input. Empty batches, blank prompts, missing parents and duplicate
  sibling names reject the whole request.
* Names are trimmed, case sensitive, nonempty, at most 64 characters and free
  of control characters. Queued and settled siblings still reserve names.
  `rename` and `delete` target stable IDs. Child links survive a parent rename.
  Deletion releases names after draining, removes input files and hides rows
  from `list`. Tombstones keep charges and terminal receipts for ID lookups.
* Eight slots cover the whole tree, including shells and workers stopping
  their commands. Excess work enters a FIFO. A promoted worker waits for its
  input until the admission is visible on disk. A later startup failure for
  a queued ID becomes a crash notice. An initial launch failure drains
  provisional starts and discards the proposed batch.
* `collect` fixes its selection at entry. An empty ID slice selects all visible
  children of the parent. Snapshot returns current rows. Any returns after
  the first settlement, All after the last. Timeout and interruption return
  the current rows and a reason. They leave pending work intact. The deadline
  bounds polling waits, subject to local filesystem and OS scheduling latency.
  Use `cancel` to stop a subtree and `shutdown` to stop the root.
* `account` takes cumulative direct tokens and cost in integer millionths of
  the caller's currency. Only the increase reaches each ancestor. A final
  receipt uses the same rule. Replaying a snapshot never charges twice.
  A decreasing or overflowing receipt cannot replace a valid checkpoint.
  On a crash, the last recorded usage and a terminal notice survive reopening.

## Worker contract

Call `subagents_linux::worker_entry()` before parsing application arguments.
Exit on `Ok(true)` and propagate errors. Supply `Linux::new` with an absolute
trusted worker path and fixed arguments. The worker runs in the private
directory. It must wait for its prompt on standard input through EOF before
doing any work. On success it writes decimal `tokens micros`, one LF and a
UTF-8 answer to standard output. The output limit is 1 MiB. A nonzero status,
signal, missing supervisor receipt or malformed reply settles as a crash.
The separate `shell` method accepts authorized shell scripts only. It never
interprets an ordinary agent prompt as shell code.

Each session has an immutable input file. A single atomically replaced
`tree` file holds the parent links, names, worker births, start and end times,
direct and inclusive usage and terminal notices. Reopen the same directory
to resume polling or shut down after the launcher dies. The live service
holds the original `codedive_sys::Child` handle. Stop requests identify both
the service and the worker by PID and Linux start time. The service drains
the owned process group and publishes an exit receipt. A persistent shell
that already has a worker survives the sweep. A queued shell is cancelled.
Commands deliberately detached into other process groups require separate
containment. Use an external sandbox for untrusted workloads.

## Proof scope and negative controls

`subagents_policy`, `codedive_subagents` and the test harness build with proofs
enabled. The batch invariant relates the unvisited suffix to the entire
decision list. The policy checks strict depth, full nonempty admission,
slot capacity, exact widened arithmetic and the birth and persistence gate.
The runtime supplies the validation facts and process observations. The
Linux adapter and probe link the hosted system crate and use executable
checks for process control. The proof does not establish filesystem crash
consistency or daemon, CLI and Python integration.

For negative controls, use a disposable checkout with the same toolchain.
Build `//crates/codedive-subagents:subagents_policy` unchanged first. Change
one implementation expression at a time in `src/policy.rt` and rebuild the
same target. Require a failed proof for the named function. Restore the
original source between cases. A parse or build setup error is inconclusive.

| Function | Independent mutations |
| --- | --- |
| `candidate` | Allow equal depth, ignore validity, ignore a reserved name |
| `admit` | Return true on a failed check, accept an empty batch |
| `slot` | Allow eight workers before another launch |
| `rollup` | Drop the token increment, drop the cost increment |
| `reap` | Invert persistence, ignore PID, ignore start time, accept a zero birth |
