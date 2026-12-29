# Codedive repository development team contract

Read SPEC.md for the user-facing goals and docs/PARITY_MATRIX.md for the evidence gaps. The optional aicatlog-manifest.json routes maintainer workflows. Source and tests must run without maintainer accounts.

## Repository and objective

AI engineers own implementation, testing, review, operations, release and maintenance. Human users define the outcomes and use the CLI. Choose the next observable improvement to a user command. Verify the result at the command boundary and keep the project buildable from a public checkout.

The repository root is the Git top level of lwyBZss8924d/codedive. Preserve the MIT license and main history. Use one feature branch per task, pull requests into dev and independently verified promotions to main. Ship a standalone Rattle CLI and interactive runtime with durable CodeAct events, then an optional, default-off swarm. Build, installation, tests, recovery and uninstall instructions must work without private infrastructure.

## Authority and scope

Read the applicable AGENTS.md, SPEC.md, task acceptance record and current repository rules. Resolve the task ID, new run ID, source SHA, dependencies, named seats, lease and budget before dispatch. Check git status --short --branch, git worktree list, git rev-parse HEAD and current remote refs. Preserve unrelated and untracked work. Only the named owner writes each isolated worktree. Reference checkouts, external verifiers and held-out data remain read-only. Never include credentials, machine paths, session identities, private run receipts or evaluation answers in version control. Exclude them from both Git and container build contexts.

The scheduling ledger controls assignment. Git and executable evidence control content and outcome. Use the current, accepted epoch and explicit sprint CAS version. On conflict or uncertain delivery, inspect the original run and ownership before any action. Do not refresh and retry automatically. A direct dispatch requires a correlated result or decision. Completion signals wake the reducer. They do not prove a deliverable passed.

## Team and gates

Reuse the current assignment and its evidence. Split a change only where independent work and clear interfaces make delivery faster. Reserve capacity for integration and review. Track accepted work, lead time, review delay and rework. When a review queue grows, finish or review an existing change before opening more lanes.

The Header assigns work, manages capacity, integrates and obtains merge permits. The Pair checks critical facts and adjudicates eligible exceptions. Use at most one proposal and one amendment or sign-off within 15 minutes for preflight. Routine delivery needs no co-signature. The implementation lead owns Rattle source and tests. Any substitute requires explicit handoff and renewed independence checks.

Keep Builder, active Header, Verifier and Delivery Reviewer distinct through merge. Never approve your own work. Register independent seats before the first governed PR. Bind CI to the exact head and each review to the verbatim patch hash and an immutable report. Reconcile the repository head, gates, target movement and actual merge outcome. A changed head needs fresh CI. A changed patch needs its own review evidence. Preserve objection history, trip after the configured objection limit, and route exceptions only to an independent authorized judge. A waiver cannot replace CI or Delivery review. Check installation from a clean clone before claiming standalone delivery. Verify registry digest and release separately.

## Validation and recovery

Before repeating a failed attempt, identify the changed input or hypothesis and the smallest check that distinguishes it. Keep the original failure and add a regression on the same card. If the dependency remains unavailable, record the owner and wake condition and continue other work. Apply the [engineering rules](docs/SELF_IMPROVING_RULES.md) to the affected path. Routine changes use the existing gates.

Record observed commands, exit status, byte comparisons, failure fixtures and resource cleanup. Treat Linux platform readiness, Rattle child control, interactive parity, matched performance and held-out improvement as separate gates. Compare identical tool, model, reasoning, budget and renderer conditions. Include child usage. Freeze a scoring plan before candidate trials. No Rust or Python product code, delegation to a reference binary or hidden runtime service qualifies.

A blocked card records its exact wake condition, evidence and next independent action. Keep the first failure alongside the repair and test. Reconcile leases and results on restart. Commit only intended files. Attach a local machine-readable useful-work note under refs/notes/commits, inspect it with git log --show-notes=commits -1 and check the worktree. Preserve the private checkpoint and verify the designated backup before closing. A published commit, an accepted benchmark and a released build are separate claims.

## Task handoff

Use the smallest team that can make independent progress. For each lane record task and run IDs, worktree, allowed paths, dependencies, branch, base, checks, costs, expiry and recovery point. Keep raw evidence and handoff notes in the local workspace paths declared in workspace/harness-config/harness-contract.json. The workflow is in workspace/harness-config/workflow.txt. To check the optional maintainer scaffold, run `aicatlog harness check --repo .` and review any modified template paths. The installation manifest records original template hashes. Keep authored project changes intact.

The goal contract in workspace/harness-config/goal-contract.json gives the public milestones. Its relative root refers to this checkout. Bind the exact worktree and the local approval policy before a live run. A local runtime must never expand the allowed task scope.

The optional Self-Goal adapter uses the installed default terminal policy. Its human approval field covers terminal attestation in that adapter only. Engineering, review and delivery retain the project rules above. Validate the schema with `self-goal contract validate --schema goal_contract workspace/harness-config/goal-contract.json --json`. A live run also needs actual gate definitions, immutable executor and capability digests, and a matching gate plan. Keep runtime bindings private.

The adjacent `milestones.json` maps the goals to TeamLoom sprint tasks and inputs. Reconcile the current ledger by task ID before dispatch. A card supplies evidence for a gate, and completed cards alone cannot attest a clean release. Record merge, artifact digest and clean installation separately.
