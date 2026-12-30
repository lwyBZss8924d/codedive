# Scroll a v3 session

`Pager::open(path, height)?` opens one append-only session file read-only.
The height is 1 through 256 messages. The initial window follows the tail.
Use `view().rows` for the visible messages in chronological order and
`view().live` for an optional streaming line. The combined length fits the
height. `view().text()` joins the preview strings for comparison. Send
untrusted message text through the terminal renderer before displaying it.

* Bind Page Up, Page Down, Home and End to the corresponding `Key` values.
  `key` returns true for a new picture. Home reads the first page directly.
  End returns to the current tail. A short first page does not borrow
  rows from the following page.
* Pass answer chunks to `stream`. After the writer commits the complete
  message and its LF, call `committed()?`. Both report whether to repaint.
  A pinned view excludes the live line and keeps the loaded messages.
  Page Up while following a stream includes the row displaced by the
  live line on the next older page.
* Reopen on file replacement or a rewrite. The pager expects an immutable
  committed prefix. It rejects an observed truncation, a bad v3 header
  or a malformed committed row reached while paging. It never repairs
  an unterminated tail.

The reader caches one 16 KiB block. A reverse page starts at the previous
page's exclusive boundary and assembles split records before decoding them
with `codedive_message::SessionRow`. Non-message records do not consume
display slots. No transcript index or page history is retained. A record
over 1 MiB fails the read. A text preview holds an 8 KiB UTF-8 prefix and
a clipping flag. The live line holds the most recent 8 KiB at a character
boundary. The pager follows file order, without reconstructing branch trees.

## Checks

```sh
bazel test //crates/codedive-scroll:scroll_test
bazel run //crates/codedive-scroll:scroll_probe
```

The probe writes 5,000 numbered messages with metadata, text blocks and
non-displayed thinking. It checks every number in reverse, streams and
commits a new answer on another thread in the middle, then checks End and
Home. On Linux it reads VmRSS from `/proc/self/status` at the end, middle
and top and requires a spread strictly below 10 MiB.

AnTT checks the capacity predicate, half-open page boundaries, Home origin
and whole-view selection. The interval lemmas establish no overlap and
coverage on each side of a shared boundary. The pin lemma composes across
successive deltas. In separate scratch copies, change `count < height` to
`count <= height`, replace the reverse range with `(found, found)`, swap
the two origins or swap the saved and live choices. Each mutation must fail
the theorem step. File reads, record decoding, traversal and actual RSS
are exercised by the tests and probe.
