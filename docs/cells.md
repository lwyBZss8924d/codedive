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

The build refuses an existing destination. Use the actual absolute paths of the interpreter executable and extension directory in your private `settings.json`, replacing the example values. Keep the generated directory intact. It contains `sitecustomize.cpython-311-x86_64-linux-gnu.so` and a `child/rlm.cpython-311-x86_64-linux-gnu.so` hard link to the same image. Both names must refer to the same inode. Use a real directory without a colon. Keep the file and directory protected from group and other writes. Never put the extension in a global site directory or your shell's `PYTHONPATH`.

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

The interpreter receives `-P -s -B -X codedive-cell=3`. These [interpreter flags](https://docs.python.org/3.11/using/cmdline.html) suppress unsafe path prepending, the user site and bytecode cache writes. The controller replaces any inherited `PYTHONPATH` with the extension directory. Before serving a cell the extension replaces that path with only its `child` directory. Child interpreters receive `PYTHONSAFEPATH=1` and `PYTHONNOUSERSITE=1`. The configured interpreter's directory comes first on the interpreter's executable search path. Ordinary site initialization still runs. Select a Python environment you control.

A trailing expression produces its `repr` unless the value is `None`. The name `_` holds the last non-None value. The native interface offers `rlm.host_request(name, payload)` and `rlm.host_request_sync(name, payload)` for the same authorized host functions. Callbacks are serialized and can block the interpreter until the host replies. An interrupt or controller loss releases a waiting callback. The CLI accepts one foreground cell at a time. A blocking cell can delay other Python tasks. The extension labels Python output by cell. Raw file-descriptor bytes and unowned thread output have no cell ID and stay out of the next tool observation.

If you also enable [shell commands](shell.md) and allow all three shell functions, `bash` and `rlm.bash` start supervised commands. Codedive enables this binding with the additional child flag `-X codedive-bash=1`. A cell can use `result = await bash("printf ok")` and inspect `result.output`, `result.exit_code`, `result.duration` and `result.running`. Keep the handle from `job = bash("...")` for `job.pid`, `job.running`, `job.output()`, `job.poll()` or `job.kill()`. A poll returns `None` while the job runs. Waiting can block the interpreter for the host's 30-second foreground window. Keep the handle for long jobs. A running snapshot contains the output so far. There is no persistent shell environment across calls.

A model result keeps 65,536 Unicode characters across the streams, result and error. For long output the first 49,152 and last 16,384 surround a marker with the omitted UTF-8 byte count. The interpreter caps the representation and error fields separately before transport at 1,048,576 characters. Large representations can consume memory before truncation. Traceback source lines come from a bounded cache. A failed cell can have changed variables and files. An interpreter crash ends the outstanding request and the session asks its supervisor to stop ordinary shell jobs started by that interpreter. Direct shell jobs remain separate. The next operation after a forced reset gets a fresh namespace. Ordinary session restarts can [recover variables](#recover-python-variables).

To disable Python, remove the `cell` entry and start a fresh session. After any existing sessions have stopped, remove both generated links and their empty directories. Keep user-installed Python intact.

## Search the web

Python gets `websearch(query)` when your environment holds a key for the search service. Use `SERPER_API_KEY` for [Serper](https://serper.dev). For [You.com](https://you.com/platform) use `YOU_API_KEY` and set `"webSearchProvider": "eco"` in the private `settings.json`.

```python
print(await websearch("Rattle language"))
```

The result is one text with up to five titles, addresses and excerpts, at most 8,192 characters. Serper can add facts and related questions. A failed search gives its reason as text. Searches run one after the other, and each ends after 45 seconds at the latest. Stopping the turn stops a search at once.

Set `"bundledSkills": {"websearch": false}` or deny `websearch` to remove the function. With `true` it is there without a key and explains how to get one. The rules for skills count too, as in Prime Agent. `"enableBuiltinSkills": false` and exclusions such as `"skills": ["-websearch"]` or `["!web*"]` remove it. The settings of a project can say `false` for both switches, but they never add the function. An `--offline` session never has it. The query goes to the service, through your [proxy](../README.md#try-a-local-model) if you set one. Codedive passes the key neither to Python nor to shell commands, and the model sees `[redacted]` in its place. Both run with your permissions, so they can still read it from your files and processes. A running manager keeps the variables it was started with. After you add a key, end it and its live chats with `codedive shutdown --force`.

A prompt that waits in a saved chat runs only with the same service, and never with a search that it did not have before. If you added a key since then, `"bundledSkills": {"websearch": false}` lets it run.

## Recover a running shell

In a saved live chat with all shell tools enabled, start a [persistent Bash script](shell.md#persistent-scripts) with the keyword `persistent=True`.

```python
job = bash("sleep 60; echo complete", persistent=True)
print(job.handle, job.pid)
```

After reopening the same chat, discover its live scripts. Select the handle you recorded before using `job.kill()`. This does not rely on restoring Python objects. Completed jobs leave the discovery list. A retained handle can still retrieve the terminal result.

```python
for job in rlm.persistent_shells():
    print(job.handle, job.pid, job.output())
```

The call returns live `BashHandle` objects. Use `job.poll()` for an immediate result or `await job` for a bounded wait. A command can continue after the wait ends.

## Recover Python variables

Saved live sessions keep a private checkpoint for each journal. For example, set `answer = 41` in a successful cell, stop the session, reopen the same journal, then run `answer + 1`. The first cell in the new interpreter should return `42` without rerunning the assignment. A fresh chat, a copied journal or print mode starts without this state.

The interpreter syncs a new checkpoint before acknowledging a successful cell. After 1.5 seconds of quiet it checks for changes from asynchronous code. An orderly shutdown checks again, including changes made after that timer fired. The final check requires a successful cell in this interpreter, no running cells and no later failed or interrupted cell. Opening a checkpoint and closing it without running code leaves the file untouched.

A crash can lose changes since the last completed save. A running task, a file descriptor, a shell and an external effect cannot be reconstructed by replaying a variable. Check effects before retrying a cell that reports a save error. A startup failure before code admission can retry the existing checkpoint. A forced interpreter reset after code admission starts empty.

By default, the extension saves data only. It supports `None`, booleans, signed 64-bit integers, floats, Unicode text, bytes, lists, tuples and dictionaries with string keys. The default codec restores values by copy, including repeated references. It skips unsupported values, cycles, internal bridge names and names starting with an underscore. It never calls a user-defined pickle reducer.

- Each encoded variable can occupy up to 16 MiB. The entire file can occupy up to 256 MiB, including framing and a reserve for names and omissions. Up to 4,096 public identifiers of at most 256 UTF-8 bytes each can be tracked. Nesting and node limits also apply.
- The first restored cell reports skipped names and reasons in a bounded notice. A model turn adds that notice to the conversation before the next provider request. A socket client can inspect `variables` on the `started` event. A damaged file gives a warning and an empty namespace.
- The data lives below `checkpoints/` in the private state directory, keyed by journal identity. It can contain sensitive data even if the conversation only contains a short answer. Keep the directory private. To discard saved variables, stop the session and remove its `variables.bin`. Never replace a live checkpoint or reuse files from another account.

### Optional trusted objects

**Loading a pickle can run code.** Leave this option off for shared, imported or untrusted state. Enable it only when you trust the entire session, its interpreter, the model's code and everyone who can write to its state. Checkpoints have a corruption check. It cannot identify who wrote them.

In a dedicated CPython 3.11 environment with a user-installed `dill==0.4.1`, add `"trustedDill": true` to the private `cell` object above. Restart the session. Ordinary data keeps its default encoding. Other supported values, including functions, closures and instances, can now use a bounded protocol-4 record. The bridge declines standard file-handle reconstruction. Custom reducers and their side effects remain the user's responsibility. Each variable is serialized independently.

Set `trustedDill` to false or omit it to disable object loading. A missing or incompatible package also disables it and produces a warning. In either case, previous object records stay inert until the name is replaced or the user opts back in with the supported package. A failed object load is reported and omitted from the next successful save. Never enable this option to import a pickle or a snapshot from another client.

## Let a cell finish in the background

Build the extension and client from the same revision. In a saved live session, a model can give `python_repl` a positive integer `timeout` in seconds. The foreground wait begins when the interpreter accepts the code. It defaults to 60 seconds and is capped at 180. The five-minute execution limit still applies. Print commands and custom cell programs keep their foreground interface.

When the wait expires, the original call gets an ID such as `(cell c123) keeps running`. The model can submit a second cell in the same namespace. Both tasks use one interpreter. They can see each other's writes when they yield. Blocking code can prevent the next cell from starting. A refused cell never runs later. One foreground and one background cell can run at a time. If the second call also times out while the background slot is occupied, the session requests its cancellation.

The session saves a completed background result as a follow-up in the ordinary prompt queue. It can reach the model after the current turn even with no terminal attached. A paused queue stays paused. Sending the result to a provider can consume another request. Stored notices use the existing ticket and journal recovery rules. A live computation cannot resume from an interrupted interpreter.

To stop a background cell, pass its exact ID and the next piece of code together.

```json
{"stop_cell":"c123","code":"print(globals().get('answer'))"}
```

Use a real outstanding ID from that session. Invalid arguments leave the original cell alone. Cooperative cancellation runs cleanup before the new code starts. Changes the old code already made can remain. If the cell ignores cancellation, the supervisor retires its process group. A fresh interpreter loses the old variables and reports the loss. The host refuses new code if it cannot confirm cleanup.

## Enable file tools

File editing is off by default. To enable it for a trusted project, set `tools.allowEdit` in the private `settings.json` and start a fresh session. Keep the directory at mode 0700 and the file at 0600. Preserve any existing limits and denied functions. Configuration applies to all projects using this state directory. Use a dedicated state directory when granting access to one project.

```json
{
  "tools": {
    "allowEdit": true
  }
}
```

The model can now call `read`, `edit` and `apply_patch` directly. If you also enable Python, it can await the same functions in a cell. A missing interpreter leaves the direct tools available. Both routes share the session's [read ledger and patch rules](../crates/codedive-edit/README.md). The CLI additionally checks paths within the project and rejects parent traversal, home expansion and linked files. Work in a trusted, stable directory. Use OS isolation for untrusted workspaces and code. These checks cannot lock the entire directory tree against concurrent replacement.

| Call inside a cell | Result |
| --- | --- |
| `await read("notes.txt", offset=1, limit=10)` | Numbered lines. A successful slice records the state of the whole file. |
| `await edit("notes.txt", "old", "new")` | Replaces one match after a read. A stale, missing or ambiguous match fails. |
| `await apply_patch(patch)` | Checks every part before writing. Each replacement is atomic. A crash can leave a partially applied multi-file patch. |

A successful `read_file` also counts if the bytes still match. In the native interpreter, `open` and `io.open` notify the session when they return a readable regular file. This includes `Path.read_text()`. The session checks the open descriptor in procfs before recording the file identity and contents. Write-only, linked and out-of-workspace paths do not grant an edit. Direct system calls, separate programs and shell reads do not update this record. After a restart, read the file again. A read guard prevents accidental stale edits through these tools. Python and shell code can still modify files directly.

Python exposes enabled names as globals and through `rlm`. The file helpers return strings. Constructing a call leaves files alone until you await it. A second await of the same object fails. `apply_patch.run(patch)` is also available. Successful edits and patches return a short confirmation to Python and send numbered changes to connected displays. Direct model calls include the numbered changes in the tool result. A long preview may be cut. Check the file before retrying any interrupted operation.

The typed asynchronous `rlm.host_request` returns the result value when awaited. Its synchronous counterpart runs immediately. `rlm.repl.host_request` and `rlm.repl.host_request_sync` return the entire reply. A new Python 3.11 process launched by a cell can import `rlm` and use the immutable `rlm.BashResult(exit_code, output, duration)` record. Its `running` attribute is false. You can copy, pickle and unpickle trusted values across those processes. Never load an untrusted pickle. A subprocess has no control connection to the session, so asking it to invoke host functions raises an error.

## Start a child session

A managed terminal session can give a named task to a second session. The child runs in the same project with the same tool settings. It starts with the model, effort and service tier its parent uses at that moment, and a later change by the parent or another chat does not reach it. If you give it another model, the effort its parent had asked for counts again. It has its own worker, stream, transcript and Python interpreter if needed. It can edit the same files as its parent when those permissions are enabled. Give parallel tasks distinct files.

Child sessions are off by default. Merge the following settings into the private `settings.json` and open a fresh managed chat. Keep the state directory at mode 0700 and settings at 0600. Preserve any existing tool restrictions.

```json
{
  "tools": { "allowSubagents": true },
  "rlmMaxDepth": 2
}
```

The model can call `spawn` with `{"name":"reader","prompt":"Read the project notes and summarize the next action."}` directly. With the stock interpreter configured, it can use the same operation in a cell.

```python
h = await rlm.spawn("Read the project notes and summarize the next action.", name="reader")
print(h.name, h.rlm_child_id)
```

The handle also gives the inherited model and the path to a private directory for this child. A handle acknowledges admission. The task waits until the parent saves its final answer or explicitly waits for the task. An interrupted or cancelled parent does not release a task that is still on hold. The parent receives the child's answer or failure as a follow-up after its queue drains. A parked queue remains parked. A follow-up holds at most 128 KiB, including its heading and any truncation notice. The full saved answer stays in the child transcript.

The root is depth zero. The default allows a child and a grandchild. Setting `rlmMaxDepth` to zero prevents new children. Sibling names must be unique. Denying either `spawn` or `rlm.run` blocks both entry points. This first interface inherits the parent's route and rejects overrides. A standalone print request cannot start a child.

Use `/context all` to see reported child tokens separately from the parent's main conversation. A missing usage receipt stays visible. If the first turn is cancelled and a queued follow-up succeeds, its reported tokens count once. The original failure notice and incomplete usage remain visible. The first result stays fixed when a descendant triggers a later follow-up. Reported tokens from the follow-up, saved side questions and compaction advance the child's own count. Each ancestor receives only the increase. The client does not infer cost from tokens. Each child can make its own provider requests and incur charges. A depth limit does not cap cost. Use a separately budgeted provider or an offline fixture.

### Start and collect a group

A cell can admit several tasks together. All names and prompts are checked before any child starts. The returned handles follow input order. The tree admits eight active tasks at a time and queues overflow in arrival order. The Python argument `max_concurrency` limits concurrent admission calls. Codedive uses a single batch call, so this value cannot increase the tree limit. A settled session can stay resident after its task frees a slot.

```python
handles = await rlm.spawn_many([
    {"name": "cli", "prompt": "Inspect the CLI help."},
    {"name": "docs", "prompt": "Read the installation guide."},
])
now = await rlm.collect(handles)
first = await rlm.collect(handles, wait_any=True, timeout_ms=5000)
for row in first:
    print(row.session_name, row.status, row.answer_text)
```

With no timeout, `collect` returns a snapshot and leaves unstarted tasks on hold. A positive timeout releases selected tasks from the current turn or a successfully completed turn. It cannot start a pending task from a failed or cancelled turn. A result is published as soon as the original task has been saved, even if the child has another prompt queued. The entire wait shares one deadline. A timeout returns the current results, including any unfinished rows. Interrupting a waiter leaves child work intact.

Use `await rlm.list_subagents()` to see direct children. Select by handle, roster row, child ID, session ID or exact name. An empty list selects all direct children. Unknown or ambiguous selectors fail before releasing any task. Results follow selector order. If two selectors identify the same child, count its usage once by child ID. Calling `collect` again reads the same completed result. The normal completion notice is delivered separately. A missing usage breakdown or price is `None`. The reported input and output include recorded summary and side requests.

For a long answer, process `row.answer_text` in the cell and print just the part you need. The completion notice is clipped separately at 128 KiB. The native runner reads a large collection in pages from one snapshot. It retries a busy session pool for up to two seconds per acquisition while the cell remains interruptible. The wait for children starts after admission. Each page holds up to 8 MiB of serialized rows. It returns the ordered list after the last page. If one row exceeds that bound or a collection needs more than 16 pages, the call fails without returning a partial list. Use smaller groups by handle for the latter case. Run the group probe with `--large` to check two long answers or `--paged` to verify over 8 MiB across repeated selectors without submitting another model request. Use `--distinct` to collect nine different answers totaling over 8 MiB during a positive wait.

## Test the native runner

Use Bun 1.3.14 in a disposable Linux environment with a reaping init process, procfs and loopback. Keep external networking disabled. Run from the repository root after building with the paths above.

```sh
bin="$PWD/bazel-bin/crates/codedive-cli/codedive"
bun crates/codedive-sys/cpython/probe/kernel.ts "$bin" "$python_bin" "$library" --extended
bun crates/codedive-sys/cpython/probe/kernel.ts "$bin" "$python_bin" "$library" --shell
bun crates/codedive-sys/cpython/probe/cell-print.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/persistent.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/persistent.ts "$bin" "$python_bin" "$library" --boundary
bun crates/codedive-sys/cpython/probe/functions.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/search.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/spawn.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/groups.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/groups.ts "$bin" "$python_bin" "$library" --distinct
bun crates/codedive-sys/cpython/probe/groups.ts "$bin" "$python_bin" "$library" --paged
bun crates/codedive-cli/probe/children.ts "$bin"
bun crates/codedive-cli/probe/descendants.ts "$bin"
bun crates/codedive-cli/probe/child-queued.ts "$bin"
bun crates/codedive-cli/probe/child-queued.ts "$bin" --cancel-first
bun crates/codedive-sys/cpython/probe/background.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/notice-recovery.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/variable-resume.ts "$bin" "$python_bin" "$library"
bun crates/codedive-sys/cpython/probe/variable-resume.ts "$bin" "$python_bin" "$library" --extended
"$python_bin" -I -S -B tests/cell/async-bridge.py "$python_bin" "$library"
"$python_bin" -I -S -B tests/cell/variables-fd3.py "$python_bin" "$library" --extended
```

Run each Bun probe directly under the container init. The background probe checks two cells exchanging a value through an async event, a completion with no terminal, invalid requests, cleanup before a cooperative stop returns and state loss after a forced stop.

For the collection contention regression, run `--distinct` ten times in fresh containers with two CPUs each, sequentially with ordinary scheduling. Keep every result and stop at the first failure. Each run must recover nine distinct answers totaling 8,505,567 bytes, verify usage and reap all workers. Report the largest `peakAcquireUs`. This is the worker's longest observed pool acquisition for collect or list, including busy polls and tree validation. It excludes the wait for children to finish. The same value appears under `/context all` and resets with the worker.

Run `--paged` separately. It deliberately holds the writer lock through the two-second busy refusal, then checks collection after release without extra provider calls. Large trees are decoded outside the writer lock. A writer must acquire the lock again and compare the entire current tree before using that decoded state.

The child probes run directly under a disposable Linux init with pidfd support and no external network. They check delayed kickoff, one complete follow-up after detaching, separate usage, refusal of a duplicate name, cancellation before release and worker loss during a streamed response. The direct probe uses no interpreter. The group probe holds eight concurrent requests, checks both overflow admissions, then completes nine siblings while keeping the first task pending. It checks all ten notices and the parent and child token counts. Allow enough memory for eleven resident workers. Inspect the guest's memory events as well as the reported result.

The variable probe checks a clean shutdown, a failed interpreter startup, named omissions, corrupt state and no replay. Its extended run kills eight session processes immediately after their durable tool result. Use `--trusted-dill` with the supported package to check object recovery, revocation and file preservation. Use `--missing-dill` in a clean environment without it. The direct variable test checks writer exclusion, delayed changes, folder binding and data limits. Its extended run needs 550 MiB of free scratch space.

The notice recovery probe kills a test worker between persistence and admission of a background result. It checks that a replacement admits the result once and that reopening the conversation never reruns the cell. The external Python test drives the extension protocol on an isolated socket. It checks independent completion order, callback ownership and cancellation during asynchronous cleanup.

The functions probe exercises direct and cell edits, a failed and a successful two-file patch, permission checks, missing Python and a model-visible interpreter restart. The session probe checks 520 retained variables, interrupts, host callbacks and death while a descendant holds the channel. Extended mode also waits for 1,000 short-lived processes and checks retirement of a child that ignores interrupts. Shell mode checks 200 command results, kills a supervised job and checks cleanup when the interpreter dies. The print probe checks lazy startup, operation without an interpreter, bounded output, errors and transcript replay against a synthetic provider.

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
