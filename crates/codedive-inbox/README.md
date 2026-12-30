# Session inbox

One `Tree` belongs to a trusted supervisor in a private local directory.
Register the root first, then add children with a known parent. Session IDs
are permanent within the tree. A newly registered session never inherits
an old broadcast. Use a fresh directory for a different tree.

## Host interface

* Bind a verified worker identity with `Tree::inbox`. Give the worker only
  that handle. `send(to, key, text)` accepts a different tree member or
  `all` for every other current member. Choose a stable key per logical
  request. Retries return the original ID, even after acknowledgement.
  Reusing a key for different input fails.
* `Tree::command(client, key, &["send", id, text])` handles the shell wire
  request. The supervisor supplies the authenticated client and request
  ID separately. Each recipient grants at most one exact client ID.
  An empty grant denies external sends. A client cannot broadcast or
  choose a session identity in the command.
* Use `Mode::settings` with `{"agentInbox":{"mode":"pull"}}` or `"push"`
  when registering the receiver. The default is push. An idle worker can
  call `wait_for_turn` or call `start_turn(idle)` from its event loop. Only
  a push recipient can claim an automatic turn. A pull recipient sees
  `notice()` with a count and reads explicitly with `read()`.
* Hold the `Delivery` while accepting its message. Commit `ack()` **after**
  durable admission. Until then a consumer lock excludes other readers.
  A lost acknowledgement can be checked by ID with `retry_ack`. If a
  process dies before ack, the next reader receives the same ID. Use that
  ID to deduplicate any external effect across this recovery window.
* `status(text)` trims and replaces a roster note. It accepts 1–512 UTF-16
  code units, matching Prime's progress limit. `notes()` lists the latest
  nonempty values. A note creates no inbox entry or wake.

The supervisor owns authentication, process startup and model requests.
The CLI and daemon can call this library without starting another service.

## Storage and checks

The tree lock serializes roster changes, sends, broadcasts and cursor
updates across processes. Writers sync a private staging file, atomically
rename it and sync the directory. Recovery ignores abandoned staging
bytes and rejects invalid records or cursors. One ordered envelope log
retains acknowledged messages for retry comparison. Capacity is 128
members, 16,384 envelopes, 64 KiB per message and 8 MiB per snapshot.
The store reserves cursor space and refuses over-capacity sends. Retire
a full tree explicitly. Keep the private parent under the owner's control.

AnTT checks routing, wake conditions, the progress limit, ordered append
and monotonic head-only acknowledgement. Filesystem durability, locking
and identity binding are runtime checks. With the pinned toolchain, run
the following from the repository root in Bash.

```sh
set -eu
bazel test //crates/codedive-inbox:inbox_test
bazel build //crates/codedive-inbox:inbox_probe
p=bazel-bin/crates/codedive-inbox/inbox_probe
"$p"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
d="$tmp/tree"
"$p" "$d" init
"$p" "$d" parent wait >"$tmp/turn" &
pid=$!
"$p" "$d" left status working
"$p" "$d" parent notes
"$p" "$d" left post right a sibling
"$p" "$d" left post all b broadcast
wait "$pid"
grep -Fx 'turn 2 broadcast' "$tmp/turn"
"$p" "$d" right poll | grep -Fx idle
"$p" "$d" right notice
"$p" "$d" right read | grep -Fx 'read 1 sibling'
"$p" "$d" right read | grep -Fx 'read 2 broadcast'
CODEDIVE_REQUEST_ID=cli31 "$p" "$d" send parent MSG31
CODEDIVE_REQUEST_ID=cli31 "$p" "$d" send parent MSG31 | grep -Fx 'duplicate 3'
"$p" "$d" parent poll | grep -Fx 'turn 3 MSG31'
"$p" "$d" parent poll | grep -Fx idle
```

The fixture binds `parent` and `left` in push mode and `right` in pull
mode. Only `parent` grants the local shell access. The fixture's worker
selector is for testing inside this private tree. The `hold` operation
claims a push for ten seconds without ack, allowing a restart check.
