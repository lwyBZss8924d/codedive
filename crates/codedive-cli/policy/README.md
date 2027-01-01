# CLI and daemon admission policy

This standalone, core-only library models six decisions at the CLI boundary.
It performs no I/O. Callers supply facts about the journal, lease, input frame,
tool registry and stored output. The library does not read or change a session.

| Decision | Contract |
| --- | --- |
| `resume_verify_admitted` | Accept a version 3 journal only with a valid chain, a matching digest and no pending turn. |
| `v7_attach_classify` | Check the worker generation before the cursor. An equal cursor is valid for replay. A cursor past the durable sequence is refused. |
| `v7_epoch_fenced` | Allow a control mutation only with a lease and a matching, nonzero active epoch. |
| `daemon_frame_admitted` | Require a newline and a nonempty frame within the configured limit, which cannot exceed 128 KiB. EOF never substitutes for a newline. |
| `tool_dispatch_admitted` | Refuse a closing worker first, then an unknown tool, then malformed arguments. For a valid call, a built-in takes precedence over an MCP registration. |
| `persistent_counter_valid` | Require a 2 MiB cap, a matched counter pair and a retained prefix of exactly `min(raw_bytes, cap_bytes)` bytes. |

The frame decision is independent of EOF. A caller can buffer an incomplete
line while the stream is open and must discard it at EOF. A complete final
line remains eligible. Only the two dispatch results authorize invoking a
tool. An invalid JSON result leaves the turn for the caller to preserve.

For the `<name>.bytes` sidecar, the second word must equal `!raw_bytes`.
This is equivalent to XOR of the two words yielding `u64::MAX`. The AnTT
specification uses subtraction from that maximum, so even the largest
counter fits without adding one.

## Verification

From the repository root with the [Rattle toolchain](../../../docs/ENV_BOOTSTRAP.md)
available, run

```sh
bazel build //crates/codedive-cli/policy:codedive_cli_policy
bazel test //crates/codedive-cli/policy:cli_policy_test
```

The postconditions in [the library](src/lib.rt) use the [AnTT definitions](specs/Lib.antt).
The [proof module](proofs/Lib.antt) applies the core tactic to every obligation.
The tests exercise decision precedence, boundary equality and inconsistent counters.
