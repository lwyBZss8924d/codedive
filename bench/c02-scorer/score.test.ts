import { describe, expect, test } from "bun:test";
import { ARMS, LIMITS, PROTOCOL, scoreEvaluation, validatePartialRun, type ManifestTask, type Observation, type ScoreInput } from "./score";
import { policySha256 } from "./tariff";
import protocol from "./protocol.json";

const environmentId = "synthetic-environment";
const tariff = { model: "fixture", maxInputTokens: 100, inputMicrosPerMillion: 200_000,
    cachedMicrosPerMillion: 100_000, cacheWriteMicrosPerMillion: 250_000, outputMicrosPerMillion: 250_000 };
const relayPolicySha256 = policySha256(tariff);
const stage = "pilot";
const runId = "diagnostic-fixture";
const defaultTasks: ManifestTask[] = [
    { taskId: "synthetic-p", stratum: "prime_envs", seeds: [5, 8] },
    { taskId: "synthetic-h", stratum: "harbor", seeds: [3, 7] },
];

function usage(callId: string, tokens: number, costMicros: number): Observation["relay"] {
    return {
        policySha256: relayPolicySha256,
        enforcedCostCapMicros: LIMITS.costMicros,
        calls: [{ callId, scope: "root", inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, costMicros }],
    };
}

function example(tasks: ManifestTask[] = defaultTasks): ScoreInput {
    const observations = tasks.flatMap(task => task.seeds.flatMap(seed => ARMS.map(arm => ({
        taskId: task.taskId,
        stratum: task.stratum,
        seed,
        arm,
        stage,
        runId,
        environmentId,
        outcome: "pass",
        timeMs: 1000,
        tokens: 100,
        costMicros: 25,
        relay: usage(`${task.taskId}/${seed}/${arm}`, 100, 25),
    } satisfies Observation))));
    return {
        manifest: { protocol: PROTOCOL, stage, runRole: "diagnostic", runId, relayPolicySha256, environmentId, tasks },
        observations,
    };
}

function setUsage(row: Observation, tokens: number, costMicros: number) {
    row.tokens = tokens;
    row.costMicros = costMicros;
    row.relay = usage(row.relay.calls[0]!.callId, tokens, costMicros);
}

describe("Codedive 0.2 diagnostic scorer", () => {
    test("the 1.30 boundary is invariant under integer time scaling", () => {
        for (const [primeMs, onMs] of [[338, 200], [1352, 800]]) {
            const input = example();
            for (const row of input.observations) row.timeMs = row.arm === "on" ? onMs : primeMs;
            const { point, bootstrap } = scoreEvaluation(input);
            expect(point.ratios.onVsPrime).toBe(1.3);
            expect(bootstrap.ratios.onVsPrime.lowerBound).toBe(1.3);
            expect(point.primaryMeetsTarget).toBe(true);
            expect(bootstrap.primaryBelowTargetDraws).toBe(0);
            expect(bootstrap.primaryLowerMeetsTarget).toBe(true);
        }
    });

    test("one unit below the squared threshold fails point and resampling tests", () => {
        const input = example();
        for (const row of input.observations) row.timeMs = row.arm === "on" ? 180_000 : 304_200;
        // The first seed has 100 * 49 - 169 * 29 = -1. Each stratum
        // contains one task, so all draws retain this exact difference.
        input.observations.find(row => row.arm === "prime")!.timeMs += 49;
        input.observations.find(row => row.arm === "on")!.timeMs += 29;
        const { point, bootstrap } = scoreEvaluation(input);
        expect(point.primaryMeetsTarget).toBe(false);
        expect(bootstrap.primaryBelowTargetDraws).toBe(10_000);
        expect(bootstrap.primaryLowerMeetsTarget).toBe(false);
    });

    test("fractional milliseconds are never silently rounded to timing ticks", () => {
        const input = example();
        input.observations[0]!.timeMs = 304_200.000049;
        expect(() => scoreEvaluation(input)).toThrow(/timeMs.*safe integer/);
    });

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
        on[0]!.timeMs = LIMITS.timeMs;
        setUsage(on[0]!, LIMITS.tokens, LIMITS.costMicros);
        on[1]!.timeMs = LIMITS.timeMs + 1;
        setUsage(on[1]!, LIMITS.tokens + 1, LIMITS.costMicros + 1);

        const report = scoreEvaluation(input);
        expect(report.arms.on.n).toBe(4);
        expect(report.arms.on.passes).toBe(3);
        expect(report.arms.on.observedOutcomes.pass).toBe(4);
        expect(report.arms.on.failures).toEqual({ fail: 0, timeout: 0, error: 0, overBudget: 1 });
        expect(report.arms.on.exceededLimits).toEqual({ timeMs: 1, tokens: 1, costMicros: 1 });
        expect(report.arms.on.meanPenalizedTimeMs).toBe(300_500);
        expect(report.arms.on.p95ElapsedMs).toBe(600_001);
        expect(report.arms.on.totalCostMicros).toBe("1000051");
        expect(report.arms.on.totalTokens).toBe("1048777");
        expect(report.guards.budgetCompliant).toBe(false);
        expect(report.guards.overBudgetObservations).toBe(1);
        expect(report.guards.onPassRateAtLeastPrime).toBe(false);
        expect(report.guards.onPassRateAtLeastOff).toBe(false);
    });

    test("keeps exact counter totals even for large overrun receipts", () => {
        const input = example();
        const prime = input.observations.filter(row => row.arm === "prime");
        setUsage(prime[0]!, prime[0]!.tokens, Number.MAX_SAFE_INTEGER);
        setUsage(prime[1]!, prime[1]!.tokens, Number.MAX_SAFE_INTEGER);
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
        expect(report.point.primaryMeetsTarget).toBeNull();
        expect(report.bootstrap.primaryLowerMeetsTarget).toBeNull();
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
        expect(report.bootstrap.primaryLowerMeetsTarget).toBeNull();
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
    test("counts cached and repeated billed input once per call, including child output", () => {
        const input = example();
        const row = input.observations[0]!;
        row.tokens = 524_288;
        row.costMicros = 200;
        row.relay.calls = [
            { callId: "root-ledger", scope: "root", inputTokens: 262_140, cachedInputTokens: 20, outputTokens: 4, costMicros: 120 },
            { callId: "child-ledger", scope: "child", inputTokens: 262_140, cachedInputTokens: 262_140, outputTokens: 4, costMicros: 80 },
        ];
        expect(scoreEvaluation(input).guards.budgetCompliant).toBe(true);
        row.tokens++;
        row.relay.calls = row.relay.calls.map(call => call.scope === "child" ?
            { ...call, outputTokens: call.outputTokens + 1 } : call);
        const report = scoreEvaluation(input);
        expect(report.guards.overBudgetObservations).toBe(1);
        expect(report.arms[row.arm].exceededLimits).toEqual({ timeMs: 0, tokens: 1, costMicros: 0 });
        expect(report.arms[row.arm].failures.overBudget).toBe(1);
    });

    test("rejects absent or mismatched relay receipts, reused IDs and double-counted cached input", () => {
        const input = example();
        const row = input.observations[0]!;
        const call = row.relay.calls[0]!;
        const cases = [
            [{ ...row, relay: undefined }, /relay must be an object/],
            [{ ...row, relay: { ...row.relay, policySha256: "b".repeat(64) } }, /policy digest differs/],
            [{ ...row, relay: { ...row.relay, enforcedCostCapMicros: 500_001 } }, /exact provider-relay USD cap/],
            [{ ...row, relay: { ...row.relay, calls: [call, call] } }, /repeats a relay call ID/],
            [{ ...row, relay: { ...row.relay, calls: [{ ...call, cachedInputTokens: 101 }] } }, /cached input exceeds/],
            [{ ...row, relay: { ...row.relay, calls: [{ ...call, cachedInputTokens: 50 }] }, tokens: 150 }, /totals differ/],
            [{ ...row, relay: { ...row.relay, calls: [] } }, /requires a root relay call/],
            [{ ...row, costMicros: row.costMicros + 1 }, /totals differ/],
        ] as const;
        for (const [candidate, diagnostic] of cases) {
            expect(() => scoreEvaluation({ ...input, observations: [candidate, ...input.observations.slice(1)] })).toThrow(diagnostic);
        }
        const other = input.observations[1]!;
        other.relay.calls = [call];
        expect(() => scoreEvaluation(input)).toThrow(/repeats a relay call ID/);
    });

    test("requires a billed root receipt for a pass and allows zero-call recorded failures", () => {
        const input = example();
        const [row, ...rest] = input.observations;
        const valid = row!;
        const call = valid.relay.calls[0]!;
        for (const observation of [
            { ...valid, tokens: 0, costMicros: 0, relay: { ...valid.relay, calls: [] } },
            { ...valid, relay: { ...valid.relay, calls: [{ ...call, scope: "child" }] } },
            { ...valid, tokens: 0, costMicros: 0, relay: { ...valid.relay, calls: [
                { ...call, inputTokens: 0, outputTokens: 0, costMicros: 0 },
            ] } },
        ]) {
            expect(() => scoreEvaluation({ ...input, observations: [observation, ...rest] }))
                .toThrow(/passing attempt requires a root relay call/);
        }
        for (const outcome of ["fail", "error", "timeout"] as const) {
            const observed = {
                ...valid, outcome, tokens: 0, costMicros: 0,
                relay: { ...valid.relay, calls: [] },
            };
            const report = scoreEvaluation({ ...input, observations: [observed, ...rest] });
            const arm = report.arms[valid.arm];
            expect(arm.n).toBe(4);
            expect(arm.passes).toBe(3);
            expect(arm.failures[outcome]).toBe(1);
        }
    });

    test("rejects prior protocol, ambiguous run roles and mixed stage or run rows", () => {
        const input = example();
        expect(() => scoreEvaluation({
            ...input, manifest: { ...input.manifest, protocol: "codedive.harness-metric.v1" },
        })).toThrow(/v2 protocol/);
        expect(() => scoreEvaluation({
            ...input, manifest: { ...input.manifest, runRole: "replay" },
        })).toThrow(/runRole does not match/);
        const [first, ...rest] = input.observations;
        for (const update of [{ stage: "held_out" }, { runId: "another-pilot" }]) {
            expect(() => scoreEvaluation({
                ...input, observations: [{ ...first, ...update }, ...rest],
            })).toThrow(/stage or run ID differs/);
        }
    });

});

test("only verified cleanup can explain a late fail or error", () => {
    for (const outcome of ["fail", "error"] as const) {
        const input = example();
        const row = input.observations[0]!;
        row.outcome = outcome;
        row.timeMs = LIMITS.timeMs + 37;
        expect(scoreEvaluation(input).guards.budgetCompliant).toBe(false);
        row.postCutoffWork = true;
        expect(scoreEvaluation(input).arms.prime.exceededLimits.timeMs).toBe(1);
        row.postCutoffWork = false;
        const result = scoreEvaluation(input);
        expect(result.guards.budgetCompliant).toBe(true);
        expect(result.arms.prime.failures[outcome]).toBe(1);
        expect(result.arms.prime.meanPenalizedTimeMs).toBe((3_000 + LIMITS.timeMs) / 4);
        expect(result.arms.prime.deadlineReceiptLag).toEqual({ count: 1, maxMs: 37 });
        expect(result.arms.prime.p95ElapsedMs).toBe(LIMITS.timeMs + 37);
        setUsage(row, LIMITS.tokens + 1, LIMITS.costMicros + 1);
        expect(scoreEvaluation(input).arms.prime.exceededLimits).toEqual({ timeMs: 0, tokens: 1, costMicros: 1 });
    }
}, 20_000);

test("cutoff evidence never excuses late success or continued execution", () => {
    const input = example();
    const row = input.observations[0]!;
    row.timeMs = LIMITS.timeMs + 1;
    row.postCutoffWork = false;
    expect(scoreEvaluation(input).guards.budgetCompliant).toBe(false);
    row.postCutoffWork = true;
    for (const outcome of ["pass", "timeout", "fail", "error"] as const) {
        row.outcome = outcome;
        row.timeMs = LIMITS.timeMs - 1;
        expect(scoreEvaluation(input).guards.budgetCompliant).toBe(false);
    }
    expect(() => scoreEvaluation({ ...input, observations: [
        { ...row, postCutoffWork: "false" }, ...input.observations.slice(1),
    ] })).toThrow(/postCutoffWork must be a boolean/);
}, 20_000);

test("one millisecond above the exact primary threshold qualifies", () => {
    const input = example();
    for (const row of input.observations) row.timeMs = row.arm === "on" ? 200 : 338;
    input.observations[0]!.timeMs++;
    const report = scoreEvaluation(input);
    expect(report.point.primaryMeetsTarget).toBe(true);
    expect(report.point.ratios.onVsPrime).toBeGreaterThan(1.30);
    expect(report.bootstrap.primaryBelowTargetDraws).toBe(0);
});

test("revision 7 amends the exact revision 6 bytes and changes the relay policy", () => {
    expect(protocol.revision).toBe(7);
    expect(protocol.amends_sha256).toBe("30ccceac76170b0ccb13406fc8a065d5a01d6073e0817bfdb80814de3f81e1d8");
    expect(relayPolicySha256).not.toBe("ace79eaa114ac636ce7dde6b472f85e3b0d8ac40c58e4b1ef371ac7cf27f9b10");
    expect(protocol.controller.inputBytesPerToken).toBe(1);
    expect(() => policySha256({ ...tariff, inputBytesPerToken: 2 })).toThrow();
});

test("Rule G verifies ceiling charges even when observation totals match a forged receipt", () => {
    const input = example();
    const row = input.observations[0]!;
    const settled = row.relay.calls[0]!;
    const reservation = { requestBytes: 90, outputLimit: 10, tariff };
    const estimate = { ...settled, callId: "interrupted", estimated: true, inputTokens: 90, outputTokens: 10, reservation };
    row.relay.calls = [estimate, settled];
    row.tokens = 200;
    row.costMicros = 50;
    for (const outcome of ["pass", "fail", "error", "timeout"] as const) {
        row.outcome = outcome;
        const report = scoreEvaluation(input);
        expect(report.guards.budgetCompliant).toBe(true);
        expect(report.arms.prime.relaySummary.estimatedCalls).toBe(1);
    }
    row.outcome = "pass";
    for (const change of [
        { costMicros: 24 }, { costMicros: 0 }, { inputTokens: 89 }, { outputTokens: 9 },
        { cachedInputTokens: 1 }, { cacheWriteTokens: 1 }, { reservation: undefined },
        { reservation: { ...reservation, requestBytes: 91 } },
        { reservation: { ...reservation, outputLimit: 11 } },
        { reservation: { ...reservation, tariff: { ...tariff, model: "different" } } },
        { estimated: false },
    ]) {
        const forged = { ...estimate, ...change };
        row.relay.calls = [forged, settled];
        row.tokens = 100 + forged.inputTokens + forged.outputTokens;
        row.costMicros = 25 + forged.costMicros;
        expect(() => scoreEvaluation(input)).toThrow(/reservation/);
    }
    row.relay.calls = [estimate];
    row.tokens = 100;
    row.costMicros = 25;
    expect(() => scoreEvaluation(input)).toThrow(/root relay call/);
    row.outcome = "fail";
    row.timeMs = LIMITS.timeMs + 1;
    row.postCutoffWork = false;
    expect(scoreEvaluation(input).guards.budgetCompliant).toBe(false);
});

test("unpriced cache writes invalidate settled and estimated calls independently of budget headroom", () => {
    const input = example();
    const row = input.observations[0]!;
    const settled = row.relay.calls[0]!;
    const reservation = { requestBytes: 90, outputLimit: 10, tariff };
    const child = { ...settled, scope: "child" as const, callId: "child", estimated: true,
        inputTokens: 90, outputTokens: 10, reservation };
    row.tokens = 200;
    row.costMicros = 50;
    row.relay.calls = [{ ...settled, ttl_12h_tokens: 0 }, child];
    expect(scoreEvaluation(input).guards.budgetCompliant).toBe(true);
    for (const calls of [
        [{ ...settled, ttl_12h_tokens: 1 }, child],
        [settled, { ...child, ttl_12h_tokens: 1 }],
    ]) {
        row.relay.calls = calls;
        expect(() => scoreEvaluation(input)).toThrow(/unpriced ttl_12h_tokens/);
        expect(() => validatePartialRun({ manifest: input.manifest, observations: [row] })).toThrow(/ttl_12h_tokens/);
    }
    for (const value of [-1, 0.5, "0", false, null, Number.MAX_SAFE_INTEGER + 1]) {
        const bad = { ...row, relay: { ...row.relay, calls: [settled, { ...child, ttl_12h_tokens: value }] } };
        expect(() => validatePartialRun({ manifest: input.manifest, observations: [bad] })).toThrow(/ttl_12h_tokens.*safe integer/);
    }
});

test("partial and complete scoring reject unknown estimates and unreceipted HTTP failures even with exact totals", () => {
    const input = example();
    const row = input.observations[0]!;
    row.outcome = "error";
    const call = row.relay.calls[0]!;
    const reservation = { requestBytes: 85, outputLimit: 20, tariff };
    const estimate = { ...call, inputTokens: 85, outputTokens: 20, costMicros: 27, estimated: true, reservation };
    const billed = { ...call, failed: true, httpStatus: 503, inputTokens: 7, costMicros: 2, reservation };
    const zero = { ...call, failed: true, inputTokens: 0, costMicros: 0 };
    for (const score of [validatePartialRun, scoreEvaluation]) {
        for (const bad of [
            { ...estimate, unknownUsage: true }, { ...estimate, failed: true }, { ...estimate, httpStatus: 200 },
            { ...estimate, failed: true, httpStatus: 502 }, { ...billed, unknownUsage: true },
            { ...zero, httpStatus: 429 }, { ...zero, httpStatus: 503 }, { ...zero, httpStatus: 429, reservation },
            { ...billed, reservation: undefined }, { ...billed, failed: false }, { ...billed, httpStatus: 200 },
            { ...billed, costMicros: 1 }, { ...billed, inputTokens: 86, costMicros: 18 },
            { ...billed, reservation: { ...reservation, tariff: { ...tariff, model: "different" } } },
        ]) {
            row.relay.calls = [bad];
            row.tokens = bad.inputTokens + bad.outputTokens;
            row.costMicros = bad.costMicros;
            expect(() => score(input)).toThrow(/calls\[0\]/);
        }
        row.relay.calls = [estimate];
        row.tokens = 105;
        row.costMicros = 27;
        score(input);
        row.relay.calls = [billed];
        row.tokens = 7;
        row.costMicros = 2;
        score(input);
        row.outcome = "pass";
        expect(() => score(input)).toThrow(/root relay call/);
        row.outcome = "error";
    }
});

test("billed HTTP calls, timeout estimates and cache writes retain exact ledger totals", () => {
    const input = example();
    const row = input.observations[0]!;
    const call = row.relay.calls[0]!;
    const failed = { ...call, callId: "http-error", failed: true, httpStatus: 429, inputTokens: 10,
        cachedInputTokens: 5, outputTokens: 2, costMicros: 2, reservation: { requestBytes: 90, outputLimit: 10, tariff } };
    row.relay.calls = [{ ...call, cachedInputTokens: 30, cacheWriteTokens: 70 }, failed];
    row.tokens += 12;
    row.costMicros += 2;
    validatePartialRun(input);
    expect(scoreEvaluation(input).arms.prime.relaySummary.failedCalls).toBe(1);
    for (const bad of [
        { ...failed, inputTokens: 1 }, { ...failed, httpStatus: 200 }, { ...failed, failed: "true" },
        { ...call, cacheWriteTokens: 101 }, { ...call, cacheWriteTokens: -1 },
        { ...call, cachedInputTokens: 70, cacheWriteTokens: 31 }, { ...call, estimated: true, inputTokens: 90, outputTokens: 10 },
    ]) {
        row.relay.calls = [bad as typeof call];
        expect(() => scoreEvaluation(input)).toThrow();
    }
    row.outcome = "timeout";
    row.timeMs = LIMITS.timeMs + 25;
    row.relay.calls = [{ ...call, estimated: true, inputTokens: 90, outputTokens: 10,
        reservation: { requestBytes: 90, outputLimit: 10, tariff } }, failed];
    row.relay.refusedCallsAfterCutoff = 2;
    const report = scoreEvaluation(input);
    expect(report.guards.budgetCompliant).toBe(true);
    expect(report.arms.prime).toMatchObject({ totalTokens: "412", totalCostMicros: "102",
        relaySummary: { failedCalls: 1, estimatedCalls: 1, refusedCallsAfterCutoff: 2 } });
    row.relay.refusedCallsAfterCutoff = -1;
    expect(() => scoreEvaluation(input)).toThrow(/refusedCallsAfterCutoff/);
});
