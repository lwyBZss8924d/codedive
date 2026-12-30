# Background jobs and persistent shells

Each saved session gets a private directory. A named job runs one Bash
script. The client can exit, reopen the directory and inspect the same
job without rerunning the script. An ordinary session shutdown stops and
waits for ephemeral jobs. A persistent job runs until completion or
explicit cancellation.

## Run the Linux probe

Use the pinned Rattle toolchain and the Linux x86-64 environment described in
the repository README. The probe uses procfs, glibc, Bash, util-linux
`/usr/bin/setsid` and an init process that reaps orphans.

```sh
bazel test //crates/codedive-jobs:jobs_test
bazel build //crates/codedive-jobs:jobs_probe
probe=$(realpath bazel-bin/crates/codedive-jobs/jobs_probe)
"$probe" check
```

The check starts separate client processes, releases two waiting scripts
together and verifies exit codes, binary output, inbox replay and acknowledgement.
It also checks a TERM-ignoring process group, a persistent job across
shutdown, a stale birth identity and an explicit kill.

Each command below starts a new client. Use an empty directory for this
example so the job IDs start at 1.

```sh
state=$(mktemp -d)
"$probe" "$state" run build 'printf built'
"$probe" "$state" persistent server 'echo started; sleep 120'
"$probe" "$state" list
"$probe" "$state" shutdown
"$probe" "$state" attach server
"$probe" "$state" output 2
"$probe" "$state" kill 2
sleep 2
"$probe" "$state" inbox
"$probe" "$state" inbox
```

The first inbox read prints the oldest ready batch and acknowledges it
after flushing stdout. Later reads return subsequent batches or no output.
Job records and output remain available after acknowledgement.

## Embed the manager

Call `jobs_shell::worker_entry()` first in the executable and return
immediately on `Ok(true)`. Propagate errors. Supply an absolute working
directory and a trusted, private session path to `Ledger::open`. The same
executable must be available through procfs. Authorize scripts and
directories before calling `run_in_background`. Commands run as the caller
with a fixed PATH. Use an external sandbox for untrusted code.

* `run_in_background` returns a stable ID and reserves the name while
  running. The per-job worker starts Bash with waiting stdin. The launcher
  releases it only after publishing the shell and worker identities.
  On uncertain publication, reconcile by name and ID before retrying.
* Use `Ledger::list`, `get` and `output` for saved jobs. Output combines
  stdout and stderr in drain order. The probe reads the last 65,536 bytes.
  Budget disk space for the full output. The ledger holds up to 16 MiB,
  reserves room for terminal fields and accepts scripts up to 16 KiB.
* `attach` recovers a running persistent handle by name. It verifies the
  shell and worker against Linux PID and start time in clock ticks from
  field 22 of procfs stat. Missing, zombie or mismatched processes cannot
  authorize an attachment. The handle gives access to the existing
  command and output. It has no interactive terminal.
* `kill` checks the current identity before recording a stop. The worker
  checks it again against its original child and requests cancellation
  through the owned `codedive_sys` monitor channel. The monitor retains
  control of the process group through escalation and reaping.
  `shutdown` waits for ephemeral jobs and leaves persistent jobs alone.
  Stop admitting work before shutting down a session.
* Poll `Ledger::agent_inbox` from the host timer. Each batch starts at
  the first unread completion at time T and includes exits in
  `[T, T + 1000 ms)`. Later arrivals cannot extend that window. At the
  deadline, deliver the complete batch and call `acknowledge` after the
  receiver commits it. Deduplicate by session and job ID if the receiver
  can crash before acknowledging. Use one inbox consumer per session.

The directory lock serializes snapshot replacement. Each update syncs
the staged file, renames it and syncs the directory. Running workers
watch the published inode between changes. Terminal records store exit
status or negative signal. If supervision is lost, listing records
`-256` for the unknown outcome. A client or session manager can restart.
Machine reboot, detached descendants outside the owned process group
and destruction of the private state directory are outside this contract.

## Proof boundary

AnTT checks the library's identity, cancellation, terminal transition,
window membership and ordered conservation of exit IDs. Each ID refers
to an immutable exit outcome. The tests check the file protocol and
replay. The hosted shell adapter and probe depend on the system crate
and use unproved targets. The process checks exercise that boundary.
