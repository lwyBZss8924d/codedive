# Terminal input and rendering

The caller owns terminal modes, polling, viewport layout, filesystem snapshots
and submission. Keep one `keys::Decoder` and one `editor::Editor` per session.
Pass reads to `feed`, then send each action to `apply` in order. Arm the escape
timer only when `awaiting_escape()` is true. On timeout, deliver `flush()`.
A short read never ends a key. Set `decoder.kitty` when enhanced keys are active.
A CSI ? flags u reply also enables Kitty LF handling.

| Input | Effect |
| --- | --- |
| Enter, CR, legacy LF | Submit, or replace a preceding backslash with a newline |
| Shift+Enter, Kitty LF or Ctrl+J | Insert a newline |
| Alt+Enter | Queue a nonblank follow-up |
| Escape | Clear the selection or stop with the draft intact |
| Ctrl+D | Delete forward or quit on an empty draft |
| Left, Right, Backspace, Delete | Move or edit by extended grapheme |
| Home, End, Ctrl+A/E, Super+Left/Right | Go to a line boundary |
| Ctrl+Home/End, Super+Up/Down | Go to a document boundary |
| Ctrl+Up/Down | Move by paragraph |
| Up, Down | Keep the goal column, then browse history or move to the line boundary |
| Ctrl+P/N | Browse history directly |
| Alt+B/F, Ctrl or Alt with Left/Right | Move by word or punctuation run |
| Ctrl+T | Transpose two graphemes on this line |
| Ctrl+], Ctrl+Alt+] | Jump forward or backward to the next character typed |
| Shift+arrows, Shift+Home/End | Extend a selection |
| Super+A, Ctrl+Shift+A | Select all |
| Super+X or Ctrl+X, Super+C or Ctrl+Shift+C | Cut or copy to the kill ring and emit `Event::Copy` |
| Ctrl+W, Alt+Backspace | Kill the previous word |
| Alt+D, Alt+Delete | Kill the next word |
| Ctrl+U, Ctrl+K | Kill to line start or end. Ctrl+U clears a nonempty @ filter first |
| Ctrl+Y, Alt+Y | Yank, then rotate earlier kills over the last yank |
| Ctrl+-, legacy Ctrl+_, Super+Z | Undo |
| Ctrl+Shift+Z, Super+Shift+Z | Redo |
| Ctrl+Z | Request application suspend |
| F1–F12, Page Up/Down, Insert | Leave the draft unchanged |

Draw the byte range from `selection()` in `text()` and send `Event::Copy` to the
clipboard. Handle submit, follow-up, stop, suspend and quit events in the caller.
`cursor_byte()` is a UTF-8 offset. `position()` gives the zero-based logical row
and cell column before wrapping. Pass `picker_query()` to `FilePicker::search`
for the @ menu. Directory results retain their trailing slash.

History keeps 100 trimmed entries, skipping blanks and adjacent duplicates.
Browsing preserves edits until submission. Sending a recall restores the unsent
draft. Consecutive kills accumulate in reading order. Undo preserves the ring.
Typing groups edits at whitespace boundaries. A bracketed paste is one edit
even across timeouts. CRLF, CR and tmux Ctrl+J become LF. Other control bytes
stay data. Invalid UTF-8 becomes the replacement character.

## Unicode and output

The [editor policy](policy/specs/Lib.antt) checks byte offsets against
Rattle's UTF-8 boundary and range definitions. It clamps to the greatest
valid cut at or below a requested byte. Movement checks both endpoints,
and a selection returns the ordered, nonempty range in either direction.
Completion rejects invalid offsets before changing the draft. Grapheme
segmentation still determines the movement distance and snaps joined
clusters. See the [shared proof and mutation checks](../codedive-session/policy/README.md).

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
