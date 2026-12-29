// Offline scoring only. The manifest and observations are supplied by the caller.
export const ARMS = ["prime", "off", "on", "prime_high"] as const;
export const STRATA = ["prime_envs", "harbor"] as const;
const OUTCOMES = ["pass", "fail", "timeout", "error"] as const;
export const LIMITS = Object.freeze({ timeMs: 600_000, tokens: 65_536, costMicros: 500_000 });
const BOOTSTRAP = { draws: 10_000, seed: 12_345, lowerPercentile: 0.05 } as const;

type Arm = typeof ARMS[number];
type Stratum = typeof STRATA[number];
type Outcome = typeof OUTCOMES[number];
type ArmMap<T> = Record<Arm, T>;

export interface ManifestTask {
    taskId: string;
    stratum: Stratum;
    seeds: readonly number[];
}

export interface Observation {
    taskId: string;
    stratum: Stratum;
    seed: number;
    arm: Arm;
    environmentId: string;
    outcome: Outcome;
    timeMs: number;
    tokens: number;
    costMicros: number;
}

export interface ScoreInput {
    manifest: { environmentId: string; tasks: readonly ManifestTask[] };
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

function readMatrix(input: unknown) {
    const frame = objectAt(input, "input");
    const manifest = objectAt(frame.manifest, "manifest");
    const environmentId = idAt(manifest.environmentId, "manifest.environmentId");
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

    for (const [index, value] of arrayAt(frame.observations, "observations").entries()) {
        const path = `observations[${index}]`;
        const raw = objectAt(value, path);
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

        const observation = {
            taskId, stratum, seed, arm, environmentId,
            outcome: enumAt(raw.outcome, OUTCOMES, `${path}.outcome`),
            timeMs: numberAt(raw.timeMs, `${path}.timeMs`, false),
            tokens: numberAt(raw.tokens, `${path}.tokens`, true),
            costMicros: numberAt(raw.costMicros, `${path}.costMicros`, true),
        };
        const breaches = BUDGET_FIELDS.filter(field => observation[field] > LIMITS[field]);
        const effective = breaches.length > 0 ? "overBudget" : observation.outcome;
        slot.set(arm, {
            ...observation,
            effective,
            breaches,
            penalizedTimeMs: effective === "pass" ? observation.timeMs : LIMITS.timeMs,
        });
    }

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
    return { environmentId, strata: { prime_envs: clusters("prime_envs"), harbor: clusters("harbor") } };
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
    for (const row of rows) {
        observedOutcomes[row.outcome]++;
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
        observedOutcomes, failures, exceededLimits,
    };
}

const RATIO_NAMES = ["onVsPrime", "onVsOff", "onVsPrimeHigh", "offVsPrime"] as const;
const DIFFERENCE_NAMES = ["onMinusPrime", "onMinusOff", "offMinusPrime"] as const;
type RatioName = typeof RATIO_NAMES[number];
type DifferenceName = typeof DIFFERENCE_NAMES[number];

function ratio(candidate: Totals, comparator: Totals): number | null {
    if (comparator.passes === 0 || comparator.penalizedMs === 0 || candidate.penalizedMs === 0) {
        return null;
    }
    const relativeQuality = (candidate.passes / candidate.n) / (comparator.passes / comparator.n);
    const candidateMean = candidate.penalizedMs / candidate.n;
    const comparatorMean = comparator.penalizedMs / comparator.n;
    if (candidateMean === 0 || comparatorMean === 0) return null;
    // Take the square roots before division to avoid overflowing the speed ratio.
    return Math.sqrt(relativeQuality) * Math.sqrt(comparatorMean) / Math.sqrt(candidateMean);
}

function estimate(scores: ArmMap<Totals>) {
    const rate = (arm: Arm) => scores[arm].passes / scores[arm].n;
    return {
        ratios: {
            onVsPrime: ratio(scores.on, scores.prime),
            onVsOff: ratio(scores.on, scores.off),
            onVsPrimeHigh: ratio(scores.on, scores.prime_high),
            offVsPrime: ratio(scores.off, scores.prime),
        },
        passRateDifferences: {
            onMinusPrime: rate("on") - rate("prime"),
            onMinusOff: rate("on") - rate("off"),
            offMinusPrime: rate("off") - rate("prime"),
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
    return {
        ...BOOTSTRAP,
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

export function scoreEvaluation(input: unknown) {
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
        schema: "codedive.harness-score.v1",
        environmentId: matrix.environmentId,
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
