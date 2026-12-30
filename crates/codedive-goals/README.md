# Persistent goals

Open one `Engine` in a trusted, private directory for each chat. The engine
holds an exclusive lock until dropped. It never opens a provider connection.

```rust
let mut engine = Engine::open(session_dir)?;
let reply = engine.command(parse_slash("/goal --budget 250 aim59")?)?;
let status = engine.run(&stop, |engine, turn| {
    let message = turn.message(timestamp_ms());
    let usage = answer(&message, |name, args| turn.cell(engine, name, args))?;
    Ok(usage)
})?;
```

The embedding supplies the provider callback, timestamp and cancellation
flag. Use the same flag to interrupt blocking provider I/O. An already set
flag prevents admission. When stopping mid-answer, return known usage and
leave the flag set so the turn settles without another dispatch.

## Controls

- `/goal`, `/goal show` and `/goal status` display the current objective.
- `/goal <aim>` starts or replaces a goal. A leading `--budget` or
  `--token-budget` sets a positive limit. Use `parse_flags` for the CLI
  subset `--goal <aim>` and optional `--goal-budget <tokens>` or
  `--goal-token-budget <tokens>`.
- `/goal pause` and the physical STOP interrupt preserve the aim and counters.
  `/goal resume` reactivates a paused goal with remaining budget.
  `/goal clear` and the slash alias `/goal stop` erase the aim.
- Register `FUNCTIONS` with the host. `goal.get` reads the current state.
  `goal.create` accepts `objective` and optional `token_budget`. It cannot
  replace a live, paused or budget-limited goal. `goal.complete` accepts an
  optional `summary`. Direct tools take named JSON objects. Cell calls also
  accept positional arrays and use `[]` for no arguments.

Use `Engine::direct` or `Engine::cell` for synchronous, session-owned calls.
Use the issued `Turn::direct` or `Turn::cell` for delayed worker calls on the
same session. They reject stale tickets after an interrupt or replacement.
For an asynchronous loop use `begin_turn` and `end_turn` once per answer.
A turn carries the escaped objective and budget in a `goal_context` message.
Use `Goal::update_event` to publish the current state.

## Durability and billing

An interrupt revokes worker calls immediately. The same owner must still
call `end_turn` once with final usage, including children, even after STOP
or completion. Use zero usage for a confirmed unbilled answer. A paused
goal returns `InFlight` on resume until settlement updates the balance.
Clearing, replacing or reopening the goal invalidates old billing tickets.

The engine records the ticket before handing out a prompt. Every mutation
writes a private sibling file, syncs it, renames it over `goal.json` and
syncs the directory. A failed write disables later writes until reopen.
Clear retains the revision to prevent ticket reuse. A restart pauses any
active goal, including the gap between answers. A completed goal remains
complete. A crash cannot recover billing information the provider never
returned.

Charge the input, output and independently billed children once per turn.
Crossing or reaching the budget stops the loop immediately. Completion
takes precedence and the final report is available through `goal.get`
after the answer settles. Goal age is wall time since creation.

## Verification

Run `bazel build //crates/codedive-goals:codedive_goals` and
`bazel test //crates/codedive-goals:goals_test`. The AnTT contracts cover
the continuation predicate and transitions, including equality at the
budget, completion, interruption and once-only billing with child usage.
The host tests exercise the disk protocol and callbacks. Filesystem
durability depends on the host.

## Attribution

The continuation prompt follows Prime Agent v0.10.10, from
`crates/pa-core/src/goals.rs`, under the following license.

The MIT License (MIT)

Copyright (c) 2025-2026 Prime Intellect Ltd.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

This software is a port of the Prime Agent TypeScript product, originally
Copyright (c) 2025 Mario Zechner, used under the MIT License.
