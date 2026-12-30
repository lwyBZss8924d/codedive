import { env } from "node:process";
import { LIMITS, type RelayCall } from "../c02-scorer/score";
import protocol from "../c02-scorer/protocol.json";

export interface Tariff {
    model: string;
    maxInputTokens: number;
    maxOutputTokens?: number;
    inputBytesPerToken?: number;
    inputMicrosPerMillion: number;
    cachedMicrosPerMillion: number;
    cacheWriteMicrosPerMillion?: number;
    outputMicrosPerMillion: number;
}

export interface RelayConfig {
    upstream: string;
    keyVariable?: string;
    drainMs?: number;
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

function normalized(tariff: Tariff) {
    const { model, maxInputTokens, maxOutputTokens = protocol.controller.maxOutputTokens,
        inputBytesPerToken = protocol.controller.inputBytesPerToken, inputMicrosPerMillion,
        cachedMicrosPerMillion, cacheWriteMicrosPerMillion = inputMicrosPerMillion, outputMicrosPerMillion } = tariff;
    if (typeof model !== "string" || !model.trim() || !integer(maxInputTokens) || !integer(maxOutputTokens) ||
        !integer(inputBytesPerToken)) {
        throw new Error("invalid model bounds");
    }
    return Object.freeze({ model, maxInputTokens, maxOutputTokens, inputBytesPerToken,
        inputMicrosPerMillion: integer(inputMicrosPerMillion), cachedMicrosPerMillion: integer(cachedMicrosPerMillion),
        cacheWriteMicrosPerMillion: integer(cacheWriteMicrosPerMillion), outputMicrosPerMillion: integer(outputMicrosPerMillion) });
}

export function policySha256(tariff: Tariff): string {
    return sha256(JSON.stringify(["codedive.relay.v2", protocol.revision, LIMITS, "ceil-per-call", normalized(tariff)]));
}

function price(t: Required<Tariff>, input: number, cached: number, written: number, output: number): number {
    const charge = BigInt(input - cached - written) * BigInt(t.inputMicrosPerMillion) +
        BigInt(cached) * BigInt(t.cachedMicrosPerMillion) + BigInt(written) * BigInt(t.cacheWriteMicrosPerMillion) +
        BigInt(output) * BigInt(t.outputMicrosPerMillion);
    return integer(Number((charge + 999_999n) / 1_000_000n));
}

function receipt(usage: any, chat: boolean, tariff: Required<Tariff>) {
    const inputTokens = integer(chat ? usage.prompt_tokens : usage.input_tokens);
    const outputTokens = integer(chat ? usage.completion_tokens : usage.output_tokens);
    const details = chat ? usage.prompt_tokens_details : usage.input_tokens_details;
    if (details != null && (typeof details !== "object" || Array.isArray(details))) throw new Error("invalid input details");
    const cachedInputTokens = integer(details?.cached_tokens === undefined ? 0 : details.cached_tokens);
    const writes = [details?.cache_write_tokens, details?.cache_creation_input_tokens,
        usage.cache_creation_input_tokens, usage.cache_write_tokens].filter(x => x !== undefined).map(integer);
    const cacheWriteTokens = writes[0] ?? 0;
    const output = chat ? usage.completion_tokens_details : usage.output_tokens_details;
    if (output !== undefined && (!output || typeof output !== "object" || Array.isArray(output) ||
        (output.reasoning_tokens !== undefined && integer(output.reasoning_tokens) > outputTokens))) {
        throw new Error("invalid reasoning subset");
    }
    const tokens = integer(inputTokens + outputTokens);
    if (writes.some(x => x !== cacheWriteTokens) || cachedInputTokens > inputTokens - cacheWriteTokens ||
        (usage.total_tokens !== undefined && usage.total_tokens !== tokens)) {
        throw new Error("inconsistent provider usage");
    }
    return { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens,
        costMicros: price(tariff, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens) };
}

function hasOutput(value: any) {
    const usage = value?.usage;
    return value?.output?.length || value?.output_text || value?.choices?.length || value?.delta ||
        (usage?.output_tokens !== undefined && usage.output_tokens !== 0) ||
        (usage?.completion_tokens !== undefined && usage.completion_tokens !== 0);
}

const lineBreak = /\r\n|[\r\n]/;

function validateErrorBody(bytes: Uint8Array) {
    const text = new TextDecoder().decode(bytes);
    const events = text.split(lineBreak).filter(line => line.startsWith("data:"));
    for (const part of events.length ? events.map(line => line.slice(5).trim()) : [text]) {
        if (part === "[DONE]") continue;
        let value;
        try { value = JSON.parse(part); } catch {
            if (events.length) throw new Error("ambiguous error stream");
            continue; // Plain-text error body.
        }
        if (hasOutput(value) || hasOutput(value?.response) ||
            (events.length && !value?.error && value?.type !== "error")) throw new Error("ambiguous HTTP error usage");
    }
}

const terminal = ["completed", "incomplete", "failed", "cancelled"];

function eventReader(chat: boolean, parseBill: (value: any, eventType?: string) => RelayCall,
    accept: (charge: RelayCall) => void) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const encoder = new TextEncoder();
    let currentLine = "";
    let eventLines: string[] = [];
    let pendingCr = false;
    let provisional: RelayCall | undefined;
    let state: "open" | "billed" | "done" = "open";

    function dispatch(lines: string[]) {
        const names = lines.filter(line => line.startsWith("event:")).map(line => line.slice(6).trim());
        const name = names[0];
        if (names.some(other => other !== name)) throw new Error("conflicting SSE event names");
        const fields = lines.filter(line => line === "data" || line.startsWith("data:"));
        const data = fields.map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (!chat && terminal.some(status => name === "response." + status) && (!data || data === "[DONE]")) {
            throw new Error("empty terminal event");
        }
        if (!fields.length) return state === "open";
        if (data === "[DONE]") {
            if (state !== "billed") throw new Error("unexpected stream end");
            if (provisional) accept(provisional);
            state = "done";
            return true;
        }
        if (state !== "open") throw new Error("data after terminal event");
        const value = JSON.parse(data);
        if (chat) {
            if (value.usage == null) return true;
            if (!Array.isArray(value.choices) || value.choices.length) throw new Error("invalid Chat usage chunk");
            provisional = parseBill(value);
        } else {
            if (name && value.type !== undefined && name !== value.type) throw new Error("conflicting SSE event");
            const type = value.type ?? name;
            if (!terminal.some(status => type === "response." + status)) return true;
            accept(parseBill(value.response, type));
        }
        state = "billed";
        return true;
    }

    function read(chunk?: Uint8Array, interrupted = false) {
        // Hold a trailing CR until it can be distinguished from a split CRLF.
        let text = (pendingCr ? "\r" : "") + (interrupted ? "" : decoder.decode(chunk, { stream: chunk !== undefined }));
        pendingCr = chunk !== undefined && text.endsWith("\r");
        if (pendingCr) text = text.slice(0, -1);
        const lines = text.split(lineBreak);
        lines[0] = currentLine + lines[0];
        currentLine = lines.pop()!;
        let output = "";
        for (const line of lines) {
            if (line) {
                eventLines.push(line);
                continue;
            }
            if (!eventLines.length) continue;
            if (dispatch(eventLines)) output += eventLines.join("\n") + "\n\n";
            eventLines = [];
        }
        if (chunk === undefined && !interrupted && (currentLine || eventLines.length || (chat && state !== "done"))) {
            throw new Error("incomplete provider stream");
        }
        return output ? encoder.encode(output) : undefined;
    }
    return read;
}

export function startRelay({ upstream, keyVariable, tariff: supplied, drainMs = protocol.controller.drainMs }: RelayConfig) {
    if (integer(drainMs) > 2_147_483_647) throw new Error("invalid drain window");
    const tariff = normalized(supplied);
    const worst = { ...tariff, inputMicrosPerMillion: Math.max(tariff.inputMicrosPerMillion,
        tariff.cachedMicrosPerMillion, tariff.cacheWriteMicrosPerMillion) };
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
        const waiting = new Set<() => void>();
        function wake() {
            for (const notify of waiting) notify();
            waiting.clear();
        }
        return { deadline, closed: false, timedOut: false, refused: false, refusedCallsAfterCutoff: 0,
            waiting, wake, tokens: 0, costMicros: 0, dispatched: 0, stopped: 0,
            issues, violate, timer: undefined as ReturnType<typeof setTimeout> | undefined,
            calls: [] as RelayCall[], pending: new Map<Promise<void>, () => void>() };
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
                if (late) entry.refusedCallsAfterCutoff++;
                else entry.refused = true;
                return new Response(null, { status: late ? 410 : 429 });
            };
            if (cutoff()) return deny(true);
            const chat = match[4] === "chat/completions";
            const raw = await request.bytes();
            let body;
            try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
            catch { return new Response(null, { status: 400 }); }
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
            const requested = body[outputField] === undefined ? tariff.maxOutputTokens : body[outputField];
            if (!Number.isSafeInteger(requested) || requested < 1) return new Response(null, { status: 400 });
            const output = Math.min(requested, tariff.maxOutputTokens);
            body[outputField] = output;
            if (chat && body.stream) body.stream_options = { ...body.stream_options, include_usage: true };

            const payload = JSON.stringify(body);
            const bytes = Math.max(raw.byteLength, Buffer.byteLength(payload));
            const input = Math.min(tariff.maxInputTokens, Math.max(1, Math.ceil(bytes / tariff.inputBytesPerToken)));
            const tokens = input + output;
            const cost = price(worst, input, 0, 0, output);
            // Recheck both caps after each wake, without yielding before the reservation.
            for (;;) {
                if (cutoff()) return deny(true);
                if (violations.size || request.signal.aborted) return deny(false);
                if (entry.costMicros < LIMITS.costMicros && tokens <= LIMITS.tokens - entry.tokens &&
                    cost <= LIMITS.costMicros - entry.costMicros) break;
                if (!entry.pending.size) return deny(false);
                await new Promise<void>(resolve => entry.waiting.add(resolve));
            }
            entry.tokens += tokens;
            entry.costMicros += cost;
            const callId = crypto.randomUUID();
            const abort = new AbortController();
            const done = Promise.withResolvers<void>();
            entry.dispatched++;
            let bill: RelayCall | undefined;
            let overrun: ReturnType<typeof receipt> | undefined;
            let readStream: ReturnType<typeof eventReader> | undefined;
            const parseBill = (event: any, eventType?: string): RelayCall => {
                if (!chat && (!terminal.includes(event.status) ||
                    (eventType && eventType !== "response." + event.status))) {
                    throw new Error("unsettled provider response");
                }
                const usage = event.usage;
                if (usage == null) throw new Error("missing terminal usage");
                if (bill) throw new Error("ambiguous usage");
                const reported = receipt(usage, chat, tariff);
                // Even provisional Chat usage can prove a breach before DONE.
                if (reported.inputTokens > input || reported.outputTokens > output || reported.costMicros > cost) {
                    overrun = reported;
                    entry.violate("reservation exceeded");
                }
                return { scope, callId, ...reported };
            };
            const finish = (complete = false, expired = false) => {
                if (!entry.pending.delete(done.promise)) return;
                const late = performance.now() > entry.deadline;
                if (late && !entry.timedOut) entry.violate("provider active at cutoff");
                if (expired && entry.timedOut && readStream) {
                    // A pending CR can complete a terminal event even when the socket never closes.
                    try { readStream(undefined, true); }
                    catch {
                        entry.violate("incomplete provider stream");
                        if (chat) bill = undefined;
                        expired = false;
                    }
                }
                if (!bill && expired && entry.timedOut) {
                    bill = { scope, callId, cachedInputTokens: 0, estimated: true,
                        inputTokens: Math.max(input, overrun?.inputTokens ?? 0),
                        outputTokens: Math.max(output, overrun?.outputTokens ?? 0),
                        costMicros: Math.max(cost, overrun?.costMicros ?? 0) };
                }
                if (bill) {
                    entry.calls.push(bill);
                    // Preserve known charges but never release an unsettled reservation.
                    if (complete && !overrun && !late && !entry.timedOut && !abort.signal.aborted) {
                        entry.stopped++;
                        entry.tokens += bill.inputTokens + bill.outputTokens - tokens;
                        entry.costMicros += bill.costMicros - cost;
                    }
                } else {
                    entry.violate("missing provider usage");
                }
                done.resolve();
                entry.wake();
            };
            entry.pending.set(done.promise, () => {
                finish(false, true);
                abort.abort();
            });
            // Only a transport loss during timeout drain can substitute for a missing bill.
            let receiving = true;
            const failed = (reason: string) => {
                if (abort.signal.aborted) return;
                if (receiving && entry.timedOut) finish(false, true);
                else {
                    entry.violate(reason);
                    finish();
                }
            };
            try {
                const options = { method: "POST", headers, body: payload, redirect: "error", timeout: false,
                    signal: abort.signal } as const;
                const response = await fetch(upstream.replace(/\/$/, "") + match[3], options);
                if (!response.ok) {
                    const bytes = await response.bytes();
                    receiving = false;
                    if (response.status < 400 || response.status > 599) throw new Error("invalid HTTP error status");
                    validateErrorBody(bytes);
                    bill = { callId, scope, failed: true, httpStatus: response.status,
                        inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costMicros: 0 };
                    finish(true);
                    return new Response(bytes, { status: response.status,
                        headers: { "content-type": response.headers.get("content-type") ?? "application/octet-stream" } });
                }
                const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
                if (mediaType !== "text/event-stream") {
                    const bytes = await response.bytes();
                    receiving = false;
                    bill = parseBill(JSON.parse(new TextDecoder().decode(bytes)));
                    finish(true);
                    if (!bill || cutoff()) return new Response(null, { status: 502 });
                    return new Response(bytes, { headers: { "content-type": "application/json" } });
                }
                const read = eventReader(chat, parseBill, charge => { bill = charge; });
                readStream = read;
                const reader = response.body!.getReader();
                let canceled = false;
                const stream = new ReadableStream<Uint8Array>({
                    cancel() { canceled = true; },
                    async start(controller) {
                        try {
                            for (;;) {
                                receiving = true;
                                const { value, done } = await reader.read();
                                receiving = false;
                                if (abort.signal.aborted) return;
                                const verified = read(done ? undefined : value);
                                // Keep metering even when the downstream client has disconnected.
                                if (verified && !canceled && !cutoff()) controller.enqueue(verified);
                                if (done) break;
                            }
                            finish(true);
                        } catch {
                            // Chat usage is provisional until the stream ends without further generation.
                            if (chat && !receiving) bill = undefined;
                            failed("incomplete provider stream");
                            abort.abort();
                        } finally {
                            // Stream errors escape Bun.serve's handler. Fail the run via the ledger.
                            if (!canceled) controller.close();
                        }
                    },
                });
                return new Response(stream, {
                    headers: { "content-type": "text/event-stream" } });
            } catch {
                failed("unverified provider response");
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
        function cutoff(timedOut = false) {
            if (entry.closed) return entry.timedOut;
            entry.closed = true;
            entry.timedOut = timedOut;
            clearTimeout(entry.timer);
            entry.wake();
            if (entry.pending.size) {
                const abortPending = () => {
                    for (const abort of entry.pending.values()) abort();
                };
                if (timedOut) entry.timer = setTimeout(abortPending, drainMs);
                else {
                    entry.violate("provider active at cutoff");
                    abortPending();
                }
            }
            return entry.timedOut;
        }
        entry.timer = setTimeout(() => cutoff(true), Math.max(0, Math.ceil(deadline - performance.now())));
        return {
            id, rootUrl: `${url}/attempt/${id}/root/v1`, childUrl: `${url}/attempt/${id}/child/v1`,
            cutoff,
            async finish() {
                if (entry.pending.size) {
                    const drain = entry.closed ? undefined : setTimeout(cutoff, 2_000);
                    await Promise.all(entry.pending.keys());
                    clearTimeout(drain);
                }
                cutoff();
                clearTimeout(entry.timer);
                const relay = { policySha256: policy, enforcedCostCapMicros: LIMITS.costMicros,
                    calls: entry.calls, refusedCallsAfterCutoff: entry.refusedCallsAfterCutoff };
                return { relay, refused: entry.refused, violations: [...entry.issues],
                    providerStoppedByCutoff: entry.stopped === entry.dispatched };
            },
        };
    }
    return { url, policySha256: policy, openAttempt, violations, async stop() {
        for (const entry of attempts.values()) {
            entry.closed = true;
            clearTimeout(entry.timer);
            entry.wake();
            for (const abort of entry.pending.values()) abort();
        }
        await server.stop(true);
    } };
}

export type Relay = ReturnType<typeof startRelay>;
