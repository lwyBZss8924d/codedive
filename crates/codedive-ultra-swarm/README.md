# Experimental RLM swarm engine

The default is one ordinary call with the original task and no swarm context.
Only the exact string `1` enables the experiment. `from_env` reads
`ULTRA_SWARM_CODE_MODE` once. Embedders can pass the setting directly to
`run`. This standalone library has no global scheduler, provider dependency
or CLI registration.

With the [pinned Linux toolchain](../../docs/ARCHITECTURE.md#toolchain-layout),
run the following commands at the repository root.

```sh
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-ultra-swarm:ultra_swarm_test
workspace/harness-tooling/repo-harness-cli bazel run //crates/codedive-ultra-swarm:ultra_swarm_probe
```

The probe uses local worker threads. It exercises both switch positions,
a dynamically growing graph, speculative tool and agent calls, a stale
writer, retries, reducer failure, ordinary recovery and three aggregate
ceilings. It compares each run with offline replay.

## Worker contract

Implement `fn(&Call, &Permit) -> Receipt`. A call has a unique serial within
one task, a node ID, an attempt number, a prompt, source-labelled inputs and a
reservation. The host supplies the model adapter and an allowlist of pure
tools. A worker may read only immutable inputs. Deny tools with external
side effects. A worker must enforce the reservation at its provider, observe
`Permit::remaining()` while waiting and include all usage in its receipt.
Submit recursive work through the coordinator. Never launch unaccounted
descendants inside the adapter.

* `Plan` receives the root prompt. Return `Outcome::Done(context, children)`
  or use `Receipt::split` for an independent map. An `Agent` may expand the
  graph again. A `ReadTool` is a leaf.
* Each child receives its parent's result followed by the values from
  `after`, in order. These indices refer to earlier siblings in the same
  expansion. The coordinator translates them to global ranks and validates
  the whole expansion before publishing it. Graphs are bounded to 128 nodes
  including the root and 12 child levels.
* A wave fills up to 32 configured slots in rank order. Work that fits the
  remaining resources may pass a blocked request. Ready calls come first.
  A prediction may replace only the last dependency while its ordinary call
  is running in the same wave. All earlier inputs must be settled.
* A match commits only after the source publishes the predicted bytes.
  A miss signals cancellation, discards even a successful late result and
  its proposed descendants, and queues the actual input. Signals are
  cooperative. The coordinator alone can publish to the blackboard.
* `Reduce` receives all committed values in rank order. It and `Ordinary`
  must return a final answer without children. `Retry` on a graph node
  requests another funded attempt, up to eight configured retries.

## Accounting and recovery

Set `Task::prior` to the parent's usage on entry. All amounts are integer
milliseconds, billed tokens and microdollars. Each wave must fit as a whole
before dispatch. Time admission uses the greater of elapsed wall time
including prior time and accumulated call time. This also bounds overlapping
work conservatively. Charges include planning, children, discarded branches,
retries, reduction and any fallback. A receipt releases unused capacity.
A missing or excessive receipt burns the reservation and halts. The ledger
retains the reported overrun separately from admitted charges.

A bad plan or exhausted retry can invoke ordinary mode once if it still fits.
Cancellation, a deadline or an accounting fault prohibits recovery calls.
The coordinator charges the whole wave and checks every receipt for cancellation
even after a sibling fails. A cancellation from a speculative call counts only
if its source published the predicted value. A stale prediction aborts just
that branch.
The coordinator stops waiting at a lease deadline and fences late results.
An in-process callback cannot forcibly interrupt another thread or undo a
provider charge. Real adapters need enforced provider limits and cancellation.
The policy proof covers admission and settlement given those bounds.

## Replay and proofs

`Report::jsonl()` exports versioned JSON Lines including private prompts and
results. Keep it in trusted private storage. Use `replay_jsonl(&task, setting,
&log)` to recompute dispatch, charges and publication from recorded clocks and
receipts. The entire regenerated stream must match byte for byte. `replay`
checks an in-memory report. Neither calls workers. Preserve an independent
digest when the original observations need authentication.

The AnTT policy proves the exact switch, strict ranking of every dependency,
frontier admission, prediction eligibility, settled guard equality, bounded
addition and settlement, and fallback eligibility. It also proves that each
receipt preserves any prior cancellation and that a discarded receipt leaves
the wave's cancellation state unchanged. The strict decrease along
every dependency path excludes a cycle. Loop invariants preserve the predicate
on each unvisited suffix. Runtime tests cover orchestration and adapter behavior.
No speed or quality result follows from these checks.

### Negative controls

Run this Bash block at the repository root after building the pinned compiler.
It mutates only a disposable checkout. Each change must fail at the named
function with an unproved goal. A syntax or infrastructure error fails the test.

```bash
set -euo pipefail
export RATTLE_ROOT="$(cd "${RATTLE_ROOT:-../rattle}" && pwd -P)"
tmp=$(mktemp -d)
trap '(cd "$tmp" && bazel shutdown) || true; rm -rf "$tmp"' EXIT
git archive HEAD | tar -x -C "$tmp"
cd "$tmp"
file=crates/codedive-ultra-swarm/src/policy.rt
cp "$file" original
prove() {
    workspace/harness-tooling/repo-harness-cli bazel build //crates/codedive-ultra-swarm:ultra_swarm_policy
}
prove
reject() {
    sed "$3" original > "$file"
    if cmp -s original "$file" || prove > "$1.log" 2>&1; then exit 1; fi
    grep -F "\`$2\` has goals that its tactic doesn't prove" "$1.log"
}
reject default enabled 's/value.cmp("1").is_eq()/value.is_empty() || value.cmp("1").is_eq()/'
reject optin enabled 's/value.cmp("1")/value.cmp("0")/'
reject self_edge edge 's/source < target$/source <= target/'
reject forward edge 's/source < target$/source != target/'
reject prefix ready 's/if !\*done { return false;/if !*done { return true;/'
reject duplicate ready 's/^    pending$/    true/'
reject premature commit 's/^    settled \& expected/    true \& expected/'
reject guard commit 's/expected.cmp(actual)/actual.cmp(actual)/'
reject forget_stop wave_cancelled 's/prior | (applicable/false | (applicable/'
reject ignore_stop wave_cancelled 's/applicable \& cancelled)/applicable \& false)/'
reject stale_stop wave_cancelled 's/prior | (applicable/prior | (true/'
reject false_stop wave_cancelled 's/applicable \& cancelled)/applicable \& true)/'
reject time fits 's/+ dt as u128/+ 0/'
reject tokens fits 's/+ dn as u128/+ 0/'
reject usd fits 's/+ du as u128/+ 0/'
reject allow_debt fallback 's/room \& !cancelled/true \& !cancelled/'
reject after_cancel fallback 's/room \& !cancelled/room \& true/'
reject missing_receipt fallback 's/\& !uncertain$/\& true/'
reject rebate settle 's/{ actual } else/{ 0 } else/'
reject overrun settle 's/else { held }/else { actual }/'
reject rank_check ranked 's/if !edge(\*dep, rank) { return false;/if !edge(*dep, rank) { return true;/'
reject skipped_dependency predict 's/^    front \& missing/    true \& missing/'
reject resolved predict 's/^    front \& missing/    front \& true/'
reject unscheduled predict 's/\& dispatched$/\& true/'
```
