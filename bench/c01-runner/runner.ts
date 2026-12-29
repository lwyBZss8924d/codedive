import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import protocol from "../c01-scorer/protocol.json";
import { inputSchema, primeReference, scenarios } from "../c01-scorer/score";
import { drive, type Client, type Scenario } from "./pty";

const { catalog, profile, pty } = protocol.reference;
const { blocks, warmup_blocks, deadline_per_scenario_seconds } = protocol.protocol;
const deadline = deadline_per_scenario_seconds * 1000;
type Arm = "prime" | "codedive";
export type Config = {
  environment_id: string;
  codedive_source_sha: string;
  prime_release_sha256: string;
  functional_parity_passed: boolean;
  seed: number;
  fixtures: string;
  bundle: string;
  prime: Client;
  codedive: Client;
};

function sha(data: string | Buffer) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

function digest(path: string): string {
  const stat = lstatSync(path);
  if (stat.isFile()) return sha(readFileSync(path));
  if (!stat.isDirectory()) throw new Error("expected fixture files or directories");
  return sha(JSON.stringify(readdirSync(path).sort().map(name => [name, digest(join(path, name))])));
}

function readDigest(path: string) {
  try {
    return lstatSync(path).isFile() ? sha(readFileSync(path)) : null;
  } catch {
    return null;
  }
}

function version(client: Client) {
  if (!Array.isArray(client.command) || !client.command.length ||
      !client.command.every(arg => typeof arg === "string") ||
      [client.ready, client.paint, client.prompt, client.roster].some(s => s !== undefined && !s?.trim()))
    throw new Error("invalid client command or markers");
  const [executable, ...command] = client.command;
  const binary = Bun.which(executable);
  if (!binary) throw new Error("missing executable");
  return { ...client, command: [binary, ...command], sha256: sha(readFileSync(binary)) };
}

function verifiedBundle(path: string) {
  try {
    const data = readFileSync(path);
    if (data.length === catalog.bundled_bytes && sha(data) === catalog.bundled_sha256) return data;
  } catch {}
  return null;
}

function freezeCatalog(path: string) {
  const fetchedAt = Date.now();
  const bundle = verifiedBundle(path);
  if (!bundle) return null;
  const payload = JSON.parse(bundle.toString());
  const bytes = Buffer.from(JSON.stringify({ url: catalog.url, scope: catalog.scope, fetchedAt, payload }));
  return { fetchedAt, bytes, expected: sha(bytes) };
}

export async function runTrial(
  config: Config, arm: Arm, client: Client, scenario: Scenario, origin: number, timeout: number,
  snapshot = freezeCatalog(config.bundle),
) {
  const ageMs = () => Math.floor((Bun.nanoseconds() - origin) / 1e6);
  const root = mkdtempSync(join(tmpdir(), "c01-"));
  const state = join(root, "agent");
  const cache = join(state, "models", "provider-model-catalog.v1.json");
  const proof = join(state, "catalog-use.json");
  const row: Record<string, unknown> = { scenario, catalog_cache_hit: false };
  const issues: string[] = [];
  try {
    cpSync(join(config.fixtures, "project"), join(root, "project"), { recursive: true });
    cpSync(join(config.fixtures, arm), state, { recursive: true });
    if (lstatSync(proof, { throwIfNoEntry: false })) throw new Error("preexisting proof");
    const bundle = verifiedBundle(config.bundle);
    if (arm === "prime") row.bundled_catalog_present = !!bundle;
    row.catalog_sha256 = bundle ? catalog.bundled_sha256 : readDigest(config.bundle);
    if (!bundle || !snapshot) {
      issues.push("missing or changed bundle");
    } else {
      const { fetchedAt, bytes, expected } = snapshot;
      mkdirSync(join(state, "models"), { recursive: true });
      writeFileSync(cache, bytes, { flag: "wx" });
      const before = lstatSync(cache, { bigint: true });
      row.snapshot_sha256 = readDigest(cache);
      row.catalog_fetched_at_ms = fetchedAt;
      row.catalog_age_ms_at_start = ageMs();
      if (row.snapshot_sha256 !== expected || !fresh(row.catalog_age_ms_at_start)) {
        issues.push("invalid initial cache");
      } else {
        const { issues: failures, ...metrics } = await drive(client, root, scenario, config.seed, origin, timeout);
        Object.assign(row, metrics);
        issues.push(...failures);
      }
      const age = ageMs();
      row.catalog_age_ms_at_end = age;
      if (!fresh(age) || age < Number(row.catalog_age_ms_at_start)) issues.push("invalid cache age");
      const after = lstatSync(cache, { bigint: true, throwIfNoEntry: false });
      row.snapshot_end_sha256 = readDigest(cache);
      const changed = !after || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
        row.snapshot_end_sha256 !== expected;
      let use;
      try {
        if (lstatSync(proof).isFile()) use = JSON.parse(readFileSync(proof, "utf8"));
      } catch {}
      row.catalog_cache_hit = use?.cache_hit === true && use.snapshot_sha256 === expected;
      row.catalog_refresh_or_fallback = changed || (typeof use?.refresh_or_fallback === "boolean" ? use.refresh_or_fallback : null);
      if (changed || !row.catalog_cache_hit || use?.refresh_or_fallback !== false)
        issues.push("cache changed, missed or unverified");
      if (!verifiedBundle(config.bundle)) {
        if (arm === "prime") row.bundled_catalog_present = false;
        issues.push("bundle changed");
      }
    }
  } catch {
    issues.push("trial setup or verification failed");
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      issues.push("temporary directory cleanup failed");
    }
  }
  return { ...row, status: issues.includes("timeout") ? "timeout" : issues.length ? "fail" : "pass", issues };
}

export function fresh(age: unknown) {
  return typeof age === "number" && Number.isSafeInteger(age) && age >= 0 && age < catalog.max_age_ms_exclusive;
}

export async function runBenchmark(config: Config) {
  const { environment_id } = config;
  if (!Number.isSafeInteger(config.seed) || config.seed < 0 || !environment_id.trim() ||
      typeof config.functional_parity_passed !== "boolean" ||
      !/^[0-9a-f]{40}$/.test(config.codedive_source_sha) ||
      config.prime_release_sha256 !== primeReference.releaseSha256)
    throw new Error("invalid run manifest");
  const clients = { prime: version(config.prime), codedive: version(config.codedive) };
  const fixture_sha256 = digest(config.fixtures);
  if (!lstatSync(join(config.fixtures, "project", "src")).isDirectory()) throw new Error("missing path fixture");
  const manifest = {
    environment_id, fixture_sha256,
    prime_source_sha: primeReference.sourceSha, prime_release_sha256: config.prime_release_sha256,
    prime_binary_sha256: clients.prime.sha256, codedive_source_sha: config.codedive_source_sha,
    codedive_build_sha256: clients.codedive.sha256, functional_parity_passed: config.functional_parity_passed,
    profile, pty, catalog, seed: config.seed, harness: "c01-runner/0.1", deadline_ns: deadline * 1e6,
    harness_sha256: sha(["runner.ts", "pty.ts", "cli.ts"].map(file => digest(join(import.meta.dir, file))).join("")),
    platform: process.platform, architecture: process.arch, model_access: "offline",
  };
  const origin = Bun.nanoseconds();
  const snapshot = freezeCatalog(config.bundle);
  const results = [];
  for (let block = 1; block <= warmup_blocks + blocks; block++) {
    const warmup = block <= warmup_blocks;
    const order: Arm[] = block % 2 === 0 ? ["prime", "codedive"] : ["codedive", "prime"];
    const arms = [];
    for (const arm of order) {
      const trials = [];
      for (const scenario of scenarios) {
        trials.push(await runTrial(config, arm, clients[arm], scenario, origin, deadline, snapshot));
      }
      arms.push({ arm, environment_id, fixture_sha256, trials });
    }
    results.push({ block, phase: warmup ? "warmup" : "measured", arms });
  }
  let stable = false;
  try {
    stable = digest(config.fixtures) === fixture_sha256 &&
      version(config.prime).sha256 === clients.prime.sha256 && version(config.codedive).sha256 === clients.codedive.sha256;
  } catch {
    // Keep the observations even if an input disappeared during execution.
  }
  if (!stable) {
    manifest.functional_parity_passed = false;
    const last = results.at(-1)!.arms.at(-1)!.trials.at(-1)!;
    last.issues.push("fixture or executable drift");
    if (last.status === "pass") last.status = "fail";
  }
  return { schema: inputSchema, manifest, blocks: results };
}
