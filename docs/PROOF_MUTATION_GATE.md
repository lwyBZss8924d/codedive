# Stage-5 proof mutation gate

A passing Wave 1 run means 23 proved functions each rejected two different changes to their bodies. The [manifest](../tools/proofs/mutants.v1.json) supplies an input for each edit and the different results expected from the original and changed programs. The dialect control runs both witnesses. The proof check uses the original AnTT specifications, contracts and proof sources.

## Run offline

Use a trusted checkout. The gate compiles and executes the selected policies in scratch directories. Run it inside a disposable Linux x86-64 container with no credentials, no network and read-only inputs. It needs cgroup v2 memory events, a writable executable temporary directory, Bun 1.3.14 and `rustc +nightly-2025-09-03` with a linker. Build Rattle at `3237c1496bb7566637d2bacf51c67d8c984d4e56` first, including its Stage-5 outputs and generated call table. `RATTLE_REPO` names the upstream directory containing both `antt/` and `rattle/`.

From the project root, set `IMAGE` to a local amd64 image with those tools and `RATTLE_TREE` to the prepared upstream directory. Keep the receipt outside the checkout.

```sh
bun test tools/proofs/mutation-gate.test.ts
docker run --rm --platform linux/amd64 --network none --cpus 2 --memory 4g \
  -v "$RATTLE_TREE:/upstream:ro" -e RATTLE_REPO=/upstream \
  -v "$PWD/crates:/repo/crates:ro" -v "$PWD/tools:/repo/tools:ro" \
  -w /repo "$IMAGE" bun tools/proofs/mutation-gate.ts > "$RECEIPT"
bun tools/proofs/mutation-gate.ts --verify "$RECEIPT" > /dev/null
```

Progress goes to stderr. A valid run prints one JSON object on stdout. Exit 0 means the requested floor passed. Exit 1 preserves the receipt for survivors or a missed floor. Exit 2 invalidates the run, including a failed baseline, a bad witness, a missing tool or an unrelated diagnostic. Discard incomplete output after a signal, timeout, container failure or OOM kill.

## What counts

1. Select an explicit `proved = True` library and a function with `#[total]` or a crate-wide `#![total]` and the named `ensures` clause. This version supports single-file, core-only policy libraries with the repository's standard layout. Unsupported build attributes, extra proof modules and ambiguous source sites fail closed.
2. Check the Stage-5 compiler and core interfaces against their pins. Assemble the 41 logic libraries in upstream Bazel order and check their hashes. Rebuild checked logic and core contracts once per invocation. No product proof or trial cache is imported.
3. Check each complete original target before processing any mutant. Require Rust compilation with `--edition=2024 -D warnings`, successful concrete witnesses, Rattle interface, bodies, contracts, theorem and typing artifacts. The Rust projection removes only Rattle attributes and single-line clauses.
4. For each edit, write a fresh isolated root and unchanged specs and proofs. Match exactly one span inside the named body. Require a changed witness on the same input, then repeat the interface (including parse), bodies and contracts checks. Run the full Stage-5 `theorem` action with the new contracts. Only exit 1 with the named function's open goal, matching source location and expected postcondition inside its body counts as a kill. A successful theorem and typing check is a survivor. A compiler crash or failure of any earlier step cannot count.
5. Count each qualified function once. Each pair needs both `guard_relaxation` and `state_or_witness_corruption`. Review the semantic intent of each example when changing the manifest. A witness demonstrates a behavioral difference at that input. It does not establish that all inputs change or that the specification covers every requirement.

Use the obligation printed by the pinned compiler. For example, `edge` must fail `returns-clause-no_cycle` when its strict inequality is relaxed. For OAuth's I/O contracts the compiler combines the clauses into one `returns` goal. The gate also requires the proposition to start with the targeted function's `-io-ensures-as-written` name.

## Wave 1 and milestone coverage

| Family | Policy | Functions | Mandatory kernel |
| --- | --- | --- | --- |
| K8 | Ultra swarm | edge, commit, wave_cancelled, fits, fallback, settle, predict | Yes |
| K4 | OAuth | needs_refresh, valid_state | Yes |
| K1 | ACP | admit, settle | Adjacent |
| K1 | RPC | lifecycle, accept_seq | Adjacent |
| K1 | Schedule | advance_due | Adjacent |
| K1 | Update | admit, launcher, cutoff | Adjacent |
| K1 | Logs | permitted_field | Adjacent |
| K3 | MCP authentication | callback, permit | Adjacent |
| K5 | Keys | select | Adjacent |
| K8 | Goals | transition, settle | Adjacent |

The default Wave 1 floor is 36 kills on 18 paired functions with zero survivors. Only the named mandatory kernel crates contribute to the milestone. Related wire, configuration, authorization and billing policies exercise the harness without filling gaps in the eight required families. Wave 1 covers nine mandatory functions in K4 and K8.

## Receipt consumption

```sh
bun tools/proofs/mutation-gate.ts --verify "$RECEIPT" --require-milestone-floor > /dev/null
```

This command must exit 1 for a clean Wave 1 receipt. For the milestone it requires at least 72 proof kills across at least 36 distinct mandatory functions covering K1 through K8 and zero survivors anywhere. Use `--require-milestone-floor` alone to apply this floor during a fresh run.

A consumer can import `verifyReceipt` from [the gate](../tools/proofs/mutation-gate.ts) and pass the parsed JSON. Treat a thrown error, missing receipt or any value other than strict `true` for `proof_mutation_gate_passed` as inadmissible. Keep the original JSON field order. The verifier rebuilds the plan from the checkout, recomputes source, build, spec, proof, mutant and diagnostic digests, checks evidence and rederives the totals. The outer `receipt_sha256` covers compact JSON before that field is appended. Each result retains the compiler diagnostic and stage hashes. The source aggregate includes target names and build rules.

A hash binds bytes and cannot authenticate who ran the compiler. Bind the receipt file digest to the reviewed commit externally. Require a separate clean replay by an independent non-founder verifier before admission. The source checks and synthetic unit tests alone provide no Stage-5 verdict.
