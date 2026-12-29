// Apply only the numerical conditions. Provenance, fallback, parity and review
// cannot be inferred from data supplied by the benchmark runner.
import { scoreEvaluation, type ScoreInput } from "./score";
import protocol from "./protocol.json";

export function measureThresholds(run: ScoreInput) {
    const report = scoreEvaluation(run);
    const { guards, point, bootstrap, strata } = report;
    const rules = protocol.requirements;
    const failures: string[] = [];
    if (strata.harbor.tasks !== protocol.units.harbor ||
        strata.prime_envs.tasks !== protocol.units.prime_envs ||
        run.manifest.tasks.some(task => task.seeds.length !== protocol.units.seeds_per_task)) {
        failures.push("cohort size or seed count mismatch");
    }
    if (!guards.budgetCompliant) failures.push("budget exceeded");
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
    return {
        numericConditionsMet: failures.length === 0,
        failures,
        independentAcceptance: "UNVERIFIED",
        report,
    };
}

if (import.meta.main) {
    try {
        const path = process.argv[2];
        if (!path || process.argv.length !== 3) throw Error("Usage: bun bench/c02-scorer/check.ts run.json");
        const result = measureThresholds(await Bun.file(path).json());
        console.log(JSON.stringify(result, null, 2));
        if (!result.numericConditionsMet) process.exitCode = 1;
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Invalid input");
        process.exitCode = 2;
    }
}
