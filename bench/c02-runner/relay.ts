import { env } from "node:process";
import { LIMITS, type RelayCall } from "../c02-scorer/score";
import { integer, normalized, policySha256, price, reservation, type Tariff } from "../c02-scorer/tariff";
import protocol from "../c02-scorer/protocol.json";

export { policySha256, sha256, type Tariff } from "../c02-scorer/tariff";

export interface RelayConfig {
    upstream: string;
    keyVariable?: string;
    drainMs?: number;
    tariff: Tariff;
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
    return { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens: output?.reasoning_tokens ?? 0,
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

const externalParts = new Set(["input_image", "image", "image_url", "image_file", "input_file", "file", "file_id",
    "file_url", "file_data", "input_audio", "audio", "audio_url", "item_reference", "input_video", "video",
    "video_url", "computer_screenshot"]);

function hiddenContext(body: any) {
    if (Object.hasOwn(body, "previous_response_id") || Object.hasOwn(body, "conversation") ||
        Object.hasOwn(body, "prompt") || Object.keys(body).some(key => externalParts.has(key))) return true;
    // Inspect supplied content, without treating property names in tool schemas as media.
    const pending = [body.input, body.messages, body.instructions, body.content];
    while (pending.length) {
        const item = pending.pop();
        if (!item || typeof item !== "object") continue;
        if (externalParts.has(item.type) || (Object.hasOwn(item, "id") && Object.keys(item).length === 1)) return true;
        for (const [key, value] of Object.entries(item)) {
            if (externalParts.has(key)) return true;
            if (value && typeof value === "object") pending.push(value);
        }
    }
    return false;
}

function record(value: any) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function chatShape(value: any) {
    return "choices" in value || value.object === "chat.completion" || value.object === "chat.completion.chunk";
}

function responseShape(value: any) {
    return "response" in value || "output" in value || "output_index" in value || value.object === "response" ||
        (typeof value.type === "string" && value.type.startsWith("response."));
}

function* nestedUsage(value: any) {
    const pending = Object.values(value);
    while (pending.length) {
        const part = pending.pop();
        if (!part || typeof part !== "object") continue;
        if ("usage" in part) yield part.usage;
        for (const child of Object.values(part)) pending.push(child);
    }
}

function compatible(value: any, chat: boolean, stream: boolean, name?: string) {
    if (!record(value)) return false;
    const usage = chat || !stream ? value.usage : value.response?.usage;
    if (record(usage) && (chat
        ? "input_tokens" in usage || "output_tokens" in usage || "input_tokens_details" in usage || "output_tokens_details" in usage
        : "prompt_tokens" in usage || "completion_tokens" in usage || "prompt_tokens_details" in usage || "completion_tokens_details" in usage
    )) return false;
    if (!chat) {
        if (chatShape(value)) return false;
        if (!stream) return !("response" in value);
        return typeof value.type === "string" && /^response\.[^\s]+$/.test(value.type) &&
            (!name || name === "message" || name === value.type) && value.usage == null &&
            (!("response" in value) || (record(value.response) && !chatShape(value.response)));
    }
    if ((name && name !== "message") || responseShape(value) || !nestedUsage(value).next().done) return false;
    if (!("choices" in value)) {
        return stream && record(value.error) && value.usage == null && !hasOutput(value) &&
            !responseShape(value.error) && !hasOutput(value.error);
    }
    return Array.isArray(value.choices) && value.choices.every(record) && value.error == null;
}

class StreamFault extends Error {}

function eventReader(chat: boolean, inspect: (value: any, stream: boolean, name?: string) => RelayCall | undefined,
    accept: (charge: RelayCall) => void) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const encoder = new TextEncoder();
    let currentLine = "";
    let eventLines: string[] = [];
    let skipLeadingLf = false;
    let provisional: RelayCall | undefined;
    let state: "open" | "billed" | "unbilled" | "done" = "open";

    function dispatch(lines: string[]) {
        const names = lines.filter(line => line === "event" || line.startsWith("event:")).map(line => line.slice(6).replace(/^ /, ""));
        const name = names[0];
        const named = name && name !== "message";
        if (names.some(other => other !== name)) throw new StreamFault("incompatible stream envelope");
        const fields = lines.filter(line => line === "data" || line.startsWith("data:"));
        const data = fields.map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (named && (!data || data === "[DONE]")) throw new StreamFault("incompatible stream envelope");
        if (!fields.length) return state === "open";
        if (data === "[DONE]") {
            if (state === "unbilled") {
                state = "done";
                return false;
            }
            if (state !== "billed") throw new Error("unexpected stream end");
            if (provisional) accept(provisional);
            state = "done";
            return true;
        }
        let value;
        try { value = JSON.parse(data); }
        catch { throw new StreamFault("incompatible stream envelope"); }
        const charge = inspect(value, true, name);
        if (state !== "open") throw new Error("data after terminal event");
        if (chat) {
            if (value.error != null) {
                state = "unbilled";
                return false;
            }
            if (!charge) return true;
            if (value.choices.length) throw new Error("invalid Chat usage chunk");
            provisional = charge;
        } else {
            const type = value.type;
            const response = value.response;
            if (!terminal.some(status => type === "response." + status)) {
                if (terminal.includes(response?.status)) throw new Error("unexpected terminal status");
                return true;
            }
            if (response?.status !== type.slice("response.".length)) throw new Error("conflicting response status");
            if ((type === "response.failed" || type === "response.incomplete") && !charge) {
                state = "unbilled";
                return false;
            }
            if (!charge) throw new Error("missing terminal usage");
            accept(charge);
        }
        state = "billed";
        return true;
    }

    function read(chunk?: Uint8Array) {
        if (chunk === undefined) {
            // An interrupted event (including a split UTF-8 character) never supplies a bill.
            if (state === "open" || state === "unbilled" || (chat && state === "billed")) return;
            decoder.decode();
            if (currentLine || eventLines.length) throw new Error("incomplete provider stream");
            return;
        }
        let text = decoder.decode(chunk, { stream: true });
        // CR ends the line now. Only its optional LF can belong to the next chunk.
        if (text.length) {
            if (skipLeadingLf && text.startsWith("\n")) text = text.slice(1);
            skipLeadingLf = text.endsWith("\r");
        }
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
        return output ? encoder.encode(output) : undefined;
    }
    return read;
}

export function startRelay({ upstream, keyVariable, tariff: supplied, drainMs = protocol.controller.drainMs }: RelayConfig) {
    if (integer(drainMs) > 2_147_483_647) throw new Error("invalid drain window");
    const tariff = normalized(supplied);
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
            capacityRefusals: 0, waiting, wake, tokens: 0, costMicros: 0, dispatched: 0, stopped: 0,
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
                (body.service_tier != null && body.service_tier !== "default") || hiddenContext(body) || body.web_search_options ||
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
            const { input, cost } = reservation(tariff, bytes, output);
            const tokens = input + output;
            // Recheck both caps after each wake, without yielding before the reservation.
            for (;;) {
                if (cutoff()) return deny(true);
                if (violations.size || request.signal.aborted) return deny(false);
                if (entry.costMicros < LIMITS.costMicros && tokens <= LIMITS.tokens - entry.tokens &&
                    cost <= LIMITS.costMicros - entry.costMicros) break;
                if (!entry.pending.size) {
                    entry.capacityRefusals++;
                    return deny(false);
                }
                await new Promise<void>(resolve => entry.waiting.add(resolve));
            }
            entry.tokens += tokens;
            entry.costMicros += cost;
            const callId = crypto.randomUUID();
            const abort = new AbortController();
            const done = Promise.withResolvers<void>();
            entry.dispatched++;
            let bill: RelayCall | undefined;
            let seenResponseId: string | undefined;
            let seenUsage: ReturnType<typeof receipt> | undefined;
            const floor = { inputTokens: input, outputTokens: output, costMicros: cost };
            const account = (reported: ReturnType<typeof receipt>) => {
                floor.inputTokens = Math.max(floor.inputTokens, reported.inputTokens);
                floor.outputTokens = Math.max(floor.outputTokens, reported.outputTokens);
                floor.costMicros = Math.max(floor.costMicros, reported.costMicros);
                if (reported.inputTokens > input || reported.outputTokens > output || reported.costMicros > cost) {
                    entry.violate("reservation exceeded");
                    entry.wake();
                }
            };
            const inspect = (value: any, stream: boolean, name?: string): RelayCall | undefined => {
                const source = chat || !stream ? value : value?.response;
                let fault;
                if (!compatible(value, chat, stream, name)) fault = "incompatible stream envelope";
                else if (source && "id" in source) {
                    if (typeof source.id !== "string" || !source.id.trim()) fault = "invalid stream envelope";
                    else if (seenResponseId !== undefined && source.id !== seenResponseId) fault = "contradictory response identity";
                    else seenResponseId = source.id;
                }
                if (fault) {
                    // Rejected counters can raise the audit floor but can never settle a call.
                    if (!record(value)) throw new StreamFault(fault);
                    for (const usage of [value.usage, ...nestedUsage(value)]) {
                        if (!record(usage)) continue;
                        for (const isChat of [false, true]) {
                            if (!((isChat ? "prompt_tokens" : "input_tokens") in usage)) continue;
                            try { account(receipt(usage, isChat, tariff)); }
                            catch { continue; } // The envelope already fails, retain any other readable charges.
                        }
                    }
                    throw new StreamFault(fault);
                }
                if (source?.usage == null) return;
                const next = receipt(source.usage, chat, tariff);
                account(next);
                if (seenUsage && (next.inputTokens < seenUsage.inputTokens ||
                    next.cachedInputTokens < seenUsage.cachedInputTokens || next.cacheWriteTokens < seenUsage.cacheWriteTokens ||
                    next.outputTokens < seenUsage.outputTokens || next.reasoningTokens < seenUsage.reasoningTokens ||
                    next.costMicros < seenUsage.costMicros)) throw new StreamFault("contradictory usage counters");
                seenUsage = next;
                const { reasoningTokens, ...charge } = next;
                return { scope, callId, ...charge };
            };
            const finish = (complete = false, estimate = false) => {
                if (!entry.pending.delete(done.promise)) return;
                const late = performance.now() > entry.deadline;
                if (late && !entry.timedOut) entry.violate("provider active at cutoff");
                if (!bill && estimate) {
                    if (!cost) entry.violate("invalid zero-cost reservation");
                    bill = { scope, callId, cachedInputTokens: 0, estimated: true,
                        reservation: { requestBytes: bytes, outputLimit: output, tariff },
                        ...floor };
                }
                if (bill) {
                    entry.calls.push(bill);
                    // Preserve known charges but never release an unsettled reservation.
                    if (complete && !entry.issues.size && !late && !entry.timedOut && !abort.signal.aborted) {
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
                finish(false, entry.timedOut || seenUsage !== undefined);
                abort.abort();
            });
            // Keep a conservative audit charge on contradictions, never a clean Rule G settlement.
            let receiving = true;
            const failed = (reason: string, error: unknown) => {
                if (abort.signal.aborted) return;
                if (receiving && entry.timedOut) finish(false, true);
                else {
                    if (error instanceof StreamFault) entry.violate(error.message);
                    entry.violate(reason);
                    bill = undefined;
                    finish(false, error instanceof StreamFault || seenUsage !== undefined);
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
                    if (cutoff()) return new Response(null, { status: response.status });
                    return new Response(bytes, { status: response.status,
                        headers: { "content-type": response.headers.get("content-type") ?? "application/octet-stream" } });
                }
                const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
                if (mediaType !== "text/event-stream") {
                    const bytes = await response.bytes();
                    receiving = false;
                    const event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
                    const charge = inspect(event, false);
                    if (!chat && !terminal.includes(event.status)) throw new Error("unsettled provider response");
                    if (!charge) throw new Error("missing terminal usage");
                    bill = charge;
                    finish(true);
                    if (cutoff()) return new Response(null, { status: 502 });
                    return new Response(bytes, { headers: { "content-type": "application/json" } });
                }
                const read = eventReader(chat, inspect, charge => { bill = charge; });
                const breakoffEligible = response.status === 200;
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
                            finish(true, breakoffEligible);
                        } catch (error) {
                            if (receiving && breakoffEligible) finish(true, true);
                            else failed("incomplete provider stream", error);
                            abort.abort();
                        } finally {
                            // Stream errors escape Bun.serve's handler. Fail the run via the ledger.
                            if (!canceled) controller.close();
                        }
                    },
                });
                return new Response(stream, {
                    headers: { "content-type": "text/event-stream" } });
            } catch (error) {
                failed("unverified provider response", error);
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
                    calls: entry.calls, capacityRefusals: entry.capacityRefusals,
                    refusedCallsAfterCutoff: entry.refusedCallsAfterCutoff };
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
