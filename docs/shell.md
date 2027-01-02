# Running shell commands

Shell access is off until you allow it at the [first start](../README.md#chat-in-a-terminal) or in the settings below. Enabling it lets a model or a configured cell program run commands with your account's permissions. Anyone who can write to a live session socket shares that access. Use a trusted provider, an isolated project and an account without unrelated secrets. File-tool restrictions do not constrain a shell.

## Enable for an isolated project

Create a private state directory owned by your account. For example, in a fresh Linux project, run

```sh
umask 077
export CODEDIVE_HOME="$(mktemp -d)"
printf '%s\n' '{"tools":{"allowShell":true,"maxRequests":8}}' > "$CODEDIVE_HOME/settings.json"
codedive --offline --model example-model --base-url http://127.0.0.1:8080/v1 \
  -p 'Use bash to print the working directory and report it.'
```

Use a local model that supports chat completion tools. Keep the directory at mode 0700 and the file at 0600. The settings must be a regular file owned by the same user, with no links. Start a new session to change permissions. Remove `allowShell` or set it to false to disable all three functions. The same `tools.deny` and `cell.deny` rules apply to direct tools and cell callbacks.

The user-selected `SHELL` must be an absolute executable. Without it, the client uses `/bin/bash`. Each ordinary invocation starts a fresh shell in the project directory with closed input and a separate Linux session. A command cannot use `/dev/tty` to interact with the terminal hosting the client. Terminal isolation does not restrict filesystem access.

When shell tools are enabled, the client opening a managed session supplies absolute paths for `PATH`, `SHELL`, `TMPDIR`, `VIRTUAL_ENV`, `CONDA_PREFIX`, `JAVA_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH` and `GOROOT` if set. The path list is limited to 32 KiB of JSON, with up to 8 KiB per value. Invalid values are omitted. Attaching another client leaves these paths intact. The shell can also receive `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL` and `TZ` from the session. Standalone print and session commands use their own environment.

The shell receives `TERM=dumb`, plain output and noninteractive Git, SSH, editor and pager settings. Variables containing the configured provider credential are excluded. Codedive does not forward arbitrary variables, agent sockets, container endpoints or proxy credentials. Set up any required tool configuration inside the isolated environment. A command can still read files and inspect its environment. Keep secrets out of command text, output, the project and the account.

## Request and result

| Function | Arguments | Behavior |
| --- | --- | --- |
| `bash` | `{"command":"printf hello"}` | Waits up to 30 seconds. Set `background` to true for an immediate handle. Add `persistent: true` to a background job to [survive shutdown](#persistent-scripts). |
| `bash_poll` | `{"handle":"job-1"}` | Returns the latest output and status in this session. |
| `bash_kill` | `{"handle":"job-1"}` | Asks the owning monitor to send TERM to the entire group. After five seconds it sends KILL to remaining members and reaps them. |

For a cell callback use the same arguments with the function name in `data.type`. A result for a completed command looks like

```json
{"handle":"job-1","pid":347,"running":false,"exit_code":0,"output":"hello","duration":0.023,"bytes":5}
```

A nonzero exit is a command result. A signal produces 128 plus its signal number. A running job has a null exit code. Duration is in seconds. A live client gets numbered `toolOutput` events with the handle, originating turn and incremental text. For ordinary jobs, the job and the cell callback keep the first 512 KiB and the last 1.5 MiB of the combined standard output and error stream. To avoid filling every later model request with the same build log, direct tools send the model up to 49,152 leading and 16,384 trailing Unicode characters. Polling uses the same limit. Each view cuts on character boundaries, replaces malformed UTF-8 with `�` and adds a single marker reporting the original byte count dropped.

### Persistent scripts

A saved live chat can keep a Bash script running when the chat, interpreter or manager exits. Enable shell access and allow all three shell functions. For a direct tool call, set both `background` and `persistent` to true.

```json
{"command":"for i in 1 2 3 4 5; do echo \"$i\"; sleep 1; done","background":true,"persistent":true}
```

Save the returned `ps-` handle. Reopen the same saved session with the shell grant to request `bash_poll` or `bash_kill`. The Python binding also offers [live discovery](cells.md#recover-a-running-shell). A second conversation has a different set of handles. A persistent script sends no unsolicited completion message. Stop it explicitly when it is no longer needed. Interrupting a waiter does not stop the script.

Each script gets a fresh `/bin/bash --noprofile --norc -s`. Standard input carries the script. Use files or explicit redirection for input to commands within it. The script limit is 16 KiB. Up to 16 persistent jobs can run per session, each with a 24-hour deadline. Each stores the first 2 MiB of combined output and marks any truncation. Private session storage retains script results and process receipts. Protect this storage like the project. The conversation can contain commands and output.

For persistent jobs, `bash_poll` reports the raw byte count in `bytes`, including output that exceeded the storage limit. The truncation notice follows the retained prefix and does not count toward it. The model still receives a shorter preview. For older jobs that exceeded the limit, `bytes_exact: false` means the count is a lower bound because the original supervisor did not record the total.

The client starts a separate supervisor. The client and supervisor check each other’s identity and register the waiting shell before release. The gate receives the complete script before Bash can run. Only the original supervisor can use the stop channel. If that supervisor dies, the monitor attempts to stop and reap the owned group. The session reports lost supervision as an unknown outcome. Check the effects before retrying. A reboot, a replaced transcript or loss of the private state directory breaks continuity.

### Background completion messages

In a saved live chat, an unread ordinary shell completion can start a new model turn even after all displays detach. The follow-up includes the handle, exit status and up to 512 bytes of command text for each job. It can consume provider tokens. Keep sensitive data out of commands. Reading a terminal result with `bash_poll` before the batch is prepared suppresses the reminder. Reading a still-running job leaves it eligible.

The session groups up to 12 completions in a one-second window beginning at the first finish. The default delay is one second for either success or failure. Configure the delays or disable these follow-ups in the private settings file. This example switches them off.

```json
{
  "tools": { "allowShell": true },
  "agentInbox": { "enabled": false, "successHoldMs": 1000, "idleDebounceMs": 1000 }
}
```

A parked queue stays parked. On a matching session restart the worker checks existing tool results and the original notification ID before admitting a follow-up. A saved notification that was interrupted during delivery is never sent again automatically. Terminal `!` and `!!` commands, foreground print sessions and interactive cell submissions outside a model turn do not start notifications.

### Terminal commands

The same shell grant and deny list apply to commands typed at the prompt. `!command` records a `bashExecution` message with the command, bounded output and completion status. `!!command` also records `excludeFromContext` and stays out of subsequent model requests. A terminal command runs in the worker's project directory, even when the display attached from another folder. Enter shell lines in an idle chat. A busy worker refuses them, keeping the draft for inspection.

The prompt shows live output as it arrives, up to 256 KiB of preview. At completion the saved view replaces the preview with the same character limit used for model tool observations. The screen reports a pending stop before the process group's five-second grace period ends. A private terminal job rejects model and cell requests to poll or kill its active handle. Session files, local displays and shell side effects can still expose private output. A shell has the permissions of its account.

For ordinary background work, use a live session. A chat can own 16 concurrent ordinary jobs, each with a 24-hour deadline. It retains output for up to 16 recent completions. Leaving the terminal connected or detached keeps the session running. Ending the owning process cancels its outstanding groups. A print command has no live owner after exit.

## Offline operation and recovery

Offline commands run with `PI_OFFLINE=1`. On Linux x86-64 the launch gate requests a kernel socket filter before starting the shell. The filter allows Unix sockets. It permits new IP sockets only when the network namespace contains only loopback and the process has no permitted capabilities. Use that environment for offline test servers. It can also run commands on translated systems that lack the filter interface. The client does not configure the network. Separate isolation remains necessary for running untrusted programs, including programs that use local files or IPC. The configured model server and cell program have their own network policies.

Before a command starts, the runtime syncs a private process-group record below the state directory. These records omit command text and output. The separate reminder queue stores a bounded command summary. A saved chat also keeps the model request and tool result, which can include both. Even with `--no-session`, starting a shell writes the process receipt and a command can modify files.

A reopened chat can read a finished job's exit status. When its output has expired, the reply sets `output_available` to false and `duration` to null. A missing terminal receipt means completion is unknown. Inspect the work before retrying. Codedive never relaunches a job from its receipt or signals a PID read from disk. The owner-death guarantee requires a surviving monitor and a reaping init. Processes deliberately leaving the group can outlive it.

Ordinary commands end with their worker. Poll a background handle while its session is running.
