# CLI automation

This package operates on borrowed arguments, billed usage, clock readings,
discovered files and decoded hits. Its two targets can be checked independently.

```sh
bazel build //crates/codedive-cli/automation:codedive_cli_automation
bazel test //crates/codedive-cli/automation:cli_automation_test
```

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
* Pass the complete schedule argv to `parse_schedule`. Store the original
  `at` argument with its parsed UTC milliseconds. The store assigns IDs and
  checks that new deadlines are in the future. Serialize each transition
  through `job_step` with the persistent dispatch claim. A true flag means
  enqueue once using the job ID for deduplication. `list_json` takes a
  snapshot and selects pending jobs by session.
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
