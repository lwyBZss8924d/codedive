import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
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
  trial_parent?: string;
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
      [client.ready, client.switchReady, client.paint, client.prompt, client.roster, client.path, client.jobCommand, client.jobProcess]
        .some(s => s !== undefined && !s?.trim()) ||
      (client.clear !== undefined && typeof client.clear !== "string") ||
      !!client.jobCommand !== !!client.jobProcess)
    throw new Error("invalid client command or markers");
  const [executable, ...command] = client.command;
  const binary = Bun.which(executable, { PATH: client.path });
  if (!binary) throw new Error("missing executable");
  return { ...client, command: [binary, ...command], sha256: sha(readFileSync(binary)) };
}

// Every re-read must still match the complete byte sequence pinned by the protocol.
let pinnedBundle: Buffer | undefined;
function verifiedBundle(path: string) {
  try {
    const data = readFileSync(path);
    if (pinnedBundle) return data.equals(pinnedBundle) ? pinnedBundle : null;
    if (data.length === catalog.bundled_bytes && sha(data) === catalog.bundled_sha256) {
      pinnedBundle = data;
      return data;
    }
  } catch {}
  return null;
}

export function freezeCatalog(path: string) {
  const fetchedAt = Date.now();
  const bundle = verifiedBundle(path);
  if (!bundle) return null;
  const payload = JSON.parse(bundle.toString());
  const bytes = Buffer.from(JSON.stringify({ url: catalog.url, scope: catalog.scope, fetchedAt, payload }));
  return { fetchedAt, bytes, expected: sha(bytes) };
}

// Saved chats contain the absolute working directory. Allocate an identical
// pathname for both arms without rewriting the frozen session corpus.
// Never take ownership of an existing trial, even after a failed run.
function allocateTrial(parent?: string) {
  if (parent === undefined) return mkdtempSync(join(tmpdir(), "c01-"));
  if (typeof parent !== "string" || !parent.startsWith("/") || realpathSync(parent) !== parent)
    throw new Error("expected an absolute, canonical trial parent");
  const info = lstatSync(parent);
  if (!info.isDirectory() || info.uid !== process.geteuid?.() || (info.mode & 0o777) !== 0o700)
    throw new Error("expected a private trial parent owned by the current user");
  const root = join(parent, "trial");
  mkdirSync(root, { mode: 0o700 });
  return root;
}

export async function runTrial(
  config: Pick<Config, "fixtures" | "bundle" | "seed" | "trial_parent">,
  arm: Arm, client: Client, scenario: Scenario, origin: number, timeout: number,
  snapshot = freezeCatalog(config.bundle), previousAge = 0,
) {
  const owned = new Map<string, { dev: bigint; ino: bigint }>();
  const row: Record<string, unknown> & { scenario: Scenario; catalog_age_ms_at_end?: number } =
    { scenario, catalog_cache_hit: false };
  const issues: string[] = [];
  try {
    const bundle = verifiedBundle(config.bundle);
    if (arm === "prime") row.bundled_catalog_present = !!bundle;
    row.catalog_sha256 = bundle ? catalog.bundled_sha256 : readDigest(config.bundle);
    if (!bundle || !snapshot) {
      issues.push("missing or changed bundle");
    } else {
      const root = allocateTrial(config.trial_parent);
      owned.set(root, lstatSync(root, { bigint: true }));
      const state = join(root, "agent");
      const cache = join(state, "models", "provider-model-catalog.v1.json");
      const proof = join(state, "catalog-use.json");
      cpSync(join(config.fixtures, "project"), join(root, "project"), { recursive: true });
      cpSync(join(config.fixtures, arm), state, { recursive: true });
      if (lstatSync(proof, { throwIfNoEntry: false })) throw new Error("preexisting proof");
      const { fetchedAt, bytes, expected } = snapshot;
      mkdirSync(join(state, "models"), { recursive: true });
      writeFileSync(cache, bytes, { flag: "wx" });
      const before = lstatSync(cache, { bigint: true });
      row.snapshot_sha256 = readDigest(cache);
      row.catalog_fetched_at_ms = fetchedAt;
      const startAge = Date.now() - fetchedAt;
      row.catalog_age_ms_at_start = startAge;
      if (row.snapshot_sha256 !== expected || !fresh(startAge) || startAge < previousAge) {
        issues.push("invalid initial cache");
      } else {
        // sockaddr_un includes a terminating NUL. Keep the saved project path intact.
        let socket = join(root, "d");
        if (Buffer.byteLength(socket) >= (process.platform === "darwin" ? 104 : 108)) {
          const short = mkdtempSync("/tmp/c01-socket-");
          owned.set(short, lstatSync(short, { bigint: true }));
          socket = join(short, "d");
        }
        const { issues: failures, ...metrics } = await drive(client, root, scenario, config.seed, origin, timeout, socket);
        Object.assign(row, metrics);
        issues.push(...failures);
      }
      const age = Date.now() - fetchedAt;
      row.catalog_age_ms_at_end = age;
      if (!fresh(age) || age < startAge) issues.push("invalid cache age");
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
    issues.push(owned.size ? "trial setup or verification failed" : "temporary directory allocation failed");
  } finally {
    for (const [root, owner] of owned) {
      try {
        const current = lstatSync(root, { bigint: true, throwIfNoEntry: false });
        if (current) {
          if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino)
            throw new Error("trial directory changed");
          rmSync(root, { recursive: true, force: true });
        }
      } catch {
        issues.push("temporary directory cleanup failed");
      }
    }
  }
  return { ...row, status: issues.includes("timeout") ? "timeout" : issues.length ? "fail" : "pass", issues };
}

export function fresh(age: unknown) {
  return typeof age === "number" && Number.isSafeInteger(age) && age >= 0 && age < catalog.max_age_ms_exclusive;
}

type ArmResult = {
  arm: Arm;
  environment_id: string;
  fixture_sha256: string;
  trials: Awaited<ReturnType<typeof runTrial>>[];
};

export async function runBenchmark(config: Config, onStart?: (observations: unknown) => void) {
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
  const results: { block: number; phase: string; arms: ArmResult[] }[] = [];
  const observations = { schema: inputSchema, manifest, blocks: results };
  onStart?.(observations);
  let lastFetchedAt = 0;
  let stopReason = "";
  for (let block = 1; block <= warmup_blocks + blocks; block++) {
    const snapshot = stopReason ? null : freezeCatalog(config.bundle);
    if (snapshot) {
      if (snapshot.fetchedAt < lastFetchedAt) stopReason = "block catalog timestamp decreased";
      lastFetchedAt = snapshot.fetchedAt;
    }
    const warmup = block <= warmup_blocks;
    const order: Arm[] = block % 2 === 0 ? ["prime", "codedive"] : ["codedive", "prime"];
    const arms: ArmResult[] = [];
    results.push({ block, phase: warmup ? "warmup" : "measured", arms });
    for (const arm of order) {
      const trials: ArmResult["trials"] = [];
      arms.push({ arm, environment_id, fixture_sha256, trials });
      let lastAge = 0;
      for (const scenario of scenarios) {
        if (stopReason) {
          trials.push({ scenario, status: "not_run", issues: [stopReason] });
          continue;
        }
        const row = await runTrial(config, arm, clients[arm], scenario, origin, deadline, snapshot, lastAge);
        trials.push(row);
        lastAge = Math.max(lastAge, row.catalog_age_ms_at_end ?? 0);
        stopReason = row.issues.find(issue => issue === "temporary directory allocation failed" ||
          issue === "process cleanup failed" || issue === "temporary directory cleanup failed") ?? "";
      }
    }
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
  return observations;
}
