# CLI preferences

The library has no file, terminal, session or network effects. Its inputs are the
decoded catalog, preference values and key events. The settings store owns
locking, JSONC parsing, lossless user-file updates and publication. The existing
`Bindings` decoder owns keybindings JSONC and chord normalization.

## Integration boundary

Pass the trimmed line to `words` and its two results to `command`. Open a picker
for `Pick` or `Settings`. Use `header` with the current query and `row` for each
visible entry. Filter `Catalog::models()` in order using `visible` on the full
reference or name. Keep the ID intact even when it contains a slash. In settings
use `label` and the effective boolean. General defaults to quiet startup off,
Editor to emoji shortcodes on. A present `.codedive/settings.json` takes the
place of `.pi/settings.json`. Missing project values inherit from the user.

The event loop can use the following calls at its existing I/O boundaries.
`hits` is the filtered list before this key, `shown` is the displayed flag,
and `keys` is a persistent `Bindings` initialized with its defaults.
Map Up and Down to Ctrl+P and Ctrl+N after decoding terminal sequences.

```rust
let (verb, arg) = words(line);
let action = command(verb, arg);
match action {
    Action::Pick | Action::Settings => ui = open(action),
    Action::Reload => status = reload_status(keys.reload(agent).is_ok()),
    Action::Effort | Action::Tier => {
        let (key, token) = change(action, arg, false);
        store.set(key, &token)?;
    }
    _ => {}
}

let index = ui.cursor;
match step(&mut ui, ch, hits.len()) {
    Action::Select => store.select(&catalog, &hits[index].reference())?,
    action @ (Action::Quiet | Action::Emoji) => {
        let (key, token) = change(action, "", shown);
        store.set(key, &token)?;
    }
    _ => {}
}

let action = resolve(byte, keys.keys("app.exit"), keys.keys("app.clear"), repeated);
let choice = catalog.choice(&store.load().settings).ok_or_else(invalid)?;
let m = &choice.model;
let capable = m.reasoning || m.thinking_level_map.values().any(Option::is_some);
let fields = project(&m.provider, &m.id, capable, &choice.effort, &choice.tier, responses);
```

Use the settings row count (zero or one) in place of the model count on
settings tabs. `Select` is valid only for the saved index. `Store::select`
writes the provider, ID and recents atomically. `selection` gives the minimal
model and optional provider delta for a session snapshot. For toggles, apply
only the returned key to the user store. `writeback` specifies the effect
on each raw member, including opaque siblings. Never save the merged document.

Resolve exit on the empty prompt before editor bindings. Clear the repeat bit
on reload and intervening input. Use the same request projection after a live
edit and resume. Omit absent options, encoding effort under `reasoning` for
Responses and as `reasoning_effort` for completions. Use the transport's JSON
encoder for strings. Service tier defaults to `default` on OpenAI, Codex and
OpenRouter. Other providers omit it.

Pass effective thinking support to `project`. A model with `reasoning: false`
can still support effort through a non-null entry in `thinkingLevelMap`.
For example, if only `xhigh` is mapped and the saved level is `high`, use the
catalog's resolved `xhigh` on both APIs. An all-null map alone enables nothing.

## Verification

```sh
bazel build //crates/codedive-cli/preferences:codedive_cli_preferences
bazel test //crates/codedive-cli/preferences:cli_preferences_test
```

The contracts cover the transitions over decoded values. The tests also
exercise real JSON parsing, replay from persisted values and all 256 byte
values after rebinding. CLI wiring and end-to-end terminal parity are separate.

## Interactive use

Open the model picker with `/model` or Ctrl+L on an empty prompt. Search by
name or reference, move with the arrows, and press Enter to select. Use
`/model next` or `/model prev` to cycle compatible models. Set a level with
`/effort high` or `/thinking high`, or use `/effort next` and `/effort prev`
to cycle supported levels. Set a service tier with `/tier flex`.

A live change requires an idle session with an empty queue and no pending shell
notices on either route. Child sessions that start later use the new choice.
Earlier ones keep theirs, and a child can change its own as soon as it has its first task. Selections keep the current
provider, endpoint and chat completions format. An offline keyless local
manager can use the configured provider's matching catalog entries. A
replacement worker checks the chat's private preference checkpoint against
the catalog and route before loading queued work. This preserves acknowledged
changes even before the first answer and leaves other sessions' startup
pins alone. The display keeps those edits for a worker replacement in the
same chat. After `/new`, `/clear` or a switch to another chat, it checks the
first snapshot against the original terminal flags before sending a prompt.
An ordinary resume starts a new supervision lifetime. For the
local proxy it restores a changed model only when the last assistant message
and the saved user selection agree. Project settings never supply credentials.

In `/settings`, press 1 for General or 4 for Editor. Filter by typing,
toggle with Enter and use Escape to clear the filter or close the panel.
`/reload` reads the user keybindings again. For example, setting
`{"app.exit":["ctrl+e"]}` replaces Ctrl+D on an empty prompt. A nonempty
editor retains its normal cursor shortcuts.
