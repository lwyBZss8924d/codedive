# Codedive

Codedive aims to provide a fast interactive coding agent with durable sessions. A task should survive closing the client. A second invocation should verify the recorded result without repeating the original action.

## First public interface

The initial smoke task transforms the input `hello` into a deterministic local artifact. The two commands below define the intended interface. They require a compiled CLI and a private state directory.

```sh
state="$(mktemp -d)"
codedive run --state-dir "$state" --task init03-smoke --input hello
codedive resume --state-dir "$state" --task init03-smoke --verify
```

Both invocations must return the same result and digest. A duplicate run must leave the original intact. Resume must reject a missing, reordered, truncated or corrupted event stream, a mismatched checkpoint or a changed output. Checkpoint publication must be atomic on the same filesystem. This fixed operation needs no model, command shell or background process.

## Acceptance milestones

* **Environment.** Use a pinned x86-64 Linux toolchain with AVX2, verified resource limits and the upstream byte-copy and stack tests. Run a project-owned Rattle smoke program separately.
* **Child processes.** Demonstrate launch from Rattle itself with fixed arguments, separate streams, exit status, timeout cancellation and reaping. Declare all system and foreign interfaces. An unverified hosted experiment does not establish runtime parity.
* **0.1.** Implement the CLI, TUI, session service, CodeAct, recursive tasks, concurrency, context management and recovery entirely in Rattle. Reference implementations and external evaluation software stay outside the product. Require executable parity and a weighted geometric mean of matched client speed ratios of at least 10.0× against a pinned Prime Agent release. Freeze the weights and scoring rules in `C01-METRICS-FREEZE` before candidate trials.
* **0.2.** Add an opt-in `ULTRA_SWARM_CODE_MODE` with ordinary mode as the default. Compare Prime, OFF and ON at fixed model, reasoning, task manifests, permissions, hardware and aggregate budgets. Require ON/Prime at least 1.30 without a quality decline.

Freeze the protocol before candidate testing. Keep unsuccessful cases and account for children, CPU, memory, tail latency, inference and end-to-end time. Preserve raw measurements, replication commands, uncertainty and independent reruns. [Architecture](docs/ARCHITECTURE.md) explains the runtime boundaries. [Parity](docs/PARITY_MATRIX.md) tracks what still needs evidence.

## Hosted dependencies

The hosted Linux target uses glibc for worker control and the system OpenSSL 3 libraries for authenticated transport. Product instructions remain in Rattle. Upstream compiler bootstrap and generated foreign-call glue require Rust, AnTT, Bazel and GNU toolchain components including `ld.bfd`. External verification uses Bun, shell and a Python TLS peer managed with uv. Record each tool and library version and distinguish foreign targets from verified pure crates. Full source and runtime dependency review remains an acceptance condition.
