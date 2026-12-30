# Run a trusted cell program

A session can keep one user-selected program alive across requests. It runs in the project's directory as the current user. The selected model and anyone able to write to the private session socket can ask that program to execute code. Configure a program only if you trust it and all socket users. Use a separate isolated environment for untrusted work. The program controls its own filesystem access, network access and descendants. The host permission list governs callbacks to Codedive.

## Configure a session

Cells are off by default. To enable them, use the `settings.json` in your personal Codedive state directory. Use an absolute path to an executable that implements the protocol below. The example uses a placeholder path.

```json
{
  "cell": {
    "program": "/opt/example/bin/cell",
    "args": [],
    "deny": ["list_files"]
  }
}
```

Keep the directory private and the settings file owner-only. The file must belong to your account and must be a single regular file. The session reads the cell settings at startup. The program starts only for a cell operation. Both `tools.deny` and `cell.deny` restrict host callbacks and the direct functions advertised to the model. Start a new session to change the program or policy. Project files, compatible provider settings and messages cannot select the executable. Each argument is literal. The only environment entries are `PATH=/usr/bin:/bin` and `LANG=C.UTF-8`. Use an executable with its own interpreter path. Keep secrets out of arguments, cell code, outputs and snapshots.

## Send requests

Run a [local session](../README.md) and connect to the Unix socket in its ready record. Send each command as one UTF-8 JSON line. Wait for the matching `done` event between operations.

```jsonl
{"type":"cell","action":"tools"}
{"type":"cell","action":"execute","code":"x = 41"}
{"type":"cell","action":"execute","code":"print(x + 1)"}
{"type":"cell","action":"list_names"}
{"type":"cell","action":"snapshot"}
{"type":"cell","action":"restore"}
```

The program determines the language. The first command lists allowed function schemas without launching it. For other commands the caller receives a private `cellAccepted` reply with a string `id`. The same session broadcasts sequenced `cell` events with that ID, `turn` zero and a `data` object. A new program emits a `started` event with its PID. The final `done` reports `status` as `ok` or `error`. The acceptance reply alone does not establish completion. Cell events are live. Reconnecting gives the current chat snapshot. Keep a copy of needed cell results.

To interrupt a pending command, send `{"type":"cell","action":"interrupt","id":"c1"}` with its actual ID. Only the requester receives `cellInterrupt`. An unresponsive program loses its control channel after 750 ms. Failure during a request produces an error and leaves the failed request unplayed. A later command starts a fresh instance. Use `restore` explicitly to recover state saved by a compatible program. The session selects snapshot and manifest paths beside its own journal. Only restore files created by a trusted program.

## Implement the program

The program inherits a full-duplex Unix stream at fd 3. Mark it close-on-exec before starting children. The process supervisor uses a separate connection. Standard input is closed and both output pipes are drained. Send all protocol traffic on fd 3. Messages are newline-delimited JSON objects. Use one physical line per object and encode embedded tabs, newlines and backslashes once.

1. Send `{"event":"ready","protocol":3}` within ten seconds.
2. Read a command with `type` and `id`. The host sends `execute` with a string `code`, `list_names`, `snapshot` with `path` and `manifest_path`, or `restore` with `path`. Snapshot and restore supply `max_bytes` and `max_variable_bytes`. The program must enforce both. A matching `interrupt` asks the active command to stop.
3. Send `stdout`, `stderr` and `result` events with string `text` and the request ID. A `display` event has an object `data`. An `error` has string `ename` and `evalue`. Send one terminal `done` event with the ID and status. The session ignores unattributed background output.
4. While executing, a program can send `{"event":"host_request","id":"h1","data":{"type":"echo","text":"hello"}}`. The callback has its own ID. The response is `{"type":"host_reply","id":"h1","data":{"status":"ok","result":{"text":"hello"}}}` or an error with `data.error`. Handle interrupts while waiting for callbacks.

With [shell access](shell.md) enabled, the same protocol accepts `bash`, `bash_poll` and `bash_kill`. A callback supplies `data.type` and the corresponding fields, such as `{"type":"bash","command":"pwd"}`. Wait for the correlated host reply before completing that cell or asking for another shell operation.

The host provides `echo(text)`, `read_file(path)` and `list_files()`. Reading and listing cover visible regular files directly in the project root. Nested paths, links, special files and invalid UTF-8 reads are refused. Reads are capped at 512 KiB. A disabled function is omitted from the tool list and returns its rule, such as `deny:list_files`. The tool table and session controller are written in Rattle.

Use `activeCell` in the session snapshot to recover a pending ID after reconnecting. It is null when no cell request is running.

Requests from session clients are limited to 128 KiB. A program event has a 32 MiB limit including the newline. Pending writes to the program are bounded to 16 MiB. Each request has a five-minute execution limit after startup. Each program has a 24-hour lifetime limit.

Each subscriber receives the complete program event inside the session JSON line. Allow space for up to 32 MiB plus 1 KiB of envelope. The session queues at most 4,096 live cell frames or 32 MiB plus 128 KiB per subscriber, whichever fills first. A slow subscriber that exceeds either limit disconnects. Its results are incomplete. A chat snapshot cannot replace missed cell output. Check the matching `done` before using the result.

## Test the protocol

Run `bun tests/cell/cell.ts "$bin"` inside a disposable Linux x86-64 environment with a reaping init process, procfs, glibc pidfd support and Python 3.10 or later at `/usr/bin/python3`. The test-only fixture recognizes fixed commands and does not evaluate arbitrary Python. The test checks the real session socket, two subscribers, callback policy, snapshot and restore, process death and recovery. The installation consists of the Codedive binary. No interpreter or test program is bundled.
