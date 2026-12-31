// Offline scoring only. The manifest and observations are supplied by the caller.
import protocol from "./protocol.json";
import { LIMITS, normalized, policySha256 as tariffDigest, price, reservation, type Tariff } from "./tariff";
export { LIMITS } from "./tariff";

export const PROTOCOL = "codedive.harness-metric.v2";
export const STAGES = ["pilot", "held_out"] as const;
const RUN_ROLES = ["diagnostic", "primary", "replay"] as const;
const CALL_SCOPES = ["root", "child"] as const;
export const ARMS = ["prime", "off", "on", "prime_high"] as const;
export const STRATA = ["prime_envs", "harbor"] as const;
const OUTCOMES = ["pass", "fail", "timeout", "error"] as const;
const BOOTSTRAP = { draws: 10_000, seed: 12_345, lowerPercentile: 0.05 } as const;

type Arm = typeof ARMS[number];
export type Stage = typeof STAGES[number];
export type RunRole = typeof RUN_ROLES[number];
type Stratum = typeof STRATA[number];
type Outcome = typeof OUTCOMES[number];
type ArmMap<T> = Record<Arm, T>;

export interface ManifestTask {
    taskId: string;
    stratum: Stratum;
    seeds: readonly number[];
}

export interface RelayCall {
    callId: string;
    scope: typeof CALL_SCOPES[number];
    /** Includes the cached subset. Count this field once, even for a repeated prompt. */
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens?: number;
    /** Provider-reported subset outside the frozen cache-write tariff. */
    ttl_12h_tokens?: number;
    failed?: boolean;
    httpStatus?: number;
    unknownUsage?: true;
    estimated?: boolean;
    reservation?: { requestBytes: number; outputLimit: number; tariff: Tariff };
    /** Includes any billed reasoning subset. */
    outputTokens: number;
    costMicros: number;
}

export interface Observation {
    stage: Stage;
    runId: string;
    taskId: string;
    stratum: Stratum;
    seed: number;
    arm: Arm;
    environmentId: string;
    outcome: Outcome;
    timeMs: number;
    postCutoffWork?: boolean;
    tokens: number;
    costMicros: number;
    relay: {
        policySha256: string;
        enforcedCostCapMicros: number;
        capacityRefusals?: number;
        refusedCallsAfterCutoff?: number;
        calls: readonly RelayCall[];
    };
}

export interface RunManifest {
    protocol: typeof PROTOCOL;
    stage: Stage;
    runRole: RunRole;
    runId: string;
    environmentId: string;
    relayPolicySha256: string;
    tasks: readonly ManifestTask[];
}

export interface ScoreInput {
    manifest: RunManifest;
    observations: readonly Observation[];
}

type BudgetField = keyof typeof LIMITS;
const BUDGET_FIELDS = ["timeMs", "tokens", "costMicros"] as const;
type ScoredObservation = Observation & {
    effective: Outcome | "overBudget";
    penalizedTimeMs: number;
    breaches: BudgetField[];
};

type TaskMatrix = {
    taskId: string;
    stratum: Stratum;
    seeds: Map<number, Map<Arm, ScoredObservation>>;
};

function objectAt(value: unknown, path: string): Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${path} must be an object`);
    }
    return value as Record<string, unknown>;
}

function arrayAt(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    return value;
}

function idAt(value: unknown, path: string): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`${path} must be a nonempty string`);
    }
    return value;
}

function digestAt(value: unknown, path: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
        throw new Error(`${path} must be a lowercase SHA-256 digest`);
    }
    return value;
}

function enumAt<T extends string>(value: unknown, choices: readonly T[], path: string): T {
    const match = choices.find(choice => choice === value);
    if (match === undefined) throw new Error(`${path} must be one of ${choices.join(", ")}`);
    return match;
}

function numberAt(value: unknown, path: string, integer: boolean): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 ||
        value > Number.MAX_SAFE_INTEGER || (integer && !Number.isSafeInteger(value))) {
        throw new Error(`${path} must be a nonnegative ${integer ? "safe integer" : "finite number in the safe integer range"}`);
    }
    return value;
}

function readRelay(
    value: unknown, path: string, policySha256: string, usedCallIds: Set<string>,
    expectedTokens: number, expectedCostMicros: number, outcome: Outcome,
): Observation["relay"] {
    const relay = objectAt(value, path);
    if (digestAt(relay.policySha256, `${path}.policySha256`) !== policySha256) {
        throw new Error(`${path} policy digest differs from the manifest`);
    }
    if (relay.enforcedCostCapMicros !== LIMITS.costMicros) {
        throw new Error(`${path} must attest the exact provider-relay USD cap`);
    }
    let billedTokens = 0n;
    let costMicros = 0n;
    const calls = arrayAt(relay.calls, `${path}.calls`).map((entry, index): RelayCall => {
        const callPath = `${path}.calls[${index}]`;
        const raw = objectAt(entry, callPath);
        if (raw.ttl_12h_tokens !== undefined && numberAt(raw.ttl_12h_tokens, `${callPath}.ttl_12h_tokens`, true) > 0) {
            throw new Error(`${callPath} unpriced ttl_12h_tokens`);
        }
        if ("unknownUsage" in raw) throw new Error(`${callPath} unknownUsage cannot be scored`);
        const callId = idAt(raw.callId, `${callPath}.callId`);
        if (usedCallIds.has(callId)) throw new Error(`${callPath} repeats a relay call ID`);
        usedCallIds.add(callId);
        const call: RelayCall = {
            callId,
            scope: enumAt(raw.scope, CALL_SCOPES, `${callPath}.scope`),
            inputTokens: numberAt(raw.inputTokens, `${callPath}.inputTokens`, true),
            cachedInputTokens: numberAt(raw.cachedInputTokens, `${callPath}.cachedInputTokens`, true),
            outputTokens: numberAt(raw.outputTokens, `${callPath}.outputTokens`, true),
            costMicros: numberAt(raw.costMicros, `${callPath}.costMicros`, true),
        };
        if (call.cachedInputTokens > call.inputTokens) {
            throw new Error(`${callPath} cached input exceeds its included input tokens`);
        }
        if (raw.cacheWriteTokens !== undefined) {
            call.cacheWriteTokens = numberAt(raw.cacheWriteTokens, `${callPath}.cacheWriteTokens`, true);
            if (call.cacheWriteTokens > call.inputTokens - call.cachedInputTokens) {
                throw new Error(`${callPath} cached and written input exceed input tokens`);
            }
        }
        for (const flag of ["failed", "estimated"] as const) {
            if (raw[flag] !== undefined && typeof raw[flag] !== "boolean") throw new Error(`${callPath} invalid ${flag}`);
        }
        if ("failed" in raw || "httpStatus" in raw) {
            const status = numberAt(raw.httpStatus, `${callPath}.httpStatus`, true);
            if (raw.failed !== true || raw.estimated || status < 400 || status > 599 ||
                !(call.inputTokens || call.outputTokens)) {
                throw new Error(`${callPath} invalid failed HTTP receipt`);
            }
            call.httpStatus = status;
            call.failed = true;
        }
        if (raw.estimated || call.failed) {
            const proof = objectAt(raw.reservation, `${callPath}.reservation`);
            const requestBytes = numberAt(proof.requestBytes, "requestBytes", true);
            const outputLimit = numberAt(proof.outputLimit, "outputLimit", true);
            const tariff = normalized(proof.tariff as Tariff);
            if (tariffDigest(tariff) !== policySha256) throw new Error(`${callPath} reservation policy mismatch`);
            const { input, cost } = reservation(tariff, requestBytes, outputLimit);
            if (call.failed) {
                const charge = price(tariff, call.inputTokens, call.cachedInputTokens, call.cacheWriteTokens ?? 0, call.outputTokens);
                if (call.inputTokens > input || call.outputTokens > outputLimit || charge > cost || call.costMicros !== charge) {
                    throw new Error(`${callPath} billed HTTP error differs from its tariff or exceeds its reservation`);
                }
            } else {
                if (!cost || call.inputTokens !== input || call.outputTokens !== outputLimit ||
                    call.costMicros !== cost || call.cachedInputTokens || call.cacheWriteTokens) {
                    throw new Error(`${callPath} estimate differs from the full reservation`);
                }
                call.estimated = true;
            }
            call.reservation = { requestBytes, outputLimit, tariff };
        } else if (raw.reservation !== undefined) {
            throw new Error(`${callPath} unexpected reservation proof`);
        }
        billedTokens += BigInt(call.inputTokens) + BigInt(call.outputTokens);
        costMicros += BigInt(call.costMicros);
        return call;
    });
    if (outcome === "pass" && !calls.some(call =>
        call.scope === "root" && !call.failed && !call.estimated && (call.inputTokens > 0 || call.outputTokens > 0),
    )) {
        throw new Error(`${path} passing attempt requires a root relay call with billed tokens`);
    }
    if (billedTokens !== BigInt(expectedTokens) || costMicros !== BigInt(expectedCostMicros)) {
        throw new Error(`${path} totals differ from the observation usage`);
    }
    const capacityRefusals = relay.capacityRefusals === undefined ? 0 :
        numberAt(relay.capacityRefusals, `${path}.capacityRefusals`, true);
    const refusedCallsAfterCutoff = relay.refusedCallsAfterCutoff === undefined ? 0 :
        numberAt(relay.refusedCallsAfterCutoff, `${path}.refusedCallsAfterCutoff`, true);
    return { policySha256, enforcedCostCapMicros: LIMITS.costMicros, calls, capacityRefusals, refusedCallsAfterCutoff };
}

function readManifest(input: unknown) {
    const manifest = objectAt(input, "manifest");
    if (manifest.protocol !== PROTOCOL) throw new Error("manifest.protocol must be the v2 protocol");
    const stage = enumAt(manifest.stage, STAGES, "manifest.stage");
    const runRole = enumAt(manifest.runRole, RUN_ROLES, "manifest.runRole");
    if ((stage === "pilot") !== (runRole === "diagnostic")) {
        throw new Error("manifest.runRole does not match its stage");
    }
    idAt(manifest.runId, "manifest.runId");
    idAt(manifest.environmentId, "manifest.environmentId");
    digestAt(manifest.relayPolicySha256, "manifest.relayPolicySha256");
    const tasks = new Map<string, TaskMatrix>();

    for (const [index, value] of arrayAt(manifest.tasks, "manifest.tasks").entries()) {
        const path = `manifest.tasks[${index}]`;
        const task = objectAt(value, path);
        const taskId = idAt(task.taskId, `${path}.taskId`);
        if (tasks.has(taskId)) throw new Error(`${path} repeats a task ID`);
        const stratum = enumAt(task.stratum, STRATA, `${path}.stratum`);
        const seeds = new Map<number, Map<Arm, ScoredObservation>>();
        for (const [seedIndex, raw] of arrayAt(task.seeds, `${path}.seeds`).entries()) {
            const seed = numberAt(raw, `${path}.seeds[${seedIndex}]`, true);
            if (seeds.has(seed)) throw new Error(`${path} repeats a seed`);
            seeds.set(seed, new Map());
        }
        if (seeds.size === 0) throw new Error(`${path} must have at least one seed`);
        tasks.set(taskId, { taskId, stratum, seeds });
    }

    const byStratum: Record<Stratum, TaskMatrix[]> = { prime_envs: [], harbor: [] };
    for (const task of tasks.values()) byStratum[task.stratum].push(task);
    for (const stratum of STRATA) {
        if (byStratum[stratum].length === 0) throw new Error(`manifest has no tasks in ${stratum}`);
        byStratum[stratum].sort((a, b) => a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
    }

    return { manifest: input as RunManifest, tasks, byStratum };
}

export function validateRunManifest(input: unknown): RunManifest {
    return readManifest(input).manifest;
}

function readRows(input: unknown) {
    const frame = objectAt(input, "input");
    const { manifest, tasks, byStratum } = readManifest(frame.manifest);
    const { stage, runRole, runId, environmentId, relayPolicySha256 } = manifest;
    const usedCallIds = new Set<string>();

    for (const [index, value] of arrayAt(frame.observations, "observations").entries()) {
        const path = `observations[${index}]`;
        const raw = objectAt(value, path);
        if (raw.stage !== stage || raw.runId !== runId) {
            throw new Error(`${path} stage or run ID differs from the manifest`);
        }
        const taskId = idAt(raw.taskId, `${path}.taskId`);
        const stratum = enumAt(raw.stratum, STRATA, `${path}.stratum`);
        const seed = numberAt(raw.seed, `${path}.seed`, true);
        const arm = enumAt(raw.arm, ARMS, `${path}.arm`);
        if (idAt(raw.environmentId, `${path}.environmentId`) !== environmentId) {
            throw new Error(`${path} environmentId differs from the manifest`);
        }
        const task = tasks.get(taskId);
        if (task === undefined) throw new Error(`${path} taskId is outside the manifest`);
        if (task.stratum !== stratum) throw new Error(`${path} stratum differs from the manifest`);
        const slot = task.seeds.get(seed);
        if (slot === undefined) throw new Error(`${path} seed is outside the manifest for its task`);
        if (slot.has(arm)) throw new Error(`${path} duplicates a task/seed/arm observation`);

        const tokens = numberAt(raw.tokens, `${path}.tokens`, true);
        const costMicros = numberAt(raw.costMicros, `${path}.costMicros`, true);
        const outcome = enumAt(raw.outcome, OUTCOMES, `${path}.outcome`);
        const postCutoffWork = raw.postCutoffWork;
        if (postCutoffWork !== undefined && typeof postCutoffWork !== "boolean") {
            throw new Error(`${path}.postCutoffWork must be a boolean`);
        }
        const observation = {
            stage, runId, taskId, stratum, seed, arm, environmentId, tokens, costMicros, outcome,
            postCutoffWork,
            timeMs: numberAt(raw.timeMs, `${path}.timeMs`, true),
            relay: readRelay(raw.relay, `${path}.relay`, relayPolicySha256, usedCallIds, tokens, costMicros, outcome),
        };
        // A controller timeout carries a cutoff. Other failures need an
        // explicit controller observation to distinguish lag from more work.
        const cleanupOnly = outcome === "timeout" || (outcome !== "pass" && postCutoffWork === false &&
            !observation.relay.calls.some(call => call.estimated));
        const breaches = BUDGET_FIELDS.filter(field => field === "timeMs"
            ? postCutoffWork === true || (!cleanupOnly && observation.timeMs > LIMITS.timeMs)
            : observation[field] > LIMITS[field]);
        const effective = breaches.length > 0 ? "overBudget" : observation.outcome;
        slot.set(arm, {
            ...observation,
            effective,
            breaches,
            penalizedTimeMs: effective === "pass" ? observation.timeMs : LIMITS.timeMs,
        });
    }

    return { stage, runRole, runId, environmentId, relayPolicySha256, byStratum };
}

export function validatePartialRun(input: unknown) {
    const { byStratum } = readRows(input);
    for (const tasks of Object.values(byStratum)) for (const task of tasks) {
        for (const arms of task.seeds.values()) for (const row of arms.values()) {
            if (row.breaches.length) throw new Error("cannot resume a run with budget breaches");
        }
    }
}

function readMatrix(input: unknown) {
    const { stage, runRole, runId, environmentId, relayPolicySha256, byStratum } = readRows(input);
    // Canonical ordering makes the report and resampling independent of input ordering.
    const clusters = (stratum: Stratum) => byStratum[stratum].map((task, taskIndex) => {
        const rows = byArm((): ScoredObservation[] => []);
        const orderedSeeds = [...task.seeds.keys()].sort((a, b) => a - b);
        for (const [seedIndex, seed] of orderedSeeds.entries()) {
            for (const arm of ARMS) {
                const row = task.seeds.get(seed)?.get(arm);
                if (row === undefined) {
                    throw new Error(`missing ${arm} observation at ${stratum} task index ${taskIndex}, seed index ${seedIndex}`);
                }
                rows[arm].push(row);
            }
        }
        return rows;
    });
    return { stage, runRole, runId, environmentId, relayPolicySha256,
        strata: { prime_envs: clusters("prime_envs"), harbor: clusters("harbor") } };
}

function byArm<T>(make: (arm: Arm) => T): ArmMap<T> {
    return { prime: make("prime"), off: make("off"), on: make("on"), prime_high: make("prime_high") };
}

type Totals = { n: number; passes: number; penalizedMs: number };

function totals(rows: readonly ScoredObservation[]): Totals {
    let passes = 0;
    let penalizedMs = 0;
    for (const row of rows) {
        if (row.effective === "pass") passes++;
        penalizedMs += row.penalizedTimeMs;
    }
    return { n: rows.length, passes, penalizedMs };
}

function nearestRank(values: readonly number[], percentile: number): number {
    const ordered = [...values].sort((a, b) => a - b);
    return ordered[Math.ceil(ordered.length * percentile) - 1]!;
}

function armSummary(rows: readonly ScoredObservation[]) {
    const { n, passes, penalizedMs } = totals(rows);
    const observedOutcomes = { pass: 0, fail: 0, timeout: 0, error: 0 };
    const failures = { fail: 0, timeout: 0, error: 0, overBudget: 0 };
    const exceededLimits = { timeMs: 0, tokens: 0, costMicros: 0 };
    let totalCostMicros = 0n;
    let totalTokens = 0n;
    const elapsed: number[] = [];
    const deadlineReceiptLag = { count: 0, maxMs: 0 };
    const relaySummary = { failedCalls: 0, estimatedCalls: 0, capacityRefusals: 0, refusedCallsAfterCutoff: 0 };
    for (const row of rows) {
        relaySummary.capacityRefusals += row.relay.capacityRefusals ?? 0;
        relaySummary.refusedCallsAfterCutoff += row.relay.refusedCallsAfterCutoff ?? 0;
        for (const call of row.relay.calls) {
            if (call.failed) relaySummary.failedCalls++;
            if (call.estimated) relaySummary.estimatedCalls++;
        }
        observedOutcomes[row.outcome]++;
        if (row.outcome !== "pass" && !row.breaches.includes("timeMs") && row.timeMs > LIMITS.timeMs) {
            deadlineReceiptLag.count++;
            deadlineReceiptLag.maxMs = Math.max(deadlineReceiptLag.maxMs, row.timeMs - LIMITS.timeMs);
        }
        if (row.effective !== "pass") failures[row.effective]++;
        for (const field of row.breaches) exceededLimits[field]++;
        totalCostMicros += BigInt(row.costMicros);
        totalTokens += BigInt(row.tokens);
        elapsed.push(row.timeMs);
    }
    return {
        n, passes, passRate: passes / n,
        p50ElapsedMs: nearestRank(elapsed, 0.50),
        p95ElapsedMs: nearestRank(elapsed, 0.95),
        meanPenalizedTimeMs: penalizedMs / n,
        totalCostMicros: totalCostMicros.toString(),
        totalTokens: totalTokens.toString(),
        observedOutcomes, failures, exceededLimits, deadlineReceiptLag, relaySummary,
    };
}

const RATIO_NAMES = ["onVsPrime", "onVsOff", "onVsPrimeHigh", "offVsPrime"] as const;
const DIFFERENCE_NAMES = ["onMinusPrime", "onMinusOff", "offMinusPrime"] as const;
type RatioName = typeof RATIO_NAMES[number];
type DifferenceName = typeof DIFFERENCE_NAMES[number];

// The two sample counts cancel between the pass-rate and mean-time ratios.
// Keep the squared ratio as an integer fraction until the display step.
function squared(candidate: Totals, comparator: Totals) {
    if (comparator.passes === 0 || comparator.penalizedMs === 0 || candidate.penalizedMs === 0) return null;
    return {
        numerator: BigInt(candidate.passes) * BigInt(comparator.penalizedMs),
        denominator: BigInt(comparator.passes) * BigInt(candidate.penalizedMs),
    };
}

function displayRatio(fraction: ReturnType<typeof squared>): number | null {
    return fraction === null ? null : Math.sqrt(Number(fraction.numerator) / Number(fraction.denominator));
}

function estimate(scores: ArmMap<Totals>) {
    // Nonnegative integer additions are exact within this range. The
    // frozen cohort reaches at most 670 * 600000 ms per arm per draw.
    for (const arm of ARMS) {
        if (!Number.isSafeInteger(scores[arm].penalizedMs) || !Number.isSafeInteger(scores[arm].passes)) {
            throw new Error("unsafe aggregate timing or pass count");
        }
    }
    // Every paired sample has the same denominator across arms. Subtract
    // the counts first so an exact five-point difference stays on the boundary.
    const delta = (left: Arm, right: Arm) => (scores[left].passes - scores[right].passes) / scores[left].n;
    const primary = squared(scores.on, scores.prime);
    return {
        primaryMeetsTarget: primary === null ? null : 100n * primary.numerator >= 169n * primary.denominator,
        ratios: {
            onVsPrime: displayRatio(primary),
            onVsOff: displayRatio(squared(scores.on, scores.off)),
            onVsPrimeHigh: displayRatio(squared(scores.on, scores.prime_high)),
            offVsPrime: displayRatio(squared(scores.off, scores.prime)),
        },
        passRateDifferences: {
            onMinusPrime: delta("on", "prime"),
            onMinusOff: delta("on", "off"),
            offMinusPrime: delta("off", "prime"),
        },
    };
}

function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let z = Math.imul(state ^ (state >>> 15), state | 1);
        z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
        return ((z ^ (z >>> 14)) >>> 0) / 4_294_967_296;
    };
}

function bootstrap(strata: Record<Stratum, ArmMap<Totals>[]>) {
    const random = mulberry32(BOOTSTRAP.seed);
    let primaryBelowTargetDraws = 0;
    const ratios: Record<RatioName, number[]> = {
        onVsPrime: [], onVsOff: [], onVsPrimeHigh: [], offVsPrime: [],
    };
    const differences: Record<DifferenceName, number[]> = {
        onMinusPrime: [], onMinusOff: [], offMinusPrime: [],
    };
    for (let draw = 0; draw < BOOTSTRAP.draws; draw++) {
        const sample = byArm((): Totals => ({ n: 0, passes: 0, penalizedMs: 0 }));
        for (const stratum of STRATA) {
            const tasks = strata[stratum];
            for (let index = 0; index < tasks.length; index++) {
                const picked = tasks[Math.floor(random() * tasks.length)]!;
                for (const arm of ARMS) {
                    sample[arm].n += picked[arm].n;
                    sample[arm].passes += picked[arm].passes;
                    sample[arm].penalizedMs += picked[arm].penalizedMs;
                }
            }
        }
        const point = estimate(sample);
        if (point.primaryMeetsTarget === false) primaryBelowTargetDraws++;
        for (const name of RATIO_NAMES) {
            const value = point.ratios[name];
            if (value !== null) ratios[name].push(value);
        }
        for (const name of DIFFERENCE_NAMES) differences[name].push(point.passRateDifferences[name]);
    }

    const ratioBound = (name: RatioName) => {
        const defined = ratios[name];
        const undefinedDraws = BOOTSTRAP.draws - defined.length;
        // Do not condition the bound on the resampled comparator being nonzero.
        return {
            lowerBound: undefinedDraws === 0 ? nearestRank(defined, BOOTSTRAP.lowerPercentile) : null,
            undefinedDraws,
        };
    };
    const rank = Math.ceil(BOOTSTRAP.draws * BOOTSTRAP.lowerPercentile);
    return {
        ...BOOTSTRAP,
        primaryBelowTargetDraws,
        primaryLowerMeetsTarget: ratios.onVsPrime.length === BOOTSTRAP.draws
            ? primaryBelowTargetDraws < rank : null,
        prng: "Mulberry32",
        method: "paired task clusters within strata; nearest-rank lower percentile",
        ratios: {
            onVsPrime: ratioBound("onVsPrime"),
            onVsOff: ratioBound("onVsOff"),
            onVsPrimeHigh: ratioBound("onVsPrimeHigh"),
            offVsPrime: ratioBound("offVsPrime"),
        },
        passRateDifferenceLowerBounds: {
            onMinusPrime: nearestRank(differences.onMinusPrime, BOOTSTRAP.lowerPercentile),
            onMinusOff: nearestRank(differences.onMinusOff, BOOTSTRAP.lowerPercentile),
            offMinusPrime: nearestRank(differences.offMinusPrime, BOOTSTRAP.lowerPercentile),
        },
    };
}

// Both runs use the same task and seed cohort. Resample each task only
// once per selection, carrying both runs and all arms along together.
export function pooledPassRateBounds(primary: ScoreInput, replay: ScoreInput) {
    const first = readMatrix(primary);
    const second = readMatrix(replay);
    const paired = (stratum: Stratum) => {
        const tasks = first.strata[stratum];
        const other = second.strata[stratum];
        if (tasks.length !== other.length) throw new Error("unpaired replay stratum");
        return tasks.map((task, index) => byArm(arm => {
            const left = task[arm], right = other[index]![arm];
            if (left.length !== right.length || left.some((row, i) =>
                row.taskId !== right[i]!.taskId || row.seed !== right[i]!.seed)) {
                throw new Error("unpaired replay task or seed");
            }
            return totals([...left, ...right]);
        }));
    };
    return bootstrap({ prime_envs: paired("prime_envs"), harbor: paired("harbor") })
        .passRateDifferenceLowerBounds;
}

export function scoreEvaluation(input: unknown) {
    if (protocol.requirements.point_min !== 1.30 || protocol.requirements.one_sided_lower_min !== 1.30) {
        throw new Error("protocol thresholds do not match the exact 13/10 comparison");
    }
    const matrix = readMatrix(input);
    const perStratum = (stratum: Stratum) => {
        const tasks = matrix.strata[stratum];
        return { tasks: tasks.length, arms: byArm(arm => armSummary(tasks.flatMap(task => task[arm]))) };
    };
    const tasks = STRATA.flatMap(stratum => matrix.strata[stratum]);
    const rows = byArm(arm => tasks.flatMap(task => task[arm]));
    const arms = byArm(arm => armSummary(rows[arm]));
    const scored = byArm(arm => totals(rows[arm]));
    const overBudgetObservations = ARMS.reduce((sum, arm) => sum + arms[arm].failures.overBudget, 0);

    return {
        schema: "codedive.harness-score.v2",
        protocol: PROTOCOL,
        stage: matrix.stage,
        runRole: matrix.runRole,
        runId: matrix.runId,
        environmentId: matrix.environmentId,
        relayPolicySha256: matrix.relayPolicySha256,
        limits: LIMITS,
        tasks: tasks.length,
        attempts: arms.prime.n * ARMS.length,
        arms,
        strata: { prime_envs: perStratum("prime_envs"), harbor: perStratum("harbor") },
        point: estimate(scored),
        guards: {
            budgetCompliant: overBudgetObservations === 0,
            overBudgetObservations,
            onPassRateAtLeastPrime: arms.on.passes >= arms.prime.passes,
            onPassRateAtLeastOff: arms.on.passes >= arms.off.passes,
            offPassRateAtLeastPrime: arms.off.passes >= arms.prime.passes,
        },
        bootstrap: bootstrap({
            prime_envs: matrix.strata.prime_envs.map(task => byArm(arm => totals(task[arm]))),
            harbor: matrix.strata.harbor.map(task => byArm(arm => totals(task[arm]))),
        }),
    };
}

if (import.meta.main) {
    try {
        const file = process.argv[2];
        if (process.argv.length !== 3 || file === undefined) {
            throw new Error("Usage: bun bench/c02-scorer/score.ts <input.json|->");
        }
        const text = await (file === "-" ? Bun.stdin : Bun.file(file)).text();
        console.log(JSON.stringify(scoreEvaluation(JSON.parse(text)), null, 2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
