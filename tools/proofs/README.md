# Stage-5 mutation gate

Wave 3A checks 64 contracts with a guard relaxation and a state or witness
corruption for each. The [manifest](mutants.v1.json) binds each edit to an
input, the original and changed results, and one exact proof goal.

| Family | Mandatory policy | Pairs |
| --- | --- | ---: |
| K1 | CLI and daemon | 6 |
| K2 | Session replay, leases and queue ordering | 10 |
| K3 | MCP authentication, protocol and registry | 10 |
| K4 | OAuth and PKCE alphabet selection | 7 |
| K5 | Settings | 6 |
| K7b | TUI UTF-8 cuts, clamping, movement and selections | 4 |
| K8 | Swarm | 7 |

The default `wave_3a_passed` floor requires at least these counts in each
family, all 28 adjacent refusals from earlier waves and zero survivors.
The 100 mandatory mutations cover seven families. K6 and the JSON part of
K7 are pending. An adjacent policy cannot satisfy a missing family.

Use the [offline setup and compiler pins](../../docs/PROOF_MUTATION_GATE.md#run-offline)
with four CPUs, 6 GiB of memory, read-only inputs and disk-backed scratch.
Run `bun test tools/proofs/` separately. In the disposable Linux container run
`bun tools/proofs/mutation-gate.ts` and capture stdout outside the checkout.
The gate rebuilds checked logic and library contracts, then proves the
unmodified targets before trying any changes. Reused body digests invalidate
the run. The Rust control checks the exact contents of the session path and
both ends of each selection.

On Darwin, set `RECEIPT` to the Linux x86-64 Stage-5 receipt path.
Compare `shasum -a 256 "$RECEIPT"` with the published file digest.
`--verify-receipt <path>` exits 2 without checking the file.
For Wave 3A, expect exit 0 and byte-identical output from `--verify`.
Run `bun tools/proofs/mutation-gate.ts --verify "$RECEIPT"` to recheck the
receipt against the checkout. Adding `--require-milestone-floor` exits 1
for Wave 3A even with 128 refusals. The milestone requires all eight
families, at least 36 mandatory pairs and 72 mandatory refusals. Exit 2
invalidates the run. Independent replay is still required.
