# CLI automation

This package operates on borrowed arguments, billed usage, clock readings,
discovered files and decoded hits. The runtime connects print and the session worker
to the pure decision functions and the durable schedule store.

```sh
bazel build //crates/codedive-cli/automation:codedive_cli_automation
bazel test //crates/codedive-cli/automation:cli_automation_test
bazel test //crates/codedive-cli/automation:automation_runtime_test //crates/codedive-schedule:schedule_test
```

## Running from the CLI

Use `codedive -p "Start" --goal "Review changes" --goal-token-budget 8000`.
The objective travels as user text. A final line of `[goal: complete]` ends
the loop. Without a token budget the goal can continue until completion or
interruption. A budget crossing allows one summary turn. Only the last
answer is printed. Missing usage stops a budgeted run.

With `--autonomous --autonomous-gate "make test" --autonomous-gate-retries 1`,
the user-supplied shell command runs after each answer. Use only trusted
commands. A retry shares the failed command, exit code and bounded output
with the model. Keep secrets out of the command and its output. A second
failure prints the diagnostic to stderr and exits with status 1. Without a gate, autonomous
mode uses the completion line and stops at `--autonomous-max-turns`.

Use `schedule add ID 'at YYYY-MM-DDTHH:MM:SSZ' -- 'prompt'` for a live
session, `schedule list ID --json` to find its jobs and `schedule cancel JOB_ID`
to remove one. Detach leaves the worker running. An explicit session stop
clears its jobs. A due job waits for its worker to be online and idle.

## Adapter contract

* Give `parse_options` the automation options from print, or the complete
  `prompt --json --model MODEL` command. Keep each value in one argument.
  An absent goal budget means unlimited. An absent turn limit means 12.
  An explicit zero is accepted only for the retry count.
* Bill each answer once before calling `goal_step`. Pass cumulative billed
  tokens, including the first answer. Set `wrapped` when the answer was to
  `Wrap`. For a configured gate, run the command after each answer and pass
  its success and the completed turn count to `gate_step`. Use `render_step`
  for both modes. Send the returned text as a user turn when the exit code is
  absent. Otherwise report the diagnostic on stderr and exit with that code.
* Pass the complete schedule argv to `parse_schedule`. The [schedule store](../../codedive-schedule)
  validates future deadlines and assigns IDs. Its locked `tick_session` persists
  the firing ID before handoff. The worker uses that identity for its durable
  user row so an acknowledgement retry cannot admit the same turn twice.
  `list_json` selects pending jobs by session.
* Give `assemble` the same base, ordered ancestor-to-project layers and
  precedence-ordered skill entries for inspection and chat. Send the first
  return value as the system message or pass both values to `preview_json`.
  Report invalid skill names from discovery separately. Give `expand_skill`
  the initial command word and remaining text. A miss leaves input unchanged.
* Use `search_url(0)` and `search_body` for a Serper POST. A nonzero port
  selects a local fixture. Keep credentials in the transport and out of
  fixture requests. The search adapter in `codedive-skills` owns provider
  authentication and response decoding. `search_result` consumes sanitized
  hits and exposes only the HTTP status on failure.

The [specifications](specs/Lib.antt) define strings as UTF-8 bytes.
The [loop invariants](proofs/Invariants.antt) relate the consumed prefix and
unprocessed suffix to each whole input. The [proof rules](proofs/Lib.antt)
apply to the library and its tests.
