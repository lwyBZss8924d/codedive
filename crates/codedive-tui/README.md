# Terminal input and rendering

This Rattle library owns the draft and screen state. Its caller owns terminal
modes, polling, viewport layout, filesystem snapshots and submission.

## Input loop

Keep one `keys::Decoder` and one `editor::Editor` for the session. Pass each
read to `Decoder::feed` and pass every resulting action to `Editor::apply`
in order. When `awaiting_escape()` is true, arm the terminal's escape timer.
On timeout, deliver the actions from `flush()`. A short read alone never
ends a key. An unfinished bracketed paste stays pending across timeouts.

| Input | Effect |
| --- | --- |
| Enter, CR or LF | Submit the draft |
| Alt+Enter | Submit a follow-up |
| Shift+Enter or explicit Kitty Ctrl+J | Insert a newline |
| Escape | Stop, retaining the draft |
| Ctrl+D | Delete forward, or quit on an empty draft |
| Left, Right, Backspace, Delete | Move or edit by extended grapheme |
| Home, End, Ctrl+A, Ctrl+E | Go to the current line's start or end |
| Up, Down | Keep the target cell column, then browse history at the outer lines |
| Ctrl+P, Ctrl+N | Browse history directly and recover the draft on return |
| Alt+B, Alt+F, Ctrl+W | Move by whitespace-delimited words or delete the preceding word |
| Ctrl+U, Ctrl+K | Delete to line start or end. Ctrl+U clears a nonempty @ filter first |
| Ctrl+Z, Ctrl+_, Ctrl+Y | Undo or redo edits |
| F1–F12 | Leave the draft unchanged |

Legacy terminals encode Ctrl+J and LF identically. Use the explicit Kitty key
code to distinguish them. A recognized Alt chord takes precedence over an
unexpired Escape. Invalid UTF-8 becomes the replacement character. A paste
between CSI 200~ and CSI 201~ is one undoable edit. CRLF and CR become LF.
Control bytes in the paste stay data and never trigger an editor event.

`apply` returns an optional `Event` for submit, follow-up, stop or quit.
`text()` borrows the UTF-8 draft, `cursor_byte()` gives the byte offset and
`position()` gives the zero-based logical row and display column before
wrapping. Supply `picker_query()` to `FilePicker::search` for the @ menu.
Directory candidates retain their trailing slash. Large snapshots use
trigrams to reject impossible hits before verifying the actual substring.

## Unicode and output

`text` uses Unicode 17.0 extended grapheme boundaries (UAX #29) and a terminal
width policy based on East Asian Width (UAX #11) and emoji properties.
The [Unicode data license](LICENSE.unicode.txt) covers the embedded tables.
A wide glyph occupies two cells. Vertical motion stops before a glyph when
the target would fall inside it. Renderer placeholders occupy one cell
without changing the stored text. Terminal fonts and shaping can vary.

Pass only visible lines to `render::Renderer::present`. It clips at cluster
boundaries and updates damaged rows. Enable synchronized updates (mode 2026)
only after checking the terminal capability. Call `invalidate()` after another
writer changes the screen.

## Tests

With the repository's pinned Rattle checkout and compiler available, run

```sh
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-tui:editor_test
```

The tests replay every split of recorded input and check the editor, picker,
Unicode boundaries and renderer. The paste benchmark starts with a prepared
1 MiB bracketed input and includes decoding 4 KiB chunks, applying the edit
and computing the final row and column. The test prints microseconds.
