import { expect, test } from "bun:test";
import { cohortSha256, manifestSha256, measureThresholds, preflightHeldOut, type HeldOutEvidence } from "./check";
import { ARMS, LIMITS, PROTOCOL, type ManifestTask, type RunRole, type ScoreInput, type Stage } from "./score";
import { policySha256 } from "./tariff";

const tariff = { model: "fixture", maxInputTokens: 30, inputMicrosPerMillion: 2_500_000,
    cachedMicrosPerMillion: 2_500_000, outputMicrosPerMillion: 2_500_000 };
const relayPolicySha256 = policySha256(tariff);
const capForPrimaryAndReplay = 2_680_000_000;

function run(stage: Stage, runRole: RunRole, tasksOverride?: ManifestTask[]): ScoreInput {
    const runId = `synthetic-${runRole}`;
    const environmentId = `synthetic-${runRole}-environment`;
    const length = stage === "pilot" ? 12 : 134;
    const prefix = stage === "pilot" ? "synthetic-pilot" : "synthetic-held";
    const seeds = stage === "pilot" ? [0] : [0, 1, 2, 3, 4];
    const tasks: ManifestTask[] = tasksOverride ?? Array.from({ length }, (_, index) => ({
        taskId: `${prefix}-${index}`,
        stratum: index % 2 === 0 ? "harbor" : "prime_envs",
        seeds,
    }));
    return {
        manifest: { protocol: PROTOCOL, stage, runRole, runId, environmentId, tasks, relayPolicySha256 },
        observations: tasks.flatMap(({ taskId, stratum, seeds }) => seeds.flatMap(seed => ARMS.map(arm => ({
            taskId, stratum, arm, seed, environmentId, stage, runId,
            outcome: "pass" as const, tokens: 40, costMicros: 100, timeMs: arm === "on" ? 3000 : 12000,
            relay: { policySha256: relayPolicySha256, enforcedCostCapMicros: LIMITS.costMicros, calls: [
                { callId: `${runId}/${taskId}/${seed}/${arm}`, scope: "root" as const,
                    inputTokens: 30, cachedInputTokens: 20, outputTokens: 10, costMicros: 100 },
            ] },
        })))),
    };
}

function sha256(text: string): string {
    return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function pinned(primary: ScoreInput, replay: ScoreInput): HeldOutEvidence {
    const primaryRun = JSON.stringify(primary);
    return { ...approved(primary, undefined, replay), primaryRun, trustedPrimaryRunSha256: sha256(primaryRun) };
}

function approved(
    primary: ScoreInput, pilot = run("pilot", "diagnostic"), replay = run("held_out", "replay"),
    override: Record<string, unknown> = {},
): HeldOutEvidence {
    const pilotRun = JSON.stringify(pilot);
    const budgetApproval = JSON.stringify({
        schema: "codedive.harness-budget-approval.v2",
        stage: "held_out",
        status: "approved",
        approvedMaxCostMicros: capForPrimaryAndReplay,
        relayPolicySha256,
        pilotRunSha256: sha256(pilotRun),
        heldOutCohortSha256: cohortSha256(primary.manifest),
        heldOutManifestSha256: {
            primary: manifestSha256(primary.manifest), replay: manifestSha256(replay.manifest),
        },
        ...override,
    });
    // Synthetic fixture for an out-of-band pin. The scorer never creates an approval.
    return { pilotRun, budgetApproval, trustedBudgetApprovalSha256: sha256(budgetApproval) };
}

test("a late timeout receipt fails one attempt and preserves evidence for both stages", () => {
    const pilot = run("pilot", "diagnostic");
    const prime = pilot.observations.find(o => o.arm === "prime")!;
    prime.outcome = "timeout";
    prime.timeMs = LIMITS.timeMs + 37;
    const report = measureThresholds(pilot);
    expect(report.pilotComplete).toBe(true);
    expect(report.report.arms.prime).toMatchObject({
        passes: 11, n: 12, failures: { timeout: 1, overBudget: 0 },
        meanPenalizedTimeMs: (11 * 12000 + LIMITS.timeMs) / 12,
        deadlineReceiptLag: { count: 1, maxMs: 37 },
        p95ElapsedMs: LIMITS.timeMs + 37,
    });
    const primary = run("held_out", "primary");
    const evidence = approved(primary, pilot);
    expect(preflightHeldOut(primary.manifest, evidence).evidenceBindingsValid).toBe(true);
    primary.observations[0]!.outcome = "timeout";
    primary.observations[0]!.timeMs = LIMITS.timeMs + 37;
    const result = measureThresholds(primary, evidence);
    expect(result.report.guards.budgetCompliant).toBe(true);
    expect(result.report.arms.prime.failures.timeout).toBe(1);
    expect(result.report.arms.prime.n).toBe(670);
}, 20_000);

test("late timeout accounting cannot excuse charged child usage or a late pass", () => {
    const pilot = run("pilot", "diagnostic");
    const first = pilot.observations[0]!;
    first.timeMs = LIMITS.timeMs + 37;
    expect(measureThresholds(pilot).pilotComplete).toBe(false);
    first.outcome = "timeout";
    first.costMicros = LIMITS.costMicros + 1;
    first.relay.calls[0]!.costMicros = first.costMicros;
    const result = measureThresholds(pilot);
    expect(result.pilotComplete).toBe(false);
    expect(result.report.arms.prime.exceededLimits.costMicros).toBe(1);
    expect(result.report.arms.prime.observedOutcomes.timeout).toBe(1);
    expect(result.report.arms.prime.deadlineReceiptLag.maxMs).toBe(37);
}, 20_000);

test("the complete balanced pilot is diagnostic and never eligible for the numerical claim", () => {
    const data = run("pilot", "diagnostic");
    const result = measureThresholds(data);
    expect(result.stage).toBe("pilot");
    expect(result.report.attempts).toBe(48);
    expect(result.report.strata.harbor.tasks).toBe(6);
    expect(result.report.strata.prime_envs.tasks).toBe(6);
    expect(result.report.point.ratios.onVsPrime).toBeGreaterThan(1.30);
    expect(result.failures).toEqual([]);
    expect(result.pilotComplete).toBe(true);
    expect(result.numericConditionsMet).toBe(false);
    expect(result.independentAcceptance).toBe("UNVERIFIED");
    const wrongStage = measureThresholds(data, approved(run("held_out", "primary")));
    expect(wrongStage.pilotComplete).toBe(false);
    expect(wrongStage.failures).toContain("held-out approval evidence cannot be used for a pilot");
}, 20_000);

test("full held-out primary and replay reach only numerical conditions with pinned disjoint evidence", () => {
    const primary = run("held_out", "primary");
    const replay = run("held_out", "replay");
    const evidence = pinned(primary, replay);
    for (const data of [primary, replay]) {
        const result = measureThresholds(data, evidence);
        expect(result.stage).toBe("held_out");
        expect(result.report.attempts).toBe(2680);
        expect(result.pilotComplete).toBe(false);
        expect(result.numericConditionsMet).toBe(true);
        expect(result.independentAcceptance).toBe("UNVERIFIED");
        expect(result.evidenceBinding?.requiredBudgetMicros).toBe(capForPrimaryAndReplay);
    }
}, 20_000);

function timedPrimary(primeMs: number, onMs: number) {
    const primary = run("held_out", "primary");
    for (const row of primary.observations) row.timeMs = row.arm === "on" ? onMs : primeMs;
    return primary;
}

test("equal pass rates at 338/200 and 1352/800 meet both inclusive 1.30 gates", () => {
    for (const [primeMs, onMs] of [[338, 200], [1352, 800]]) {
        const primary = timedPrimary(primeMs, onMs);
        const result = measureThresholds(primary, approved(primary));
        expect(result.failures).toEqual([]);
        expect(result.numericConditionsMet).toBe(true);
        expect(result.independentAcceptance).toBe("UNVERIFIED");
    }
}, 20_000);

test("the 500th draw must meet the target even when the point passes", () => {
    for (const [base, below] of [[13_125, 499], [13_124, 500]] as const) {
        const primary = timedPrimary(base, 20_000);
        for (const row of primary.observations) {
            if (row.arm === "prime") row.timeMs += 4 * Number(row.taskId.split("-").at(-1)) ** 2;
        }
        const result = measureThresholds(primary, approved(primary));
        expect(result.report.point.primaryMeetsTarget).toBe(true);
        expect(result.report.bootstrap.primaryBelowTargetDraws).toBe(below);
        expect(result.report.bootstrap.primaryLowerMeetsTarget).toBe(below < 500);
        expect(result.numericConditionsMet).toBe(below < 500);
        expect(result.failures).toEqual(below < 500 ? [] : ["primary confidence bound absent or below target"]);
    }
}, 20_000);

test("Rule G allows an in-budget retry and rejects a re-pinned undercharged pilot", () => {
    const pilot = run("pilot", "diagnostic");
    const primary = run("held_out", "primary");
    const row = pilot.observations[0]!;
    const settled = row.relay.calls[0]!;
    const estimate = { ...settled, callId: "broken", cachedInputTokens: 0, estimated: true,
        reservation: { tariff, requestBytes: 150, outputLimit: 10 } };
    row.relay.calls = [estimate, settled];
    row.tokens *= 2;
    row.costMicros *= 2;
    expect(measureThresholds(pilot).pilotComplete).toBe(true);
    expect(preflightHeldOut(primary.manifest, approved(primary, pilot)).evidenceBindingsValid).toBe(true);
    estimate.costMicros--;
    row.costMicros--;
    expect(() => preflightHeldOut(primary.manifest, approved(primary, pilot))).toThrow(/full reservation/);
});

test("a one-unit shortfall in the paired totals fails both 1.30 gates", () => {
    const primary = timedPrimary(304_200, 180_000);
    primary.observations.find(row => row.stratum === "prime_envs" && row.arm === "prime")!.timeMs += 49;
    primary.observations.find(row => row.stratum === "prime_envs" && row.arm === "on")!.timeMs += 29;
    const total = (arm: string) => primary.observations.filter(row => row.arm === arm)
        .reduce((sum, row) => sum + BigInt(row.timeMs), 0n);
    expect(100n * total("prime") - 169n * total("on")).toBe(-1n);
    const result = measureThresholds(primary, approved(primary));
    expect(result.numericConditionsMet).toBe(false);
    expect(result.failures).toEqual([
        "primary point estimate absent or below target",
        "primary confidence bound absent or below target",
    ]);
    // This seed belongs to the first sorted Prime Envs task. Exactly
    // 6,431 of the 10,000 seeded draws include that cluster at least once.
    expect(result.report.bootstrap.primaryBelowTargetDraws).toBe(6431);
}, 20_000);

test("the sub-millisecond rounding counterexample cannot enter the numerical gate", () => {
    const primary = timedPrimary(304_200, 180_000);
    primary.observations.find(row => row.stratum === "prime_envs" && row.arm === "prime")!.timeMs += 0.000049;
    primary.observations.find(row => row.stratum === "prime_envs" && row.arm === "on")!.timeMs += 0.000029;
    const evidence = approved(primary);
    expect(() => measureThresholds(primary, evidence)).toThrow(/timeMs.*safe integer/);
}, 20_000);

test("held-out preflight checks bindings before observations exist and grants no run authority", () => {
    const primary = run("held_out", "primary");
    const evidence = approved(primary);
    const result = preflightHeldOut(primary.manifest, evidence);
    expect(result.evidenceBindingsValid).toBe(true);
    expect(result.evidenceBinding.manifestSha256).toBe(manifestSha256(primary.manifest));
    expect(result.runAuthority).toBe(false);
    expect(result.independentAcceptance).toBe("UNVERIFIED");
    expect(() => preflightHeldOut(run("pilot", "diagnostic").manifest, evidence)).toThrow(/held-out manifest/);
    expect(() => preflightHeldOut(primary.manifest, { ...evidence, trustedBudgetApprovalSha256: "" }))
        .toThrow(/trusted budget digest/);
    expect(() => preflightHeldOut(primary.manifest, { ...evidence, pilotRun: evidence.pilotRun + " " }))
        .toThrow(/pilot run bytes differ/);
}, 20_000);

test("numerical scores cannot bypass absent, unapproved, altered or insufficient budget evidence", () => {
    const primary = run("held_out", "primary");
    const result = measureThresholds(primary);
    expect(result.report.point.ratios.onVsPrime).toBeGreaterThan(1.30);
    expect(result.numericConditionsMet).toBe(false);
    expect(result.failures).toContain("held-out run requires a completed pilot and externally pinned budget approval");

    const evidence = approved(primary);
    const cases = [
        [{ ...evidence, trustedBudgetApprovalSha256: "" }, /trusted budget digest/],
        [{ ...evidence, budgetApproval: evidence.budgetApproval + "\n" }, /bytes differ from the trusted digest/],
        [approved(primary, undefined, undefined, { status: "pending" }), /approved v2 held-out budget/],
        [approved(primary, undefined, undefined, { stage: "pilot" }), /approved v2 held-out budget/],
        [approved(primary, undefined, undefined, { approvedMaxCostMicros: capForPrimaryAndReplay - 1 }), /primary and replay worst-case/],
        [approved(primary, undefined, undefined, { relayPolicySha256: "b".repeat(64) }), /different relay policy/],
    ] as const;
    for (const [candidate, diagnostic] of cases) {
        const checked = measureThresholds(primary, candidate);
        expect(checked.numericConditionsMet).toBe(false);
        expect(checked.failures.join("\n")).toMatch(diagnostic);
    }
}, 20_000);

test("the approval binds the exact pilot bytes, held-out manifest role and shared replay cohort", () => {
    const primary = run("held_out", "primary");
    const replay = run("held_out", "replay");
    const evidence = approved(primary);
    const alteredPilot = measureThresholds(primary, { ...evidence, pilotRun: evidence.pilotRun + "\n" });
    expect(alteredPilot.numericConditionsMet).toBe(false);
    expect(alteredPilot.failures).toContain("pilot run bytes differ from the budget approval");

    const changedEnvironment = {
        manifest: { ...primary.manifest, environmentId: "relabeled" },
        observations: primary.observations.map(row => ({ ...row, environmentId: "relabeled" })),
    };
    const relabeled = measureThresholds(changedEnvironment, evidence);
    expect(relabeled.numericConditionsMet).toBe(false);
    expect(relabeled.failures.join("\n")).toMatch(/match this run role/);

    const different = replay.manifest.tasks.map((task, index) => index === 0 ?
        { ...task, seeds: [7, 8, 9, 10, 11] } : task);
    const differentReplay = run("held_out", "replay", different);
    const replayWithDrift = measureThresholds(differentReplay, approved(primary, undefined, differentReplay));
    expect(replayWithDrift.numericConditionsMet).toBe(false);
    expect(replayWithDrift.failures).toContain("run does not match the shared primary and replay task/seed cohort");
}, 20_000);

test("gate rejects wrong-stage, incomplete or overrun pilot evidence even when pinned", () => {
    const primary = run("held_out", "primary");
    const pilot = run("pilot", "diagnostic");
    const small = run("pilot", "diagnostic", pilot.manifest.tasks.slice(0, 10));
    const overrun = run("pilot", "diagnostic");
    overrun.observations[0]!.timeMs = LIMITS.timeMs + 1;
    for (const candidate of [run("held_out", "replay"), small, overrun]) {
        const result = measureThresholds(primary, approved(primary, candidate));
        expect(result.numericConditionsMet).toBe(false);
        expect(result.failures).toContain("pilot evidence must be a complete, budget-compliant diagnostic-stage run");
    }
    const incomplete = { ...pilot, observations: pilot.observations.slice(1) };
    expect(measureThresholds(primary, approved(primary, incomplete)).failures.join("\n"))
        .toMatch(/missing prime observation/);
}, 20_000);

test("the stage boundary rejects task overlap, reused run IDs and reused relay call evidence", () => {
    const primary = run("held_out", "primary");
    const pilot = run("pilot", "diagnostic");
    const overlap = run("pilot", "diagnostic", pilot.manifest.tasks.map((task, index) => index === 0 ?
        { ...task, taskId: primary.manifest.tasks[0]!.taskId } : task));
    expect(measureThresholds(primary, approved(primary, overlap)).failures)
        .toContain("pilot and held-out task IDs must be disjoint");

    const reusedRun = {
        manifest: { ...pilot.manifest, runId: primary.manifest.runId },
        observations: pilot.observations.map(row => ({ ...row, runId: primary.manifest.runId })),
    };
    expect(measureThresholds(primary, approved(primary, reusedRun)).failures)
        .toContain("pilot and held-out run IDs must differ");

    const row = primary.observations[0]!;
    row.relay.calls = [pilot.observations[0]!.relay.calls[0]!];
    expect(measureThresholds(primary, approved(primary)).failures)
        .toContain("pilot and held-out runs cannot reuse relay call IDs");
}, 20_000);

test("an observed decline still blocks when the primary ratio and confidence bound pass", () => {
    const data = run("held_out", "primary");
    const trial = data.observations.find(row => row.arm === "on")!;
    trial.outcome = "timeout";
    const result = measureThresholds(data, approved(data));
    expect(result.report.point.ratios.onVsPrime).toBeGreaterThan(1.30);
    expect(result.report.bootstrap.ratios.onVsPrime.lowerBound).toBeGreaterThan(1.30);
    expect(result.numericConditionsMet).toBe(false);
    expect(result.failures).toContain("onMinusPrime observed decline");

    trial.outcome = "pass";
    data.observations.find(row => row.arm === "off")!.outcome = "timeout";
    const offFailure = measureThresholds(data, approved(data));
    expect(offFailure.report.point.passRateDifferences.offMinusPrime).toBeLessThan(0);
    expect(offFailure.numericConditionsMet).toBe(true);
    expect(offFailure.failures).toEqual([]);
}, 20_000);

test("a complete but undersized held-out cohort cannot meet the evidence rule", () => {
    const data = run("held_out", "primary");
    const small = run("held_out", "primary", data.manifest.tasks.slice(0, 2));
    const result = measureThresholds(small, approved(small));
    expect(result.numericConditionsMet).toBe(false);
    expect(result.failures).toContain("cohort size or seed count mismatch for stage");
    expect(result.failures).toContain("insufficient Prime passes");
}, 20_000);

test("replay requires externally pinned primary bytes before preflight", () => {
    const primary = run("held_out", "primary");
    const replay = run("held_out", "replay");
    const evidence = pinned(primary, replay);
    const absent = approved(primary, undefined, replay);
    const reason = "replay requires the primary run and an independently pinned digest";
    expect(() => preflightHeldOut(replay.manifest, absent)).toThrow(reason);
    expect(measureThresholds(replay, absent).failures).toEqual([reason]);
    const damaged = { ...evidence, primaryRun: evidence.primaryRun + "\n" };
    expect(() => preflightHeldOut(replay.manifest, damaged)).toThrow("primary run bytes differ from the trusted digest");
    const wrong = run("held_out", "primary");
    wrong.manifest.environmentId = "different";
    const bytes = JSON.stringify(wrong);
    expect(() => preflightHeldOut(replay.manifest, {
        ...evidence, primaryRun: bytes, trustedPrimaryRunSha256: sha256(bytes),
    })).toThrow("pinned primary does not match the approved primary manifest and cohort");
    expect(preflightHeldOut(replay.manifest, evidence).evidenceBinding.primaryRunSha256)
        .toBe(evidence.trustedPrimaryRunSha256!);
}, 20_000);

test("a role change or even one reused relay ID cannot qualify as an independent replay", () => {
    const primary = run("held_out", "primary");
    const clone = { ...primary, manifest: { ...primary.manifest, runRole: "replay" as const } };
    const copied = pinned(primary, clone);
    expect(() => preflightHeldOut(clone.manifest, copied)).toThrow("primary and replay run IDs must differ");
    expect(measureThresholds(clone, copied).failures).toEqual(["primary and replay run IDs must differ"]);

    const replay = run("held_out", "replay");
    const evidence = pinned(primary, replay);
    const row = replay.observations.at(-1)!;
    row.relay.calls[0]!.callId = primary.observations[0]!.relay.calls[0]!.callId;
    const collision = measureThresholds(replay, evidence);
    expect(collision.numericConditionsMet).toBe(false);
    expect(collision.failures).toEqual(["primary and replay cannot reuse relay call IDs"]);
    for (const [i, sample] of replay.observations.entries()) {
        sample.relay.calls[0]!.callId = primary.observations[i]!.relay.calls[0]!.callId;
    }
    expect(measureThresholds(replay, evidence).failures).toEqual(collision.failures);
}, 20_000);

test("disjoint replay checks the pinned primary budget and pilot call IDs independently", () => {
    const replay = run("held_out", "replay");
    for (const fault of ["budget", "reuse"]) {
        const primary = run("held_out", "primary");
        const row = primary.observations.at(-1)!;
        if (fault === "budget") {
            row.costMicros = LIMITS.costMicros + 1;
            row.relay.calls[0]!.costMicros = row.costMicros;
        } else {
            row.relay.calls[0]!.callId = run("pilot", "diagnostic").observations[0]!.relay.calls[0]!.callId;
        }
        const evidence = pinned(primary, replay);
        const reason = fault === "budget" ? "pinned primary exceeded its budget" : "pilot and primary cannot reuse relay call IDs";
        expect(() => preflightHeldOut(replay.manifest, evidence)).toThrow(reason);
        const result = measureThresholds(replay, evidence);
        expect(result.numericConditionsMet).toBe(false);
        expect(result.failures).toEqual([reason]);
    }
}, 30_000);

test("each held-out run must meet the speed and observed ON quality gates independently", () => {
    const replay = run("held_out", "replay");
    const slow = timedPrimary(168, 100);
    const a = measureThresholds(replay, pinned(slow, replay));
    expect(a.numericConditionsMet).toBe(false);
    expect(a.pinnedPrimaryFailures).toEqual([
        "primary point estimate absent or below target",
        "primary confidence bound absent or below target",
    ]);
    const decline = run("held_out", "primary");
    decline.observations.find(row => row.arm === "on")!.outcome = "fail";
    const b = measureThresholds(replay, pinned(decline, replay));
    expect(b.numericConditionsMet).toBe(false);
    expect(b.pinnedPrimaryFailures).toEqual(["onMinusPrime observed decline"]);
}, 20_000);

test("the pooled margin includes exactly minus five points with paired tasks and both runs", () => {
    const primary = run("held_out", "primary");
    const replay = run("held_out", "replay");
    for (const row of primary.observations) {
        if (row.stratum === "harbor" && row.arm === "off" && row.seed === 0) row.outcome = "fail";
    }
    // Every draw loses 67 OFF passes in the primary and none in replay.
    expect(measureThresholds(primary, approved(primary)).failures).toEqual(["offMinusPrime confidence margin"]);
    replay.observations = [...replay.observations].reverse();
    replay.manifest.tasks = [...replay.manifest.tasks].reverse();
    const result = measureThresholds(replay, pinned(primary, replay));
    expect(result.pooledPassRateDifferenceLowerBounds?.offMinusPrime).toBe(-67 / 1340);
    expect(result.failures).toEqual([]);
    expect(result.numericConditionsMet).toBe(true);

    const oneMore = replay.observations.find(row => row.arm === "off")!;
    oneMore.outcome = "fail";
    const below = measureThresholds(replay, pinned(primary, replay));
    expect(below.pooledPassRateDifferenceLowerBounds!.offMinusPrime).toBeLessThan(-0.05);
    expect(below.failures).toEqual(["offMinusPrime confidence margin"]);
}, 20_000);

test("neighboring attainable per-run confidence margins straddle the guard with equal pass counts", () => {
    for (const [last, expected] of [[[2, 2], -33], [[3, 1], -34]] as const) {
        const primary = timedPrimary(300_000, 3_000);
        const failed = [...Array(8).fill(5), ...last];
        for (const row of primary.observations) {
            if (row.stratum !== "harbor") continue;
            const index = Number(row.taskId.split("-").at(-1));
            const k = failed[Math.floor(index / 4)] ?? 0;
            const first = index % 4 === 0;
            const n = row.arm === "off" ? (first ? Math.floor(k / 2) : Math.ceil(k / 2))
                : (row.arm === "prime" && first) || (row.arm === "on" && !first) ? k : 0;
            if (row.seed < n) row.outcome = "fail";
        }
        const result = measureThresholds(primary, approved(primary));
        for (const arm of ["prime", "off", "on"] as const) expect(result.report.arms[arm].passes).toBe(626);
        expect(result.report.bootstrap.passRateDifferenceLowerBounds.onMinusPrime).toBe(expected / 670);
        expect(result.failures).toEqual(expected === -33 ? [] : ["onMinusPrime confidence margin"]);
    }
}, 20_000);

test("a one-unit overrun in any arm fails a held-out run, inclusive limits stay valid", () => {
    for (const field of ["tokens", "costMicros"] as const) {
        const primary = run("held_out", "primary");
        const row = primary.observations.find(item => item.arm === "prime_high")!;
        const evidence = approved(primary);
        for (const shift of [-1, 0, 1]) {
            row[field] = LIMITS[field] + shift;
            const call = row.relay.calls[0]!;
            if (field === "tokens") call.inputTokens = row.tokens - call.outputTokens;
            else call.costMicros = row.costMicros;
            const result = measureThresholds(primary, evidence);
            expect(result.failures).toEqual(shift > 0 ? ["budget exceeded"] : []);
            expect(result.numericConditionsMet).toBe(shift <= 0);
        }
    }
}, 20_000);

test("four and six seeds per task cannot impersonate the fixed five with the same total", () => {
    const tasks = run("held_out", "primary").manifest.tasks.map((task, index) => ({
        ...task, seeds: index === 0 ? [0, 1, 2, 3] : index === 1 ? [0, 1, 2, 3, 4, 5] : task.seeds,
    }));
    const primary = run("held_out", "primary", tasks);
    const result = measureThresholds(primary, approved(primary));
    expect(result.report.attempts).toBe(2680);
    expect(result.failures).toEqual(["cohort size or seed count mismatch for stage"]);
}, 20_000);

test("preflight checks journaled slots against the pinned primary before spending", () => {
    const primary = run("held_out", "primary");
    const replay = run("held_out", "replay");
    const evidence = pinned(primary, replay);
    const row = replay.observations[0]!;
    expect(preflightHeldOut(replay.manifest, evidence, [row]).evidenceBindingsValid).toBe(true);
    expect(() => preflightHeldOut(replay.manifest, evidence, [row, row])).toThrow(/duplicates/);
    expect(() => preflightHeldOut(replay.manifest, evidence, [{ ...row, postCutoffWork: true }])).toThrow(/budget/);
    row.relay.calls[0]!.callId = primary.observations[0]!.relay.calls[0]!.callId;
    expect(() => preflightHeldOut(replay.manifest, evidence, [row])).toThrow(/reuse relay call IDs/);
}, 20_000);
