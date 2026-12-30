# Linux process and terminal support

This crate is the Linux x86-64 system boundary for the Rattle client. It targets glibc 2.34 or newer with Linux headers that include `pidfd_open`, a mounted procfs and standard descriptors 0 through 2. The glibc and kernel calls live in Rattle source. The two header checks use a C compiler in syntax-only mode. The package links against the system C library and makes no proof claim about the foreign calls or the executable that uses them.

The optional [CPython 3.11 extension](../../docs/cells.md#use-stock-cpython-311) lives under `cpython/` and has a separate build. Its C API bindings stay out of the client and service binaries. The standard installation requires no Python headers.

## Run the checks

Build with the compiler revision in the repository's `MODULE.bazel` on a Linux x86-64 host with AVX2. The local path override expects the Rattle checkout beside this checkout. With that compiler bootstrapped, Bazelisk, GCC, Bash, coreutils and Bun installed, run these commands at the repository root.

```sh
bazel build //crates/codedive-sys:sys_probe
binary=$(realpath bazel-bin/crates/codedive-sys/sys_probe)
bash crates/codedive-sys/probe/check.sh "$binary" --extended
```

The probe uses fixed local programs including `setsid` from util-linux. The short suite checks output and input bytes, error messages, exit codes and signals, process groups, deadlines, independent streams, descriptor readiness, and raw terminal entry and restoration. The extended run adds 500 launches and, when installed, strace with syscall delay injection. Run in an isolated test environment. The lifecycle probe intentionally terminates its own children by signal. The memory and elapsed time checks need a quiet host.

Run `sys_probe pid1` as the direct entry point in a fresh Linux container without an init process to exercise the PID 1 case. In another disposable container with its own PID namespace and `--init`, run `bun /src/crates/codedive-sys/probe/owner.ts /absolute/path/to/sys_probe` directly under init. This last test kills a test owner and checks the three groups and three monitors through procfs. Neither container requires network access or elevated capabilities.

The repository's external dialect checks also build a temporary control with rustc on Linux x86-64. Its artifacts stay out of the product and the release evidence.

Run `sys_probe pressure` as PID 1 and `sys_probe pressure-sub` under a reaping init process, each inside a disposable PID namespace with a 16-process limit. Both must complete 18 launches with the original leader alive and no adopted children remaining. `sys_probe historic` covers both owner cancellation and a deadline after an older same-group worker has already died by SIGKILL.

Run `sys_probe adoptees` separately as PID 1 in a disposable container. It starts three detached echo processes and checks for `ECHILD` after the handles finish. The ordinary and `subreaper` variants in the shell suite use an external init. The suite also checks that an early leader exit preserves a descendant's 80 ms TERM handler and that an ignoring descendant produces `forced=true` under both stop and deadline. The extended `failed-starts` probe checks all 100 startup errors immediately with a non-consuming wait.

## Supervise a shell job

`Child::start_job` takes a program, a fresh owner-only receipt file and the offline flag. Sync the enclosing directory before calling it. Unlike an ordinary command, the job has one ordered output pipe and no input. Its five-second TERM grace is specific to shell jobs. The monitor launches workloads with Linux `POSIX_SPAWN_SETSID` so the command leads its own process group and session without inheriting a controlling terminal. The interactive screen has a separate terminal guardian.

The internal `--codedive-job-gate` mode starts in a new process group with no shell text or environment. The monitor records the PID, birth tick, boot ID and its own PID, syncs that record and waits for the owner to acknowledge the launch. Only then does it send the bounded program request over a private socket. The gate closes the socket, applies the [offline policy](../../docs/shell.md) and replaces itself with the user shell. The monitor appends the wait status after collecting the group. Old receipts never authorize signaling.

Run `sys_probe jobs` in an isolated Linux guest to test merged output, failed publication, an inherited pipe writer and five-second escalation. The monitor and gate are modes of the same Rattle executable. The header checks validate the Linux ABI at build time.

## Use the interface

`Child::start_channel` returns the child handle and one endpoint of a Unix stream. The target receives the other endpoint on fd 3. It should immediately set close-on-exec. The supervisor verifies that both inherited channels come from its parent, gives the target only the application channel, then closes its copy. Check child status independently of socket EOF because a descendant can retain the socket. An ordinary `Child::start` still gives the target only stdin, stdout and stderr.

Call `codedive_sys::monitor_entry()` at program startup, before parsing public commands. Exit immediately on `Ok(true)`. Propagate errors. Both service and monitor starts execute `/proc/<launcher-pid>/exe` using the launching process's numeric PID. This keeps the running version even after an atomic package upgrade or deletion of its install folder. There is one short-lived supervisor process for each command. It receives a bounded request from the parent on an inherited Unix socket. It checks peer identity and keeps the control channel out of the command.

Long-lived services run as direct children in their own process groups. Each reports readiness or a startup diagnostic on a private pipe. The launcher tracks exits with a pidfd or a nonblocking wait for that PID. Closing the pipe or losing the launcher does not cancel a service. Session ownership and shutdown belong to the session protocol.

Use `Child::start` with an absolute executable, an absolute working directory, explicit UTF-8 arguments and a complete environment. No shell expansion or PATH search occurs. This API executes programs with the caller's privileges. An upper layer must decide which programs, environment variables, directories, and budgets to authorize. Process groups contain cooperative workloads. A program that deliberately moves to a different group can outlive group cleanup. Use a separate execution sandbox for untrusted workloads.

Drain both output streams with `Child::poll` while delivering input with `write`. On `WouldBlock` keep draining and retry. Call `close_input` once. The output callback owns buffering and retention. A poll reads at most 1 MiB from each stream. `readers()` and `terminal::wait` allow waiting between polls. `terminal::multiplex` accepts read and write interests. Request write readiness only when bytes are pending.

Once the monitor reports that the group has ended, the owner measures the bytes left in each pipe using `FIONREAD` and drains that amount. This preserves queued output even for a late reader. A detached program that inherits a pipe cannot extend the wait. Later writes by that program are outside the captured command and can encounter a closed pipe.

Cancel with `stop` and keep polling through `State::Stopping` to `State::Complete`. The monitor handles timeout and loss of the owner. It sends TERM to the owned group, allows 250 ms, escalates to KILL and reaps the children. It also terminates remaining group members if the leader exits first. The live or unreaped leader reserves the group ID until final signaling. A pidfd can wake the monitor on leader exit. A separate signalfd for SIGCHLD wakes it when adopted children exit. Each wake inspects waitable statuses without consuming the leader and reaps the other children by exact PID. If signalfd is unavailable the monitor checks at 20 ms intervals. Dropping an unfinished handle closes the control channel and hands its monitor to a cleanup thread. If thread creation fails, drop waits synchronously. Keep the handle for explicit completion and diagnostics.

A failed launch waits for its exact monitor before returning an error. Once cancellation or a deadline triggers TERM, an early leader exit keeps the group ID reserved through the end of the 250 ms grace period. The result reports forced escalation when the remaining members require SIGKILL. The monitor drains historical exit statuses before accounting for escalation. If a dead leader obscures other pending statuses during the grace period, it also checks individual children from its own procfs list before sending the final signal. Only the successful waits count as reaped. A normal exit without cancellation cleans up group members immediately.

The owner must own its child waits and allow the launcher to reset SIGCHLD to the default disposition. Install no competing wait handler. Each monitor exclusively reaps its own command tree. If a live detached descendant remains, that monitor and one waiting thread in the owner can outlive the completed command. They collect the descendant on exit without signaling outside the group. Only the dedicated monitor waits on all its children. The owner always waits on a specific monitor PID. A host init or equivalent subreaper must reap orphaned monitors on owner death. The API does not persist running jobs across a host restart.

Enter terminal raw mode with `terminal::RawTerminal::enter` from the foreground process group. Call `restore` explicitly to check the result. The guard attempts restoration on ordinary drop. A fatal signal or abort can prevent destructors from running.

For the interactive CLI, call `guard::run` before starting any threads. The launcher retains the previous tty mode, blocks and receives job signals, and starts the screen in its own foreground job with an inherited private channel on descriptor 3. The screen uses `guard::channel()` to verify its parent and `guard::suspend()` to request job suspension. The launcher restores the original modes and discards unread input on abnormal screen exit. It can recover from a killed screen while the launcher remains alive. Killing the launcher with SIGKILL prevents cleanup. Use `stty sane` and `reset` to recover from an interrupted terminal manually.
