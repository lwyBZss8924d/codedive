# Factory files

`codedive_factory::run` accepts the command arguments, a personal machines
directory and an optional repository machines directory. It returns the
command output or a diagnostic. It never starts an agent, interpreter or
machine. The standalone probe uses `$CODEDIVE_HOME/machines` (default
`~/.codedive/machines`) and optionally reads `$CODEDIVE_MACHINES_DIR` first.

Build and exercise the six file operations with the repository toolchain.

````sh
bazel test //crates/codedive-factory:factory_test
bazel build //crates/codedive-factory:factory_probe
probe="$PWD/bazel-bin/crates/codedive-factory/factory_probe"
work="$(mktemp -d)"
export CODEDIVE_HOME="$work/user"
cat > "$work/MACHINE.md" <<'END'
---
name: outline
description: Prepare a short outline.
version: 1
---
```machine-spec
{"nodes":[{"id":"plan","subagent":{"prompt":"Plan the review."}}]}
```
END
"$probe" import "$work/MACHINE.md"
"$probe" list --json
"$probe" export outline --out "$work/export.md"
cmp "$work/MACHINE.md" "$work/export.md"
"$probe" convert outline --out "$work/outline"
"$probe" validate "$work/outline" --json
"$probe" compile "$work/outline"
````

## Machine directories

Set `format = 1`, a lowercase hyphenated name, positive version and description.
Declare states in file order. The directory reader supports dotted tables,
inline tables, strings, decimal numbers, booleans, arrays, comments and rubric
arrays of tables. It handles the Factory subset of TOML. Dates, multiline
strings and alternate integer bases are outside that subset. Each text file
is limited to 4 MiB. Syntax and schema errors include a one-based line.

```toml
format = 1
name = "check"
version = 1
description = "Check a proposed change."

[params]
topic = { type = "text" }

[states.review]
entry = true
agent = { prompt = "review.md" }
outputs = { approved = "bool" }
route = { on = "approved", true = "finish", false = "revise" }

[states.revise]
agent = { prompt = "revise.md" }
next = "finish"

[states.finish]
agent = { prompt = "finish.md" }
```

Use `{{topic}}` in a Markdown prompt. Pass `--param topic=example` or
`--param topic=@file` to compile. Validation permits an unbound required
param. Compilation binds and type-checks values, builds emit contracts and
rewrites placeholders. Python declarations are checked from the named source
file and compiled to import metadata. Referenced files must resolve inside
the directory.

## Stored machines

A stored Markdown document has a name and description in frontmatter and
one fenced `machine-spec` JSON object. Compile returns the checked v1 JSON
for this form. Import validates the same bytes it installs and can replace
a personal Markdown entry. Export creates a new file. A machine directory
takes precedence over Markdown in the same folder.

Both formats require a path from an entry to every state. Agent names must
be distinct after trimming and must leave generated names available. For
example, `worker` reserves `worker-i1` and `worker-a2`.

Conversion expands DAG edges, writes prompts and validates a staged directory
before publishing it to a new path. Guards, named harness agents, Python
imports and bound parameters require manual translation. Keep the library
and destination parent directories trusted and stable during publication.

## Proof boundary

`factory_policy` specifies the decisions on entry and reached counts, terminal
resident states, port compatibility and first-entry requirements, exact route
coverage, agreement between join sets and incoming edges, and placeholder
binding. A join compiles to a single transition with all its sources.
The contracts assume the parser and graph walk supply accurate facts.
Executable tests cover those inputs and file operations. The policy makes
no claim about scheduling, runtime termination or filesystem atomicity.
