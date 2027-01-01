import { expect, test } from "bun:test";
import { checkBitterLesson } from "./bitter-lesson";

const driver = "crates/codedive-ultra-driver/src/";
const plan = driver + "plan.rt";
const agent = 'const AGENT: &str = r#"{"a":1}"#;';
const reduce = 'const REDUCE: &str = "a\\nb";';
const checkDriver = (source: string) => checkBitterLesson([[driver + "lib.rt", source]]);

test("BL-01 rejects mixed-case identifiers in every product subtree, including non-code files", () => {
  for (const id of ["Harbor", "prime_envs", " prime-envs", "EvoEval", "SWEbench", "swe-bench", "Terminal-Bench"]) {
    for (const path of ["cli/probe/a.ts", "ultra-swarm/README.md", "ultra-new/src/lib.rt", "ultra-driver/BUILD.bazel"]) {
      expect(() => checkBitterLesson([["crates/codedive-" + path, "// " + id]])).toThrow("BL-01");
    }
  }
  expect(() => checkBitterLesson([["crates/codedive-cli/harbor.txt", ""]])).toThrow("BL-01");
});

test("BL-01 leaves evaluation tools and unrelated crates alone and allows an absent driver", () => {
  expect(checkBitterLesson([
    ["bench/c02-runner/runner.ts", "Harbor"],
    ["crates/codedive-client/src/lib.rt", "prime_envs"],
    ["crates/codedive-cli/src/main.rt", "DIRECT:"],
  ])).toBeNull();
});

test("BL-03 counts the driver's VERIFY suffix on both PLAN and AGENT", async () => {
  const source = await Bun.file(new URL("../../" + plan, import.meta.url)).text();
  const check = (extra: number) => checkBitterLesson([
    [plan, source.replace("Solve the task.", "a".repeat(extra) + "Solve the task.")],
  ]);
  expect(check(0)).toBe(1273);
  expect(check(227)).toBe(1500);
  expect(() => check(228)).toThrow("1,501 > 1,500");
});

test("BL-03 counts the active PLAN after a nested comment, even with // before its close", () => {
  const fixture = (bytes: number) => `/* outer /* inner */ pub const PLAN: &str = "x"; // */ pub const PLAN: &str = "${"a".repeat(bytes - 2)}";
pub const AGENT: &str = "b";
pub const REDUCE: &str = "c";
const _: [(); ${bytes}] = [(); PLAN.len() + AGENT.len() + REDUCE.len()];
`;
  expect(checkDriver(fixture(1500))).toBe(1500);
  expect(() => checkDriver(fixture(1501))).toThrow("1,501 > 1,500");
});

test("BL-03 ignores a PLAN declared only inside a nested comment", () => {
  expect(() => checkDriver(`/* outer /* inner */ pub const PLAN: &str = "x"; // */
${agent}
${reduce}`)).toThrow("BL-03 missing");
});

test("BL-03 keeps escaped quotes, chars, lifetimes and raw string contents out of comments", () => {
  const source = String.raw`// /* no open block
fn quote<'a>(s: &'a str) { let _ = ('"', '\'', '\\', '/', '\u{2a}', s); }
const OTHER: &str = r##"/* "# const PLAN: &str = "fake"; //"##;
const PLAN: &str = "\"\\///*"; /* " /* // */ " */
${agent}
${reduce}`;
  expect(checkDriver(source)).toBe(16);
});

test("BL-03 counts decoded UTF-8 bytes across files, raw delimiters, newlines and escapes", () => {
  const check = (suffix: string) => checkBitterLesson([
    [plan, 'const PLAN: &str = r##"' + "界".repeat(495) + '\n"#//' + suffix + '"##;'],
    [driver + "lib.rt", agent + "\n" + reduce],
  ]);
  expect(check("")).toBe(1500);
  expect(() => check("!")).toThrow("1500");
});

test("BL-03 fails closed on missing, commented, ambiguous or computed prompts", () => {
  const prompt = 'const PLAN: &str = "A";';
  for (const invalid of ["", "// " + prompt, "/* " + prompt + " */", prompt + prompt,
    prompt + 'const r#PLAN: &str = "B";', 'const PLAN: &str = "\\q";',
    'const PLAN: &str = concat!("a","b");', 'const PLAN: &str = OTHER;',
    'const VERIFY: &str = "v";', prompt + 'const VERIFY: &str = OTHER;',
    prompt + 'const VERIFY: &str = "v"; const r#VERIFY: &str = "v";',
    `macro_rules! define { () => { ${prompt} } }`, `define!(${prompt});`]) {
    expect(() => checkBitterLesson([[plan, [agent, reduce, invalid].join("\n")]])).toThrow("BL-03");
  }
  expect(() => checkDriver(prompt)).toThrow("BL-03");
});

test("BL-03 refuses incomplete tokens even after all three prompts", () => {
  for (const tail of ["/* outer /* inner */", "*/", '"unclosed', 'r##"wrong hash"#', "'\\"]) {
    expect(() => checkDriver(`${agent} ${reduce} const PLAN: &str = "ok"; ${tail}`)).toThrow("BL-03");
  }
});
