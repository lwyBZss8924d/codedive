import protocol from "./protocol.json";

export const inputSchema = "codedive.c01-observations.v3";
export const reportSchema = "codedive.c01-report.v4";
export const metricSchema = protocol.schema;
const catalog = protocol.reference.catalog;

export const primeReference = {
  tag: "v0.10.10",
  sourceSha: "f607828c5d60fb5d49470f638a214855f30857ff",
  releaseSha256: "e9296ca88b4a452d2557b43121d9ef13854ea879cf64cb4bd2a92adc73c2a8e2",
} as const;

export const scenarios = ["cold", "tui", "switch", "reconnect", "throughput"] as const;
const arms = ["prime", "codedive"] as const;
const warmupBlocks = 3;
const measuredBlocks = 30;
const weight = 0.20;
const deadlineNs = 120_000_000_000;
const bootstrapIterations = 10_000;
const bootstrapSeed = 12_345;
const referenceV1 = protocol.scoring.reference_v1;
const completions = 100;

type Scenario = (typeof scenarios)[number];
type Arm = (typeof arms)[number];
type JsonObject = Record<string, unknown>;
type Trial = Readonly<{
  start: number;
  end: number;
  initialAge: number;
  finalAge: number;
  fetchedAt: number;
  snapshot: string;
  elapsed: number;
  cpu: number;
  rss: number;
}>;
type Samples = Record<Scenario, Trial>;
type Block = Record<Arm, Samples>;
type Ratio = Readonly<{ block: number; primeElapsed: number; codediveElapsed: number }>;

class InvalidObservation extends Error {}

function requireObservation(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvalidObservation(message);
}

function object(value: unknown, at: string): JsonObject {
  requireObservation(value !== null && typeof value === "object" && !Array.isArray(value), at + " must be an object");
  return value as JsonObject;
}

function list(value: unknown, count: number, at: string): unknown[] {
  requireObservation(Array.isArray(value) && value.length === count, at + " must contain exactly " + count + " entries");
  return Array.from(value);
}

function integer(value: unknown, at: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  requireObservation(
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
    at + " must be a safe integer from " + min + " through " + max,
  );
  return value;
}

function rational(value: unknown, at: string) {
  const ratio = object(value, at);
  return {
    numerator: integer(ratio.numerator, at + ".numerator", 1),
    denominator: integer(ratio.denominator, at + ".denominator", 1),
  };
}

function frozenTarget(acceptance: unknown) {
  const { target_status, target_ratio, scenario_floors } = object(acceptance, "acceptance");
  if (target_status === "unfrozen") {
    requireObservation(target_ratio === null, "unfrozen target_ratio must be null");
    requireObservation(scenario_floors === null, "unfrozen scenario_floors must be null");
    return null;
  }
  requireObservation(target_status === "frozen", "unrecognized target_status");
  const floors = object(scenario_floors, "scenario_floors");
  requireObservation(Object.keys(floors).length === scenarios.length, "expected one floor per scenario");
  return {
    ratio: rational(target_ratio, "target_ratio"),
    floors: Object.fromEntries(scenarios.map(id => [id, rational(floors[id], "scenario_floors." + id)])),
  };
}

function digest(value: unknown, length: number, at: string): string {
  requireObservation(
    typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value),
    at + " must be " + length + " lowercase hex digits",
  );
  return value;
}

function trial(value: unknown, arm: string, scenario: Scenario): Trial {
  const at = arm + "." + scenario;
  const row = object(value, at);
  requireObservation(row.status === "pass", at + " requires status pass");
  requireObservation(row.catalog_sha256 === catalog.bundled_sha256, at + " catalog payload drift");
  requireObservation(row.catalog_cache_hit === true && row.catalog_refresh_or_fallback === false,
    at + " needs a verified cache hit without refresh or fallback");
  const lastFresh = catalog.max_age_ms_exclusive - 1;
  const initialAge = integer(row.catalog_age_ms_at_start, at + ".catalog_age_ms_at_start", 0, lastFresh);
  const finalAge = integer(row.catalog_age_ms_at_end, at + ".catalog_age_ms_at_end", initialAge, lastFresh);
  const fetchedAt = integer(row.catalog_fetched_at_ms, at + ".catalog_fetched_at_ms", 0);
  const snapshot = digest(row.snapshot_sha256, 64, at + ".snapshot_sha256");
  requireObservation(row.snapshot_end_sha256 === snapshot, at + " snapshot changed during trial");
  const start = integer(row.started_ns, at + ".started_ns", 0);
  const elapsed = integer(row.elapsed_ns, at + ".elapsed_ns", 1, deadlineNs);
  const end = integer(start + elapsed, at + ".end_ns", 1);
  const cpu = integer(row.cpu_ns, at + ".cpu_ns", 0);
  const rss = integer(row.peak_rss_bytes, at + ".peak_rss_bytes", 1);
  if (scenario === "reconnect") {
    requireObservation(row.session_integrity_passed === true, at + " must verify the same tail and session integrity");
  }
  if (scenario === "throughput") {
    const successful = list(row.verified_completions_per_client, 4, at + ".verified_completions_per_client");
    requireObservation(successful.every((count) => count === 25), at + " requires 25 verified completions per client");
    requireObservation(row.wrong_session_checks_passed === true, at + " must pass wrong-session checks");
  }
  return { start, end, initialAge, finalAge, fetchedAt, snapshot, elapsed, cpu, rss };
}

function validate(input: unknown) {
  const run = object(input, "input");
  requireObservation(run.schema === inputSchema, "unrecognized input schema");
  const manifest = object(run.manifest, "manifest");
  requireObservation(manifest.functional_parity_passed === true, "manifest requires passing functional parity");
  requireObservation(typeof manifest.environment_id === "string" && manifest.environment_id.trim(), "manifest requires an environment ID");
  const fixture = digest(manifest.fixture_sha256, 64, "manifest.fixture_sha256");
  requireObservation(manifest.prime_source_sha === primeReference.sourceSha, "unexpected Prime Agent source SHA");
  requireObservation(manifest.prime_release_sha256 === primeReference.releaseSha256, "unexpected Prime Agent release digest");
  const state = object(manifest.catalog, "manifest.catalog");
  requireObservation(state.layout === catalog.layout && state.scope === catalog.scope && state.url === catalog.url,
    "expected the cached public Prime catalog from the pinned source URL");
  requireObservation(state.bundled_sha256 === catalog.bundled_sha256 && state.bundled_bytes === catalog.bundled_bytes,
    "packaged catalog drift");
  digest(manifest.codedive_source_sha, 40, "manifest.codedive_source_sha");
  digest(manifest.codedive_build_sha256, 64, "manifest.codedive_build_sha256");
  requireObservation(manifest.profile === "medium", "manifest requires the medium profile");
  const pty = list(manifest.pty, 2, "manifest.pty");
  requireObservation(pty[0] === 120 && pty[1] === 36, "manifest requires a 120 by 36 PTY");

  const totalBlocks = warmupBlocks + measuredBlocks;
  const blocksByNumber = new Map<number, JsonObject>();
  for (const value of list(run.blocks, totalBlocks, "blocks")) {
    const block = object(value, "block");
    const number = integer(block.block, "block number", 1, totalBlocks);
    requireObservation(!blocksByNumber.has(number), "duplicate block " + number);
    blocksByNumber.set(number, block);
  }

  const measured: Block[] = [];
  let lastFetchedAt = 0;
  let lastEnd = 0;
  for (let number = 1; number <= totalBlocks; number++) {
    const at = "block " + number;
    const block = blocksByNumber.get(number);
    requireObservation(block, at + " is missing");
    const warmup = number <= warmupBlocks;
    requireObservation(block.phase === (warmup ? "warmup" : "measured"), at + " has the wrong phase");
    const runArms = list(block.arms, arms.length, at + ".arms");
    const byArm: Partial<Block> = {};
    let snapshot: string | undefined;
    for (const [position, value] of runArms.entries()) {
      const arm = object(value, at + ".arms[" + position + "]");
      const name = arm.arm;
      requireObservation(name === "prime" || name === "codedive", at + " has an unrecognized arm");
      requireObservation(!byArm[name], at + " has a duplicate " + name + " arm");
      const expectedArm = arms[(number + position) % arms.length];
      requireObservation(name === expectedArm, at + " has the wrong arm order");
      requireObservation(arm.environment_id === manifest.environment_id, at + "." + name + " environment drift");
      requireObservation(arm.fixture_sha256 === fixture, at + "." + name + " fixture drift");
      const samples: Partial<Samples> = {};
      for (const value of list(arm.trials, scenarios.length, at + "." + name + ".trials")) {
        const row = object(value, at + "." + name + ".trial");
        const scenario = scenarios.find((scenario) => scenario === row.scenario);
        requireObservation(scenario, at + "." + name + " has an unrecognized scenario");
        requireObservation(!samples[scenario], at + "." + name + " has a duplicate " + scenario + " scenario");
        if (name === "prime") {
          requireObservation(row.bundled_catalog_present === true, at + " Prime package is missing the bundled catalog");
        }
        samples[scenario] = trial(row, at + "." + name, scenario);
      }
      const boundaries = Object.values(samples).sort((a, b) => a.start - b.start);
      let lastAge = 0;
      for (const row of boundaries) {
        requireObservation(row.start >= lastEnd, at + "." + name + " overlaps a previous trial, arm or block");
        if (snapshot === undefined) {
          requireObservation(row.fetchedAt >= lastFetchedAt, at + " catalog timestamp decreased");
          snapshot = row.snapshot;
          lastFetchedAt = row.fetchedAt;
        }
        requireObservation(row.snapshot === snapshot && row.fetchedAt === lastFetchedAt, at + " snapshot mismatch");
        requireObservation(row.initialAge >= lastAge, at + "." + name + " catalog age decreased between trials");
        lastAge = row.finalAge;
        lastEnd = row.end;
      }
      byArm[name] = samples as Samples;
    }
    if (!warmup) measured.push(byArm as Block);
  }
  return { paired: measured, protocolParityPassed: manifest.protocol_parity_passed === true };
}

function nearestRank(sorted: readonly number[], fraction: number): number {
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function quantiles(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  return { p50: nearestRank(sorted, 0.50), p95: nearestRank(sorted, 0.95) };
}

function compareRatios(left: Ratio, right: Ratio): number {
  const cross = BigInt(left.primeElapsed) * BigInt(right.codediveElapsed)
    - BigInt(right.primeElapsed) * BigInt(left.codediveElapsed);
  return cross < 0n ? -1 : cross > 0n ? 1 : 0;
}

function ratioValue(ratio: Ratio): number {
  return ratio.primeElapsed / ratio.codediveElapsed;
}

function mulberry32(initialSeed: number) {
  let state = initialSeed;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let mix = Math.imul(state ^ (state >>> 15), 1 | state);
    mix = (mix + Math.imul(mix ^ (mix >>> 7), 61 | mix)) ^ mix;
    return ((mix ^ (mix >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrap(sortedRatios: readonly Ratio[][]) {
  const draw = mulberry32(bootstrapSeed);
  const frequencies = new Uint8Array(measuredBlocks);
  const estimates: number[] = [];
  const medianRank = Math.ceil(measuredBlocks * 0.50);
  for (let iteration = 0; iteration < bootstrapIterations; iteration++) {
    frequencies.fill(0);
    for (let repeat = 0; repeat < measuredBlocks; repeat++) {
      frequencies[Math.floor(draw() * measuredBlocks)]++;
    }
    let weightedLog = 0;
    for (const ratios of sortedRatios) {
      let count = 0;
      for (const ratio of ratios) {
        count += frequencies[ratio.block];
        if (count >= medianRank) {
          weightedLog += weight * Math.log(ratioValue(ratio));
          break;
        }
      }
    }
    estimates.push(Math.exp(weightedLog));
  }
  estimates.sort((left, right) => left - right);
  return {
    lower: nearestRank(estimates, 0.025),
    upper: nearestRank(estimates, 0.975),
    iterations: bootstrapIterations,
    seed: bootstrapSeed,
    generator: "Mulberry32",
    method: "whole paired blocks with replacement",
  };
}

function armSummary(samples: readonly Trial[], scenario: Scenario) {
  const values = samples.map((row) => scenario === "throughput" ? completions * 1e9 / row.elapsed : row.elapsed);
  return {
    n: samples.length,
    ...quantiles(values),
    ...(scenario === "throughput" ? { p5: nearestRank([...values].sort((a, b) => a - b), 0.05) } : {}),
    peak_rss_bytes: Math.max(...samples.map((row) => row.rss)),
    cpu_ns: quantiles(samples.map((row) => row.cpu)),
  };
}

const reportIdentity = {
  schema: reportSchema,
  metric: metricSchema,
  independent_acceptance: "UNVERIFIED",
  real_model_e2e_included: false,
} as const;

export function score(input: unknown, metric: { acceptance: unknown } = protocol) {
  let observations;
  let target;
  try {
    target = frozenTarget(metric.acceptance);
    observations = validate(input);
  } catch (error) {
    if (!(error instanceof InvalidObservation)) throw error;
    return { ...reportIdentity, status: "invalid" as const, reason: error.message, raw_input: input };
  }

  const { paired, protocolParityPassed } = observations;
  // Throughput is 100 completions divided by elapsed time. Its Codedive/Prime
  // ratio is therefore also Prime elapsed / Codedive elapsed.
  const sortedRatios = scenarios.map((scenario) => paired.map((block, index): Ratio => ({
    block: index,
    primeElapsed: block.prime[scenario].elapsed,
    codediveElapsed: block.codedive[scenario].elapsed,
  })).sort(compareRatios));
  const medians = sortedRatios.map((ratios) => ratios[Math.ceil(measuredBlocks * 0.50) - 1]);
  const point = Math.exp(medians.reduce((log, ratio) => log + weight * Math.log(ratioValue(ratio)), 0));

  // Equal weights let us compare the product to each ratio raised to the fifth power.
  let numerator = 1n;
  let denominator = 1n;
  for (const ratio of medians) {
    numerator *= BigInt(ratio.primeElapsed);
    denominator *= BigInt(ratio.codediveElapsed);
  }
  const power = BigInt(medians.length);
  const meets = (n: number, d: number) => numerator * BigInt(d) ** power >= denominator * BigInt(n) ** power;
  const meetsReference = meets(referenceV1.threshold, 1);
  const meetsFrozenTarget = target === null ? null :
    protocolParityPassed && meets(target.ratio.numerator, target.ratio.denominator) &&
    scenarios.every((id, index) => {
      const floor = target.floors[id];
      const median = medians[index];
      return BigInt(median.primeElapsed) * BigInt(floor.denominator) >=
        BigInt(median.codediveElapsed) * BigInt(floor.numerator);
    });

  return {
    ...reportIdentity,
    status: "scored" as const,
    warmup_blocks: warmupBlocks,
    measured_blocks: measuredBlocks,
    point_estimate: point,
    target_status: target === null ? "unfrozen" : "frozen",
    target_ratio: target?.ratio ?? null,
    scenario_floors: target?.floors ?? null,
    protocol_parity_passed: protocolParityPassed,
    meets_frozen_target: meetsFrozenTarget,
    reference_v1: { ...referenceV1 },
    meets_reference_v1: meetsReference,
    // Older readers use these two fields for the version 1 comparison.
    threshold: referenceV1.threshold,
    meets_point_target: meetsReference,
    interval95: bootstrap(sortedRatios),
    scenarios: scenarios.map((id, index) => ({
      id,
      weight,
      unit: id === "throughput" ? "verified completions/s" : "ns",
      paired_ratio_p50: ratioValue(medians[index]),
      regression: medians[index].primeElapsed < medians[index].codediveElapsed,
      prime: armSummary(paired.map((block) => block.prime[id]), id),
      codedive: armSummary(paired.map((block) => block.codedive[id]), id),
    })),
    raw_input: input,
  };
}
