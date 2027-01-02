import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { discover, glueBudget, inputs, physicalLoc, production, root, validate, type Inventory, type Sources } from "./inventory";

const files = inputs();
const inventory: Inventory = JSON.parse(readFileSync(root + "/docs/PROOF_INVENTORY.json", "utf8"));
const baseline = validate(files, inventory);
const build = "crates/codedive-http/BUILD.bazel";
const source = "crates/codedive-http/src/lib.rt";

function changed(path: string, before: string, after: string): Sources {
  const value = files.get(path)!;
  expect(value).toContain(before);
  return new Map(files).set(path, value.replace(before, after));
}

// Pin mutation tests to their own unmodified inputs, even when the live
// repository has headroom under the checked-in limits.
function atLimit({ glueLoc, nonTestLoc }: Inventory["glueRatchet"]): Inventory {
  return { ...inventory, glueRatchet: { glueLoc, nonTestLoc } };
}

// Use a tiny library to measure individual production lines independently of
// the live ratchet. A test must never eat the next item or leave a body behind.
function count(text: string, modules: Record<string, string> = {}) {
  const sources = new Map([
    ["crates/example/BUILD.bazel", 'load("@rattle//bazel:rules.bzl", "rattle_library")\n' +
      'rattle_library(name="example", proved=True)'],
    ["crates/example/src/lib.rt", text],
  ]);
  for (const [name, code] of Object.entries(modules)) sources.set("crates/example/src/" + name, code);
  return production(sources, [...discover(sources).values()]).nonTestLoc;
}

test("multiline tests skip contracts, nested bodies and braces in literals, then resume on the same line", () => {
  const text = [
    "fn before() {}",
    "  #[cfg(test)] // stacked attributes",
    "  #[test]",
    "  fn boundaries(",
    "  )",
    "    requires ok { true }",
    "    ensures io {",
    "      io.new ≡ io.old",
    "    }",
    "  {",
    "    if true {",
    "      let brace = b'}'; /* { /* } */ } */",
    '      let example = r##" } #[test] fn fake() { "##;',
    "    }",
    "  } fn after() {",
    "    run();",
    "  }",
  ];
  expect(count(text.join("\r\n"))).toBe(4);
  expect(count("fn before() {} #[test] fn a()\n{\n}\nfn after() {}")).toBe(2);
  expect(count("#[test] fn a() {} #[test] fn b() {} fn real() {}")).toBe(1);
});

test("panics_only_if leaves the full test body out of production LOC", () => {
  expect(count([
    "fn before() {}",
    "#[test] #[partial]",
    "fn check_depth()",
    "    panics_only_if { ⊤ }",
    "{",
    "    check(0);",
    "    check(8);",
    "}",
    "fn after() {}",
  ].join("\n"))).toBe(2);
});

test("a panic test can have both requires io and always io", () => {
  expect(count([
    "fn before() {}",
    "#[test]",
    "#[should_panic]",
    "fn closed_file()",
    "    requires io { [] ≡ io.old }",
    "    always io { ⊤ }",
    "{",
    "    write_header();",
    "}",
    "fn after() {}",
  ].join("\n"))).toBe(2);
});

test("test contracts respect generics, named clauses, quoted levels and the following item", () => {
  const header = "#[test]\nfn sample<T>(\n) where T: Bound<{ 1 }>,\n";
  for (const clause of [
    "requires* pre { ⊤ } ensures* post { ⊤ }", "decreases { n }", "total_if { ⊤ }",
    "canceled io { ⊥ }", "spec { { nested } }", "ghost witness: { ℕ }",
    'for "x86-64-v3" { ⊤ }', 'always /* } */ io { ⊤ } // {',
  ]) {
    expect(count(header + clause + '\n{\n    let text = "}";\n} fn real() {}')).toBe(1);
  }
  expect(count("#[test] fn always() -> types::spec {} fn next() {}")).toBe(1);
  expect(count("#[test] fn example() -> &'static spec {} fn next() {}")).toBe(1);
  expect(() => count("#[test] fn f() panics_only_if { ⊤ }\nfn next() {}")).toThrow("test item");
  expect(() => count("#[test] fn f() always io { ⊤ }\nimpl Real {}")).toThrow("test item");
});

test("multiline cfg(test) selects external modules, inline modules and impls without hiding siblings", () => {
  const code = [
    "mod editor;",
    "#[cfg(",
    "  test",
    ")]",
    "mod fixtures",
    ";",
    "#[cfg(test)]",
    "mod checks",
    "{",
    "    #[test] fn nested() { if true { check(); } }",
    "}",
    "#[cfg(test)] impl Staged",
    "{ fn helper() {} }",
    "fn after() {}",
  ].join("\n");
  expect(count(code, {
    "editor.rt": "fn render() {}\n#[cfg(test)]\nmod tests;",
    "editor/tests.rt": "fn helper() {}\n#[test] fn example() {}",
    "fixtures.rt": "fn setup() {}\nfn teardown() {}",
    "tests.rt": "fn ordinary() {}",
  })).toBe(4);
});

test("a cfg(test) SessionRow import ends before the production I/O import", () => {
  const testImport = "#[cfg(test)]\nuse codedive_message::SessionRow;";
  expect(count("fn live() {}\n" + testImport)).toBe(1);
  expect(count(testImport + "\nuse std::io;")).toBe(1);
  expect(count(testImport + "\nuse std::io;\nfn live() {}")).toBe(2);
  expect(count("#[cfg(test)] pub(crate) use messages::{\n  SessionRow, nested::{A, B},\n}; use std::io;")).toBe(1);
  expect(() => count("#[cfg(test)] use codedive_message::SessionRow\nuse std::io;")).toThrow("test item");
});

test("a nested test config module cannot remove the CLI's production config from glue", () => {
  const main = "crates/codedive-cli/src/main.rt";
  const cli = "crates/codedive-cli/BUILD.bazel";
  const before = validate(files, inventory);
  for (const name of ["other_config", "config"]) {
    const nested = changed(main, "mod config;", "mod config; mod outer { #[cfg(test)] mod " + name + "; }");
    // Trade a blank line for the fixture file, keeping the physical cap unchanged.
    nested.set(main, nested.get(main)!.replace("\n\n", "\n"));
    nested.set(cli, files.get(cli)!.replace('"src/config.rt",', '"src/config.rt", "src/outer/' + name + '.rt",'));
    nested.set("crates/codedive-cli/src/outer/" + name + ".rt", "#[test] fn check() {}\n");
    expect(validate(nested, inventory)).toEqual(before);
    if (name === "config") {
      const path = "crates/codedive-cli/src/config.rt";
      nested.set(path, nested.get(path)!.replace("\n\n", "\nfn new_policy() {}\n"));
      expect(() => validate(nested, atLimit(before))).toThrow("glue exceeds ratchet");
    }
  }
});

test("module paths inherit test scope and a production declaration takes precedence", () => {
  const modules = {
    "config.rt": "fn root() {}",
    "outer/config.rt": "fn setup() {}\nmod child;",
    "outer/config/child.rt": "fn helper() {}",
    "sibling/config.rt": "fn live() {}",
  };
  expect(count("mod config; mod outer { #[cfg(test)] mod config; } mod sibling { mod config; }", modules)).toBe(3);
  expect(count("mod config; #[cfg(test)] mod outer { mod config; } mod sibling { mod config; }", modules)).toBe(3);
  expect(count("mod config; #[cfg(test)] mod r#outer { #[cfg(test)] use super::*; mod config; } " +
    "mod sibling { mod config; }", modules)).toBe(3);
  expect(count("#[cfg(not(test))] mod config;\n#[cfg(test)] mod config;", { "config.rt": "fn live() {}" })).toBe(2);
  expect(() => count("#[test] mod config;\nfn live() {}")).toThrow("test item");
});

test("test-like comments, strings, macros and cfg(not(test)) stay outside the test filter", () => {
  expect(count([
    "// #[test]",
    'const EXAMPLE: &str = "#[cfg(test)]";',
    "fn real() { stringify!(#[test] fn example() {}); }",
    "#[cfg(not(test))]",
    "fn live() {}",
    "/* #[test] */",
  ].join("\n"))).toBe(4);
  expect(count("macro_rules! sample { () => { #[cfg(test)] mod helper; }; }\nmod helper;",
    { "helper.rt": "fn production() {}" })).toBe(3);
  expect(count("r#sample!(#[test] fn example() {});\nfn live() {}")).toBe(2);
});

test("incomplete or unsupported tests fail without swallowing production code", () => {
  for (const text of ["#[test]", "#[test] fn x()\n{", "#[test] fn x() ensures io { true }",
    "#[test] fn x()\nfn real() {}", "#[cfg(test)] unknown!();", "#[test] fn x() { ]"]) {
    expect(() => count("fn before() {}\n" + text)).toThrow("test item");
  }
});

test("only pre-existing omissions inherit True, and fixing them needs no new exception", () => {
  const fixed = new Map(files);
  const strict = () => discover(fixed);
  if (inventory.missingProved.length) expect(strict).toThrow("needs explicit");
  for (const label of inventory.missingProved) {
    const [pkg, name] = label.slice(2).split(":");
    const path = pkg + "/BUILD.bazel";
    const line = 'name = "' + name + '",';
    fixed.set(path, fixed.get(path)!.replace(line, line + "\n    proved = True,"));
  }
  const result = validate(fixed, inventory);
  expect(result.missingProved).toEqual([]);
  expect(result.explicit_proved_gate_met).toBe(true);
  expect(result.explicitProved).toBe(result.rattleTargets);
  expect(strict().get("//crates/codedive-settings/probe:settings_writer")?.proved).toBe(false);
});

test("a comment, string, default, duplicate or computed value cannot prove a target", () => {
  for (const attr of ["# proved = True,", 'tags = ["proved = True"],', 'proved = "True",',
    "proved = True, proved = False,", "proved = False,", "proved = True or False,"]) {
    expect(() => validate(changed(build, "proved = True,", attr), inventory)).toThrow();
  }
  expect(() => validate(changed(build, "rattle_library(", "other_macro("), inventory)).toThrow("unsupported rule");
  const cli = "crates/codedive-cli/BUILD.bazel";
  expect(() => validate(changed(cli, "proved = False,", ""), inventory)).toThrow("needs explicit");
});

test("new, duplicated, missing and reclassified rules fail closed", () => {
  const single = 'rattle_library(name="extra",proved=True)';
  expect(() => validate(changed(build, "rattle_library(", single + "\nrattle_library("), inventory)).toThrow("unclassified");
  const dup = single.replace("extra", "codedive_http");
  expect(() => validate(changed(build, "rattle_library(", dup + "\nrattle_library("), inventory)).toThrow("duplicate");
  const less = new Map(files);
  less.delete("crates/codedive-images/policy/BUILD.bazel");
  expect(() => validate(less, inventory)).toThrow("inventory mismatch");
  const data = structuredClone(inventory);
  data.proved["//crates/codedive-http"].push("sse_stream_test");
  expect(() => validate(files, data)).toThrow("inventory mismatch");
});

test("a new explicitly proved package is inventoried without exempting an unknown shell", () => {
  const pkg = "crates/example";
  const rules = [
    'load("@rattle//bazel:rules.bzl", "rattle_library", "rattle_test", "rattle_binary")',
    'rattle_library(name="policy", proved=True)',
    'rattle_test(name="checks", crate=":policy", proved=True)',
  ].join("\n");
  const lib = "fn policy() {\n    check();\n}\n#[test]\nfn example()\n{ check(); }";
  const added = (build: string, src = lib) => new Map(files)
    .set(pkg + "/BUILD.bazel", build).set(pkg + "/src/lib.rt", src);
  const before = validate(files, inventory);
  const after = validate(added(rules), inventory);
  expect(after.addedProvedTargets).toContain("//crates/example:policy");
  expect(after.addedProvedTargets).toContain("//crates/example:checks");
  expect(after.addedProvedLoc - before.addedProvedLoc).toBe(3);
  expect(after.nonTestLoc - before.nonTestLoc).toBe(3);
  expect(after.nonTestLoc - after.addedProvedLoc).toBe(before.nonTestLoc - before.addedProvedLoc);
  expect(after.glueLoc).toBe(before.glueLoc);
  expect(after.gluePercent).toBeLessThan(before.gluePercent);
  const shorter = added(rules, lib.replace("    check();\n", ""));
  expect(() => validate(shorter, atLimit(after))).toThrow("glue exceeds ratchet");

  // Listing the package changes attribution without changing the budget.
  const listed = structuredClone(inventory);
  listed.proved["//" + pkg] = ["checks", "policy"];
  expect(validate(added(rules), listed)).toEqual({
    ...after, addedProvedTargets: before.addedProvedTargets, addedProvedLoc: before.addedProvedLoc,
  });

  expect(() => validate(added(rules.replace(", proved=True", "")), inventory)).toThrow("needs explicit");
  expect(() => validate(added(rules.replaceAll("=True", "=False")), inventory)).toThrow("unclassified");
  const binary = 'rattle_binary(name="helper", root="src/lib.rt", proved=True)';
  expect(() => validate(added(rules + "\n" + binary), inventory)).toThrow("unclassified");
  expect(() => validate(added(rules, "#[unconfined]\n" + lib), inventory)).toThrow("unconfined");
  expect(() => validate(added(rules, "fn escape() { unsafe { call() } }"), inventory)).toThrow("foreign");
});

test("no proof escape hatches in BUILD, specification or kernel", () => {
  for (const field of ["axioms", "unproved", "unproved_tests"]) {
    expect(() => validate(changed(build, "proved = True,", field + ' = ["x"], proved = True,'), inventory)).toThrow("forbidden");
  }
  for (const [attribute, error] of [["#[ unconfined ]", "unconfined"], ["#[unproved]", "forbidden"]]) {
    expect(() => validate(new Map(files).set(source, attribute + "\n" + files.get(source)), inventory)).toThrow(error);
  }
  const more = new Map(files).set("crates/codedive-http/proofs/A.antt", "axiom skipped : ⊥");
  expect(() => validate(more, inventory)).toThrow("forbidden");
});

test("the stored budget allows reductions and regrowth, but rejects either limit exceeded by one line", () => {
  const limit = { glueLoc: 100, nonTestLoc: 500 };
  const reduced = { glueLoc: 80, nonTestLoc: 480 };
  expect(glueBudget(reduced, limit).gluePercent).toBeLessThan(20);
  expect(glueBudget({ glueLoc: 81, nonTestLoc: 481 }, limit).gluePercent).toBeLessThan(20);
  expect(glueBudget(limit, limit).gluePercent).toBe(20);
  // Dilution isolates the absolute cap. Removing a proved line isolates the ratio.
  expect(() => glueBudget({ glueLoc: 101, nonTestLoc: 510 }, limit)).toThrow("glue exceeds ratchet");
  expect(() => glueBudget({ glueLoc: 100, nonTestLoc: 499 }, limit)).toThrow("glue exceeds ratchet");
});

test("the ratchet compares exact fractions even when rounded percentages agree", () => {
  const limit = { glueLoc: 10000, nonTestLoc: 50000 };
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
    gluePercent: 15, allowance_lines: 15000, milestone_15pct_gate_met: true, outstanding_excess_lines: 0,
  });
  const over = glueBudget({ glueLoc: 15000, nonTestLoc: 99999 }, limit);
  expect(over.gluePercent.toFixed(2)).toBe("15.00");
  expect(over.milestone_15pct_gate_met).toBe(false);
  expect(over.outstanding_excess_lines).toBe(1);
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
  expect(() => validate(mixed, atLimit(before))).toThrow("glue exceeds ratchet");
});

test("unsafe queue policy still trips the terminal glue ratchet without a foreign call", () => {
  const before = validate(files, inventory);
  const replacement = terminalWithPolicy().replace("depth < 32", "unsafe { depth < 32 }");
  const mixed = new Map(files).set(terminalPath, replacement);
  const after = measureFixture(terminalPath, replacement);
  expect(after.ffiLoc).toBe(before.ffiLoc - 1);
  expect(after.glueLoc).toBe(before.glueLoc + 1);
  expect(after.nonTestLoc).toBe(before.nonTestLoc);
  expect(() => validate(mixed, atLimit(before))).toThrow("glue exceeds ratchet");
});

test("unsafe code in the CLI never receives a foreign deduction", () => {
  const path = "crates/codedive-cli/src/ui.rt";
  const before = measureFixture(path, "fn ui() {}\n");
  const after = measureFixture(path, "fn ui() {}\nfn queue(depth: usize) -> bool { unsafe { depth < 32 } }\n");
  expect(after.ffiLoc).toBe(before.ffiLoc);
  expect(after.glueLoc).toBe(before.glueLoc + 1);
});

test("only the monitor adapter counts as glue after field and encode move to policy", () => {
  const path = "crates/codedive-sys/src/monitor.rt";
  const text = files.get(path)!;
  const adapter = text.slice(text.indexOf("pub(super) fn encode("), text.indexOf("pub(super) fn receive("));
  expect(adapter).toContain("policy::encode(");
  const before = validate(files, inventory);
  const after = validate(changed(path, adapter, ""), inventory);
  expect(before.glueLoc - after.glueLoc).toBe(4);
  expect(before.nonTestLoc - after.nonTestLoc).toBe(4);
  expect(after.ffiLoc).toBe(before.ffiLoc);

  const policy = "crates/codedive-sys/policy/src/lib.rt";
  const source = files.get(policy)!;
  const helpers = source.slice(source.indexOf("pub fn field("), source.indexOf("pub fn stop("));
  expect(helpers).toContain("pub fn encode(");
  const without = measureFixture(policy, source.replace(helpers, ""));
  expect(without.glueLoc).toBe(before.glueLoc);
  expect(without.ffiLoc).toBe(before.ffiLoc);
  expect(without.nonTestLoc).toBeLessThan(before.nonTestLoc);
});

// Replacing a whole module also changes the denominator. Measure fixture
// deltas independently of the real tree's ratio, tested above.
function measureFixture(path: string, code: string, base = files) {
  const { nonTestLoc } = inventory.glueRatchet;
  return validate(new Map(base).set(path, code), {
    ...inventory, glueRatchet: { glueLoc: nonTestLoc, nonTestLoc },
  });
}

test("safe TLS methods remain glue between bindings, even on a shared line", () => {
  const path = "crates/codedive-tls/src/lib.rt";
  const measure = (code: string) => measureFixture(path, code + "mod origin;\n#[cfg(test)]\nmod tests;\n");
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
    '    fn direct() { unsafe extern "C" { fn another(); } unsafe { another() } }',
    "}",
    "impl Handle { fn pure() {} }",
    "unsafe impl Send for Handle {}",
  ].join("\n") + "\n");
  expect(mixed.ffiLoc - before.ffiLoc).toBe(9);
  expect(mixed.glueLoc - before.glueLoc).toBe(5);
});

test("the TLS loader excludes only its direct declarations and charges safe helpers and macros", () => {
  const path = "crates/codedive-tls/src/native.rt";
  const loader = files.get(path)!;
  const start = loader.indexOf('unsafe extern "C" {');
  const end = loader.indexOf("\n}", start) + 2;
  expect(start).toBeGreaterThan(0);
  const foreign = loader.slice(start, end);
  expect(foreign).toContain("fn dlopen(");
  // Isolate the loader. Removing its symbol table would also change which
  // functions in the real TLS library qualify as foreign callers.
  const isolated = new Map(files).set("crates/codedive-tls/src/lib.rt",
    'mod origin;\nunsafe extern "C" { fn poll(); }\n#[cfg(test)] mod tests;');
  const declarations = measureFixture(path, foreign, isolated);
  const live = measureFixture(path, loader, isolated);
  expect(live.ffiLoc).toBe(declarations.ffiLoc);
  expect(live.glueLoc - declarations.glueLoc).toBe(live.nonTestLoc - declarations.nonTestLoc);
  expect(live.glueLoc).toBeGreaterThan(declarations.glueLoc);
});

test("a dynamic TLS call needs an entry in the native symbol table", () => {
  const path = "crates/codedive-tls/src/lib.rt";
  const base = 'mod origin;\nmod native;\nuse native::*;\nunsafe extern "C" { fn poll(); }\n#[cfg(test)] mod tests;\n';
  const before = measureFixture(path, base);
  const mixed = measureFixture(path, base +
    "fn actual() { unsafe { ERR_clear_error() } }\nfn guess() { unsafe { ERR_unknown() } }");
  expect(mixed.ffiLoc - before.ffiLoc).toBe(1);
  expect(mixed.glueLoc - before.glueLoc).toBe(1);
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
    "fn definition() { macro_rules! sample { () => { unsafe { check(1) } }; } }",
    "fn accepts(_: unsafe extern \"C\" fn()) {}",
  ].join("\n"));
  expect(mixed.ffiLoc - before.ffiLoc).toBe(2);
  expect(mixed.glueLoc - before.glueLoc).toBe(7);
  expect(() => measure(declaration + "fn bad() { unsafe { check(1) }")).toThrow("unsupported FFI exemption");
});

test("only calls to declared C symbols establish a direct binding in a mixed module", () => {
  const decl = 'unsafe extern "C" { fn ready() -> bool; }\n';
  const before = measureFixture(terminalPath, decl);
  const mixed = measureFixture(terminalPath, [
    "fn invoke() -> bool { unsafe { ready() } }",
    decl.trim(),
    "fn policy() -> bool { true }",
    "fn local() -> bool { unsafe { policy() } }",
    "fn qualified() -> bool { unsafe { other::ready() } }",
    "fn method(state: State) -> bool { unsafe { state.ready() } }",
    "fn argument(ready: fn() -> bool) -> bool { unsafe { ready() } }",
    "fn shadow() -> bool { let ready = policy; unsafe { ready() } }",
    "fn text() { unsafe { let _ = stringify!(ready()); } }",
    'extern "Rust" fn ordinary() {}',
    'fn unused() { unsafe extern "C" { fn other(); } policy(); }',
    "fn unrelated() { unsafe { other() } }",
  ].join("\n"));
  expect(mixed.ffiLoc).toBe(before.ffiLoc + 1);
  expect(mixed.glueLoc).toBe(before.glueLoc + 10);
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
  while (extra.adapters.length <= 30) extra.adapters.push(extra.adapters[0]);
  expect(() => validate(files, extra)).toThrow("exceeds 30");
});

test("default src globs, explicit lists, test crates and probe sources are capped", () => {
  const exact = structuredClone(inventory);
  const targets = discover(files, inventory.missingProved);
  for (const entry of [...exact.adapters, ...exact.testHarnesses]) {
    entry.maxLoc = physicalLoc(files, targets.get(entry.target)!.files);
  }
  validate(files, exact);
  const more = new Map(files).set("crates/codedive-tls/src/extra.rt", "fn extra() {}\n");
  expect(() => validate(more, exact)).toThrow("LOC cap");
  for (const path of ["mcp/src/store", "tui/src/editor/tests", "jobs/src/check"]) {
    const file = "crates/codedive-" + path + ".rt";
    const growth = new Map(files).set(file, files.get(file)! + "fn extra() {}\n");
    expect(() => validate(growth, exact)).toThrow("LOC cap");
  }
});

test("test harnesses cannot hide shells from the count", () => {
  const data = structuredClone(inventory);
  data.testHarnesses.push(data.adapters.pop()!);
  expect(() => validate(files, data)).toThrow("invalid harness");
});

test("every shell and harness has both a policy path and an executable oracle path", () => {
  const links = baseline.kernelLinks;
  expect(links).toHaveLength(inventory.adapters.length + inventory.testHarnesses.length);
  for (const link of links) {
    expect(link.path[0]).toBe(link.target);
    expect(link.oraclePath[0]).toBe(link.oracle);
    expect(link.path.at(-1)).toBe(link.kernel);
    expect(link.oraclePath.at(-1)).toBe(link.kernel);
  }
  const sys = "//crates/codedive-sys:codedive_sys", tls = "//crates/codedive-tls:codedive_tls";
  const jobs = "//crates/codedive-jobs:codedive_jobs", agents = "//crates/codedive-subagents:subagents_policy";
  const auth = "//crates/codedive-mcp-auth:mcp_auth_policy";
  for (const [name, consumer, old] of [["gated_job_probe", sys, jobs], ["codedive_sys", sys, agents],
      ["sys_probe", sys, agents], ["codedive_tls", tls, auth], ["handshake_test", tls, auth]]) {
    const link = links.find(t => t.target.endsWith(":" + name))!;
    const kernel = consumer.replace(":", "/policy:") + "_policy";
    expect(link.path.slice(-2)).toEqual([consumer, kernel]);
    expect(link.oraclePath.slice(-2)).toEqual([consumer, kernel]);
    expect(link.mandatoryKernels).toContain(kernel);
    const stale = structuredClone(inventory);
    [...stale.adapters, ...stale.testHarnesses].find(a => a.target === link.target)!.kernel = old;
    expect(() => validate(files, stale)).toThrow("unreachable kernel");
  }
});

test("test-only edges, orphaned calls and unrelated oracles cannot establish a production link", () => {
  const tls = "crates/codedive-tls/";
  const edge = '"//crates/codedive-tls/policy:codedive_tls_policy",';
  const swapped = changed(tls + "BUILD.bazel", edge, "");
  swapped.set(tls + "BUILD.bazel", swapped.get(tls + "BUILD.bazel")!.replace("test_deps = [", "test_deps = [" + edge));
  expect(() => validate(swapped, inventory)).toThrow("invalid consumer");
  const comment = changed(tls + "src/origin.rt", "policy::pin(", "/* policy::pin( */ bypass(");
  expect(() => validate(comment, inventory)).toThrow("missing production call");
  const spoof = changed(tls + "src/origin.rt", "policy::pin(", "stringify!(policy::pin()); bypass(");
  expect(() => validate(spoof, inventory)).toThrow("missing production call");
  const rebind = changed(tls + "src/origin.rt", "use codedive_tls_policy", "use mcp_auth_policy");
  expect(() => validate(rebind, inventory)).toThrow("missing production call");
  const orphan = changed(tls + "src/lib.rt", "mod origin;", "");
  expect(() => validate(orphan, inventory)).toThrow("invalid production source");
  const path = "crates/codedive-cli/probe/gated.rt";
  const probe = new Map(files).set(path, files.get(path)!.replaceAll("Child::start_job_with_input(", "bypass("));
  expect(() => validate(probe, inventory)).toThrow("missing K6 oracle check");
  const unrelated = structuredClone(inventory);
  unrelated.adapters.find(a => a.target.endsWith(":codedive"))!.oracle = "//crates/codedive-cli:gated_job_probe";
  expect(() => validate(files, unrelated)).toThrow("unreachable kernel");
});

test("both startup record boundaries and the separate offline route guard have evidence", () => {
  const service = "crates/codedive-sys/src/service.rt";
  for (const size of ["end", "self.pending.len()"]) {
    const bypass = changed(service, "policy::record_size(" + size + ", true)", "true");
    expect(() => validate(bypass, inventory)).toThrow("missing production call");
  }
  const https = files.get("crates/codedive-cli/src/https.rt")!;
  expect(https).toContain("endpoint.literal_routes(offline)");
  expect(files.get("crates/codedive-http/src/endpoint.rt")).toContain("offline && classify(ip) != Route::Loopback");
  expect(https).toContain("fn offline_rejects_before_dns()");
  expect(files.get("crates/codedive-tls/src/origin.rt")).toContain("offline.identity(peer), Err(ConnectError::Unsupported)");
});

test("critical families use the mutation plan, distinguish CLI linkage and cover both halves of K6 and K7", () => {
  const traces = baseline.kernelTraces;
  expect([...new Set(traces.map(t => t.family))].sort()).toEqual(["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8"]);
  expect(traces.flatMap(t => t.contracts)).toHaveLength(baseline.mandatoryContracts);
  expect(baseline.mandatoryContracts).toBeGreaterThanOrEqual(81);
  expect(traces.find(t => t.kernel.endsWith(":mcp_auth_policy"))!.contracts).not.toContain("callback");
  for (const trace of traces) {
    expect(trace.cliPath[0]).toBe("//crates/codedive-cli:codedive");
    expect(trace.cliPath?.at(-1)).toBe(trace.kernel);
    const missing = structuredClone(inventory);
    missing.kernelTraces = missing.kernelTraces.filter(t => t.kernel !== trace.kernel);
    expect(() => validate(files, missing)).toThrow("incomplete mandatory kernels");
  }
  const wrong = structuredClone(inventory);
  wrong.kernelTraces.find(t => t.kernel.endsWith(":codedive_json"))!.family = "K6";
  expect(() => validate(files, wrong)).toThrow("invalid mandatory kernel");
});

test("each CLI delegation has a production call on its own dependency path", () => {
  const edits = readFileSync(root + "/crates/codedive-cli/probe/kernel-delegation.tsv", "utf8").trim().split("\n");
  expect(edits).toHaveLength(6);
  for (const row of edits) {
    const [, , path, from, to] = row.split("\t");
    expect(() => validate(changed(path, from, to), inventory)).toThrow("missing production call");
  }
});

test("lossless JSON and CLI tool dispatch retain their separate refusal boundaries", () => {
  const json = "crates/codedive-json/src/lib.rt";
  for (const branch of ["arguments(raw, root.kind()", "arguments(raw, false, false)"]) {
    expect(() => validate(changed(json, branch, branch.replace("arguments", "bypass")), inventory))
      .toThrow("missing production call");
  }
  const withoutTotal = changed(json, "#[total]\nfn arguments", "fn arguments");
  expect(() => validate(withoutTotal, inventory)).toThrow("missing total contract");
  expect(files.get("crates/codedive-json/src/tests.rt")).toContain("fn argument_refusals_preserve_every_input_byte()");
  const cli = files.get("crates/codedive-cli/src/actions.rt")!;
  expect(cli).toContain("Document::parse(&call.arguments)");
  expect(cli).toMatch(/params\.get\("INVALID_JSON"\)\.is_some\(\) \|\|\s+params\.get\("type"\)\.is_some\(\)/);
});

test("the unproved CPython extension is visible without padding or discounting the BUILD budget", () => {
  const bridge = "crates/codedive-sys/cpython/src/";
  const paths = [...files.keys()].filter(f => f.startsWith(bridge) && f.endsWith(".rt")).sort();
  expect(baseline.separateRuntime.sources).toEqual(paths);
  expect(baseline.separateRuntime.physicalLoc).toBe(physicalLoc(files, paths));
  expect(baseline.separateRuntime).toMatchObject({ proved: false, includedInBuildBudget: false, ffiDeductions: 0 });
  const missing = new Map(files);
  missing.delete(bridge + "bridge.rt");
  expect(() => validate(missing, inventory)).toThrow("missing bridge module");
  const more = new Map(files).set(bridge + "extra.rt", "// comment\nfn callback() {}\n#[test] fn check() {}\n");
  const report = validate(more, atLimit(baseline));
  expect(report.separateRuntime.nonTestLoc).toBe(baseline.separateRuntime.nonTestLoc + 1);
  expect(report.separateRuntime.physicalLoc).toBe(baseline.separateRuntime.physicalLoc + 3);
  expect({ ...report, separateRuntime: baseline.separateRuntime }).toEqual(baseline);
  expect(() => validate(new Map(files).set("crates/unclaimed.rt", "fn extra() {}"), inventory))
    .toThrow("unclassified Rattle source");
});

test("the aggregate limit is independent of adapter ceilings and cannot be diluted with tests", () => {
  const baseline = validate(files, inventory);
  const data = structuredClone(atLimit(baseline));
  for (const t of [...data.adapters, ...data.testHarnesses]) {
    if (t.target.startsWith("//crates/codedive-cli:")) t.maxLoc += 5000;
  }
  const extra = "fn extra() {}\n".repeat(5000);
  const growth = changed("crates/codedive-cli/src/config.rt", "use ", extra + "use ");
  growth.set("crates/codedive-session/src/tests.rt", extra.repeat(2));
  expect(() => validate(growth, data)).toThrow("glue exceeds ratchet");
  const moreTests = changed(source, "mod tests;", "mod tests;\n#[cfg(test)]\nmod checks {\n" + extra + "}\n");
  expect(validate(moreTests, inventory)).toEqual(baseline);
});
