import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { ARMS, LIMITS, PROTOCOL, scoreEvaluation, type RunManifest, type RunRole, type ScoreInput } from "../c02-scorer/score";
import { cohortSha256, manifestSha256, measureThresholds, type HeldOutEvidence } from "../c02-scorer/check";
import { policySha256, sha256, startRelay, type Tariff } from "./relay";
import { verifyTrajectory } from "./atif";
import { runAttempt, runMatrix, summarizeLag, type RunConfig } from "./runner";

const tariff: Tariff = {
    model: "fixture", maxInputTokens: 100, maxOutputTokens: 20,
    inputMicrosPerMillion: 2_000_000, cachedMicrosPerMillion: 500_000, outputMicrosPerMillion: 3_000_000,
};
const chatUsage = { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 6 }, completion_tokens: 5,
    completion_tokens_details: { reasoning_tokens: 2 }, total_tokens: 17 };
const responseUsage = { input_tokens: 12, input_tokens_details: { cached_tokens: 6 }, output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 17 };

function upstreamMock(handler: (req: Request) => Response | Promise<Response> = async req => {
    const body = await req.json() as any;
    const chat = new URL(req.url).pathname === "/v1/chat/completions";
    const usage = chat ? chatUsage : responseUsage;
    if (!body.stream) return Response.json({ usage });
    if (chat && !body.stream_options?.include_usage) return new Response(null, { status: 400 });
    const event = chat ? { choices: [], usage } : { type: "response.completed", response: { usage } };
    const bytes = new TextEncoder().encode(': comment\r\ndata: {"delta":"α"}\r\n\r\ndata: ' +
        JSON.stringify(event) + "\r\n\r\ndata: [DONE]\n\n");
    return new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(bytes.slice(0, 28));
            controller.enqueue(bytes.slice(28, -14));
            controller.enqueue(bytes.slice(-14));
            controller.close();
        },
    }), { headers: { "content-type": "text/event-stream" } });
}) {
    return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
}

function post(url: string, body = {}, headers = {}) {
    return fetch(url, { method: "POST", body: JSON.stringify({ model: tariff.model, ...body }), headers });
}

function manifest(runRole: RunRole): RunManifest {
    const stage = runRole === "diagnostic" ? "pilot" : "held_out";
    return { protocol: PROTOCOL, runRole, stage, runId: "mock-" + runRole, environmentId: "isolated-" + runRole,
        relayPolicySha256: policySha256(tariff),
        tasks: Array.from({ length: stage === "pilot" ? 12 : 134 }, (_, index) => ({
            taskId: stage + "-" + index, stratum: index % 2 ? "prime_envs" : "harbor",
            seeds: stage === "pilot" ? [1] : [0, 1, 2, 3, 4],
        })) };
}

// Each invocation is a fresh adapter process. Prime misses one paired seed per held-out task.
const adapter = `
    import { env } from "node:process";
    const [, arm, seed, stratum, task, model] = process.argv;
    if (!task.startsWith("pilot-") && !task.startsWith("held_out-")) process.exit(2);
    if (!["prime_envs","harbor"].includes(stratum) || env.C02_MOCK_UPSTREAM) process.exit(3);
    async function call(base, chat, stream) {
        const route = chat ? "/chat/completions" : "/responses";
        const response = await fetch(base + route, { method: "POST", body: JSON.stringify({ model, stream }) });
        const data = await response.text();
        if (!response.ok || !data.includes("usage") || (stream && !data.includes("[DONE]"))) process.exit(4);
    }
    await call(env.OPENAI_BASE_URL, arm === "prime" || arm === "prime_high", arm === "prime_high");
    const children = arm === "on" ? ["left", "right"] : [];
    await Promise.all(children.map(() => call(env.CODEDIVE_CHILD_BASE_URL, false, true)));
    const step = { step_id: 1, source: "agent", message: "mock", timestamp: new Date().toISOString() };
    const doc = id => ({ schema_version: "ATIF-v1.8", trajectory_id: id, agent: { name: arm, version: "1" },
        steps: [step] });
    const trajectory = JSON.stringify({ ...doc("root"), session_id: env.CODEDIVE_ATTEMPT_ID,
        steps: children.length ? [{ ...step,
            tool_calls: [{tool_call_id:"fork", function_name:"delegate", arguments:{}}],
            observation: {results:[{source_call_id:"fork",
                subagent_trajectory_ref: children.map(trajectory_id => ({ trajectory_id }))}]} }] : [step],
        subagent_trajectories: children.map(doc) });
    await Bun.write("trajectory.json", trajectory);
    await Bun.write("result.json", JSON.stringify({
        outcome: arm === "prime" && seed === "0" ? "fail" : "pass",
        trajectorySha256: new Bun.CryptoHasher("sha256").update(trajectory).digest("hex") }));
`;

function config(role: RunRole, upstream: string): RunConfig {
    const cmd = [process.execPath, "-e", adapter, "{arm}", "{seed}", "{stratum}", "{taskId}", tariff.model];
    return { manifest: manifest(role), relay: { tariff, upstream },
        commands: { prime: cmd, off: cmd, on: cmd, prime_high: cmd } };
}

function approve(pilotRun: string, primary: RunManifest, replay: RunManifest): HeldOutEvidence {
    const budgetApproval = JSON.stringify({
        schema: "codedive.harness-budget-approval.v2", stage: "held_out", status: "approved",
        approvedMaxCostMicros: 2_680_000_000, relayPolicySha256: primary.relayPolicySha256,
        pilotRunSha256: sha256(pilotRun), heldOutCohortSha256: cohortSha256(primary),
        heldOutManifestSha256: { primary: manifestSha256(primary), replay: manifestSha256(replay) },
    });
    return { pilotRun, budgetApproval, trustedBudgetApprovalSha256: sha256(budgetApproval) };
}

test("CLI runs a disjoint replay bound to exact primary bytes and the gate rejects a copied call ID", async () => {
    const mock = upstreamMock();
    const dir = await mkdtemp(join(tmpdir(), "c02-cli-"));
    try {
        const file = join(dir, "config.json");
        const marker = crypto.randomUUID();
        async function invoke(plan: RunConfig, ...args: string[]) {
            await Bun.write(file, JSON.stringify(plan));
            const prefix = join(dir, crypto.randomUUID());
            const path = prefix + ".json";
            const audit = prefix + ".jsonl";
            const cli = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), file, ...args], {
                env: { PATH: env.PATH, C02_MOCK_UPSTREAM: marker }, stdout: Bun.file(path), stderr: Bun.file(audit),
            });
            const code = await cli.exited;
            return { code, path, bytes: await Bun.file(path).text(), audit: await Bun.file(audit).text() };
        }
        const pilot = config("diagnostic", mock.url.origin);
        pilot.relay.keyVariable = "C02_MOCK_UPSTREAM";
        const { code, bytes, audit, path: pilotPath } = await invoke(pilot);
        expect(code).toBe(0);
        expect(bytes.includes(marker) || audit.includes(marker)).toBe(false);
        const input: ScoreInput = JSON.parse(bytes);
        expect(Object.keys(input)).toEqual(["manifest", "observations"]);
        expect(scoreEvaluation(input).guards.budgetCompliant).toBe(true);
        expect(measureThresholds(input)).toMatchObject({ pilotComplete: true, numericConditionsMet: false });
        expect(input.observations).toHaveLength(48);
        for (const arm of ARMS) {
            const rows = input.observations.filter(r => r.arm === arm);
            expect(rows.filter(r => r.outcome === "pass")).toHaveLength(12);
            expect(rows[0]).toMatchObject({ tokens: arm === "on" ? 51 : 17, costMicros: arm === "on" ? 90 : 30 });
        }
        expect(audit.split("\n").filter(line => line.includes('"trajectories":3'))).toHaveLength(12);
        const primary = config("primary", mock.url.origin);
        const replay = config("replay", mock.url.origin);
        const evidence = approve(bytes, primary.manifest, replay.manifest);
        const ids = new Set(input.observations.flatMap(r => r.relay.calls.map(c => c.callId)));
        const args = [pilotPath, join(dir, "approval.json"), evidence.trustedBudgetApprovalSha256];
        await Bun.write(args[1]!, evidence.budgetApproval);
        const first = await invoke(primary, ...args);
        expect(first.code).toBe(0);
        expect(first.bytes.endsWith("\n")).toBe(true);
        const primaryInput: ScoreInput = JSON.parse(first.bytes);
        expect(primaryInput.observations).toHaveLength(2680);
        const primaryPath = first.path;
        const pin = sha256(first.bytes);
        const pinned = { ...evidence, primaryRun: first.bytes, trustedPrimaryRunSha256: pin };
        expect(await invoke(replay, ...args, primaryPath)).toMatchObject({ code: 2, bytes: "" });
        expect(await invoke(replay, ...args, primaryPath, sha256(first.bytes.trimEnd())))
            .toMatchObject({ code: 2, bytes: "" });
        await expect(runMatrix(replay, evidence)).rejects.toThrow(/independently pinned/);
        await expect(runMatrix(replay, { ...pinned, primaryRun: first.bytes.trimEnd() }))
            .rejects.toThrow(/primary run bytes differ/);
        const second = await invoke(replay, ...args, primaryPath, pin);
        expect(second.code).toBe(0);
        const replayInput: ScoreInput = JSON.parse(second.bytes);
        for (const [run, proof, log] of [[primaryInput, evidence, first.audit], [replayInput, pinned, second.audit]] as const) {
            const result = measureThresholds(run, proof);
            expect(result.numericConditionsMet).toBe(true);
            expect(result.independentAcceptance).toBe("UNVERIFIED");
            expect(result.evidenceBinding?.manifestSha256).toBe(manifestSha256(run.manifest));
            expect(result.report.attempts).toBe(2680);
            expect(result.report.point.primaryMeetsTarget).toBe(true);
            expect(result.report.bootstrap.primaryLowerMeetsTarget).toBe(true);
            expect(result.report.guards.onPassRateAtLeastPrime).toBe(true);
            expect(result.report.arms.prime.failures.fail).toBe(134);
            expect(result.report.arms.on.passes).toBe(670);
            const records = log.trimEnd().split("\n").map(line => JSON.parse(line));
            expect(records.pop().gate).toEqual(result);
            expect(records).toHaveLength(2680);
            expect(records.every(r => r.audit.trajectory && !r.audit.violations.length)).toBe(true);
            for (const row of run.observations) for (const call of row.relay.calls) ids.add(call.callId);
            if (run.manifest.runRole === "replay") {
                expect(result.evidenceBinding?.primaryRunSha256).toBe(pin);
                expect(result.pinnedPrimaryFailures).toEqual([]);
                expect(result.pooledPassRateDifferenceLowerBounds).toEqual({
                    onMinusPrime: 0.2, onMinusOff: 0, offMinusPrime: 0.2,
                });
            }
        }
        expect(ids.size).toBe((12 + 670 * 2) * 6);
        replayInput.observations.at(-1)!.relay.calls[0]!.callId = primaryInput.observations[0]!.relay.calls[0]!.callId;
        expect(measureThresholds(replayInput, pinned)).toMatchObject({
            numericConditionsMet: false, evidenceBinding: null, failures: ["primary and replay cannot reuse relay call IDs"],
        });
    } finally {
        await mock.stop(true);
        await rm(dir, { recursive: true, force: true });
    }
}, 1_200_000);

test("header and URL routing share exact cached and reasoning accounting with per-call rounding", async () => {
    const marker = crypto.randomUUID();
    env.C02_MOCK_UPSTREAM = marker;
    let authenticated = 0;
    const mock = upstreamMock(req => {
        if (req.headers.get("authorization") === "Bearer " + marker) authenticated++;
        return Response.json({ usage: chatUsage });
    });
    const rates = { ...tariff, outputMicrosPerMillion: 3_000_001 };
    const relay = startRelay({ upstream: mock.url.origin, tariff: rates, keyVariable: "C02_MOCK_UPSTREAM" });
    delete env.C02_MOCK_UPSTREAM;
    try {
        expect(relay.policySha256).not.toBe(policySha256(tariff));
        const a = relay.openAttempt();
        const headers = { "x-codedive-attempt-id": a.id, "x-codedive-call-scope": "child" };
        expect((await post(relay.url + "/v1/chat/completions")).status).toBe(403);
        expect((await post(a.rootUrl + "/chat/completions", {}, headers)).status).toBe(403);
        expect((await post(a.rootUrl + "/chat/completions")).status).toBe(200);
        expect((await post(relay.url + "/v1/chat/completions", {}, headers)).status).toBe(200);
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(authenticated).toBe(2);
        expect(JSON.stringify(result).includes(marker)).toBe(false);
        expect(result.relay.calls.map(c => c.scope)).toEqual(["root", "child"]);
        expect(result.relay.calls[0]!.callId).not.toBe(result.relay.calls[1]!.callId);
        for (const call of result.relay.calls) {
            expect(call).toMatchObject({ inputTokens: 12, cachedInputTokens: 6, outputTokens: 5, costMicros: 31 });
        }
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

for (const cap of ["tokens", "costMicros"] as const) {
    test("reserves parallel work before dispatch and refuses new calls at the " + cap + " cap", async () => {
        let count = 0;
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const maxInputTokens = LIMITS[cap] - 1;
        const rate = cap === "tokens" ? 0 : 1_000_000;
        const rates = { ...tariff, maxInputTokens, maxOutputTokens: 1,
            inputMicrosPerMillion: rate, cachedMicrosPerMillion: rate, outputMicrosPerMillion: rate };
        const mock = upstreamMock(async () => {
            count++;
            entered.resolve();
            await release.promise;
            return Response.json({ usage: { input_tokens: maxInputTokens, output_tokens: 1 } });
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: rates });
        try {
            const a = relay.openAttempt();
            const pending = post(a.rootUrl + "/responses");
            await entered.promise;
            expect((await post(a.childUrl + "/responses")).status).toBe(429);
            release.resolve();
            expect((await pending).status).toBe(200);
            expect((await post(a.childUrl + "/responses")).status).toBe(429);
            expect(count).toBe(1);
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.calls).toHaveLength(1);
            expect(result.relay.calls[0]!.costMicros).toBe(cap === "tokens" ? 0 : LIMITS.costMicros);
        } finally {
            release.resolve();
            await relay.stop();
            await mock.stop(true);
        }
    });
}

test("SSE reaches the client before completion and canceled child usage still settles", async () => {
    const release = Promise.withResolvers<void>();
    const mock = upstreamMock(() => new Response(new ReadableStream({
        async start(controller) {
            const encode = (s: string) => new TextEncoder().encode(s);
            controller.enqueue(encode('data: {"type":"response.in_progress","delta":"first","response":' +
                '{"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'));
            await release.promise;
            const bytes = encode('event: response.completed\r\ndata: {"response":\r\ndata: ' +
                JSON.stringify({ usage: responseUsage }) + '}\r\n\r\n');
            controller.enqueue(bytes.slice(0, 33));
            await Bun.sleep(5);
            controller.enqueue(bytes.slice(33));
            controller.close();
        },
    }), { headers: { "content-type": "text/event-stream" } }));
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const response = await post(a.childUrl + "/responses", { stream: true });
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("first");
        await reader.cancel();
        a.cutoff();
        const settled = a.finish();
        release.resolve();
        const result = await settled;
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toMatchObject([{ scope: "child", costMicros: 30 }]);
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
});

test("unavailable, inconsistent and over-reservation receipts block scoring without dropping paid usage", async () => {
    for (const usage of [undefined, { ...responseUsage, total_tokens: 23 },
        { ...responseUsage, input_tokens_details: { cached_tokens: 13 } }, { input_tokens: 101, output_tokens: 1 }]) {
        const mock = upstreamMock(() => Response.json({ usage }));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            await post(a.rootUrl + "/responses");
            const receipt = await a.finish();
            expect(receipt.violations.length).toBeGreaterThan(0);
            if (usage?.input_tokens === 101) expect(receipt.relay.calls[0]!.inputTokens).toBe(101);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

const slot = { stage: "pilot", runId: "fixture", taskId: "controller", stratum: "harbor",
    seed: 1, arm: "on", environmentId: "fixture" } as const;

test("verified late fail and error retain their outcomes and only receipt lag is exempt", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    const timeoutMs = 1_500;
    // Delay only the final receipt after the real process and relay have stopped.
    const delayed = { ...relay, openAttempt(deadline?: number) {
        const meter = relay.openAttempt(deadline);
        return { ...meter, async finish() {
            const result = await meter.finish();
            await Bun.sleep(Math.max(0, deadline! - performance.now()) + 40);
            return result;
        } };
    } };
    try {
        const { input } = await runMatrix(config("diagnostic", mock.url.origin));
        const row = input.observations.find(r => r.arm === "prime")!;
        for (const outcome of ["fail", "error", "pass"] as const) {
            const script = outcome === "error" ? adapter + "\nprocess.exitCode = 1" : adapter;
            const command = [process.execPath, "-e", script, "prime", outcome === "fail" ? "0" : "1",
                "harbor", "pilot-fixture", tariff.model];
            const { observation, audit } = await runAttempt(delayed, { ...slot, arm: "prime" }, command, timeoutMs);
            expect(observation).toMatchObject({ outcome, postCutoffWork: false, tokens: 17, costMicros: 30 });
            expect(audit.workStoppedMs).toBeLessThanOrEqual(timeoutMs);
            expect(audit.finalReceiptMs).toBe(observation.timeMs);
            const lag = observation.timeMs - timeoutMs;
            expect(lag).toBeGreaterThan(0);
            expect(audit.cleanupLagMs).toBe(outcome === "pass" ? 0 : lag);
            // Project the short controller deadline onto the frozen scoring limit.
            row.timeMs = LIMITS.timeMs + lag;
            row.outcome = observation.outcome;
            row.postCutoffWork = observation.postCutoffWork;
            const report = scoreEvaluation(input);
            expect(report.guards.budgetCompliant).toBe(outcome !== "pass");
            if (outcome !== "pass") {
                expect(report.arms.prime.failures[outcome]).toBe(1);
                expect(report.arms.prime.deadlineReceiptLag).toEqual({ count: 1, maxMs: lag });
                row.postCutoffWork = true;
                expect(scoreEvaluation(input).guards.budgetCompliant).toBe(false);
                delete row.postCutoffWork;
                expect(scoreEvaluation(input).guards.budgetCompliant).toBe(false);
            }
        }
        const missing = await runAttempt(delayed, slot, [process.execPath, "-e", "void 0"], timeoutMs);
        expect(missing.observation.postCutoffWork).toBeUndefined();
        expect(missing.audit.cleanupLagMs).toBe(0);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
}, 60_000);

test("controller kills a TERM-resistant grandchild after leader exit and reports actual cleanup lag", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const script = `
            import { env } from "node:process";
            process.on("SIGTERM", () => process.exit(0));
            Bun.spawn([process.execPath, "-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)']);
            await fetch(env.OPENAI_BASE_URL + "/responses", {method:"POST", body:'{"model":"fixture"}'});
            setInterval(() => {}, 1000);
        `;
        const timeoutMs = 1_500;
        const { observation, audit } = await runAttempt(relay, slot, [process.execPath, "-e", script], timeoutMs);
        expect(observation).toMatchObject({ outcome: "timeout", tokens: 17, costMicros: 30 });
        expect(observation.postCutoffWork).toBeUndefined();
        expect(audit).toMatchObject({ cutoff: true, signals: ["SIGTERM", "SIGKILL"], exitCode: 0, violations: [] });
        expect(audit.cleanupLagMs).toBe(observation.timeMs - timeoutMs);
        expect(audit.cleanupLagMs).toBeGreaterThanOrEqual(90);
        expect(summarizeLag([audit, { cleanupLagMs: 0 }, { cleanupLagMs: 1 }]))
            .toEqual({ count: 2, maxMs: audit.cleanupLagMs });
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("a call from a TERM handler is a run violation and never reaches the provider", async () => {
    let requests = 0;
    const mock = upstreamMock(() => { requests++; return Response.json({ usage: responseUsage }); });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const script = `
            import { env } from "node:process";
            process.on("SIGTERM", async () => {
                const r = await fetch(env.CODEDIVE_CHILD_BASE_URL + "/responses", {method:"POST", body:"{}"});
                process.exit(r.status === 410 ? 0 : 1);
            });
            setInterval(() => {}, 1000);
        `;
        const { observation, audit } = await runAttempt(relay, slot, [process.execPath, "-e", script], 1_500);
        expect(observation.outcome).toBe("error");
        expect(observation.postCutoffWork).toBe(true);
        expect(audit.exitCode).toBe(0);
        expect(audit.violations).toContain("post-cutoff relay call");
        const expired = relay.openAttempt(performance.now() - 1);
        expect((await post(expired.rootUrl + "/responses")).status).toBe(410);
        expect(requests).toBe(0);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("ATIF binds the entire embedded tree to the attempt, ordered steps, digest and cutoff", () => {
    const attemptId = crypto.randomUUID();
    const now = Date.now();
    const step = { step_id: 1, timestamp: new Date(now).toISOString(), source: "agent", message: "fixture" };
    const child = { schema_version: "ATIF-v1.8", agent: { name: "mock", version: "1" },
        trajectory_id: "child", steps: [step] };
    const root = { ...child, session_id: attemptId, trajectory_id: "root",
        steps: [{ ...step, tool_calls: [{ tool_call_id: "fork", function_name: "spawn", arguments: {} }],
            observation: { results: [{ source_call_id: "fork", subagent_trajectory_ref: [{ trajectory_id: "child" }] }] } },
            { ...step, step_id: 2, timestamp: new Date(now + 10).toISOString() }],
        subagent_trajectories: [child] };
    const bytes = JSON.stringify(root);
    const options = { attemptId, startedAtMs: now, cutoffMs: now + 10, requireChild: true, contentSha256: sha256(bytes) };
    expect(verifyTrajectory(bytes, options)).toEqual({ contentSha256: sha256(bytes), trajectories: 2, steps: 3 });
    expect(() => verifyTrajectory(bytes + " ", options)).toThrow(/digest/);
    for (const change of [
        { session_id: "different" }, { schema_version: "ATIF-v1.7" },
        { steps: [root.steps[1]] }, { steps: [step] },
        { steps: [root.steps[0], { ...step, step_id: 2, timestamp: new Date(now - 1).toISOString() }] },
        { subagent_trajectories: [] }, { subagent_trajectories: [child, child] },
        { subagent_trajectories: [{ ...child, session_id: "different" }] },
        { subagent_trajectories: [{ ...child, steps: [{ ...step, source: "user" }] }] },
        { steps: [{ ...root.steps[0], tool_calls: [] }] },
        { subagent_trajectories: [{ ...child, trajectory_id: "other" }] },
        { subagent_trajectories: [{ ...child, steps: [{ ...step, timestamp: new Date(now + 11).toISOString() }] }] },
    ]) {
        const altered = JSON.stringify({ ...root, ...change });
        expect(() => verifyTrajectory(altered, { ...options, contentSha256: sha256(altered) })).toThrow();
    }
});

test("preflight rejects wrong cohort, tariff drift, absent evidence and forged approval before dispatch", async () => {
    const mock = upstreamMock();
    try {
        const pilot = config("diagnostic", mock.url.origin);
        const primary = config("primary", mock.url.origin);
        const evidence = approve("{}", primary.manifest, manifest("replay"));
        pilot.manifest.tasks = pilot.manifest.tasks.slice(1);
        await expect(runMatrix(pilot)).rejects.toThrow(/cohort/);
        await expect(runMatrix(primary)).rejects.toThrow(/evidence/);
        await expect(runMatrix(primary, { ...evidence, budgetApproval: evidence.budgetApproval + " " }))
            .rejects.toThrow(/trusted digest/);
        primary.manifest.relayPolicySha256 = "f".repeat(64);
        await expect(runMatrix(primary, evidence)).rejects.toThrow(/policy/);
    } finally {
        await mock.stop(true);
    }
});

test("a missing provider receipt stops the matrix instead of emitting a zero-usage score", async () => {
    const mock = upstreamMock(() => Response.json({}));
    const attempts: string[] = [];
    try {
        await expect(runMatrix(config("diagnostic", mock.url.origin), undefined, a => {
            attempts.push(a.observation.outcome);
            a.audit.violations.length = 0;
        })).rejects.toThrow(/missing provider usage/);
        expect(attempts).toEqual(["error"]);
    } finally {
        await mock.stop(true);
    }
});

test("a digest-matched late trajectory blocks the run even when the adapter claims success", async () => {
    const mock = upstreamMock();
    const receipts: string[] = [];
    try {
        const plan = config("diagnostic", mock.url.origin);
        for (const arm of ARMS) plan.commands[arm] = plan.commands[arm].map(arg =>
            arg.replace("new Date()", "new Date(Date.now() + 700000)"));
        await expect(runMatrix(plan, undefined, a => {
            expect(a.observation.postCutoffWork).toBe(true);
            receipts.push(a.observation.outcome);
        }))
            .rejects.toThrow(/post-cutoff ATIF step/);
        expect(receipts).toEqual(["error"]);
    } finally {
        await mock.stop(true);
    }
});

test("crashes, missing exports and unmetered pass claims cannot earn credit", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        for (const script of ["process.exit(1)", "void 0", adapter.replace("await call(env.OPENAI_BASE_URL", "false && await call(env.OPENAI_BASE_URL")]) {
            const { observation, audit } = await runAttempt(relay, slot,
                [process.execPath, "-e", script, "prime", "1", "harbor", "pilot-fixture", tariff.model]);
            expect(observation).toMatchObject({ outcome: "error", tokens: 0, costMicros: 0 });
            expect(audit.violations).toEqual([]);
        }
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});
