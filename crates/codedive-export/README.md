# Saved chats and offline export

`codedive_export` is the Rattle library for session list actions and transcript
files. It supplies the command dispatcher and the list subscriptions. The CLI,
daemon and terminal UI can share these operations through one session owner.

## Session owner

Open one `Catalog::open(directory, runtime)` on a private directory of regular
v3 JSONL files. The directory must already exist. Resolve chats by header ID,
even when file names differ. A duplicate ID, malformed envelope or disconnected
parent fails the scan. A failed refresh leaves the previous index intact.

Implement `Runtime::lock(path)` using the owner's worker and lease registry.
Return current activity and a guard that serializes writes, starts, stops and
lease changes for that path until dropped. The registry must also handle a
new import path. Return an error for unknown ownership. Deletion checks both
flags under this guard immediately before validating and unlinking the file.
Archive records durable state and never grants permission to delete.

Use `watch(all, query)` for each open list. Its channel gets an initial snapshot
and one per committed catalog change, in revision order. Snapshots contain
summaries in ID order. The default view hides archived chats. Use `all` to
include them. Search matches decoded message text across the saved file, the
latest title and the working directory, ignoring case. Call `refresh()` on
external writer or runtime events. Revisions belong to the open catalog and
exhaustion fails before a write. Each client should drain its channel promptly.

## Commands

`command(current_id, input)` accepts an already unquoted command line. The
final name or path may include spaces. List actions can call `change` directly.

| Input | Effect |
| --- | --- |
| `/name Release notes` | Rename the current chat |
| `codedive rename ID Release notes` | Append a v3 name row |
| `archive ID`, `restore ID` | Append a v3 state row |
| `delete ID` | Remove a stopped chat with no live lease |
| `list --all --json`, `search release` | Return a JSON object with revision and sessions |
| `/export notes.html` | Write the current branch as an offline page |
| `codedive session export ID notes.jsonl` | Write the current branch as JSON lines |
| `/import notes.jsonl` | Return `Reply::Opened` with a new ID and file |

Both export forms select the format by extension. The last entry is the leaf.
JSONL follows its parent chain and preserves message JSON, including unknown
fields and number spellings. Import accepts a v3 JSONL export or a complete
v3 log, retains all supplied branches, and restores an archived copy. The HTML
is a reading copy. It renders text, substitutes labels for media and thinking
blocks, and includes no active content or remote dependencies.

Choose an existing destination directory that supports hard links. JSONL exports
must go outside the catalog to avoid a duplicate ID. New files are staged with
mode 0600, synced, then linked without replacing an existing destination.
A new file name always comes from the importer, never from the input header.

## Checks

Run `bazel test //crates/codedive-export:export_test` on Linux x86-64. The
library and test targets enable AnTT proofs. Contracts cover the delete
decision, successor and published revisions, the exact offline markup, and
the byte encoder. A loop invariant connects the encoder to complete text
nodes. The proof by induction excludes raw angle brackets, quotes and scheme
separators from every encoded text node.

The tests exercise real temporary files, the row 41 and 42 command sequences,
an independent receiving thread, stale activity, failure paths, branch
selection, repeated imports, message equality and adversarial markup. Runtime
ownership, filesystem behavior and channel delivery are integration boundaries.
