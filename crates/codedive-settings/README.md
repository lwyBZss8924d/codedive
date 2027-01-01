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

Use `Catalog::models` for the Ctrl+L picker and pass the selected model's `reference()` to `Store::select`. This shares the transaction used by `/model`. The selection stores the provider, ID and up to 20 recent references together. Resolve the effective choice before the next request and on resume. With no usable saved choice the catalog prefers Prime Inference INTELLECT-4, live Prime entries supplied in order through `choice_with_live`, the compiled GLM fallback, provider defaults, then the first eligible entry. Implicit picks exclude Claude Fable.

- Resolution tries a qualified reference, a unique bare ID, then a substring of the ID or display name. Aliases outrank date-suffixed matches. Use a qualified name for ambiguous IDs.
- `/effort` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. A wired `thinkingLevelMap` enables controls even without `reasoning`. Null disables a level. The two highest levels require an explicit mapping. The effective choice searches up then down without altering the preference.
- `/tier` accepts `auto`, `default`, `flex` and `priority`. Saved service tiers also accept `scale`, ignore surrounding whitespace and case, and fall back to `default` for unknown values. `/fast` toggles priority with an empty argument and accepts `on` or `off` explicitly.
- `Catalog::list` supplies the plain table for `codedive model list`. A custom provider can specify `baseUrl`, `api`, `models` and per-ID `modelOverrides`. Each model can override its own endpoint and wire format. Custom API names, optional nulls and video inputs are accepted. The transport decides which APIs it implements.
- `Model::wire` gives the fields that a chat completions request has beside its model, tools and messages. They follow the provider's name or address as in Prime, and `compat` in `models.json` corrects them. `Model::chosen` reads just the description of one configured model, without the rest of the catalog.

## Persistence and trust boundary

`Store::load` combines user `settings.json` and project `.codedive/settings.json`, falling back to `.pi/settings.json` only when the primary file is absent. Objects merge recursively, arrays replace and null overrides leave inherited values intact. Project settings retain precedence after a user preference changes. Missing files are optional. An invalid scope yields diagnostics with a path and one-based line and column. The other scope remains usable.

Both files accept line and block comments and trailing commas. Edits keep the original comments and untouched bytes. Legacy queue, transport, skill, retry and telemetry fields are normalized in memory before merging. Only user settings can set `allowedModels` and `rlmMaxDepth`. Projects may disable telemetry or block images. They cannot opt into telemetry, change its notice or lift image blocking.

The policy subcrate uses total Rattle functions. AnTT checks the decoded key predicate against its UTF-8 specification and proves a rejection lemma for each forbidden key. The loader calls it on every decoded top-level project key before merging, including duplicate and escaped names. Warnings name the blocked key and omit its value.

The same subcrate decides which project root to consult, when to inherit, replace or recurse, label admission, model API precedence, effort rank and support, the level a model gets, and tier admission. It also decides which fields a chat server takes, which limits a listed model has if it names none, what an entry or a `null` in `compat` changes, and how a request names its limit, its thinking level and its instructions. The proved `codedive_settings_core` library handles JSONC parsing, diagnostics, token replacement, scope merging and catalog selection. It supplies the decoded keys, Unicode trim facts and JSON kinds to the policy. The host resolves the paths, reads each file and publishes changes under the writer lock.

Global dotfiles may be links. A project target must resolve within the project root. Use a stable directory hierarchy during reads. Atomic replacement updates the canonical target of a symlink. Other hard links keep their previous snapshot.

`Store::set` takes one top-level key and a complete JSON value. Writers share a stable advisory lock beside the resolved target (up to 200 waits of 20 ms), re-read under lock and replace only the effective token. New keys are appended. A sibling temporary file is synced, renamed and followed by a directory sync. Existing permission bits are preserved and new files use mode 0600. Invalid files are never rewritten. Input files are limited to 4 MiB. Use a local filesystem supporting advisory locks and atomic rename. Every writer must honor the same lock. A process exit releases its kernel lock. An abandoned empty lock directory is recoverable after ten seconds. A held lock remains protected regardless of age.

## Checks

From the repository root with the pinned compiler available, run

```sh
bazel build //crates/codedive-settings/policy:codedive_settings_policy //crates/codedive-settings:codedive_settings_core
bazel test //crates/codedive-settings/policy:settings_policy_test //crates/codedive-settings:settings_test
bazel build //crates/codedive-settings/probe:settings_writer
```

The [mutation gate](../codedive-mcp/README.md#policy-mutation-checks) replays two semantic changes per new settings contract from [the settings matrix](policy/mutations.tsv).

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
