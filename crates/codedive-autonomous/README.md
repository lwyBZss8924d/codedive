# Autonomous checks and local refinement

This package provides a session API and a standalone Linux x86-64 probe.
It uses the Goals engine for admission, settlement and interruption. Separate
goal directories keep the ordinary `/goal` intact. The host supplies the
provider and dispatches the CLI and slash commands.

## Run Row 59

Use the compiler setup in [Architecture](../../docs/ARCHITECTURE.md#toolchain-layout).

```sh
bazel test //crates/codedive-autonomous:autonomous_test
bazel build //crates/codedive-autonomous:autonomous_probe
probe=bazel-bin/crates/codedive-autonomous/autonomous_probe
"$probe"
"$probe" --autonomous --autonomous-gate 'test -f ok59'
"$probe" --autonomous --autonomous-gate 'exit 7' --autonomous-max-turns 3
```

The probe uses a fresh temporary directory and a scripted provider. On the
third turn it creates `ok59`. The second invocation prints gate exits 1, 1
and 0 and returns 0. The last invocation returns 2. With no arguments the
probe also checks ordinary Goals, restart during an answer, refinement,
undo, user opt-in, split output, timeout and STOP during a live gate.

## Host integration

Call `codedive_sys::monitor_entry()` before argument parsing. Exit immediately
on `Ok(true)` and propagate errors. Open one session per trusted private state
directory. Pass an absolute workspace path to the shell adapter.

```rust
let config = Config::parse_flags(&["--autonomous", "--autonomous-gate", "test -f ok59"])?;
let mut session = Session::open(state, config)?;
let outcome = session.run(task, base_prompt, &stop, answer,
    |cmd, time, flag| autonomous_shell::check(workspace, cmd, time, flag))?;
```

`Config::parse_flags` takes the autonomous subset of argv. Mode starts off.
Any supported flag enables it. `Session::autonomous` handles `/autonomous on`,
`/autonomous off`, `/autonomous status` and bare `/autonomous` between runs.
On and off preserve configured gates and limits. For an in-flight pause,
set the shared STOP flag and leave it set through settlement.

| Option | Default | Meaning |
| --- | ---: | --- |
| `--autonomous-max-turns` | 12 | Settled provider turns |
| `--autonomous-max-tokens` | 80000 | Input, output and separately billed children |
| `--autonomous-timeout-ms` | 1800000 | Monotonic run budget |
| `--autonomous-gate-timeout-ms` | 300000 | Per command, capped at remaining time |
| `--autonomous-gate` | none | One shell command per occurrence |

Use positive limits. Each callback receives the task, system message, turn
number, remaining budgets and optional failure feedback. The provider must
honor STOP and the remaining time during blocking calls. Return all known
usage even if interrupted. An error without a bill settles zero usage and
stops the run. The session never calls a provider in the background.

Only explicitly trusted user commands belong in gates. They run with the
caller's privileges through `/bin/sh` using a fixed PATH and closed input.
Step 6 exposes spawning through `codedive_sys::Child`. Its monitor owns the
process group and reaps it. A detached process that changes groups can
outlive the gate. The adapter drains both streams and keeps the first
4096 bytes of each with a truncation marker. A timeout reports 124 and
cancellation reports 130. Output is quoted as data in the continuation.

The first failed gate ends that attempt. The next turn starts again at
the first gate. An empty gate list runs to a limit or STOP. The host maps
`Outcome.code` to process exit status and returns 1 on errors.

| Code | Result |
| ---: | --- |
| 0 | Every configured gate passed on the same turn, with at least one gate |
| 2 | A turn, token or elapsed limit was reached, including equality |
| 3 | STOP or pause |

STOP takes priority. Limits apply before a new turn, before each command
and after gate execution. A turn that spends the last token or reaches the
turn cap is billed and ends the run without launching another process.

## Refine

Pass `/refine`, `/refine history` or `/refine undo` to `Session::refine`.
Only the first calls the planner. Its single response supplies usage and
either no edit or one `Edit` with a kind, name, optional replacement and
nonblank reason. A missing replacement deletes an existing entry.
Notes, skills and child descriptions have distinct names within each kind.
They are session-local text. No executable files are installed or modified.

At an automatic checkpoint call `Session::auto_refine` with the original
setting source. Only `Some(Setting::User(true))` admits a request. Never
relabel merged project settings as user preferences.

For each new prompt, call `session.system_message(original_base)`. The
active entries are quoted in stable order. Undo restores the previous
value or removes a new entry. History retains the prior and new content,
reason and inverse target. Each undo adds a revision and consumes the last
outstanding change. Keep history private even after undo.

The refinement Goal lock protects `refine/revisions.json`. A commit writes
a 0600 sibling, syncs it, renames it and syncs the directory. Reopen after
a directory sync error. Replay checks every prior snapshot and inverse.
The 4 MiB history limit reserves space for outstanding undos. Names, reasons
and content are limited to 128, 4096 and 65536 UTF-8 bytes respectively.

## Verification boundary

`autonomous_policy` checks the exit-code fold, stop and budget decisions,
decreasing turn allowance, opt-in predicate, edit admission and the exact
forward and inverse audit values. The session library and its tests use
proved targets. Filesystem durability, truthful provider usage, bounded
provider I/O and OS process behavior remain host obligations. The shell
adapter and probe reach the Linux system boundary and use unproved targets.
