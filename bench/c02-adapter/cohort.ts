import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ARMS, PROTOCOL, STRATA, validateRunManifest, type ManifestTask, type RunRole, type Stage } from "../c02-scorer/score";
import { normalized, policySha256, sha256, type Tariff } from "../c02-scorer/tariff";
import protocol from "../c02-scorer/protocol.json";
import type { RunConfig } from "../c02-runner/runner";
import { bytes, check, checkImage, checkPrimeBundle, codeDigest, executable, InputError, inside, inspectTask, json, licenseFile,
    type Client, type License, type Pin } from "./pins";

type Stratum = ManifestTask["stratum"];
export interface Roots { primeEnvs: string; primeTasks: string; harbor: string; harborTasks: string }
interface Selection {
    taskId: string;
    stage: Stage;
    datasetSha256: string;
    evaluatorSha256: string;
    imageSha256?: string;
    workdir?: string;
}
interface Frame {
    name: string;
    version: string;
    registrySha256: string;
    license: License;
    tasks: Selection[];
}
export interface Plan {
    upstream: string;
    keyVariable?: string;
    thinking: string;
    prime: Client;
    codedive: Client;
    sandbox: "fixture" | { bwrap: Pin; images: string };
    runs: Record<RunRole, { runId: string; environmentId: string }>;
    seeds: Record<Stage, number[]>;
    approvedLicenses: Record<string, string>;
    development: { taskId: string; datasetSha256?: string }[];
    frames: Record<Stratum, Frame>;
}

export interface Task extends Selection {
    stratum: Stratum;
    dir: string;
    license: License;
    verifyMs: number;
    promptSha256: string;
    image?: string;
    workdir: string;
}
export interface Lock {
    runId: string;
    environmentId: string;
    bun: string;
    stage: Stage;
    seeds: number[];
    codeSha256: string;
    model: Required<Tariff>;
    thinking: string;
    prime: Client;
    codedive: Client;
    bwrap?: Pin;
    tasks: Task[];
}

function id(value: string) {
    check(typeof value === "string" && /^[a-z0-9][a-z0-9._+/@:-]*$/i.test(value), "expected opaque ID");
    return value.toLowerCase();
}

function registry(root: string, frame: Frame) {
    check(typeof frame.name === "string" && frame.name.trim() && typeof frame.version === "string" &&
        frame.version.trim(), "missing dataset version");
    const data = bytes(inside(realpathSync(root), "registry.json"), 256 * 1024 * 1024);
    check(sha256(data) === frame.registrySha256, "registry digest mismatch");
    const sets = json(data).filter((d: Frame) => d.name === frame.name && d.version === frame.version);
    check(sets.length === 1, "dataset version absent or ambiguous");
    const index = new Map<string, string>();
    for (const { name, path } of sets[0].tasks) {
        check(!index.has(name) || index.get(name) === path, "ambiguous registry ID");
        index.set(name, path);
    }
    return index;
}

async function scan(plan: Plan, roots: Roots) {
    check(Array.isArray(plan.development), "development exclusions required");
    const excluded = new Set(plan.development.map(t => id(t.taskId)));
    const datasets = new Set<string>();
    for (const row of plan.development) if (row.datasetSha256 !== undefined) {
        check(/^[0-9a-f]{64}$/.test(row.datasetSha256), "invalid development digest");
        datasets.add(row.datasetSha256);
    }
    const tasks = new Map<string, Task>();
    const images = new Set<string>();
    for (const stratum of STRATA) {
        const frame = plan.frames[stratum];
        const prime = stratum === "prime_envs";
        const root = realpathSync(prime ? roots.primeTasks : roots.harborTasks);
        const index = registry(prime ? roots.primeEnvs : roots.harbor, frame);
        const license = licenseFile(root, frame.license, plan.approvedLicenses);
        for (const row of frame.tasks) {
            const { taskId, stage, datasetSha256, evaluatorSha256, imageSha256, workdir = "/app" } = row;
            const key = id(taskId);
            check(!excluded.has(key), "development overlap");
            check(stage === "pilot" || stage === "held_out", "invalid stage");
            const prev = tasks.get(key);
            if (prev) {
                check(prev.stage === stage, "pilot and held-out overlap");
                check(prev.taskId === taskId && prev.stratum === stratum && prev.datasetSha256 === datasetSha256 &&
                    prev.evaluatorSha256 === evaluatorSha256 && prev.imageSha256 === imageSha256 &&
                    prev.workdir === workdir, "conflicting duplicate ID");
                continue;
            }
            check(index.has(taskId), "task outside pinned registry");
            const dir = inside(root, index.get(taskId)!);
            const actual = await inspectTask(dir);
            check(actual.datasetSha256 === datasetSha256 && actual.evaluatorSha256 === evaluatorSha256,
                "dataset or evaluator digest mismatch");
            check(!datasets.has(datasetSha256), "dataset overlap");
            datasets.add(datasetSha256);
            check(actual.license == null || actual.license === license.id, "task license mismatch");
            let image;
            if (plan.sandbox !== "fixture") {
                check(imageSha256 && /^[a-f0-9]{64}$/.test(imageSha256), "missing image pin");
                image = inside(realpathSync(plan.sandbox.images), imageSha256);
                if (!images.has(image)) {
                    await checkImage(image, imageSha256);
                    images.add(image);
                }
                check(/^\/(app|workspace|work|repo)(\/[a-z0-9_-]+)*$/i.test(workdir), "invalid workdir");
                inside(image, workdir.slice(1));
            }
            tasks.set(key, { taskId, stage, stratum, dir, license, datasetSha256, evaluatorSha256,
                imageSha256, image, workdir, promptSha256: actual.promptSha256, verifyMs: actual.verifyMs });
        }
    }
    return [...tasks.values()].sort((a, b) => a.taskId < b.taskId ? -1 : 1);
}

function relay(plan: Plan, tariff: Tariff) {
    const { upstream, keyVariable } = plan;
    const url = new URL(upstream);
    check(upstream === url.origin || upstream === url.origin + "/", "expected upstream origin");
    if (plan.sandbox === "fixture" || url.protocol === "http:") {
        check(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/?$/.test(upstream) && keyVariable === undefined,
            "fixtures require a keyless IPv4 loopback mock");
    } else {
        check(url.protocol === "https:" && typeof keyVariable === "string" && /^[A-Z_][A-Z0-9_]*$/.test(keyVariable),
            "expected HTTPS and a key variable name");
    }
    return { upstream, keyVariable, tariff: normalized(tariff) };
}

async function client(c: Client): Promise<Client> {
    check(typeof c.version === "string" && /^\d+\.\d+\.\d+[\w.+-]*$/.test(c.version), "invalid client version");
    return { ...await executable(c), version: c.version };
}

export async function compile(plan: Plan, tariff: Tariff, roots: Roots, output: string) {
    const settings = relay(plan, tariff);
    const relayPolicySha256 = policySha256(settings.tariff);
    check(plan.prime.version === "0.10.10", "wrong Prime release");
    check(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(plan.thinking),
        "invalid reasoning effort");
    const prime = await client(plan.prime), codedive = await client(plan.codedive);
    const bwrap = plan.sandbox === "fixture" ? undefined : await executable(plan.sandbox.bwrap);
    if (bwrap) {
        prime.bundleSha256 = plan.prime.bundleSha256;
        await checkPrimeBundle(prime);
    }
    const all = await scan(plan, roots);
    const files = new Map<string, string>();
    const configs = {} as Record<RunRole, RunConfig>;
    const runIds = new Set<string>(), environments = new Set<string>();
    const codeSha256 = codeDigest();
    for (const role of ["diagnostic", "primary", "replay"] as const) {
        const stage = role === "diagnostic" ? "pilot" : "held_out";
        const shape = protocol.stages[stage];
        const { runId, environmentId } = plan.runs[role];
        check(!runIds.has(id(runId)) && !environments.has(id(environmentId)), "reused run or environment");
        runIds.add(id(runId));
        environments.add(id(environmentId));
        const tasks = all.filter(t => t.stage === stage);
        const seeds = plan.seeds[stage];
        check(Array.isArray(seeds) && seeds.length === shape.seeds_per_task &&
            STRATA.every(s => tasks.filter(t => t.stratum === s).length === shape[s]), "wrong stage shape");
        const lock: Lock = { runId, environmentId, bun: Bun.version, stage, seeds, codeSha256, model: settings.tariff,
            thinking: plan.thinking, prime, codedive, bwrap, tasks };
        const data = JSON.stringify({ ...lock, protocolPins: protocol.pins, upstream: settings.upstream,
            registries: STRATA.map(s => plan.frames[s].registrySha256) }) + "\n";
        const digest = sha256(data);
        const manifest = validateRunManifest({ protocol: PROTOCOL, stage, runRole: role, runId,
            environmentId: environmentId + "-" + digest, relayPolicySha256,
            tasks: tasks.map(({ taskId, stratum }) => ({ taskId, stratum, seeds })) });
        // Only argv[0] resolves before the runner switches to its per-attempt cwd.
        const lockName = role + ".lock.json";
        const argv = (phase: string) => ["bun", join(import.meta.dir, "cli.ts"), phase,
            resolve(output, lockName), digest, "{stage}", "{runId}", "{environmentId}", "{stratum}",
            "{taskId}", "{seed}", "{arm}"];
        const commands = Object.fromEntries(ARMS.map(arm => [arm,
            { prepare: argv("prepare"), run: argv("run"), verify: argv("verify") }])) as RunConfig["commands"];
        configs[role] = { manifest, relay: settings, commands };
        files.set(lockName, data);
        files.set(role + ".manifest.json", JSON.stringify(manifest) + "\n");
        files.set(role + ".json", JSON.stringify(configs[role]) + "\n");
    }
    mkdirSync(output, { mode: 0o700 });
    for (const [name, content] of files) writeFileSync(join(output, name), content, { flag: "wx", mode: 0o600 });
    return configs;
}

if (import.meta.main) {
    try {
        const names = ["plan", "tariff", "out", "prime-envs", "prime-tasks", "harbor", "harbor-tasks"];
        const { values } = parseArgs({ options: Object.fromEntries(names.map(n => [n, { type: "string" }])) });
        const arg = (n: string) => {
            const v = values[n] ?? process.env["C02_" + n.toUpperCase().replaceAll("-", "_")];
            check(typeof v === "string" && v.length, "missing input");
            return v;
        };
        await compile(json(bytes(arg("plan"))), json(bytes(arg("tariff"))), {
            primeEnvs: arg("prime-envs"), primeTasks: arg("prime-tasks"),
            harbor: arg("harbor"), harborTasks: arg("harbor-tasks"),
        }, arg("out"));
    } catch (error) {
        console.error("Cohort refused.", error instanceof InputError ? error.message :
            "Check installation roots, plan, pins, tariff and new output directory.");
        process.exitCode = 2;
    }
}
