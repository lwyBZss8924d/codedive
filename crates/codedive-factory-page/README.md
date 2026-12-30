# Factory page

Open the standalone controller with
`Page::open("/factory", owner, enabled, &["review", "test"])?`. Supply the
session's factory setting and machine names. The page never enables a runner.
It lists machines and nests runs under them, with a selection that survives
updates to other rows. The run key is the pair of owner and run ID.

## Session loop

* Feed each full snapshot to `page.push(run)?`. Repaint immediately on true,
  including when the keyboard is idle. Push existing runs after opening.
  Revisions start at one and increase across stop and resume. Duplicates
  and stale snapshots do not repaint. A conflicting revision, a decrease in
  cumulative cost, or a terminal snapshot with live children is an error.
* Pass resolved keys to `page.key(key, &mut runner)?`. Up and Down move the
  selection. Enter starts a machine. Press Ctrl+X twice on a working run
  to stop it. A new revision or navigation cancels confirmation. Press
  `r` to continue the same stopped run. Esc or Ctrl+C closes the page.
  Foreign runs are read-only. Disabling the factory prevents starts and
  continuations but still allows stopping owned work.
* Implement `Runner::apply` at the session boundary. Check authorization
  and the supplied revision there. Start returns a new working run.
  Stop must cancel and join its children before returning a stopped
  snapshot. Continue returns a newer working snapshot for the same ID.
  Return a transport error on uncertain delivery and reconcile from
  the event stream before attempting another control.
* While `is_open()`, call `present` with the session's
  `codedive_tui::render::Renderer`, writer, columns and rows. The compact
  picture puts output below the list. At 100 columns the list also shows
  each run's output. Costs are integer millionths of a dollar. Fields use
  the renderer's cluster widths and replace control characters.

## Checks

```sh
bazel test //crates/codedive-factory-page:factory_page_test
bazel run //crates/codedive-factory-page:factory_page_probe
```

The probe holds two worker threads, releases them through channels and
repaints from a completion event with no keypress. A second run checks
stop, zero live workers, continue and completion. It compares both
pictures with fixed strings. Pass `80` or `120` to the probe executable
to emit that synchronized ANSI frame for an external terminal check.

AnTT checks the action table, rejection without a state change, and
admission of terminal reports only when all children have ended. To
check the proof in disposable copies, change the successful stop result
to `Working`, or replace `!alive` with `alive` in `settled`. Each change
must fail the theorem step. The runner's liveness reports and terminal
I/O are runtime boundaries. The probe uses local threads and does not
connect to a daemon or start model sessions.
