# Settings and model selection

Pass a trusted user directory and the project root to `Store::new`. The host supplies installed models to `Catalog::new`. The store reads the optional user `models.json` with `Store::catalog`. The catalog handles model metadata only. The caller supplies credentials to its transport.

```rust
let store = Store::new(user_dir, project_root);
let mut snapshot = store.load();
let catalog = store.catalog(&installed, &mut snapshot.diagnostics);
let table = catalog.list();
store.command(&catalog, "/model", "example/second")?;
store.command(&catalog, "/effort", "high")?;
let next = catalog.choice(&store.load().settings);
```

Use `Catalog::models` for the Ctrl+L picker and pass the selected model's `reference()` to `Store::select`. This shares the transaction used by `/model`. The selection stores the provider, ID and up to 20 recent references together. Resolve the effective choice before the next request and on resume. No model is selected if the catalog is empty or the requested reference cannot be resolved.

- Resolution tries a qualified reference, a unique bare ID, then a substring of the ID or display name. Aliases outrank date-suffixed matches. Use a qualified name for ambiguous IDs.
- `/effort` accepts `off`, `minimal`, `low`, `medium`, `high` and `xhigh`. Non-reasoning models use `off` without discarding the saved preference.
- `/tier` accepts `auto`, `default`, `flex` and `priority`. `/fast` toggles priority with an empty argument and accepts `on` or `off` explicitly.
- `Catalog::list` supplies the plain table for `codedive model list`. A custom provider can specify `baseUrl`, `api`, `models` and per-ID `modelOverrides`. Each new model can override its own endpoint and wire format.

## Persistence and trust boundary

`Store::load` combines user `settings.json` and project `.codedive/settings.json`, falling back to `.pi/settings.json` only when the primary file is absent. Objects merge recursively, arrays replace and null overrides leave inherited values intact. Project settings retain precedence after a user preference changes. Missing files are optional. An invalid scope yields diagnostics with a path and one-based line and column. The other scope remains usable.

The policy subcrate uses plain Rattle contracts. AnTT checks the runtime predicate against its UTF-8 specification and proves a rejection lemma for each forbidden key. The loader calls it on every decoded top-level project key before merging, including duplicate and escaped names. Warnings name the blocked key and omit its value. Tests cover decoding, merge, filesystem operations and model selection outside the proof boundary.

`Store::set` takes one top-level key and a complete JSON value. Writers share a stable advisory lock on `settings.json.lock`, re-read under lock and replace only the effective token. New keys are appended. A sibling temporary file is synced, renamed and followed by a directory sync. Existing permission bits are preserved and new files use mode 0600. Invalid files are never rewritten. Input files are limited to 4 MiB. Use a local filesystem supporting advisory locks and atomic rename. Every writer must honor the same lock.

## Checks

From the repository root with the pinned compiler available, run

```sh
bazel build //crates/codedive-settings/policy:codedive_settings_policy
bazel test //crates/codedive-settings:settings_test
bazel build //crates/codedive-settings/probe:settings_writer
```

For the process race, run the following in Bash on Linux. Every writer waits for the others, publishes eight keys and checks the final value of every key.

```bash
(
  set -eu
  dir=$(mktemp -d)
  trap 'rm -rf -- "$dir"' EXIT
  pids=()
  for i in {0..11}; do
    bazel-bin/crates/codedive-settings/probe/settings_writer "$dir" "$i" 12 &
    pids+=("$!")
  done
  status=0
  for pid in "${pids[@]}"; do wait "$pid" || status=1; done
  exit "$status"
)
```
