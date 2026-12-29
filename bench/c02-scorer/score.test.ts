import { describe, expect, test } from "bun:test";
import { ARMS, LIMITS, scoreEvaluation, type ManifestTask, type Observation } from "./score";

const environmentId = "synthetic-environment";
const defaultTasks: ManifestTask[] = [
    { taskId: "synthetic-p", stratum: "prime_envs", seeds: [5, 8] },
    { taskId: "synthetic-h", stratum: "harbor", seeds: [3, 7] },
];

function example(tasks: ManifestTask[] = defaultTasks) {
    const observations = tasks.flatMap(task => task.seeds.flatMap(seed => ARMS.map(arm => ({
        taskId: task.taskId,
        stratum: task.stratum,
        seed,
        arm,
        environmentId,
        outcome: "pass",
        timeMs: 1000,
        tokens: 100,
        costMicros: 25,
    } satisfies Observation))));
    return { manifest: { environmentId, tasks }, observations: observations as Observation[] };
}

describe("Codedive 0.2 diagnostic scorer", () => {
    test("uses the matched four arms and charges every nonpass the full elapsed cap", () => {
        const input = example();
        const prime = input.observations.filter(row => row.arm === "prime");
        prime[1]!.outcome = "fail";
        prime[1]!.timeMs = 100;
        prime[2]!.timeMs = 2500;
        prime[3]!.timeMs = 2500;
        const off = input.observations.filter(row => row.arm === "off");
        for (const row of off) row.timeMs = 2000;
        off[3]!.outcome = "timeout";
        off[3]!.timeMs = 600_000;
        const high = input.observations.filter(row => row.arm === "prime_high");
        for (const row of high) row.timeMs = 500;
        high[0]!.outcome = "error";

        const report = scoreEvaluation(input);
        expect(report.tasks).toBe(2);
        expect(report.attempts).toBe(16);
        expect(report.strata.harbor.arms.prime.n).toBe(2);
        expect(report.arms.prime.passRate).toBe(0.75);
        expect(report.arms.prime.p50ElapsedMs).toBe(1000);
        expect(report.arms.prime.p95ElapsedMs).toBe(2500);
        expect(report.arms.prime.meanPenalizedTimeMs).toBe(151_500);
        expect(report.arms.off.meanPenalizedTimeMs).toBe(151_500);
        expect(report.arms.off.failures.timeout).toBe(1);
        expect(report.arms.prime_high.failures.error).toBe(1);
        expect(report.arms.prime_high.meanPenalizedTimeMs).toBe(150_375);
        expect(report.arms.prime.totalCostMicros).toBe("100");
        expect(report.arms.prime.totalTokens).toBe("400");
        expect(report.point.ratios.onVsPrime).toBeCloseTo(Math.sqrt(202), 12);
        expect(report.point.ratios.onVsOff).toBeCloseTo(Math.sqrt(202), 12);
        expect(report.point.ratios.onVsPrimeHigh).toBeCloseTo(Math.sqrt(200.5), 12);
        expect(report.point.passRateDifferences.onMinusPrime).toBe(0.25);
        expect(report.bootstrap.ratios.onVsPrime.lowerBound).toBeCloseTo(Math.sqrt(202), 12);
        expect(report.bootstrap.ratios.onVsPrime.undefinedDraws).toBe(0);
    });

    test("counts an overrun as a failed attempt, preserves its usage and checks observed quality", () => {
        const input = example();
        const on = input.observations.filter(row => row.arm === "on");
        Object.assign(on[0]!, LIMITS);
        Object.assign(on[1]!, { timeMs: 600_001, tokens: 65_537, costMicros: 500_001 });

        const report = scoreEvaluation(input);
        expect(report.arms.on.n).toBe(4);
        expect(report.arms.on.passes).toBe(3);
        expect(report.arms.on.observedOutcomes.pass).toBe(4);
        expect(report.arms.on.failures).toEqual({ fail: 0, timeout: 0, error: 0, overBudget: 1 });
        expect(report.arms.on.exceededLimits).toEqual({ timeMs: 1, tokens: 1, costMicros: 1 });
        expect(report.arms.on.meanPenalizedTimeMs).toBe(300_500);
        expect(report.arms.on.p95ElapsedMs).toBe(600_001);
        expect(report.arms.on.totalCostMicros).toBe("1000051");
        expect(report.arms.on.totalTokens).toBe("131273");
        expect(report.guards.budgetCompliant).toBe(false);
        expect(report.guards.overBudgetObservations).toBe(1);
        expect(report.guards.onPassRateAtLeastPrime).toBe(false);
        expect(report.guards.onPassRateAtLeastOff).toBe(false);
    });

    test("keeps exact counter totals even for large overrun receipts", () => {
        const input = example();
        const prime = input.observations.filter(row => row.arm === "prime");
        prime[0]!.costMicros = Number.MAX_SAFE_INTEGER;
        prime[1]!.costMicros = Number.MAX_SAFE_INTEGER;
        const report = scoreEvaluation(input);
        expect(report.arms.prime.totalCostMicros).toBe("18014398509482032");
        expect(report.arms.prime.failures.overBudget).toBe(2);
        expect(report.guards.budgetCompliant).toBe(false);
    });

    test("leaves zero comparators undefined and retains a zero ON improvement", () => {
        const input = example();
        for (const row of input.observations) {
            if (row.arm === "prime" || row.arm === "on") row.outcome = "fail";
            if (row.arm === "prime_high") row.timeMs = 0;
        }
        const report = scoreEvaluation(input);
        expect(report.point.ratios.onVsPrime).toBeNull();
        expect(report.point.ratios.onVsPrimeHigh).toBeNull();
        expect(report.point.ratios.onVsOff).toBe(0);
        expect(report.bootstrap.ratios.onVsPrime).toEqual({ lowerBound: null, undefinedDraws: 10_000 });
        expect(report.bootstrap.ratios.onVsOff).toEqual({ lowerBound: 0, undefinedDraws: 0 });
    });

    test("resamples paired task clusters, retains all seeds and reports undefined draws", () => {
        const input = example([
            { taskId: "synthetic-p1", stratum: "prime_envs", seeds: [1, 2] },
            { taskId: "synthetic-p2", stratum: "prime_envs", seeds: [4, 5, 6] },
            { taskId: "synthetic-h1", stratum: "harbor", seeds: [3] },
        ]);
        for (const row of input.observations) {
            if ((row.arm === "prime" && row.taskId !== "synthetic-p2") ||
                (row.arm === "off" && row.stratum === "harbor")) {
                row.outcome = "fail";
            }
        }

        const report = scoreEvaluation(input);
        expect(report.bootstrap.draws).toBe(10_000);
        expect(report.bootstrap.seed).toBe(12_345);
        expect(report.bootstrap.ratios.onVsPrime.undefinedDraws).toBeGreaterThan(0);
        expect(report.bootstrap.ratios.onVsPrime.undefinedDraws).toBeLessThan(10_000);
        expect(report.bootstrap.ratios.onVsPrime.lowerBound).toBeNull();
        expect(report.bootstrap.passRateDifferenceLowerBounds.onMinusPrime).toBeCloseTo(1 / 7, 12);
        expect(report.bootstrap.passRateDifferenceLowerBounds.onMinusOff).toBeCloseTo(1 / 7, 12);
        expect(report.bootstrap.passRateDifferenceLowerBounds.offMinusPrime).toBe(0);
        const reordered = {
            manifest: {
                ...input.manifest,
                tasks: [...input.manifest.tasks].reverse().map(task => ({
                    ...task, seeds: [...task.seeds].reverse(),
                })),
            },
            observations: [...input.observations].reverse(),
        };
        expect(scoreEvaluation(reordered)).toEqual(report);
    });

    test("rejects incomplete, duplicate and nonmanifest observations", () => {
        const input = example();
        const row = input.observations[0]!;
        expect(() => scoreEvaluation({
            ...input, observations: input.observations.slice(1),
        })).toThrow(/missing prime observation/);
        for (const [replacement, diagnostic] of [
            [row, /duplicates a task\/seed\/arm/],
            [{ ...row, taskId: "unexpected" }, /taskId is outside the manifest/],
            [{ ...row, seed: 123 }, /seed is outside the manifest/],
            [{ ...row, arm: "unknown" }, /arm must be one of/],
        ] as const) {
            expect(() => scoreEvaluation({
                ...input, observations: [...input.observations, replacement],
            })).toThrow(diagnostic);
        }
    });

    test("rejects configuration drift, malformed usage and invalid outcome classes", () => {
        const input = example();
        const [row, ...rest] = input.observations;
        for (const [delta, diagnostic] of [
            [{ environmentId: "changed" }, /environmentId differs/],
            [{ stratum: "harbor" }, /stratum differs/],
            [{ outcome: "canceled" }, /outcome must be one of/],
            [{ tokens: -1 }, /tokens must be/],
            [{ costMicros: 0.5 }, /costMicros must be/],
            [{ timeMs: Number.NaN }, /timeMs must be/],
            [{ timeMs: Number.POSITIVE_INFINITY }, /timeMs must be/],
        ] as const) {
            expect(() => scoreEvaluation({
                ...input, observations: [{ ...row, ...delta }, ...rest],
            })).toThrow(diagnostic);
        }
    });

    test("rejects repeated tasks, repeated seeds and missing strata", () => {
        const input = example();
        const p = input.manifest.tasks[0]!;
        const h = input.manifest.tasks[1]!;
        for (const [tasks, diagnostic] of [
            [[p, { ...h, taskId: p.taskId }], /repeats a task ID/],
            [[{ ...p, seeds: [5, 5] }, h], /repeats a seed/],
            [[{ ...p, seeds: [] }, h], /at least one seed/],
            [[p], /manifest has no tasks in harbor/],
        ] as const) {
            expect(() => scoreEvaluation({
                ...input, manifest: { ...input.manifest, tasks },
            })).toThrow(diagnostic);
        }
    });
});
