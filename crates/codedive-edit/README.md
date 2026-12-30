# Session file tools

`//crates/codedive-edit:codedive_edit` provides three host functions. Construct one
`ReadLedger::new(workspace_path)?` per session and retain it across calls. The
workspace is a trusted directory on a local Unix filesystem. The crate uses
Rattle's standard library and `codedive_json`. It starts no processes.

Use `ReadLedger::confined(workspace_path)?` to restrict read grants, edits,
patch sources and destinations, and interrupted-stage cleanup to the canonical
workspace. Query the policy with `ledger.is_confined()`. The default `new`
still permits external files. Both modes expand `~/` before checking paths.
Aliases above or naming the root work. Read and edit allow internal symlink
targets and parent steps that resolve inside. Patch keeps its stricter rules
even for new directories. This limits ledger operations only. It does not
isolate a cell's own filesystem access or prevent concurrent directory moves.

## Calling the tools

`tool_definitions()` returns a JSON document containing the common tool array.
Pass a function name and the JSON argument string to
`ledger.dispatch_tool(name, args_json)`. A successful document contains
`content[0].text` for the model and `details.diffs` for the UI. Each diff has
`path` and `diff` fields. Forward an error as a tool failure or a cell exception.
The dispatcher rejects extra and duplicate keys, including `INVALID_JSON`.

| Function | Example arguments |
| --- | --- |
| `read` | `{"path":"one.txt","offset":1,"limit":20}` |
| `edit` | `{"path":"one.txt","old_str":"beta","new_str":"gamma"}` |
| `apply_patch` | `{"patch":"*** Begin Patch\n*** Update File: one.txt\n@@\n-alpha gamma\n+done\n*** End Patch"}` |

`read` numbers lines starting at 1. By default it starts at the first line
and stops at the end or 65,536 output bytes. `max_bytes` can lower this cap.
It rejects NULs and invalid UTF-8. A slice fingerprints the whole file.

For cell reads, call `record_read_bytes(path, bytes)` with the exact complete
bytes observed before text decoding. When only a path is available, call
`record_external_read(path)` synchronously at the successful read boundary.
It snapshots the current file. Do not call it later when an edit arrives.
Neither hook is exposed to the model.

`edit` requires a matching prior snapshot. The dispatcher also accepts
`old_string` and `new_string`, or `oldText` and `newText`. It counts overlapping
occurrences and normalizes line breaks for the search. Exactly one match
is required. The model receives a short confirmation or patch summary.
Only the UI receives numbered changes, capped at 64 KiB per file. Adds
and deletes report line counts without reproducing the file.

## Patch and filesystem rules

- V4A supports Add, Update, Move to, Delete, optional first `@@`, seek hints,
  append-only hunks and `*** End of File`. Each hunk searches the original
  file from the preceding match onward. The first matching tier wins, and
  multiple matches at that tier fail. Tiers compare exact lines, trimmed
  ends, trimmed edges, then Unicode compatibility and punctuation.
- Edit freshness uses a SHA-256 digest of the observed bytes. Patch works
  from current contents and hunk context, independently of the read grant.
  Published replacements refresh the ledger.
- Paths may be absolute, relative, or start with `~/`. Read and edit resolve
  symlinks and parent components to the canonical path. Reads permit hard
  links. Patch rejects parent components, final symlinks and symlinks within
  the workspace, but accepts aliases naming the workspace itself. Writes
  reject multiply linked targets.
  The macOS checker conservatively folds names for alias checks.
- Parse and check all paths, source files, permissions and hunks before
  staging. Missing destination directories are created during staging.
  Unchanged context retains its exact bytes. Inserted lines use the first
  line ending, defaulting to LF. Changed patch hunks terminate a missing
  final newline. Pure moves retain it as-is. Replacements preserve the BOM
  and Unix mode and group. Owner, ACLs and extended attributes are not copied.
- Cooperating writers lock the workspace directory where supported. Linux uses pinned
  directory descriptors through procfs. Darwin opens with `O_NOFOLLOW_ANY`.
  Keep the directory tree stable during commit. External writers that ignore
  the lock can still race an individual check and rename.
- Each write uses an exclusive same-directory temporary file, a complete
  write, mode restoration and file sync. Recheck the full plan, rename each
  file, sync its directory and remove move sources and deletions last.
  Atomicity is per file. After a commit-time failure, inspect the workspace
  before retrying. Earlier renames, an old move source, newly created
  directories or interrupted temporary files may remain. Session open and
  commit reclaim interrupted stages from locked, per-stage workspace journals
  after verifying their device, inode and random name. Keep the workspace
  writable and trusted. Unsupported directory locks and syncs reduce
  concurrency and durability guarantees.

## Verification

Run `bazel test //crates/codedive-edit:edit_test`. The tests cover the four
Row 23 attempts via the cell hook and named tool calls, and Row 24's invalid
and valid two-file patches. CLI integration requires a host that binds the
ledger to its session.

For the crash check, build `//crates/codedive-edit:crash_writer` and run the
following external verifier from the checkout root. The Rattle test program
creates a fresh `trial` directory, repeatedly alternates a single edit and
a two-file patch, and flushes a progress line before each round. The parent
waits for a complete round, varies the delay, kills the writer and checks
all three files before disposing of that workspace.

```sh
python3 - <<'PY'
import pathlib, random, select, signal, subprocess, tempfile, time

writer = pathlib.Path("bazel-bin/crates/codedive-edit/crash_writer").resolve()
expected = [c * 16384 + b"\n" for c in (b"A", b"B")]
rng = random.Random(180023)
seen = set()
for i in range(1000):
    with tempfile.TemporaryDirectory() as tmp:
        with subprocess.Popen([writer], cwd=tmp, stdout=subprocess.PIPE, bufsize=0) as child:
            try:
                def boundary(line):
                    if not select.select([child.stdout], [], [], 15)[0]:
                        raise TimeoutError("writer blocked")
                    if child.stdout.readline() != line:
                        raise RuntimeError("writer exited early")
                boundary(b"0\n")
                start = time.monotonic()
                boundary(b"1\n")
                duration = time.monotonic() - start
                time.sleep(rng.random() * min(.05, duration * 1.75))
                child.kill()
                status = child.wait(timeout=15)
                assert status == -signal.SIGKILL
            finally:
                if child.poll() is None:
                    child.kill()
        root = pathlib.Path(tmp) / "trial"
        files = [(root / n).read_bytes() for n in ("one", "two", "three")]
        assert all(data in expected for data in files), i
        seen.add(tuple(data[0] for data in files))
assert (65, 65, 65) in seen and (66, 66, 66) in seen
print("1000 kills, 3000 intact files")
PY
```

## Unicode data

`src/unicode.rt` uses the Unicode 17.0 compatibility decompositions and
combining classes. The table is generated by iterating Unicode scalar
values in order, using `unicodedata.normalize("NFKD", c)` for nonidentity
decompositions outside Hangul and `unicodedata.combining(c)` for nonzero
classes. Hangul is decomposed algorithmically. Normalization affects only
comparison keys.

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```
