import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, exitCode, mutate, plan, policy, project, receipt, verifyReceipt, witness } from "./mutation-gate";
import rows from "./mutants.v1.json";

const p = plan(rows);
const edge = p.cases[0];

test("each contract has two different single-site edits in one total function", () => {
  expect(rows.length).toBeGreaterThanOrEqual(95);
  expect(p.cases.filter(c => c.critical).length).toBeGreaterThanOrEqual(162);
  expect(p.cases.filter(c => !c.critical).length).toBe(28);
  for (const family of ["K3", "K4", "K5"]) {
    expect(p.cases.some(c => c.critical && c.family === family && !["valid_state", "needs_refresh"].includes(c.fn))).toBe(true);
  }
  expect(p.cases.length).toBe(2 * rows.length);
  expect(new Set(p.cases.map(c => c.mutant_sha256)).size).toBe(p.cases.length);
  expect(edge.mutated).toContain("source <= target");
  expect(edge.mutated).toContain("ensures exact { (result ≡ true) ↔ (source < target) }");
  expect(edge.t.source).not.toContain("source <= target");
  expect(p.cases.some(c => c.t.source.includes("#[total]"))).toBe(true);
  expect(p.cases.some(c => c.t.source.includes("#![total]"))).toBe(true);
});

test("CLI, session and TUI cover every total policy function in both directions", () => {
  for (const [target, family] of [["codedive_cli_policy", "K1"], ["session_policy", "K2"], ["tui_policy", "K7"]]) {
    const t = p.targets.find(t => t.target === target)!;
    const functions = [...t.source.matchAll(/^#\[total\]\n(?:pub )?fn (\w+)/gm)].map(m => m[1]);
    expect(functions.length).toBeGreaterThan(0);
    const cases = p.cases.filter(c => c.t === t && c.critical && c.family === family);
    expect(cases.map(c => c.fn).sort()).toEqual(functions.flatMap(fn => [fn, fn]).sort());
  }
});

test("session witnesses distinguish equal lengths from equal words and keep the inclusive record limit", () => {
  const [guard, state] = p.cases.filter(c => c.fn === "typed");
  expect(witness(guard, true)).toContain('typed("old", String::from("new"))');
  expect(witness(guard, true)).toContain('Some("new")');
  expect(witness(state, false)).toContain('Some("same")');
  expect(() => mutate(guard.t.source, guard.fn, { ...guard.edit, args: '"old", String::from(call())' })).toThrow("invalid witness");
  expect(p.cases.filter(c => c.fn === "record").map(c => [c.edit.args, c.edit.before, c.edit.after]))
    .toEqual([["1048577", "false", "true"], ["1048576", "true", "false"]]);
});

test("every group in the 62-name service allowlist has an extra and a dropped key", () => {
  const sys = p.targets.find(t => t.target === "codedive_sys_policy")!;
  const keys = [...sys.source.matchAll(/key\.cmp\("([A-Za-z_]+)"\)\.is_eq\(\)/g)].map(m => m[1]);
  const spec = sys.specs.find(s => s.name === "Lib.antt")!;
  const names = [...spec.text.matchAll(/text_eq key \[ ([\d, ]+) \]/g)]
    .map(m => String.fromCharCode(...m[1].split(", ").map(Number)));
  expect(new Set(keys).size).toBe(62);
  expect(keys).toContain("_CODEDIVE_MCP_INPUTS");
  expect(keys).not.toContain("_CODEDIVE_MCP_INPUTS_EXTRA");
  expect(keys.sort()).toEqual(names.sort());
  const groups = [...sys.source.matchAll(/^fn (\w+_key)\(key: &str\)/gm)].map(m => m[1]);
  expect(groups.length).toBe(10);
  for (const fn of [...groups, "service_key"]) {
    const [guard, state] = p.cases.filter(c => c.t === sys && c.fn === fn);
    expect(keys).not.toContain(JSON.parse(guard.edit.args));
    expect(keys).toContain(JSON.parse(state.edit.args));
    expect([guard.edit.before, guard.edit.after, state.edit.before, state.edit.after]).toEqual(["false", "true", "true", "false"]);
  }
});

test("TLS and JSON compare the exact name, SNI flag, frame and refusal bytes", () => {
  const state = (fn: string) => p.cases.find(c => c.fn === fn && c.polarity === "state_or_witness_corruption")!;
  expect(witness(state("pin"), false)).toContain('Some(("host", false))');
  expect(witness(state("frame"), true)).toContain("observed.as_deref()");
  expect(witness(state("frame"), true)).toContain('Some("1 ")');
  const args = state("arguments");
  expect(witness(args, true)).toContain('Err(("INVALID_JSON", [255]))');
  expect(witness(args, false)).toContain('Err(("INVALID_JSON", []))');
  for (const change of [
    { args: "&[call()], false, false" }, { args: '"host", false, true, IpAddr::from([192, 0, 2, call()])' },
    { after: 'Err(("INVALID_JSON", [..]))' }, { after: "Ok(_)" }, { after: 'Some(("host", _))' },
    { to: 'Err((INVALID_JSON, b"")); panic!()' },
  ]) expect(() => mutate(args.t.source, args.fn, { ...args.edit, ...change })).toThrow();
});

test("ancestry, multibyte text and optional ranges use literal witnesses only", () => {
  const walk = p.cases.find(c => c.fn === "walk")!;
  expect(witness(walk, false)).toContain("observed.as_deref()");
  expect(witness(walk, false)).toContain("Some([])");
  expect(witness(p.cases.find(c => c.fn === "window")!, false)).toContain("Some((1, 1))");
  expect(witness(p.cases.find(c => c.fn === "boundary")!, true)).toContain('"é", 1');
  for (const invalid of [
    { args: "&[call()]" }, { args: '"é"); panic!(); ("文"' },
    { after: "Some([..])" }, { after: "Some((_, 2))" }, { after: "Some([0]); panic!()" },
  ]) expect(() => mutate(walk.t.source, walk.fn, { ...walk.edit, ...invalid })).toThrow("invalid witness");
});

test("invalid attribution, duplicate or partial pairs, and unsafe paths fail closed", () => {
  const row = rows[0];
  for (const change of [
    { crate: "../crates/codedive-ultra-swarm" }, { crate: "codedive-missing" },
    { target: "codedive_ultra_swarm" }, { target: "ultra_swarm_test" }, { function: "edge.*" },
    { family: "K9" }, { family: "K3" }, { guard_relaxation: null }, { polarity: "anything" },
    { state_or_witness_corruption: row.guard_relaxation },
  ]) expect(() => plan([{ ...row, ...change } as typeof row])).toThrow();
  expect(() => plan([])).toThrow();
  expect(() => plan([row, row])).toThrow("duplicate function");
  const { state_or_witness_corruption, ...half } = row;
  expect(() => plan([half as typeof row])).toThrow();
});

test("only the exact library rule counts, with no escape hatches", () => {
  const { build, target } = edge.t;
  for (const attr of ["", "proved = False,", "# proved = True,", "axioms = [],",
    "proved = True,\n    unproved = [\"edge\"],", "proved = True,\n    specs = [],"]) {
    expect(() => policy(build.replace("proved = True,", attr), target)).toThrow();
  }
  expect(() => policy(build + build, target)).toThrow();
});

test("accept explicit PKCE proof inputs, literal source lists and standard library dependencies only", () => {
  const pkce = p.targets.find(t => t.target === "oauth_pkce")!;
  expect(pkce.root).toBe("pkce.rt");
  expect(() => policy(pkce.build.replace(', "proofs/Invariants.antt"', ""), pkce.target)).toThrow();
  const build = `rattle_library(
    name = "codedive_json",
    proved = True,
    srcs = [
        "src/lib.rt",
        "src/parse.rt",
        "src/tests.rt",
    ],
    deps = ["@rattle//library/std"],
)`;
  expect(policy(build, "codedive_json").std).toBe(true);
  expect(policy(build.replace("deps =", "test_deps ="), "codedive_json").std).toBe(false);
  for (const invalid of [build.replace("std", "other"), build.replace("parse", "../parse"),
    build.replace("proved = True", "proved = False"), build.replace("deps =", "unproved =")]) {
    expect(() => policy(invalid, "codedive_json")).toThrow();
  }
});

test("multiline clauses stay in the proof, never in the dialect or the mutation span", () => {
  const source = `#[total]
fn decide(n: u8) -> bool
    requires {
        n < 12
    }
    ensures exact {
        (result ≡ true) ↔
        (n < 10)
    }
{
    n < 10
}`;
  const edit = { from: "n < 10", to: "n <= 10", goal: "returns-clause-exact", args: "10", before: "false", after: "true" };
  const result = mutate(source, "decide", edit);
  expect(result.proposition).toBe("⟦(result ≡ true) ↔ (n < 10)⟧");
  expect(result.mutated).toBe(source.replace("    n < 10\n}", "    n <= 10\n}"));
  expect(project(source).trim().split("\n").filter(Boolean)).toEqual(["fn decide(n: u8) -> bool", "{", "    n < 10", "}"]);
  expect(() => mutate(source, "decide", { ...edit, from: "n < 12" })).toThrow();
  expect(() => mutate(source.replace("ensures", "requires"), "decide", edit)).toThrow();
});

test("reject no-ops, ambiguous sites, changed contracts, non-total bodies and injected code", () => {
  const { t, edit, fn } = edge;
  for (const change of [
    { to: edit.from }, { to: "source  < target" }, { from: "e" }, { from: "absent" },
    { from: "target ≤ source" }, { from: "settled & expected" }, { to: "false } fn other() {" },
    { goal: "" }, { goal: "returns" }, { goal: "returns-clause-ex" },
    { args: "2); panic!(); (" }, { after: edit.before }, { before: "true; exit(1)" },
  ]) expect(() => mutate(t.source, fn, { ...edit, ...change })).toThrow();
  expect(() => mutate(t.source.replace("#![total]", ""), fn, edit)).toThrow();
  expect(() => mutate(t.source + t.source, fn, edit)).toThrow();
});

// Synthetic compiler records exercise the parser and receipt checks only.
function refusal(c = edge) {
  const stderr = "error: `" + c.fn + "` has goals that its tactic doesn't prove\n" +
    `${String(c.lines.declaration).replace(/./g, " ")}--> src/${c.t.root}:${c.lines.declaration}:1\n` +
    `    goal ${c.edit.goal}, line ${c.lines.first} : ` +
    c.lines.proposition + (c.lines.io ? "{ } io.old io.old" : "") +
    "\n\nfound 1 error\n";
  return { status: 1, stdout: "", stderr };
}
const ok = { status: 0, stdout: "", stderr: "" };

test("the two clamp mutations open different branches of the same floor clause", () => {
  const [guard, state] = p.cases.filter(c => c.fn === "clamp");
  expect(guard.edit.goal).toBe("returns-then-pos-boundary-clause-floor");
  expect(state.edit.goal).toBe("returns-then-boundary-clause-floor");
  expect(() => classify(guard, refusal(state))).toThrow("invalid theorem");
  expect(() => classify(state, refusal(guard))).toThrow("invalid theorem");
});

test("an early return must fail on the specified branch as well as the specified clause", () => {
  const source = `#[total]
pub fn boundary(at: usize, len: usize) -> bool
    ensures cut { (result ≡ true) ↔ (at ≤ len) }
{
    if at >= len { return at == len; }
    true
}`;
  const edit = { from: "at == len", to: "at >= len", goal: "returns-then-at-len-clause-cut",
    args: "2, 1", before: "false", after: "true" };
  const { mutated, ...lines } = mutate(source, "boundary", edit);
  const c = { ...edge, fn: "boundary", edit, lines, mutated };
  const r = refusal(c);
  expect(classify(c, r)).toBe("killed_by_proof");
  for (const label of ["returns-clause-cut", "returns-else-at-len-clause-cut", "returns-then-at-len-clause-other"]) {
    expect(() => classify(c, { ...r, stderr: r.stderr.replace(edit.goal, label) })).toThrow();
  }
  expect(() => mutate(source, "boundary", { ...edit, goal: "returns-then-at-len-clause-other" })).toThrow();
});

test("IO contracts need the grouped return goal and a function-specific proposition", () => {
  const c = p.cases.find(x => x.fn === "needs_refresh")!;
  const r = refusal(c);
  expect(classify(c, r)).toBe("killed_by_proof");
  expect(() => mutate(c.t.source, c.fn, { ...c.edit, goal: "returns-clause-due" })).toThrow();
  expect(() => classify(c, { ...r, stderr: r.stderr.replace("needs_refresh-io", "valid_state-io") })).toThrow();
  expect(() => classify(c, { ...r, stderr: r.stderr.replace("goal returns,", "goal returns-clause-due,") })).toThrow();
});

test("only the named function, source line and exact open goal can kill", () => {
  const r = refusal();
  expect(classify(edge, r)).toBe("killed_by_proof");
  expect(classify(edge, ok)).toBe("survived");
  for (const status of [0, 2, 101, 124, 134, 137, 139, 143]) {
    expect(() => classify(edge, { ...r, status })).toThrow();
  }
  for (const stderr of [
    "", "error: bad syntax", "error: missing file", r.stderr.replace("edge", "edge_other"),
    r.stderr.replace("  -->", "   -->"),
    r.stderr.replace("policy.rt", "other.rt"), r.stderr.replace(":1\n", ":2\n"),
    r.stderr.replace(edge.lines.proposition, "⟦result ≡ false⟧"),
    r.stderr.replace(edge.edit.goal, edge.edit.goal + "_other"), r.stderr.replace(/line \d+/, "line 1"),
    r.stderr.replace("found 1 error", ""), r.stderr.replace("found 1 error", "found 2 errors"),
    ...["error: mismatched types", "panicked", "out of memory", "timeout", "segmentation fault", "step limit",
      "resource limit", "broke off", "own limit", "unproved module"]
      .map(s => r.stderr.replace("found 1 error", s + "\nfound 1 error")),
  ]) expect(() => classify(edge, { ...r, stderr })).toThrow();
  expect(() => classify(edge, { ...r, stdout: "error" })).toThrow();
});

const digest = "1".repeat(64);
const stages = { interface_sha256: digest, bodies_sha256: digest, contracts_sha256: digest };
const baseline = { ...ok, ...stages, verified: { theorem_sha256: digest, typing_sha256: digest } };
const body = (i: number) => i.toString(16).padStart(64, "0");
const killed = (c: typeof edge, i: number) => ({
  ...stages, bodies_sha256: body(p.targets.length + i), ...refusal(c), verified: null,
});
const evidence = {
  baselines: p.targets.map((_, i) => ({ ...baseline, bodies_sha256: body(i) })),
  mutants: p.cases.map(killed),
};

test("a matching goal cannot rescue a reused baseline or mutant body", () => {
  for (const stale of [evidence.baselines[0], evidence.mutants[1]]) {
    const mutants = [...evidence.mutants];
    mutants[0] = { ...mutants[0], bodies_sha256: stale.bodies_sha256 };
    expect(() => receipt(p, { ...evidence, mutants })).toThrow("reused Stage-5 body evidence");
  }
});

test("one survivor fails the wave, missing stages and baseline failures invalidate the run", () => {
  const mutants = [baseline, ...evidence.mutants.slice(1)];
  const r = receipt(p, { ...evidence, mutants });
  expect(r.survivors).toBe(1);
  expect(r.wave_1_passed).toBe(false);
  expect(r.wave_2_passed).toBe(false);
  expect(r.wave_3a_passed).toBe(false);
  expect(r.wave_3b_passed).toBe(false);
  expect(exitCode(r, true)).toBe(1);
  expect(r.critical_killed_by_proof).toBe(r.critical_functions * 2 - 1);
  expect(exitCode(r, false)).toBe(1);
  expect(r.killed_by_proof).toBe(r.total_mutants - 1);
  expect(() => receipt(p, { ...evidence, mutants: mutants.slice(1) })).toThrow();
  for (const bad of [{ ...baseline, verified: null }, { ...baseline, bodies_sha256: "" }, evidence.mutants[0]]) {
    expect(() => receipt(p, { ...evidence, baselines: [bad, ...evidence.baselines.slice(1)] })).toThrow();
  }
});

test("the default floor cannot substitute other families or adjacent pairs for a missing policy", () => {
  const cases = p.cases.map(c => c.fn === "resume_verify_admitted" ? { ...c, family: "K2" } : c);
  const r = receipt({ ...p, cases }, evidence);
  expect(r.critical_killed_by_proof).toBe(162);
  expect(r.wave_2_passed).toBe(true);
  expect(r.wave_3a_passed).toBe(false);
  expect(exitCode(r, false)).toBe(1);
});

test("Wave 3B requires the new session and proxy pairs even when the milestone is met", () => {
  for (const fn of ["typed", "record", "whole", "part", "block", "plain", "field", "readable", "ended", "proxy_key"]) {
    const cases = p.cases.filter(c => c.fn !== fn);
    const r = receipt({ ...p, cases }, { ...evidence, mutants: cases.map(killed) });
    expect(r.milestone_72_gate_met).toBe(true);
    expect(r.wave_3b_passed).toBe(false);
  }
});

test("one half of TLS/system or JSON/TUI cannot cover the other in Wave 3B", () => {
  for (const target of ["codedive_tls_policy", "codedive_sys_policy", "codedive_json", "tui_policy"]) {
    const cases = p.cases.filter(c => c.t.target !== target);
    const r = receipt({ ...p, cases }, { ...evidence, mutants: cases.map(killed) });
    expect(r.critical_families.length).toBe(8);
    expect(r.wave_3b_passed).toBe(false);
    expect(exitCode(r, false)).toBe(1);
  }
});

test("receipt binds current sources, manifest, proof evidence and milestone totals", () => {
  const r = receipt(p, evidence);
  expect(verifyReceipt(JSON.parse(JSON.stringify(r))).wave_2_passed).toBe(true);
  expect(r.wave_3a_passed).toBe(true);
  expect(r.wave_3b_passed).toBe(true);
  expect(r.critical_families).toEqual(["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8"]);
  expect(r.critical_functions).toBe(81);
  expect(r.critical_killed_by_proof).toBe(162);
  expect(r.killed_by_proof).toBe(190);
  expect(r.critical_killed_by_proof + r.adjacent_killed_by_proof).toBe(r.killed_by_proof);
  expect(exitCode(r, false)).toBe(0);
  expect(r.milestone_72_gate_met).toBe(true);
  expect(r.proof_mutation_gate_passed).toBe(true);
  for (const key of Object.keys(r).filter(k => k.endsWith("_sha256"))) {
    expect(() => verifyReceipt({ ...r, [key]: digest })).toThrow();
  }
  expect(() => verifyReceipt({ ...r, killed_by_proof: 72, milestone_72_gate_met: true })).toThrow();
  expect(() => verifyReceipt({ ...r, critical_killed_by_proof: r.killed_by_proof })).toThrow();
  expect(() => verifyReceipt({ ...r, results: [...r.results].reverse() })).toThrow();
  const copy = structuredClone(r);
  copy.results[0].evidence.stderr += "extra";
  expect(() => verifyReceipt(copy)).toThrow();
});

test("CLI preserves a verified receipt and exits 0 for the complete milestone", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-mutations-"));
  try {
    const file = join(dir, "receipt.json");
    const bytes = JSON.stringify(receipt(p, evidence)) + "\n";
    writeFileSync(file, bytes);
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "mutation-gate.ts"),
      "--verify", file, "--require-milestone-floor"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Exercise the arithmetic independently of the current manifest and its eligible crates.
test("the milestone needs 36 paired kernel functions, eight families and zero survivors", () => {
  const cases = Array.from({ length: 72 }, (_, i) => ({
    ...p.cases[i % 2], id: String(Math.floor(i / 2)), family: "K" + (Math.floor(i / 2) % 8 + 1),
  }));
  const score = (wave: typeof cases) => receipt({ ...p, cases: wave }, {
    baselines: evidence.baselines, mutants: wave.map(killed),
  });
  expect(exitCode(score(cases), true)).toBe(0);
  expect(score(cases.slice(2)).milestone_72_gate_met).toBe(false);
  expect(score(cases.map(c => c.id === "35" ? { ...c, id: "0" } : c)).milestone_72_gate_met).toBe(false);
  for (let i = 1; i <= 8; i++) {
    const missing = "K" + i;
    const wave = cases.map(c => c.family === missing ? { ...c, family: i === 1 ? "K2" : "K1" } : c);
    const r = score([...wave, ...cases.slice(0, 2).map(c => ({ ...c, id: "36", family: missing, critical: false }))]);
    expect(r.critical_killed_by_proof).toBe(72);
    expect(r.critical_functions).toBe(36);
    expect(r.killed_by_proof).toBe(74);
    expect(r.milestone_72_gate_met).toBe(false);
    expect(r.proof_mutation_gate_passed).toBe(false);
    expect(exitCode(r, true)).toBe(1);
  }
  expect(score(cases.map(c => c.family === "K1" ? { ...c, critical: false } : c)).milestone_72_gate_met).toBe(false);
  const mutants = cases.map(killed);
  const survivor = receipt({ ...p, cases }, { baselines: evidence.baselines, mutants: [baseline, ...mutants.slice(1)] });
  expect(survivor.proof_mutation_gate_passed).toBe(false);
});
