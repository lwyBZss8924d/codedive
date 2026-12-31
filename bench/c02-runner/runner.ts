import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { accessSync, closeSync, constants, fsyncSync, openSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { ARMS, LIMITS, validatePartialRun, validateRunManifest, type Observation, type RunManifest, type ScoreInput } from "../c02-scorer/score";
import { cohortSha256, manifestSha256, measureThresholds, preflightHeldOut, type HeldOutEvidence } from "../c02-scorer/check";
import protocol from "../c02-scorer/protocol.json";
import { verifyTrajectory } from "./atif";
import { policySha256, sha256, startRelay, type Relay, type RelayConfig } from "./relay";

type Arm = Observation["arm"];
type Slot = Pick<Observation, "stage" | "runId" | "environmentId" | "taskId" | "stratum" | "seed" | "arm">;

interface Phases {
    prepare?: string[];
    verify?: string[];
}
type Command = string[] | (Phases & { run: string[] });
interface Controller extends Phases {
    prepareTimeoutMs?: number;
    verifyTimeoutMs?: number;
    graceMs?: number;
}

export interface RunConfig extends Controller {
    manifest: RunManifest;
    relay: RelayConfig;
    commands: Record<Arm, Command>;
    mockConcurrency?: number;
    resumeJournal?: string;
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

async function supervise(cmd: string[], cwd: string, deadline: number, graceMs: number,
    meter?: ReturnType<Relay["openAttempt"]>) {
    let child;
    try {
        child = Bun.spawn(cmd, {
            cwd, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
            env: { PATH: env.PATH, HOME: cwd, TMPDIR: cwd, OPENAI_BASE_URL: meter?.rootUrl,
                CODEDIVE_CHILD_BASE_URL: meter?.childUrl, CODEDIVE_ATTEMPT_ID: meter?.id },
        });
    } catch (error: any) {
        if (error.code !== "ENOENT" && error.code !== "EACCES") throw error;
        meter?.cutoff();
        return { timeout: false, code: -1, signals: [], cutoffAt: Date.now() };
    }
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>(done => {
        timer = setTimeout(() => done(null), Math.max(0, Math.ceil(deadline - performance.now())));
    });
    const exit = await Promise.race([child.exited, timeout]);
    clearTimeout(timer!);
    const timedOut = meter?.cutoff(exit === null) ?? (exit === null);
    const cutoffAt = Date.now();
    const signals: string[] = [];
    // The leader may exit before a grandchild that ignores TERM.
    if (signalGroup(child.pid, "SIGTERM")) {
        signals.push("SIGTERM");
        const until = performance.now() + graceMs;
        while (performance.now() < until && signalGroup(child.pid, 0)) {
            await Bun.sleep(Math.max(1, Math.min(50, until - performance.now())));
        }
        if (signalGroup(child.pid, "SIGKILL")) signals.push("SIGKILL");
        for (let i = 0; i < 50 && signalGroup(child.pid, 0); i++) await Bun.sleep(10);
        if (signalGroup(child.pid, 0)) {
            const ps = Bun.spawnSync(["ps", "-A", "-o", "pgid=,stat="], { timeout: 1_000 });
            if ((!ps.success || !zombiesOnly(child.pid, ps.stdout.toString())) && signalGroup(child.pid, 0)) {
                throw new Error("attempt process group still alive");
            }
        }
    }
    return { timeout: timedOut, code: await child.exited, signals, cutoffAt };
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

function resolveCommand(cmd: string[]): [string, ...string[]] {
    if (!Array.isArray(cmd) || !cmd[0] || !cmd.every(arg => typeof arg === "string" && !arg.includes("\0"))) {
        throw new Error("invalid arm command");
    }
    const executable = cmd[0].includes("/") ? cmd[0] : Bun.which(cmd[0]);
    if (!executable) throw new Error("missing phase executable");
    const path = realpathSync(executable);
    if (!statSync(path).isFile()) throw new Error("invalid phase executable");
    accessSync(path, constants.X_OK);
    return [path, ...cmd.slice(1)];
}

function executionPlan(command: Command, options: Controller) {
    if (!command || typeof command !== "object") throw new Error("invalid arm command");
    const { run, prepare = options.prepare, verify = options.verify } = Array.isArray(command) ? { run: command } : command;
    if (run === undefined) throw new Error("missing run command");
    const { graceMs = protocol.controller.graceMs, prepareTimeoutMs = protocol.controller.prepareTimeoutMs,
        verifyTimeoutMs = protocol.controller.verifyTimeoutMs } = options;
    if (![graceMs, prepareTimeoutMs, verifyTimeoutMs].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647)
        || !prepareTimeoutMs || !verifyTimeoutMs) throw new Error("invalid phase timeout or grace");
    return { run: resolveCommand(run), prepare: prepare === undefined ? undefined : resolveCommand(prepare),
        verify: verify === undefined ? undefined : resolveCommand(verify), graceMs, prepareTimeoutMs, verifyTimeoutMs };
}

type Plan = ReturnType<typeof executionPlan>;

async function executableDigests(plans: Plan[]) {
    const digests = new Map<string, string>();
    for (const { prepare, run, verify } of plans) for (const cmd of [prepare, run, verify]) {
        if (!cmd || digests.has(cmd[0])) continue;
        const hash = new Bun.CryptoHasher("sha256");
        for await (const chunk of Bun.file(cmd[0]).stream()) hash.update(chunk);
        digests.set(cmd[0], hash.digest("hex"));
    }
    return [...digests];
}

// Shorter deadlines are for exercising the controller in isolation. Matrix runs always use LIMITS.
export async function runAttempt(relay: Relay, slot: Slot, command: Command, timeoutMs: number = LIMITS.timeMs,
    options: Controller = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.timeMs) {
        throw new Error("invalid controller timeout");
    }
    return runPlannedAttempt(relay, slot, executionPlan(command, options), timeoutMs);
}

async function runPlannedAttempt(relay: Relay, slot: Slot, plan: Plan, timeoutMs: number) {
    const cwd = await mkdtemp(join(tmpdir(), "c02-"));
    try {
        const args: Record<string, string> = { ...slot, seed: String(slot.seed) };
        function expand(argv: string[]) {
            return argv.map(arg => arg.replace(/^\{(\w+)\}$/, (token, key) =>
                Object.hasOwn(args, key) ? args[key]! : token));
        }
        async function phase(cmd: string[], limitMs: number) {
            const begin = performance.now();
            const { code, timeout, signals } = await supervise(expand(cmd), cwd, begin + limitMs, plan.graceMs);
            return { code, timeout, signals, timeMs: Math.ceil(performance.now() - begin) };
        }
        const prepare = plan.prepare && await phase(plan.prepare, plan.prepareTimeoutMs);
        const ready = !prepare || (!prepare.timeout && !prepare.signals.length && prepare.code === 0);
        const startedAtMs = Date.now();
        const start = performance.now();
        const deadline = start + timeoutMs;
        const meter = relay.openAttempt(deadline);
        Object.assign(args, { attemptId: meter.id, rootUrl: meter.rootUrl, childUrl: meter.childUrl });
        const control = ready ? await supervise(expand(plan.run), cwd, deadline, plan.graceMs, meter)
            : { timeout: false, code: -1, signals: [], cutoffAt: startedAtMs };
        const workStoppedMs = ready ? Math.ceil(performance.now() - start) : 0;
        const { relay: receipt, violations, refused, providerStoppedByCutoff } = await meter.finish();
        const timeMs = ready ? Math.ceil(performance.now() - start) : 0;
        const calls = receipt.calls;
        const tokens = calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0);
        const costMicros = calls.reduce((sum, c) => sum + c.costMicros, 0);
        let outcome: Observation["outcome"] = control.timeout ? "timeout" : "error";
        let trajectory, declaredOutcome;
        try {
            const [result, bytes] = await Promise.all([
                readExport(join(cwd, "result.json")), readExport(join(cwd, "trajectory.json")),
            ]);
            if (ready && (result || bytes)) {
                const declared = JSON.parse(result?.toString() ?? "null");
                if (!bytes || !declared) throw new Error("incomplete adapter export");
                trajectory = verifyTrajectory(bytes, {
                    contentSha256: declared.trajectorySha256,
                    attemptId: meter.id, startedAtMs, cutoffMs: Math.min(startedAtMs + timeoutMs, control.cutoffAt),
                    requireChild: calls.some(c => c.scope === "child"),
                });
                declaredOutcome = declared.outcome;
            }
        } catch (error) {
            violations.push(error instanceof Error && error.message === "post-cutoff ATIF step"
                ? error.message : "invalid trajectory or adapter result");
        }
        let verify;
        if (trajectory && !violations.length && !control.timeout && control.code === 0 && !control.signals.length && !refused) {
            if (plan.verify) verify = await phase(plan.verify, plan.verifyTimeoutMs);
            if (!verify || (!verify.timeout && !verify.signals.length && [0, 1].includes(verify.code))) {
                if (declaredOutcome === "fail" || verify?.code === 1) outcome = "fail";
                else if ((declaredOutcome === "pass" || (declaredOutcome === undefined && verify?.code === 0)) &&
                    calls.some(c => c.scope === "root" && !c.failed && !c.estimated && c.inputTokens + c.outputTokens > 0)) outcome = "pass";
            }
        }
        if (violations.length) outcome = "error";
        const observation: Observation = { ...slot, outcome, timeMs, tokens, costMicros, relay: receipt };
        if (violations.includes("post-cutoff ATIF step") || violations.includes("provider active at cutoff")) {
            observation.postCutoffWork = true;
        } else if (providerStoppedByCutoff && !calls.some(c => c.estimated) && !violations.length &&
            trajectory && !control.timeout && workStoppedMs <= timeoutMs) {
            observation.postCutoffWork = false;
        }
        // A late pass must remain a time breach even if the only delay was settlement.
        const cleanupOnly = outcome === "timeout" || (outcome !== "pass" && observation.postCutoffWork === false);
        const cleanupLagMs = cleanupOnly ? Math.max(0, timeMs - timeoutMs) : 0;
        const audit = { prepare, verify, refusedCallsAfterCutoff: receipt.refusedCallsAfterCutoff,
            workStoppedMs, finalReceiptMs: timeMs, cleanupLagMs, signals: control.signals, exitCode: control.code,
            cutoff: control.timeout, providerStoppedByCutoff, refused, trajectory, violations };
        return { observation, audit };
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}

type Attempt = Awaited<ReturnType<typeof runAttempt>>;

export async function runMatrix(config: RunConfig, evidence?: HeldOutEvidence, record?: (attempt: Attempt) => void) {
    const { manifest, commands, relay: settings, mockConcurrency = 1, resumeJournal, ...options } = structuredClone(config);
    if (evidence) evidence = structuredClone(evidence);
    validateRunManifest(manifest);
    if (!Number.isSafeInteger(mockConcurrency) || mockConcurrency < 1 || mockConcurrency > 32 ||
        (mockConcurrency > 1 && (settings.keyVariable !== undefined ||
            !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(settings.upstream)))) {
        throw new Error("parallel attempts require a keyless loopback mock");
    }
    if (manifest.relayPolicySha256 !== policySha256(settings.tariff)) throw new Error("relay policy mismatch");
    const plans = ARMS.map(arm => executionPlan(commands[arm], options));
    const { stage, runId, environmentId, tasks } = manifest;
    if (stage === "pilot") {
        const shape = protocol.stages.pilot;
        if (evidence || tasks.length !== shape.harbor + shape.prime_envs ||
            tasks.filter(t => t.stratum === "harbor").length !== shape.harbor ||
            tasks.some(t => t.seeds.length !== shape.seeds_per_task)) throw new Error("invalid pilot cohort or evidence");
    }

    const slots: Slot[] = [];
    // Cohort-seeded rotation balances each arm's position without sharing workspaces.
    const cohort = cohortSha256(manifest);
    let rotation = parseInt(cohort.slice(0, 8), 16);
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
    const receipts: Attempt["audit"][] = [];
    let binding: string | undefined;
    if (resumeJournal !== undefined) {
        if (typeof resumeJournal !== "string" || !resumeJournal.trim()) throw new Error("invalid resume journal path");
        binding = sha256(JSON.stringify(["codedive.resume.v2", manifestSha256(manifest), cohort, plans,
            await executableDigests(plans), settings.upstream, settings.drainMs ?? protocol.controller.drainMs,
            mockConcurrency, evidence?.trustedBudgetApprovalSha256, evidence?.trustedPrimaryRunSha256]));
        const bytes = await readExport(resumeJournal);
        if (bytes?.length) {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            if (!text.endsWith("\n")) throw new Error("incomplete resume journal");
            for (const line of text.slice(0, -1).split("\n")) {
                const { index, observation, audit, digest } = JSON.parse(line);
                const slot = slots[index];
                if (!Number.isSafeInteger(index) || !slot || observations[index] ||
                    digest !== sha256(JSON.stringify([binding, index, observation, audit])) ||
                    Object.entries(slot).some(([key, value]) => observation[key] !== value) ||
                    !Array.isArray(audit.violations) || audit.violations.length || audit.finalReceiptMs !== observation.timeMs ||
                    !Array.isArray(observation.relay?.calls) ||
                    observation.relay.calls.some((call: { failed?: boolean; unknownUsage?: boolean }) => call.failed || call.unknownUsage) ||
                    audit.cutoff !== (observation.outcome === "timeout") ||
                    ((observation.outcome === "pass" || observation.postCutoffWork === false) &&
                        (!audit.providerStoppedByCutoff || !/^[a-f0-9]{64}$/.test(audit.trajectory?.contentSha256)))) {
                    throw new Error("invalid or mismatched resume journal entry");
                }
                observations[index] = observation;
                receipts[index] = audit;
            }
        }
    }
    const restored = observations.filter(Boolean);
    if (stage === "held_out") {
        if (!evidence) throw new Error("held-out evidence required");
        preflightHeldOut(manifest, evidence, restored);
    } else if (restored.length) validatePartialRun({ manifest, observations: restored });
    const input: ScoreInput = { manifest, observations };
    function report() {
        const gate = measureThresholds(input, evidence);
        if (stage === "held_out" && !gate.evidenceBinding) throw new Error("unverified held-out binding");
        return { input, gate, receipts, deadlineReceiptLag: summarizeLag(receipts) };
    }
    if (restored.length === slots.length) return report();
    const relay = startRelay(settings);
    let journal: number | undefined;
    let next = 0;
    try {
        if (resumeJournal) journal = openSync(resumeJournal,
            constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        const workers = await Promise.allSettled(Array.from({ length: mockConcurrency }, async () => {
            try {
                while (next < slots.length) {
                    const index = next++;
                    if (observations[index]) continue;
                    const slot = slots[index]!;
                    const attempt = await runPlannedAttempt(relay, slot, plans[ARMS.indexOf(slot.arm)]!, LIMITS.timeMs);
                    // The current scorer accepts failed HTTP rows only at zero. Preserve the bill and stop here.
                    if (attempt.observation.relay.calls.some(call => call.failed)) {
                        attempt.audit.violations.push("billed HTTP error requires a compatible scoring protocol");
                    }
                    // A terminal violation must block resume instead of becoming a paid retry.
                    if (journal !== undefined) {
                        const digest = sha256(JSON.stringify([binding, index, attempt.observation, attempt.audit]));
                        writeFileSync(journal, JSON.stringify({ index, ...attempt, digest }) + "\n");
                        fsyncSync(journal);
                    }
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
        if (journal !== undefined) closeSync(journal);
    }
    if (relay.violations.size) throw new Error("late relay violation");
    return report();
}
