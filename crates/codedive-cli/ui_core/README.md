# Terminal and session decisions

The library operates on one decoded key, message, option tail or poll snapshot at
a time. It owns no descriptors, wall clock, worker, terminal or journal.

The running CLI uses `argv`, `events`, `focus` and `layout` in `src/ui.rt`.
The adapter decodes JSON, applies receipt decisions to the reply queue,
updates the editor and schedules terminal I/O. It also handles the newer
`--append-system-prompt`, `--no-context-files` and `-nc` options, preference
replies and configurable key bindings.

## Caller map

The map includes potential callers outside the current terminal integration.

| Module | Existing decision sites | Values the caller retains |
| --- | --- | --- |
| `argv` | `main::run`, `main::help`, `main::print`, `ui::launch`, `ui::screen`, `door::command`, `serve::start` | Original UTF-8 argument slices, paths, terminal probes and output |
| `focus` | `Ui::next_key`, `apply`, `preview_key`, `browse`, `pick`, `selected`, `select_draft`, `roster::Picker` | Decoded `Action`, editor buffers, file completions, scan requests and saved-session identities |
| `events` | `Target::attach`, `Link::send`, `Link::receive`, `Ui::event`, `info`, `submit`, `send`, `lost`, `screen` | JSON decoding, FIFO storage, output bytes, acknowledgement deadlines and link ownership |
| `layout` | `Opening`, `Ui::history`, `Tty::read`, `Tty::draw`, `screen` | File observations, buffers and sampled time. Viewport, scroll and renderer rules can also be checked against the existing display cores. |
| `conversation` | `Chat::idle`, `snapshot`, `request`, `admit`, `park`, `cancel`, `advance`, `poll_turn`, `turn::Preview::push`, `turn::run` | Turn objects, decoded usage counters, persistence, provider replies and UTF-8 boundaries |
| `service` | `registry` address and control checks, `door` launch and supervision, `Peer` queues, `serve::requests` | Socket paths, identity observations, child state, I/O, timers and scheduling |

## Integration order

1. Dispatch entry points before parsing global socket flags. The launcher sees
   the original arguments. For `option`, pass the unconsumed slice including
   its flag. A pair or a resume ID consumes two words. A passive resume consumes
   one. Apply `operand` after removal of the manager's JSON flags.
2. Choose the active surface before interpreting a key. Give the file menu its
   existing priority. A panel pass-through closes the panel and reuses the same
   key. A pending submission allows only an interrupt search.
3. Validate the sequence before updating the cursor. Direct replies consult
   the FIFO head before removal. A direct info message takes its separate
   command and body validation path. A rejected edit keeps its draft.
4. Recompute activity after each operation that may change the foreground
   owner. Persist before publishing a durable completion. A decision to send,
   cancel or launch does not confirm that the effect succeeded.
5. Reset the manager retry index once at disconnect. Rejoin only the recorded
   worker. The manager and worker restart schedules are different.

Keep the existing command and session controls when wiring additional callers. Run
`bash tools/ci/dialect-tests.sh` for the executable subset and verify
`//crates/codedive-cli/ui_core:cli_ui_core_test` with Stage 5 for the contracts.
