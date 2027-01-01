# Codedive system prompt

Call `build_prompt(&options, functions, sections)` once per session. Reuse the
result across turns, including after midnight, to preserve the provider cache.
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

The CLI builds its message with `session_prompt`, which adds the Python guide
and the skills that fit the tools of the session. `codedive prompt` shows it.
`prompt_command` takes the inputs of `build_prompt` and returns the report
without creating a session. Pass arguments after the subcommand to
`Options::flags`. A standalone target exercises it with an empty host table.

```sh
bazel run //crates/codedive-prompt:prompt_inspect -- prompt --cwd "$PWD" --json
bazel test //crates/codedive-prompt:prompt_test
```

## Assembly and precedence

1. The core or its replacement forms the cacheable prefix. The last
   `--system-prompt` wins. Empty text restores the generated core.
2. Unless `--no-context-files` or `-nc` is set, the settings folder comes first,
   then every directory from the filesystem root through the canonical cwd.
   At each level the first existing candidate masks all lower-priority names,
   even if empty or skipped. Priority is `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`,
   `CLAUDE.MD`. A settings path also visited as an ancestor counts once.
   Distinct paths keep their own positions even when linked to the same file.
3. Feature sections follow context, then the UTC date and working directory.
   Supply a fixed calendar date to `Options::new` for reproducible sessions.
4. Repeated `--append-system-prompt` values follow in order, separated by
   blank lines. Disabling context leaves replacement and append sources active.

Both prompt flags accept a literal or an existing file path relative to the
selected working directory. Explicit paths may also name FIFOs, including
shell process substitutions such as `--system-prompt <(printf 'Read first')`.
The writer must close its pipe. An absolute path is used directly. Missing
paths stay literal. `--cwd` accepts `~` and `~/...` relative to `HOME` and
rejects an empty argument. The command chooses the first nonempty `CODEDIVE_HOME` or
`CODEDIVE_STATE_DIR`, falling back to `$HOME/.codedive/agent`.

Without an explicit flag, discovery looks for `SYSTEM.md` and `APPEND_SYSTEM.md`
independently in the project's `.codedive/agent` folder, then the settings
folder. An inaccessible project configuration directory leaves the global
files available. Prompt assembly ignores `settings.json`.

Automatic discovery accepts regular files only. Each file or explicit pipe
has a 1 MiB limit. Context bodies share 4 MiB in discovery order.
Unreadable, malformed or oversized inputs are skipped whole and reported
separately. The final message is limited to 8 MiB. A violation
returns an error before sending a partial prompt. The report contains the
same private context as the request. Treat it as private input.
