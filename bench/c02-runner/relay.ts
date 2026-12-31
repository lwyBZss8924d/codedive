import { env } from "node:process";
import { LIMITS, type RelayCall } from "../c02-scorer/score";
import { integer, normalized, policySha256, price, reservation, type Tariff } from "../c02-scorer/tariff";
import protocol from "../c02-scorer/protocol.json";
import { parseJson } from "./json";

export { policySha256, sha256, type Tariff } from "../c02-scorer/tariff";

export interface RelayConfig {
    upstream: string;
    keyVariable?: string;
    drainMs?: number;
    tariff: Tariff;
}

function cacheSources(usage: any) {
    return [usage, usage.input_tokens_details, usage.prompt_tokens_details].filter(record);
}

function cacheWrites(usage: any) {
    let total: number | undefined, short: number | undefined, extended: number | undefined;
    function counter(previous: number | undefined, value: unknown) {
        if (value === undefined) return previous;
        const count = integer(value);
        if (previous !== undefined && previous !== count) throw new Error("conflicting cache write counts");
        return count;
    }
    for (const source of cacheSources(usage)) {
        total = counter(total, source.cache_write_tokens);
        total = counter(total, source.cache_creation_input_tokens);
        const split = source.cache_write_tokens_details;
        if (split === undefined) continue;
        if (!record(split)) throw new Error("invalid cache write details");
        short = counter(short, split.ttl_30m_tokens);
        extended = counter(extended, split.ttl_12h_tokens);
    }
    const classified = integer((short ?? 0) + (extended ?? 0));
    if (total !== undefined && classified > total) throw new Error("inconsistent cache write subset");
    if (extended) throw new StreamFault("unpriced ttl_12h_tokens");
    return total ?? classified;
}

function receipt(usage: any, chat: boolean, tariff: Required<Tariff>, cacheWriteTokens: number) {
    const inputTokens = integer(chat ? usage.prompt_tokens : usage.input_tokens);
    const outputTokens = integer(chat ? usage.completion_tokens : usage.output_tokens);
    const details = chat ? usage.prompt_tokens_details : usage.input_tokens_details;
    if (details != null && (typeof details !== "object" || Array.isArray(details))) throw new Error("invalid input details");
    const cachedInputTokens = integer(details?.cached_tokens === undefined ? 0 : details.cached_tokens);
    const output = chat ? usage.completion_tokens_details : usage.output_tokens_details;
    if (output !== undefined && (!output || typeof output !== "object" || Array.isArray(output) ||
        (output.reasoning_tokens !== undefined && integer(output.reasoning_tokens) > outputTokens))) {
        throw new Error("invalid reasoning subset");
    }
    const tokens = integer(inputTokens + outputTokens);
    if (cacheWriteTokens && cacheWriteTokens > inputTokens - cachedInputTokens) throw new StreamFault("invalid cache write usage");
    if (cachedInputTokens > inputTokens || (usage.total_tokens !== undefined && usage.total_tokens !== tokens)) {
        throw new Error("inconsistent provider usage");
    }
    return { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens: output?.reasoning_tokens ?? 0,
        costMicros: price(tariff, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens) };
}

function generated(value: any) {
    return value?.output?.length || value?.output_text || value?.choices?.length || value?.delta;
}

function hasOutput(value: any) {
    const usage = value?.usage;
    return generated(value) ||
        (usage?.output_tokens !== undefined && usage.output_tokens !== 0) ||
        (usage?.completion_tokens !== undefined && usage.completion_tokens !== 0);
}

const lineBreak = /\r\n|[\r\n]/;

type Decode = (payload: string | Uint8Array, stream: boolean) => any;
class StreamFault extends Error {}

function eventData(lines: string[]) {
    const fields = lines.filter(line => line === "data" || line.startsWith("data:"));
    return fields.length ? fields.map(line => line.slice(5).replace(/^ /, "")).join("\n") : undefined;
}

function foreignCounters(usage: any, chat: boolean) {
    return (chat
        ? "input_tokens" in usage || "output_tokens" in usage || "input_tokens_details" in usage || "output_tokens_details" in usage
        : "prompt_tokens" in usage || "completion_tokens" in usage || "prompt_tokens_details" in usage || "completion_tokens_details" in usage
    );
}

function errorUsage(bytes: Uint8Array, decode: Decode, chat: boolean, audit: (usage: any) => void) {
    // One bad UTF-8 sequence must not hide later events. Only strict JSON can settle.
    const text = new TextDecoder().decode(bytes);
    const events = text.replace(/\r\n?/g, "\n").split("\n\n").map(block => eventData(block.split("\n")))
        .filter(data => data !== undefined);
    // An error stream is provisional. Retain readable counters for audit only.
    if (events.length) {
        let firstFault: unknown;
        for (const part of events) {
            if (part === "[DONE]") continue;
            try {
                const value = decode(part, true);
                audit(value?.usage);
                audit(value?.response?.usage);
            } catch (error) {
                firstFault ??= error;
            }
        }
        throw firstFault ?? new Error("missing HTTP error bill");
    }
    const value = decode(bytes, false);
    const usage = value?.usage;
    if (!record(usage) || foreignCounters(usage, chat) || generated(value) || generated(value.error) ||
        (value.status != null && value.status !== "failed" && value.status !== "incomplete")) {
        audit(usage);
        throw new Error("ambiguous HTTP error usage");
    }
    return usage;
}

const terminal = ["completed", "incomplete", "failed", "cancelled"];

function validStatus(event: any, stream: boolean, seenInProgress: boolean) {
    if (!stream) return ["completed", "failed", "incomplete"].includes(event.status);
    const kind = event.type.slice("response.".length);
    const lifecycle = terminal.includes(kind) || ["created", "queued", "in_progress"].includes(kind);
    if (!("response" in event)) return !lifecycle;
    if (!record(event.response)) return false;
    if (!lifecycle && !("status" in event.response)) return true;
    const { status } = event.response;
    if (typeof status !== "string" || (seenInProgress && status === "queued")) return false;
    if (kind === "created") return status === "queued" || status === "in_progress";
    return status === (lifecycle ? kind : "in_progress");
}

const externalParts = new Set(["input_image", "image", "image_url", "image_file", "input_file", "file", "file_id",
    "file_url", "file_data", "input_audio", "audio", "audio_url", "item_reference", "input_video", "video",
    "video_url", "computer_screenshot"]);

const standardRetention = new Set(["in_memory", "30m", "5m", "ephemeral"]);
const requestData = new Set(["metadata", "parameters", "arguments", "schema", "json_schema", "input_schema", "output_schema"]);

function standardCacheOptions(options: any) {
    return options == null || (record(options) && Object.entries(options).every(([key, value]) => {
        if (value == null) return true;
        if (key === "mode") return value === "implicit" || value === "explicit";
        if (key === "prewarm") return typeof value === "boolean";
        return ["ttl", "retention", "type"].includes(key) && typeof value === "string" && standardRetention.has(value);
    }));
}

function unsupportedCache(body: any) {
    // Breakpoints on individual parts (including function_call_output.output) override defaults.
    const pending = [body];
    while (pending.length) {
        const item = pending.pop();
        for (const key of Object.keys(item)) {
            const value = item[key];
            if (value == null || requestData.has(key)) continue;
            if (!/cache|retention|(?:^|_)ttl(?:_|$)/i.test(key)) {
                if (typeof value === "object") pending.push(value);
                continue;
            }
            if (key === "prompt_cache_key" && typeof value === "string") continue;
            if (["prompt_cache_retention", "prompt_cache_ttl", "cache_control", "prompt_cache"].includes(key) &&
                standardRetention.has(value)) continue;
            if (["prompt_cache_options", "prompt_cache_breakpoint", "cache_control", "prompt_cache"].includes(key) &&
                standardCacheOptions(value)) continue;
            return true;
        }
    }
    return false;
}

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

const echoed = new Set(["instructions", "metadata", "text", "tool_choice", "tools"]);

function* objects(value: any, responseObj?: object) {
    const pending = [value];
    while (pending.length) {
        const part = pending.pop();
        if (!part || typeof part !== "object") continue;
        if (!Array.isArray(part)) yield part;
        for (const [key, child] of Object.entries(part)) {
            // Only the Response itself echoes request schemas. Output items remain evidence.
            if (part === responseObj && echoed.has(key)) continue;
            pending.push(child);
        }
    }
}

function compatible(value: any, chat: boolean, stream: boolean, names: string[]) {
    if (!record(value)) return false;
    const source = chat || !stream ? value : value.response;
    const usage = source?.usage;
    const name = names[0];
    if (names.some(other => other !== name)) return false;
    if (record(usage) && foreignCounters(usage, chat)) return false;
    if (!chat) {
        if (!stream) return value.type !== "error" && !("response" in value);
        if (name && name !== "message" && name !== value.type) return false;
        if (value.type === "error") {
            if (value.error != null && !record(value.error)) return false;
            for (const part of objects(value)) {
                if (responseShape(part) || hasOutput(part)) return false;
            }
            return "code" in value || "message" in value || record(value.error);
        }
        return typeof value.type === "string" && /^response\.[^\s]+$/.test(value.type);
    }
    if (name && name !== "message") return false;
    if (!("choices" in value)) {
        return stream && record(value.error) && value.usage == null && !hasOutput(value) && !hasOutput(value.error);
    }
    return Array.isArray(value.choices) && value.choices.every(record) && value.error == null;
}

function eventReader(chat: boolean, decode: Decode, inspect: (value: any, stream: boolean, names: string[]) => RelayCall | undefined,
    accept: (charge: RelayCall) => void) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const encoder = new TextEncoder();
    let currentLine = "";
    let eventLines: string[] = [];
    let skipLeadingLf = false;
    let provisional: RelayCall | undefined;
    let state: "open" | "failing" | "billed" | "unbilled" | "done" = "open";

    function dispatch(lines: string[]) {
        const names = lines.filter(line => line === "event" || line.startsWith("event:")).map(line => line.slice(6).replace(/^ /, ""));
        const data = eventData(lines);
        if ((!data || data === "[DONE]") && names.some(name => name !== names[0] || (name && name !== "message"))) {
            throw new StreamFault("incompatible stream envelope");
        }
        if (data === undefined) return state === "open";
        if (data === "[DONE]") {
            if (state === "failing" || state === "unbilled") {
                state = "done";
                return false;
            }
            if (state !== "billed") throw new StreamFault("incompatible stream envelope");
            if (provisional) accept(provisional);
            state = "done";
            return true;
        }
        let value;
        try { value = decode(data, true); }
        catch (error) {
            if (error instanceof StreamFault) throw error;
            throw new StreamFault("incompatible stream envelope");
        }
        // Even conflicting event headers can carry a readable overrun.
        const charge = inspect(value, true, names);
        const followsError = state === "failing" && value.type === "response.failed";
        if (state !== "open" && !followsError) throw new StreamFault("incompatible stream envelope");
        if (chat) {
            if (value.error != null) {
                state = "unbilled";
                return false;
            }
            if (!charge) return true;
            if (value.choices.length) throw new Error("invalid Chat usage chunk");
            provisional = charge;
        } else {
            if (value.type === "error") {
                // Responses may still send one failure record with final usage.
                state = "failing";
                return true;
            }
            const kind = value.type.slice("response.".length);
            if (!terminal.includes(kind)) return true;
            if ((kind === "failed" || kind === "incomplete") && !charge) {
                state = "unbilled";
                return followsError;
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
            if (state === "open" || state === "failing" || state === "unbilled" || (chat && state === "billed")) return;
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
    const auditTariff = { ...tariff, inputMicrosPerMillion: Math.max(tariff.inputMicrosPerMillion,
        tariff.cachedMicrosPerMillion, tariff.cacheWriteMicrosPerMillion) };
    // A forbidden write costs 2.5 times ordinary input in total. Never use this rate for admission or scoring.
    const extendedAudit = { ...auditTariff, cacheWriteMicrosPerMillion: Math.max(auditTariff.inputMicrosPerMillion,
        Math.ceil(2.5 * tariff.inputMicrosPerMillion)) };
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
            const rawSerial = request.headers.get("x-codedive-receipt-serial");
            if (rawSerial !== null && (!match[1] || !/^(0|[1-9]\d{0,15})$/.test(rawSerial) ||
                !Number.isSafeInteger(Number(rawSerial)))) return new Response(null, { status: 400 });
            // This header is local to the validated attempt route. Never forward provider proof bytes.
            const settlement = (status: number, detail: "validation" | "cutoff" | "capacity" | [number, number, number]) => {
                if (rawSerial === null || request.signal.aborted || violations.size) return new Response(null, { status });
                const binding = [1, id, scope, Number(rawSerial), status];
                const proof = JSON.stringify(typeof detail === "string"
                    ? ["no_charge", ...binding, detail] : ["billed", ...binding, ...detail]);
                return new Response(proof, { status, headers: { "content-type": "application/vnd.codedive.billing+json" } });
            };
            const invalid = () => settlement(400, "validation");
            const cutoff = () => entry.closed || performance.now() >= entry.deadline;
            const deny = (late: boolean) => {
                if (late) entry.refusedCallsAfterCutoff++;
                else entry.refused = true;
                return late ? settlement(410, "cutoff") : settlement(429, "capacity");
            };
            if (cutoff()) return deny(true);
            const chat = match[4] === "chat/completions";
            const raw = await request.bytes();
            let body;
            try { body = parseJson(raw, () => { throw new Error("duplicate request member"); }); }
            catch { return invalid(); }
            const outputField = chat ? (body?.max_tokens !== undefined ? "max_tokens" : "max_completion_tokens")
                : "max_output_tokens";
            if (body?.model !== tariff.model || (body.n !== undefined && body.n !== 1) || body.background ||
                (body.service_tier != null && body.service_tier !== "default") || unsupportedCache(body) ||
                hiddenContext(body) || body.web_search_options ||
                (body.tools != null && (!Array.isArray(body.tools) ||
                    body.tools.some((tool: any) => tool?.type !== "function"))) ||
                (chat && body.max_tokens !== undefined && body.max_completion_tokens !== undefined) ||
                (body.stream !== undefined && typeof body.stream !== "boolean")) {
                return invalid();
            }
            const requested = body[outputField] === undefined ? tariff.maxOutputTokens : body[outputField];
            if (!Number.isSafeInteger(requested) || requested < 1) return invalid();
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
            let httpStatus: number | undefined;
            const proof = { requestBytes: bytes, outputLimit: output, tariff };
            let seenResponseId: string | undefined;
            let seenInProgress = false;
            let seenUsage: ReturnType<typeof receipt> | undefined;
            let extendedWrites = 0;
            const recordExtended = (count: number) => {
                if (!count) return;
                extendedWrites = Math.max(extendedWrites, count);
                entry.violate("unpriced ttl_12h_tokens");
            };
            const floor = { inputTokens: input, outputTokens: output, costMicros: cost };
            const account = (reported: typeof floor) => {
                floor.inputTokens = Math.max(floor.inputTokens, reported.inputTokens);
                floor.outputTokens = Math.max(floor.outputTokens, reported.outputTokens);
                floor.costMicros = Math.max(floor.costMicros, reported.costMicros);
                if (reported.inputTokens > input || reported.outputTokens > output || reported.costMicros > cost) {
                    entry.violate("reservation exceeded");
                    entry.wake();
                }
            };
            // A rejected payload can raise the audit floor, never settle the call.
            const auditUsage = (usage: any, ambiguousLifetime?: number) => {
                if (!record(usage)) return;
                const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
                let inputTokens = Math.max(count(usage.input_tokens), count(usage.prompt_tokens));
                const outputTokens = Math.max(count(usage.output_tokens), count(usage.completion_tokens));
                let extended = ambiguousLifetime === undefined ? 0 : Math.max(input, inputTokens, ambiguousLifetime);
                for (const source of cacheSources(usage)) {
                    const split = source.cache_write_tokens_details;
                    if (split === undefined) continue;
                    const long = split?.ttl_12h_tokens;
                    recordExtended(count(long));
                    // If the lifetime cannot be read, assume every input token could be extended.
                    const unknown = !record(split) || (long !== undefined && long !== count(long));
                    extended = Math.max(extended, unknown ? Math.max(input, inputTokens) : count(long));
                }
                inputTokens = Math.max(inputTokens, extended);
                let costMicros;
                try { costMicros = price(extendedAudit, inputTokens, 0, extended, outputTokens); }
                catch { costMicros = Number.MAX_SAFE_INTEGER; } // Preserve the fault even on price overflow.
                account({ inputTokens, outputTokens, costMicros });
            };
            const checkedWrites = (usage: any) => {
                try { return cacheWrites(usage); }
                catch (error) {
                    auditUsage(usage);
                    throw error instanceof StreamFault ? error : new StreamFault("invalid cache write usage");
                }
            };
            const evidence = (value: any, stream: boolean) => {
                const response = stream ? value?.response : value;
                return objects(value, chat || value?.type === "error" ? undefined : response);
            };
            const reject = (value: any, stream: boolean, fault: string): never => {
                for (const part of evidence(value, stream)) auditUsage(part.usage);
                throw new StreamFault(fault);
            };
            const decode: Decode = (payload, stream) => {
                const value = parseJson(payload, (usages, reported) => {
                    recordExtended(reported);
                    // Even malformed lifetimes might have been overwritten. Preserve the audit floor.
                    const raw = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
                    const ambiguous = raw.replace(/\\u([a-f0-9]{4})/gi, (_, hex) =>
                        String.fromCharCode(parseInt(hex, 16))).includes("ttl_12h_tokens");
                    for (const usage of usages) auditUsage(usage, ambiguous ? reported : undefined);
                    throw new StreamFault("duplicate JSON member");
                });
                const source = chat || !stream ? value : value?.response;
                for (const part of evidence(value, stream)) {
                    if ((part !== source && "usage" in part) || (chat ? responseShape(part) : chatShape(part))) {
                        reject(value, stream, "incompatible stream envelope");
                    }
                }
                return value;
            };
            const inspect = (value: any, stream: boolean, names: string[] = []): RelayCall | undefined => {
                if (!compatible(value, chat, stream, names)) reject(value, stream, "incompatible stream envelope");
                if (!chat && value.type === "error") return;
                const source = chat || !stream ? value : value?.response;
                let fault;
                if (!chat && (stream || "status" in value || value.usage != null) && !validStatus(value, stream, seenInProgress)) {
                    fault = "contradictory response status";
                } else if (record(source) && "id" in source) {
                    if (typeof source.id !== "string" || !source.id.trim()) fault = "invalid stream envelope";
                    else if (seenResponseId !== undefined && source.id !== seenResponseId) fault = "contradictory response identity";
                    else seenResponseId = source.id;
                }
                if (fault) reject(value, stream, fault);
                if (!chat && source?.status === "in_progress") seenInProgress = true;
                if (source?.usage == null) return;
                const next = receipt(source.usage, chat, tariff, checkedWrites(source.usage));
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
                if (!bill) {
                    if (!estimate) entry.violate("missing provider usage");
                    if (!cost) entry.violate("invalid zero-cost reservation");
                    bill = { scope, callId, cachedInputTokens: 0, estimated: true, reservation: proof, ...floor };
                    if (!estimate) {
                        bill.unknownUsage = true;
                        bill.failed = true;
                        if (httpStatus !== undefined) bill.httpStatus = httpStatus;
                    }
                }
                // A large reservation can cover the charge without making the tariff valid.
                if (extendedWrites) bill.ttl_12h_tokens = extendedWrites;
                if (floor.inputTokens > input || floor.outputTokens > output || floor.costMicros > cost) {
                    Object.assign(bill, floor);
                }
                entry.calls.push(bill);
                // Preserve known charges but never release an unsettled reservation.
                if (complete && !entry.issues.size && !late && !entry.timedOut && !abort.signal.aborted) {
                    entry.stopped++;
                    entry.tokens += bill.inputTokens + bill.outputTokens - tokens;
                    entry.costMicros += bill.costMicros - cost;
                }
                done.resolve();
                entry.wake();
            };
            entry.pending.set(done.promise, () => {
                finish(false, entry.timedOut);
                abort.abort();
            });
            // Keep a conservative audit charge on contradictions, never a clean Rule G settlement.
            let receiving = true;
            const failed = (reason: string, error: unknown) => {
                if (!entry.pending.has(done.promise)) return;
                if (receiving && entry.timedOut) finish(false, true);
                else {
                    if (error instanceof StreamFault) entry.violate(error.message);
                    entry.violate(reason);
                    bill = undefined;
                    finish();
                }
            };
            try {
                const options = { method: "POST", headers, body: payload, redirect: "error", timeout: false,
                    signal: abort.signal } as const;
                const response = await fetch(upstream.replace(/\/$/, "") + match[3], options);
                httpStatus = response.status;
                if (!response.ok) {
                    const bytes = await response.bytes();
                    receiving = false;
                    if (response.status < 400 || response.status > 599) throw new Error("invalid HTTP error status");
                    const usage = errorUsage(bytes, decode, chat, auditUsage);
                    let charge;
                    try { charge = receipt(usage, chat, tariff, checkedWrites(usage)); }
                    catch (error) { auditUsage(usage); throw error; }
                    const { reasoningTokens, ...actual } = charge;
                    if (!(actual.inputTokens + actual.outputTokens)) throw new Error("unattested zero usage");
                    account(actual);
                    bill = { callId, scope, failed: true, httpStatus, reservation: proof, ...actual };
                    finish(true);
                    if (cutoff()) return new Response(null, { status: 502 });
                    return settlement(response.status, [actual.inputTokens, actual.outputTokens, actual.costMicros]);
                }
                const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
                if (mediaType !== "text/event-stream") {
                    const bytes = await response.bytes();
                    receiving = false;
                    const event = decode(bytes, false);
                    const charge = inspect(event, false);
                    if (!charge) throw new Error("missing terminal usage");
                    bill = charge;
                    finish(true);
                    if (cutoff()) return new Response(null, { status: 502 });
                    return new Response(bytes, { headers: { "content-type": "application/json" } });
                }
                const read = eventReader(chat, decode, inspect, charge => { bill = charge; });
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
