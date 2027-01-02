# C01-DOGFOOD

Exercise the [six self-hosting tasks](../../docs/BENCHMARK_SPEC_0_1.md#pillar-1b-behavior-wire-parity-and-self-hosting)
on a standalone Stage-5 build. A run uses a fresh Git repository with a broken
invoice calculation and six disposable copies. Each copy has its own session
manager, worker, private settings, journal and loopback provider. The provider
scripts the model replies. Codedive must perform every tool call, edit, session
transition and terminal update. This measures runtime behavior with repeatable
inputs. It does not measure a model's ability to invent a fix.

## Run one role

Use a dedicated Linux x86-64 container with a private PID namespace, procfs,
glibc with pidfd support, Git, Bash, Python 3 for the fixture tests, and Bun
1.3.14. Run as an unprivileged user with no unrelated jobs, credentials or
writable source mounts. Start it with `--platform linux/amd64 --init --network none
--cpus 2 --memory 4096m`. Mount the pinned compiler inputs read-only. Use the
[CLI build](../../README.md#build-and-test) and [native CPython 3.11
bridge](../../docs/cells.md#use-stock-cpython-311) from the same revision.
Preserve the extension's hard links and private permissions. Bind the declared
candidate SHA to the build log and artifact hashes in the review record.

Run from the checkout containing this harness. Set `candidate` to the full
lowercase Git revision of the **product build**. The harness can be on a later
commit. Set `seat` to the authenticated operator's seat ID from the private
dispatch. Keep receipts outside the checkout.

```sh
bun test bench/dogfood
bun bench/dogfood/dogfood.ts --role builder --seat "$seat" \
  --codedive-bin "$bin" --candidate-sha "$candidate" \
  --python-bin "$python_bin" --cells-lib "$library" --evidence-dir "$out" \
  > "$out/builder.json" 2> "$out/builder.log"
```

The default interpreter is `/usr/bin/python3.11` and the default library is
`$HOME/.local/lib/codedive/cells-311`. The runner requires a reaping init and
only loopback. It uses the existing `TerminalScreen` decoder in
`bench/c01-runner/pty.ts`. Leave the checkout intact. It counts new PIDs still
present after teardown, including any unrelated processes introduced during a
trial. The exit-to-EOF samples cover the manager and piped CLI commands.
Terminal attachments have their own detach and exit checks.

One `dogfood.v2` receipt goes to stdout. Each task writes a short verdict to
stderr. A failed task or open defect makes the command exit 1. Keep that
receipt. Every single receipt has `dogfood_passed: false`. The SHA-256 field
covers the compact JSON serialization of the other fields in emitted key order.
Preserve the original bytes and record a separate file digest for transfer.

Mount a private writable output directory as `$out` so evidence survives
container removal. The runner creates a unique directory there (default parent
`/tmp`). Before deleting scratch it writes owner-only `task-1.json` through
`task-6.json` for **both successes and failures**. If archiving fails it keeps
scratch and reports its location on stderr. Each task's `evidence.archive_sha256`
covers the exact file bytes. Check those digests and the embedded run and task
IDs when reviewing the bundle. The pair verifier uses only operator-supplied evidence directories.
Each task records the candidate SHA and checks the running manager and worker
executables via procfs. The runner hashes the binary, interpreter and extension
again after each trial.

Each file preserves the available original journal bytes in `journal_base64`,
the two final fixture files, command arguments and outputs, loopback request
bodies, subscriber events and terminal frames. Decode the journal and compare
its digest with `journal_sha256`. The archive excludes environment variables,
HTTP headers, provider preflight data, settings and Git internals. It contains
session identifiers and synthetic tool transcripts. Keep it private.

For a separate live API preflight, add `--live-provider` and provide
`DOGFOOD_LIVE_URL` (an HTTP base URL on `127.0.0.1`, including `/v1`) and
`DOGFOOD_LIVE_MODEL` for an already running, trusted local model endpoint
in the same namespace. The CLI asks for an exact `OK` once in print mode.
The preflight requires no embedded key and does not replace any scripted turn.
The default path makes no external API calls.

## What each task requires

| Task | Evidence required |
| --- | --- |
| 1 | A failing shell test, then a native cell reading both files. The answer must identify the operator in `invoice.py` line 2 and the observed failure at `test_invoice.py` line 6. |
| 2 | Native read and edit calls add `test_empty`. The test must fail with the original source, then both tests must pass after a second edit. Compare both files with the expected patch. |
| 3 | Detach a PTY during a held stream. Reattach to the same live worker, observe both halves, compare the four journal messages and verify that same session with `resume --state-dir DIR --task ID --verify`. Require the project, v3 journal header, unchanged bytes, exact last answer and its SHA-256. Exactly two provider POSTs are allowed. |
| 4 | Send 100 turns with a 120 by 36 terminal attached. Count saved answer bytes only. Check the tail, middle, top and return frames using Page Up and Page Down. Type `/compact`, check the manual checkpoint, and inspect the next request for the summary and retained tail. A split turn can require a second summary. |
| 5 | Validate the live shell, child and grandchild parentage. Cancel and check all three PIDs disappeared. Kill the streaming worker via its owned pidfd. Require automatic replacement under the same manager, retained history and a clean new turn. |
| 6 | Two concurrent subscribers must agree on the entire sequenced history. The fixture checks its configured run-specific HTTP header, must receive one `tools/list` and return JSON-RPC error `-32603`. Require `isError: true`, the exact local `MCP RPC error` diagnostic and original server argument in both subscribers, the journal and the next provider request. Reject the remote message in the tool output, journal or model context. Check byte-preserving refusal of malformed JSON and the `INVALID_JSON` envelope, a subsequent successful tool call and durable journal entries. |

The original failures were a smoke-only ID check (`managed-session-verify`)
and a missing dispatch (`managed-mcp-inventory`). Keep both in the ledger.
The corresponding negative controls in `dogfood.test.ts` reject substring
matches. Run `bun crates/codedive-cli/probe/inventory.ts "$bin"` separately
on Linux to check pagination, filtering, explicit stdio environment mappings,
missing sources and isolation from unrelated inputs.

The pair verifier compares the archived actions with their outcomes, including
worker rosters, ordered terminal evidence, provider messages and saved roles.
Skip, waiver and synthetic markers anywhere in structured evidence disqualify
the run. Quoted tool output remains content. Resealed negative fixtures exercise
these checks independently of digest mismatches.

## Close defects and verify a pair

Keep the full defect ledger across trials. For each issue, commit a regression,
save its failing and passing evidence, and use the same `--defects FILE` JSON
array in both final runs. Each closed row contains `id`, `task`, `status` set
to `closed`, and a `regression` object with these fields.

| Field | Meaning |
| --- | --- |
| `commit`, `path`, `test` | Full Git commit that changed the test, repository-relative path, and case name present there and at the candidate |
| `red_sha256`, `green_sha256` | Distinct SHA-256 digests of the failing and passing evidence |

Both known issues are required even if omitted from the input. Preserve new
failures and review the complete ledger against earlier receipts. Run the
following in a checkout with the candidate and regression Git objects.
The independent non-founder verifier repeats the run with `--role verifier`
and their own `--seat` on the identical binary, interpreter, bridge and harness.
The runner trims and lowercases the non-empty ID, then seals its UTF-8 SHA-256
as `seat_sha256`. Both receipts must have distinct, valid lowercase digests.
The three founding seats may build but cannot verify. Receipts without seat
or inventory evidence must be rerun.

```sh
bun bench/dogfood/dogfood.ts --verify-pair "$out/builder.json" "$out/verifier.json" \
  --candidate-sha "$candidate" --codedive-bin "$bin" \
  --builder-evidence "$builder_archive" --verifier-evidence "$verifier_archive"
```

Set each archive argument to its transferred directory containing the six
original task files. Use the approved build revision and executable as the
independent pin. The verifier checks all twelve archive digests, observations,
journal chains, process identities and task evidence. Receipt-only and v1
submissions fail closed. Only a clean, distinct 12/12 pair yields `dogfood_passed: true` for the
[C01 manifest](../c01-scorer/score.ts). A missing, corrupt, mismatched or
failed receipt yields false and exit 1. Code can import `verifyDogfoodPair`
from `dogfood.ts` and pass the two parsed objects in builder-first order plus
a third argument `{candidate_sha, binary_sha256, builder, verifier}`. The last
two fields are archive directories. A successful `dogfood.pair.v2` verdict
includes the candidate SHA, binary digest, count and both receipt digests.
The digest binds a declared ID to the receipt. Independent review must match
it to the authenticated dispatch and check build provenance, the complete
defect history and the actual red and green evidence before adopting the result.
