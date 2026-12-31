import { expect, test } from "bun:test";
import { checkBitterLesson } from "./bitter-lesson";

const driver = "crates/codedive-ultra-driver/src/";
const plan = driver + "plan.rt";
const agent = 'const AGENT: &str = r#"{"a":1}"#;';
const reduce = 'const REDUCE: &str = "a\\nb";';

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
    'const PLAN: &str = concat!("a","b");', 'const PLAN: &str = OTHER;']) {
    expect(() => checkBitterLesson([[plan, [agent, reduce, invalid].join("\n")]])).toThrow("BL-03");
  }
  expect(() => checkBitterLesson([[driver + "lib.rt", prompt]])).toThrow("BL-03");
});
