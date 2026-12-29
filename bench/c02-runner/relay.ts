import { env } from "node:process";
import { LIMITS, type RelayCall } from "../c02-scorer/score";

export interface Tariff {
    model: string;
    maxInputTokens: number;
    maxOutputTokens: number;
    inputMicrosPerMillion: number;
    cachedMicrosPerMillion: number;
    outputMicrosPerMillion: number;
}

export interface RelayConfig {
    upstream: string;
    keyVariable?: string;
    tariff: Tariff;
}

export function sha256(bytes: string | Uint8Array): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function integer(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error("invalid meter integer");
    }
    return value;
}

export function policySha256(tariff: Tariff): string {
    const { model, maxInputTokens, maxOutputTokens, inputMicrosPerMillion,
        cachedMicrosPerMillion, outputMicrosPerMillion } = tariff;
    if (typeof model !== "string" || !model.trim() || !integer(maxInputTokens) || !integer(maxOutputTokens)) {
        throw new Error("invalid model bounds");
    }
    const rates = [inputMicrosPerMillion, cachedMicrosPerMillion, outputMicrosPerMillion].map(integer);
    return sha256(JSON.stringify(["codedive.relay.v1", LIMITS, 0, "ceil-per-call",
        model, maxInputTokens, maxOutputTokens, rates]));
}

function price(t: Tariff, input: number, cached: number, output: number): number {
    const charge = BigInt(input - cached) * BigInt(t.inputMicrosPerMillion) +
        BigInt(cached) * BigInt(t.cachedMicrosPerMillion) + BigInt(output) * BigInt(t.outputMicrosPerMillion);
    return integer(Number((charge + 999_999n) / 1_000_000n));
}

function receipt(usage: any, chat: boolean, tariff: Tariff) {
    const inputTokens = integer(chat ? usage.prompt_tokens : usage.input_tokens);
    const outputTokens = integer(chat ? usage.completion_tokens : usage.output_tokens);
    const details = chat ? usage.prompt_tokens_details : usage.input_tokens_details;
    const cachedInputTokens = integer(details?.cached_tokens === undefined ? 0 : details.cached_tokens);
    const output = chat ? usage.completion_tokens_details : usage.output_tokens_details;
    if (output !== undefined && (!output || typeof output !== "object" || Array.isArray(output) ||
        (output.reasoning_tokens !== undefined && integer(output.reasoning_tokens) > outputTokens))) {
        throw new Error("invalid reasoning subset");
    }
    const tokens = integer(inputTokens + outputTokens);
    if (cachedInputTokens > inputTokens || (usage.total_tokens !== undefined && usage.total_tokens !== tokens)) {
        throw new Error("inconsistent provider usage");
    }
    return { inputTokens, cachedInputTokens, outputTokens,
        costMicros: price(tariff, inputTokens, cachedInputTokens, outputTokens) };
}

const terminal = ["completed", "incomplete", "failed", "cancelled"];

// Parse event boundaries independently of network chunks, including split UTF-8 and CRLF.
function eventReader(chat: boolean, accept: (value: any, eventType?: string) => void) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let ended = false;
    return (chunk?: Uint8Array) => {
        buffer += decoder.decode(chunk, { stream: chunk !== undefined });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = chunk ? events.pop()! : "";
        for (const event of events) {
            const lines = event.split(/\r?\n/);
            const data = lines.filter(line => line.startsWith("data:"))
                .map(line => line.slice(5).trimStart()).join("\n");
            if (!data) continue;
            if (data === "[DONE]") {
                ended = true;
                continue;
            }
            if (ended) throw new Error("data after terminal event");
            const value = JSON.parse(data);
            const name = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
            if (!chat && name && value.type !== undefined && name !== value.type) throw new Error("conflicting SSE event");
            const type = value.type ?? name;
            // Interim counters are not a final bill and cannot release headroom.
            if (chat && !value.choices?.length) accept(value);
            if (!chat && terminal.some(status => type === "response." + status)) {
                accept(value.response, type);
                ended = true;
            }
        }
    };
}

export function startRelay({ upstream, keyVariable, tariff: supplied }: RelayConfig) {
    const tariff = Object.freeze({ ...supplied });
    const policy = policySha256(tariff);
    const base = new URL(upstream);
    const local = base.hostname === "127.0.0.1" && base.protocol === "http:";
    if (base.username || base.password || base.search || base.hash ||
        (!local && (base.protocol !== "https:" || !keyVariable))) {
        throw new Error("expected a clean HTTPS upstream and key variable, or a loopback mock");
    }
    const key = keyVariable && /^[A-Za-z_][A-Za-z_0-9]*$/.test(keyVariable) ? env[keyVariable] : undefined;
    if (keyVariable !== undefined && !key) throw new Error("upstream key unavailable");
    const headers = new Headers({ "content-type": "application/json" });
    if (key) headers.set("authorization", "Bearer " + key);

    const attempts = new Map<string, ReturnType<typeof ledger>>();
    const violations = new Set<string>();
    function ledger(deadline: number) {
        const issues = new Set<string>();
        const violate = (reason: string) => {
            issues.add(reason);
            violations.add(reason);
        };
        return { deadline, closed: false, refused: false, tokens: 0, costMicros: 0, dispatched: 0, stopped: 0,
            issues, violate, timer: undefined as ReturnType<typeof setTimeout> | undefined,
            calls: [] as RelayCall[], pending: new Map<Promise<void>, AbortController>() };
    }

    const server = Bun.serve({
        hostname: "127.0.0.1", port: 0, idleTimeout: 0,
        error: () => new Response(null, { status: 502 }),
        async fetch(request) {
            const path = new URL(request.url).pathname;
            const match = /^(?:\/attempt\/([\w-]+)\/(root|child))?(\/v1\/(chat\/completions|responses))$/.exec(path);
            if (!match || request.method !== "POST") return new Response(null, { status: 404 });
            const id = request.headers.get("x-codedive-attempt-id") ?? match[1];
            const scope = request.headers.get("x-codedive-call-scope") ?? match[2];
            const entry = id && attempts.get(id);
            if (!entry || (scope !== "root" && scope !== "child") ||
                (match[1] && (match[1] !== id || match[2] !== scope))) {
                return new Response(null, { status: 403 });
            }
            const cutoff = () => entry.closed || performance.now() >= entry.deadline;
            const deny = (late: boolean) => {
                if (late) entry.violate("post-cutoff relay call");
                entry.refused = true;
                return new Response(null, { status: late ? 410 : 429 });
            };
            if (cutoff()) return deny(true);
            const chat = match[4] === "chat/completions";
            const body = await request.json().catch(() => null) as any;
            const outputField = chat ? (body?.max_tokens !== undefined ? "max_tokens" : "max_completion_tokens")
                : "max_output_tokens";
            if (body?.model !== tariff.model || (body.n !== undefined && body.n !== 1) || body.background ||
                (body.service_tier != null && body.service_tier !== "default") || body.audio || body.web_search_options ||
                (body.tools != null && (!Array.isArray(body.tools) ||
                    body.tools.some((tool: any) => tool?.type !== "function"))) ||
                (chat && body.max_tokens !== undefined && body.max_completion_tokens !== undefined) ||
                (body.stream !== undefined && typeof body.stream !== "boolean")) {
                return new Response(null, { status: 400 });
            }
            const output = body[outputField] ?? tariff.maxOutputTokens;
            if (!Number.isSafeInteger(output) || output < 1 || output > tariff.maxOutputTokens) return deny(false);
            body[outputField] = output;
            if (chat && body.stream) body.stream_options = { ...body.stream_options, include_usage: true };

            // No await between admission and reservation. Include every concurrent descendant.
            const input = tariff.maxInputTokens;
            const tokens = input + output;
            const cost = price(tariff, input, tariff.cachedMicrosPerMillion > tariff.inputMicrosPerMillion ? input : 0, output);
            if (cutoff()) return deny(true);
            if (violations.size || entry.tokens >= LIMITS.tokens || entry.costMicros >= LIMITS.costMicros ||
                tokens > LIMITS.tokens - entry.tokens || cost > LIMITS.costMicros - entry.costMicros) return deny(false);
            entry.tokens += tokens;
            entry.costMicros += cost;
            const callId = crypto.randomUUID();
            const abort = new AbortController();
            const done = Promise.withResolvers<void>();
            entry.pending.set(done.promise, abort);
            entry.dispatched++;
            let bill: RelayCall | undefined;
            const accept = (event: any, eventType?: string) => {
                if (!chat && (!terminal.includes(event.status) ||
                    (eventType && eventType !== "response." + event.status))) {
                    throw new Error("unsettled provider response");
                }
                const usage = event.usage;
                if (usage == null) return;
                if (bill) throw new Error("ambiguous usage");
                bill = { scope, callId, ...receipt(usage, chat, tariff) };
            };
            const finish = (complete = false) => {
                if (!entry.pending.delete(done.promise)) return;
                const late = performance.now() > entry.deadline;
                if (late) entry.violate("provider active at cutoff");
                if (bill) {
                    entry.calls.push(bill);
                    // Preserve known charges but never release an unsettled reservation.
                    if (complete && !late && !abort.signal.aborted) {
                        entry.stopped++;
                        entry.tokens += bill.inputTokens + bill.outputTokens - tokens;
                        entry.costMicros += bill.costMicros - cost;
                    }
                    if (bill.inputTokens > input || bill.outputTokens > output) entry.violate("reservation exceeded");
                } else {
                    entry.violate("missing provider usage");
                }
                done.resolve();
            };
            try {
                const response = await fetch(upstream.replace(/\/$/, "") + match[3], {
                    method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: abort.signal,
                });
                if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
                    const bytes = await response.bytes();
                    accept(JSON.parse(new TextDecoder().decode(bytes)));
                    finish(true);
                    if (!response.ok || !bill || cutoff()) return new Response(null, { status: 502 });
                    return new Response(bytes, { headers: { "content-type": "application/json" } });
                }
                const read = eventReader(chat, accept);
                const reader = response.body!.getReader();
                let canceled = false;
                const stream = new ReadableStream<Uint8Array>({
                    cancel() { canceled = true; },
                    async start(controller) {
                        try {
                            for (;;) {
                                const { value, done } = await reader.read();
                                if (done) break;
                                read(value);
                                // Keep metering even when the downstream client has disconnected.
                                if (!canceled && !cutoff() && response.ok) controller.enqueue(value);
                            }
                            read();
                            finish(true);
                        } catch {
                            entry.violate("incomplete provider stream");
                            abort.abort();
                        } finally {
                            finish();
                            // Stream errors escape Bun.serve's handler. Fail the run via the ledger.
                            if (!canceled) controller.close();
                        }
                    },
                });
                return new Response(stream, { status: response.ok ? 200 : 502,
                    headers: { "content-type": "text/event-stream" } });
            } catch {
                entry.violate("unverified provider response");
                finish();
                return new Response(null, { status: 502 });
            }
        },
    });

    const url = server.url.origin;
    function openAttempt(deadline = performance.now() + LIMITS.timeMs) {
        if (!Number.isFinite(deadline) || deadline > performance.now() + LIMITS.timeMs) throw new Error("invalid deadline");
        const id = crypto.randomUUID();
        const entry = ledger(deadline);
        attempts.set(id, entry);
        function cutoff() {
            entry.closed = true;
            if (entry.pending.size) {
                entry.violate("provider active at cutoff");
                for (const abort of entry.pending.values()) abort.abort();
            }
        }
        entry.timer = setTimeout(cutoff, Math.max(0, Math.ceil(deadline - performance.now())));
        return {
            id, rootUrl: `${url}/attempt/${id}/root/v1`, childUrl: `${url}/attempt/${id}/child/v1`,
            cutoff,
            async finish() {
                entry.closed = true;
                if (entry.pending.size) {
                    const drain = setTimeout(cutoff, 2_000);
                    await Promise.all(entry.pending.keys());
                    clearTimeout(drain);
                }
                clearTimeout(entry.timer);
                const relay = { policySha256: policy, enforcedCostCapMicros: LIMITS.costMicros, calls: entry.calls };
                return { relay, refused: entry.refused, violations: [...entry.issues],
                    providerStoppedByCutoff: entry.stopped === entry.dispatched };
            },
        };
    }
    return { url, policySha256: policy, openAttempt, violations, async stop() {
        for (const entry of attempts.values()) {
            entry.closed = true;
            clearTimeout(entry.timer);
            for (const abort of entry.pending.values()) abort.abort();
        }
        await server.stop(true);
    } };
}

export type Relay = ReturnType<typeof startRelay>;
