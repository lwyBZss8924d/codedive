import { expect, test } from "bun:test";
import { inputSchema, primeReference, scenarios, score } from "./score";

type Arm = "prime" | "codedive";
type Scenario = (typeof scenarios)[number];
type Duration = (measuredBlock: number, arm: Arm, scenario: Scenario) => number;

function fixture(duration: Duration = (_, arm) => arm === "prime" ? 120 : 10) {
  const environment = "synthetic-linux";
  const fixtureDigest = "1".repeat(64);
  let start = 0;
  return {
    schema: inputSchema,
    manifest: {
      environment_id: environment,
      fixture_sha256: fixtureDigest,
      prime_source_sha: primeReference.sourceSha as string,
      prime_release_sha256: primeReference.releaseSha256 as string,
      codedive_source_sha: "2".repeat(40),
      codedive_build_sha256: "3".repeat(64),
      functional_parity_passed: true,
      profile: "medium",
      pty: [120, 36],
    },
    blocks: Array.from({ length: 33 }, (_, index) => {
      const measuredBlock = index - 2;
      const order: Arm[] = measuredBlock <= 0 || measuredBlock % 2 === 1
        ? ["prime", "codedive"]
        : ["codedive", "prime"];
      return {
        block: index + 1,
        phase: measuredBlock <= 0 ? "warmup" : "measured",
        arms: order.map((arm) => ({
          arm,
          environment_id: environment,
          fixture_sha256: fixtureDigest,
          trials: scenarios.map((scenario) => {
            const elapsed = measuredBlock <= 0 ? arm === "prime" ? 1 : 10_000 : duration(measuredBlock, arm, scenario);
            const trial = {
              scenario,
              status: "pass",
              started_ns: start,
              elapsed_ns: elapsed,
              cpu_ns: 10,
              peak_rss_bytes: 4096,
              ...(scenario === "reconnect" ? { session_integrity_passed: true } : {}),
              ...(scenario === "throughput" ? {
                verified_completions_per_client: [25, 25, 25, 25],
                wrong_session_checks_passed: true,
              } : {}),
            };
            start += elapsed + 1;
            return trial;
          }),
        })),
      };
    }),
  };
}

function scoredFixture(input: ReturnType<typeof fixture>) {
  const report = score(input);
  if (report.status !== "scored") throw new Error(report.reason);
  return report;
}

test("retains warmup and measured rows, separates the directions, and reports raw summaries", () => {
  const input = fixture();
  const report = scoredFixture(input);
  expect(report.raw_input).toEqual(input);
  expect(report.warmup_blocks).toBe(3);
  expect(report.measured_blocks).toBe(30);
  expect(report.point_estimate).toBeCloseTo(12, 12);
  expect(report.meets_point_target).toBe(true);
  expect(report.independent_acceptance).toBe("UNVERIFIED");
  expect(report.real_model_e2e_included).toBe(false);
  expect(report.interval95.lower).toBeCloseTo(12, 12);
  expect(report.interval95.upper).toBeCloseTo(12, 12);
  expect(report.interval95.iterations).toBe(10_000);
  expect(report.interval95.seed).toBe(12_345);
  expect(report.scenarios[0].prime).toEqual({
    n: 30,
    p50: 120,
    p95: 120,
    peak_rss_bytes: 4096,
    cpu_ns: { p50: 10, p95: 10 },
  });
  expect(report.scenarios.at(-1)).toMatchObject({
    unit: "verified completions/s",
    paired_ratio_p50: 12,
    codedive: { p50: 10_000_000_000 },
  });
});

test("takes lower nearest-rank medians and resamples the same blocks across scenarios", () => {
  const input = fixture((block, arm, scenario) => {
    if (arm === "codedive") return 1;
    if (scenario === "cold") return block <= 15 ? 1 : 16;
    if (scenario === "tui") return block <= 15 ? 16 : 1;
    return 1;
  });
  const report = scoredFixture(input);
  const reversed = scoredFixture({ ...input, blocks: [...input.blocks].reverse() });
  expect(report.point_estimate).toBe(1);
  expect(report.meets_point_target).toBe(false);
  expect(report.interval95.lower).toBe(1);
  // The high cold and high TUI ratios occur in disjoint blocks. Independent
  // scenario resampling could put both medians at 16 in the same draw.
  expect(report.interval95.upper).toBeCloseTo(16 ** 0.2, 12);
  expect(report.interval95).toEqual(reversed.interval95);
  expect(report.scenarios[0].prime.p95).toBe(16);
});

test("matches the frozen bootstrap percentiles on heterogeneous blocks", () => {
  const stride = [1, 7, 11, 13, 17];
  const offset = [0, 5, 13, 17, 19];
  const report = scoredFixture(fixture((block, arm, scenario) => {
    if (arm === "codedive") return 1;
    const index = scenarios.indexOf(scenario);
    return ((block - 1) * stride[index] + offset[index]) % 30 + 1;
  }));
  // Reference values from explicitly drawing 30 indices per estimate and
  // sorting their ratios, instead of counting block frequencies.
  expect(report.interval95.lower).toBeCloseTo(12.331205531917208, 12);
  expect(report.interval95.upper).toBeCloseTo(17.12748531266213, 12);
});

test("compares the 10x boundary without granting a rounded score", () => {
  const exact = scoredFixture(fixture((_, arm) => arm === "prime" ? 10 : 1));
  expect(exact.meets_point_target).toBe(true);
  const below = scoredFixture(fixture((_, arm, scenario) => {
    if (scenario === "cold" || scenario === "tui") {
      return arm === "codedive" ? 10_000_000_000 : 100_000_000_000 + (scenario === "cold" ? 1 : -1);
    }
    return arm === "prime" ? 10 : 1;
  }));
  expect(below.point_estimate).toBeCloseTo(10, 12);
  expect(below.meets_point_target).toBe(false);
  const slowTui = scoredFixture(fixture((_, arm, scenario) => {
    if (scenario === "tui") return arm === "prime" ? 25 : 50;
    return arm === "prime" ? 100 : 10;
  }));
  expect(slowTui.scenarios[1]).toMatchObject({ regression: true, paired_ratio_p50: 0.5 });
  expect(slowTui.scenarios[0].regression).toBe(false);
});

test("accepts a successful observation at the frozen deadline", () => {
  const report = scoredFixture(fixture((_, arm) => arm === "prime" ? 120_000_000_000 : 1));
  expect(report.scenarios[0].prime.p95).toBe(120_000_000_000);
  expect(report.scenarios[4].paired_ratio_p50).toBe(120_000_000_000);
  expect(Number.isFinite(report.interval95.upper)).toBe(true);
});

const invalidCases: Array<[string, (input: ReturnType<typeof fixture>) => void, RegExp]> = [
  ["missing block", (input) => { input.blocks.pop(); }, /exactly 33/],
  ["duplicate block", (input) => { input.blocks[1].block = 1; }, /duplicate block/],
  ["warmup relabel", (input) => { input.blocks[2].phase = "measured"; }, /phase/],
  ["wrong arm order", (input) => { input.blocks[3].arms.reverse(); }, /arm order/],
  ["duplicate arm", (input) => { input.blocks[3].arms[1].arm = "prime"; }, /duplicate prime/],
  ["overlapping arm", (input) => { input.blocks[3].arms[1].trials[0].started_ns = 0; }, /overlaps/],
  ["drifted environment", (input) => { input.blocks[3].arms[1].environment_id = "different"; }, /environment drift/],
  ["drifted fixture", (input) => { input.blocks[3].arms[1].fixture_sha256 = "5".repeat(64); }, /fixture drift/],
  ["different Prime build", (input) => { input.manifest.prime_release_sha256 = "0".repeat(64); }, /Prime Agent release/],
  ["failed functional parity", (input) => { input.manifest.functional_parity_passed = false; }, /functional parity/],
  ["unpaired scenario", (input) => { input.blocks[3].arms[1].trials.pop(); }, /exactly 5/],
  ["duplicate scenario", (input) => { input.blocks[3].arms[1].trials[1].scenario = "cold"; }, /duplicate cold/],
  ["warmup timeout", (input) => { input.blocks[0].arms[0].trials[0].status = "timeout"; }, /block 1.*status pass/],
  ["measured functional failure", (input) => { input.blocks[3].arms[0].trials[0].status = "fail"; }, /block 4.*status pass/],
  ["over-budget status", (input) => { input.blocks[3].arms[0].trials[0].status = "over_budget"; }, /status pass/],
  ["late success", (input) => { input.blocks[3].arms[0].trials[0].elapsed_ns = 120_000_000_001; }, /elapsed_ns/],
  ["zero", (input) => { input.blocks[3].arms[0].trials[0].elapsed_ns = 0; }, /elapsed_ns/],
  ["fractional ns", (input) => { input.blocks[3].arms[0].trials[0].elapsed_ns = 1.5; }, /elapsed_ns/],
  ["non-finite ns", (input) => { input.blocks[3].arms[0].trials[0].elapsed_ns = Infinity; }, /elapsed_ns/],
  ["unsafe end", (input) => { input.blocks[3].arms[0].trials[0].started_ns = Number.MAX_SAFE_INTEGER; }, /end_ns/],
  ["negative CPU", (input) => { input.blocks[3].arms[0].trials[0].cpu_ns = -1; }, /cpu_ns/],
  ["invalid RSS", (input) => { input.blocks[3].arms[0].trials[0].peak_rss_bytes = 0; }, /peak_rss_bytes/],
  ["lost reconnect", (input) => { input.blocks[3].arms[0].trials[3].session_integrity_passed = false; }, /session integrity/],
  ["unbalanced completions", (input) => { input.blocks[3].arms[0].trials[4].verified_completions_per_client = [24, 26, 25, 25]; }, /25 verified/],
  ["wrong session", (input) => { input.blocks[3].arms[0].trials[4].wrong_session_checks_passed = false; }, /wrong-session/],
];

for (const [name, mutate, diagnostic] of invalidCases) {
  test("withholds a score for " + name, () => {
    const input = fixture();
    mutate(input);
    const result = score(input);
    expect(result.status).toBe("invalid");
    if (result.status !== "invalid") throw new Error("invalid fixture was scored");
    expect(result.reason).toMatch(diagnostic);
    expect(result.raw_input).toBe(input);
    expect(result.independent_acceptance).toBe("UNVERIFIED");
    expect(result).not.toHaveProperty("point_estimate");
  });
}

test("the CLI reports JSON on stdin and assigns separate invalid and usage statuses", () => {
  const entry = import.meta.dir + "/cli.ts";
  const execute = (args: string[], stdin?: string) =>
    Bun.spawnSync([process.execPath, entry, ...args], { stdin: stdin === undefined ? undefined : Buffer.from(stdin) });
  const help = execute(["--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain(inputSchema);

  const input = fixture();
  const result = execute(["-"], JSON.stringify(input));
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    status: "scored",
    independent_acceptance: "UNVERIFIED",
  });

  input.blocks[0].arms[0].trials[0].status = "timeout";
  const invalid = execute(["-"], JSON.stringify(input));
  expect(invalid.exitCode).toBe(1);
  expect(JSON.parse(invalid.stdout.toString())).toMatchObject({ status: "invalid", raw_input: input });
  expect(execute(["-"], "{").exitCode).toBe(2);
  expect(execute([]).exitCode).toBe(2);
});
