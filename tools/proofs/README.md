# Stage-5 mutation gate

Wave 3B checks 96 proved functions with a guard relaxation and a state or
witness corruption for each. The [manifest](mutants.v1.json) binds each edit
to an input, the original and changed results, and an exact proof goal.

| Family | Mandatory policy | Pairs |
| --- | --- | ---: |
| K1 | CLI and daemon | 6 |
| K2 | Session replay, leases, queue ordering, typed input, record size and saved chat verification | 19 |
| K3 | MCP authentication, protocol and registry | 10 |
| K4 | OAuth and PKCE alphabet selection | 7 |
| K5 | Settings | 6 |
| K6 | TLS origin and DNS labels | 2 |
| K6 | Process startup, supervision and service environment | 17 |
| K7a | Lossless JSON refusal | 4 |
| K7b | TUI UTF-8 cuts, clamping, movement and selections | 4 |
| K8 | Swarm | 7 |

The default `wave_3b_passed` floor requires these minimum counts, the 28
adjacent refusals from earlier waves and zero survivors. The current plan
has 164 mandatory and 28 adjacent mutations. K7a and K7b count as one
family. TLS, system policy, JSON and TUI each have a separate minimum.

Follow the [offline setup and compiler pins](../../docs/PROOF_MUTATION_GATE.md#run-offline).
Run `bun test tools/proofs/` separately. In disposable Linux x86-64 scratch,
run `bun tools/proofs/mutation-gate.ts` and capture stdout outside the checkout.
The gate rebuilds checked logic and library contracts, then proves every
unmodified target before trying changes. Reused body digests invalidate the run.

Compare `shasum -a 256 "$RECEIPT"` with the published file digest. On Darwin,
both commands below should exit 0 and reproduce the Linux JSON byte for byte.

```sh
bun tools/proofs/mutation-gate.ts --verify "$RECEIPT"
bun tools/proofs/mutation-gate.ts --verify "$RECEIPT" --require-milestone-floor
```

The second command checks the project milestone of eight families, at least
36 mandatory pairs, 72 mandatory refusals and zero survivors. Exit 1 means
the requested floor failed. Exit 2 invalidates the run. Independent replay
is still required.
