# Codedive stdio MCP

This Linux x86-64 crate manages user-configured programs. The library provides
the registry, command parser, direct tool and cell adapters, and one MCP
connection pool per chat. The standalone management binary exercises the
command without a chat or provider account.

## User settings

`Registry::from_environment()` reads the first nonempty `CODEDIVE_HOME` or
`CODEDIVE_STATE_DIR`, falling back to `$HOME/.codedive/agent`. A host can
instead supply a trusted absolute user directory to `Registry::user`. Its
`settings.json` is the sole source of server definitions. Never supply a
project path, workspace-supplied environment or merged settings document.
Project settings cannot add or override a server. Ancestor aliases such as
the macOS temporary directory are supported. Links in a scoped
`.codedive/agent` path must resolve under its canonical root. The settings
and lock files themselves must be regular files with a single link.

```json
{
  "mcpServers": {
    "notes": {
      "type": "stdio",
      "command": "notes-server",
      "args": ["--stdio"],
      "env": {"LABEL": {"env": "NOTES_LABEL"}},
      "enabled": true,
      "startupTimeoutMs": 20000,
      "callTimeoutMs": 60000
    }
  }
}
```

```text
codedive mcp add NAME [--force] [--cwd DIR] [--env CHILD=SOURCE]... -- COMMAND [ARGS...]
codedive mcp list [--json]
codedive mcp get NAME [--json]
codedive mcp remove NAME [--json]
```

Use `--json` before the command separator for JSON acknowledgements.
Arguments after the separator are literal. List and get print summaries.
The typed `mcp_get` also exposes the configuration. Keep secrets out of
command arguments. Only the names of environment references are stored.
The host forwards HOME, PATH, TMPDIR, TEMP, TMP, SystemRoot and WINDIR
when present, plus explicit mappings. An absent mapped source is an error.
Bare commands resolve against absolute PATH entries. The working directory
defaults to the workspace. Relative directories and executable paths resolve
against the workspace and effective working directory respectively.

The settings reader accepts JSONC comments and trailing commas. The stdio
list skips URL, HTTP, SSE and other transports. Their entries remain intact,
even when a stdio add with `--force` or a remove names them. Tool arguments
and wire messages still require strict JSON.

Writers lock the stable `settings.json.lock` file before reading the current
document. Contention gets ten attempts 20 ms apart, then `Busy`. Each edit
changes the selected entry in the original text, syncs a private sibling
file and renames it atomically. If a crash leaves
`.settings.json.mcp-new`, check for an active writer and preserve any needed
contents before removing the stale file. Settings are limited to 4 MiB.

## Embedding

The host must handle `codedive_sys::monitor_entry()` before parsing arguments,
returning immediately on `Ok(true)` and propagating errors. See `src/main.rt`.
Build one `McpManager::new(registry, workspace)` per chat. Run synchronous
dispatch on that chat's worker. There is no global lock. The direct adapter
accepts named JSON arguments. The cell adapter also accepts positional arrays.

| Host function | Direct input | Cell input |
|---|---|---|
| `mcp.list_tools` | `{"server":"notes"}` | `["notes"]` |
| `mcp.call_tool` | `{"server":"notes","tool":"find","arguments":{"q":"ä"}}` | `["notes","find",{"q":"ä"}]` |

Pass the function and input to `direct` or `cell`. The return value is JSON.
The first use starts the program, initializes the connection and fetches all
advertised tool pages under one 20-second deadline. The server version string
may be empty or absent. Servers without a tools capability expose an empty list
and receive no discovery calls. Discovery rejects repeated cursors,
duplicate tool names and more than 25 pages. Optional `enabledTools` limits
the inventory and `disabledTools` always wins. Both filters apply to calls.
The manager rereads the entry before use and retires removed or changed
servers. Each subsequent request has a 60-second default deadline. An idle
list-change notification triggers rediscovery before the next tool call.

Each newline-delimited frame and the combined discovery payload are limited
to 8 MiB. Stdout is a JSON-RPC channel. Stderr is drained and discarded.
A failed call is never replayed. Structured results take priority over text.
Tool failures are typed errors. Raw diagnostics are excluded from errors.

Call `shutdown()` to check cleanup. Drop also requests termination and reaping.
The system monitor owns the process group, allows 250 ms after TERM and
escalates to KILL. Cleanup time is additional to the operation deadline.
The underlying supervisor launch has its own control-channel timeout. A
program that deliberately leaves the group needs OS sandbox containment.
Only configure programs trusted to run with the user's privileges.

## Verification

Both transports use `codedive_mcp_codec` for JSONC, direct and cell arguments,
handshake and frame decoding, inventory and output. The stdio library
`codedive_mcp_core` handles line framing, registry edits and server configuration.
Rattle checks both libraries independently of the host. The stronger
behavioral guarantees apply to the `#[total]` functions in `codedive_mcp_policy`.
Their AnTT contracts cover the exact four revisions, numeric ID correlation,
reply and method classification, edit conflicts, server and tool admission,
and reflection and bearer guards. Callers supply parsed fields, map membership
and byte-match facts. The codec checks collisions before insertion.

The hosted targets depend on glibc through `codedive-sys` and disable proof
claims. The integration binary handles monitor mode and starts real Rattle
echo and stall fixtures. Supply these two synthetic variables to test mapping
and isolation. It also uses GNU timeout as a foreground process-group wrapper.

```sh
bazel build //crates/codedive-mcp:codedive_mcp_core
bazel test //crates/codedive-mcp/policy:mcp_policy_test //crates/codedive-mcp:mcp_codec_test
bazel test //crates/codedive-mcp:mcp_test
MCP_UNLISTED=fixture VISIBLE_SOURCE=allowed bazel run //crates/codedive-mcp:mcp_integration
bazel run //crates/codedive-mcp:mcp_cli -- mcp list --json
```

### Policy mutation checks

Use the pinned Linux x86-64 Stage-5 compiler and the checked core from the
same build. In Bash, `stage` is the compiler's `build/stage5` directory,
`core` is the path to `core.contracts` in Bazel's output, with the folders of
the other libraries beside its own, and `logic` is the directory produced
by the compiler's `logic` step. Pass that step's original `--logic-hashes FILE`
and ordered `--logic NAME=FOLDER` pairs in the `logic_flags` array. Use
absolute paths. The runner also needs GNU coreutils and rustup with
`nightly-2025-09-03`.

```bash
out=$(mktemp -d)
for unit in mcp settings; do
    bash crates/codedive-mcp/policy/mutations.sh "crates/codedive-$unit/policy" \
        "$stage" "$core" "$logic" "$out/$unit" "${logic_flags[@]}" || exit 1
done
```

Each matrix names the function, polarity, original body fragment and
replacement. The runner checks a fresh baseline theorem and its MIR typing,
then reuses only the contracts for each edited body. Every case gets a new
output directory. Both the dialect control and Stage-5 bodies must compile.
Only a failure on the named function's return postcondition counts. Each
family produces `receipt.sha256` binding the inputs, baseline and case hashes.
The test executables are separate from these library theorem checks.
