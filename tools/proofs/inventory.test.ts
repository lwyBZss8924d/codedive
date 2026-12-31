import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { discover, glueBudget, inputs, root, validate, type Inventory, type Sources } from "./inventory";

const files = inputs();
const inventoryPath = "docs/PROOF_INVENTORY.json";
const inventory: Inventory = JSON.parse(readFileSync(root + "/" + inventoryPath, "utf8"));
const wire = "crates/codedive-wire-spec";
const build = wire + "/BUILD.bazel";
const source = wire + "/src/lib.rt";
function changed(path: string, before: string, after: string): Sources {
  const value = files.get(path)!;
  expect(value).toContain(before);
  return new Map(files).set(path, value.replace(before, after));
}

// Hosted CI supplies the target revision. The first inventory has no predecessor.
function previousRatchet() {
  const initial = { glueLoc: 12765, nonTestLoc: 46601 }; // Includes #83, #84 and #85.
  const base = process.env.BASE_SHA;
  if (!base || /^0{40}$/.test(base)) return initial;
  if (!/^[0-9a-f]{40}$/.test(base)) throw Error("invalid BASE_SHA");
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8" });
  if (!git("ls-tree", "--name-only", base, "--", inventoryPath)) return initial;
  return JSON.parse(git("show", base + ":" + inventoryPath)).glueRatchet;
}

test("all BUILD targets including nested packages match the inventory", () => {
  const result = validate(files, inventory);
  expect(result.proved).toBeGreaterThanOrEqual(131);
  expect(result.adapters).toBeLessThanOrEqual(30);
  expect(result.support).toBe(2);
  expect(result.hostedLoc).toBe(result.glueLoc + result.ffiLoc);
  expect(discover(files).get("//crates/codedive-settings/probe:settings_writer")?.proved).toBe(false);
});

test("CI records every improvement and rejects relaxing either base ceiling", () => {
  const result = validate(files, inventory);
  const { glueLoc, nonTestLoc } = result;
  expect(inventory.glueRatchet).toEqual({ glueLoc, nonTestLoc });
  glueBudget(result, previousRatchet());
  console.log(JSON.stringify(result));
});

test("the ratchet rejects a diluted line increase and an unrounded ratio increase", () => {
  const limit = { glueLoc: 10000, nonTestLoc: 50000 };
  expect(() => glueBudget({ glueLoc: 10001, nonTestLoc: 60000 }, limit)).toThrow("glue exceeds ratchet");
  expect(() => glueBudget({ glueLoc: 10000, nonTestLoc: 49999 }, limit)).toThrow("glue exceeds ratchet");
  // The cross-products differ by two but round to the same JS number.
  const n = 1_000_000_000;
  expect(() => glueBudget({ glueLoc: n, nonTestLoc: n + 1 },
    { glueLoc: 2 * (n - 1), nonTestLoc: 2 * n })).toThrow("glue exceeds ratchet");
  expect(() => glueBudget(limit, { ...limit, nonTestLoc: 0 })).toThrow("invalid glue ratchet");
});

test("the 15% milestone allows equality but rejects a fraction over the last whole line", () => {
  const limit = { glueLoc: 20000, nonTestLoc: 100000 };
  expect(glueBudget({ glueLoc: 15000, nonTestLoc: 100000 }, limit)).toEqual({
    gluePercent: 15, milestone_15pct_gate_met: true, outstanding_excess_lines: 0,
  });
  const over = glueBudget({ glueLoc: 15000, nonTestLoc: 99999 }, limit);
  expect(over.gluePercent.toFixed(2)).toBe("15.00");
  expect(over.milestone_15pct_gate_met).toBe(false);
  expect(over.outstanding_excess_lines).toBe(1);
});

test("milestone mode reports the same inventory and fails while excess remains", () => {
  const result = validate(files, inventory);
  const excess = Math.max(0, result.glueLoc - Math.floor(result.nonTestLoc * 15 / 100));
  expect(result.outstanding_excess_lines).toBe(excess);
  expect(result.milestone_15pct_gate_met).toBe(excess === 0);
  const cli = Bun.spawnSync([process.execPath, root + "/tools/proofs/inventory.ts", "--require-milestone-ceiling"]);
  expect(JSON.parse(cli.stdout.toString())).toEqual(result);
  expect(cli.exitCode).toBe(excess ? 1 : 0);
});

test("a comment, string, default, duplicate or computed value cannot prove a target", () => {
  for (const attr of ["# proved = True,", 'tags = ["proved = True"],', 'proved = "True",',
    "proved = True, proved = False,", "proved = False,", "proved = True or False,"]) {
    expect(() => validate(changed(build, "proved = True,", attr), inventory)).toThrow();
  }
  expect(() => validate(changed(build, "rattle_library(", "other_macro("), inventory)).toThrow("unsupported rule");
});

test("new, duplicated, missing and reclassified rules fail closed", () => {
  const single = 'rattle_library(name="extra",proved=True)';
  expect(() => validate(changed(build, "rattle_library(", single + "\nrattle_library("), inventory)).toThrow("unclassified");
  const dup = single.replace("extra", "codedive_wire_spec");
  expect(() => validate(changed(build, "rattle_library(", dup + "\nrattle_library("), inventory)).toThrow("duplicate");
  const less = new Map(files);
  less.delete("crates/codedive-images/policy/BUILD.bazel");
  expect(() => validate(less, inventory)).toThrow("inventory mismatch");
  const data = structuredClone(inventory);
  data.proved["//" + wire].push("wire_spec_test");
  expect(() => validate(files, data)).toThrow("inventory mismatch");
});

test("no proof escape hatches in BUILD, specification or kernel", () => {
  for (const field of ["axioms", "unproved", "unproved_tests"]) {
    expect(() => validate(changed(build, "proved = True,", field + ' = ["x"], proved = True,'), inventory)).toThrow("forbidden");
  }
  expect(() => validate(changed(source, "#[total]", "#[ unconfined ]"), inventory)).toThrow("unconfined");
  const more = new Map(files).set(wire + "/proofs/A.antt", "axiom skipped : ⊥");
  expect(() => validate(more, inventory)).toThrow("forbidden");
  expect(() => validate(changed(source, "#[total]", "#[unproved]"), inventory)).toThrow("forbidden");
});

test("dropping contracts, proof files or automatic proof inputs fails before compilation", () => {
  expect(() => validate(changed(source, "#[total]", "// #[total]"), inventory)).toThrow("total wire");
  for (const path of ["proofs/Lib.antt", "proofs/Invariants.antt", "specs/Lib.antt"]) {
    expect(() => validate(new Map(files).set(wire + "/" + path, ""), inventory)).toThrow("wire proof");
  }
  expect(() => validate(changed(build, "proved = True,", "proofs = [], proved = True,"), inventory)).toThrow("proof inputs");
});

test("a terminal call and unrelated queue policy share a file without exempting the queue", () => {
  const ui = "crates/codedive-cli/src/ui.rt";
  const terminal = "use codedive_sys::terminal;\nfn interactive() -> bool { terminal::is_terminal(0) }\n";
  const queue = "fn can_enqueue(depth: usize) -> bool {\n    depth < 32\n}\n";
  const fixture = new Map(files).set(ui, terminal);
  const before = validate(fixture, inventory);
  fixture.set(ui, terminal + queue);
  const mixed = validate(fixture, inventory);
  expect(mixed.glueLoc - before.glueLoc).toBe(3);
  expect(mixed.nonTestLoc - before.nonTestLoc).toBe(3);
  expect(mixed.ffiLoc).toBe(before.ffiLoc);

  const data = structuredClone(inventory);
  data.adapters.find(a => a.target.endsWith(":codedive"))!.ffiModules = ["src/ui.rt"];
  expect(() => validate(fixture, data)).toThrow("unsupported FFI exemption");
});

export const terminalPath = "crates/codedive-sys/src/terminal.rt";
export function terminalWithPolicy() {
  const lines = files.get(terminalPath)!.split("\n");
  expect(lines.slice(7, 9)).toEqual(["const NCCS: usize = 32;", "const VTIME: usize = 5;"]);
  lines.splice(7, 2,
    "const NCCS: usize = 32; const VTIME: usize = 5;",
    "pub fn can_enqueue(depth: usize) -> bool { depth < 32 }");
  return lines.join("\n");
}

test("replacing one of two terminal ABI lines with queue policy trips the glue ratchet", () => {
  const before = validate(files, inventory);
  const replacement = terminalWithPolicy();
  expect(replacement.split("\n")).toHaveLength(files.get(terminalPath)!.split("\n").length);
  const mixed = new Map(files).set(terminalPath, replacement);
  const glueRatchet = { glueLoc: before.glueLoc + 1, nonTestLoc: before.nonTestLoc };
  const after = validate(mixed, { ...inventory, glueRatchet });
  expect(after.nonTestLoc).toBe(before.nonTestLoc);
  expect(after.hostedLoc).toBe(before.hostedLoc);
  expect(after.ffiLoc).toBe(before.ffiLoc - 1);
  expect(after.glueLoc).toBe(before.glueLoc + 1);
  expect(() => validate(mixed, inventory)).toThrow("glue exceeds ratchet");
});

test("monitor field and encode account for 25 lines of safe glue", () => {
  const path = "crates/codedive-sys/src/monitor.rt";
  const text = files.get(path)!;
  const helpers = text.slice(text.indexOf("fn field("), text.indexOf("pub(super) fn receive("));
  expect(helpers).toContain("pub(super) fn encode(");
  const before = validate(files, inventory);
  const after = validate(changed(path, helpers, ""), inventory);
  expect(before.glueLoc - after.glueLoc).toBe(25);
  expect(before.nonTestLoc - after.nonTestLoc).toBe(25);
  expect(after.ffiLoc).toBe(before.ffiLoc);
});

// Replacing a whole module also changes the denominator. Measure fixture
// deltas independently of the real tree's ratio, tested above.
function measureFixture(path: string, code: string) {
  const { nonTestLoc } = inventory.glueRatchet;
  return validate(new Map(files).set(path, code), {
    ...inventory, glueRatchet: { glueLoc: nonTestLoc, nonTestLoc },
  });
}

test("safe TLS methods remain glue between bindings, even on a shared line", () => {
  const path = "crates/codedive-tls/src/lib.rt";
  const measure = (code: string) => measureFixture(path, code + "#[cfg(test)]\nmod tests;\n");
  const declaration = 'unsafe extern "C" { fn ready(fd: i32) -> bool; }\n';
  const before = measure(declaration);
  const mixed = measure(declaration + [
    "#[repr(C)]",
    "#[derive(Clone)]",
    "struct Handle { fd: i32 }",
    "impl Handle {",
    "    fn check(",
    "        &self,",
    "    ) -> bool { if self.fd < 0 { return false; } unsafe { ready(self.fd) } }",
    "    fn policy(&self) -> bool { self.fd > 0 }",
    "    fn call(&self) -> bool { unsafe { ready(self.fd) } } fn safe() {}",
    '    fn local() { unsafe extern "C" { fn another(); } }',
    "}",
    "impl Handle { fn pure() {} }",
    "unsafe impl Send for Handle {}",
  ].join("\n") + "\n");
  expect(mixed.ffiLoc - before.ffiLoc).toBe(9);
  expect(mixed.glueLoc - before.glueLoc).toBe(4);
});

test("only referenced ABI numbers qualify, and data or comments cannot supply unsafe code", () => {
  const measure = (code: string) => measureFixture(terminalPath, code);
  const declaration = 'unsafe extern "C" { fn check(n: usize); }\n';
  const before = measure(declaration);
  const mixed = measure(declaration + [
    "const NCCS: usize = 32;",
    "const VTIME: usize = 5;",
    "const LIMIT: usize = 7;",
    "fn invoke() { unsafe { check(NCCS + LIMIT) } }",
    'fn example() { let _ = r#"unsafe { }"#; }',
    "fn comment() { /* outer /* inner */ unsafe { } */ }",
    "fn tokens() { let _ = stringify!(unsafe { check(1) }); }",
    "fn accepts(_: unsafe extern \"C\" fn()) {}",
  ].join("\n"));
  expect(mixed.ffiLoc - before.ffiLoc).toBe(2);
  expect(mixed.glueLoc - before.glueLoc).toBe(6);
  expect(() => measure(declaration + "fn bad() { unsafe { check(1) }")).toThrow("unsupported FFI exemption");
});

test("inline comments and string fixtures cannot supply FFI evidence", () => {
  const data = structuredClone(inventory);
  data.adapters.find(t => t.target.endsWith(":codedive_sys"))!.ffiModules!.push("src/service.rt");
  for (const sample of ["// unsafe {", "/* unsafe extern */", 'r#"unsafe {"#']) {
    const spoof = changed("crates/codedive-sys/src/service.rt", "\n\n", "\n" + sample + "\n");
    expect(() => validate(spoof, data)).toThrow("unsupported FFI exemption");
  }
});

test("adapters need an effect, a reason, a proved library, an executable oracle and a positive cap", () => {
  for (const edit of [{ reason: " " }, { effect: "probe" }, { kernel: "//crates/codedive-cli:codedive" },
    { kernel: "//crates/codedive-json:json_test" }, { oracle: "//crates/codedive-tui:codedive_tui" },
    { maxLoc: 0 }, { maxLoc: 1.5 }, { ffiModules: ["src/config.rt"] }]) {
    const data = structuredClone(inventory);
    Object.assign(data.adapters.find(a => a.target.endsWith(":codedive"))!, edit);
    expect(() => validate(files, data)).toThrow();
  }
  const extra = structuredClone(inventory);
  extra.adapters.push(extra.adapters[0]);
  expect(() => validate(files, extra)).toThrow("exceeds 30");
});

test("default src globs, explicit lists, test crates and probe sources are capped", () => {
  const more = new Map(files).set("crates/codedive-settings/src/extra.rt", "fn extra() {}\n");
  expect(() => validate(more, inventory)).toThrow("LOC cap");
  for (const path of ["mcp/src/registry", "tui/src/editor/tests", "jobs/src/check"]) {
    const file = "crates/codedive-" + path + ".rt";
    const growth = new Map(files).set(file, files.get(file)! + "fn extra() {}\n".repeat(100));
    expect(() => validate(growth, inventory)).toThrow("LOC cap");
  }
});

test("the aggregate limit is independent of adapter ceilings and cannot be diluted with tests", () => {
  const data = structuredClone(inventory);
  for (const t of data.adapters.filter(t => t.target.startsWith("//crates/codedive-cli:"))) t.maxLoc += 5000;
  const extra = "fn extra() {}\n".repeat(5000);
  const growth = changed("crates/codedive-cli/src/config.rt", "use ", extra + "use ");
  growth.set(wire + "/src/tests.rt", extra.repeat(10));
  expect(() => validate(growth, data)).toThrow("glue exceeds ratchet");
  const baseline = validate(files, inventory);
  const moreTests = changed(source, "mod tests;", "mod tests;\n#[cfg(test)]\nmod checks {\n" + extra + "}\n");
  expect(validate(moreTests, inventory)).toEqual(baseline);
});
