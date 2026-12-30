# Run a trusted cell program

A session can keep one user-selected program alive across requests. It runs in the project's directory as the current user. The selected model and anyone able to write to the private session socket can ask that program to execute code. Configure a program only if you trust it and all socket users. Use a separate isolated environment for untrusted work. The program controls its own filesystem access, network access and descendants. The host permission list governs callbacks to Codedive.

## Use stock CPython 3.11

Python execution is off by default. Follow the [build instructions](../README.md#build-and-test) to build the CLI and [bootstrap the pinned compiler](ARCHITECTURE.md#toolchain-layout). Use a trusted Linux x86-64 CPython 3.11 with matching development headers. Choose a new directory under a private parent. Here `RATTLE_ROOT` points to the checkout above its `rattle/` subdirectory.

```sh
python_bin=/usr/bin/python3.11
headers=/usr/include/python3.11
install -d -m 0700 "$HOME/.local/lib/codedive"
library="$HOME/.local/lib/codedive/cells-311"
bash crates/codedive-sys/cpython/build.sh "$RATTLE_ROOT/rattle" "$headers" "$library"
```

The build refuses an existing destination. Use the actual absolute paths of the interpreter executable and extension directory in your private `settings.json`, replacing the example values. The `library` path must contain only the resulting `sitecustomize.cpython-311-x86_64-linux-gnu.so`. Use a real directory without a colon. Keep the file and directory protected from group and other writes. Never put the extension in a global site directory or your shell's `PYTHONPATH`.

```json
{
  "cell": {
    "python": "/usr/bin/python3.11",
    "library": "/opt/example/private/cells-311",
    "deny": ["list_files"]
  }
}
```

Start a fresh chat. The model can now request `python_repl` with a single `code` string. A fresh session can also run these three requests through the [session socket](#send-requests), waiting for `done` after each. The expected results are `41`, `42` and `'received'`.

```jsonl
{"type":"cell","action":"execute","code":"value = 41\nvalue"}
{"type":"cell","action":"execute","code":"import asyncio\nawait asyncio.sleep(0)\nvalue + 1"}
{"type":"cell","action":"execute","code":"(await rlm.host_request('echo', {'text':'received'}))['text']"}
```

The interpreter receives `-P -s -B -X codedive-cell=3`. These [interpreter flags](https://docs.python.org/3.11/using/cmdline.html) suppress unsafe path prepending, the user site and bytecode cache writes. The controller sets `PYTHONPATH` only for loading the extension and the extension removes it from the environment before serving cells. Ordinary site initialization still runs. Select a Python environment you control.

A trailing expression produces its `repr` unless the value is `None`. The name `_` holds the last non-None value. The native interface offers `rlm.host_request(name, payload)` and `rlm.host_request_sync(name, payload)` for the same authorized host functions. Callbacks are serialized and can block the interpreter until the host replies. An interrupt or controller loss releases a waiting callback. The CLI accepts one foreground cell at a time. A blocking cell can delay other Python tasks. The extension labels Python output by cell. Raw file-descriptor bytes and unowned thread output have no cell ID and stay out of the next tool observation.

If you also enable [shell commands](shell.md) and allow all three shell functions, `bash` and `rlm.bash` start supervised commands. Codedive enables this binding with the additional child flag `-X codedive-bash=1`. A cell can use `result = await bash("printf ok")` and inspect `result.output`, `result.exit_code`, `result.duration` and `result.running`. Keep the handle from `job = bash("...")` for `job.pid`, `job.running`, `job.output()`, `job.poll()` or `job.kill()`. A poll returns `None` while the job runs. Waiting can block the interpreter for the host's 30-second foreground window. Keep the handle for long jobs. A running snapshot contains the output so far. There is no persistent shell environment across calls.

A model result keeps 65,536 Unicode characters across the streams, result and error. For long output the first 49,152 and last 16,384 surround a marker with the omitted UTF-8 byte count. The interpreter caps the representation and error fields separately before transport at 1,048,576 characters. Large representations can consume memory before truncation. Traceback source lines come from a bounded cache. A failed cell can have changed variables and files. An interpreter crash ends the outstanding request and the session asks its supervisor to stop shell jobs started by that interpreter. Direct shell jobs remain separate. The next operation gets a fresh namespace. Only saved conversation events survive a restart. The native runner does not yet save Python variables to disk.

To disable Python, remove the `cell` entry and start a fresh session. After any existing sessions have stopped, remove just the generated extension and its empty directory. Keep user-installed Python intact.

## Test the native runner

Use Bun 1.3.14 in a disposable Linux environment with a reaping init process, procfs and loopback. Keep external networking disabled. Run from the repository root after building with the paths above.

```sh
bin="$PWD/bazel-bin/crates/codedive-cli/codedive"
bun crates/codedive-sys/cpython/probe/kernel.ts "$bin" "$python_bin" "$library" --extended
bun crates/codedive-sys/cpython/probe/kernel.ts "$bin" "$python_bin" "$library" --shell
bun crates/codedive-sys/cpython/probe/cell-print.ts "$bin" "$python_bin" "$library"
```

The session probe checks 520 retained variables, interrupts, host callbacks and death while a descendant holds the channel. Extended mode also waits for 1,000 short-lived processes and checks retirement of a child that ignores interrupts. Shell mode checks 200 command results, kills a supervised job and checks cleanup when the interpreter dies. The print probe checks lazy startup, operation without an interpreter, bounded output, errors and transcript replay against a synthetic provider.

## Configure a custom cell program

For another program that implements the same protocol, use the `settings.json` in your personal Codedive state directory. Use an absolute path to an executable that implements the protocol below. The example uses a placeholder path.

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
