# Running shell commands

Shell access is off by default. Enabling it lets a model or a configured cell program run commands with your account's permissions. Anyone who can write to a live session socket shares that access. Use a trusted provider, an isolated project and an account without unrelated secrets. File-tool restrictions do not constrain a shell.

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

The user-selected `SHELL` must be an absolute executable. Without it, the client uses `/bin/bash`. Each invocation starts a fresh shell in the project directory with closed input and a separate Linux session. A command cannot use `/dev/tty` to interact with the terminal hosting the client. Terminal isolation does not restrict filesystem access.

When shell tools are enabled, the client opening a managed session supplies absolute paths for `PATH`, `SHELL`, `TMPDIR`, `VIRTUAL_ENV`, `CONDA_PREFIX`, `JAVA_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH` and `GOROOT` if set. The path list is limited to 32 KiB of JSON, with up to 8 KiB per value. Invalid values are omitted. Attaching another client leaves these paths intact. The shell can also receive `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL` and `TZ` from the session. Standalone print and session commands use their own environment.

The shell receives `TERM=dumb`, plain output and noninteractive Git, SSH, editor and pager settings. Variables containing the configured provider credential are excluded. Codedive does not forward arbitrary variables, agent sockets, container endpoints or proxy credentials. Set up any required tool configuration inside the isolated environment. A command can still read files and inspect its environment. Keep secrets out of command text, output, the project and the account.

## Request and result

| Function | Arguments | Behavior |
| --- | --- | --- |
| `bash` | `{"command":"printf hello"}` | Waits up to 30 seconds. Set `background` to true for an immediate handle. Only `persistent: false` is supported. |
| `bash_poll` | `{"handle":"job-1"}` | Returns the latest output and status in this session. |
| `bash_kill` | `{"handle":"job-1"}` | Asks the owning monitor to send TERM to the entire group. After five seconds it sends KILL to remaining members and reaps them. |

For a cell callback use the same arguments with the function name in `data.type`. A result for a completed command looks like

```json
{"handle":"job-1","pid":347,"running":false,"exit_code":0,"output":"hello","duration":0.023,"bytes":5}
```

A nonzero exit is a command result. A signal produces 128 plus its signal number. A running job has a null exit code. Duration is in seconds. A live client gets numbered `toolOutput` events with the handle, originating turn and incremental text. The job and the cell callback keep the first 512 KiB and the last 1.5 MiB of the combined standard output and error stream. To avoid filling every later model request with the same build log, direct tools send the model up to 49,152 leading and 16,384 trailing Unicode characters. Polling uses the same limit. Each view cuts on character boundaries, replaces malformed UTF-8 with `�` and adds a single marker reporting the original byte count dropped.

### Terminal commands

The same shell grant and deny list apply to commands typed at the prompt. `!command` records a `bashExecution` message with the command, bounded output and completion status. `!!command` also records `excludeFromContext` and stays out of subsequent model requests. A terminal command runs in the worker's project directory, even when the display attached from another folder. Enter shell lines in an idle chat. A busy worker refuses them, keeping the draft for inspection.

The prompt shows live output as it arrives, up to 256 KiB of preview. At completion the saved view replaces the preview with the same character limit used for model tool observations. The screen reports a pending stop before the process group's five-second grace period ends. A private terminal job rejects model and cell requests to poll or kill its active handle. Session files, local displays and shell side effects can still expose private output. A shell has the permissions of its account.

Use a live session for background work. A chat can own 16 concurrent jobs, each with a 24-hour deadline. It retains output for up to 16 recent completions. Leaving the terminal connected or detached keeps the session running. Ending the owning process cancels its outstanding groups. A print command has no live owner after exit.

## Offline operation and recovery

Offline commands run with `PI_OFFLINE=1`. On Linux x86-64 the launch gate requests a kernel socket filter before starting the shell. The filter allows Unix sockets. It permits new IP sockets only when the network namespace contains only loopback and the process has no permitted capabilities. Use that environment for offline test servers. It can also run commands on translated systems that lack the filter interface. The client does not configure the network. Separate isolation remains necessary for running untrusted programs, including programs that use local files or IPC. The configured model server and cell program have their own network policies.

Before a command starts, the runtime syncs a private process-group record below the state directory. These records omit command text and output. A saved chat also keeps the model request and tool result, which can include both. Even with `--no-session`, starting a shell writes the process receipt and a command can modify files.

A reopened chat can read a finished job's exit status. When its output has expired, the reply sets `output_available` to false and `duration` to null. A missing terminal receipt means completion is unknown. Inspect the work before retrying. Codedive never relaunches a job from its receipt or signals a PID read from disk. The owner-death guarantee requires a surviving monitor and a reaping init. Processes deliberately leaving the group can outlive it.

Persistent shells and automatic background completion messages are future work. Poll a background handle while its session is running.
