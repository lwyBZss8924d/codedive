# Codedive

Codedive aims to provide a fast interactive coding agent with durable sessions. A task should survive closing the client. A second invocation should verify the recorded result without repeating the original action.

## First public interface

The offline check passes the input `hello` through the built-in echo tool. Use a compiled CLI and an existing, owned private directory with mode 0700 on Linux.

```sh
state="$(mktemp -d)"
codedive run --state-dir "$state" --task init03-smoke --input hello
codedive resume --state-dir "$state" --task init03-smoke --verify
```

Both invocations must return the same result and digest. A duplicate run must leave the original intact. Resume must reject a missing, reordered, truncated or corrupted event stream, a mismatched checkpoint or a changed output. Checkpoint publication must be atomic on the same filesystem. This fixed operation needs no model, command shell or background process.

The input accepts 1 to 4,096 UTF-8 bytes. The CLI returns a JSON object with `result` and `sha256` of those exact bytes. It stages the input, operation, result and checkpoint together in the same directory, syncs the file and publishes `init03-smoke.jsonl` with a hard link that cannot replace an existing result. Use a local filesystem supporting hard links, directory locks and directory sync. The CLI may report a busy directory while another writer owns it. Repeat with the same input to verify a committed result. A conflicting input fails. An interrupted run before publication can leave a private temporary file. Verification ignores temporary files.

The checkpoint covers the exact preceding event bytes. Verification checks the echo result against the recorded input and rejects any departure from the canonical journal. These checks detect damage. Anyone who can replace the entire directory can also supply a new consistent journal. Keep it private. The [offline probe](crates/codedive-cli/probe/offline.ts) checks replay, contention and corruption. A [chat probe](crates/codedive-cli/probe/init03.ts) separately exercises persisted tool results with a loopback provider.

## Acceptance milestones

* **Environment.** Use a pinned x86-64 Linux toolchain with AVX2, verified resource limits and the upstream byte-copy and stack tests. Run a project-owned Rattle smoke program separately.
* **Child processes.** Demonstrate launch from Rattle itself with fixed arguments, separate streams, exit status, timeout cancellation and reaping. Declare all system and foreign interfaces. An unverified hosted experiment does not establish runtime parity.

### 0.1.* requires all three pillars

Implement the CLI, TUI, session service, CodeAct, recursive tasks, concurrency, context management and recovery entirely in Rattle. Keep reference implementations and external evaluation software outside the product. The [acceptance protocol](docs/BENCHMARK_SPEC_0_1.md) defines the evidence for each pillar. The [parity matrix](docs/PARITY_MATRIX.md) tracks open work.

| Pillar | Acceptance condition |
|---|---|
| 1A. Proof completeness | Explicit proof status on every target. Cover K1..K8 with at least 36 proved `#[total]` contracts. Stage 5 must refuse at least 72 well-typed dual-polarity mutants on the intended obligations, with zero survivors. |
| 1B. Behavior | Pass 67/67 rows and bidirectional Prime Agent v0.10.10 wire tests for 128 commands, 20 events and 11 error envelopes. Complete 12/12 clean self-hosted dogfood runs. Commit a regression for every defect. |
| 2. Client performance | Both primary and independent runs must meet the frozen composite target ≥ 5/4, one-sided 95% lower bound > 1.00× and five paired median floors ≥ 1/1. Require tree peak RSS ≤ Prime, 5,000-message renderer spread < 10 MiB, latency p95 ≤ max(1.05 × Prime p95, Codedive p50 + 15 ms) and throughput p05 ≥ 0.95 × Prime p05. |
| 3. Standalone delivery | Verify the source and dependencies, then reproduce the 100% Rattle build, proofs, mutation checks and CLI execution from clean public sources with networking disabled. |

Register runs before block 1 and keep every started or aborted series (PF-T1). Missing or failed evidence withholds a pass (PF-T2). Use Prime-only calibration and a four-seat `C01-METRICS-FREEZE-V5` merge into `dev` before scored trials, with independent non-founder reviewers (PF-T3). Keep proof and performance requirements on an upward-only ratchet after trials start (PF-T4). Report the 10.0× version 1 reference without gating. Continue measured optimization through `C01-HILLCLIMB` after acceptance.

### 0.2.* follows the Bitter Lesson

`ULTRA_SWARM_CODE_MODE` is opt-in. Compare Prime, OFF and ON with fixed model, reasoning, task manifests, permissions, hardware and aggregate budgets including children. The [evaluation protocol](docs/EVAL_SPEC_0_2.md) governs the matched runs. Changing acceptance requires the project owner's written `direct_human_hitl` order.

| Rule | Required behavior |
|---|---|
| BL-01 | [Static CI](tools/ci/bitter-lesson.ts) rejects benchmark identifiers throughout `codedive-ultra-*` and `codedive-cli`. Both independent reviewers must HOLD any task IDs, dataset templates, domain keyword routing, benchmark-specific regexes, heuristics or exemplars. |
| BL-02 | The model selects a single-call `DIRECT:` answer or a proved-acyclic DAG of 1–128 nodes, at most 12 levels and 32 wave slots. Use current workspace uncertainty and `Permit::remaining()`. No fixed role chains. |
| BL-03 | Keep PLAN, AGENT and REDUCE system prompts task-agnostic and within 1,500 UTF-8 bytes combined. Exclude domain examples. |
| BL-04 | Use CAS digest and slice handles, tight per-node `max_tokens` reservations and immediate settlement rebates. Prove budget, deadline and pure-read or single-dependency sPTC controls in AnTT. For non-2xx responses including 429 and all 400–599 statuses, the driver and runner may count zero usage only with an explicit authoritative relay no-charge receipt. Otherwise halt with unknown usage. |
| BL-05 | Verify hypotheses through bounded commands, tests or CodeAct before Reduce. Enable only via `--ultra-swarm` or exact `ULTRA_SWARM_CODE_MODE=1`. Preserve ordinary request bytes by default, make zero relay calls on denial and verify byte-exact `replay_jsonl`. Review neutral paraphrases and renamed tasks. |
| BL-06 | Keep both held-out cohorts blind and sealed. Use 67 tasks × 5 seeds each for Prime-Envs and Harbor. Independently verify Apache-2.0 provenance for Harbor rows and graders before use. In both primary and independent replay require ON / Prime ≥ 1.30× for the point and one-sided 95% lower bound, with observed pass counts `P_ON >= P_Prime`. |

Keep unsuccessful cases and account for children, CPU, memory, tail latency, inference and end-to-end time. Preserve raw measurements, replication commands, uncertainty and independent reruns. [Architecture](docs/ARCHITECTURE.md) explains the runtime boundaries.

## Hosted dependencies

The hosted Linux target uses glibc for worker control and the system OpenSSL 3 libraries for authenticated transport. Product instructions remain in Rattle. Upstream compiler bootstrap and generated foreign-call glue require Rust, AnTT, Bazel and GNU toolchain components including `ld.bfd`. External verification uses Bun, shell and a Python TLS peer managed with uv. Record each tool and library version and distinguish foreign targets from verified pure crates. Full source and runtime dependency review remains an acceptance condition.
