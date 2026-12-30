import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../c02-runner/relay";
import { runAttempt, type RunConfig } from "../c02-runner/runner";
import { cohortSha256, manifestSha256 } from "../c02-scorer/check";
import { ARMS, scoreEvaluation, type Observation } from "../c02-scorer/score";
import { sha256 } from "../c02-scorer/tariff";
import { compile, type Plan, type Roots } from "./cohort";
import { inspectTask, treeDigest } from "./pins";
import { reward } from "./adapter";
import { relayEndpoints } from "./trace";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "adapter-")));
const roots: Roots = { primeEnvs: join(tmp, "prime-envs"), primeTasks: join(tmp, "prime-tasks"),
    harbor: join(tmp, "harbor"), harborTasks: join(tmp, "harbor-tasks") };
const tariff = { model: "fixture", maxInputTokens: 12000, maxOutputTokens: 50,
    inputMicrosPerMillion: 2_000_000, cachedMicrosPerMillion: 500_000, outputMicrosPerMillion: 3_000_000 };
const requests: any[] = [];
const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
        const body = await request.json() as any;
        requests.push({ body, url: new URL(request.url).pathname, auth: request.headers.has("authorization") });
        const usage = { prompt_tokens: 5, completion_tokens: 3 };
        if (!body.stream) return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }], usage });
        const chunks = [{ choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
            { choices: [], usage }];
        return new Response(chunks.map(c => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } });
    },
});

function binary(prime: boolean) {
    const path = join(tmp, prime ? "prime-agent" : "codedive");
    const version = prime ? "0.10.10" : "0.2.0-test";
    const source = `#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
const env = process.env, args = process.argv.slice(2);
const prime = ${prime};
if (args[0] === "--version") {
    assert(!env.OPENAI_BASE_URL && !env.CODEDIVE_CHILD_BASE_URL && !env.CODEDIVE_ATTEMPT_ID);
    console.log("${version}");
    process.exit(0);
}
const prompt = await Bun.stdin.text();
assert.equal(await Bun.file("input").text(), prompt);
assert(!args.includes(prompt) && !existsSync("answer") && !existsSync("tests") && !existsSync("solution"));
assert(!env.OPENAI_API_KEY && !env.C02_PRIVATE_SENTINEL && env.HOME !== process.cwd());
assert(args.includes("--offline") && args.includes("--no-session") && args.includes("--print"));
assert.equal(args[args.indexOf("--thinking") + 1], "medium");
const root = env.OPENAI_BASE_URL, child = env.CODEDIVE_CHILD_BASE_URL;
assert(root.endsWith("/" + env.CODEDIVE_ATTEMPT_ID + "/root/v1") && child === root.replace("/root/", "/child/"));
const high = args.includes("--subagent-effort"), on = args.includes("--ultra-swarm");
if (prime) {
    const p = (await Bun.file(env.PRIME_AGENT_CODING_AGENT_DIR + "/models.json").json()).providers.c02;
    assert.equal(p.baseUrl, root);
    assert(p.models[0].compat.sendSessionAffinityHeaders && args.includes("--provider") && !on);
    assert(env.PRIME_AGENT_KERNEL_PYTHON.endsWith("/kernel-venv/bin/python") && env.UV_OFFLINE === "1");
    if (high) assert.equal(args[args.indexOf("--subagent-effort") + 1], "high");
} else {
    assert(!high && args[args.indexOf("--base-url") + 1] === root);
    assert.equal(env.ULTRA_SWARM_CODE_MODE, on ? "1" : undefined);
}
const arm = prime ? (high ? "prime_high" : "prime") : (on ? "on" : "off");
if (prompt.startsWith("hang")) await Bun.sleep(30000);
if (prompt.startsWith("crash")) process.exit(1);
const send = async (sub) => {
    const base = sub && !prime ? child : root;
    const body = {model: args[args.indexOf("--model") + 1], stream: prime, messages: [{role:"user",content:prompt}],
        metadata: {arm, sub, id:env.CODEDIVE_ATTEMPT_ID, cwd:process.cwd(), seed:env.C02_SEED}};
    const headers = prime ? {"x-session-affinity":sub ? "child-1" : "root"} : {};
    const response = await fetch(base + "/chat/completions", {method:"POST", headers, body:JSON.stringify(body)});
    assert(response.ok && (await response.text()).includes("ok"));
};
await send(false);
if (high || on) await send(true);
writeFileSync("answer", prompt, {flag:"wx"});
console.log("ok");
`;
    writeFileSync(path, source, { mode: 0o700 });
    return { path, sha256: sha256(source), version };
}

const licenseText = "Synthetic test license";
const license = { id: "MIT", path: "LICENSE", sha256: sha256(licenseText) };
const plan: Plan = {
    upstream: upstream.url.origin, thinking: "medium", prime: binary(true), codedive: binary(false),
    sandbox: "fixture", approvedLicenses: { MIT: license.sha256 }, development: [{ taskId: "excluded" }],
    seeds: { pilot: [11], held_out: [0, 1, 2, 3, 4] },
    frames: {} as Plan["frames"],
    runs: {
        diagnostic: { runId: "p", environmentId: "one" }, primary: { runId: "h", environmentId: "two" },
        replay: { runId: "r", environmentId: "three" },
    },
};
const output = join(tmp, "out");
let config: RunConfig;
const verifier = `set -e
test -z "$OPENAI_BASE_URL$CODEDIVE_CHILD_BASE_URL$CODEDIVE_ATTEMPT_ID$C02_PRIVATE_SENTINEL"
test -f "$TEST_DIR/test.sh"
test "$C02_SEED" = 11
cmp -s input answer
grep -q '"message":"ok"' ../trajectory.json
grep -q '"responseSha256":' ../trajectory.json
case "$(cat input)" in
    slow*) sleep 30 ;;
    fail*) echo 0 > "$VERIFIER_LOGS_DIR/reward.txt"; exit 1 ;;
    broken*) exit 2 ;;
    harbor*) echo 1 > "$VERIFIER_LOGS_DIR/reward.txt" ;;
    *) echo '{"reward":1}' > "$VERIFIER_LOGS_DIR/reward.json" ;;
esac
`;

beforeAll(async () => {
    for (const root of Object.values(roots)) mkdirSync(root);
    for (const stratum of ["harbor", "prime_envs"] as const) {
        const root = stratum === "harbor" ? roots.harborTasks : roots.primeTasks;
        const registry = stratum === "harbor" ? roots.harbor : roots.primeEnvs;
        writeFileSync(join(root, "LICENSE"), licenseText);
        const entries = [];
        const frame: Plan["frames"]["harbor"] = { name: "test", version: "1", registrySha256: "", license, tasks: [] };
        for (let i = 0; i < 73; i++) {
            const taskId = stratum + "-" + String(i).padStart(2, "0");
            const path = "datasets/test/" + taskId;
            entries.push({ name: taskId, path });
            const dir = join(root, path);
            mkdirSync(join(dir, "environment/workspace"), { recursive: true });
            mkdirSync(join(dir, "tests"));
            const prompt = (stratum === "harbor" && ["fail", "broken", "crash", "", "", "slow", "hang"][i - 1] || stratum) +
                " synthetic input " + i;
            writeFileSync(join(dir, "task.toml"), '[metadata]\nlicense = "MIT"\n');
            writeFileSync(join(dir, "instruction.md"), prompt);
            writeFileSync(join(dir, "environment/workspace/input"), prompt);
            writeFileSync(join(dir, "tests/test.sh"), verifier);
            const { datasetSha256, evaluatorSha256 } = await inspectTask(dir);
            frame.tasks.push({ taskId, stage: i < 6 ? "pilot" : "held_out", datasetSha256, evaluatorSha256 });
        }
        const data = JSON.stringify([{ name: "test", version: "1", tasks: entries }]);
        writeFileSync(join(registry, "registry.json"), data);
        frame.registrySha256 = sha256(data);
        plan.frames[stratum] = frame;
    }
    config = (await compile(plan, tariff, roots, output)).diagnostic;
}, 20000);

afterAll(async () => {
    await upstream.stop(true);
    rmSync(tmp, { recursive: true, force: true });
});

type Arm = Observation["arm"];
async function attempt(arm: Arm, taskId: string, options: { verifyTimeoutMs?: number; runMs?: number } = {}, cfg = config) {
    const relay = startRelay(cfg.relay);
    const { runId, stage, environmentId, tasks } = cfg.manifest;
    const task = tasks.find(t => t.taskId === taskId)!;
    try {
        return await runAttempt(relay, { runId, stage, environmentId, taskId, stratum: task.stratum, seed: 11, arm },
            cfg.commands[arm], options.runMs, { verifyTimeoutMs: options.verifyTimeoutMs, graceMs: 50 });
    } finally {
        await relay.stop();
    }
}

test("both registries run all arms with billed roots, separate children, fresh workspaces and verified ATIF", async () => {
    for (const task of ["harbor-00", "prime_envs-00"]) {
        for (const arm of ARMS) {
            const start = requests.length;
            const { observation, audit } = await attempt(arm, task);
            expect(audit.prepare?.code).toBe(0);
            expect(audit.exitCode).toBe(0);
            expect(audit.violations).toEqual([]);
            expect(audit.verify?.code).toBe(0);
            expect(observation.outcome).toBe("pass");
            const calls: ("root" | "child")[] = arm === "prime_high" || arm === "on" ? ["root", "child"] : ["root"];
            expect(audit.trajectory?.trajectories).toBe(calls.length);
            expect(observation.relay.calls.map(c => c.scope)).toEqual(calls);
            expect(observation.tokens).toBe(8 * calls.length);
            expect(requests.slice(start).map(r => r.body.metadata.arm)).toEqual(calls.map(() => arm));
        }
    }
}, 20000);

test("the compiler CLI and runner CLI deliver a full scorer-compatible pilot and disjoint frozen replay", async () => {
    const copy = structuredClone(plan);
    copy.frames.harbor.tasks.unshift(copy.frames.harbor.tasks[0]!);
    const dir = join(tmp, "cli");
    writeFileSync(join(tmp, "plan.json"), JSON.stringify(copy));
    writeFileSync(join(tmp, "tariff.json"), JSON.stringify(tariff));
    const build = Bun.spawnSync([process.execPath, join(import.meta.dir, "cohort.ts"),
        "--plan", join(tmp, "plan.json"), "--tariff", join(tmp, "tariff.json"), "--out", dir,
        "--prime-envs", roots.primeEnvs, "--prime-tasks", roots.primeTasks, "--harbor", roots.harbor],
        { env: { PATH: process.env.PATH, C02_HARBOR_TASKS: roots.harborTasks } });
    expect(build.exitCode).toBe(0);
    const cli = join(import.meta.dir, "../c02-runner/cli.ts");
    const policy = Bun.spawnSync([process.execPath, cli, "--policy", join(tmp, "tariff.json")]);
    const read = (name: string) => JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
    const pilot = read("diagnostic"), primary = read("primary.manifest"), replay = read("replay.manifest");
    expect(pilot.manifest).toEqual(config.manifest);
    expect(pilot.manifest).toEqual(read("diagnostic.manifest"));
    expect(pilot.manifest.relayPolicySha256).toBe(policy.stdout.toString().trim());
    expect(cohortSha256(primary)).toBe(cohortSha256(replay));
    expect(manifestSha256(primary)).not.toBe(manifestSha256(replay));
    expect(primary.tasks).toHaveLength(134);
    expect(primary.tasks.reduce((sum: number, t: any) => sum + t.seeds.length * 4, 0)).toBe(2680);
    const combined = [...primary.tasks, ...pilot.manifest.tasks];
    expect(new Set(combined.map(t => t.taskId)).size).toBe(146);
    const start = requests.length;
    const run = Bun.spawn([process.execPath, cli, join(dir, "diagnostic.json")], {
        env: { PATH: process.env.PATH, C02_PRIVATE_SENTINEL: "synthetic-private" },
        stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(code).toBe(0);
    expect(out + err).not.toMatch(/synthetic input|synthetic-private|\/work\b|models\.json/);
    const input = JSON.parse(out);
    const score = scoreEvaluation(input);
    expect(score.attempts).toBe(48);
    expect(score.guards.budgetCompliant).toBeTrue();
    for (const arm of ARMS) {
        expect(score.arms[arm].observedOutcomes).toEqual({ pass: 9, fail: 1, error: 2, timeout: 0 });
    }
    const audits = err.trim().split("\n").map(line => JSON.parse(line));
    expect(audits.pop().gate.pilotComplete).toBeTrue();
    expect(audits.filter(a => a.audit.verify?.code === 1)).toHaveLength(4);
    expect(audits.filter(a => a.audit.verify?.code === 2)).toHaveLength(4);
    expect(audits.filter(a => a.audit.exitCode !== 0 && !a.audit.verify)).toHaveLength(4);
    const calls = requests.slice(start);
    expect(calls).toHaveLength(66);
    expect(calls.every(r => r.url === "/v1/chat/completions" && !r.auth && r.body.seed === 11 &&
        r.body.metadata.seed === "11" && (r.body.metadata.sub || r.body.reasoning_effort === "medium"))).toBeTrue();
    const rootCalls = calls.filter(c => !c.body.metadata.sub).map(c => c.body.metadata);
    expect(new Set(rootCalls.map(r => r.id)).size).toBe(44);
    expect(new Set(rootCalls.map(r => r.cwd)).size).toBe(44);
    expect(rootCalls.every(r => !existsSync(r.cwd))).toBeTrue();
}, 60000);

test("verification timeout is an error, agent cutoff is a timeout and neither is retried", async () => {
    const copy = structuredClone(plan);
    for (const i of [1, 2, 6, 7]) copy.frames.harbor.tasks[i]!.stage = i < 6 ? "held_out" : "pilot";
    const cfg = (await compile(copy, tariff, roots, join(tmp, "timeouts"))).diagnostic;
    const start = requests.length;
    const grade = await attempt("off", "harbor-06", { verifyTimeoutMs: 400 }, cfg);
    expect(grade.observation.outcome).toBe("error");
    expect(grade.audit.verify?.timeout).toBeTrue();
    expect(grade.observation.relay.calls).toHaveLength(1);
    const run = await attempt("on", "harbor-07", { runMs: 450 }, cfg);
    expect(run.observation.outcome).toBe("timeout");
    expect(run.audit.cutoff).toBeTrue();
    expect(run.audit.verify).toBeUndefined();
    expect(requests.length - start).toBe(1);
}, 10000);

test("conflicting IDs, aliases, development, license, digest, budget and stage drift fail before output", async () => {
    async function reject(change: (copy: Plan) => void, reason: string) {
        const copy = structuredClone(plan);
        change(copy);
        const path = join(tmp, "refused");
        await expect(compile(copy, tariff, roots, path)).rejects.toThrow(reason);
        expect(existsSync(path)).toBeFalse();
    }
    await reject(p => { p.frames.harbor.tasks[6]!.taskId = "harbor-00"; }, "pilot and held-out");
    await reject(p => { p.frames.harbor.tasks[1]!.taskId = "harbor-00"; }, "conflicting duplicate");
    await reject(p => { p.development.push({ taskId: "PRIME_ENVS-01" }); }, "development overlap");
    await reject(p => { p.development[0]!.datasetSha256 = p.frames.prime_envs.tasks[0]!.datasetSha256; }, "dataset overlap");
    await reject(p => { p.frames.prime_envs.tasks[0]!.datasetSha256 = "0".repeat(64); }, "dataset or evaluator");
    await reject(p => { p.frames.harbor.tasks[1]!.evaluatorSha256 = "1".repeat(64); }, "dataset or evaluator");
    await reject(p => { p.frames.prime_envs.registrySha256 = "invalid"; }, "registry digest");
    await reject(p => { p.approvedLicenses = {}; }, "unapproved license");
    await reject(p => { p.frames.harbor.license.sha256 = "2".repeat(64); p.approvedLicenses.MIT = "2".repeat(64); },
        "unapproved license");
    await reject(p => { p.frames.harbor.tasks.pop(); }, "wrong stage shape");
    await reject(p => { p.seeds.held_out[2] = 1; }, "repeats a seed");
    await reject(p => { p.runs.replay.environmentId = "two"; }, "reused run");
    await reject(p => { p.prime.version = "0.10.11"; }, "wrong Prime");
    await reject(p => { p.codedive.sha256 = "invalid"; }, "executable digest");
    await reject(p => { p.keyVariable = "VARIABLE"; }, "keyless");
    await reject(p => { p.upstream = "https://example.invalid"; }, "keyless");
    await reject(p => { p.upstream += "?query"; }, "upstream origin");
}, 20000);

test("installation changes and tampered command pins stop setup before any call", async () => {
    const start = requests.length;
    const testPath = join(roots.harborTasks, "datasets/test/harbor-00/tests/test.sh");
    writeFileSync(testPath, "exit 0");
    try {
        const { audit, observation } = await attempt("prime", "harbor-00");
        expect(audit.prepare?.code).toBe(2);
        expect(observation.outcome).toBe("error");
        expect(observation.tokens).toBe(0);
    } finally {
        writeFileSync(testPath, verifier);
    }
    const copy = structuredClone(config);
    const phases = copy.commands.off as { prepare: string[]; run: string[] };
    phases.prepare[4] = "0".repeat(64);
    expect((await attempt("off", "harbor-00", {}, copy)).audit.prepare?.code).toBe(2);
    expect(requests).toHaveLength(start);
});

test("no alternate origin, scope, missing session binding, or redirect in relay inputs", () => {
    const root = "http://127.0.0.1:4444/attempt/slot/root/v1";
    const pair = { OPENAI_BASE_URL: root, CODEDIVE_CHILD_BASE_URL: root.replace("/root/", "/child/"), CODEDIVE_ATTEMPT_ID: "slot" };
    expect(relayEndpoints(pair).id).toBe("slot");
    for (const change of [{ CODEDIVE_CHILD_BASE_URL: root }, { CODEDIVE_ATTEMPT_ID: "other" },
        { OPENAI_BASE_URL: "https://example.invalid" }, { OPENAI_BASE_URL: root + "?redirect" },
        { CODEDIVE_CHILD_BASE_URL: pair.CODEDIVE_CHILD_BASE_URL.replace("4444", "5555") }]) {
        expect(() => relayEndpoints({ ...pair, ...change })).toThrow();
    }
});

test("grader does not accept stale text, nonfinite or ambiguous JSON, linked rewards, or linked inputs", async () => {
    const dir = join(tmp, "rewards");
    mkdirSync(dir);
    writeFileSync(join(dir, "reward.txt"), "1");
    const file = join(dir, "reward.json");
    for (const bad of ['{}', '{"reward":true}', '{"reward":1,"reward":0}', '{"reward":1,"other":1e999}']) {
        writeFileSync(file, bad);
        expect(() => reward(dir)).toThrow();
    }
    writeFileSync(file, '{"reward":0.999}');
    expect(reward(dir)).toBe(1);
    rmSync(file);
    symlinkSync("reward.txt", file);
    expect(() => reward(dir)).toThrow();
    const task = join(roots.harborTasks, "datasets/test/harbor-00");
    const link = join(task, "environment/workspace/escape");
    symlinkSync(join(task, "tests"), link);
    try {
        await expect(inspectTask(task)).rejects.toThrow("unsupported tree entry");
    } finally {
        rmSync(link);
    }
});

test("pinned sandbox plan checks the image and bundle and cannot fall back to host execution", async () => {
    const copy = structuredClone(plan);
    const images = join(tmp, "images"), release = join(tmp, "release");
    mkdirSync(join(release, "kernel-venv/bin"), { recursive: true });
    writeFileSync(join(release, "kernel-venv/bin/python"), "fixture");
    copy.prime.path = join(release, "prime-agent");
    writeFileSync(copy.prime.path, readFileSync(plan.prime.path), { mode: 0o700 });
    copy.prime.bundleSha256 = await treeDigest(release, true);
    const staging = join(tmp, "image");
    for (const name of ["app", "tmp", "dev", "proc", "logs", "tests", "c02"]) {
        mkdirSync(join(staging, name), { recursive: true });
    }
    const pin = await treeDigest(staging, true);
    mkdirSync(images);
    renameSync(staging, join(images, pin));
    for (const frame of Object.values(copy.frames)) for (const row of frame.tasks) row.imageSha256 = pin;
    // A launcher double only checks the command contract and refuses the actual run.
    const path = join(tmp, "decline");
    const script = `#!/bin/sh
set -e
test "$1" = --unshare-all
test "$2" = --die-with-parent
case "$*" in
    *"/c02/client/prime-agent --version") echo 0.10.10 ;;
    *) exit 2 ;;
esac
`;
    writeFileSync(path, script, { mode: 0o700 });
    copy.sandbox = { images, bwrap: { path, sha256: sha256(script) } };
    const cfg = (await compile(copy, tariff, roots, join(tmp, "sandbox"))).diagnostic;
    const start = requests.length;
    const result = await attempt("prime", "prime_envs-00", {}, cfg);
    expect(result.audit.prepare?.code).toBe(0);
    expect(result.audit.exitCode).toBe(2);
    expect(result.observation.outcome).toBe("error");
    writeFileSync(join(images, pin, "app/input"), "changed");
    expect((await attempt("off", "harbor-00", {}, cfg)).audit.prepare?.code).toBe(2);
    writeFileSync(join(release, "kernel-venv/bin/python"), "changed");
    await expect(compile(copy, tariff, roots, join(tmp, "drift"))).rejects.toThrow("Prime installation");
    expect(requests.length).toBe(start);
});
