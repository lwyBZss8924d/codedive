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
| Alt+B, Alt+F | Move by words or runs of punctuation |
| Ctrl+W, Alt+Backspace | Kill the previous word |
| Alt+D, Alt+Delete | Kill the next word |
| Ctrl+U, Ctrl+K | Kill to line start or end. Ctrl+U clears a nonempty @ filter first |
| Ctrl+Y, Alt+Y | Yank the latest kill, then rotate through earlier kills |
| Ctrl+-, Ctrl+_, Super+Z | Undo |
| Ctrl+Shift+Z, Super+Shift+Z | Redo |
| Ctrl+Z | Request application suspend |
| F1–F12 | Leave the draft unchanged |

Legacy terminals encode Ctrl+J and LF identically. Use the explicit Kitty key
code to distinguish them. A recognized Alt chord takes precedence over an
unexpired Escape. Invalid UTF-8 becomes the replacement character. A paste
between CSI 200~ and CSI 201~ is one undoable edit. CRLF and CR become LF.
Control bytes in the paste stay data and never trigger an editor event.

Consecutive kills accumulate in reading order, including line breaks.
Alt+Y replaces only the previous yank and works immediately after Ctrl+Y
or Alt+Y. Undo keeps the ring. Typing groups edits at whitespace boundaries.

`apply` returns an optional `Event` for submit, follow-up, stop, suspend or quit.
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
the target would fall inside it. A tab is drawn as three spaces. Zero-width
characters outside a visible cluster take no cell and are not drawn. Control
characters, direction overrides and orphaned combining marks are drawn as `?`.
The stored text never changes. Terminal fonts and shaping can vary.

Visible clusters keep their joiners and variation selectors. Emoji and flags
use two cells. A trailing ZWJ temporarily restores the base character's width
until the next pictograph arrives. For other clusters, count the first visible character and
add one cell for each following Thai or Lao AM vowel or halfwidth sound mark.
The renderer decomposes U+0E33 into U+0E4D U+0E32 and U+0EB3 into U+0ECD
U+0EB2. Visible private-use and unassigned characters use one cell even in
wide CJK ranges.

Pass only visible lines to `render::Renderer::present`. It clips at cluster
boundaries and updates damaged rows. Enable synchronized updates (mode 2026)
only after checking the terminal capability. Call `invalidate()` after another
writer changes the screen.

### Rebuilding the property tables

Use the [Unicode 17.0.0 UCD](https://www.unicode.org/Public/17.0.0/ucd/).
Start each code point at zero. Strip comments and read the inclusive ranges
from each file. Combine the following fields in a 16-bit word.

| Source | Bits and values |
| --- | --- |
| `auxiliary/GraphemeBreakProperty.txt` | 0–3 encode Other, CR, LF, Control, Extend, ZWJ, Regional_Indicator, Prepend, SpacingMark, L, V, T, LV, LVT in order from 0 |
| `DerivedCoreProperties.txt` | 4–5 encode InCB None, Consonant, Extend, Linker in order from 0. Set bit 10 for Default_Ignorable_Code_Point |
| `emoji/emoji-data.txt` | Set bits 6, 8, 12 and 13 for Extended_Pictographic, Emoji_Presentation, Emoji_Modifier and Emoji respectively |
| `EastAsianWidth.txt` | Set bit 7 for W or F. Apply the file's wide CJK defaults first, then let explicit entries override them |
| `extracted/DerivedGeneralCategory.txt` | Set bit 9 for Cc, Cs, Cf, Zl or Zp, bit 11 for Mn or Me and bit 14 for Cn or Co |

Store the first 128 words directly. Compute Hangul syllables U+AC00–U+D7A3
as wide LV at offsets divisible by 28 and wide LVT otherwise. In the remaining
ranges, group consecutive equal nonzero words, starting a new table at
U+10000. Pack each run as `(flags << 42) | (exclusive_end << 21) | start`
in ascending order in `src/text/properties.rt`. Check the boundaries against
the 766 cases in `auxiliary/GraphemeBreakTest.txt` from the same release.

## Tests

With the repository's pinned Rattle checkout and compiler available, run

```sh
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-tui:editor_test
```

The tests replay every split of recorded input and check the editor, picker,
Unicode boundaries and renderer. The paste benchmark starts with a prepared
1 MiB bracketed input and includes decoding 4 KiB chunks, applying the edit
and computing the final row and column. The test prints microseconds.
