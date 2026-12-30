# Codedive system prompt

`build_prompt(&options, functions, sections)` returns one prompt for a turn.
Give it the active host-function names in registration order. The generated
core lists each name once. An empty table advertises no tools. Optional
feature sections are ordered pairs of a source name and trusted text.

Pass `prompt.text()` to the provider's system field or use
`prompt.system_message_json()` for a chat message. To inspect that exact
snapshot use `render_prompt_inspection(&prompt)` or `render_prompt_json(&prompt)`.
The human report ends with the unchanged system text. JSON exposes `prompt`,
`segments`, `cachedPrefixLen` and `skipped`. Segment offsets and lengths count
UTF-8 bytes in the assembled message, including a context file's heading.
`chars` counts Unicode scalar values. Separators belong to neither adjacent part.

## Session-free command

`prompt_command` takes the same inputs as the provider builder and returns
the report without creating a session. Pass arguments after the subcommand
to `Options::flags`. A standalone target exercises this command with an empty
host table. The shared CLI supplies its actual registry when integrating.

```sh
bazel run //crates/codedive-prompt:prompt_inspect -- prompt --cwd "$PWD" --json
bazel test //crates/codedive-prompt:prompt_test
```

## Assembly and precedence

1. The core or its replacement forms the cacheable prefix. The last
   `--system-prompt` wins. Empty text restores the generated core.
2. Unless `--no-context-files` or `-nc` is set, the settings folder comes first,
   then every directory from the filesystem root through the canonical cwd.
   At each level the first readable UTF-8 file wins, even if empty. Priority
   is `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`. A repeated device and
   inode counts once, including symbolic and hard links. A duplicate winner
   still masks the lower-priority candidates.
3. Feature sections follow context, then the UTC date and working directory.
   Supply a fixed calendar date to `Options::new` for reproducible turns.
4. Repeated `--append-system-prompt` values follow in order, separated by
   blank lines. Disabling context leaves replacement and append sources active.

Both prompt flags accept a literal or an existing file path relative to the
selected working directory. An absolute path is used directly. Missing paths
stay literal. The command chooses the first nonempty `CODEDIVE_HOME` or
`CODEDIVE_STATE_DIR`, falling back to `$HOME/.codedive/agent`.

Codedive also supports optional `settings.json` defaults in that folder and
in the project's `.codedive/agent` folder. The project wins per field. The
keys are `systemPrompt` (string), `appendSystemPrompt` (string or ordered list)
and `noContextFiles` (boolean). Settings strings are literal so a project
setting cannot select another file to open. Explicit flags take priority.
Without a replacement or append source the corresponding `SYSTEM.md` or
`APPEND_SYSTEM.md` is discovered in the project configuration folder first,
then the settings folder.

File reads accept regular files up to 64 KiB each. Context bodies share
256 KiB. Unreadable, malformed or oversized inputs are skipped whole and
reported separately. The final message is limited to 1 MiB. A violation
returns an error before sending a partial prompt. The report contains the
same private context as the request. Treat it as private input.
