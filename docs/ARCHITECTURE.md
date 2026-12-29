# Execution and recovery

## First task

The CLI validates the command and task identifier before acquiring a new task directory. Only the owner of a newly created directory may write its contents. It creates a deterministic output under `workspace/`, writes a sequence of events under `events.jsonl`, flushes data, and publishes `checkpoint.json` in a single same-directory rename. The checkpoint records the task, event count, chain tip, artifact digest and result. An interrupted directory without a valid checkpoint is incomplete. Recovery is read-only.

The chain detects accidental corruption. It is not an authentication mechanism. Use a private local directory without untrusted writers. Do not claim power-loss durability from a clean restart.

## Planned session service

Keep one authority for session IDs, event order and resource accounting. Clients submit idempotent commands over a local authenticated transport and reattach by durable session ID. A worker owns its process group, deadlines and bounded output. Persist a completion before notification. Replay the result of a committed operation when the client disconnects before receiving the response. An uncertain external effect requires reconciliation.

In recursive mode, reserve child budgets from the parent before dispatch. Return typed results with source references. Cancel descendants on a parent deadline and include canceled work in usage. Keep speculative calls limited to immutable inputs and side-effect-free tools. Preserve ordinary mode and test fallback after an interrupted map or reduce step.

## Build and trust boundaries

* The source target is [Rattle 3237c149](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle). AnTT, the x86 model, Rust bootstrap toolchain, GCC and Bazelisk are build inputs. Follow the pinned upstream README.
* The Linux file and process interfaces, libc linkage, proof settings and trusted assumptions must be stated for each runtime probe. Keep foreign experiments separate from verified targets. Do not distribute a hidden service or a copy of the reference agent.
* [Prime Agent v0.10.10](https://github.com/PrimeIntellect-ai/prime-agent/tree/f607828c5d60fb5d49470f638a214855f30857ff) supplies comparison behavior. Its offline PTY benchmark excludes provider calls. Run the model path independently.
* Public builds may require declared upstream tools and their licenses. Team scheduling software, private infrastructure, task ledgers and credentials are never runtime dependencies. Preserve applicable notices when redistributing dependencies.

## Toolchain layout

Use a case-sensitive Linux x86-64 filesystem with AVX2, GCC, Bash 4.4+, GNU utilities, Rustup and Bazelisk installed as `bazel`. Allow 32 GiB of RAM for compiler bootstrap plus disk space for sources and build caches. From the project root, the following steps prepare the public compiler if no matching checkout exists. Use a fresh sibling location.

```sh
git clone https://github.com/anthropics/rattle.git ../rattle
git -C ../rattle checkout --detach 3237c1496bb7566637d2bacf51c67d8c984d4e56
(cd ../rattle/antt && rustup target add x86_64-unknown-linux-musl)
(cd ../rattle/rattle && ./bootstrap.sh)
export USE_BAZEL_VERSION=9.3.1
(cd ../rattle/rattle && printf 'codedive-smoke\n' | bazel run //tests/programs/cat)
(cd ../rattle/rattle && bazel test //tests/runner/stack:stack_test)
```

Check the copied bytes against the input and the stack test result before use. The Bazel module points at the sibling source tree. To reuse another checkout at the same revision, supply `--override_module=rattle="$RATTLE_ROOT/rattle"` on each Bazel command, where `RATTLE_ROOT` is its absolute checkout root. No private registry is required.

Before a measured build, use the Git revision check in the bundled helper. The helper checks the commit and tracked changes. Record the compiler binary digest independently. A raw Bazel local path override alone cannot establish which source produced an existing compiler.

```sh
workspace/harness-tooling/repo-harness-cli verify-rattle ../rattle
workspace/harness-tooling/repo-harness-cli bazel build //:codedive
```

Set `RATTLE_ROOT` to use another path. This helper uses POSIX shell, Git, sed and Bazelisk for those commands. Only the optional `check` command requires aicatlog.
