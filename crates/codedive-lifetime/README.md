# Worker lifetime

A daemon owns one `Controller<T>` per resident worker. Use an in-memory
worker for `Mode::Ephemeral` (`--no-session`) and a durable session handle
for saved chats. The controller never opens a transcript. The probe uses
the repository's version 3 session writer and reader.

* Create the worker with `Controller::attached`. The returned lease belongs to
  the first screen. Acquire another lease for each connection, model turn,
  Python cell, background job and child. Keep queued work covered too.
* Serialize these events with `poll(now_ms)` using one monotonic clock.
  Call `release` explicitly on completion or disconnect. Dropping a lease
  handle alone leaves its protection in place. Duplicate and stale releases
  fail. Keep a lease until every durable write has finished successfully.
* An ephemeral worker has 30 seconds from the last screen disconnect.
  Reconnecting cancels that timer. Work can run past the deadline, in
  which case its last release reaps the worker immediately. The optional
  scratch directory must be new and under a trusted private parent. Cleanup
  checks directory identity and can be retried with `poll` after an error.
* Saved workers get a full idle window after the last lease ends. Pass the
  settings object to `Mode::settings` or `configure`. The positive integer
  `sessionIdleTimeoutMinutes` takes precedence over `idleEvictionMinutes`.
  The default is 90 and `"off"` disables eviction. A settings change is
  evaluated against elapsed idle time. Eviction drops the worker and its
  file lease. Reopen the same transcript to start a new generation.

Schedule a poll at each deadline. Every poll considers current leases,
including after a stale timer fires. Admission also checks expiry. Retire
the controller on `Reaped` or `Evicted`. The daemon owns scheduling and
process exit. This library starts no threads or child processes.

## Checks

With the pinned compiler checkout configured, run from the repository root.

```sh
bazel test //crates/codedive-lifetime:lifetime_test
bazel build //crates/codedive-lifetime:lifetime_probe
probe=bazel-bin/crates/codedive-lifetime/lifetime_probe
"$probe"
"$probe" --no-session
"$probe" --saved
```

The first run advances an injected clock through reconnect, cleanup,
a 150-second job and transcript recovery. The other runs wait on the
monotonic clock for 30 and 60 seconds respectively. Each run owns its
temporary files. The saved run requires Linux session leases.

AnTT checks the five-way lease gate, detach timer cancellation, exact
deadlines and separation of temporary cleanup from saved eviction.
The tests exercise handle identity, clock rollback and widened arithmetic.
Filesystem operations, worker destructors, clock delivery and daemon
integration are outside the policy proofs.
