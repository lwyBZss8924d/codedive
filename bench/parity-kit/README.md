# Parity kit

This standalone test crate drives Prime Agent v0.10.10 and Codedive through a 120×36 terminal
and a scripted loopback provider. Cargo selects the adapter. Both share the 29 checks and measurements.

## Build and test

Run from `bench/parity-kit` with Rust, Cargo, a C toolchain, pkg-config and the
OpenSSL 3 headers and CLI. Use disposable Linux with a private PID namespace,
a reaping init, writable temporary storage, PTYs, procfs, setsid and GNU timeout.
The kit checks one installation at a time. As a Linux child subreaper it
verifies process ancestry before signalling workers, keeping unrelated processes safe.
Print commands have 60 seconds and service commands have five. Nonblocking
input, stdout and stderr share the deadline. Each output stream is capped at
8 MiB. After command exit the kit allows at most 100 ms for pipe EOF. An
inherited writer or a timeout fails the row, including during shutdown.

Disable external networking. Row 66 requires `strace` append mode and a traced loopback call.

Fetch dependencies before going offline, or configure Cargo to use vendored sources.

```sh
cargo fetch --locked
cargo test --locked --offline
cargo test --locked --offline --features codedive
```

## Check a product

For Prime, point `PI_PACKAGE_DIR` at the unpacked release. Supply a prepared
kernel environment for Python checks. Set `SAVED_CATALOG=1` to seed the saved
catalog from the release. Use a private scratch home for the run.

```sh
export PI_PACKAGE_DIR="$(realpath ./release)"
export PRIME_AGENT_KERNEL_VENV="$(realpath ./kernel-venv)"
export SAVED_CATALOG=1
cargo build --locked --offline
target/debug/parity-kit check 4
```

The kit tries `CODEDIVE_BIN`, `CODEDIVE_PACKAGE_DIR/codedive`, then `codedive`
on PATH. Rebuild when switching products. Both builds use the same filename.

```sh
export CODEDIVE_BIN="$(realpath ./package/codedive)"
cargo build --locked --offline --features codedive
target/debug/parity-kit check
target/debug/parity-kit check $(cat done-rows)
```

Check each JSON line's verdict even on exit 0. Missing capabilities, absent
evidence and timeouts produce `DIFFERS`. Omit row numbers to run all 29.
`done-rows` lists rows verified on both products. Save each new Prime result
in a private `results.jsonl`. Raw output may contain terminal text and paths.

Row 4 checks the entire rendered answer and compares each word's display
time with provider send times. Row 33 resumes by ID and then by absolute file
path, checking every user and assistant turn in order. Row 57 requires a
scripted HTTP 400 and an application failure. A signal or exit 124 fails it.

The Codedive adapter starts `serve` with a private socket and the provider's
loopback port. It opens `ui --sync --catalog`, waits for `ready>`, issues
`:ask` and `:cancel` with request IDs and detaches with Ctrl-D. Plain input
in the notebook would run a local cell. The adapter seeds a fresh two-model
catalog and points both `CODEDIVE_HOME` and `CODEDIVE_STATE_DIR` at the same
private state folder in each trial. It attempts the actual print, live list and
stop commands. Saved journals do not establish liveness, and a short-lived
relay worker does not count as a session process.

After the Codedive build, this negative control should yield 29 differences in a fresh shell.

```sh
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
printf '#!/bin/sh\nexit 0\n' > "$d/stub"
chmod 700 "$d/stub"
CODEDIVE_BIN="$d/stub" target/debug/parity-kit check
```

## Provider scripts

`Provider::start()` serves HTTP. `Provider::start_tls()` returns the HTTPS
provider and a temporary certificate owner. Trust `paths.root_ca` only in the
test client. `paths.serve(true)` starts a second server signed by the same CA
with a wrong hostname. The normal leaf covers localhost and 127.0.0.1.
Dropping the owner removes all generated files.

Use `on(needle, parts)` to enqueue one response. `Think` sends reasoning
content and `Tool` takes a name and JSON arguments. `Cell` still uses the
client's advertised tool. A leading `Raw` owns the entire HTTP response,
including framing. A later `Raw` injects exact bytes into an SSE response.
End a script with `HoldAfterDone(name)` to send `[DONE]` and withhold the
last HTTP chunk until `release(name)`, client disconnect or 60 seconds.
