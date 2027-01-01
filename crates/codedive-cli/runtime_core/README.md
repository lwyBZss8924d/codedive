# CLI runtime decisions

The library consumes decoded arguments, metadata, thread observations and
validated JSON fragments. The caller owns the clock, descriptors, journal,
interpreter, sockets and worker threads. No CLI command imports this package
yet. Both the library and test target declare `proved = True`.

## Integration boundaries

* `front` receives a selected command and redacted text. Use the existing
  argv rules to choose the command. Keep stdout and stderr independent.
* `service` plans one poll cycle for a leased session. Recheck the socket
  identity after any permission restoration. Count accepts against a single
  16-attempt batch. Process commands before side replies, and publish to
  existing peers before admitting new ones.
* `paths` and `host` consume filesystem observations without opening a file.
  Strip absolute paths by component. Check every path, including the target
  of a move, without following links. Hold the read ledger in the adapter.
  Pass raw JSON values and separately quoted keys to the field encoder.
* `transport` assembles ordinary chat or native codec requests. Pass quoted
  JSON strings for model, system, reasoning and tier. Ordinary rows end in
  a comma. Native rows retain their projected bytes. Keep the exposure check
  after codec conversion and the endpoint validation before any network I/O.
* `turn` tracks an incomplete key prefix and aligns the next queue piece at
  a UTF-8 boundary. Advance the published prefix only after enqueue and wake
  both succeed. `side` coordinates a private feed with the existing side
  reducer. Only usage totals cross into the shared journal.
* `launch` accepts metadata for private settings and installed extensions.
  Both settings reads still use the same JSONC parser in the caller. Use
  `cell` for admission, interruption and retirement. Use `events` for
  validated v3 events, callback ownership and slot selection. The
  `protocol` encoders take JSON literals from the shared JSON writer.
  They leave the wire terminator to the framing layer.

## Swap estimate

These are planning budgets for a follow-up that wires this package together
with the existing argv, conversation, settings and side helpers. Each source
range is counted once on the parent tree with comments, blanks and tests
excluded. The retained column budgets for I/O, decoding, ownership and
conversion at the call sites. Measure again after integration, especially
when another change has already removed part of a range.

| Adapter | Source lines considered | Counted | Retain | Target cut |
| --- | --- | ---: | ---: | ---: |
| main | 110–122, 129–154, 163–172 | 49 | 37 | 12 |
| serve | 28–63, 74–99, 106–130, 132–201, 206–269 | 200 | 143 | 57 |
| turn | 49–127, 161–180 | 91 | 52 | 39 |
| files | 10–66, 83–182 | 136 | 64 | 72 |
| transport | 12–98, 114–168 | 121 | 53 | 68 |
| host | 12–146 | 117 | 67 | 50 |
| side | 25–28, 61–127, 138–185, 194–259 | 170 | 64 | 106 |
| cell | 20–150, 175–185, 217–248, 258–319, 332–451, 465–677 | 520 | 303 | 217 |
| **Total** | | **1,404** | **783** | **621** |

The standalone change removes zero adapter lines. Do not add this estimate
to a plan already counting the same sites. Recompute the 15% ceiling and
the 1,400-line parity reserve against the integrated inventory.

## Checks

From the repository root, run the standalone executable control in addition
to the repository dialect suite.

```sh
bun crates/codedive-cli/runtime_core/probe/mutations.ts
bun tools/proofs/inventory.ts --require-explicit-proved
```

The probe builds the Rust subset with the pinned nightly in a new temporary
directory. It checks the clean library and tests, then builds a second test
binary with selectable mutations. The baseline test lists must match.
Every production function has two substitutions. Each must trigger an
assertion in its own module. The report records source, compiler, test
binary and mutation evidence. Native proof checking runs separately.

```sh
harness=workspace/harness-tooling/repo-harness-cli
"$harness" bazel build //crates/codedive-cli/runtime_core:codedive_cli_runtime_core
"$harness" bazel test --test_env=PATH --nocache_test_results //crates/codedive-cli/runtime_core:cli_runtime_core_test
```
