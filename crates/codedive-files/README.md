# Codedive workspace files

This crate supplies the editor's file menu and the request builder's text attachments.
It has no terminal, provider or Git process dependency.

## Opening the menu

Start `spawn_walk(workspace, batch_size, publish)` on project open. Its callback
runs on the worker. Copy the visible rows from `session.search("", 20)` to the
view when the first batch arrives. This lets a bare `@` use the published page
without waiting for another worker message. Return false to cancel. The handle
returns the index built so far. Start a new session for a changed workspace.

Embedders with their own worker can open `FileWalkSession::new(root)` and
call `step_batch(n)` until `done()`. Each step examines at most n entries.
Ignored entries, directory boundaries and open failures also use batch slots.
The first level is published before descent. A single read cursor and a FIFO
of pending directories keep traversal breadth first. An empty batch can
precede more work. Check `skipped()` and `truncated()` for incomplete results.

Use `index.suggestions(buffer, cursor_byte, limit)` to search the active token.
The offsets are UTF-8 byte offsets. On ENTER, replace the draft and caret with
the result of `accept_completion(buffer, cursor_byte, selected_path)`. A file
leaves room for the next word. A directory retains its slash and the cursor
stays inside any closing quote. Both forms preserve the reference in the draft.

The empty menu prioritizes visible shallow directories. Typed search folds
ASCII case and ranks exact basenames, prefixes, segment boundaries, substrings
and ordered subsequences. A typed relative path gets prefix priority. Ties
favor visible entries, shallower paths and lexical order. The limit is 128
rows. Every complete group of 64 paths has byte and hashed trigram bitmaps.
A missing trigram only rules out contiguous matches. The short tail is
immediately searchable before its group fills.

## Scope and limits

The supplied directory is the walk root. Rules start with its
`.git/info/exclude`, then each directory's `.gitignore`. Later matches win
and ignored directories are pruned. Patterns support negation, anchoring,
directory suffixes, byte wildcards, bracket ranges, escapes and globstars.
There is no global Git configuration, external gitdir lookup or file watcher.
Links, nonregular files, control-character names, non-UTF-8 names and
`.git` are excluded. An unreadable or oversized rule file stops that subtree.
Limits are 256 KiB per rule file, 4 MiB of rule payloads per walk, 128 levels,
200,000 entries and 16 MiB of path spelling. The index reports retained
buffer capacity with `storage_bytes()`. It excludes allocator overhead,
transient queries and the walk queue.

`expand_references(workspace, extra_roots, prompt)` returns bounded text blocks
followed by the unchanged prompt. Relative references use the workspace.
Absolute references must stay under a supplied root. Only grant additional
roots that may be shared with the provider. Parent traversal, symlink
components, ignored entries, missing files and binary content are skipped.
The result reports attachment names, skipped references and truncation.
Directory listings are sorted and shallow. Limits are 32 references, 4,096
bytes per path, 2,048 entries per listing, 64 KiB per file or listing and
256 KiB for the combined attachment prefix. Use a stable checkout or an OS
sandbox for hostile concurrent writers. Path checks and file identity checks
cannot atomically lock a changing directory tree.

## Checks

Run `bazel test //crates/codedive-files:files_test` with the pinned toolchain.
The performance test creates 50,000 files in a temporary project. It reports
the cold first session, the first lookup after publication, the median time
through the first page for nine fresh sessions including the cold one, a
full walk, queries and retained index bytes. The test checks a 5 ms budget
for the initial lookup and median first page, a tenfold gap to the full walk,
15 ms for the indexed filename query and 24 MiB for retained index buffers.
