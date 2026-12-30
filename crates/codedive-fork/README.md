# Fork and navigate a v3 session

`codedive_fork::Tree` opens a JSONL session, indexes row IDs and follows the selected leaf back to the root. A new prompt after navigation creates a branch in the same file. A fork creates a separate file.

Build and run the offline command from a configured Rattle checkout.

```sh
workspace/harness-tooling/repo-harness-cli bazel build //crates/codedive-fork:fork_policy //crates/codedive-fork:fork_probe
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-fork:fork_test
probe=bazel-bin/crates/codedive-fork/fork_probe
"$probe" --resume ./chat.jsonl /fork
"$probe" --resume ./chat.jsonl /fork 2 --submit 'Try another approach'
"$probe" --resume ./chat.jsonl /clone
"$probe" --fork ./chat.jsonl --submit 'Continue in a separate chat'
"$probe" --resume ./chat.jsonl /tree
"$probe" --resume ./chat.jsonl /tree "$answer_id" --submit 'Take this branch'
"$probe" --resume ./chat.jsonl /tree label "$answer_id" 'Working version'
"$probe" --resume ./chat.jsonl /tree clear "$answer_id"
```

Use an existing session file and an entry ID from the `flatNodes` list. A bare ID resolves inside the agent's `sessions` directory under `CODEDIVE_HOME`, `CODEDIVE_STATE_DIR` or the default `~/.codedive`. File paths are explicit. The probe writes JSON to stdout, including the selected file, leaf ID, editable text and the chat messages for a request. It does no network I/O. The shared command dispatcher is a separate integration point.

| Operation | Selection and persistence |
|---|---|
| `/fork` | Lists user prompts in file order, numbered from 1. Choosing one returns its text to the editor and copies the path ending at its parent. The first prompt can yield a header-only file. The library also accepts a prompt ID. |
| `/clone` | Copies the current path through its leaf, including the final answer. |
| `--fork` | Copies the active branch into the current project's context. Preserves the original fork log across repeated copies and drops source Git state. The probe uses the source directory. The library accepts a target directory. |
| `/tree` | Lists every row with its current label. Selecting an answer retains it. Selecting a user or custom message opens its text for editing at its parent. Selecting the current leaf leaves it alone. |
| `/tree label` and `/tree clear` | Append a label row with `targetId` and a string or null. The latest change in file order wins, including changes made from other branches. |

## Integration

After a turn settles, transfer the existing Step 5 writer into `Tree::attach`, or call `Tree::resume` to read a saved file. Use `Tree::active` for original v3 rows and `Tree::context` for the print transport's comma-terminated chat history. The latter renders user text and images and successful or length-limited assistant text. Tool-aware providers should consume the original rows. Step 5's linear history would include siblings and can warn about a disconnected row when opening a branched file for its lease.

Navigation changes the cursor in memory. Use `--submit` in the same probe invocation to persist the choice. In a running session, the next `submit`, `push_message` or `label` links its new row to that cursor. Resume starts at the last committed row. A copied path carries current labels for retained targets. Removing intermediate label rows reconnects the affected parent links in the copy.

Use a trusted private local directory. Managed writes in `sessions` acquire the Step 5 Linux lease. Standalone files use a nonblocking file lock. Every append checks the snapshot and file identity, opens in append mode and syncs the row. Copies use a private, exclusively created staging file and publish a complete file with a no-replace hard link. Each header names the canonical source path in `parentSession`. A torn final row, duplicate ID, cycle, missing parent or invalid label target prevents loading. Repair is separate. Files are limited to 256 MiB. After an I/O failure inspect the saved file before retrying.

## What the checks cover

The `fork_policy` contracts require the original end offset for an append and prove that the old bytes remain a prefix. A copy requires a fresh, distinct file, offset zero and a matching parent header. The projection loop proves equality to a recursive walk over descending row positions. Only a match advances the cursor to a strictly earlier parent. The loader validates that each non-null parent names an earlier row.

The file tests check these inputs and effects at the storage boundary, including source equality, branch isolation, retained labels, writer exclusion and stale snapshots. The projection test compares every leaf of all 720 ordered six-row forests with a separate parent lookup. The live Step 5 lease test requires Linux procfs.
