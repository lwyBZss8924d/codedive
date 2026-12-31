import { expect, test } from "bun:test";
import protocol from "./protocol.json";
import { inputSchema, primeReference, scenarios, score } from "./score";

type Arm = "prime" | "codedive";

test("the amended protocol retains the cached catalog and leaves the target unset", () => {
  expect(protocol.version).toBe(4);
  expect(protocol.amends_sha256).toBe("c2c3a401710fc527a2759f89d6cff72e445e076d54bd4c7e2cb576855c5d7077");
  expect(protocol.card).toBe("C01-METRICS-FREEZE-V5");
  expect(new Set(protocol.owner_directives_sha256).size).toBe(2);
  expect(protocol.excluded_diagnostics_sha256.map(digest => digest.slice(0, 8)))
    .toEqual(["9b11d05d", "fa1501e1", "6205dfaa", "94e49a28"]);
  for (const digest of [...protocol.owner_directives_sha256, ...protocol.excluded_diagnostics_sha256]) {
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(protocol.measurements_admitted).toBe(false);
  expect(protocol.acceptance).toEqual({ target_status: "unfrozen", target_ratio: null, scenario_floors: null });
  expect(protocol.reference.cached_catalog_required).toBe(true);
  expect(protocol.reference.catalog).toMatchObject({
    layout: "cached-catalog", scope: "public", bundled_bytes: 718759, max_age_ms_exclusive: 3600000,
    bundled_sha256: "7849be3a586fad0b5671de5b674da2e914745528f8520e9240f87a180befb11d",
  });
});
type Scenario = (typeof scenarios)[number];
type Duration = (measuredBlock: number, arm: Arm, scenario: Scenario) => number;

function fixture(duration: Duration = (_, arm) => arm === "prime" ? 120 : 10) {
  const environment = "synthetic-linux";
  const fixtureDigest = "1".repeat(64);
  let start = 0;
  return {
    schema: inputSchema,
    manifest: {
      catalog: { ...protocol.reference.catalog },
      environment_id: environment,
      fixture_sha256: fixtureDigest,
      prime_source_sha: primeReference.sourceSha as string,
      prime_release_sha256: primeReference.releaseSha256 as string,
      codedive_source_sha: "2".repeat(40),
      codedive_build_sha256: "3".repeat(64),
      functional_parity_passed: true,
      rattle_proof_completeness_passed: true,
      proof_mutation_gate_passed: true,
      protocol_parity_passed: true,
      dogfood_passed: true,
      parity_rows_67_passed: true,
      renderer_rss: { messages: 5000, pages: 156, tail_bytes: 4096, middle_bytes: 8192, top_bytes: 2048 },
      profile: "medium",
      pty: [120, 36],
    },
    blocks: Array.from({ length: 33 }, (_, index) => {
      const age = { prime: 0, codedive: 0 };
      const snapshot = (index + 1).toString(16).padStart(64, "0");
      const measuredBlock = index - 2;
      const order: Arm[] = (index + 1) % 2 === 0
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
              catalog_sha256: protocol.reference.catalog.bundled_sha256,
              catalog_fetched_at_ms: 1000 + index,
              snapshot_sha256: snapshot,
              snapshot_end_sha256: snapshot,
              catalog_cache_hit: true,
              catalog_refresh_or_fallback: false,
              catalog_age_ms_at_start: age[arm],
              catalog_age_ms_at_end: ++age[arm],
              bundled_catalog_present: arm === "prime",
              status: "pass",
              started_ns: start,
              elapsed_ns: elapsed,
              cpu_ns: 10,
              peak_rss_bytes: 4096,
              tree_samples: 1,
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
  expect(report.interval95.one_sided_lower).toBeCloseTo(12.717299356359131, 12);
  expect(report.interval95.upper).toBeCloseTo(17.12748531266213, 12);
});

test("compares the version 1 reference exactly without deciding an unfrozen target", () => {
  const exact = scoredFixture(fixture((_, arm) => arm === "prime" ? 10 : 1));
  expect(exact).toMatchObject({
    reference_v1: { threshold: 10, gating: false },
    meets_reference_v1: true,
    threshold: 10,
    meets_point_target: true,
    target_status: "unfrozen",
    target_ratio: null,
    scenario_floors: null,
    meets_frozen_target: null,
    independent_acceptance: "UNVERIFIED",
  });
  const input = fixture((_, arm, scenario) => {
    if (scenario === "cold" || scenario === "tui") {
      return arm === "codedive" ? 10_000_000_000 : 100_000_000_000 + (scenario === "cold" ? 1 : -1);
    }
    return arm === "prime" ? 10 : 1;
  });
  const below = scoredFixture(input);
  expect(below.point_estimate).toBeCloseTo(10, 12);
  expect(below.meets_reference_v1).toBe(false);
  expect(below.meets_point_target).toBe(false);
  expect(below.meets_frozen_target).toBeNull();
  expect(score(input, frozenProtocol({ numerator: exact.reference_v1.threshold, denominator: 1 }, equalTime)))
    .toMatchObject({ meets_frozen_target: null });
  const slowTui = scoredFixture(fixture((_, arm, scenario) => {
    if (scenario === "tui") return arm === "prime" ? 25 : 50;
    return arm === "prime" ? 100 : 10;
  }));
  expect(slowTui.scenarios[1]).toMatchObject({ regression: true, paired_ratio_p50: 0.5 });
  expect(slowTui.scenarios[0].regression).toBe(false);
});

const [primeNs, codediveNs] = fixture().blocks[3].arms.map(arm => arm.trials[0].elapsed_ns);
const equalTime = { numerator: codediveNs, denominator: codediveNs };
const minimum = { numerator: 5, denominator: 4 };
function frozenProtocol(target_ratio = minimum, floor = equalTime) {
  const scenario_floors = Object.fromEntries(scenarios.map(id => [id, floor]));
  return { measurements_admitted: true, acceptance: { target_status: "frozen", target_ratio, scenario_floors } };
}

test("compares below, at and above a fractional target independently of the reference", () => {
  for (const denominator of [codediveNs, codediveNs + 1, codediveNs + 3]) {
    const target_ratio = { numerator: primeNs, denominator };
    for (const offset of [-1, 0, 1]) {
      const input = fixture((_, arm) => arm === "prime" ? primeNs + offset : denominator);
      const report = score(input, frozenProtocol(target_ratio, equalTime));
      expect(report).toMatchObject({
        status: "scored",
        target_status: "frozen",
        target_ratio,
        meets_frozen_target: offset >= 0 ? true : null,
        meets_reference_v1: primeNs + offset >= protocol.scoring.reference_v1.threshold * denominator,
        independent_acceptance: "UNVERIFIED",
      });
    }
  }
});

test("a single missed median floor vetoes a passing composite even when the displayed ratios tie", () => {
  const d = 10_000_000_000;
  const median = { numerator: d + 1, denominator: d };
  const higher = { numerator: d, denominator: d - 1 };
  expect(median.numerator / median.denominator).toBe(higher.numerator / higher.denominator);
  const input = fixture((block, arm, id) => {
    if (id === "throughput" && block <= 15) return arm === "prime" ? median.numerator : median.denominator;
    return arm === "prime" ? primeNs : codediveNs;
  });
  const frozen = frozenProtocol(minimum, median);
  expect(score(input, frozen)).toMatchObject({ meets_frozen_target: true });
  frozen.acceptance.scenario_floors.throughput = higher;
  expect(score(input, frozen)).toMatchObject({ status: "scored", meets_frozen_target: null });
});

test("admission and every Pillar 1 receipt require a literal true even above the reference", () => {
  const input = fixture();
  const frozen = frozenProtocol();
  expect(score(input, frozen)).toMatchObject({ meets_frozen_target: true });
  expect(score(input, { ...protocol, measurements_admitted: true }).meets_frozen_target).toBeNull();
  expect(score(input, { acceptance: frozen.acceptance }).meets_frozen_target).toBeNull();
  for (const flag of [false, undefined, "true", 1]) {
    expect(score(input, { ...frozen, measurements_admitted: flag }).meets_frozen_target).toBeNull();
    for (const key of ["rattle_proof_completeness_passed", "proof_mutation_gate_passed",
      "protocol_parity_passed", "dogfood_passed", "parity_rows_67_passed"]) {
      const manifest = { ...input.manifest, [key]: flag };
      if (flag === undefined) Reflect.deleteProperty(manifest, key);
      expect(score({ ...input, manifest }, frozen)).toMatchObject({
        status: "scored", meets_frozen_target: null, meets_reference_v1: true, meets_point_target: true,
      });
    }
  }
});

test("the point and the one-sided 95% lower bound must independently pass", () => {
  const constant = fixture((_, arm) => arm === "prime" ? 5 : 4);
  const frozen = frozenProtocol();
  expect(score(constant, frozen)).toMatchObject({ meets_frozen_target: true, meets_reference_v1: false });
  const withFloor = (numerator: number) => ({ ...frozen, acceptance: {
    ...frozen.acceptance, lcb_floor: { numerator, denominator: 4 },
  } });
  expect(score(constant, withFloor(5)).meets_frozen_target).toBe(true);
  expect(score(constant, withFloor(6)).meets_frozen_target).toBeNull();
  const stable = fixture((block, arm) => arm === "prime" && block > 10 ? 2 : 1);
  expect(score(stable, frozen)).toMatchObject({
    interval95: { lower: 1, one_sided_lower: 2 }, meets_frozen_target: true,
  });
  const volatile = fixture((block, arm) => arm === "prime" && block > 14 ? 2 : 1);
  expect(score(volatile, frozen)).toMatchObject({
    point_estimate: 2, interval95: { one_sided_lower: 1 }, meets_frozen_target: null,
  });
});

test("a bootstrap lower bound of exactly one cannot pass through floating-point rounding", () => {
  const input = fixture((block, arm, id) => {
    if (block > 14) return arm === "prime" ? 100 : 1;
    // 88 × (1/4) × (1/22) is exactly one even if log summation rounds upward.
    if (id === "cold") return arm === "prime" ? 88 : 1;
    if (id === "tui") return arm === "prime" ? 1 : 4;
    if (id === "switch") return arm === "prime" ? 1 : 22;
    return 1;
  });
  expect(score(input, frozenProtocol())).toMatchObject({
    interval95: { lcb_passed: false }, meets_frozen_target: null,
  });
});

test("peak tree RSS needs samples in both arms and cannot regress in any workload", () => {
  const input = fixture();
  const [prime, codedive] = input.blocks[3].arms;
  prime.trials[1].peak_rss_bytes *= 2;
  const row = codedive.trials[0];
  row.peak_rss_bytes++;
  expect(score(input, frozenProtocol()).meets_frozen_target).toBeNull();
  row.peak_rss_bytes--;
  expect(score(input, frozenProtocol()).meets_frozen_target).toBe(true);
  for (const tree_samples of [0, undefined, -1, 1.5]) {
    Object.assign(row, { tree_samples });
    expect(score(input, frozenProtocol()).meets_frozen_target).toBeNull();
  }
  row.tree_samples = 1;
  prime.trials[0].tree_samples = 0;
  expect(score(input, frozenProtocol()).meets_frozen_target).toBeNull();
});

test("renderer spread uses all three positions at 5000 messages and is strictly below 10 MiB", () => {
  const input = fixture();
  const rss = input.manifest.renderer_rss;
  rss.middle_bytes = rss.top_bytes + 10_485_759;
  expect(score(input, frozenProtocol())).toMatchObject({
    renderer_rss_spread_bytes: 10_485_759, meets_frozen_target: true,
  });
  for (const renderer_rss of [undefined, null, { ...rss, messages: 4999 }, { ...rss, pages: 155 },
    { ...rss, middle_bytes: rss.middle_bytes + 1 }, { ...rss, top_bytes: 0 },
    { ...rss, tail_bytes: "4096" }, { ...rss, middle_bytes: undefined }]) {
    const manifest = { ...input.manifest, renderer_rss };
    expect(score({ ...input, manifest }, frozenProtocol()).meets_frozen_target).toBeNull();
  }
});

test("latency p95 uses the larger allowance and throughput p05 includes equality", () => {
  for (const [id, prime, candidate, limit] of [
    ["cold", 100_000_000, 50_000_000, 105_000_000],
    ["reconnect", 20_000_000, 10_000_000, 25_000_000],
    ["throughput", 19, 10, 20],
  ] as const) {
    for (const extra of [0, 1]) {
      const input = fixture((block, arm, scenario) => {
        if (arm === "prime") return prime;
        return scenario === id && block <= 2 ? limit + extra : candidate;
      });
      expect(score(input, frozenProtocol()).meets_frozen_target).toBe(extra ? null : true);
    }
  }
});

test("rejects invalid protocol targets and incomplete or malformed floors before scoring", () => {
  const input = fixture();
  const { acceptance } = frozenProtocol();
  const floors = acceptance.scenario_floors;
  for (const invalid of [
    { ...protocol.acceptance, target_status: "unknown" },
    { ...protocol.acceptance, target_ratio: {} },
    { ...protocol.acceptance, scenario_floors: floors },
    { ...acceptance, target_ratio: null },
    { ...acceptance, target_ratio: { numerator: 124, denominator: 100 } },
    { ...acceptance, lcb_floor: { numerator: 99, denominator: 100 } },
    { ...acceptance, scenario_floors: { ...floors, cold: { numerator: 99, denominator: 100 } } },
    { ...acceptance, target_ratio: { numerator: 1, denominator: 0 } },
    { ...acceptance, target_ratio: { numerator: 0.5, denominator: 1 } },
    { ...acceptance, target_ratio: { numerator: 1, denominator: Number.MAX_SAFE_INTEGER + 1 } },
    { ...acceptance, scenario_floors: null },
    { ...acceptance, scenario_floors: {} },
    { ...acceptance, scenario_floors: { ...floors, extra: equalTime } },
    { ...acceptance, scenario_floors: { ...floors, switch: { numerator: 1, denominator: 1.5 } } },
  ]) {
    const report = score(input, { measurements_admitted: true, acceptance: invalid });
    expect(report).toMatchObject({ status: "invalid", meets_frozen_target: null, independent_acceptance: "UNVERIFIED" });
    expect(report).not.toHaveProperty("point_estimate");
  }
});

test("accepts a successful observation at the frozen deadline", () => {
  const report = scoredFixture(fixture((_, arm) => arm === "prime" ? 120_000_000_000 : 1));
  expect(report.scenarios[0].prime.p95).toBe(120_000_000_000);
  expect(report.scenarios[4].paired_ratio_p50).toBe(120_000_000_000);
  expect(Number.isFinite(report.interval95.upper)).toBe(true);
});

test("simultaneous Prime trials cannot create a 12x result", () => {
  const input = fixture((_, arm) => arm === "prime" ? 1200 : 100);
  for (const block of input.blocks) {
    const prime = block.arms.find(arm => arm.arm === "prime")!;
    for (const row of prime.trials) row.started_ns = prime.trials[0].started_ns;
  }
  const report = score(input);
  expect(report.status).toBe("invalid");
  expect(report).not.toHaveProperty("meets_point_target");
});

test("touching intervals are valid even when supplied out of order", () => {
  const input = fixture();
  const rows = input.blocks[3].arms[0].trials;
  rows[1].started_ns = rows[0].started_ns + rows[0].elapsed_ns;
  rows.reverse();
  expect(scoredFixture(input).meets_point_target).toBe(true);
});

test("a shared snapshot allows fresh ages per block and independent chronological arm checks", () => {
  const input = fixture();
  for (const block of input.blocks) {
    expect(block.arms[0].arm).toBe(block.block % 2 === 0 ? "prime" : "codedive");
    for (const arm of block.arms) {
      for (const row of arm.trials) {
        expect(row.catalog_fetched_at_ms).toBe(block.arms[0].trials[0].catalog_fetched_at_ms);
        expect(row.snapshot_sha256).toBe(block.arms[0].trials[0].snapshot_sha256);
      }
      if (arm.arm === "codedive") {
        for (const trial of arm.trials) {
          trial.catalog_age_ms_at_start += 5000;
          trial.catalog_age_ms_at_end += 5000;
        }
      }
      arm.trials.reverse();
    }
  }
  input.blocks.reverse();
  expect(scoredFixture(input).meets_point_target).toBe(true);
});

test("throughput exposes the slow p5 separately from the fast p95", () => {
  const input = fixture((block, _, scenario) => scenario === "throughput" ? block * 1e9 : 100);
  expect(scoredFixture(input).scenarios[4].prime).toMatchObject({ p5: 100 / 29, p95: 50 });
});

const invalidCases: Array<[string, (input: ReturnType<typeof fixture>) => void, RegExp]> = [
  ["catalog age rollback at adjacent final trials in reverse storage order", input => {
    const rows = input.blocks[32].arms[1].trials;
    rows[3].catalog_age_ms_at_end = 3_599_999;
    rows[4].started_ns = rows[3].started_ns + rows[3].elapsed_ns;
    rows[4].catalog_age_ms_at_start = 0;
    rows[4].catalog_age_ms_at_end = 12;
    rows.reverse();
  }, /block 33.*prime.*catalog age/],
  ["catalog age rollback between warmup trials", input => {
    input.blocks[0].arms[0].trials[1].catalog_age_ms_at_start = 0;
  }, /block 1.*codedive.*catalog age/],
  ["different snapshots in the same block", input => {
    for (const row of input.blocks[3].arms[1].trials) row.snapshot_sha256 = row.snapshot_end_sha256 = "a".repeat(64);
  }, /block 4.*snapshot mismatch/],
  ["different timestamps across arms", input => {
    for (const row of input.blocks[0].arms[1].trials) row.catalog_fetched_at_ms++;
  }, /block 1.*snapshot mismatch/],
  ["snapshot change within an arm", input => {
    const row = input.blocks[2].arms[0].trials[4];
    row.snapshot_sha256 = row.snapshot_end_sha256 = "b".repeat(64);
  }, /block 3.*snapshot mismatch/],
  ["changed snapshot at trial end", i => { i.blocks[0].arms[0].trials[1].snapshot_end_sha256 = "0".repeat(64); }, /snapshot changed/],
  ["missing snapshot digest", i => { Reflect.deleteProperty(i.blocks[0].arms[0].trials[1], "snapshot_sha256"); }, /snapshot_sha256/],
  ["missing block timestamp", i => { Reflect.deleteProperty(i.blocks[0].arms[1].trials[0], "catalog_fetched_at_ms"); }, /catalog_fetched/],
  ["decreasing snapshot timestamp across the warmup boundary", input => {
    for (const arm of input.blocks[3].arms) for (const row of arm.trials) row.catalog_fetched_at_ms -= 2;
    input.blocks.reverse();
  }, /block 4.*timestamp decreased/],
  ["catalog age rollback inside a measured block", input => {
    input.blocks[4].arms[1].trials[2].catalog_age_ms_at_start = 1;
  }, /block 5.*prime.*catalog age/],
  ["non-alternating warmup with valid interval order", input => {
    // Change client identities, keeping the actual intervals and ages valid.
    for (const arm of input.blocks[1].arms) {
      arm.arm = arm.arm === "prime" ? "codedive" : "prime";
      for (const row of arm.trials) row.bundled_catalog_present = arm.arm === "prime";
    }
  }, /block 2.*arm order/],
  ["one nanosecond of warmup overlap", i => {
    const rows = i.blocks[0].arms[1].trials;
    rows[2].started_ns = rows[1].started_ns + rows[1].elapsed_ns - 1;
  }, /overlap/],
  ["nested candidate trial", i => {
    const rows = i.blocks[3].arms[1].trials;
    rows[2].started_ns = rows[0].started_ns + 1;
    rows[2].elapsed_ns = 1;
  }, /overlap/],
  ["observations v1 lack cache controls", i => { i.schema = "codedive.c01-observations.v1"; }, /schema/],
  ["first start", i => { i.manifest.catalog.layout = "offline-first-start"; }, /cached public/],
  ["stripped package", i => { i.manifest.catalog.layout = "no-catalog"; }, /cached public/],
  ["private scope", i => { i.manifest.catalog.scope = "other"; }, /cached public/],
  ["source URL drift", i => { i.manifest.catalog.url += "x"; }, /cached public/],
  ["same size, wrong catalog", i => { i.manifest.catalog.bundled_sha256 = "0".repeat(64); }, /packaged catalog/],
  ["Prime lost bundle", i => { i.blocks[4].arms[1].trials[0].bundled_catalog_present = false; }, /missing the bundled/],
  ["Codedive drift", i => { i.blocks[3].arms[1].trials[2].catalog_sha256 = "a".repeat(64); }, /catalog payload/],
  ["warmup miss", i => { i.blocks[0].arms[0].trials[0].catalog_cache_hit = false; }, /cache hit/],
  ["refresh on last block", i => { i.blocks[32].arms[1].trials[4].catalog_refresh_or_fallback = true; }, /refresh/],
  ["expired on boundary", i => { i.blocks[3].arms[0].trials[3].catalog_age_ms_at_end = 3600000; }, /catalog_age/],
  ["future snapshot", i => { i.blocks[3].arms[1].trials[3].catalog_age_ms_at_end = -1; }, /catalog_age/],
  ["future snapshot becomes current during trial", i => { i.blocks[3].arms[0].trials[0].catalog_age_ms_at_start = -1; }, /catalog_age/],
  ["clock reversed during trial", i => {
    const sample = i.blocks[3].arms[1].trials[0];
    sample.catalog_age_ms_at_start = 123;
    sample.catalog_age_ms_at_end = 122;
  }, /catalog_age/],
  ["missing cache proof", i => { Reflect.deleteProperty(i.blocks[3].arms[1].trials[0], "catalog_cache_hit"); }, /cache hit/],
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
    schema: "codedive.c01-report.v4",
    metric: "codedive.client-metric.v4",
    status: "scored",
    target_status: "unfrozen",
    target_ratio: null,
    meets_frozen_target: null,
    meets_reference_v1: true,
    independent_acceptance: "UNVERIFIED",
  });

  input.blocks[0].arms[0].trials[0].status = "timeout";
  const invalid = execute(["-"], JSON.stringify(input));
  expect(invalid.exitCode).toBe(1);
  expect(JSON.parse(invalid.stdout.toString())).toMatchObject({ status: "invalid", raw_input: input });
  expect(execute(["-"], "{").exitCode).toBe(2);
  expect(execute([]).exitCode).toBe(2);
});
