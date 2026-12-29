import { expect, test } from "bun:test";
import { measureThresholds } from "./check";
import { ARMS, type ManifestTask, type ScoreInput } from "./score";

function cohort(): ScoreInput {
    const tasks: ManifestTask[] = Array.from({ length: 134 }, (_, i) => ({
        taskId: "synthetic-" + i,
        stratum: i % 2 ? "prime_envs" : "harbor",
        seeds: [0, 1, 2, 3, 4],
    }));
    return {
        manifest: { environmentId: "synthetic", tasks },
        observations: tasks.flatMap(({ taskId, stratum, seeds }) => seeds.flatMap(seed =>
            ARMS.map(arm => ({
                taskId, stratum, arm, seed, environmentId: "synthetic", outcome: "pass" as const,
                tokens: 40, costMicros: 100, timeMs: arm === "on" ? 3000 : 12000,
            })),
        )),
    };
}

test("a full synthetic cohort can meet only the numerical conditions", () => {
    const result = measureThresholds(cohort());
    expect(result.report.attempts).toBe(2680);
    expect(result.numericConditionsMet).toBe(true);
    expect(result.independentAcceptance).toBe("UNVERIFIED");
});

test("an observed quality decline blocks a passing score and confidence bound", () => {
    const data = cohort();
    const trial = data.observations.find(row => row.arm === "on")!;
    trial.outcome = "timeout";
    const result = measureThresholds(data);
    expect(result.report.point.ratios.onVsPrime).toBeGreaterThan(1.30);
    expect(result.report.bootstrap.ratios.onVsPrime.lowerBound).toBeGreaterThan(1.30);
    expect(result.numericConditionsMet).toBe(false);
    expect(result.failures).toContain("onMinusPrime observed decline");
});

test("a complete but undersized cohort cannot meet the evidence rule", () => {
    const data = cohort();
    const small = {
        manifest: { ...data.manifest, tasks: data.manifest.tasks.slice(0, 2) },
        observations: data.observations.slice(0, 40),
    };
    const result = measureThresholds(small);
    expect(result.failures).toContain("cohort size or seed count mismatch");
    expect(result.failures).toContain("insufficient Prime passes");
});
