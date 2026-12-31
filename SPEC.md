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
* **0.1.** Implement the CLI, TUI, session service, CodeAct, recursive tasks, concurrency, context management and recovery entirely in Rattle. Reference implementations and external evaluation software stay outside the product. Require functional parity and a source and dependency review confirming a fully Rattle product. The team sets the client speed target from measurements and freezes it with the weights and scoring rules in `C01-METRICS-FREEZE` before any scored candidate trial. The weighted geometric mean of matched client speed ratios must meet that target in both the primary run and an independent rerun on identical frozen inputs. Report the version 1 reference of 10.0× against Prime Agent v0.10.10 without gating.
* **0.2.** Add an opt-in `ULTRA_SWARM_CODE_MODE` with ordinary mode as the default. Compare Prime, OFF and ON at fixed model, reasoning, task manifests, permissions, hardware and aggregate budgets. Require ON/Prime at least 1.30 without a quality decline.

Freeze the protocol before candidate testing. Keep unsuccessful cases and account for children, CPU, memory, tail latency, inference and end-to-end time. Preserve raw measurements, replication commands, uncertainty and independent reruns. [Architecture](docs/ARCHITECTURE.md) explains the runtime boundaries. [Parity](docs/PARITY_MATRIX.md) tracks what still needs evidence.

## Hosted dependencies

The hosted Linux target uses glibc for worker control and the system OpenSSL 3 libraries for authenticated transport. Product instructions remain in Rattle. Upstream compiler bootstrap and generated foreign-call glue require Rust, AnTT, Bazel and GNU toolchain components including `ld.bfd`. External verification uses Bun, shell and a Python TLS peer managed with uv. Record each tool and library version and distinguish foreign targets from verified pure crates. Full source and runtime dependency review remains an acceptance condition.
