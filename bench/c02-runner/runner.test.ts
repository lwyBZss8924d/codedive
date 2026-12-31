import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmod, copyFile, mkdtemp, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import protocol from "../c02-scorer/protocol.json";
import { ARMS, LIMITS, PROTOCOL, scoreEvaluation, validatePartialRun,
    type Observation, type RunManifest, type RunRole, type ScoreInput } from "../c02-scorer/score";
import { cohortSha256, manifestSha256, measureThresholds, type HeldOutEvidence } from "../c02-scorer/check";
import { policySha256, sha256, startRelay, type Tariff } from "./relay";
import { verifyTrajectory } from "./atif";
import { runAttempt, runMatrix, summarizeLag, zombiesOnly, type RunConfig } from "./runner";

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
    if (!body.stream) return Response.json(chat ? { choices: [], usage } : { status: "completed", usage });
    if (chat && !body.stream_options?.include_usage) return new Response(null, { status: 400 });
    return sse(chat ? { choices: [], usage } : { type: "response.completed", response: { status: "completed", usage } });
}) {
    return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
}

function post(url: string, body = {}, headers = {}) {
    return fetch(url, { method: "POST", body: JSON.stringify({ model: tariff.model, ...body }), headers });
}

function sse(...events: unknown[]) {
    return eventStream(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n");
}

function eventStream(body: string | ReadableStream) {
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const chatBill = { choices: [], usage: { prompt_tokens: 9, completion_tokens: 0 } };
const generation = { choices: [{ delta: { content: "late" } }], usage: null };
const completed = { type: "response.completed", response: { status: "completed", usage: responseUsage } };

const capRates = { ...tariff, maxInputTokens: 1_050_000, maxOutputTokens: 8_000,
    inputMicrosPerMillion: 2_500_000, outputMicrosPerMillion: 10_000_000 };

function fullReservation(bytes = 168_000, chat = true, stream = true) {
    const body = chat
        ? { model: "fixture", stream, max_completion_tokens: 8_000, stream_options: stream ? { include_usage: true } : undefined, input: "" }
        : { model: "fixture", stream, max_output_tokens: 8_000, input: "" };
    body.input = "x".repeat(bytes - JSON.stringify(body).length);
    return body;
}

function chatFrame(prompt_tokens: number, completion_tokens: number, ending: string) {
    return "data: " + JSON.stringify({ choices: [], usage: { prompt_tokens, completion_tokens } }) + ending;
}

function frame(value: unknown) {
    return "data: " + JSON.stringify(value) + "\n\n";
}

function responseEvent(status: string, id: string, input_tokens: number, output_tokens: number) {
    return { type: "response." + status, response: { status, id, usage: { input_tokens, output_tokens } } };
}

const interim = responseEvent("in_progress", "first", 68_000, 7_999);
const smaller = responseEvent("completed", "first", 1, 1);
const wrongRoute = responseEvent("completed", "first", 68_000, 8_001);
const flatError = { type: "error", code: "server_error", message: "busy", param: null, sequence_number: 3 };
const nestedError = { type: "error", error: { type: "server_error", code: null, message: "busy", param: null }, sequence_number: 3 };
const errorEvent = "event: error\n" + frame(flatError);
const failed = { type: "response.failed", response: { id: "first", status: "failed", usage: null } };
const failedEvent = "event: response.failed\n" + frame({ ...failed, sequence_number: 4 });
const overrun = frame(responseEvent("in_progress", "first", 68_000, 8_001));
type StreamProbe = "responses" | "chat" | "chat-retry" | "responses-json" | "chat-json";
const streamFaults: [StreamProbe, string, string, number?][] = [
    ["responses", frame(interim) + frame(smaller), "contradictory usage counters"],
    ["responses", frame(interim) + frame(responseEvent("in_progress", "first", 1, 1)), "contradictory usage counters"],
    ["responses", frame(interim) + frame(responseEvent("completed", "second", 68_000, 8_000)), "contradictory response identity"],
    ["chat", frame({ ...generation, id: "first" }) + frame({ ...chatBill, id: "second" }) + "data: [DONE]\n\n",
        "contradictory response identity"],
    ["chat-retry", frame(wrongRoute), "incompatible stream envelope"],
    ["chat", frame(wrongRoute) + frame(chatBill) + "data: [DONE]\n\n", "incompatible stream envelope"],
    ["responses", frame(generation) + frame(completed), "incompatible stream envelope"],
    ["responses", "event: response.in_progress\n" + frame(completed), "incompatible stream envelope"],
    ["responses", frame({ ...completed, usage: responseUsage }), "incompatible stream envelope"],
];

const foreignItem = { type: "response.output_item.added", item: { object: "chat.completion.chunk",
    choices: [], usage: { prompt_tokens: 68_000, completion_tokens: 8_001 } } };
const progress = { type: "response.in_progress", response: { status: "in_progress" } };
const queued = { type: "response.queued", response: { status: "queued" } };
const statusFault = "contradictory response status";
const envelopeFault = "incompatible stream envelope";
const duplicateFault = "duplicate JSON member";
const extendedFault = "unpriced ttl_12h_tokens";
const extendedWrites = { cache_write_tokens: 128,
    cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 128 } };
for (const key of ["usage", "\\u0075sage"]) {
    const chat = '{"choices":[],"usage":{"prompt_tokens":68000,"completion_tokens":8001},"' +
        key + '":{"prompt_tokens":1,"completion_tokens":1}}';
    const response = '{"status":"completed","usage":{"input_tokens":68000,"output_tokens":8001},"' +
        key + '":{"input_tokens":1,"output_tokens":1}}';
    streamFaults.push(
        ["chat-json", chat, duplicateFault, 250_010],
        ["chat", "data: " + chat + "\n\ndata: [DONE]\n\n", duplicateFault, 250_010],
        ["responses-json", response, duplicateFault, 250_010],
        ["responses", 'data: {"type":"response.completed","response":' + response + "}\n\n", duplicateFault, 250_010],
    );
}
streamFaults.push(
    ["responses", frame({ type: "response.in_progress", response: { status: "in_progress",
        usage: { input_tokens: 68_000, output_tokens: 8_000, input_tokens_details: extendedWrites } } }),
        extendedFault, 250_480],
    ["responses", errorEvent + failedEvent + frame(responseEvent("failed", "first", 68_000, 8_001)), envelopeFault, 250_010],
    ["responses", overrun + errorEvent + frame(smaller), "contradictory usage counters", 250_010],
    ["responses", "event: error\n" + frame({ ...nestedError, error: { usage: wrongRoute.response.usage } }), envelopeFault, 250_010],
    ["responses", frame(foreignItem) + frame(smaller), envelopeFault, 250_010],
    ["responses", frame({ type: foreignItem.type, item: { tools: { usage: wrongRoute.response.usage } } }) +
        frame(smaller), envelopeFault, 250_010],
    // The header conflicts, but the schema example is not a reported overrun.
    ["responses", "event: response.failed\n" + frame({ ...completed, response: { ...completed.response,
        text: { format: { type: "json_schema", schema: { examples: [{ usage: wrongRoute.response.usage }] } } } } }), envelopeFault, 250_000],
    ["responses", "event: response.in_progress\n" + frame(wrongRoute), envelopeFault, 250_010],
    ["responses", "event: response.in_progress\nevent: response.completed\n" + frame(wrongRoute), envelopeFault, 250_010],
);
for (const suffix of ["", frame(smaller)]) {
    for (const status of ["queued", {}]) {
        streamFaults.push(["responses", frame({ ...progress, response: { status } }) + suffix, statusFault, 250_000]);
    }
    streamFaults.push(["responses", frame(progress) + frame(queued) + suffix, statusFault, 250_000]);
}

test("decreasing counters cannot release a 250000 microdollar reservation to a 330000 microdollar retry", async () => {
    let hits = 0;
    const mock = upstreamMock(async req => {
        await req.bytes();
        return ++hits === 1 ? eventStream(frame(interim) + frame(smaller)) :
            sse(responseEvent("completed", "retry", 100_000, 8_000));
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
    try {
        const a = relay.openAttempt();
        await (await post(a.rootUrl + "/responses", fullReservation(68_000, false))).text();
        const retry = await post(a.rootUrl + "/responses", fullReservation(100_000, false));
        await retry.text();
        expect(retry.status).toBe(429);
        expect(hits).toBe(1);
        const result = await a.finish();
        expect(result.providerStoppedByCutoff).toBe(false);
        expect(result.violations).toContain("contradictory usage counters");
        expect(result.relay.calls).toMatchObject([{ inputTokens: 68_000, outputTokens: 8_000, costMicros: 250_000 }]);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("a Responses-shaped Chat overrun blocks a retry even at EOF", async () => {
    let hits = 0;
    const mock = upstreamMock(async req => {
        await req.bytes();
        return ++hits === 1 ? eventStream(frame(wrongRoute)) : sse(chatBill);
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
    try {
        const a = relay.openAttempt();
        const body = await (await post(a.rootUrl + "/chat/completions", fullReservation(68_000))).text();
        const retry = await post(a.rootUrl + "/chat/completions", fullReservation(68_000));
        await retry.text();
        expect(retry.status).toBe(429);
        expect(body).not.toContain("response.completed");
        expect(hits).toBe(1);
        const result = await a.finish();
        expect(result.violations).toContain("incompatible stream envelope");
        expect(result.relay.calls).toMatchObject([{ inputTokens: 68_000, outputTokens: 8_001, costMicros: 250_010 }]);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("each cumulative counter must be monotonic, including price and reasoning subsets", async () => {
    const base = { input_tokens: 12, output_tokens: 5 };
    for (const [first, second] of [
        [base, { ...base, input_tokens: 11, output_tokens: 6 }],
        [base, { ...base, input_tokens: 14, output_tokens: 4 }],
        [{ ...base, input_tokens_details: { cached_tokens: 3 } }, base],
        [{ ...base, cache_creation_input_tokens: 2 }, base],
        [{ ...base, output_tokens_details: { reasoning_tokens: 3 } }, base],
        [base, { ...base, input_tokens_details: { cached_tokens: 6 } }], // Only cost decreases.
    ]) {
        const mock = upstreamMock(() => sse(
            { type: "response.in_progress", response: { status: "in_progress", id: "one", usage: first } },
            { type: "response.in_progress", response: { status: "in_progress", id: "one", usage: first } },
            { type: "response.completed", response: { id: "one", status: "completed", usage: second } }));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            await (await post(a.rootUrl + "/responses", { stream: true })).text();
            const result = await a.finish();
            expect(result.violations).toContain("contradictory usage counters");
            expect(result.providerStoppedByCutoff).toBe(false);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("contradictions retain independent maxima and cannot wait for a drain or DONE", async () => {
    for (const chat of [false, true]) {
        const chunks = chat
            ? chatFrame(101, 2, "\r\r") + chatFrame(10, 21, "\r\r")
            : frame(responseEvent("in_progress", "a", 101, 2)) + frame(responseEvent("completed", "a", 10, 21));
        const mock = upstreamMock(() => eventStream(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode(chunks)); },
        })));
        const rates = { ...tariff, inputMicrosPerMillion: 100_000_000 };
        const relay = startRelay({ upstream: mock.url.origin, tariff: rates });
        try {
            const a = relay.openAttempt();
            const body = await (await post(a.rootUrl + (chat ? "/chat/completions" : "/responses"), {
                input: "x".repeat(100), stream: true,
            })).text();
            expect(body).not.toContain(chat ? '"completion_tokens":21' : '"output_tokens":21');
            expect(relay.violations.has("contradictory usage counters")).toBe(true);
            a.cutoff(true);
            const result = await a.finish();
            expect(result.violations).toContain("reservation exceeded");
            expect(result.relay.calls).toMatchObject([{ inputTokens: 101, outputTokens: 21, costMicros: 10_106 }]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("early adapter exit cannot discard a provisional overrun", async () => {
    const mock = upstreamMock(() => eventStream(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(chatFrame(68_000, 8_001, "\r\r"))); },
    })));
    const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
    try {
        const a = relay.openAttempt();
        const reader = (await post(a.rootUrl + "/chat/completions", fullReservation(68_000))).body!.getReader();
        await reader.read();
        a.cutoff();
        const result = await a.finish();
        expect(result.violations).toContain("provider active at cutoff");
        expect(result.violations).toContain("reservation exceeded");
        expect(result.relay.calls).toMatchObject([{ outputTokens: 8_001, costMicros: 250_010, estimated: true }]);
        await reader.cancel();
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("a low bill cannot conceal foreign token counters in the same usage object", async () => {
    const usage = { prompt_tokens: 1, completion_tokens: 1, input_tokens: 68_000, output_tokens: 8_001 };
    const mock = upstreamMock(() => sse({ choices: [], usage }));
    const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
    try {
        const a = relay.openAttempt();
        await (await post(a.rootUrl + "/chat/completions", fullReservation(68_000))).text();
        const result = await a.finish();
        expect(result.violations).toContain("incompatible stream envelope");
        expect(result.relay.calls).toMatchObject([{ inputTokens: 68_000, outputTokens: 8_001, costMicros: 250_010 }]);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("stable IDs allow intervening deltas, increasing usage and independently identified calls", async () => {
    const mock = upstreamMock(req => req.url.endsWith("completions")
        ? eventStream("event: message\n" + frame({ ...generation, id: "chat" }) +
            "event:\n" + frame({ choices: [], id: "chat", usage: chatUsage }) + "data: [DONE]\n\n")
        : eventStream("event: message\n" + frame(responseEvent("in_progress", "resp", 10, 1)) +
            frame({ type: "response.output_text.delta", delta: "ok" }) +
            "event: response.completed\n" + frame(responseEvent("completed", "resp", 12, 5))));
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        for (const route of ["/responses", "/chat/completions"]) {
            expect(await (await post(a.rootUrl + route, { stream: true })).text()).toContain("usage");
        }
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls.map(call => call.costMicros)).toEqual([39, 30]);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

async function expectRejectedEnvelope(route: string, upstream: Response, reason = "incompatible stream envelope") {
    const stream = upstream.headers.get("content-type") === "text/event-stream";
    const mock = upstreamMock(() => upstream);
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const reply = await post(a.rootUrl + route, { stream });
        expect(await reply.text()).toBe("");
        if (!stream) expect(reply.status).toBe(502);
        expect((await post(a.childUrl + "/responses")).status).toBe(429);
        const result = await a.finish();
        expect(result.violations).toContain(reason);
        expect(result.providerStoppedByCutoff).toBe(false);
        expect(result.relay.calls).toHaveLength(1);
        expect(result.relay.calls[0]!.estimated).toBe(true);
        expect(result.relay.calls[0]!.outputTokens).toBeGreaterThanOrEqual(20);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
}

test("duplicate members anywhere in provider JSON cannot erase a bill or release capacity", async () => {
    const usage = '"usage":{"input_tokens":68000,"output_tokens":8001}';
    const small = '"usage":{"input_tokens":1,"output_tokens":1}';
    for (const [body, status] of [
        ['{"status":"completed",' + usage + ',"\\u0075sage":{"input_tokens":1,"output_tokens":1}}', 200],
        ['{"status":"completed","usage":{"input_tokens":68000,"output_tokens":8001,"output_tokens":1}}', 200],
        ['{"error":{' + usage + ',"usage":{"output_tokens":0}}}', 503],
        ['data: {"error":{' + usage + ',"usage":{"output_tokens":0}}}\n\n', 429],
        ['data: {"error":{\ndata: ' + usage + ',\ndata: "usage":{"output_tokens":0}}}\n\n', 500],
        ['data: {"type":"response.completed","response":{' + usage + '},"response":{"status":"completed",' + small + '}}\n\n', 200],
        [frame(responseEvent("in_progress", "first", 68_000, 8_001)) +
            'data: {"type":"response.completed","response":{"status":"completed",' + small + ',' + small + '}}\n\n', 200],
    ] as const) {
        let hits = 0;
        const mock = upstreamMock(async req => {
            hits++;
            await req.bytes();
            return new Response(body, { status, headers: { "content-type": body.startsWith("data:") ? "text/event-stream" : "application/json" } });
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
        try {
            const a = relay.openAttempt();
            expect(await (await post(a.rootUrl + "/responses", fullReservation(68_000, false))).text()).toBe("");
            expect((await post(a.childUrl + "/responses", fullReservation(100_000, false))).status).toBe(429);
            expect(hits).toBe(1);
            const result = await a.finish();
            expect(result.violations).toContain(duplicateFault);
            expect(result.violations).toContain("reservation exceeded");
            expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 8_001, costMicros: 250_010 }]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
    for (const pair of ['"id":"a","\\u0069d":"a"', '"type":1,"type":1', '"status":0,"status":1',
        '"choices":[],"choices":[]', '"\\ud83d\\ude03":1,"😃":2', '"__proto__":null,"__proto__":null']) {
        const json = '{"choices":[{"delta":{"nested":[{' + pair + '}]}}],"usage":null}';
        await expectRejectedEnvelope("/chat/completions", eventStream("data: " + json + "\r\r"), duplicateFault);
        await expectRejectedEnvelope("/chat/completions", new Response(json), duplicateFault);
    }
});

test("ambiguous usage keeps the worst input rate and a price overflow cannot mask the duplicate", async () => {
    for (const input of [68_000, Number.MAX_SAFE_INTEGER]) {
        const mock = upstreamMock(() => new Response('{"status":"completed","usage":{"input_tokens":' + input +
            ',"output_tokens":8001},"usage":{"input_tokens":1,"output_tokens":1}}'));
        const relay = startRelay({ upstream: mock.url.origin, tariff: { ...capRates, cacheWriteMicrosPerMillion: 3_000_000 } });
        try {
            const a = relay.openAttempt();
            expect((await post(a.rootUrl + "/responses")).status).toBe(502);
            const result = await a.finish();
            expect(result.violations).toContain(duplicateFault);
            expect(result.relay.calls).toMatchObject([{ estimated: true, inputTokens: input, outputTokens: 8_001,
                costMicros: input === 68_000 ? 284_010 : Number.MAX_SAFE_INTEGER }]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

for (const stream of [true, false]) {
    test("field names in the agent's echoed tools and texts are no foreign bill, stream " + stream, async () => {
        const properties = { choices: { type: "array" }, usage: { type: "object" } };
        const echo = { id: "resp_1", tools: [{ type: "function", name: "ask", parameters: { type: "object", properties } }],
            text: { format: { type: "json_schema", schema: { type: "object", properties } } }, metadata: { usage: "note" } };
        const done = { ...echo, status: "completed", usage: responseUsage };
        const mock = upstreamMock(() => stream ? sse({ type: "response.created", response: { ...echo, status: "in_progress", usage: null } },
            { type: "response.completed", response: done }) : Response.json(done));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            const reply = await post(a.rootUrl + "/responses", { stream });
            expect(reply.status).toBe(200);
            expect(await reply.text()).toContain(JSON.stringify(done));
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.calls.map(call => call.costMicros)).toEqual([30]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    });
}

test("only direct Responses configuration fields are echoes and duplicate keys still fail", async () => {
    for (const key of ["instructions", "metadata", "text", "tool_choice", "tools"]) {
        const fields = { [key]: { usage: responseUsage } };
        await expectRejectedEnvelope("/responses", sse({ type: foreignItem.type, item: fields }, completed));
        await expectRejectedEnvelope("/responses", Response.json({ ...completed.response, output: [fields] }));
        await expectRejectedEnvelope("/chat/completions", sse({ ...chatBill, ...fields }));
    }
    for (const key of ["part", "delta", "output", "tools"]) {
        await expectRejectedEnvelope("/responses", sse({ type: "response.output_text.delta",
            [key]: { metadata: { usage: responseUsage } } }, completed));
    }
    const raw = '{"metadata":{"usage":"a","\\u0075sage":"b"},"status":"completed","usage":' + JSON.stringify(responseUsage) + '}';
    await expectRejectedEnvelope("/responses", new Response(raw), duplicateFault);
    await expectRejectedEnvelope("/responses", eventStream('data: {"type":"response.completed","response":' + raw + '}\n\n'), duplicateFault);
});

test("structured output rejects nested foreign objects and misplaced usage on both routes", async () => {
    for (const fields of [{ choices: [] }, { object: "chat.completion" }, { object: "chat.completion.chunk" },
        { usage: null }, { usage: responseUsage }, foreignItem.item]) {
        const output = [{ content: [{ payload: [fields] }] }];
        await expectRejectedEnvelope("/responses", Response.json({ ...completed.response, output }));
        await expectRejectedEnvelope("/responses", sse({ type: foreignItem.type, item: output }, completed));
    }
    for (const fields of [{ response: null }, { output_index: 1 }, { object: "response" },
        { type: "response.created" }, { usage: null }, { usage: responseUsage }]) {
        const value = { choices: [{ message: { parts: [[fields]] } }] };
        await expectRejectedEnvelope("/chat/completions", Response.json({ ...value, usage: chatUsage }));
        await expectRejectedEnvelope("/chat/completions", sse(value, chatBill));
    }
    await expectRejectedEnvelope("/responses", sse({ ...completed, usage: null }));
});

test("Responses lifecycle events require exact status and never regress from in_progress to queued", async () => {
    for (const name of ["created", "queued", "in_progress", "completed", "failed", "incomplete", "cancelled", "output_text.delta"]) {
        const type = "response." + name;
        const allowed = name === "created" ? ["queued", "in_progress"] : [name === "output_text.delta" ? "in_progress" : name];
        if (name !== "output_text.delta") await expectRejectedEnvelope("/responses", sse({ type }), statusFault);
        for (const status of [undefined, null, "", 3, {}, ["in_progress"], "queued", "in_progress", "completed", "failed", "incomplete", "cancelled"]) {
            if (typeof status === "string" && allowed.includes(status)) continue;
            if (name === "output_text.delta" && status === undefined) continue;
            await expectRejectedEnvelope("/responses", sse({ type, response: { status } }), statusFault);
        }
    }
    for (const status of [null, {}, [], "", "queued", "in_progress", "cancelled"]) {
        await expectRejectedEnvelope("/responses", Response.json({ status, usage: responseUsage }), statusFault);
    }
    for (const response of [null, 0, "queued", [], {}]) {
        await expectRejectedEnvelope("/responses", sse({ type: "response.queued", response }), statusFault);
    }
});

test("valid lifecycle transitions and literal model text keep their exact settled usage", async () => {
    const text = '{"usage":1,"\\u0075sage":2,"response":{},"choices":[]}';
    for (const status of ["queued", "in_progress"]) {
        const mock = upstreamMock(req => req.url.endsWith("completions")
            ? sse({ choices: [{ delta: { content: text } }] }, chatBill)
            : sse({ type: "response.created", response: { status } }, ...(status === "queued" ? [queued] : []),
                progress, { type: "response.output_text.delta", delta: text, response: { status: "in_progress" } }, completed));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            for (const route of ["/responses", "/chat/completions"]) {
                expect(await (await post(a.rootUrl + route, { stream: true })).text()).toContain(JSON.stringify(text));
            }
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.calls.map(call => call.costMicros)).toEqual([30, 18]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("identifiers must be nonempty strings on both endpoints", async () => {
    for (const id of ["", " ", 3, null, {}, []]) {
        const response = { ...completed.response, id };
        const chat = { ...chatBill, id };
        await expectRejectedEnvelope("/responses", sse({ ...completed, response }), "invalid stream envelope");
        await expectRejectedEnvelope("/responses", Response.json(response), "invalid stream envelope");
        await expectRejectedEnvelope("/chat/completions", sse(chat), "invalid stream envelope");
        await expectRejectedEnvelope("/chat/completions", Response.json(chat), "invalid stream envelope");
    }
});

test("Chat rejects foreign event names, non-array choices, Responses keys and misplaced billing", async () => {
    const cases = [
        {}, { usage: chatUsage }, { choices: {} }, { choices: [null] }, { ...chatBill, response: null },
        { ...chatBill, output: [] }, { ...chatBill, output_index: 0 }, { ...chatBill, type: "response.completed" },
        { ...chatBill, object: "response" }, { ...chatBill, choices: [{ usage: null }] },
        { choices: [{ delta: { usage: chatUsage } }] }, { error: { details: { usage: chatUsage } } },
        { error: { message: "broken" }, usage: chatUsage }, { error: { response: completed.response } },
        { error: { type: "response.completed", output_index: 0 } }, wrongRoute,
    ];
    for (const value of cases) {
        await expectRejectedEnvelope("/chat/completions", sse(value, chatBill));
        await expectRejectedEnvelope("/chat/completions", Response.json(value));
    }
    for (const data of [frame(generation), "data: [DONE]\n\n", "data: invalid\n\n", "\n"]) {
        await expectRejectedEnvelope("/chat/completions", eventStream("event: response.completed\n" + data));
    }
});

test("Responses rejects Chat envelopes and requires its own matching SSE payload type", async () => {
    const cases = [{ choices: [] }, { object: "chat.completion" }, { object: "chat.completion.chunk" }];
    const badStreams = [
        ...cases.map(fields => frame({ ...completed, ...fields })),
        ...cases.map(fields => frame({ ...completed, response: { ...completed.response, ...fields } })),
        ...[undefined, null, 7, "", "unrelated", "response."].map(type => frame({ ...completed, type })),
        "event: response.completed\n" + frame({ response: completed.response }),
        "event: response.completed\n" + frame(interim),
        "event: response.in_progress\n" + frame(completed),
        frame({ ...completed, usage: responseUsage }),
        frame({ ...completed, response: { ...completed.response, usage: { ...responseUsage, prompt_tokens: 1 } } }),
    ];
    for (const body of badStreams) await expectRejectedEnvelope("/responses", eventStream(body));
    for (const fields of cases) await expectRejectedEnvelope("/responses", Response.json({ ...completed.response, ...fields }));
});

test("Responses errors reach the client and charge one Rule G reservation before a successful retry", async () => {
    const created = frame({ type: "response.created", response: { id: "first", status: "queued" } });
    for (const error of [flatError, nestedError]) for (const tail of ["", "data: [DONE]\n\n"]) {
        for (const prefix of ["event: error\n", created + frame(interim) + "event: error\n", "event: message\n", "event:\n", ""]) {
            const expected = prefix + frame(error);
            let hits = 0;
            const mock = upstreamMock(async req => {
                await req.bytes();
                return ++hits === 1 ? eventStream(expected + tail) : sse(smaller);
            });
            const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
            try {
                const a = relay.openAttempt();
                const body = fullReservation(68_000, false);
                const first = await post(a.rootUrl + "/responses", body);
                expect(first.status).toBe(200);
                expect(await first.text()).toBe(expected);
                const retry = await post(a.childUrl + "/responses", body);
                expect(retry.status).toBe(200);
                expect(await retry.text()).toContain("response.completed");
                const result = await a.finish();
                expect(hits).toBe(2);
                expect(result.violations).toEqual([]);
                expect(result.relay.calls.map(c => c.estimated ?? false)).toEqual([true, false]);
                expect(result.relay.calls).toMatchObject([
                    { scope: "root", inputTokens: 68_000, outputTokens: 8_000, costMicros: 250_000 },
                    { scope: "child", inputTokens: 1, outputTokens: 1, costMicros: 13 },
                ]);
            } finally {
                await relay.stop();
                await mock.stop(true);
            }
        }
    }
});

test("Responses forwards error then response.failed and settles only the terminal usage or Rule G", async () => {
    const response = { id: "first", status: "in_progress", usage: null };
    const created = "event: response.created\n" + frame({ type: "response.created", sequence_number: 0, response });
    const progress = "event: response.in_progress\n" + frame({ type: "response.in_progress", sequence_number: 1, response });
    for (const error of [flatError, nestedError]) for (const usage of [null, responseUsage, undefined]) {
        const pair = "event: error\n" + frame({ ...error, sequence_number: 2 }) +
            "event: response.failed\n" + frame({ ...failed, sequence_number: 3, response: { ...failed.response, usage } });
        for (const [middle, tail] of [["", ""], [progress, ""], [progress, "data: [DONE]\n\n"]] as const) {
            const frames = created + middle + pair;
            let hits = 0;
            const mock = upstreamMock(() => ++hits === 1 ? eventStream(frames + tail) : sse(completed));
            const relay = startRelay({ upstream: mock.url.origin, tariff });
            try {
                const a = relay.openAttempt();
                const first = await post(a.rootUrl + "/responses", { stream: true, input: "x".repeat(100) });
                expect(first.status).toBe(200);
                expect(await first.text()).toBe(frames + (usage ? tail : ""));
                const retry = await post(a.childUrl + "/responses", { stream: true });
                expect(retry.status).toBe(200);
                expect(await retry.text()).toContain("response.completed");
                const result = await a.finish();
                expect(hits).toBe(2);
                expect(result.violations).toEqual([]);
                expect(result.relay.calls.map(c => c.estimated ?? false)).toEqual([usage == null, false]);
                expect(result.relay.calls).toMatchObject([
                    usage ? { inputTokens: 12, cachedInputTokens: 6, outputTokens: 5, costMicros: 30 }
                        : { inputTokens: 100, outputTokens: 20, costMicros: 260 },
                    { scope: "child", costMicros: 30 },
                ]);
            } finally {
                await relay.stop();
                await mock.stop(true);
            }
        }
    }
});

test("only one immediate response.failed is legal after a Responses error", async () => {
    const billed = frame({ ...failed, response: { ...failed.response, usage: responseUsage } });
    const delta = frame({ type: "response.output_text.delta", delta: "late" });
    for (const tail of [
        failedEvent + failedEvent, failedEvent + frame(completed), billed + billed, billed + frame(completed),
        delta + failedEvent, frame(progress) + failedEvent, errorEvent,
        frame(completed), frame(responseEvent("incomplete", "first", 1, 1)), frame(responseEvent("cancelled", "first", 1, 1)),
        "data: [DONE]\n\n" + failedEvent, failedEvent + "data: [DONE]\n\n" + failedEvent,
    ]) await expectRejectedEnvelope("/responses", eventStream(errorEvent + tail));
    await expectRejectedEnvelope("/responses", eventStream(errorEvent +
        frame({ ...failed, response: { status: "completed" } })), statusFault);
    await expectRejectedEnvelope("/responses", eventStream(frame(interim) + errorEvent +
        frame(responseEvent("failed", "first", 1, 1))), "contradictory usage counters");
    await expectRejectedEnvelope("/responses", eventStream(frame(interim) + errorEvent +
        frame(responseEvent("failed", "other", 1, 1))), "contradictory response identity");
});

test("Responses errors reject hidden bills, generation, malformed envelopes and conflicting event names", async () => {
    for (const value of [
        { type: "error" }, { ...flatError, error: "busy" }, { ...flatError, error: [] },
        { type: "error", usage: responseUsage }, { ...flatError, usage: responseUsage }, { ...flatError, usage: null },
        { type: "error", error: { usage: responseUsage } }, { ...flatError, details: [{ usage: null }] },
        { type: "error", response: completed.response }, { ...flatError, response: {} },
        { ...flatError, choices: [] }, { ...flatError, output_index: 0 }, { ...flatError, delta: "sneaky" },
        { ...nestedError, error: { output_text: "sneaky" } }, { ...flatError, details: [{ delta: "sneaky" }] },
        { ...nestedError, error: { type: "response.completed" } },
    ]) await expectRejectedEnvelope("/responses", eventStream("event: error\n" + frame(value)));
    for (const payload of [
        "event: response.failed\n" + frame(flatError), "event: response.completed\n" + frame(nestedError),
        "event: message\n" + errorEvent, frame({ type: "ping", message: "hi" }),
        errorEvent + frame(smaller), errorEvent + errorEvent, errorEvent + frame({ type: "response.output_text.delta", delta: "late" }),
        errorEvent + "data: [DONE]\n\n" + frame(smaller), errorEvent + "data: [DONE]\n\ndata: [DONE]\n\n",
        frame(completed) + errorEvent,
    ]) await expectRejectedEnvelope("/responses", eventStream(payload));
    await expectRejectedEnvelope("/responses", Response.json({ ...flatError, ...completed.response }));
    await expectRejectedEnvelope("/chat/completions", eventStream(errorEvent));
});

test("Responses errors cannot clear an interim overrun at EOF or DONE", async () => {
    for (const tail of ["", "data: [DONE]\n\n"]) {
        let hits = 0;
        const mock = upstreamMock(async req => {
            hits++;
            await req.bytes();
            return eventStream(overrun + errorEvent + tail);
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
        try {
            const a = relay.openAttempt();
            const body = fullReservation(68_000, false);
            expect(await (await post(a.rootUrl + "/responses", body)).text()).toBe(overrun + errorEvent);
            expect((await post(a.childUrl + "/responses")).status).toBe(429);
            expect(hits).toBe(1);
            const result = await a.finish();
            expect(result.violations).toEqual(["reservation exceeded"]);
            expect(result.relay.calls).toMatchObject([{ estimated: true, inputTokens: 68_000, outputTokens: 8_001, costMicros: 250_010 }]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("an unbilled Chat error permits a real retry but cannot precede more generation", async () => {
    const error = { error: { message: "interrupted" } };
    let hits = 0;
    const mock = upstreamMock(() => {
        if (++hits === 1) return sse(generation, error);
        if (hits === 2) return Response.json({ choices: [{ message: { content: "ok" } }], usage: chatUsage });
        return sse(error, generation, chatBill);
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const first = await post(a.rootUrl + "/chat/completions", { stream: true });
        expect(await first.text()).toBe(frame(generation));
        expect((await post(a.rootUrl + "/chat/completions")).status).toBe(200);
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toMatchObject([{ estimated: true }, { costMicros: 30 }]);
        const b = relay.openAttempt();
        await (await post(b.rootUrl + "/chat/completions", { stream: true })).text();
        expect((await b.finish()).violations).toContain("incomplete provider stream");
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("a final CR dispatches Chat usage before a sibling can spend the remaining 250000 micros", async () => {
    for (const [input, output, cost] of [[68_000, 8_000, 500_000], [68_001, 8_000, 250_003], [68_000, 8_001, 250_010]] as const) {
        let hits = 0;
        const release = Promise.withResolvers<void>();
        const mock = upstreamMock(async req => {
            await req.bytes();
            if (++hits > 1) return sse({ choices: [], usage: { prompt_tokens: 68_000, completion_tokens: 8_000 } });
            return eventStream(new ReadableStream({
                async start(controller) {
                    controller.enqueue(new TextEncoder().encode(chatFrame(input, output, "\r\r")));
                    await release.promise;
                    controller.enqueue(new TextEncoder().encode("data: [DONE]\r\r"));
                    controller.close();
                },
            }));
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
        const watchdog = setTimeout(() => release.resolve(), 2_000);
        try {
            const a = relay.openAttempt();
            const body = fullReservation(68_000);
            const reader = (await post(a.rootUrl + "/chat/completions", body)).body!.getReader();
            expect(new TextDecoder().decode((await reader.read()).value)).toContain("usage");
            clearTimeout(watchdog);
            const sibling = await post(a.childUrl + "/chat/completions", body);
            await sibling.text();
            const valid = cost === 500_000;
            expect(sibling.status).toBe(valid ? 200 : 429);
            expect(hits).toBe(valid ? 2 : 1);
            release.resolve();
            expect((await reader.read()).done).toBe(false);
            const result = await a.finish();
            expect(result.violations).toEqual(valid ? [] : ["reservation exceeded"]);
            expect(result.relay.calls.reduce((n, c) => n + c.costMicros, 0)).toBe(cost);
        } finally {
            clearTimeout(watchdog);
            release.resolve();
            await relay.stop();
            await mock.stop(true);
        }
    }
}, 10_000);

test("split CRLF dispatches once at the second CR without waiting for its LF", async () => {
    const next = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const mock = upstreamMock(() => eventStream(new ReadableStream({
        async start(controller) {
            const encode = (s: string) => new TextEncoder().encode(s);
            controller.enqueue(encode(": ready\n\n" + chatFrame(9, 0, "\r")));
            await next.promise;
            controller.enqueue(encode("\n\r"));
            await end.promise;
            controller.enqueue(encode("\ndata: [DONE]\r\n\r\n"));
            controller.close();
        },
    })));
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const reader = (await post(a.rootUrl + "/chat/completions", { stream: true })).body!.getReader();
        const read = async () => new TextDecoder().decode((await reader.read()).value);
        expect(await read()).toBe(": ready\n\n");
        next.resolve();
        expect(await read()).toBe(chatFrame(9, 0, "\n\n"));
        end.resolve();
        expect(await read()).toBe("data: [DONE]\n\n");
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toHaveLength(1);
    } finally {
        next.resolve();
        end.resolve();
        await relay.stop();
        await mock.stop(true);
    }
});

test("provisional Chat overruns violate the reservation before DONE or timeout", async () => {
    for (const ending of ["\n\n", "\r\n\r\n", "\r\r"]) {
        for (const [input, output, done] of [
            [168_000, 8_000, false], [168_001, 8_000, false], [168_000, 8_001, false],
            [168_001, 1, false], [1, 8_001, false], [168_000, 8_001, true], [1, 8_001, true], [168_001, 1, true],
        ] as const) {
            let size = 0;
            const mock = upstreamMock(async req => {
                size = (await req.bytes()).length;
                return eventStream(new ReadableStream({
                    start(controller) {
                        const tail = done ? "data: [DONE]" + ending : ": heartbeat\n\n";
                        controller.enqueue(new TextEncoder().encode(chatFrame(input, output, ending) + tail));
                        if (done) controller.close();
                    },
                }));
            });
            const relay = startRelay({ upstream: mock.url.origin, tariff: capRates, drainMs: 20 });
            try {
                const a = relay.openAttempt();
                const reader = (await post(a.rootUrl + "/chat/completions", fullReservation())).body!.getReader();
                expect(new TextDecoder().decode((await reader.read()).value)).toContain("usage");
                expect(size).toBe(168_000);
                const exceeded = input > 168_000 || output > 8_000;
                expect(relay.violations.has("reservation exceeded")).toBe(exceeded);
                if (!done) a.cutoff(true);
                const result = await a.finish();
                expect(result.violations).toEqual(exceeded ? ["reservation exceeded"] : []);
                expect(result.relay.calls).toHaveLength(1);
                const call = result.relay.calls[0]!;
                expect(call.estimated === true).toBe(!done);
                expect(call.inputTokens).toBe(Math.max(168_000, input));
                expect(call.outputTokens).toBe(Math.max(8_000, output));
                expect(call.costMicros).toBe(Math.max(500_000, Math.ceil(input * 2.5 + output * 10)));
                await reader.cancel();
            } finally {
                await relay.stop();
                await mock.stop(true);
            }
        }
    }
}, 10_000);

test("Chat SSE requires a final empty-choices usage chunk before DONE", async () => {
    for (const [valid, events] of [
        [true, [generation, { choices: [], usage: chatUsage }]],
        [false, [chatBill, generation]], [false, [chatBill, chatBill]],
        [false, [chatBill, { choices: [{}] }]], [false, [{ usage: chatUsage }]],
        [false, [{ ...generation, usage: chatUsage }]], [false, [generation]],
    ] as const) {
        const mock = upstreamMock(() => sse(...events));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            await (await post(a.rootUrl + "/chat/completions", { stream: true })).text();
            if (!valid) expect((await post(a.childUrl + "/responses")).status).toBe(429);
            const result = await a.finish();
            expect(result.providerStoppedByCutoff).toBe(valid);
            expect(result.relay.calls.filter(call => !call.estimated)).toHaveLength(valid ? 1 : 0);
            expect(result.violations.includes("incomplete provider stream")).toBe(!valid);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("EOF discards unframed Chat and Responses data and charges the full reservation", async () => {
    for (const chat of [false, true]) for (const suffix of ["", "\n", "\r\n", "\r"]) {
        const mock = upstreamMock(() => eventStream(": heartbeat\r\n\r\ndata: " +
            JSON.stringify(chat ? chatBill : completed) + suffix));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            const body = await (await post(a.rootUrl + (chat ? "/chat/completions" : "/responses"), { stream: true })).text();
            expect(body).not.toContain("usage");
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.providerStoppedByCutoff).toBe(true);
            expect(result.relay.calls).toHaveLength(1);
            expect(result.relay.calls[0]).toMatchObject({ estimated: true, outputTokens: 20 });
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("SSE accepts mixed line endings and flushes a final standalone CR", async () => {
    for (const sep of ["\r\r", "\r\n\r", "\n\r", "\r\n\n", "\r\r\n"]) {
        const mock = upstreamMock(req => eventStream(req.url.endsWith("completions")
            ? "data: " + JSON.stringify(chatBill) + sep + "data: [DONE]" + sep
            : "event: response.completed\rdata: " + JSON.stringify(completed) + sep));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            for (const route of ["/responses", "/chat/completions"]) {
                const body = await (await post(a.rootUrl + route, { stream: true })).text();
                expect(body).toContain(route === "/responses" ? "response.completed" : "[DONE]");
            }
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.calls.map(c => c.outputTokens)).toEqual([5, 0]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("unfinished lines and data events after DONE invalidate the Chat bill", async () => {
    for (const tail of [": comment", ": heartbeat\r", " ", "data:", "data: [DONE]\r", "data: {}\r\r", "data:\n\n", "data\r\r"]) {
        const mock = upstreamMock(() => eventStream("data: " + JSON.stringify(chatBill) + "\n\ndata: [DONE]\n\n" + tail));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            const body = await (await post(a.rootUrl + "/chat/completions", { stream: true })).text();
            expect(body).not.toContain("heartbeat");
            const result = await a.finish();
            expect(result.violations).toContain("incomplete provider stream");
            expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("a CR heartbeat cannot hide post-usage text or leak an unverified frame", async () => {
    for (const end of ["\n\n", "\r\n\r\n", "\r\r"]) {
        const release = Promise.withResolvers<void>();
        const mock = upstreamMock(() => eventStream(new ReadableStream({
            async start(controller) {
                const encode = (s: string) => new TextEncoder().encode(s);
                controller.enqueue(encode("data: " + JSON.stringify(chatBill) + end + ": wait" + end +
                    "data: " + JSON.stringify(generation) + "\r"));
                await release.promise;
                controller.enqueue(encode("\rdata: [DONE]\n\n"));
                controller.close();
            },
        })));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            const reader = (await post(a.rootUrl + "/chat/completions", { stream: true })).body!.getReader();
            const first = new TextDecoder().decode((await reader.read()).value);
            expect(first).toContain("usage");
            expect(first).not.toContain("late");
            release.resolve();
            expect((await reader.read()).done).toBe(true);
            const result = await a.finish();
            expect(result.violations).toContain("incomplete provider stream");
            expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
        } finally {
            release.resolve();
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("Chat usage stays provisional until DONE on timeout drain and clean EOF", async () => {
    for (const mode of ["silent", "usage", "done", "eof", "partial-done", "malformed"]) {
        const mock = upstreamMock(() => eventStream(new ReadableStream({
            start(controller) {
                const usage = mode === "malformed" ? { choices: [], usage: {} } : chatBill;
                const frame = mode === "silent" ? ": active" : "data: " + JSON.stringify(usage);
                controller.enqueue(new TextEncoder().encode(frame + "\n\n" + (mode === "done" ? "data: [DONE]\r\r" : "")));
                if (mode === "partial-done") controller.enqueue(new TextEncoder().encode("data: [DO"));
                if (mode === "eof" || mode === "partial-done") controller.close();
            },
        })));
        const relay = startRelay({ upstream: mock.url.origin, tariff, drainMs: 80 });
        try {
            const a = relay.openAttempt();
            const reader = (await post(a.rootUrl + "/chat/completions", { stream: true, input: "x".repeat(100) })).body!.getReader();
            await reader.read();
            if (mode !== "eof" && mode !== "partial-done") a.cutoff(true);
            const result = await a.finish();
            if (mode === "malformed") {
                expect(result.violations).toContain("incomplete provider stream");
                expect(result.relay.calls).toMatchObject([{ estimated: true, costMicros: 260 }]);
            } else {
                expect(result.violations).toEqual([]);
                expect(result.relay.calls).toHaveLength(1);
                if (mode === "done") {
                    expect(result.relay.calls[0]).toMatchObject({ inputTokens: 9, outputTokens: 0, costMicros: 18 });
                    expect(result.relay.calls[0]!.estimated).toBeUndefined();
                } else {
                    expect(result.relay.calls[0]).toMatchObject({ estimated: true, inputTokens: 100, outputTokens: 20, costMicros: 260 });
                }
            }
            await reader.cancel();
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("Rule G charges failed and incomplete Responses without usage once and withholds DONE", async () => {
    for (const status of ["failed", "incomplete"]) for (const usage of [undefined, null]) {
        let hits = 0;
        const mock = upstreamMock(async req => {
            await req.bytes();
            return ++hits === 1 ? sse({ type: "response." + status, response: { status, usage } }) : sse(completed);
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
        try {
            const a = relay.openAttempt();
            const request = { model: "fixture", stream: true, max_output_tokens: 8_000, input: "" };
            request.input = "x".repeat(168_000 - JSON.stringify(request).length);
            const response = await post(a.rootUrl + "/responses", request);
            expect(await response.text()).not.toContain("[DONE]");
            expect((await post(a.childUrl + "/responses")).status).toBe(429);
            expect(hits).toBe(1);
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.calls).toHaveLength(1);
            expect(result.relay.calls[0]).toMatchObject({
                estimated: true, inputTokens: 168_000, outputTokens: 8_000, costMicros: 500_000,
            });
            const b = relay.openAttempt();
            expect(await (await post(b.rootUrl + "/responses", { stream: true })).text()).toContain("response.completed");
            expect((await b.finish()).violations).toEqual([]);
            expect(hits).toBe(2);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("Rule G cannot hide malformed, mismatched or repeated Responses terminal evidence", async () => {
    const failed = { type: "response.failed", response: { status: "failed", usage: null } };
    for (const events of [
        [failed, completed], [failed, failed], [failed, { type: "response.output_text.delta", delta: "late" }],
        [{ ...failed, response: { status: "incomplete" } }],
        [{ ...failed, response: { status: ["failed"] } }],
        [{ ...failed, usage: { input_tokens: -1 } }],
        [{ ...failed, response: { status: "failed", usage: { input_tokens: -1, output_tokens: 0 } } }],
        [{ ...failed, response: { status: "failed", usage: false } }],
        [{ type: "response.completed", response: { status: "completed", usage: null } }],
    ]) {
        const mock = upstreamMock(() => sse(...events));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            await (await post(a.rootUrl + "/responses", { stream: true })).text();
            const result = await a.finish();
            expect(result.violations).toContain("incomplete provider stream");
            expect(result.providerStoppedByCutoff).toBe(false);
            expect(result.relay.calls.filter(call => !call.estimated)).toEqual([]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("an interrupted stream cannot conceal invalid or excessive interim usage", async () => {
    for (const usage of [
        { input_tokens: -1, output_tokens: 0 },
        { input_tokens: 1, output_tokens: 1, output_tokens_details: { reasoning_tokens: 2 } },
        { input_tokens: 101, output_tokens: 0 },
    ]) {
        const interim = { type: "response.in_progress", response: { status: "in_progress", usage } };
        const mock = upstreamMock(() => eventStream("data: " + JSON.stringify(interim) + "\r\r"));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            await (await post(a.rootUrl + "/responses", { stream: true })).text();
            const result = await a.finish();
            expect(result.violations).toContain(usage.input_tokens > 100 ? "reservation exceeded" : "incomplete provider stream");
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("Rule G meters a TCP break during HTTP 200 SSE without a terminal event", async () => {
    const release = Promise.withResolvers<void>();
    const upstream = Bun.listen({
        hostname: "127.0.0.1", port: 0,
        socket: {
            data(socket) {
                socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 1000\r\n\r\n" +
                    'data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
                release.promise.then(() => socket.end());
            },
        },
    });
    const relay = startRelay({ upstream: "http://127.0.0.1:" + upstream.port, tariff });
    try {
        const a = relay.openAttempt();
        const reader = (await post(a.rootUrl + "/responses", { stream: true, input: "x".repeat(100) })).body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("partial");
        release.resolve();
        expect((await reader.read()).done).toBe(true);
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toHaveLength(1);
        expect(result.relay.calls[0]).toMatchObject({ estimated: true, inputTokens: 100, outputTokens: 20, costMicros: 260 });
    } finally {
        release.resolve();
        await relay.stop();
        upstream.stop(true);
    }
});

test("a Chat bill stays provisional across network reads and a split CRLF delimiter", async () => {
    const release = Promise.withResolvers<void>();
    const mock = upstreamMock(() => eventStream(new ReadableStream({
        async start(controller) {
            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(chatBill) + "\r\n\r\n: waiting\r\n\r"));
            await release.promise;
            controller.enqueue(new TextEncoder().encode("\ndata: " + JSON.stringify(generation) + "\n\ndata: [DONE]\n\n"));
            controller.close();
        },
    })));
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const reader = (await post(a.rootUrl + "/chat/completions", { stream: true })).body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("usage");
        release.resolve();
        const result = await a.finish();
        expect(result.violations).toContain("incomplete provider stream");
        expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
        await reader.cancel();
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
});

test("held-open malformed terminal events cannot turn into clean timeout estimates", async () => {
    for (const frame of [
        ...["completed", "cancelled"].map(status =>
            "data: " + JSON.stringify({ type: "response." + status, response: { status } })),
        'event: response.completed\ndata: {"response":{"status":"completed","usage":null}}',
        'event: response.in_progress\nevent: response.completed\ndata: {"response":{"status":"completed"}}',
        "event: response.failed\ndata:", "event: response.incomplete\ndata: [DONE]",
        "data: " + JSON.stringify({ ...completed, response: { status: "completed", usage: {} } }),
        "data: " + JSON.stringify({ ...completed, response: { ...completed.response, status: "queued" } }),
        "event: response.cancelled\ndata: " + JSON.stringify(completed),
    ]) {
        const release = Promise.withResolvers<void>();
        const mock = upstreamMock(() => eventStream(new ReadableStream({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode(": ready\n\n"));
                await release.promise;
                controller.enqueue(new TextEncoder().encode(frame + "\n\n"));
            },
        })));
        const relay = startRelay({ upstream: mock.url.origin, tariff, drainMs: 1_000 });
        try {
            const a = relay.openAttempt();
            const reader = (await post(a.rootUrl + "/responses", { stream: true })).body!.getReader();
            await reader.read();
            a.cutoff(true);
            release.resolve();
            const result = await a.finish();
            expect(result.violations).toContain("incomplete provider stream");
            expect(result.providerStoppedByCutoff).toBe(false);
            expect(result.relay.calls.filter(call => !call.estimated)).toEqual([]);
            await reader.cancel();
        } finally {
            release.resolve();
            await relay.stop();
            await mock.stop(true);
        }
    }
}, 15_000);

test("only consistent terminal Responses evidence releases a full reservation", async () => {
    for (const stream of [false, true]) {
        for (const status of ["completed", "in_progress", "queued", "unknown", undefined, "failed", "incomplete"]) {
            const response = { status, usage: responseUsage };
            const mock = upstreamMock(async req => {
                // Consume the large upload before the next request reuses the connection.
                await req.bytes();
                return stream ? sse({ type: "response.completed", response }) : Response.json(response);
            });
            const relay = startRelay({ upstream: mock.url.origin, tariff: { ...tariff, maxInputTokens: LIMITS.tokens - 40, maxOutputTokens: 40,
                inputMicrosPerMillion: 1, cachedMicrosPerMillion: 1 } });
            try {
                const a = relay.openAttempt();
                const input = "x".repeat(LIMITS.tokens);
                await (await post(a.rootUrl + "/responses", { stream, input })).text();
                const child = await post(a.childUrl + "/responses", { stream, input, max_output_tokens: 20 });
                await child.text();
                const valid = status === "completed" || (!stream && (status === "failed" || status === "incomplete"));
                expect(child.status).toBe(valid ? 200 : 429);
                const settled = await a.finish();
                expect(settled.violations.length === 0).toBe(valid);
                expect(settled.relay.calls.filter(call => !call.estimated)).toHaveLength(valid ? 2 : 0);
            } finally {
                await relay.stop();
                await mock.stop(true);
            }
        }
    }
});

test("a stream cannot restart after terminal settlement", async () => {
    const mock = upstreamMock(() => sse({ type: "response.completed",
        response: { status: "completed", usage: responseUsage } }, progress));
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        await (await post(a.rootUrl + "/responses", { stream: true })).text();
        const result = await a.finish();
        expect(result.violations).toContain("incomplete provider stream");
        expect(result.providerStoppedByCutoff).toBe(false);
        expect(result.relay.calls).toHaveLength(1);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("reasoning must be a safe subset of output across both routes and encodings", async () => {
    for (const chat of [false, true]) for (const stream of [false, true]) {
        for (const reasoning_tokens of [0, 5, -1, 1.5, 25, "2", null, {}, Number.MAX_SAFE_INTEGER + 1]) {
            const usage = chat ? { ...chatUsage, completion_tokens_details: { reasoning_tokens } }
                : { ...responseUsage, output_tokens_details: { reasoning_tokens } };
            const response = { status: "completed", usage };
            const mock = upstreamMock(() => stream
                ? sse(chat ? { choices: [], usage } : { type: "response.completed", response })
                : Response.json(chat ? { choices: [], usage } : response));
            const relay = startRelay({ upstream: mock.url.origin, tariff });
            try {
                const a = relay.openAttempt();
                await (await post(a.rootUrl + (chat ? "/chat/completions" : "/responses"), { stream })).text();
                const result = await a.finish();
                if (reasoning_tokens === 0 || reasoning_tokens === 5) {
                    expect(result.violations).toEqual([]);
                    expect(result.relay.calls).toMatchObject([{ outputTokens: 5, costMicros: 30 }]);
                } else {
                    expect(result.violations.length).toBeGreaterThan(0);
                    expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
                }
            } finally {
                await relay.stop();
                await mock.stop(true);
            }
        }
    }
}, 20_000);

function manifest(runRole: RunRole): RunManifest {
    const stage = runRole === "diagnostic" ? "pilot" : "held_out";
    return { protocol: PROTOCOL, runRole, stage, runId: "mock-" + runRole, environmentId: "isolated-" + runRole,
        relayPolicySha256: policySha256(tariff),
        tasks: Array.from({ length: stage === "pilot" ? 12 : 134 }, (_, index) => ({
            taskId: stage + "-" + index, stratum: index % 2 ? "prime_envs" : "harbor",
            seeds: stage === "pilot" ? [1] : [0, 1, 2, 3, 4],
        })) };
}

let buildDir: string;
beforeAll(async () => {
    buildDir = await mkdtemp(join(tmpdir(), "c02-build-"));
    const cc = Bun.spawnSync(["cc", join(import.meta.dir, "mock-adapter.c"), "-o", join(buildDir, "adapter"),
        ...(process.platform === "darwin" ? [] : ["-lcrypto"])]);
    if (!cc.success) throw new Error(cc.stderr.toString());
}, 20_000);
afterAll(async () => {
    if (buildDir) await rm(buildDir, { recursive: true, force: true });
});

// Faults require control over the exact export or an intentionally unfinished request.
function faultCommand(mode: "pending" | "late" | "malformed" | "unmetered" | "metadata" | "overrun" | "retry" | StreamProbe) {
    return [process.execPath, "-e", `
        import { env } from "node:process";
        const mode = process.argv[1];
        let fault;
        if (mode !== "unmetered") {
            const chat = mode === "overrun" || mode.startsWith("chat");
            const reserve = ${fullReservation.toString()};
            const probe = mode.startsWith("chat") || mode.startsWith("responses");
            const body = probe || mode === "overrun" ? reserve(mode === "overrun" ? 168_000 : 68_000, chat, !mode.endsWith("-json"))
                : { model: "fixture", stream: mode === "pending" || mode === "retry" };
            const send = () => fetch(env.OPENAI_BASE_URL + (chat ? "/chat/completions" : "/responses"),
                { method: "POST", body: JSON.stringify(body) });
            const response = await send();
            if (mode === "pending") await response.body.getReader().read();
            else if (mode === "metadata") fault = (await response.json()).id;
            else {
                const text = await response.text();
                if (mode === "retry" && !text.includes("response.completed") &&
                    !(await (await send()).text()).includes("response.completed")) process.exit(1);
                if (mode === "chat-retry" && !text.includes("[DONE]") && (await send()).status !== 429) process.exit(1);
                if (probe && (await fetch(env.CODEDIVE_CHILD_BASE_URL + "/responses", {
                    method: "POST", body: JSON.stringify(reserve(100_000, false))
                })).status !== 429) process.exit(1);
            }
        }
        const timestamp = new Date(Date.now() + (mode === "late" ? 700000 : 0)).toISOString();
        const step = { step_id: 1, source: "agent", message: "", timestamp };
        const doc = { schema_version: "ATIF-v1.8", trajectory_id: "root",
            session_id: env.CODEDIVE_ATTEMPT_ID, agent: { name: "mock", version: "1" }, steps: [step] };
        if (mode === "malformed") step.observation = { results: [42] };
        if (mode === "metadata") {
            step.message = fault === "high" ? "😃".slice(0, 1) : fault === "low" ? "😃".slice(1) : "😃";
            if (fault === "deep") for (let i = 0; i < 210; i++) doc.extra = { child: doc.extra };
            doc.subagent_trajectories = [{ ...doc, trajectory_id: "child", steps: [{ ...step }] }];
            const ref = { trajectory_id: "child", extra: { subagent_type: "worker" } };
            step.tool_calls = [{ tool_call_id: "fork", function_name: "spawn", arguments: {}, extra: {} }];
            step.observation = { results: [{ source_call_id: "fork", subagent_trajectory_ref: [ref] }] };
            if (fault === "observation-extra") step.observation.extra = {};
            if (fault === "reference-type") ref.subagent_type = "worker";
        }
        const trajectory = (fault === "bom" ? "\\ufeff" : "") + JSON.stringify(doc);
        await Bun.write("trajectory.json", trajectory);
        await Bun.write("result.json", JSON.stringify({ outcome: mode === "pending" ? "fail" : "pass",
            trajectorySha256: new Bun.CryptoHasher("sha256").update(trajectory).digest("hex") }));
        process.exit(0);
    `, mode];
}

function setPilotProbe(plan: RunConfig, mode: "metadata" | "overrun" | "retry" | StreamProbe) {
    // For this frozen cohort, prime runs slot 45 and prime_high runs slot 48.
    const native = [join(buildDir, "adapter"), "responses", "1", "{stratum}", "{taskId}"];
    for (const arm of ARMS) plan.commands[arm] = native;
    plan.commands[mode === "retry" ? "prime" : "prime_high"] = [
        "sh", "-c", 'if [ "$1" = pilot-11 ]; then shift 3; exec "$@"; fi; exec "$3" responses 1 "$2" "$1"',
        "probe", "{taskId}", "{stratum}", join(buildDir, "adapter"), ...faultCommand(mode)];
}

function config(role: RunRole, upstream: string): RunConfig {
    const cmd = [join(buildDir, "adapter"), "{arm}", "{seed}", "{stratum}", "{taskId}"];
    return { manifest: manifest(role), relay: { tariff, upstream }, mockConcurrency: role === "diagnostic" ? 1 : 32,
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
        for (const [run, log] of [[primaryInput, first.audit], [replayInput, second.audit]] as const) {
            const records = log.trimEnd().split("\n").map(line => JSON.parse(line));
            const result = records.pop().gate;
            expect(result.numericConditionsMet).toBe(true);
            expect(result.independentAcceptance).toBe("UNVERIFIED");
            expect(result.evidenceBinding?.manifestSha256).toBe(manifestSha256(run.manifest));
            expect(result.report.attempts).toBe(2680);
            expect(result.report.point.primaryMeetsTarget).toBe(true);
            expect(result.report.bootstrap.primaryLowerMeetsTarget).toBe(true);
            expect(result.report.guards.onPassRateAtLeastPrime).toBe(true);
            expect(result.report.arms.prime.failures.fail).toBe(134);
            expect(result.report.arms.on.passes).toBe(670);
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
}, 180_000);

test("header and URL routing share exact cached and reasoning accounting with per-call rounding", async () => {
    const marker = crypto.randomUUID();
    env.C02_MOCK_UPSTREAM = marker;
    let authenticated = 0;
    const mock = upstreamMock(req => {
        if (req.headers.get("authorization") === "Bearer " + marker) authenticated++;
        return Response.json({ choices: [], usage: chatUsage });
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
        const mock = upstreamMock(async req => {
            await req.bytes();
            count++;
            entered.resolve();
            await release.promise;
            return Response.json({ status: "completed", usage: { input_tokens: maxInputTokens, output_tokens: 1 } });
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: rates });
        try {
            const a = relay.openAttempt();
            const pending = post(a.rootUrl + "/responses", { input: "x".repeat(maxInputTokens) });
            await entered.promise;
            const child = post(a.childUrl + "/responses");
            await Bun.sleep(20);
            expect(count).toBe(1);
            release.resolve();
            expect((await pending).status).toBe(200);
            expect((await child).status).toBe(429);
            expect((await post(a.childUrl + "/responses")).status).toBe(429);
            expect(count).toBe(1);
            const result = await a.finish();
            expect(result.relay.capacityRefusals).toBe(2);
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
                '{"status":"in_progress","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: response.completed\r'));
            await release.promise;
            const bytes = encode('\ndata: {"type":"response.completed","response":\r\ndata: ' +
                JSON.stringify({ status: "completed", usage: responseUsage }) + '}\r\n\r\n');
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
        release.resolve();
        const result = await a.finish();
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
        const mock = upstreamMock(() => Response.json({ status: "completed", usage }));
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

test("cutoff aborts an outstanding JSON request without mislabeling another attempt", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const mock = upstreamMock(async () => {
        started.resolve();
        await release.promise;
        return Response.json({ status: "completed", usage: responseUsage });
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const b = relay.openAttempt();
        const request = post(a.rootUrl + "/responses");
        await started.promise;
        a.cutoff();
        const result = await a.finish();
        expect(result.providerStoppedByCutoff).toBe(false);
        expect(result.violations).toContain("provider active at cutoff");
        expect((await request).status).toBe(502);
        expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
        expect((await b.finish()).violations).toEqual([]);
        expect(relay.violations.has("provider active at cutoff")).toBe(true);
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
});

test("an open provider stream at adapter exit cannot earn cleanup-only proof", async () => {
    const canceled = Promise.withResolvers<void>();
    const mock = upstreamMock(() => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(frame({ ...progress, created_at: 1 })));
        },
        cancel() { canceled.resolve(); },
    }), { headers: { "content-type": "text/event-stream" } }));
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const { observation, audit } = await runAttempt(relay, slot, faultCommand("pending"), 1_500);
        expect(audit.trajectory).toBeDefined();
        expect(audit.cutoff).toBe(false);
        expect(audit.providerStoppedByCutoff).toBe(false);
        expect(audit.violations).toContain("provider active at cutoff");
        expect(observation).toMatchObject({ outcome: "error", postCutoffWork: true });
        expect(audit.cleanupLagMs).toBe(0);
        await canceled.promise;
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
}, 10_000);

async function pilotCLI(plan: RunConfig, shortDeadline = false) {
    const file = join(buildDir, "pilot.json");
    await Bun.write(file, JSON.stringify(plan));
    const args = [process.execPath];
    if (shortDeadline) {
        // Shorten only the controller and meter timers in this CLI subprocess.
        const preload = join(buildDir, "deadline.js");
        await Bun.write(preload, `
            const timer = globalThis.setTimeout;
            globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms >= 590000 && ms <= 600000 ? 800 : ms, ...args);
        `);
        args.push("--preload", preload);
    }
    const cli = Bun.spawn([...args, join(import.meta.dir, "cli.ts"), file], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    const [exit, out, err] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
    const rows = err.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line)).filter(row => row.observation);
    expect(rows).toHaveLength(48);
    expect(rows[47].observation.arm).toBe("prime_high");
    expect(rows.slice(0, 47).every(row => row.observation.outcome === "pass")).toBe(true);
    return { exit, out, err, last: rows[47] };
}

test.each(["", failedEvent])("Responses error and billed retry with echoed configuration keep all 48 CLI pilot slots scoreable (%#)", async tail => {
    let hits = 0;
    const echo = { instructions: [{ metadata: { usage: "note" } }], tool_choice: { choices: ["ask"] } };
    const mock = upstreamMock(() => ++hits === 45 ? eventStream(errorEvent + tail)
        : sse({ ...completed, response: { ...completed.response, ...echo } }));
    try {
        const plan = config("diagnostic", mock.url.origin);
        setPilotProbe(plan, "retry");
        const { exit, out } = await pilotCLI(plan);
        expect(exit).toBe(0);
        expect(hits).toBe(49);
        const input = JSON.parse(out);
        expect(input.observations[44].relay.calls).toMatchObject([{ estimated: true }, { costMicros: 30 }]);
        expect(measureThresholds(input).pilotComplete).toBe(true);
    } finally {
        await mock.stop(true);
    }
}, 25_000);

test("slot 48 rejects ambiguous billing, envelope and lifecycle evidence before scoring or retry", async () => {
    for (const [probe, payload, reason, cost] of streamFaults) {
        let hits = 0, bytes = 0;
        const mock = upstreamMock(async req => {
            bytes = (await req.bytes()).length;
            if (++hits === 48) return probe.endsWith("-json")
                ? new Response(payload, { headers: { "content-type": "application/json" } }) : eventStream(payload);
            return req.url.endsWith("completions") ? sse(chatBill) : sse(completed);
        });
        try {
            const plan = config("diagnostic", mock.url.origin);
            plan.relay.tariff = capRates;
            plan.manifest.relayPolicySha256 = policySha256(capRates);
            setPilotProbe(plan, probe);
            const { exit, out, last } = await pilotCLI(plan);
            expect(exit).toBe(2);
            expect(out).toBe("");
            expect(hits).toBe(48);
            expect(bytes).toBe(68_000);
            expect(last.audit.exitCode).toBe(0);
            expect(last.audit.violations).toContain(reason);
            expect(last.observation.outcome).toBe("error");
            expect(last.observation.costMicros).toBeGreaterThanOrEqual(250_000);
            if (cost) {
                expect(last.observation.relay.calls).toMatchObject([{ estimated: true, inputTokens: 68_000,
                    outputTokens: cost === 250_010 ? 8_001 : 8_000, costMicros: cost }]);
            }
        } finally {
            await mock.stop(true);
        }
    }
}, 60_000);

test("slot 48 cannot hide provisional Chat overruns in a timeout estimate", async () => {
    for (const ending of ["\n\n", "\r\n\r\n", "\r\r"]) for (const [input, output] of [
        [168_001, 8_000], [168_000, 8_001],
    ] as const) {
        let calls = 0, size = 0;
        const mock = upstreamMock(async req => {
            size = (await req.bytes()).length;
            if (++calls < 48) return req.url.endsWith("completions") ? sse({ choices: [], usage: chatUsage }) : sse(completed);
            return eventStream(new ReadableStream({
                start(controller) { controller.enqueue(new TextEncoder().encode(chatFrame(input, output, ending))); },
            }));
        });
        try {
            const plan = config("diagnostic", mock.url.origin);
            plan.relay = { ...plan.relay, tariff: capRates, drainMs: 100 };
            plan.manifest.relayPolicySha256 = policySha256(capRates);
            setPilotProbe(plan, "overrun");
            const { exit, out, last } = await pilotCLI(plan, true);
            expect(calls).toBe(48);
            expect(size).toBe(168_000);
            expect(last.audit.cutoff).toBe(true);
            expect(last.audit.violations).toContain("reservation exceeded");
            expect(last.observation.outcome).toBe("error");
            expect(last.observation.relay.calls).toMatchObject([{ inputTokens: input, outputTokens: output,
                estimated: true, costMicros: input > 168_000 ? 500_003 : 500_010 }]);
            expect(exit).toBe(2);
            expect(out).toBe("");
        } finally {
            await mock.stop(true);
        }
    }
}, 30_000);

test("CLI verifies all 48 pilot slots and withholds scores for invalid ATIF or SSE", async () => {
    for (const [route, fault] of [
        ["metadata", "unicode"], ["metadata", "high"], ["metadata", "low"], ["metadata", "bom"], ["metadata", "deep"],
        ["metadata", "observation-extra"], ["metadata", "reference-type"],
        ["responses", "invalid-user"], ["responses", "duplicate"], ["responses", "truncated"],
        ["chat", "truncated"], ["chat", "generation"], ["chat", "cr-generation"],
        ["responses", "truncated-cr"], ["chat", "missing-done"],
    ] as const) {
        let calls = 0;
        const mock = upstreamMock(() => {
            const event = route === "chat" ? { choices: [], usage: chatUsage } : completed;
            calls++;
            if (route === "metadata") return Response.json({ ...completed.response, id: calls === 48 ? fault : "valid" });
            if (calls < 48) return sse(event);
            if (fault === "invalid-user") return sse({ ...event, id: fault });
            if (fault === "duplicate") return sse(event, event);
            if (fault === "generation") return sse(chatBill, generation);
            if (fault === "cr-generation") return eventStream("data: " + JSON.stringify(chatBill) +
                "\n\n: heartbeat\r\rdata: " + JSON.stringify(generation) + "\n\ndata: [DONE]\n\n");
            if (fault === "missing-done") return eventStream("data: " + JSON.stringify(chatBill) + "\n\n");
            return eventStream("data: " + JSON.stringify(event) + (fault === "truncated-cr" ? "\r" : ""));
        });
        try {
            const plan = config("diagnostic", mock.url.origin);
            if (route === "metadata" && fault !== "unicode") setPilotProbe(plan, route);
            else for (const arm of ARMS) plan.commands[arm] = fault === "unicode" ? faultCommand("metadata")
                : [join(buildDir, "adapter"), route, "1", "{stratum}", "{taskId}"];
            const { exit, out, err, last } = await pilotCLI(plan);
            expect(calls).toBe(48);
            if (fault === "unicode") {
                expect(exit).toBe(0);
                expect(last.observation.outcome).toBe("pass");
                expect(measureThresholds(JSON.parse(out)).pilotComplete).toBe(true);
                continue;
            }
            if (fault === "truncated" || fault === "truncated-cr" || fault === "missing-done") {
                expect(exit).toBe(0);
                expect(measureThresholds(JSON.parse(out)).pilotComplete).toBe(true);
                expect(last.audit.violations).toEqual([]);
                expect(last.observation.relay.calls).toMatchObject([{ estimated: true }]);
                expect(last.observation.outcome).toBe("error"); // An estimate alone cannot earn a pass.
                continue;
            }
            expect(out).toBe("");
            expect(exit).toBe(2);
            expect(err).toContain("Run refused or incomplete");
            expect(err).not.toContain("Unhandled");
            expect(last.observation.outcome).toBe("error");
            expect(last.observation.postCutoffWork).toBeUndefined();
            expect(last.audit.exitCode).toBe(0);
            const invalidAtif = route === "metadata" || fault === "invalid-user";
            if (!invalidAtif) expect(last.audit.trajectory.steps).toBe(1);
            expect(last.audit.violations).toContain(invalidAtif
                ? "invalid trajectory or adapter result" : "incomplete provider stream");
        } finally {
            await mock.stop(true);
        }
    }
}, 45_000);

test("verified late fail and error retain their outcomes and only receipt lag is exempt", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    const timeoutMs = 500;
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
        const { input } = await runMatrix({ ...config("diagnostic", mock.url.origin), mockConcurrency: 12 });
        const row = input.observations.find(r => r.arm === "prime")!;
        for (const outcome of ["fail", "error", "pass"] as const) {
            const command = [join(buildDir, "adapter"), outcome === "error" ? "error" : "prime",
                outcome === "fail" ? "0" : "1", "harbor", "pilot-fixture"];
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
        const missing = await runAttempt(delayed, slot, ["true"], timeoutMs);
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
        const { observation, audit } = await runAttempt(relay, slot, [process.execPath, "-e", script], timeoutMs, { graceMs: 100 });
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

test("only an entirely defunct process group can survive the final shutdown probe", () => {
    expect(zombiesOnly(42, "  42 Z\n  42 Z+\n  420 S\n")).toBe(true);
    for (const snapshot of ["42 Z\n42 S", "42 D", "42 T", "42 R", "42", "420 Z", ""]) {
        expect(zombiesOnly(42, snapshot)).toBe(false);
    }
});

test("the shutdown probe recognizes a real unreaped group leader", async () => {
    const parent = Bun.spawn([join(buildDir, "adapter"), "zombie"], { stdin: "pipe", stdout: "pipe" });
    try {
        const pid = Number(new TextDecoder().decode((await parent.stdout.getReader().read()).value));
        expect(pid).toBeGreaterThan(0);
        const ps = Bun.spawnSync(["ps", "-A", "-o", "pgid=,stat="]);
        expect(ps.success).toBe(true);
        expect(zombiesOnly(pid, ps.stdout.toString())).toBe(true);
    } finally {
        parent.stdin.end();
        expect(await parent.exited).toBe(0);
    }
});

test("a 410 in the TERM handler stays unbilled across a denied shutdown probe", async () => {
    let requests = 0;
    const mock = upstreamMock(() => { requests++; return Response.json({ usage: responseUsage }); });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    const kill = process.kill.bind(process);
    let probes = 0;
    const probe = spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid < 0 && signal === 0 && ++probes === 1) throw Object.assign(new Error("probe"), { code: "EPERM" });
        return kill(pid, signal);
    });
    try {
        const script = `
            import { env } from "node:process";
            process.on("SIGTERM", async () => {
                const r = await fetch(env.CODEDIVE_CHILD_BASE_URL + "/responses", {method:"POST", body:"{}"});
                process.exit(r.status === 410 ? 0 : 1);
            });
            setInterval(() => {}, 1000);
        `;
        const { observation, audit } = await runAttempt(relay, slot, [process.execPath, "-e", script], 1_500, { graceMs: 500 });
        expect(observation.outcome).toBe("timeout");
        expect(observation.postCutoffWork).toBeUndefined();
        expect(audit.exitCode).toBe(0);
        expect(audit.violations).toEqual([]);
        expect(audit.refusedCallsAfterCutoff).toBe(1);
        expect(observation.relay.refusedCallsAfterCutoff).toBe(1);
        expect(probes).toBeGreaterThan(1);
        const expired = relay.openAttempt(performance.now() - 1);
        expect((await post(expired.rootUrl + "/responses")).status).toBe(410);
        expect(requests).toBe(0);
    } finally {
        probe.mockRestore();
        await relay.stop();
        await mock.stop(true);
    }
});

test("ATIF checks exact UTF-8 bytes and all Unicode keys and values before duplicate fields collapse", () => {
    const now = Date.now();
    const attemptId = "unicode";
    const step = { step_id: 1, source: "agent", timestamp: new Date(now).toISOString(), message: "😃" };
    const doc = { schema_version: "ATIF-v1.8", trajectory_id: "root", session_id: attemptId,
        agent: { name: "mock", version: "1" }, steps: [step] };
    const json = JSON.stringify(doc);
    const encoder = new TextEncoder();
    function verify(bytes: string | Uint8Array) {
        return verifyTrajectory(bytes, { startedAtMs: now, cutoffMs: now, attemptId, requireChild: false,
            contentSha256: sha256(bytes) });
    }
    function reject(text: string) {
        expect(() => verify(encoder.encode(text))).toThrow();
        expect(() => verify(text)).toThrow();
    }
    const extra = (fields: string) => json.slice(0, -1) + ',"extra":{' + fields + '}}';
    expect(verify(encoder.encode(json)).steps).toBe(1);
    expect(verify(json.replace("😃", "\\ud83d\\ude03")).steps).toBe(1);
    expect(verify(extra('"😃":["\\\\ud800","\\ufeff"],"x":-0,"x":18446744073709551616')).steps).toBe(1);
    reject("\ufeff" + json);
    reject(json + "!");
    expect(() => verify(Uint8Array.from([0xed, 0xa0, 0x80]))).toThrow();
    for (const half of ["😃".slice(0, 1), "😃".slice(1)]) {
        const escaped = JSON.stringify(half);
        reject(json.replace('"😃"', escaped));
        reject(extra(escaped + ':{"key":1}'));
        reject(extra('"x":[{"key":' + escaped + '}]'));
        reject(extra('"x":' + escaped + ',"\\u0078":0'));
        reject(JSON.stringify({ ...doc, agent: { ...doc.agent, tool_definitions: [{ name: half }] } }));
        reject(JSON.stringify({ ...doc, steps: [{ ...step, tool_calls: [
            { tool_call_id: "a", function_name: "f", arguments: { nested: [half] } }] }] }));
        expect(() => verify(json.replace("😃", half))).toThrow();
    }
    const nested = (n: number) => '"x":' + "[".repeat(n) + "0" + "]".repeat(n);
    expect(verify(extra(nested(126))).steps).toBe(1); // Root and extra count toward 128.
    reject(extra(nested(127)));
    reject(extra(nested(210) + ',"x":0'));
    expect(verify(extra('"text":' + JSON.stringify('"{[\\'.repeat(210)))).steps).toBe(1);
    expect(verify(extra('"x":' + "9".repeat(4_300))).steps).toBe(1);
    reject(extra('"x":' + "9".repeat(4_301)));
    reject(extra('"x":NaN'));
    reject(extra('"x":Infinity'));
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

test("ATIF text results and deterministic dispatch must be structurally consistent", () => {
    const now = Date.now();
    const attemptId = crypto.randomUUID();
    function verify(extra: object) {
        const bytes = JSON.stringify({ schema_version: "ATIF-v1.8", session_id: attemptId, trajectory_id: "root",
            agent: { name: "mock", version: "1" }, steps: [{ step_id: 1, source: "agent", message: "",
                timestamp: new Date(now).toISOString(), tool_calls: [{ tool_call_id: "a", function_name: "job", arguments: {} }],
                llm_call_count: 0, observation: { results: [{ source_call_id: "a", content: "ok" }] }, ...extra }] });
        return verifyTrajectory(bytes, { startedAtMs: now, cutoffMs: now, attemptId, requireChild: false, contentSha256: sha256(bytes) });
    }
    expect(verify({}).steps).toBe(1);
    for (const result of [42, null, [], {}, { content: {} }, { content: [] }, { content: 1 }]) {
        expect(() => verify({ observation: { results: [result] } })).toThrow();
    }
    for (const change of [{ metrics: { prompt_tokens: 1 } }, { reasoning_content: "reason" },
        { llm_call_count: -1 }, { llm_call_count: 1.5 }, { llm_call_count: "0" }]) {
        expect(() => verify(change)).toThrow();
    }
});

test("ATIF checks source-specific fields, optional objects and metrics throughout the tree", () => {
    const now = Date.now();
    const attemptId = crypto.randomUUID();
    const step = { step_id: 1, timestamp: new Date(now).toISOString(), source: "agent", message: "" };
    const child = { schema_version: "ATIF-v1.8", agent: { name: "mock", version: "1", extra: {} },
        trajectory_id: "child", steps: [step] };
    const reference = { trajectory_id: "child", session_id: attemptId, extra: { subagent_type: "worker" } };
    const result = { content: "ok", source_call_id: "fork", subagent_trajectory_ref: [reference], extra: {} };
    const agent = { ...step, step_id: 2, model_name: "mock", reasoning_content: "", reasoning_effort: 0.5,
        metrics: { prompt_tokens: 3, completion_tokens: 2, cached_tokens: 3, cost_usd: 0.001,
            prompt_token_ids: [1, 2, 3], completion_token_ids: [1, 2], logprobs: [-2, -1], extra: {} },
        tool_calls: [{ tool_call_id: "fork", function_name: "spawn", arguments: {}, extra: {} }],
        observation: { results: [result] }, extra: {} };
    const user = { ...step, source: "user", observation: { results: [{ content: "event" }] } };
    const root = { ...child, trajectory_id: "root", session_id: attemptId, steps: [user, agent],
        agent: { ...child.agent, model_name: "mock", tool_definitions: [{ name: "spawn" }] },
        final_metrics: { total_steps: 2, total_cost_usd: 0.001, extra: {} }, extra: {}, subagent_trajectories: [child] };
    function verify(change: object) {
        const bytes = JSON.stringify({ ...root, ...change });
        return verifyTrajectory(bytes, { startedAtMs: now, cutoffMs: now, attemptId, requireChild: true, contentSha256: sha256(bytes) });
    }
    const invalid = (change: object) => expect(() => verify(change)).toThrow();
    const badStep = (change: object) => invalid({ steps: [user, { ...agent, ...change }] });
    const badResult = (change: object) => badStep({ observation: { results: [{ ...result, ...change }] } });
    expect(verify({}).steps).toBe(3);
    for (const extra of [{}, null]) badStep({ observation: { ...agent.observation, extra } });
    badResult({ subagent_trajectory_ref: [{ ...reference, subagent_type: "worker" }] });
    for (const source of ["user", "system"]) {
        const event = { ...user, source };
        expect(verify({ steps: [{ ...event, metrics: null, extra: null }, agent] }).steps).toBe(3);
        for (const field of [{ metrics: {} }, { model_name: "" }, { reasoning_content: "" },
            { reasoning_effort: "low" }, { tool_calls: [] }, { llm_call_count: 1 }]) {
            invalid({ steps: [{ ...event, ...field }, agent] });
        }
    }
    for (const extra of [17, [], "text", false]) {
        invalid({ extra });
        invalid({ agent: { ...child.agent, extra } });
        invalid({ final_metrics: { ...root.final_metrics, extra } });
        invalid({ subagent_trajectories: [{ ...child, extra }] });
        badStep({ extra });
        badStep({ tool_calls: [{ ...agent.tool_calls[0], extra }] });
        badStep({ observation: { ...agent.observation, extra } });
        badResult({ extra });
        badResult({ subagent_trajectory_ref: [{ ...reference, extra }] });
    }
    for (const field of [{ model_name: 1 }, { reasoning_content: {} }, { reasoning_effort: [] },
        { is_copied_context: 1 }, { metrics: 42 }, { metrics: [] }, { metrics: { extra: 17 } }]) badStep(field);
    for (const field of ["prompt_tokens", "completion_tokens", "cached_tokens", "cost_usd"]) {
        for (const value of [-1, false, "1", {}, ...(field === "cost_usd" ? [] : [1.5, 2 ** 53])]) {
            badStep({ metrics: { ...agent.metrics, [field]: value } });
        }
    }
    for (const metrics of [{ prompt_tokens: 1, cached_tokens: 2 }, { prompt_token_ids: [-1] },
        { completion_token_ids: [1.5] }, { logprobs: ["0"] }, { unknown_tokens: 1 }]) badStep({ metrics });
    invalid({ final_metrics: { total_cost_usd: -1 } });
    invalid({ agent: { ...child.agent, tool_definitions: [42] } });
    for (const ref of [null, [], 42, {}, { trajectory_id: " " }, { ...reference, session_id: 1 },
        { ...reference, subagent_type: [] }, { ...reference, trajectory_path: "elsewhere" }]) {
        badResult({ subagent_trajectory_ref: [ref] });
    }
    for (const refs of [[], {}, 42]) {
        invalid({ steps: [user, { ...agent, observation: { results: [
            { content: "text", subagent_trajectory_ref: refs }, result] } }] });
    }
});

test("preflight rejects wrong cohort, tariff drift, absent evidence and forged approval before dispatch", async () => {
    const mock = upstreamMock();
    try {
        const pilot = config("diagnostic", mock.url.origin);
        const primary = config("primary", mock.url.origin);
        await expect(runMatrix({ ...primary, relay: { ...primary.relay, keyVariable: "C02_MOCK_UPSTREAM" } }))
            .rejects.toThrow(/keyless loopback/);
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
        for (const arm of ARMS) plan.commands[arm] = faultCommand("late");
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

test("a malformed export cannot support a pass or cutoff proof", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const { observation, audit } = await runAttempt(relay, slot, faultCommand("malformed"));
        expect(audit.violations).toContain("invalid trajectory or adapter result");
        expect(observation.outcome).toBe("error");
        expect(observation.postCutoffWork).toBeUndefined();
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("crashes, missing exports and unmetered pass claims cannot earn credit", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        for (const command of [[process.execPath, "-e", "process.exit(1)"], [process.execPath, "-e", "void 0"],
            faultCommand("unmetered")]) {
            const { observation, audit } = await runAttempt(relay, slot, command);
            expect(observation).toMatchObject({ outcome: "error", tokens: 0, costMicros: 0 });
            expect(audit.violations).toEqual([]);
        }
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

const receiptType = "application/vnd.codedive.billing+json";
const serial = { "x-codedive-receipt-serial": "17" };

// Score the relay's own ledger without the controller's separate audit or journal.
function errorMatrix(relay: Observation["relay"]): ScoreInput {
    const pilot = manifest("diagnostic");
    pilot.relayPolicySha256 = relay.policySha256;
    const tasks = pilot.tasks.slice(0, 2);
    const observations = tasks.flatMap(({ taskId, stratum }) => ARMS.map((arm): Observation => ({
        ...slot, runId: pilot.runId, environmentId: pilot.environmentId, taskId, stratum, arm,
        outcome: "error", timeMs: 1, tokens: 0, costMicros: 0,
        relay: { policySha256: pilot.relayPolicySha256, enforcedCostCapMicros: LIMITS.costMicros, calls: [] },
    })));
    const row = observations[0]!;
    row.relay = relay;
    for (const call of relay.calls) {
        row.tokens += call.inputTokens + call.outputTokens;
        row.costMicros += call.costMicros;
    }
    return { manifest: { ...pilot, tasks }, observations };
}

test("only bound local validation, cutoff and capacity denials attest no charge", async () => {
    let hits = 0;
    const mock = upstreamMock(() => { hits++; return Response.json({}); });
    const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
    try {
        const a = relay.openAttempt();
        for (const [url, scope] of [[a.rootUrl + "/responses", "root"], [a.childUrl + "/chat/completions", "child"]]) {
            const denial = async (body: object, status: number, reason: string) => {
                const r = await post(url, body, serial);
                expect(r.status).toBe(status);
                expect(r.headers.get("content-type")).toBe(receiptType);
                const bytes = await r.text();
                expect(r.headers.get("content-length")).toBe(String(bytes.length));
                expect(bytes).toBe(JSON.stringify(["no_charge", 1, a.id, scope, 17, status, reason]));
            };
            await denial({ model: "wrong" }, 400, "validation");
            await denial({ input: "x".repeat(200_000) }, 429, "capacity");
            for (const bad of ["-1", "01", "1.2", "17, 17", "9007199254740992"]) {
                const r = await post(url, {}, { "x-codedive-receipt-serial": bad });
                expect(r.status).toBe(400);
                expect(await r.text()).toBe("");
            }
            expect(await (await post(url, { n: 2 })).text()).toBe("");
        }
        const headers = new Headers(serial);
        headers.append("x-codedive-receipt-serial", "18");
        expect((await post(a.rootUrl + "/responses", {}, headers)).status).toBe(400);
        a.cutoff();
        const late = await post(a.childUrl + "/responses", {}, serial);
        expect(late.status).toBe(410);
        expect(await late.json()).toEqual(["no_charge", 1, a.id, "child", 17, 410, "cutoff"]);
        const { relay: ledger } = await a.finish();
        expect(ledger).toMatchObject({ calls: [], capacityRefusals: 2, refusedCallsAfterCutoff: 1 });
        const input = errorMatrix(ledger);
        validatePartialRun(input);
        expect(scoreEvaluation(input).arms.prime).toMatchObject({ totalTokens: "0", totalCostMicros: "0",
            relaySummary: { failedCalls: 0, capacityRefusals: 2, refusedCallsAfterCutoff: 1 } });
        expect(hits).toBe(0);
    } finally { await relay.stop(); await mock.stop(true); }
});

test("billed 503 and 429 settle real input, cache and output with a relay-only receipt", async () => {
    const forwarded: (string | null)[] = [];
    const mock = upstreamMock(req => {
        forwarded.push(req.headers.get("x-codedive-receipt-serial"));
        const chat = req.url.endsWith("completions");
        return Response.json({ error: "busy", usage: chat ? { prompt_tokens: 7, completion_tokens: 0 } : responseUsage },
            { status: chat ? 503 : 429, headers: { "content-type": receiptType } });
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const first = await post(a.childUrl + "/chat/completions", {}, serial);
        expect(first.status).toBe(503);
        expect(first.headers.get("content-type")).toBe(receiptType);
        expect(await first.json()).toEqual(["billed", 1, a.id, "child", 17, 503, 7, 0, 14]);
        const next = await post(a.rootUrl + "/responses", {}, { "x-codedive-receipt-serial": "18" });
        expect(next.status).toBe(429);
        expect(await next.json()).toEqual(["billed", 1, a.id, "root", 18, 429, 12, 5, 30]);
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toMatchObject([
            { scope: "child", failed: true, httpStatus: 503, inputTokens: 7, outputTokens: 0, costMicros: 14 },
            { scope: "root", failed: true, httpStatus: 429, inputTokens: 12, cachedInputTokens: 6, outputTokens: 5, costMicros: 30 },
        ]);
        expect(forwarded).toEqual([null, null]);
        const input = errorMatrix(result.relay);
        validatePartialRun(input);
        expect(scoreEvaluation(input).arms.prime).toMatchObject({ totalTokens: "24", totalCostMicros: "44",
            relaySummary: { failedCalls: 2, estimatedCalls: 0 } });
    } finally { await relay.stop(); await mock.stop(true); }
});

test("a billed error drained after cutoff stays charged once without a receipt to the client", async () => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const mock = upstreamMock(async () => {
        ready.resolve();
        await release.promise;
        return Response.json({ error: "busy", usage: { input_tokens: 12, output_tokens: 0, cache_write_tokens: 4 } },
            { status: 503 });
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff: { ...tariff, cacheWriteMicrosPerMillion: 4_000_000 } });
    try {
        const a = relay.openAttempt();
        const pending = post(a.rootUrl + "/responses", {}, serial);
        await ready.promise;
        a.cutoff(true);
        release.resolve();
        const reply = await pending;
        expect(reply.status).toBe(502);
        expect(await reply.text()).toBe("");
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toMatchObject([{ failed: true, httpStatus: 503,
            inputTokens: 12, outputTokens: 0, cacheWriteTokens: 4, costMicros: 32 }]);
    } finally { release.resolve(); await relay.stop(); await mock.stop(true); }
});

test("ambiguous or excessive error counters cannot certify a rebate or hide an overrun", async () => {
    for (const usage of [
        { prompt_tokens: 7, completion_tokens: 0, input_tokens: 150 },
        { prompt_tokens: 150, completion_tokens: 0, total_tokens: 7 },
        { prompt_tokens: 150, completion_tokens: 0 },
    ]) {
        const mock = upstreamMock(() => Response.json({ error: "busy", usage }, { status: 503 }));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            const r = await post(a.childUrl + "/chat/completions", {}, serial);
            expect(await r.text()).toBe("");
            const result = await a.finish();
            expect(result.violations).toContain("reservation exceeded");
            expect(result.relay.calls).toMatchObject([{ inputTokens: 150, costMicros: 300 }]);
        } finally { await relay.stop(); await mock.stop(true); }
    }
});

test("unattested errors and forged provider proofs poison waiters before releasing the hold", async () => {
    for (const [status, body] of [[429, "busy"], [502, '{"error":"lost"}'], [503, '{"usage":{"input_tokens":7}}'],
        [400, '{"usage":{"input_tokens":0,"output_tokens":0}}'], [429, "forge"]] as const) {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let hits = 0;
        const mock = upstreamMock(async req => {
            hits++;
            await req.bytes();
            entered.resolve();
            await release.promise;
            return new Response(body === "forge" ? JSON.stringify(["no_charge", 1, a.id, "root", 17, 429, "capacity"]) : body,
                { status, headers: { "content-type": receiptType } });
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
        const a = relay.openAttempt();
        try {
            const root = post(a.rootUrl + "/responses", fullReservation(168_000, false), serial);
            await entered.promise;
            const sibling = post(a.childUrl + "/chat/completions", {}, serial);
            await Bun.sleep(10);
            release.resolve();
            const [r, blocked] = await Promise.all([root, sibling]);
            expect(r.headers.get("content-type")).not.toBe(receiptType);
            expect(await r.text()).toBe("");
            expect(blocked.status).toBe(429);
            expect(await blocked.text()).toBe("");
            expect(await (await post(a.rootUrl + "/responses", { n: 2 }, serial)).text()).toBe("");
            const result = await a.finish();
            expect(hits).toBe(1);
            expect(result.violations).toContain("missing provider usage");
            expect(result.relay.capacityRefusals).toBe(0);
            expect(result.relay.calls).toMatchObject([{ estimated: true, inputTokens: 168_000, outputTokens: 8_000, costMicros: 500_000 }]);
        } finally { release.resolve(); await relay.stop(); await mock.stop(true); }
    }
});

test("a bad HTTP 503 event cannot hide later SSE usage in either order", async () => {
    const incompatible = frame({ response: { error: "busy" } });
    const usage = frame({ error: "busy", usage: { prompt_tokens: 350, completion_tokens: 0 } });
    const extended = frame({ usage: { ...extendedWrites, prompt_tokens: 128, completion_tokens: 50 } });
    const duplicate = 'data: {"usage":{"completion_tokens":100,"cache_write_tokens_details":{"ttl_12h_tokens":0}},"usage":{}}\n\n';
    for (const [events, expected] of [
        [[incompatible, usage], { inputTokens: 350, outputTokens: 20, costMicros: 700 }],
        [[incompatible, "data: {\n\n", extended, usage],
            { inputTokens: 350, outputTokens: 50, costMicros: 790, ttl_12h_tokens: 128 }],
        [[extended, duplicate], { inputTokens: 128, outputTokens: 100, costMicros: 800, ttl_12h_tokens: 128 }],
    ] as const) for (const body of [events.join(""), [...events].reverse().join("")]) {
        let hits = 0;
        const mock = upstreamMock(() => {
            hits++;
            return new Response(body, { status: 503, headers: { "content-type": "text/event-stream" } });
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            const reply = await post(a.rootUrl + "/chat/completions", { input: "x".repeat(100), stream: true }, serial);
            expect(reply.status).toBe(502);
            expect(reply.headers.get("content-type")).not.toBe(receiptType);
            expect(await reply.text()).toBe("");
            const blocked = await post(a.childUrl + "/responses", {}, serial);
            expect(blocked.status).toBe(429);
            expect(await blocked.text()).toBe("");
            const result = await a.finish();
            expect(hits).toBe(1);
            expect(result.relay.calls).toHaveLength(1);
            expect(result.relay.calls[0]).toMatchObject(expected);
            expect(result.relay.calls[0]).toMatchObject({ estimated: true, unknownUsage: true, failed: true, httpStatus: 503 });
            expect(result.violations).toContain("reservation exceeded");
            if ("ttl_12h_tokens" in expected) expect(result.violations).toContain(extendedFault);
            else expect(result.violations).toContain(envelopeFault);
        } finally { await relay.stop(); await mock.stop(true); }
    }
});

test("dropped upstream replies return unproved 502 and record exactly one conservative charge", async () => {
    for (const status of [0, 503, 200]) {
        let hits = 0;
        const upstream = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: {
            data(socket) {
                hits++;
                if (!status) return socket.end();
                // Let fetch expose the actual status before breaking the body.
                socket.write("HTTP/1.1 " + status + " Error\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{}");
                setTimeout(() => socket.end(), 50);
            },
        } });
        const relay = startRelay({ upstream: "http://127.0.0.1:" + upstream.port, tariff });
        try {
            const a = relay.openAttempt();
            const r = await post(a.rootUrl + "/chat/completions", { input: "x".repeat(100) }, serial);
            expect(r.status).toBe(502);
            expect(await r.text()).toBe("");
            expect((await post(a.childUrl + "/responses", {}, serial)).status).toBe(429);
            const result = await a.finish();
            expect(result.violations).toContain("missing provider usage");
            expect(result.relay.calls).toMatchObject([{ scope: "root", estimated: true, unknownUsage: true,
                inputTokens: 100, outputTokens: 20, costMicros: 260 }]);
            const input = errorMatrix(result.relay);
            for (const score of [validatePartialRun, scoreEvaluation]) expect(() => score(input)).toThrow(/unknownUsage/);
            expect(result.relay.calls[0]!.failed).toBe(true);
            expect(result.relay.calls[0]!.httpStatus).toBe(status || undefined);
            expect(result.providerStoppedByCutoff).toBe(false);
            expect(hits).toBe(1);
        } finally { await relay.stop(); upstream.stop(true); }
    }
});

test("default drain meters late provider data but delivers zero bytes after cutoff", async () => {
    const release = Promise.withResolvers<void>();
    let hits = 0;
    const mock = upstreamMock(() => {
        if (++hits > 1) return Response.json(completed.response);
        return eventStream(new ReadableStream({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode(": admitted\n\n"));
                await release.promise;
                controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"late"}\r\r' +
                    "data: " + JSON.stringify(completed) + "\n\ndata: [DONE]\n\n"));
                controller.close();
            },
        }));
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    const timers = spyOn(globalThis, "setTimeout");
    try {
        const a = relay.openAttempt();
        const reader = (await post(a.rootUrl + "/responses", { stream: true })).body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe(": admitted\n\n");
        a.cutoff(true);
        expect(protocol.controller.drainMs).toBe(120_000);
        expect(timers.mock.calls.at(-1)?.[1]).toBe(120_000);
        expect((await post(a.childUrl + "/responses")).status).toBe(410);
        expect(hits).toBe(1);
        release.resolve();
        expect((await reader.read()).done).toBe(true);
        const result = await a.finish();
        expect(result.relay.refusedCallsAfterCutoff).toBe(1);
        expect(result.relay.capacityRefusals).toBe(0);
        expect(result.relay.calls).toMatchObject([{ inputTokens: 12, outputTokens: 5, costMicros: 30 }]);
        const b = relay.openAttempt();
        expect((await post(b.rootUrl + "/responses")).status).toBe(200);
        expect((await b.finish()).violations).toEqual([]);
        expect(hits).toBe(2);
        expect(relay.violations.size).toBe(0);
    } finally {
        timers.mockRestore();
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
});

test("default shutdown waits exactly ten seconds for a surviving group before KILL", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    // The real leader exits immediately. Simulate a surviving group on a monotonic test clock.
    let elapsed = 0, killed = false;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const sleep = spyOn(Bun, "sleep").mockImplementation(async ms => { elapsed += Number(ms); });
    const signals = spyOn(process, "kill").mockImplementation((_pid, signal) => {
        if (killed) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        if (signal === "SIGKILL") killed = true;
        return true;
    });
    try {
        const { audit } = await runAttempt(relay, slot, ["true"]);
        expect(protocol.controller.graceMs).toBe(10_000);
        expect(audit.signals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(elapsed).toBe(10_000);
    } finally {
        signals.mockRestore();
        sleep.mockRestore();
        clock.mockRestore();
        await relay.stop();
        await mock.stop(true);
    }
});

test("a pre-admitted timeout call drains to its actual terminal bill", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const mock = upstreamMock(async () => {
        entered.resolve();
        await release.promise;
        return Response.json({ status: "completed", usage: responseUsage });
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff, drainMs: 2_000 });
    try {
        const a = relay.openAttempt();
        const pending = post(a.rootUrl + "/responses");
        await entered.promise;
        a.cutoff(true);
        const settled = a.finish();
        release.resolve();
        await pending;
        const result = await settled;
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toMatchObject([{ inputTokens: 12, outputTokens: 5, costMicros: 30 }]);
        expect(result.relay.calls[0]!.estimated).toBeUndefined();
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
});

test("a silent provider at the actual controller deadline consumes the full reservation once", async () => {
    const release = Promise.withResolvers<void>();
    let bytes = 0;
    const mock = upstreamMock(async req => {
        bytes = (await req.bytes()).length;
        await release.promise;
        return Response.json({ status: "completed", usage: responseUsage });
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff: { ...tariff, cacheWriteMicrosPerMillion: 4_000_000 },
        drainMs: 80 });
    try {
        const command = [process.execPath, "-e", `
            import { env } from "node:process";
            await fetch(env.OPENAI_BASE_URL + "/responses", {method:"POST",body:'{"model":"fixture"}'});
        `];
        const { observation, audit } = await runAttempt(relay, slot, command, 1_500, { graceMs: 100 });
        expect(bytes).toBeGreaterThan(0);
        expect(observation).toMatchObject({ outcome: "timeout", tokens: bytes + 20, costMicros: 4 * bytes + 60 });
        expect(observation.relay.calls).toMatchObject([{ estimated: true, inputTokens: bytes, outputTokens: 20 }]);
        expect(audit.violations).toEqual([]);
        expect(audit.providerStoppedByCutoff).toBe(false);
        expect(audit.cleanupLagMs).toBeGreaterThanOrEqual(65);
        expect(relay.violations.size).toBe(0);
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
}, 10_000);

test.each(["LF", "CR"])("a malformed %s terminal during controller drain makes the timeout an error", async ending => {
    const release = Promise.withResolvers<void>();
    const mock = upstreamMock(() => new Response(new ReadableStream({
        async start(controller) {
            controller.enqueue(new TextEncoder().encode(": active\n\n"));
            await release.promise;
            controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"status":"completed"}}' +
                (ending === "LF" ? "\n\n" : "\r\r")));
        },
    }), { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } }));
    const relay = startRelay({ upstream: mock.url.origin, tariff, drainMs: 1_000 });
    try {
        const controlled = { ...relay, openAttempt(deadline?: number) {
            const meter = relay.openAttempt(deadline);
            return { ...meter, finish() { release.resolve(); return meter.finish(); } };
        } };
        const cmd = [join(buildDir, "adapter"), "responses", "1", "harbor", "pilot-0"];
        const { observation, audit } = await runAttempt(controlled, slot, cmd, 1_500, { graceMs: 100 });
        expect(audit.cutoff).toBe(true);
        expect(audit.violations).toContain("incomplete provider stream");
        expect(observation.outcome).toBe("error");
        expect(observation.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
}, 10_000);

test("hidden context, media, priority and paid tools get 400 before reservation or dispatch", async () => {
    let hits = 0;
    const mock = upstreamMock(() => { hits++; return Response.json(completed.response); });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        for (const route of ["/responses", "/chat/completions"]) {
            const url = a.rootUrl + route;
            for (const body of [
                { previous_response_id: "prior" }, { conversation: { id: "context" } }, { conversation: null },
                { prompt: { id: "template" } }, { prompt: null }, { prompt: "hidden" },
                { background: true }, { service_tier: "priority" }, { web_search_options: {} },
                { tools: [{ type: "web_search" }] }, { tools: [{ type: "file_search" }] },
                { tools: [{ type: "function" }, { type: "code_interpreter" }] },
            ]) expect((await post(url, body)).status).toBe(400);
            for (const type of ["input_image", "image_url", "input_file", "file", "input_audio", "item_reference"]) {
                const content = [{ type: "text", text: "hello" }, { type, id: "attachment" }];
                const message = { role: "user", content };
                const body = route === "/responses" ? { input: [message] } : { messages: [message] };
                expect((await post(url, body)).status).toBe(400);
            }
        }
        for (const body of [
            { input: [{ type: "input_image" }] }, { input: [{ id: "prior" }] },
            { input: [{ type: "function_call_output", output: [{ type: "input_file", file_id: "file" }] }] },
        ]) expect((await post(a.rootUrl + "/responses", body)).status).toBe(400);
        expect(hits).toBe(0);
        const text = { input: [{ role: "user", content: [{ type: "input_text", text: "file" }] }],
            tools: [{ type: "function", name: "read", parameters: { properties: { file: { type: "string" } } } }] };
        expect((await post(a.rootUrl + "/responses", text)).status).toBe(200);
        expect(hits).toBe(1);
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.refused).toBe(false);
        expect(result.relay.calls).toHaveLength(1);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
});

test("extended or unknown cache retention is refused before admission on both routes", async () => {
    let hits = 0;
    const mock = upstreamMock(() => { hits++; return Response.json(completed.response); });
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        for (const route of ["/responses", "/chat/completions"]) {
            for (const config of [
                { prompt_cache_retention: "12h" }, { prompt_cache_retention: "24h" }, { prompt_cache_ttl: "12h" },
                { prompt_cache_ttl: 43200 }, { prompt_cache_options: { mode: "implicit", ttl: "12h" } },
                { cache_control: { type: "ephemeral", ttl: "12h" } }, { prompt_cache: { retention: "extended" } },
                { cache_control: "24h" }, { prompt_cache: { ttl_seconds: 43200 } }, { prompt_cache_options: [] },
                { cache_write_ttl: "1h" }, { prompt_cache_lifetime: "12h" }, { prompt_cache_key: { ttl: "12h" } },
            ]) expect((await post(a.rootUrl + route, config)).status).toBe(400);
        }
        const part = { type: "input_text", text: "hello", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } };
        expect((await post(a.childUrl + "/responses", { prompt_cache_options: { ttl: "30m" },
            input: [{ role: "developer", content: [part] }] })).status).toBe(400);
        expect(hits).toBe(0);
        expect(await a.finish()).toMatchObject({ violations: [], refused: false,
            relay: { calls: [], capacityRefusals: 0 } });
    } finally { await relay.stop(); await mock.stop(true); }
});

test("structured cache overrides including function output are refused before reservation", async () => {
    let hits = 0;
    const mock = upstreamMock(async req => {
        hits++;
        const chat = req.url.endsWith("completions");
        if ((await req.json() as any).stream) return sse(chat ? chatBill : completed);
        return Response.json(chat ? chatBill : completed.response);
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff: capRates });
    try {
        const a = relay.openAttempt();
        const statuses: number[] = [];
        const defaults = { prompt_cache_options: { mode: "explicit", ttl: "30m" } };
        for (const url of [a.rootUrl, a.childUrl]) for (const stream of [false, true]) {
            for (const ttl of ["12h", "12H", " 12H ", "24h", "1d"]) {
                const part = { type: "input_text", text: "synthetic result", prompt_cache_breakpoint: { mode: "explicit", ttl } };
                const input = [{ type: "function_call_output", call_id: "call_read", output: [part] }];
                statuses.push((await post(url + "/responses", { ...defaults, stream, input })).status);
            }
            const bad = { prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } };
            for (const body of [
                { instructions: [{ role: "developer", content: [bad] }] },
                { input: [{ type: "function_call_output", output: [{ content: [bad] }] }] },
                { input: [{ type: "additional_tools", tools: [{ type: "function", ...bad }] }] },
                { input: [{ type: "function_call_output", output: [{ prompt_cache_options: { ttl: "12h" } }] }] },
                { tools: [{ type: "function", name: "lookup", ...bad }] },
            ]) statuses.push((await post(url + "/responses", { ...defaults, stream, ...body })).status);
            for (const body of [
                { messages: [{ role: "tool", content: [{ type: "text", text: "result", ...bad }] }] },
                { messages: [{ role: "user", prompt_cache_retention: "24h" }] },
                { tools: [{ type: "function", function: { name: "lookup", ...bad } }] },
            ]) statuses.push((await post(url + "/chat/completions", { stream, ...body })).status);
        }
        expect(hits).toBe(0);
        expect(new Set(statuses)).toEqual(new Set([400]));
        // This call needs the entire USD 0.50 ceiling. Any earlier reservation would block it.
        expect((await post(a.childUrl + "/responses", fullReservation(168_000, false, false))).status).toBe(200);
        expect(hits).toBe(1);
        const result = await a.finish();
        expect(result).toMatchObject({ violations: [], refused: false, relay: { capacityRefusals: 0 } });
        expect(result.relay.calls).toMatchObject([{ scope: "child", costMicros: 68 }]);
    } finally { await relay.stop(); await mock.stop(true); }
});

test("short cache lifetimes pass and user data cannot be mistaken for retention options", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    try {
        const a = relay.openAttempt();
        const text = '{"prompt_cache_breakpoint":{"mode":"explicit","ttl":"12h"}}';
        const properties = { ttl: { type: "string", default: "12h" }, prompt_cache_retention: { type: "string" },
            prompt_cache_breakpoint: { type: "object", properties: { ttl: { const: "12h" } } } };
        const tools = [{ type: "function", name: "lookup", parameters: { type: "object", properties } }];
        const data = { tools, metadata: { ttl: "12h", prompt_cache_retention: "12h" }, prompt_cache_key: "12h" };
        const input = [{ role: "user", content: [{ type: "input_text", text,
            prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" } }] }];
        for (const options of [{ prompt_cache_options: { mode: "explicit", ttl: "30m" } },
            { prompt_cache_retention: "in_memory" }, { prompt_cache_ttl: "5m" },
            { cache_control: { type: "ephemeral", ttl: "5m" } }, { prompt_cache: null }]) {
            expect((await post(a.rootUrl + "/responses", { ...data, ...options, input, instructions: text })).status).toBe(200);
            expect((await post(a.childUrl + "/chat/completions", { ...data, ...options,
                messages: [{ role: "user", content: text }] })).status).toBe(200);
        }
        for (const url of [a.rootUrl, a.childUrl]) for (const stream of [false, true]) {
            for (const ttl of [undefined, null, "30m", "5m", "in_memory"]) {
                const part = { type: "input_text", text, prompt_cache_breakpoint: { mode: "explicit", ttl } };
                const output = ttl === null ? text : [part];
                const res = await post(url + "/responses", { ...data, stream, instructions: text,
                    text: { format: { type: "json_schema", schema: { properties } } },
                    input: [{ type: "function_call_output", call_id: "call_read", output }] });
                expect(res.status).toBe(200);
                expect(await res.text()).toContain("usage");
            }
            const res = await post(url + "/chat/completions", { ...data, stream,
                tools: [{ type: "function", function: { name: "lookup", parameters: { properties } } }],
                messages: [{ role: "tool", content: [{ type: "text", text }] }] });
            expect(res.status).toBe(200);
            expect(await res.text()).toContain("usage");
        }
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls).toHaveLength(34);
    } finally { await relay.stop(); await mock.stop(true); }
});

test("all output fields clamp to the common ceiling and malformed ceilings never dispatch", async () => {
    const bodies: any[] = [];
    const mock = upstreamMock(async req => {
        bodies.push(await req.json());
        return req.url.endsWith("completions") ? Response.json({ choices: [], usage: chatUsage }) :
            Response.json({ status: "completed", usage: responseUsage });
    });
    const relay = startRelay({ upstream: mock.url.origin, tariff: { ...tariff, maxOutputTokens: undefined } });
    try {
        const a = relay.openAttempt();
        for (const field of ["max_output_tokens", "max_completion_tokens", "max_tokens"]) {
            const url = a.rootUrl + (field === "max_output_tokens" ? "/responses" : "/chat/completions");
            for (const value of [32_000, 100]) {
                expect((await post(url, { [field]: value })).status).toBe(200);
                expect(bodies.at(-1)[field]).toBe(Math.min(value, 8_000));
            }
            for (const value of [null, "5", 0, -1, 1.5, {}, false]) {
                expect((await post(url, { [field]: value })).status).toBe(400);
            }
        }
        expect(bodies).toHaveLength(6);
        expect((await a.finish()).violations).toEqual([]);
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
}, 15_000);

const primeRates = { model: tariff.model, maxInputTokens: 1_050_000, inputMicrosPerMillion: 2_000_000,
    cachedMicrosPerMillion: 100_000, cacheWriteMicrosPerMillion: 2_500_000, outputMicrosPerMillion: 10_000_000 };

for (const chat of [false, true]) for (const stream of [false, true]) {
    const route = chat ? "/chat/completions" : "/responses";
    const label = route + (stream ? " SSE" : " JSON");
    function reply(usage: object) {
        const value = chat ? { choices: [], usage } : { status: "completed", usage };
        return stream ? sse(chat ? value : { type: "response.completed", response: value }) : Response.json(value);
    }
    const details = chat ? "prompt_tokens_details" : "input_tokens_details";
    test("gpt-6.2-sol standard cache write breakdown bills once on " + label, async () => {
        const rates = { ...primeRates, model: "gpt-6.2-sol" };
        const usage = chat ? { prompt_tokens: 1200, completion_tokens: 2 } : { input_tokens: 1200, output_tokens: 2 };
        const empty = { ttl_30m_tokens: 0, ttl_12h_tokens: 0 };
        const split = { ...empty, ttl_30m_tokens: 1024 };
        const writes = { cache_write_tokens: 1024, cache_write_tokens_details: split };
        const reports = [
            { [details]: { cached_tokens: 64, cache_write_tokens: 0, cache_write_tokens_details: empty } },
            { [details]: { cached_tokens: 64, ...writes } },
            { ...writes, [details]: { cached_tokens: 64 } },
            { ...writes, [details]: { cached_tokens: 64, ...writes } },
            { cache_write_tokens_details: split, [details]: { cached_tokens: 64 } },
        ];
        let index = 0;
        const mock = upstreamMock(() => reply({ ...usage, ...reports[index++] }));
        const relay = startRelay({ upstream: mock.url.origin, tariff: rates });
        try {
            const a = relay.openAttempt();
            for (const _ of reports) {
                const result = await post(a.rootUrl + route, { model: rates.model, input: "x".repeat(1200), stream });
                expect(result.status).toBe(200);
                expect(await result.text()).toContain("cache_write_tokens_details");
            }
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.calls.map(c => [c.cacheWriteTokens, c.costMicros, !!c.estimated])).toEqual([
                [0, 2299, false], ...Array(4).fill([1024, 2811, false]),
            ]);
        } finally { await relay.stop(); await mock.stop(true); }
    });

    test("12h cache writes block retries and retain the extended rate on " + label, async () => {
        const usage = chat ? { prompt_tokens: 128, completion_tokens: 1 } : { input_tokens: 128, output_tokens: 1 };
        for (const report of [extendedWrites, { [details]: extendedWrites }, { ...extendedWrites, [details]: extendedWrites }]) {
            const mock = upstreamMock(() => reply({ ...usage, ...report }));
            const relay = startRelay({ upstream: mock.url.origin, tariff: { ...primeRates, maxInputTokens: 128, maxOutputTokens: 1 } });
            try {
                const a = relay.openAttempt();
                const response = await post(a.rootUrl + route, { stream, input: "x".repeat(128) });
                expect(await response.text()).toBe("");
                expect((await post(a.childUrl + route)).status).toBe(429);
                const result = await a.finish();
                expect(result.violations).toContain(extendedFault);
                expect(result.violations).toContain("reservation exceeded");
                expect(result.relay.calls).toMatchObject([{ estimated: true, inputTokens: 128, outputTokens: 1,
                    costMicros: 650, ttl_12h_tokens: 128 }]);
            } finally { await relay.stop(); await mock.stop(true); }
        }
    });

    test("malformed cache write breakdowns retain the reservation on " + label, async () => {
        const usage = chat ? chatUsage : responseUsage;
        for (const split of [null, [], 1, "bad", { ttl_12h_tokens: -1 }, { ttl_12h_tokens: "1" },
            { ttl_12h_tokens: 0.5 }, { ttl_12h_tokens: null }, { ttl_30m_tokens: Number.MAX_SAFE_INTEGER + 1 },
            { ttl_30m_tokens: -1 }, { ttl_30m_tokens: "4" }, { ttl_30m_tokens: 4.5 },
            { ttl_30m_tokens: 5, ttl_12h_tokens: 0 }, { ttl_30m_tokens: 4, ttl_12h_tokens: 1 }]) {
            await expectRejectedEnvelope(route, reply({ ...usage, cache_write_tokens: 4,
                [details]: { cache_write_tokens_details: split } }), "invalid cache write usage");
        }
    });
}

test("standalone scoring refuses covered 12h cache writes in journal observations without the audit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "c02-cache-"));
    let hits = 0;
    const usage = { input_tokens: 2048, output_tokens: 31, cache_write_tokens: 2048,
        cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 2048 } };
    const mock = upstreamMock(() => ++hits === 48 ? sse({ ...completed, response: { status: "completed", usage } })
        : sse(completed));
    try {
        const plan = config("diagnostic", mock.url.origin);
        plan.relay.tariff = primeRates;
        plan.manifest.relayPolicySha256 = policySha256(primeRates);
        setPilotProbe(plan, "responses");
        plan.resumeJournal = join(dir, "slots.jsonl");
        const { exit, out, last } = await pilotCLI(plan);
        expect(exit).toBe(2);
        expect(out).toBe("");
        expect(last.audit.violations).toContain(extendedFault);
        expect(last.audit.violations).not.toContain("reservation exceeded");
        const observations = (await Bun.file(plan.resumeJournal).text()).trimEnd().split("\n")
            .map(line => JSON.parse(line).observation);
        expect(observations).toHaveLength(48);
        const input = { manifest: plan.manifest, observations };
        expect(() => scoreEvaluation(input)).toThrow(/ttl_12h_tokens/);
        expect(() => measureThresholds(input)).toThrow(/ttl_12h_tokens/);
        const scorer = Bun.spawnSync([process.execPath, join(import.meta.dir, "../c02-scorer/score.ts"), "-"],
            { stdin: Buffer.from(JSON.stringify(input)) });
        expect(scorer.exitCode).toBe(1);
        expect(scorer.stdout.length).toBe(0);
        expect(scorer.stderr.toString()).toContain("ttl_12h_tokens");
        const call = observations[47].relay.calls[0];
        expect(call).toMatchObject({ estimated: true, costMicros: 250_000, ttl_12h_tokens: 2048 });
        delete call.ttl_12h_tokens;
        expect(() => scoreEvaluation(input)).toThrow(/unknownUsage/);
        await expect(runMatrix(plan)).rejects.toThrow(/journal/);
        expect(hits).toBe(48);
    } finally {
        await mock.stop(true);
        await rm(dir, { recursive: true, force: true });
    }
}, 25_000);

test("12h cache writes on failures, interrupted streams or contradictory envelopes cannot become free", async () => {
    const usage = { input_tokens: 128, output_tokens: 0, ...extendedWrites };
    const failedBill = { type: "response.failed", response: { status: "failed", usage } };
    for (const wire of [
        () => Response.json(failedBill.response),
        () => Response.json({ error: "busy", usage }, { status: 503 }),
        () => eventStream(errorEvent + frame(failedBill)),
        () => eventStream(frame({ type: "response.in_progress", response: { status: "in_progress", usage } })),
        () => eventStream("event: response.completed\n" + frame(failedBill)),
        () => eventStream(frame({ choices: [], usage: { prompt_tokens: 128, completion_tokens: 0,
            prompt_tokens_details: extendedWrites } }).replaceAll("\n", "\r")),
    ]) {
        const mock = upstreamMock(wire);
        const relay = startRelay({ upstream: mock.url.origin, tariff: { ...primeRates, maxInputTokens: 128, maxOutputTokens: 1 } });
        try {
            const a = relay.openAttempt();
            await (await post(a.rootUrl + "/responses", { input: "x".repeat(128), stream: true })).text();
            const result = await a.finish();
            expect(result.violations).toContain(extendedFault);
            expect(result.relay.calls).toMatchObject([{ estimated: true, costMicros: 640, ttl_12h_tokens: 128 }]);
        } finally { await relay.stop(); await mock.stop(true); }
    }
});

test("cache write details cannot contradict aliases, exceed input or release an unused reservation", async () => {
    const writes = { cache_write_tokens: 4, cache_write_tokens_details: { ttl_30m_tokens: 4, ttl_12h_tokens: 0 } };
    for (const fields of [
        { ...writes, cache_creation_input_tokens: 3 },
        { ...writes, input_tokens_details: { cache_write_tokens_details: { ttl_30m_tokens: 2 } } },
        { ...writes, cache_write_tokens: "4" }, { ...writes, cache_write_tokens: null },
        { cache_write_tokens_details: { ttl_30m_tokens: 13 } },
        { ...writes, input_tokens_details: { cached_tokens: 9 } },
    ]) {
        await expectRejectedEnvelope("/responses", Response.json({ status: "completed", usage: {
            ...responseUsage, ...fields } }), "invalid cache write usage");
    }
    const mock = upstreamMock(() => Response.json({ status: "completed",
        usage: { input_tokens: 128, output_tokens: 0, ...extendedWrites } }));
    const relay = startRelay({ upstream: mock.url.origin, tariff: primeRates });
    try {
        const a = relay.openAttempt();
        await post(a.rootUrl + "/responses", fullReservation(68_000, false, false));
        const result = await a.finish();
        expect(result.violations).toContain(extendedFault);
        expect(result.relay.calls).toMatchObject([{ estimated: true, costMicros: 250_000 }]);
    } finally { await relay.stop(); await mock.stop(true); }
});

test("a duplicate usage key cannot erase a nested 12h cache charge", async () => {
    const raw = '{"status":"completed","usage":{"input_tokens":128,"output_tokens":1,"input_tokens_details":' +
        '{"cache_write_tokens":128,"cache_write_tokens_details":{"\\u0074tl_12h_tokens":128}}},' +
        '"usage":{"input_tokens":1,"output_tokens":0}}';
    const mock = upstreamMock(() => new Response(raw));
    const relay = startRelay({ upstream: mock.url.origin, tariff: { ...primeRates, maxInputTokens: 128, maxOutputTokens: 1 } });
    try {
        const a = relay.openAttempt();
        expect((await post(a.rootUrl + "/responses", { input: "x".repeat(128) })).status).toBe(502);
        const result = await a.finish();
        expect(result.violations).toContain(duplicateFault);
        expect(result.violations).toContain(extendedFault);
        expect(result.relay.calls).toMatchObject([{ estimated: true, costMicros: 650, ttl_12h_tokens: 128 }]);
    } finally { await relay.stop(); await mock.stop(true); }
});

test("four 48 KB calls overlap at one token per byte under an affordable synthetic tariff", async () => {
    const release = Promise.withResolvers<void>();
    const four = Promise.withResolvers<void>();
    const seen: number[] = [];
    const mock = upstreamMock(async req => {
        const body = await req.json() as any;
        seen.push(body.max_output_tokens);
        if (seen.length === 4) four.resolve();
        await release.promise;
        return Response.json({ status: "completed", usage: { input_tokens: 11_000, output_tokens: 8_000 } });
    });
    const rates = { ...primeRates, inputMicrosPerMillion: 900_000, cacheWriteMicrosPerMillion: 900_000 };
    const relay = startRelay({ upstream: mock.url.origin, tariff: rates });
    try {
        expect(policySha256(rates)).not.toBe(policySha256(primeRates));
        const a = relay.openAttempt();
        const calls = [a.rootUrl, a.childUrl, a.childUrl, a.childUrl].map(url =>
            post(url + "/responses", { input: "x".repeat(47_950), max_output_tokens: 32_000 }));
        await Promise.race([four.promise, Bun.sleep(3_000)]);
        expect(seen).toEqual([8_000, 8_000, 8_000, 8_000]);
        release.resolve();
        expect((await Promise.all(calls)).map(r => r.status)).toEqual([200, 200, 200, 200]);
        const result = await a.finish();
        expect(result.violations).toEqual([]);
        expect(result.relay.calls.reduce((sum, c) => sum + c.costMicros, 0)).toBe(359_600);
    } finally {
        release.resolve();
        await relay.stop();
        await mock.stop(true);
    }
}, 10_000);

test("sibling reservations wake a queued child on settlement or refuse it on cutoff", async () => {
    for (const stop of [false, true]) {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let requests = 0;
        const mock = upstreamMock(async req => {
            await req.bytes();
            requests++;
            entered.resolve();
            await release.promise;
            return Response.json({ status: "completed", usage: responseUsage });
        });
        const relay = startRelay({ upstream: mock.url.origin, tariff: primeRates, drainMs: 2_000 });
        try {
            const a = relay.openAttempt();
            const body = { input: "x".repeat(110_000) };
            const root = post(a.rootUrl + "/responses", body);
            await entered.promise;
            const child = post(a.childUrl + "/responses", body);
            await Bun.sleep(50);
            expect(requests).toBe(1);
            if (stop) {
                a.cutoff(true);
                expect((await child).status).toBe(410);
            }
            release.resolve();
            await root;
            if (!stop) expect((await child).status).toBe(200);
            expect(requests).toBe(stop ? 1 : 2);
            const result = await a.finish();
            expect(result.violations).toEqual([]);
            expect(result.relay.refusedCallsAfterCutoff).toBe(stop ? 1 : 0);
        } finally {
            release.resolve();
            await relay.stop();
            await mock.stop(true);
        }
    }
}, 10_000);

test("cache writes use their own rate and cannot overlap cached input", async () => {
    const rates = { ...tariff, cacheWriteMicrosPerMillion: 2_500_000 };
    expect(policySha256(rates)).not.toBe(policySha256(tariff));
    for (const count of [4, 7, -1, 1.5]) {
        const mock = upstreamMock(req => req.url.endsWith("completions")
            ? Response.json({ choices: [], usage: { ...chatUsage, cache_creation_input_tokens: count } })
            : sse({ type: "response.completed", response: { status: "completed", usage: { ...responseUsage,
                input_tokens_details: { cached_tokens: 6, cache_write_tokens: count } } } }));
        const relay = startRelay({ upstream: mock.url.origin, tariff: rates });
        try {
            const a = relay.openAttempt();
            const replies = await Promise.all([post(a.rootUrl + "/responses", { stream: true }),
                post(a.childUrl + "/chat/completions")]);
            await Promise.all(replies.map(r => r.text()));
            const result = await a.finish();
            if (count === 4) {
                expect(result.violations).toEqual([]);
                expect(result.relay.calls).toHaveLength(2);
                for (const call of result.relay.calls) expect(call).toMatchObject({
                    inputTokens: 12, cachedInputTokens: 6, cacheWriteTokens: 4, outputTokens: 5, costMicros: 32 });
            } else expect(result.violations.length).toBeGreaterThan(0);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("prepare and verify share the workspace but cannot consume run time or override an agent failure", async () => {
    const mock = upstreamMock();
    const relay = startRelay({ upstream: mock.url.origin, tariff });
    const run = [join(buildDir, "adapter"), "prime", "1", "harbor", "pilot-phases"];
    const prepare = [process.execPath, "-e", 'await Bun.sleep(300); await Bun.write("ready", "ok")'];
    const verify = [process.execPath, "-e", `
        import { env } from "node:process";
        await Bun.sleep(300);
        if (env.OPENAI_BASE_URL || !await Bun.file("result.json").exists() || await Bun.file("ready").text() !== "ok")
            process.exit(2);`];
    try {
        const before = performance.now();
        const result = await runAttempt(relay, slot, { prepare, run }, 500, { verify });
        const elapsed = performance.now() - before;
        expect(result.observation.outcome).toBe("pass");
        expect(result.audit.prepare!.timeMs).toBeGreaterThanOrEqual(290);
        expect(result.audit.verify!.timeMs).toBeGreaterThanOrEqual(290);
        expect(elapsed - result.observation.timeMs).toBeGreaterThan(570);
        expect((await runAttempt(relay, slot, { run, verify: ["false"] })).observation.outcome).toBe("fail");
        const failed = [join(buildDir, "adapter"), "prime", "0", "harbor", "pilot-phases"];
        expect((await runAttempt(relay, slot, { run: failed, verify: ["true"] })).observation.outcome).toBe("fail");
        const sleep = [process.execPath, "-e", "setInterval(() => {}, 1000)"];
        const setupError = await runAttempt(relay, slot, { prepare: sleep, run }, 500, { prepareTimeoutMs: 50, graceMs: 50 });
        expect(setupError.observation).toMatchObject({ outcome: "error", timeMs: 0, tokens: 0 });
        expect(setupError.audit.prepare?.timeout).toBe(true);
        const verifyError = await runAttempt(relay, slot, { run, verify: sleep }, 500, { verifyTimeoutMs: 50, graceMs: 50 });
        expect(verifyError.audit.verify?.timeout).toBe(true);
        expect(verifyError.observation).toMatchObject({ outcome: "error", tokens: 17, postCutoffWork: false });
    } finally {
        await relay.stop();
        await mock.stop(true);
    }
}, 15_000);

test("Rule G retry passes a pilot and each journal entry is synced before the next slot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "c02-retry-"));
    const journal = join(dir, "slots.jsonl");
    const flush = fs.fsyncSync;
    let durable = 0;
    const sync = spyOn(fs, "fsyncSync").mockImplementation(fd => {
        const text = fs.readFileSync(journal, "utf8");
        expect(text.endsWith("\n")).toBe(true);
        expect(JSON.parse(text.trimEnd().split("\n").at(-1)!).index).toBe(durable);
        flush(fd);
        durable++;
    });
    const synced: number[] = [];
    let bytes = 0;
    const mock = upstreamMock(async req => {
        synced.push(durable);
        if (synced.length !== 45) return sse(completed);
        bytes = (await req.bytes()).length;
        return eventStream('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
    });
    try {
        const plan = config("diagnostic", mock.url.origin);
        plan.resumeJournal = journal;
        setPilotProbe(plan, "retry");
        let completedSlots = 0;
        await expect(runMatrix(plan, undefined, () => {
            completedSlots++;
            expect(durable).toBe(completedSlots);
            if (completedSlots === 45) throw new Error("interrupt after retry");
        })).rejects.toThrow("interrupt after retry");
        const { input, gate } = await runMatrix(plan);
        expect(synced).toEqual([...Array.from({ length: 45 }, (_, i) => i), 44, 45, 46, 47]);
        expect(sync).toHaveBeenCalledTimes(48);
        expect(gate.pilotComplete).toBe(true);
        expect(gate.report.guards.budgetCompliant).toBe(true);
        const row = input.observations[44]!;
        expect(row.outcome).toBe("pass");
        expect(row.relay.calls).toMatchObject([
            { estimated: true, inputTokens: bytes, outputTokens: 20, costMicros: 2 * bytes + 60 },
            { inputTokens: 12, outputTokens: 5, costMicros: 30 },
        ]);
        expect(row.tokens).toBe(bytes + 37);
        expect(row.costMicros).toBe(2 * bytes + 90);
    } finally {
        sync.mockRestore();
        await mock.stop(true);
        await rm(dir, { recursive: true, force: true });
    }
}, 20_000);

test("resume skips settled slots and rejects mismatches before dispatch", async () => {
    let calls = 0;
    const mock = upstreamMock(req => {
        calls++;
        return req.url.endsWith("completions") ? Response.json({ choices: [], usage: chatUsage }) :
            Response.json({ status: "completed", usage: responseUsage });
    });
    const dir = await mkdtemp(join(tmpdir(), "c02-resume-"));
    try {
        const journal = join(dir, "progress.jsonl");
        const plan = config("diagnostic", mock.url.origin);
        const cmd = [join(buildDir, "adapter"), "prime", "1", "{stratum}", "{taskId}"];
        for (const arm of ARMS) plan.commands[arm] = { run: cmd, verify: ["true"] };
        plan.prepare = ["true"];
        plan.resumeJournal = journal;
        const saved: string[] = [];
        await expect(runMatrix(plan, undefined, attempt => {
            saved.push(attempt.observation.relay.calls[0]!.callId);
            if (saved.length === 3) throw new Error("synthetic interruption");
        })).rejects.toThrow(/interruption/);
        expect(calls).toBe(3);
        const partial = await Bun.file(journal).text();
        expect(partial.trimEnd().split("\n")).toHaveLength(3);
        await expect(runMatrix({ ...plan, manifest: { ...plan.manifest, runId: "other" } })).rejects.toThrow(/journal/);
        await expect(runMatrix({ ...plan, prepare: ["false"] })).rejects.toThrow(/journal/);
        for (const invalid of [partial + partial, partial.trimEnd(), partial.replace('"tokens":17', '"tokens":1')]) {
            await Bun.write(journal, invalid);
            await expect(runMatrix(plan)).rejects.toThrow(/journal/);
        }
        expect(calls).toBe(3);
        await Bun.write(journal, partial);
        const { input, gate, receipts } = await runMatrix(plan);
        expect(calls).toBe(48);
        expect(gate.pilotComplete).toBe(true);
        expect(input.observations[0]).toMatchObject({ tokens: 17, costMicros: 30 });
        expect(input.observations.slice(0, 3).map(row => row.relay.calls[0]!.callId)).toEqual(saved);
        expect(receipts[1]!.verify?.code).toBe(0);
        expect(receipts[1]!.prepare?.code).toBe(0);
        const file = join(dir, "plan.json");
        delete plan.resumeJournal;
        await Bun.write(file, JSON.stringify(plan));
        const cli = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), "--resume", journal, file],
            { stdout: "pipe", stderr: "ignore" });
        const [exit, output] = await Promise.all([cli.exited, new Response(cli.stdout).text()]);
        expect(exit).toBe(0);
        expect(JSON.parse(output)).toEqual(input);
        expect(calls).toBe(48);
    } finally {
        await mock.stop(true);
        await rm(dir, { recursive: true, force: true });
    }
}, 30_000);

test("resume pins launch-relative adapters, executable bytes, PATH and every phase before restore", async () => {
    let calls = 0;
    const mock = upstreamMock(() => {
        calls++;
        return Response.json({ choices: [], usage: chatUsage });
    });
    const dir = await mkdtemp(join(tmpdir(), "c02-launch-"));
    try {
        const a = await mkdtemp(join(dir, "a-"));
        const b = await mkdtemp(join(dir, "b-"));
        const journal = join(dir, "slots.jsonl");
        const file = join(dir, "config.json");
        const adapter = join(a, "adapter");
        const setup = join(a, "setup");
        const grader = join(dir, "grade");
        async function executable(path: string, body: string) {
            await Bun.write(path, "#!" + Bun.which("sh") + "\n" + body + "\n");
            await chmod(path, 0o700);
        }
        const fail = 'exec "$1" prime 0 "$2" "$3"';
        const pass = 'exec "$1" prime 1 "$2" "$3"';
        await executable(adapter, fail);
        await executable(join(b, "adapter"), pass);
        await executable(setup, "exit 0");
        await copyFile(setup, join(b, "setup"));
        await symlink(setup, grader);
        const plan = config("diagnostic", mock.url.origin);
        plan.prepare = ["setup"];
        const run = ["./adapter", join(buildDir, "adapter"), "{stratum}", "{taskId}"];
        for (const arm of ARMS) plan.commands[arm] = run;
        plan.commands.prime_high = { run, verify: ["../grade"] };
        await Bun.write(file, JSON.stringify(plan));
        async function launch(cwd: string, path = a, interrupt = false) {
            const args = interrupt ? ["-e", `
                import { runMatrix } from ${JSON.stringify(join(import.meta.dir, "runner.ts"))};
                const config = await Bun.file(process.argv[1]).json();
                config.resumeJournal = process.argv[2];
                let rows = 0;
                try {
                    await runMatrix(config, undefined, () => { if (++rows === 3) throw new Error("stop"); });
                } catch (e) { if (e.message !== "stop") throw e; }
            `, file, journal] : [join(import.meta.dir, "cli.ts"), "--resume", journal, file];
            const child = Bun.spawn([process.execPath, ...args], { cwd, env: { PATH: path + ":" + env.PATH },
                stdout: "pipe", stderr: "pipe" });
            const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(),
                new Response(child.stderr).text()]);
            return { exit, out, err };
        }
        expect(await launch(a, a, true)).toEqual({ exit: 0, out: "", err: "" });
        const partial = await Bun.file(journal).text();
        expect(partial.trim().split("\n").map(line => JSON.parse(line).observation.outcome)).toEqual(["fail", "fail", "fail"]);
        expect(partial).not.toContain(dir);
        async function refused(cwd: string, path = a) {
            const response = await launch(cwd, path);
            expect(response.exit).toBe(2);
            expect(response.out).toBe("");
            expect(response.err).toContain("Run refused");
            expect(calls).toBe(3);
            expect(await Bun.file(journal).text()).toBe(partial);
        }
        await refused(b);
        await copyFile(adapter, join(b, "adapter"));
        await refused(b); // Identical bytes in another directory.
        await executable(adapter, pass);
        await refused(a);
        await executable(adapter, fail);
        await refused(a, b); // Only the shared setup executable changes.
        await unlink(grader);
        await symlink(join(b, "setup"), grader);
        await refused(a); // Only one arm's verify symlink changes.
        await unlink(grader);
        await refused(a);
        await symlink(setup, grader);
        await chmod(adapter, 0o600);
        await refused(a);
        await chmod(adapter, 0o700);
        expect((await launch(a)).exit).toBe(0);
        expect(calls).toBe(48);
        await executable(setup, "exit 1");
        expect((await launch(a)).exit).toBe(2); // A complete journal is checked too.
        expect(calls).toBe(48);
    } finally {
        await mock.stop(true);
        await rm(dir, { recursive: true, force: true });
    }
}, 30_000);

test("a timeout drain estimates a transport reset but rejects malformed completed replies", async () => {
    for (const reset of [true, false]) {
        const ready = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const upstream = Bun.listen({
            hostname: "127.0.0.1", port: 0,
            socket: {
                data(socket) {
                    ready.resolve();
                    release.promise.then(() => {
                        const length = reset ? 100 : 2;
                        socket.end("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " +
                            length + "\r\nConnection: close\r\n\r\n{}");
                    });
                },
            },
        });
        const relay = startRelay({ upstream: "http://127.0.0.1:" + upstream.port, tariff, drainMs: 2_000 });
        try {
            const a = relay.openAttempt();
            const pending = post(a.rootUrl + "/responses");
            await ready.promise;
            a.cutoff(true);
            release.resolve();
            const result = await a.finish();
            await pending;
            if (reset) {
                expect(result.violations).toEqual([]);
                expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
            } else {
                expect(result.violations).toContain("missing provider usage");
                expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20 }]);
            }
        } finally {
            release.resolve();
            await relay.stop();
            upstream.stop(true);
        }
    }
}, 10_000);

test("generated output in an HTTP error cannot become a free failed receipt", async () => {
    for (const [body, misplaced] of [
        [JSON.stringify({ usage: { output_tokens: 0 }, response: { usage: { output_tokens: 1 } } }), true],
        [JSON.stringify({ usage: { output_tokens: 1 } }), false],
        ['data: {"type":"response.output_text.delta","delta":"generated"}\n\n', false],
        [': heartbeat\r\rdata: {"type":"response.output_text.delta","delta":"generated"}\r\r', false],
    ] as const) {
        const mock = upstreamMock(() => new Response(body, { status: 500 }));
        const relay = startRelay({ upstream: mock.url.origin, tariff });
        try {
            const a = relay.openAttempt();
            await post(a.rootUrl + "/responses");
            const result = await a.finish();
            expect(result.violations.length).toBeGreaterThan(0);
            if (misplaced) expect(result.violations).toContain(envelopeFault);
            expect(result.relay.calls).toMatchObject([{ estimated: true, outputTokens: 20, costMicros: 144 }]);
        } finally {
            await relay.stop();
            await mock.stop(true);
        }
    }
});

test("restore keeps billed errors without repeating them and stops on unknown usage", async () => {
    for (const billed of [true, false]) {
        let count = 0;
        const mock = upstreamMock(req => {
            count++;
            const usage = req.url.endsWith("completions") ? chatUsage : responseUsage;
            return Response.json({ error: "busy", usage: billed ? usage : undefined }, { status: 429 });
        });
        const dir = await mkdtemp(join(tmpdir(), "c02-http-"));
        try {
            const plan = config("diagnostic", mock.url.origin);
            plan.resumeJournal = join(dir, "journal.jsonl");
            if (billed) {
                await expect(runMatrix(plan, undefined, () => { throw new Error("interrupt after bill"); }))
                    .rejects.toThrow("interrupt after bill");
            } else {
                await expect(runMatrix(plan)).rejects.toThrow(/missing provider usage/);
            }
            const { observation } = JSON.parse(await Bun.file(plan.resumeJournal).text());
            expect(observation.relay.calls).toMatchObject([billed
                ? { failed: true, httpStatus: 429, costMicros: 30 }
                : { estimated: true, unknownUsage: true, failed: true, httpStatus: 429, outputTokens: 20 }]);
            expect(observation.costMicros).toBe(observation.relay.calls[0].costMicros);
            if (billed) {
                const { input, gate } = await runMatrix(plan);
                expect(input.observations[0]).toEqual(observation);
                expect(gate.report.arms.prime).toMatchObject({ passes: 0, totalTokens: "204", totalCostMicros: "360",
                    relaySummary: { failedCalls: 12 } });
                expect(count).toBe(48);
            } else {
                await expect(runMatrix(plan)).rejects.toThrow(/journal/);
                expect(count).toBe(1);
            }
        } finally {
            await mock.stop(true);
            await rm(dir, { recursive: true, force: true });
        }
    }
}, 20_000);

test("a journaled invalid bill cannot be silently retried", async () => {
    let count = 0;
    const mock = upstreamMock(() => { count++; return Response.json({}); });
    const dir = await mkdtemp(join(tmpdir(), "c02-invalid-"));
    try {
        const plan = config("diagnostic", mock.url.origin);
        plan.resumeJournal = join(dir, "journal.jsonl");
        await expect(runMatrix(plan)).rejects.toThrow(/missing provider usage/);
        await expect(runMatrix(plan)).rejects.toThrow(/journal/);
        expect(count).toBe(1);
    } finally {
        await mock.stop(true);
        await rm(dir, { recursive: true, force: true });
    }
});
