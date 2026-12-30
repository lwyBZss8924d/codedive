# Context compaction and side questions

This Rattle library works on Prime v3 JSONL rows. The host supplies a model, the
system prompt and tools, a transport and a single durable session writer. The
library has no model credentials or file handles.

## Main turns

Create one `Arc<Mutex<Session>>` with `Session::new(rows)`. Use the complete
append log with unique row IDs and parents before children. The high-level API
follows the last row. Use `messages` and `plan` with a leaf ID for other branches.

1. Append the user prompt once and mirror the successful write with `Session::appended`.
2. Call `turn` with the model's `Room`, `Settings` and a `TurnIo` implementation.
   Give `request` the normal provider configuration. Send each `summarize` request
   without tools, using its system text, user text and completion budget.
3. Persist the returned assistant row through the normal session writer. Provider
   failures can arrive as an HTTP error pair or an assistant error row. A context
   rejection gets one recovery attempt per turn. The retry rebuilds the request
   from the new boundary, keeping the pending prompt exactly once.

An automatic check uses Prime's threshold and the latest measured usage plus
later messages. All-zero usage is treated as missing so an unmetered conversation
still grows. `compact` accepts `/compact` and optional focus text even when automatic
checks are disabled. Route commands before recording ordinary user messages.

The checkpoint stores the cumulative summary, first retained ID and parent.
A subsequent summary uses only the previous summary and newly retired rows.
A turn split can require two summaries. Tool calls stay with their results.
`TurnIo::stamp` allocates a fresh ID and timestamp. `append` receives one
newline-terminated row while the session is locked. It must return success only
after durable append and must never reenter the lock. Reconcile an uncertain
write against disk before retrying. No old line is rewritten.

## Side stream

Call `btw` with `/btw question` and a separate `SideProvider`. Consume `deltas`
and call `join_with_usage` outside the lock. Read the completion's `answer`
and append its optional `cost_row` through the session writer even on provider
failure. This row totals all attempts, including tool retries. Use `join` for
answer-only callers. The worker gets an owned request snapshot
including the pending prompt and earlier completed side exchanges. Its provider
streams text and returns the complete assistant row. Tool calls get local errors.
A successful answer automatically joins the current side thread in memory.
`close_side` clears it and invalidates late completions. The main writer never
receives a side exchange.

## Verification

Run `bazel test //crates/codedive-compact:compact_test` with the pinned Rattle
toolchain. AnTT checks strict boundary progress, the one-shot recovery transition
and separation of the two histories. Tests also cover replay, failed writes and
two streamed questions while a main request is held open.
