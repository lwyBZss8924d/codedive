# Factory runner

A session can execute the compiled JSON from `codedive factory compile` directly.
The library also accepts a host envelope with the graph in `spec` and the
legacy `nodes` form. It has no dependency on the compiler or a running client.

## Session integration

1. Start with `Session::default()`. Pass the authenticated user's command to
   `command("/factory on")` or `command("/factory off")`. The user's settings
   file may set `factory.enabled` to a literal boolean through `settings(Source::User, ...)`.
   Project settings cannot change the switch. Keep the two sources separate.
2. Map `rlm.factory.run` to `session.run(root, id, compiled, host)`. Use a
   private, existing session directory and a fresh run ID containing letters,
   digits, hyphens or underscores. A duplicate run cannot replace a journal.
   The disabled path returns a permission error before parsing or disk access.
3. The session owns the run independently of the Python client. On session
   restart, restore the user switch and call `session.resume(root, id, host)`.
   The journal provides the original graph, inputs and completed results.
   A finished run returns the same report without calling the host again.

Implement `Dispatcher` against the session's durable task registry. Scope all
keys to the session. Each key has the form `run/state/entry/item`, with
zero-based entry and item indices. A child carries its state spec, run
settings, typed inputs and rendered prompt. For a Python state, its worker
descriptor is in `spec.python` and the prompt is absent. The host owns worker
permissions, model selection, time budgets, retries within an admitted task,
resident lifetimes and actual execution. The runner never evaluates worker
code or starts a service.

* `submit` durably admits a key once. `collect` waits for that key and returns
  the JSON object of emitted ports. Keep the result available for recovery.
* If a durable intent has no recorded result, `lookup` must distinguish
  `Accepted` (collect the same child) from authoritative `Absent` (submit it).
  `Unknown` returns `WouldBlock`. Reconcile that key before resuming.
  The default lookup returns `Unknown`. Exactly-once external effects require
  a durable, idempotent host. A filesystem log alone cannot settle a lost reply.
* `settled` is an optional progress notification after a new durable
  settlement. Recovery can reconstruct the report without this notification.

## Execution and recovery

States enter in graph order. All matching ordinary transitions reserve
entries before joins. A join requires distinct, settled, idle sources and
a fresh vector of source entry numbers. Guards support `exists`, `eq`, `ne`,
`gt`, `gte`, `lt`, `lte`, `contains` and dotted object paths. Missing values
fail the guard. Branches are deterministic. State entries execute serially.

Each `foreach` entry submits one child per element up to its declared maximum
in batches bounded by `run.max_parallel`. Results are collected in list order.
Text ports join with blank lines. JSON ports become arrays. An empty list
settles without a child. The report counts skipped list elements, blocked
transitions, entries and child tasks across the entire run, including replay.
A state's first entry counts toward `max_entries` (default one). The global
transition limit defaults to ten per state, capped at 10,000. A child cap
violation stops before admitting the oversized entry.

Each run directory holds numbered records. Each record contains a checksum
line and a JSON object. Publication syncs a private staging file, renames it
and syncs the directory. A kernel lock serializes execution and is released
on process death. Intents precede submission, results precede settlement and
settlement precedes routing. Replay checks sequence, keys, inputs, emitted
values and the terminal marker. Only unpublished staging data is discarded.
Keep the directory private and its ancestors stable. The checksum detects
accidental damage and provides no authentication against a writer.

## Offline checks

Run these targets in the configured Rattle workspace.

```sh
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-factory-runner:factory_runner_test
workspace/harness-tooling/repo-harness-cli bazel run //crates/codedive-factory-runner:factory_runner_probe
```

The probe uses synthetic children. It checks refusal, simulated client
loss and session restart, one admission per task, bounded fan-out, a
three-item gather, a two-source join and loop termination. For process
tests, run `factory_runner_probe pause DIR` with an empty private directory
and an open pipe on stdin. Wait for `first committed`. Closing the pipe
lets the same session finish. Alternatively kill the paused probe and
run `factory_runner_probe resume DIR`. Exclusive child markers detect
duplicates across processes.

AnTT proves the pure decisions in `factory_runner_policy` for switch
authority, guard and loop bounds, join quorum and freshness, item bounds
and admission after a durable intent. The graph parser, scheduler, storage
ordering, crash behavior and host integration are exercised by tests.
The proof assumes accurate observations from the journal and host.
