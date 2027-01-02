# Stage-5 proof mutation gate

Wave 3B checks 95 proved functions with two independent changes to each body. The [manifest](../tools/proofs/mutants.v1.json) gives a concrete input and expected results before and after each change. The Rust dialect control runs both witnesses. Stage 5 uses the original Rattle declarations, AnTT specifications and proofs.

## Run offline

Use a trusted checkout. The gate compiles and executes the selected policies in scratch directories. Run it inside a disposable Linux x86-64 container with no credentials, no network and read-only inputs. It needs cgroup v2 memory events, a writable executable temporary directory, Bun 1.3.14 and `rustc +nightly-2025-09-03` with a linker. Build Rattle at `3237c1496bb7566637d2bacf51c67d8c984d4e56` first, including its Stage-5 outputs and generated call table. `RATTLE_REPO` names the upstream directory containing both `antt/` and `rattle/`.

From the project root, set `IMAGE` to a local amd64 image with those tools and `RATTLE_TREE` to the prepared upstream directory. Keep the receipt outside the checkout.

```sh
bun test tools/proofs/mutation-gate.test.ts
docker run --rm --init --platform linux/amd64 --network none --cpus 2 --memory 4096m \
  -v "$RATTLE_TREE:/upstream:ro" -e RATTLE_REPO=/upstream \
  -v "$PWD/crates:/repo/crates:ro" -v "$PWD/tools:/repo/tools:ro" \
  -w /repo "$IMAGE" bun tools/proofs/mutation-gate.ts > "$RECEIPT"
bun tools/proofs/mutation-gate.ts --verify "$RECEIPT" > /dev/null
```

Progress goes to stderr. The gate logs the SHA-256 of each compiled witness program to stderr. A valid run prints one JSON object on stdout. Exit 0 means the requested floor passed. Exit 1 preserves the receipt for survivors or a missed floor. Exit 2 invalidates the run, including a failed baseline, a bad witness, a missing tool or an unrelated diagnostic. Discard incomplete output after a signal, timeout, container failure or OOM kill.

Each compiler invocation has a 20-minute wall-clock limit, including time spent paused by the container scheduler. Each witness program has five seconds. A timeout invalidates the run.

## What counts

1. Select an explicit `proved = True` library and a root function with `#[total]` or crate-wide `#![total]`. The gate reads literal build rules, including the PKCE root and proof lists, standard-library dependencies and direct file modules. An explicit source list must match the root and its modules. Unsupported attributes, nested file modules and ambiguous source sites fail closed.
2. Check the pinned compiler and interfaces. Assemble the 41 logic libraries in upstream Bazel order and check their hashes. Rebuild checked logic and core contracts once per invocation. A library depending on `@rattle//library/std` also requires fresh contracts for its standard-library dependencies. A test-only dependency does not enter the library build. No product proof or trial cache is imported.
3. Check every complete original target before processing any mutant. Require Rust compilation with `--edition=2024 -D warnings`, successful concrete witnesses, Rattle interface, bodies, contracts, theorem and typing artifacts. Only the dialect projection removes Rattle attributes, ghost imports and specification clauses, including multiline `requires` and `ensures`.
4. For each edit, write a fresh isolated root and unchanged modules, specs and proofs. Match exactly one span inside the named body. Require a changed witness on the same input, then repeat the interface (including parse), bodies and contracts checks. Run the full Stage-5 `theorem` action with the new contracts. Only exit 1 with the named function's open goal, matching source location and expected postcondition inside its body counts as a kill. A successful theorem and typing check is a survivor. A compiler crash or failure of any earlier step cannot count.
5. Count each qualified function once. Each pair needs both `guard_relaxation` and `state_or_witness_corruption`. Review the semantic intent of each example when changing the manifest. A witness demonstrates a behavioral difference at that input. It does not establish that all inputs change or that the specification covers every requirement.

Use the obligation printed by the pinned compiler. For example, relaxing the strict inequality in `edge` must leave `returns-clause-no_cycle` open with the proposition from that clause. For an early return, keep the entire branch label, such as `returns-then-at-len-clause-cut`. Unnamed clauses use `returns` and still require the exact proposition. For OAuth's I/O contracts the compiler combines the clauses into one `returns` goal. The proposition must start with the targeted function's `-io-ensures-as-written` name.

## Coverage

| Family | Mandatory target | Paired functions | Mutants |
| --- | --- | --- | ---: |
| K1 | CLI and daemon | resume_verify_admitted, v7_attach_classify, v7_epoch_fenced, daemon_frame_admitted, tool_dispatch_admitted, persistent_counter_valid | 12 |
| K2 | Session | link, walk, owns, tail_bytes, retain, checkpoint, ticket, rank, parked, revision, typed, record, whole, part, block, plain, field, readable, ended | 38 |
| K3 | MCP authentication | ipv4, ipv6, bound | 6 |
| K3 | MCP protocol and registry | reply, method, edit, allowed, admit, server_name, bearer | 14 |
| K4 | OAuth | needs_refresh, valid_state, grant_expiry, reusable, redirect, header_size | 12 |
| K4 | PKCE encoding | symbol | 2 |
| K5 | Settings | label, model_api, supported, tier, scope, overlay | 12 |
| K6 | TLS origin | pin, label | 4 |
| K6 | Process | record_size, header, fits, stop, env_key | 10 |
| K6 | Service environment | session_key, user_key, profile_key, tool_key, shell_key, git_key, azure_key, vertex_key, bedrock_key, proxy_key, service_key | 22 |
| K7a | JSON | whitespace, descend, frame, arguments | 8 |
| K7b | TUI | boundary, clamp, advance, window | 8 |
| K8 | Ultra swarm | edge, commit, wave_cancelled, fits, fallback, settle, predict | 14 |

These 81 mandatory functions account for 162 mutations. Wave 1's 14 adjacent functions contribute another 28. They cover ACP, RPC, schedule, update, logs, keys, goals and MCP authentication's `callback` and `permit`. The two earlier authentication pairs retain their adjacent classification. The PKCE pair checks alphabet selection only.

The TLS witnesses check offline refusal of a non-loopback route and the SNI decision for a DNS name. Each of the ten service key groups admits an extra name in one mutant and loses a permitted name in the other. Another pair changes the combined service decision. The unit tests compare all 62 case-sensitive names, including the single private `_CODEDIVE_MCP_INPUTS` binding and both spellings of the four proxy variables, with the bytes in the AnTT specification.

The JSON witnesses check the whitespace set, the depth limit, a trailing byte, retention of outer whitespace and the exact `INVALID_JSON` marker and bytes. Dropping byte 255 from a refused input must fail even when the marker is unchanged.

The default `wave_3b_passed` floor retains Wave 3A coverage and requires both TLS and system policy, both JSON and TUI, all 28 adjacent refusals and zero survivors. See the [minimum pair counts](../tools/proofs/README.md). The receipt separates `critical_killed_by_proof` from `adjacent_killed_by_proof`.

## Receipt consumption

```sh
bun tools/proofs/mutation-gate.ts --verify "$RECEIPT" --require-milestone-floor > /dev/null
```

Both `milestone_72_gate_met` and `proof_mutation_gate_passed` require at least one mandatory pair in **each** family K1 through K8, at least 36 distinct mandatory functions, at least 72 mandatory kills and zero survivors anywhere. Adjacent kills never fill these gaps. Use `--require-milestone-floor` alone to apply this floor during a fresh run.

A consumer can import `verifyReceipt` from [the gate](../tools/proofs/mutation-gate.ts) and pass the parsed JSON. Treat a thrown error, missing receipt or any value other than strict `true` for `proof_mutation_gate_passed` as inadmissible. Keep the original JSON field order. The verifier rebuilds the plan from the checkout, recomputes source, build, spec, proof, mutant and diagnostic digests, checks evidence and rederives the totals. The outer `receipt_sha256` covers compact JSON before that field is appended. Each result retains the compiler diagnostic and stage hashes. The source aggregate includes target names, build rules and module sources.

A hash binds bytes and cannot authenticate who ran the compiler. Bind the receipt file digest to the reviewed commit externally. Require a separate clean replay by an independent non-founder verifier before admission. The source checks and synthetic unit tests alone provide no Stage-5 verdict.
