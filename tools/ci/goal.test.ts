import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import publicContract from "../../workspace/harness-config/goal-contract.json";
import milestones from "../../workspace/harness-config/milestones.json";
import { validateGoalContract } from "./goal";

const cli = fileURLToPath(new URL("./goal.ts", import.meta.url));
const contractFile = fileURLToPath(
    new URL("../../workspace/harness-config/goal-contract.json", import.meta.url),
);

test("validates the public GoalContract and permits order-independent additions", () => {
    expect(validateGoalContract(publicContract)).toEqual([]);
    expect(validateGoalContract({
        ...publicContract,
        required_gates: [...publicContract.required_gates].reverse().concat("additional-public-check"),
    })).toEqual([]);
});

test("requires each acceptance gate independently", () => {
    expect(publicContract.required_gates).toContain("speed-target-frozen-and-met");
    expect(publicContract.required_gates).toContain("swarm-score-ge-1.30-no-quality-loss");
    for (const missing of publicContract.required_gates) {
        const errors = validateGoalContract({
            ...publicContract,
            required_gates: publicContract.required_gates.filter(gate => gate !== missing),
        });
        expect(errors).toContain(`required_gates must include "${missing}".`);
    }
});

test("milestones cover all three pillars and keep hillclimb after acceptance", () => {
    const gates = milestones.sprints.flatMap(sprint => Object.keys(sprint.gate_cards));
    expect(gates.sort()).toEqual([...publicContract.required_gates].sort());
    const client = milestones.sprints.find(sprint => sprint.scope === "codedive-0-1")!;
    const cards = client.gate_cards;
    expect(cards["rattle-proof-completeness"]).toContain("C01-RATTLE-PROOF-HARNESS");
    expect(cards["proof-mutation-refusal"]).toContain("C01-PROOF-MUTATION-GATE");
    expect(cards["self-hosted-dogfood"]).toContain("C01-DOGFOOD");
    expect(cards["standalone-rattle-delivery"]).toContain("REVIEW-SEATS");
    expect(cards["speed-target-frozen-and-met"]).toEqual([
        "C01-TARGET-PROPOSAL", "C01-METRICS-FREEZE-V5", "C01-BENCH-GATE",
    ]);
    expect(cards["pure-rattle-parity"]).toContain("C01-PROTOCOL-PARITY");
    expect(client.post_acceptance).toContain("C01-HILLCLIMB");
    expect(Object.values(cards).flat()).not.toContain("C01-HILLCLIMB");
    const swarm = milestones.sprints.find(sprint => sprint.scope === "codedive-0-2")!;
    expect(swarm.gate_cards["bitter-lesson-swarm"]).toContain("C02-BITTER-LESSON-SWARM");
});

test("the public contract retains the ratified minimums and human control of 0.2 changes", () => {
    const evidence = publicContract.required_evidence.join("\n");
    for (const rule of [
        "PF-T1", "PF-T2", "PF-T3", "PF-T4", "upward-only", "non-founder", "K1..K8",
        ">= 36 proved #[total]", ">= 72 dual-polarity", "67/67", "128 commands", "20 events", "11 errors",
        "12/12", ">= 5/4", "95% LCB > 1.00x", "floors >= 1/1", "peak tree RSS <= Prime", "< 10 MiB",
        "1.05 * Prime p95", "0.95 * Prime p05", "air-gapped", "BL-01", "BL-02", "BL-03", "BL-04", "BL-05",
        "BL-06", "<= 1500 UTF-8 bytes", ">= 1.30x for point and one-sided 95% LCB", "P_ON >= P_Prime",
    ]) expect(evidence).toContain(rule);
    expect(publicContract.objective).toContain("10.0x version 1 reference without gating");
    expect(publicContract.objective).toContain("written direct_human_hitl order");
});

test("rejects malformed, ambiguous and unrecognized schema fields", () => {
    expect(validateGoalContract(null)).toEqual(["GoalContract must be a JSON object."]);
    const errors = validateGoalContract({
        ...publicContract,
        schema_version: "goal_contract.v2",
        objective: "  ",
        prohibited_statuses: [false],
        required_gates: [...publicContract.required_gates, "env-ready"],
        unknown_property: "unused",
    });
    expect(errors).toContain('schema_version must be "goal_contract.v1".');
    expect(errors).toContain("objective must be a nonblank string.");
    expect(errors).toContain("prohibited_statuses must be an array of nonblank strings.");
    expect(errors).toContain("required_gates contains duplicate entries.");
    expect(errors).toContain("GoalContract contains an unknown property.");
});

test("preserves checkout-local scope and standalone acceptance", () => {
    const errors = validateGoalContract({
        ...publicContract,
        workspace_roots: ["/other/workspace", "."],
        parent_contract_digest: "sha256:" + "0".repeat(64),
        terminal_claims: publicContract.terminal_claims.filter(claim => claim !== "standalone delivery verified"),
    });
    expect(errors).toContain("workspace_roots must contain exactly the documented Codedive entries.");
    expect(errors).toContain("parent_contract_digest must be null.");
    expect(errors).toContain('terminal_claims must include "standalone delivery verified".');
});

test("preserves human terminal authority and independent verification", () => {
    const errors = validateGoalContract({
        ...publicContract,
        approval_policy_id: "other-policy",
        hitl_required: false,
        terminal_authority_types: ["direct_human_hitl", "delegated_hitl"],
        independent_roles: ["pm-header", "pr-verifier"],
        required_evidence: [],
        prohibited_statuses: publicContract.prohibited_statuses.filter(status => status !== "self-accepted"),
        allowed_mutations: [...publicContract.allowed_mutations, "any checkout"],
    });
    expect(errors).toContain('approval_policy_id must be "default".');
    expect(errors).toContain("hitl_required must be true.");
    expect(errors).toContain("terminal_authority_types must contain exactly the documented Codedive entries.");
    expect(errors).toContain('independent_roles must include "delivery-reviewer".');
    expect(errors).toContain('required_evidence must include "precommitted scoring, raw data and paired uncertainty".');
    expect(errors).toContain('prohibited_statuses must include "self-accepted".');
    expect(errors).toContain("allowed_mutations must contain exactly the documented Codedive entries.");
});

test("the CLI uses its public checkout when started outside it and accepts an explicit file", () => {
    for (const args of [[], [contractFile]]) {
        const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd: "/", env: {} });
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString()).toContain("schema and Codedive acceptance requirements verified");
    }
});

test("the CLI returns nonzero for a file that cannot be parsed as JSON", () => {
    const result = Bun.spawnSync([process.execPath, cli, cli], { cwd: "/", env: {} });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("Could not read the selected GoalContract as JSON.");
});
