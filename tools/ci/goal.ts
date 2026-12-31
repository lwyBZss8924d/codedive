// Offline structural validation for the repository's public goal_contract.v1.
const defaultContract = new URL("../../workspace/harness-config/goal-contract.json", import.meta.url);

const requiredValues = {
    schema_version: "goal_contract.v1",
    goal_id: "codedive-self-goal-v1",
    risk_class: "high",
    scope_level: "project",
    approval_policy_id: "default",
    parent_contract_digest: null,
    hitl_required: true,
} as const;

const requiredLists = {
    workspace_roots: { exact: true, items: ["."] },
    allowed_mutations: {
        exact: true,
        items: [
            "assigned files in isolated feature worktrees",
            "bounded test outputs in designated scratch paths",
        ],
    },
    terminal_claims: {
        items: [
            "ENV_READY",
            "PROCESS_READY",
            "independently replayable first slice",
            "0.1 parity and client speed accepted",
            "0.2 swarm quality and efficiency accepted",
            "standalone delivery verified",
        ],
    },
    prohibited_statuses: {
        items: [
            "self-accepted",
            "premature-release",
            "unverified-runtime-as-pass",
            "missing-samples-excluded",
            "unbounded-cost",
        ],
    },
    required_evidence: {
        items: [
            "verified role mapping, independent reviews and source identity",
            "actual Linux guest, compiler, upstream and native smoke logs",
            "argv, distinct streams, status, timeout, cancellation and reaping",
            "Prime release trace and actual model run",
            "post-exit event replay",
            "precommitted scoring, raw data and paired uncertainty",
            "independent review and repository facts",
            "resource disposition and cost",
        ],
    },
    required_gates: {
        items: [
            "cross-host-election",
            "env-ready",
            "process-ready",
            "prime-baseline",
            "replay",
            "rattle-proof-completeness",
            "proof-mutation-refusal",
            "pure-rattle-parity",
            "self-hosted-dogfood",
            "speed-target-frozen-and-met",
            "standalone-rattle-delivery",
            "bitter-lesson-swarm",
            "swarm-score-ge-1.30-no-quality-loss",
            "four-distinct-seats",
            "clean-build-and-delivery",
        ],
    },
    independent_roles: { items: ["pm-header", "pr-verifier", "delivery-reviewer"] },
    terminal_authority_types: { exact: true, items: ["direct_human_hitl"] },
} satisfies Record<string, { items: readonly string[]; exact?: boolean }>;

const fields = new Set(["objective", ...Object.keys(requiredValues), ...Object.keys(requiredLists)]);

export function validateGoalContract(input: unknown): string[] {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        return ["GoalContract must be a JSON object."];
    }
    const contract = input as Record<string, unknown>;
    const errors: string[] = [];
    if (Object.keys(contract).some(key => !fields.has(key))) {
        errors.push("GoalContract contains an unknown property.");
    }

    const objective = contract.objective;
    if (typeof objective !== "string" || objective.trim().length === 0) {
        errors.push("objective must be a nonblank string.");
    }
    for (const [field, expected] of Object.entries(requiredValues)) {
        if (contract[field] !== expected) {
            errors.push(`${field} must be ${JSON.stringify(expected)}.`);
        }
    }
    for (const [field, rule] of Object.entries(requiredLists)) {
        const items = contract[field];
        if (!Array.isArray(items) || !items.every(item => typeof item === "string" && item.trim().length > 0)) {
            errors.push(`${field} must be an array of nonblank strings.`);
            continue;
        }
        const unique = new Set(items);
        if (unique.size !== items.length) errors.push(`${field} contains duplicate entries.`);
        for (const item of rule.items) {
            if (!unique.has(item)) errors.push(`${field} must include ${JSON.stringify(item)}.`);
        }
        if ("exact" in rule && rule.exact && items.length !== rule.items.length) {
            errors.push(`${field} must contain exactly the documented Codedive entries.`);
        }
    }
    return errors;
}

async function main(args: string[]): Promise<number> {
    if (args.length > 1) {
        console.error("Run bun tools/ci/goal.ts [file].");
        return 2;
    }

    let contract: unknown;
    try {
        contract = await Bun.file(args[0] ?? defaultContract).json();
    } catch {
        console.error("Could not read the selected GoalContract as JSON.");
        return 2;
    }

    const errors = validateGoalContract(contract);
    if (errors.length > 0) {
        for (const error of errors) console.error(error);
        return 1;
    }
    console.log("GoalContract schema and Codedive acceptance requirements verified.");
    return 0;
}

if (import.meta.main) {
    process.exitCode = await main(process.argv.slice(2));
}
