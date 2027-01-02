# Package resources

This crate supplies the package commands, the first-request inventory and a
standalone Linux x86-64 driver. The shared CLI and cell runtime can call
`Store::command` and `Store::inventory`. The driver uses the same functions.

## Try it offline

Use the pinned Rattle setup in the repository README. The Row 63 probe makes
a temporary example and a local Git repository. It updates both, exercises
all five switches, checks the first request and diagnostics, and uses
`find` to check removal. It preserves a separate chat and the source trees.

```sh
harness=workspace/harness-tooling/repo-harness-cli
"$harness" bazel test //crates/codedive-packages:packages_test
"$harness" bazel build //crates/codedive-packages:packages_probe
probe="$PWD/bazel-bin/crates/codedive-packages/packages_probe"
"$probe" row63
```

For a package in `./tools` with a `skills/review/SKILL.md` file, try the
following commands from its parent directory.

```sh
"$probe" package install ./tools
"$probe" package list
"$probe" config
"$probe" config ./tools skills/review/SKILL.md off
"$probe" package update ./tools
"$probe" config ./tools skills/review/SKILL.md on
"$probe" request
"$probe" package remove ./tools
```

Use `git:./repository`, `git:file:///path/to/repository` or a public HTTPS
Git URL to clone a repository. An optional `#branch` or `#tag` selects the
ref. An update clones again. A bare directory snapshots its working files.
Use `npm:./folder`, `npm:./archive.tgz` or `npm:./archive.tar` for local npm
packages containing `package.json`. Archives need standard tar headers,
regular files and directories under `package/`. Extended headers, links,
registry resolution and lifecycle scripts are unsupported.

## Scope and storage

The user selects a trusted absolute state directory with `CODEDIVE_HOME`,
then `CODEDIVE_STATE_DIR`, defaulting to `~/.codedive`. Add `--local` to
install, configure or remove a package for the current canonical project
directory. List, config listing and update see both visible scopes by
default. Add `--local` to restrict them to this project. An update without
a source refreshes each matching package in order.

The private `packages/` directory holds each snapshot, source, project
identity and disabled paths together. Project settings cannot create a
receipt. Discovery reads only installed receipts. A caller resolving
settings must pass the declaring scope and `explicit = false` to
`Store::install`. A project declaration then fails before any child or write.
Only explicitly requested local packages can contribute project resources.

The store locks the state directory during commands. Refresh builds an
inactive tree, validates discovery, then publishes its receipt by rename.
An acquisition or validation error preserves the previous tree and
switches. Removal needs only the source identifier and scope. It deletes
the matching package directory, including both slots, and drops an empty
package store. Keep original sources outside the store. A busy store
returns an error. Refreshes are atomic per receipt, with no transaction
across packages or guarantee against disk failure.

## Discovery and cells

A `package.json` with a `pi` object selects resources through its `skills`,
`prompts` and `themes` arrays. Omitted arrays contribute nothing. Without
that object, scan `skills/`, `prompts/`, `templates/` and `themes/`. A root
`AGENTS.md` supplies context independently. Use the paths shown by `config`
as switch keys, including `AGENTS.md` and `python:skills/review/src`.

* Skill directories stop at `SKILL.md`. A scan root also accepts loose
  Markdown. Skills need a nonempty frontmatter description. The reader
  supports plain and quoted scalars and simple folded or literal blocks.
  Invalid skills produce separate warnings and leave healthy entries usable.
* Templates use Markdown and themes use JSON paths. Files are sorted.
  Manifest patterns support `*`, `?`, `**`, `[a-z]`, `{a,b}`, `!`
  exclusions and exact `+` and `-` overrides. The syntax is that of Prime
  Agent. A malformed pattern fits nothing, and an entry without `*` and `?`
  is a plain path. The ignore reader accepts basic path patterns and
  negation in `.gitignore`, `.ignore` and `.fdignore`. Matching uses bytes.
* `request` writes JSON containing system text, prompt paths, theme paths
  and a Python manifest. Warnings go to stderr. Use `request --python`
  only when CPython is ready. For an enabled user skill with
  `pyproject.toml` and `src/<module>/__init__.py`, the manifest gives the
  module name and absolute `src` path for the cell's `PYTHONPATH`. Hyphens
  become underscores. Either switch can suppress the export. Project
  skills never export code. The caller imports the module in its cell.

Snapshots accept up to 4,096 entries and 64 MiB, with a directory depth
limit of 32. Text reads are limited to 1 MiB per file. Hidden entries,
`node_modules` and bytecode caches are skipped during discovery. Install
only trusted user packages. Their Python code runs with the cell's access.

## Verification boundary

`package_policy` specifies admission, per-component activation, Python
export and pointwise deletion of the selected package's state. The policy
and library have proof targets. Filesystem behavior is checked with
fixtures. The hosted driver calls `codedive_sys::monitor_entry` before
parsing commands and uses supervised argument vectors for Git, gzip and
the cleanup check. Its Linux process backend is outside the proof.
