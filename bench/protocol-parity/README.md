# Prime Agent v0.10.10 wire kernel

This Phase 1 target checks JSONL frame boundaries, the discriminants of decoded
JSON objects and the pure decisions that depend on them. It has no socket,
credential, clock or CLI dependency. The host still owns JSON parsing, payload
schemas, client identity, I/O and durable effects. No end-to-end parity receipt
is produced here.

## Reproduce the checks

```sh
bun tools/proofs/inventory.ts
bun test tools/proofs/inventory.test.ts
bun test tools/ci/proofs.test.ts
bun bench/protocol-parity/verify.ts
bash crates/codedive-wire-spec/dialect.sh
workspace/harness-tooling/repo-harness-cli bazel build //crates/codedive-wire-spec:codedive_wire_spec
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-wire-spec:wire_spec_test
```

The existing source CI discovers the inventory and manifest checks via
`tools/ci/proofs.test.ts`. The dialect control strips proof syntax in a temporary
directory. Only the pinned Rattle build verifies the original postconditions.
To audit provenance, give `verify.ts` a local Prime Git checkout as its sole argument.
It reads the commit named in the manifest and checks the release tag, typed enums,
command name mapping, malformed-command table, routing, update gates and line limit.

## Reading the manifest

Indices are local table positions, never transmitted integers. Commands use
`command.type`, outbound variants use `type`, and response errors use
`errorInfo.code`. The kernel proves the first exact match or the table length
on a miss. The AnTT model lists each spelling independently. `wire_tag` applies
the reverse map. A missing error object remains absent. An unrecognized code
decodes to `Unknown` and has the canonical spelling `unknown`.

* `frame` takes the accumulated prefix. On `Pending`, append the next chunk.
  Consume exactly the returned byte count on `Line`, including LF. Close on
  `Oversize`. Requiring LF within 128 KiB is a `documented_safety_fix` relative
  to Prime's 32 MiB client limit. The host decides what to do on EOF.
* `inbound` takes the payload decoder's verdict and the result of `current`.
  Only its dispatch bit permits execution. Session-plane tags may travel over
  a direct worker connection. Read-only includes the three attach-related
  requests, which are fenced while stopping. The six drain mutations are
  allowed during draining. Malformed `factory_activity` and
  `worker_idle_passivation` are unknown to the diagnostic list even though
  both are legal typed commands.
* `replay` uses `resume_sequence` and checks generation before position.
  `advance` accepts one contiguous durable event on a bound stream.
  `outbound` returns the exact event slot plus a local family for routing.

## Proof inventory accounting

`docs/PROOF_INVENTORY.json` pairs each hosted target with a proved library
and executable oracle. Pairings identify the policy to check at that boundary.
They do not certify a production call path or extend a theorem over foreign code.
Every adapter ceiling counts physical source lines, including tests. A test
target inherits its crate's source budget. The two non-Rattle build rules are
tracked separately.

The inventory counts unique BUILD-owned production `.rt` lines excluding
blank lines, comments, test items, test modules and probe binaries. Multi-line
string literals count once. Hosted glue excludes only listed binding files
in the `codedive-sys` and `codedive-tls` libraries with production `unsafe`
blocks or foreign declarations. Callers count in full, including queue and
input policy in files that also access the terminal.

The initial inventory on `c332fc0` counts 13,171 hosted lines minus 1,851
binding lines, leaving 11,320 / 45,845 (24.6919%). CI requires `glueRatchet`
to match the measured counts and rejects increases in either glue lines or
their exact fraction against the base inventory. Record improvements in the
same change so the next comparison uses the tighter limits.

Pillar 1A remains pending. Run
`bun tools/proofs/inventory.ts --require-milestone-ceiling` for milestone
acceptance. It exits nonzero above 15%, initially 4,444 lines over the
6,876-line allowance.
