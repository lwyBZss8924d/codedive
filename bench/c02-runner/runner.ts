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
}

function signalGroup(pid: number, signal: 0 | "SIGTERM" | "SIGKILL") {
    try {
        process.kill(-pid, signal);
        return true;
    } catch (error: any) {
        if (error.code === "ESRCH") return false;
        throw error;
    }
}

async function supervise(cmd: string[], cwd: string, meter: ReturnType<Relay["openAttempt"]>, deadline: number) {
    const child = Bun.spawn(cmd, {
        cwd, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
        env: { PATH: env.PATH, HOME: cwd, TMPDIR: cwd, OPENAI_BASE_URL: meter.rootUrl,
            CODEDIVE_CHILD_BASE_URL: meter.childUrl, CODEDIVE_ATTEMPT_ID: meter.id },
    });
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
    }
    const code = await child.exited;
    for (let i = 0; i < 50 && signalGroup(child.pid, 0); i++) await Bun.sleep(10);
    if (signalGroup(child.pid, 0)) throw new Error("attempt process group still alive");
    return { timeout: exit === null, code, signals, cutoffAt };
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
        const control = await supervise(cmd, cwd, meter, deadline).catch(error => {
            if (error.code !== "ENOENT" && error.code !== "EACCES") throw error;
            return { timeout: false, code: -1, signals: [], cutoffAt: Date.now() };
        });
        const workStoppedMs = Math.ceil(performance.now() - start);
        const { relay: receipt, violations, refused } = await meter.finish();
        const timeMs = Math.ceil(performance.now() - start);
        const calls = receipt.calls;
        const tokens = calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0);
        const costMicros = calls.reduce((sum, c) => sum + c.costMicros, 0);
        let outcome: Observation["outcome"] = control.timeout ? "timeout" : "error";
        let trajectory;
        try {
            const result = await readExport(join(cwd, "result.json"));
            const bytes = await readExport(join(cwd, "trajectory.json"));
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
        if (violations.includes("post-cutoff relay call") || violations.includes("post-cutoff ATIF step")) {
            observation.postCutoffWork = true;
        } else if (!violations.length && trajectory && !control.timeout && workStoppedMs <= timeoutMs) {
            observation.postCutoffWork = false;
        }
        // A late pass must remain a time breach even if the only delay was settlement.
        const cleanupOnly = outcome === "timeout" || (outcome !== "pass" && observation.postCutoffWork === false);
        const cleanupLagMs = cleanupOnly ? Math.max(0, timeMs - timeoutMs) : 0;
        const audit = { workStoppedMs, finalReceiptMs: timeMs, cleanupLagMs, signals: control.signals, exitCode: control.code,
            cutoff: control.timeout, refused, trajectory, violations };
        return { observation, audit };
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}

export async function runMatrix(config: RunConfig, evidence?: HeldOutEvidence,
    record?: (attempt: Awaited<ReturnType<typeof runAttempt>>) => void) {
    const { manifest, commands, relay: settings } = structuredClone(config);
    validateRunManifest(manifest);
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

    const observations: Observation[] = [];
    const receipts = [];
    const relay = startRelay(settings);
    try {
        // Cohort-seeded rotation balances each arm's position without sharing workspaces.
        let rotation = parseInt(cohortSha256(manifest).slice(0, 8), 16);
        for (const { taskId, stratum, seeds } of tasks) {
            for (const seed of seeds) {
                for (let i = 0; i < ARMS.length; i++) {
                    const arm = ARMS[(rotation + i) % ARMS.length]!;
                    const slot = { stage, runId, environmentId, taskId, stratum, seed, arm };
                    const attempt = await runAttempt(relay, slot, commands[arm]);
                    record?.(structuredClone(attempt));
                    if (attempt.audit.violations.length) throw new Error(attempt.audit.violations.join(", "));
                    observations.push(attempt.observation);
                    receipts.push(attempt.audit);
                }
                rotation++;
            }
        }
    } finally {
        await relay.stop();
    }
    if (relay.violations.size) throw new Error("late relay violation");
    const input: ScoreInput = { manifest, observations };
    const gate = measureThresholds(input, evidence);
    if (stage === "held_out" && !gate.evidenceBinding) throw new Error("unverified held-out binding");
    return { input, gate, receipts, deadlineReceiptLag: summarizeLag(receipts) };
}
