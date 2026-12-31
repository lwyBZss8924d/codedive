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

## Optional Python execution

A standard install contains the Rattle client. A user who enables Python builds a separate Rattle extension with the same Stage 5 compiler and supplies stock CPython 3.11. Tested on CPython **3.11.18**, Linux x86-64 with glibc. A regular, non-debug build with matching development headers is required. See [setup, tests and removal](cells.md#use-stock-cpython-311).

The session starts a supervised child on the first cell operation. No UI, session or manager process links libpython. The interpreter imports the native `sitecustomize` extension using a process-local search path. It enters the controller only with `-X codedive-cell=3`. The extension installs `rlm` and `rlm.repl`, manages a shared namespace, compiles the final expression separately and coordinates signals, stream capture and host callbacks. Only the cell input is Python source. Neither Prime Agent nor its modules run in the product.

**Proof status is `proved = False`.** The extension uses `rattle link --unproved --image` with a 2 MiB foreign stack and an ELF `NODELETE` image. Its exported module initializers, [keyword and positional method pointers](https://docs.python.org/3.11/c-api/structures.html#c.PyCFunctionWithKeywords) and reference ownership cross the [unproved foreign boundary](https://github.com/anthropics/rattle/blob/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle/compiler/backend/abi/ffi/README.md). Matching header layout, loading the library and runtime tests supply behavioral evidence only. The build uses GCC and GNU binutils for ABI checks and linking. The header check produces no C object. Rattle supplies the runtime and standard library. The extension uses glibc sockets, threads, pipes, poll, signals and file descriptors. [CPython module slots](https://docs.python.org/3.11/c-api/module.html), [native methods](https://docs.python.org/3.11/c-api/method.html), object calls, exception state and interpreter locking are trusted interfaces. The optional system shell is separate and uses `/bin/bash` by default. No OpenSSL dependency is added by the bridge. Python packages that use TLS can have their own OpenSSL requirements.

A second native initializer exposes result values through `import rlm` in subprocesses. It has no host connection. The session can opt into [file tools](cells.md#enable-file-tools). On read-open the extension forwards the descriptor number and inode to the controller, which inspects the supervised interpreter's procfs entry and updates its own ledger. This observation covers the wrapped Python interfaces. It supplies no filesystem sandbox.

The session uses a dedicated socket for UTF-8 JSON lines. The child gets only a fixed command, selected paths and an allowlist of environment entries. Its callback route checks tool settings and rejects replies containing the configured provider credential. An independent monitor owns the process group and observes exit even when a descendant retains the socket. Shutdown can force `_exit`. Do not rely on exit hooks or buffered application writes. Do not call back into the multithreaded extension after `fork` in a child that has not executed a new program. Prefer `posix_spawn` or a subprocess that proceeds directly to exec.

The trust boundary is the isolated environment you choose. The Python child has the same user privileges as the client. Files, process inspection, system startup modules, extensions and third-party packages belong to that trust domain. The client does not isolate Python from the network, protect arbitrary secrets on disk or prevent a process from leaving its group.

The built-in path needs only the Python standard library. Optional packages in the [reference environment](https://github.com/PrimeIntellect-ai/prime-agent/blob/f607828c5d60fb5d49470f638a214855f30857ff/crates/pa-core/src/kernel/bootstrap/mod.rs) include requests, httpx, PyYAML, tomli, python-dotenv, pandas, NumPy, SciPy, beautifulsoup4, lxml, pydantic, tyro and Pillow. The optional [trusted object mode](cells.md#optional-trusted-objects) uses a separately installed dill 0.4.1 (BSD-3-Clause) in the selected interpreter. The application supplies no Python implementation or packages. Codedive keeps its own framing and cannot read Prime snapshots.

Variable persistence uses the Rattle extension in the cell process. The controller passes a directory bound to the journal's device, inode and file name. The extension opens a private directory and a nonblocking process lock, stages one record at a time, syncs, atomically renames and syncs the directory. A running digest over the identity and ordered records detects accidental changes. The loader validates the complete file before any optional object loading or namespace update. The digest grants no trust. The Linux file-lock ABI, CPython calls and explicitly selected object serializer are unproved boundaries. External fixtures exercise the protocol using an isolated interpreter and loopback model.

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
