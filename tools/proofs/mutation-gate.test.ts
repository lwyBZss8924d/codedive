import { expect, test } from "bun:test";
import { classify, mutate, plan, policy, receipt, verifyReceipt } from "./mutation-gate";
import rows from "./mutants.v1.json";

const p = plan(rows);
const edge = p.cases[0];

test("each contract has two different single-site edits in one total function", () => {
  expect(p.targets.length).toBeGreaterThanOrEqual(10);
  expect(rows.length).toBeGreaterThanOrEqual(18);
  expect(p.cases.length).toBe(2 * rows.length);
  expect(new Set(p.cases.map(c => c.mutant_sha256)).size).toBe(p.cases.length);
  expect(edge.mutated).toContain("source <= target");
  expect(edge.mutated).toContain("ensures exact { (result ≡ true) ↔ (source < target) }");
  expect(edge.t.source).not.toContain("source <= target");
  expect(p.cases.some(c => c.t.source.includes("#[total]"))).toBe(true);
  expect(p.cases.some(c => c.t.source.includes("#![total]"))).toBe(true);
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
    (c.lines.io ? c.fn + "-io-ensures-as-written { } io.old io.old" : "⟦result ≡ false⟧") +
    "\n\nfound 1 error\n";
  return { status: 1, stdout: "", stderr };
}
const ok = { status: 0, stdout: "", stderr: "" };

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
    r.stderr.replace(edge.edit.goal, edge.edit.goal + "_other"), r.stderr.replace(/line \d+/, "line 1"),
    r.stderr.replace("found 1 error", ""), r.stderr.replace("found 1 error", "found 2 errors"),
    ...["error: mismatched types", "panicked", "out of memory", "timeout", "segmentation fault", "step limit"]
      .map(s => r.stderr.replace("found 1 error", s + "\nfound 1 error")),
  ]) expect(() => classify(edge, { ...r, stderr })).toThrow();
  expect(() => classify(edge, { ...r, stdout: "error" })).toThrow();
});

const digest = "1".repeat(64);
const stages = { interface_sha256: digest, bodies_sha256: digest, contracts_sha256: digest };
const baseline = { ...ok, ...stages, verified: { theorem_sha256: digest, typing_sha256: digest } };
const evidence = {
  baselines: p.targets.map(() => baseline),
  mutants: p.cases.map(c => ({ ...stages, ...refusal(c), verified: null })),
};

test("one survivor fails the wave, missing stages and baseline failures invalidate the run", () => {
  const mutants = [baseline, ...evidence.mutants.slice(1)];
  const r = receipt(p, { ...evidence, mutants });
  expect(r.survivors).toBe(1);
  expect(r.wave_1_passed).toBe(false);
  expect(r.killed_by_proof).toBe(r.total_mutants - 1);
  expect(() => receipt(p, { ...evidence, mutants: mutants.slice(1) })).toThrow();
  for (const bad of [{ ...baseline, verified: null }, { ...baseline, bodies_sha256: "" }, evidence.mutants[0]]) {
    expect(() => receipt(p, { ...evidence, baselines: [bad, ...evidence.baselines.slice(1)] })).toThrow();
  }
});

test("receipt binds current sources, manifest, proof evidence and totals without claiming the milestone", () => {
  const r = receipt(p, evidence);
  expect(verifyReceipt(JSON.parse(JSON.stringify(r))).wave_1_passed).toBe(true);
  expect(r.milestone_72_gate_met).toBe(false);
  expect(r.proof_mutation_gate_passed).toBe(false);
  for (const key of Object.keys(r).filter(k => k.endsWith("_sha256"))) {
    expect(() => verifyReceipt({ ...r, [key]: digest })).toThrow();
  }
  expect(() => verifyReceipt({ ...r, killed_by_proof: 72, milestone_72_gate_met: true })).toThrow();
  expect(() => verifyReceipt({ ...r, results: [...r.results].reverse() })).toThrow();
  const copy = structuredClone(r);
  copy.results[0].evidence.stderr += "extra";
  expect(() => verifyReceipt(copy)).toThrow();
});

// Exercise the arithmetic independently of the Wave 1 manifest and its eligible crates.
test("the milestone needs 36 paired kernel functions, eight families and zero survivors", () => {
  const cases = Array.from({ length: 72 }, (_, i) => ({
    ...p.cases[i % 2], id: String(Math.floor(i / 2)), family: "K" + (Math.floor(i / 2) % 8 + 1),
  }));
  const score = (wave: typeof cases) => receipt({ ...p, cases: wave }, {
    baselines: evidence.baselines, mutants: wave.map(c => ({ ...stages, ...refusal(c), verified: null })),
  }).milestone_72_gate_met;
  expect(score(cases)).toBe(true);
  expect(score(cases.slice(2))).toBe(false);
  expect(score(cases.map(c => c.id === "35" ? { ...c, id: "0" } : c))).toBe(false);
  expect(score(cases.map(c => c.family === "K8" ? { ...c, family: "K7" } : c))).toBe(false);
  expect(score(cases.map(c => c.family === "K1" ? { ...c, critical: false } : c))).toBe(false);
  const mutants = cases.map(c => ({ ...stages, ...refusal(c), verified: null }));
  const survivor = receipt({ ...p, cases }, { baselines: evidence.baselines, mutants: [baseline, ...mutants.slice(1)] });
  expect(survivor.proof_mutation_gate_passed).toBe(false);
});
