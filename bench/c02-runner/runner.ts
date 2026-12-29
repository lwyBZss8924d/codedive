import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { env } from "node:process";
import { ARMS, LIMITS, validateRunManifest, type Observation, type RunManifest, type ScoreInput } from "../c02-scorer/score";
import { cohortSha256, measureThresholds, preflightHeldOut, type HeldOutEvidence } from "../c02-scorer/check";
import protocol from "../c02-scorer/protocol.json";
import { verifyTrajectory } from "./atif";
import { policySha256, startRelay, type Relay, type RelayConfig } from "./relay";

type Arm = Observation["arm"];
type Slot = Pick<Observation, "stage" | "runId" | "environmentId" | "taskId" | "stratum" | "seed" | "arm">;

export interface RunConfig {
    manifest: RunManifest;
    relay: RelayConfig;
    commands: Record<Arm, string[]>;
    mockConcurrency?: number;
}

function signalGroup(pid: number, signal: 0 | "SIGTERM" | "SIGKILL") {
    try {
        process.kill(-pid, signal);
        return true;
    } catch (error: any) {
        if (error.code === "ESRCH") return false;
        // A denied existence probe cannot establish that the group is gone.
        if (signal === 0 && error.code === "EPERM") return true;
        throw error;
    }
}

// PID 1 may leave dead grandchildren in the group until it reaps them.
export function zombiesOnly(pgid: number, snapshot: string) {
    let found = false;
    for (const line of snapshot.trim().split("\n")) {
        const [group, state] = line.trim().split(/\s+/);
        if (Number(group) !== pgid) continue;
        if (!state?.startsWith("Z")) return false;
        found = true;
    }
    return found;
}

async function supervise(cmd: string[], cwd: string, meter: ReturnType<Relay["openAttempt"]>, deadline: number) {
    let child;
    try {
        child = Bun.spawn(cmd, {
            cwd, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
            env: { PATH: env.PATH, HOME: cwd, TMPDIR: cwd, OPENAI_BASE_URL: meter.rootUrl,
                CODEDIVE_CHILD_BASE_URL: meter.childUrl, CODEDIVE_ATTEMPT_ID: meter.id },
        });
    } catch (error: any) {
        if (error.code !== "ENOENT" && error.code !== "EACCES") throw error;
        meter.cutoff();
        return { timeout: false, code: -1, signals: [], cutoffAt: Date.now() };
    }
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>(done => {
        timer = setTimeout(() => done(null), Math.max(0, Math.ceil(deadline - performance.now())));
    });
    const exit = await Promise.race([child.exited, timeout]);
    clearTimeout(timer!);
    meter.cutoff();
    const cutoffAt = Date.now();
    const signals: string[] = [];
    // The leader may exit before a grandchild that ignores TERM.
    if (signalGroup(child.pid, "SIGTERM")) {
        signals.push("SIGTERM");
        await Bun.sleep(100);
        if (signalGroup(child.pid, "SIGKILL")) signals.push("SIGKILL");
        for (let i = 0; i < 50 && signalGroup(child.pid, 0); i++) await Bun.sleep(10);
        if (signalGroup(child.pid, 0)) {
            const ps = Bun.spawnSync(["ps", "-A", "-o", "pgid=,stat="], { timeout: 1_000 });
            if ((!ps.success || !zombiesOnly(child.pid, ps.stdout.toString())) && signalGroup(child.pid, 0)) {
                throw new Error("attempt process group still alive");
            }
        }
    }
    return { timeout: exit === null, code: await child.exited, signals, cutoffAt };
}

export function summarizeLag(receipts: readonly { cleanupLagMs: number }[]) {
    const late = receipts.filter(r => r.cleanupLagMs > 0);
    return { count: late.length, maxMs: Math.max(0, ...late.map(r => r.cleanupLagMs)) };
}

async function readExport(path: string) {
    const file = await lstat(path).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
    });
    if (!file) return null;
    if (!file.isFile() || file.size > 64 * 1024 * 1024) throw new Error("invalid adapter export");
    return readFile(path);
}

// Shorter deadlines are for exercising the controller in isolation. Matrix runs always use LIMITS.
export async function runAttempt(relay: Relay, slot: Slot, command: string[], timeoutMs: number = LIMITS.timeMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.timeMs) {
        throw new Error("invalid controller timeout");
    }
    const cwd = await mkdtemp(join(tmpdir(), "c02-"));
    try {
        const startedAtMs = Date.now();
        const start = performance.now();
        const deadline = start + timeoutMs;
        const meter = relay.openAttempt(deadline);
        const args: Record<string, string> = {
            ...slot, seed: String(slot.seed), attemptId: meter.id, rootUrl: meter.rootUrl, childUrl: meter.childUrl,
        };
        const cmd = command.map(arg => arg.replace(/^\{(\w+)\}$/, (token, key) =>
            Object.hasOwn(args, key) ? args[key]! : token));
        if (cmd[0]!.startsWith(".")) cmd[0] = resolve(cmd[0]!);
        const control = await supervise(cmd, cwd, meter, deadline);
        const workStoppedMs = Math.ceil(performance.now() - start);
        const { relay: receipt, violations, refused, providerStoppedByCutoff } = await meter.finish();
        const timeMs = Math.ceil(performance.now() - start);
        const calls = receipt.calls;
        const tokens = calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0);
        const costMicros = calls.reduce((sum, c) => sum + c.costMicros, 0);
        let outcome: Observation["outcome"] = control.timeout ? "timeout" : "error";
        let trajectory;
        try {
            const [result, bytes] = await Promise.all([
                readExport(join(cwd, "result.json")), readExport(join(cwd, "trajectory.json")),
            ]);
            if (result || bytes) {
                const declared = JSON.parse(result?.toString() ?? "null");
                if (!bytes || !declared) throw new Error("incomplete adapter export");
                trajectory = verifyTrajectory(bytes, {
                    contentSha256: declared.trajectorySha256,
                    attemptId: meter.id, startedAtMs, cutoffMs: Math.min(startedAtMs + timeoutMs, control.cutoffAt),
                    requireChild: calls.some(c => c.scope === "child"),
                });
                if (!control.timeout && control.code === 0 && !control.signals.length && !refused) {
                    if (declared.outcome === "fail") outcome = "fail";
                    if (declared.outcome === "pass" && calls.some(c =>
                        c.scope === "root" && c.inputTokens + c.outputTokens > 0)) outcome = "pass";
                }
            }
        } catch (error) {
            violations.push(error instanceof Error && error.message === "post-cutoff ATIF step"
                ? error.message : "invalid trajectory or adapter result");
        }
        if (violations.length) outcome = "error";
        const observation: Observation = { ...slot, outcome, timeMs, tokens, costMicros, relay: receipt };
        if (violations.includes("post-cutoff relay call") || violations.includes("post-cutoff ATIF step") ||
            violations.includes("provider active at cutoff")) {
            observation.postCutoffWork = true;
        } else if (providerStoppedByCutoff && !violations.length && trajectory && !control.timeout && workStoppedMs <= timeoutMs) {
            observation.postCutoffWork = false;
        }
        // A late pass must remain a time breach even if the only delay was settlement.
        const cleanupOnly = outcome === "timeout" || (outcome !== "pass" && observation.postCutoffWork === false);
        const cleanupLagMs = cleanupOnly ? Math.max(0, timeMs - timeoutMs) : 0;
        const audit = { workStoppedMs, finalReceiptMs: timeMs, cleanupLagMs, signals: control.signals, exitCode: control.code,
            cutoff: control.timeout, providerStoppedByCutoff, refused, trajectory, violations };
        return { observation, audit };
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}

export async function runMatrix(config: RunConfig, evidence?: HeldOutEvidence,
    record?: (attempt: Awaited<ReturnType<typeof runAttempt>>) => void) {
    const { manifest, commands, relay: settings, mockConcurrency = 1 } = structuredClone(config);
    validateRunManifest(manifest);
    if (!Number.isSafeInteger(mockConcurrency) || mockConcurrency < 1 || mockConcurrency > 32 ||
        (mockConcurrency > 1 && (settings.keyVariable !== undefined ||
            !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(settings.upstream)))) {
        throw new Error("parallel attempts require a keyless loopback mock");
    }
    if (manifest.relayPolicySha256 !== policySha256(settings.tariff)) throw new Error("relay policy mismatch");
    for (const arm of ARMS) {
        const cmd = commands[arm];
        if (!Array.isArray(cmd) || !cmd[0] || !cmd.every(arg => typeof arg === "string" && !arg.includes("\0"))) {
            throw new Error("invalid arm command");
        }
    }
    const { stage, runId, environmentId, tasks } = manifest;
    if (stage === "held_out") {
        if (!evidence) throw new Error("held-out evidence required");
        evidence = structuredClone(evidence);
        preflightHeldOut(manifest, evidence);
    } else {
        const shape = protocol.stages.pilot;
        if (evidence || tasks.length !== shape.harbor + shape.prime_envs ||
            tasks.filter(t => t.stratum === "harbor").length !== shape.harbor ||
            tasks.some(t => t.seeds.length !== shape.seeds_per_task)) throw new Error("invalid pilot cohort or evidence");
    }

    const slots: Slot[] = [];
    // Cohort-seeded rotation balances each arm's position without sharing workspaces.
    let rotation = parseInt(cohortSha256(manifest).slice(0, 8), 16);
    for (const { taskId, stratum, seeds } of tasks) {
        for (const seed of seeds) {
            for (let i = 0; i < ARMS.length; i++) {
                const arm = ARMS[(rotation + i) % ARMS.length]!;
                slots.push({ stage, runId, environmentId, taskId, stratum, seed, arm });
            }
            rotation++;
        }
    }
    const observations: Observation[] = [];
    const receipts: Awaited<ReturnType<typeof runAttempt>>["audit"][] = [];
    const relay = startRelay(settings);
    let next = 0;
    try {
        const workers = await Promise.allSettled(Array.from({ length: mockConcurrency }, async () => {
            try {
                while (next < slots.length) {
                    const index = next++;
                    const slot = slots[index]!;
                    const attempt = await runAttempt(relay, slot, commands[slot.arm]);
                    record?.(structuredClone(attempt));
                    if (attempt.audit.violations.length) throw new Error(attempt.audit.violations.join(", "));
                    observations[index] = attempt.observation;
                    receipts[index] = attempt.audit;
                }
            } catch (error) {
                next = slots.length;
                throw error;
            }
        }));
        for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
    } finally {
        await relay.stop();
    }
    if (relay.violations.size) throw new Error("late relay violation");
    const input: ScoreInput = { manifest, observations };
    const gate = measureThresholds(input, evidence);
    if (stage === "held_out" && !gate.evidenceBinding) throw new Error("unverified held-out binding");
    return { input, gate, receipts, deadlineReceiptLag: summarizeLag(receipts) };
}
