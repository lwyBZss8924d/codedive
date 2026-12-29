// Check staged evidence bindings and numerical conditions offline. The caller
// supplies the trusted approval digest from a separately authenticated decision.
import {
    ARMS, LIMITS, scoreEvaluation, validateRunManifest,
    type Observation, type RunManifest, type ScoreInput,
} from "./score";
import protocol from "./protocol.json";

const APPROVAL_SCHEMA = "codedive.harness-budget-approval.v2";
type EvidenceBytes = string | Uint8Array;

export interface HeldOutEvidence {
    pilotRun: EvidenceBytes;
    budgetApproval: EvidenceBytes;
    trustedBudgetApprovalSha256: string;
}

function sha256(bytes: EvidenceBytes): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const object = value as Record<string, unknown>;
        return `{${Object.keys(object).sort().map(key =>
            `${JSON.stringify(key)}:${canonicalJson(object[key])}`,
        ).join(",")}}`;
    }
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("nonfinite manifest number");
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error("manifest must contain JSON values");
    return json;
}

export function manifestSha256(manifest: RunManifest): string {
    return sha256(canonicalJson(manifest));
}

export function cohortSha256(manifest: RunManifest): string {
    const tasks = manifest.tasks.map(task => ({
        taskId: task.taskId, stratum: task.stratum, seeds: [...task.seeds].sort((a, b) => a - b),
    }));
    tasks.sort((a, b) => a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
    return sha256(canonicalJson(tasks));
}

function digest(value: unknown, field: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
        throw new Error(`${field} must be a lowercase SHA-256 digest`);
    }
    return value;
}

function object(value: unknown, field: string): Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${field} must be a JSON object`);
    }
    return value as Record<string, unknown>;
}

function readEvidence(bytes: EvidenceBytes, field: string): unknown {
    try {
        const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return JSON.parse(text);
    } catch {
        throw new Error(`${field} is not valid UTF-8 JSON`);
    }
}

function hasStageShape(manifest: RunManifest): boolean {
    const shape = protocol.stages[manifest.stage];
    const prime = manifest.tasks.filter(task => task.stratum === "prime_envs").length;
    const attempts = manifest.tasks.reduce((sum, task) => sum + ARMS.length * task.seeds.length, 0);
    return prime === shape.prime_envs &&
        manifest.tasks.length - prime === shape.harbor &&
        attempts === shape.attempts_per_run &&
        manifest.tasks.every(task => task.seeds.length === shape.seeds_per_task);
}

function verifyHeldOutEvidence(
    manifest: RunManifest, evidence: HeldOutEvidence, observations: readonly Observation[] = [],
) {
    const approvalSha256 = sha256(evidence.budgetApproval);
    if (approvalSha256 !== digest(evidence.trustedBudgetApprovalSha256, "trusted budget digest")) {
        throw new Error("budget approval bytes differ from the trusted digest");
    }
    const approval = object(readEvidence(evidence.budgetApproval, "budget approval"), "budget approval");
    if (approval.schema !== APPROVAL_SCHEMA || approval.stage !== "held_out" || approval.status !== "approved") {
        throw new Error("an approved v2 held-out budget receipt is required");
    }
    if (digest(approval.relayPolicySha256, "approval relay policy digest") !== manifest.relayPolicySha256) {
        throw new Error("budget approval names a different relay policy");
    }

    const manifestHashes = object(approval.heldOutManifestSha256, "approved held-out manifest digests");
    const primary = digest(manifestHashes.primary, "approved primary manifest digest");
    const replay = digest(manifestHashes.replay, "approved replay manifest digest");
    const currentManifestSha256 = manifestSha256(manifest);
    const approvedManifest = manifest.runRole === "primary" ? primary : replay;
    if (primary === replay || currentManifestSha256 !== approvedManifest) {
        throw new Error("budget approval must bind distinct primary and replay manifests and match this run role");
    }
    const heldOutCohortSha256 = cohortSha256(manifest);
    if (digest(approval.heldOutCohortSha256, "approved held-out cohort digest") !== heldOutCohortSha256) {
        throw new Error("run does not match the shared primary and replay task/seed cohort");
    }
    const requiredBudgetMicros = protocol.stages.held_out.attempts_per_run *
        protocol.stages.held_out.independent_runs * LIMITS.costMicros;
    if (typeof approval.approvedMaxCostMicros !== "number" ||
        !Number.isSafeInteger(approval.approvedMaxCostMicros) || approval.approvedMaxCostMicros < requiredBudgetMicros) {
        throw new Error("approved budget does not cover the primary and replay worst-case model cost");
    }

    const pilotSha256 = sha256(evidence.pilotRun);
    if (pilotSha256 !== digest(approval.pilotRunSha256, "approved pilot run digest")) {
        throw new Error("pilot run bytes differ from the budget approval");
    }
    const rawPilot = readEvidence(evidence.pilotRun, "pilot run");
    const pilot = scoreEvaluation(rawPilot);
    const pilotRun = rawPilot as ScoreInput;
    if (pilot.stage !== "pilot" || !hasStageShape(pilotRun.manifest) || !pilot.guards.budgetCompliant) {
        throw new Error("pilot evidence must be a complete, budget-compliant diagnostic-stage run");
    }
    if (pilot.runId === manifest.runId) throw new Error("pilot and held-out run IDs must differ");
    if (pilot.relayPolicySha256 !== manifest.relayPolicySha256) {
        throw new Error("pilot and held-out relay policy digests must match");
    }

    const pilotTasks = new Set(pilotRun.manifest.tasks.map(task => task.taskId));
    if (manifest.tasks.some(task => pilotTasks.has(task.taskId))) {
        throw new Error("pilot and held-out task IDs must be disjoint");
    }
    const pilotCalls = new Set(pilotRun.observations.flatMap(row => row.relay.calls.map(call => call.callId)));
    if (observations.some(row => row.relay.calls.some(call => pilotCalls.has(call.callId)))) {
        throw new Error("pilot and held-out runs cannot reuse relay call IDs");
    }
    return {
        approvalSha256, pilotSha256, manifestSha256: currentManifestSha256, heldOutCohortSha256,
        requiredBudgetMicros, approvedMaxCostMicros: approval.approvedMaxCostMicros,
    };
}

export function preflightHeldOut(input: unknown, evidence: HeldOutEvidence) {
    const manifest = validateRunManifest(input);
    if (manifest.stage !== "held_out" || !hasStageShape(manifest)) {
        throw new Error("preflight requires the v2 held-out manifest and exact cohort shape");
    }
    return {
        stage: manifest.stage,
        runRole: manifest.runRole,
        evidenceBindingsValid: true,
        evidenceBinding: verifyHeldOutEvidence(manifest, evidence),
        runAuthority: false,
        independentAcceptance: "UNVERIFIED",
    };
}

export function measureThresholds(input: unknown, evidence?: HeldOutEvidence) {
    const report = scoreEvaluation(input);
    const run = input as ScoreInput; // The scorer validates the run before the gate uses it.
    const { guards, point, bootstrap } = report;
    const rules = protocol.requirements;
    const failures: string[] = [];
    if (!hasStageShape(run.manifest)) failures.push("cohort size or seed count mismatch for stage");
    if (!guards.budgetCompliant) failures.push("budget exceeded");

    let evidenceBinding: ReturnType<typeof verifyHeldOutEvidence> | null = null;
    if (report.stage === "pilot") {
        if (evidence !== undefined) failures.push("held-out approval evidence cannot be used for a pilot");
    } else {
        if (evidence === undefined) {
            failures.push("held-out run requires a completed pilot and externally pinned budget approval");
        } else {
            try {
                evidenceBinding = verifyHeldOutEvidence(run.manifest, evidence, run.observations);
            } catch (error) {
                failures.push(error instanceof Error ? error.message : "unusable held-out evidence");
            }
        }
        if (report.arms.prime.passes < rules.minimum_prime_passes) failures.push("insufficient Prime passes");

        const ratio = point.ratios.onVsPrime;
        const lower = bootstrap.ratios.onVsPrime.lowerBound;
        if (ratio === null || !Number.isFinite(ratio) || ratio < rules.point_min) {
            failures.push("primary point estimate absent or below target");
        }
        if (lower === null || !Number.isFinite(lower) || lower < rules.one_sided_lower_min) {
            failures.push("primary confidence bound absent or below target");
        }
        for (const [name, delta] of Object.entries(point.passRateDifferences)) {
            if (delta < rules.observed_minimum) failures.push(name + " observed decline");
        }
        for (const [name, delta] of Object.entries(bootstrap.passRateDifferenceLowerBounds)) {
            if (!(delta > rules.lower_bound_strictly_greater_than)) failures.push(name + " confidence margin");
        }
    }
    return {
        stage: report.stage,
        pilotComplete: report.stage === "pilot" && failures.length === 0,
        numericConditionsMet: report.stage === "held_out" && failures.length === 0,
        evidenceBinding,
        failures,
        independentAcceptance: "UNVERIFIED",
        report,
    };
}

async function evidenceFiles(
    pilotPath: string, approvalPath: string, trustedBudgetApprovalSha256: string,
): Promise<HeldOutEvidence> {
    return {
        pilotRun: new Uint8Array(await Bun.file(pilotPath).arrayBuffer()),
        budgetApproval: new Uint8Array(await Bun.file(approvalPath).arrayBuffer()),
        trustedBudgetApprovalSha256,
    };
}

if (import.meta.main) {
    const usage = "Usage: bun bench/c02-scorer/check.ts run.json [pilot.json approved-budget.json trusted-approval-sha256]\n" +
        "       bun bench/c02-scorer/check.ts --preflight manifest.json pilot.json approved-budget.json trusted-approval-sha256";
    try {
        const args = process.argv.slice(2);
        if (args[0] === "--preflight") {
            const [, manifestPath, pilotPath, approvalPath, trustedDigest] = args;
            if (args.length !== 5 || !manifestPath || !pilotPath || !approvalPath || !trustedDigest) throw new Error(usage);
            const evidence = await evidenceFiles(pilotPath, approvalPath, trustedDigest);
            const result = preflightHeldOut(await Bun.file(manifestPath).json(), evidence);
            console.log(JSON.stringify(result, null, 2));
        } else {
            const [runPath, pilotPath, approvalPath, trustedDigest] = args;
            const evidence = pilotPath && approvalPath && trustedDigest ?
                await evidenceFiles(pilotPath, approvalPath, trustedDigest) : undefined;
            if (!runPath || (args.length !== 1 && (args.length !== 4 || evidence === undefined))) throw new Error(usage);
            const result = measureThresholds(await Bun.file(runPath).json(), evidence);
            console.log(JSON.stringify(result, null, 2));
            if (!result.numericConditionsMet) process.exitCode = 1;
        }
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Invalid input");
        process.exitCode = 2;
    }
}
