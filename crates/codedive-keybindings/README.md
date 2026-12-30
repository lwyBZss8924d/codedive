# Interactive settings and keybindings

This standalone Rattle library models the 26 settings and 104 actions of
Prime Agent v0.10.10. The probe accepts two explicit configuration
directories. Each can contain `settings.json` and a `themes` directory.
Only the user directory supplies `keybindings.json`. No account is needed.

```sh
bazel test //crates/codedive-keybindings:keybindings_test
bazel build //crates/codedive-keybindings:keybindings_probe
```

## Driving the probe

Run `keybindings_probe USER_DIR PROJECT_DIR` and send one command or decoded
chord per line. For example, type the five characters `enter` to select a
row. The probe starts with an empty prompt.

| Input | Effect |
| --- | --- |
| `/settings` | Open General. Tab, Shift+Tab or 1–5 switch tabs. Each tab keeps its filter and selection. |
| `/settings img` | Find matching labels across all tabs. The filter accepts ordered subsequences and multiple words. |
| `/set editor-padding 2` | Save one choice and display its effective value. |
| `/hotkeys` | Show the active keys, action descriptions and IDs. Unbound actions are omitted. |
| `/reload` | Close the menu, reread settings, themes and user bindings, and report any diagnostics. |
| `/key ctrl+d` or `ctrl+d` | Dispatch a chord. By default this exits at the empty prompt. |

In the menu, type characters to filter, use Backspace to edit and Up/Down
to navigate. Left/Right cycle inline values. Enter or Space activates a
setting. Service tier, thinking, warnings and theme open a list. The theme
selection previews immediately. Escape cancels the preview or closes the
menu. The defaults for navigation, confirmation and cancellation come from
the active bindings.

`Settings::load` reads project values over user values. Harness refinements
and the search provider stay user-controlled. Either scope can block
images. `Settings::set` locks the user settings file via `settings.json.lock`,
rereads it, replaces one scalar or adds a missing field, then publishes a
synced temporary file by rename. It preserves unrelated bytes, including
comments. A project override still wins after a user preference changes.
Invalid choices, ambiguous target fields and lock contention leave the
active setting unchanged. Configuration files are limited to 1 MiB.

The theme choices start with `prime`, `dark` and `light`. Additional names
come from the stems of `themes/*.json`, with the project searched first.
The menu exposes the active name and accent. A custom theme can supply
`colors.accent` as an RGB hex value, a variable from `vars` or a palette
index. The calling UI owns the full palette and terminal painting.

## User bindings

```jsonc
{
  "app.exit": "ctrl+q",
  "app.interrupt": ["f5", "ctrl+shift+i"],
  "app.model.select": [],
  "tui.editor.cursorWordLeft": ["alt+left", "ctrl+left"],
}
```

See [actions.rt](src/actions.rt) for the complete registry. A current ID
wins over its legacy name. Modifier order and ASCII letter case are immaterial.
Non-ASCII characters keep their exact spelling, so `Ctrl+ı` and `Ctrl+I`
are different keys. The modifiers are Ctrl, Shift, Alt and Super. Esc and
Escape are equivalent. The guide calls the characters `|` and `/` Pipe and
Slash so they cannot be mistaken for column or shortcut separators.
Emergency shortcuts use names you can enter directly, such as `Ctrl+Up`
for the up arrow key and `Ctrl+↑` for the literal arrow character.
Single characters, named navigation keys and function keys are accepted.
A string or list replaces the action's defaults. An empty list disables
an ordinary action. A malformed entry keeps its defaults while valid
siblings apply. Diagnostics identify duplicate entries, repeated chords
and competing claims. Newly assigned keys displace defaults only in the
same editor or agents scope. Ordinary explicit claimants remain visible together.

Interrupt, clear, prompt cancel and exit require valid nonempty
replacements. By default Ctrl+C interrupts and a second consecutive Ctrl+C
exits. Exit loses any keys shared with interrupt or clear. If none remain,
Ctrl+D is reserved for exit and removed from interrupt and clear. An empty
clear binding then regains Ctrl+C. A direct swap of the two keys works.
`Bindings::reload` builds one table from a JSON or JSONC object. A missing
file restores defaults. An unreadable file, bad syntax or a non-object
leaves the previous table intact. Start with `Bindings::default()` so a
broken startup file leaves working emergency keys.

## Row 13 smoke check

Run in Bash from the checkout after building. The FIFO keeps the same
process alive across the file edit. Only temporary files are used.

```bash
(
set -eu
probe=bazel-bin/crates/codedive-keybindings/keybindings_probe
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/user" "$tmp/project"
printf '%s\n' '{"theme":"prime","quietStartup":false}' >"$tmp/user/settings.json"
printf '%s\n' '{"theme":"dark"}' >"$tmp/project/settings.json"
echo '{' >"$tmp/user/keybindings.json"
mkfifo "$tmp/in" "$tmp/out"
"$probe" "$tmp/user" "$tmp/project" <"$tmp/in" >"$tmp/out" 2>"$tmp/err" &
pid=$!
exec 3>"$tmp/in" 4<"$tmp/out"
read -r -t 10 line <&4
test "$line" = ready
grep -q keybindings.json "$tmp/err"
printf '/settings theme\n/set quiet-startup true\n' >&3
read -r -t 10 line <&4
test "$line" = 'Display | theme | Theme | dark'
read -r -t 10 line <&4
test "$line" = 'quiet-startup = true'
printf '%s\n' '{"theme":"prime","quietStartup":true}' | cmp - "$tmp/user/settings.json"
echo '{"app.exit":"ctrl+q"}' >"$tmp/user/keybindings.json"
printf '/reload\nctrl+d\nctrl+q\n' >&3
exec 3>&-
read -r -t 10 line <&4
test "$line" = 'keys reloaded'
read -r -t 10 line <&4
test "$line" = 'tui.editor.deleteCharForward app.tree.filter.default'
read -r -t 10 line <&4
test "$line" = quit
wait "$pid"
)
```

AnTT checks the override, collision, default retention, dispatch, publication and
single-row decisions in [policy.rt](src/policy.rt). The publication rule
selects old or staged state pointwise with one decision. The parser,
chord grouping, filesystem effects and menu behavior have executable
tests. The shared CLI, raw terminal decoding and daemon are separate
integration points.
