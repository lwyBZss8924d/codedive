import { sha256 } from "./relay";

interface Window {
    attemptId: string;
    startedAtMs: number;
    cutoffMs: number;
    requireChild: boolean;
    contentSha256: string;
}

function nonempty(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function list(value: unknown): any[] {
    if (!Array.isArray(value)) throw new Error("invalid ATIF array");
    return value;
}

function object(value: unknown) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: any, allowed: string[], allowExtra: boolean) {
    if (!object(value) || (value.extra != null && !object(value.extra)) ||
        Object.keys(value).some(key => key === "extra" ? !allowExtra : !allowed.includes(key))) {
        throw new Error("invalid ATIF object");
    }
}

function optionalText(value: unknown) {
    return value == null || typeof value === "string";
}

function count(value: number) {
    return Number.isSafeInteger(value) && value >= 0;
}

function metrics(value: any, final = false) {
    if (value == null) return;
    const prefix = final ? "total_" : "";
    const counts = ["prompt_tokens", "completion_tokens", "cached_tokens"].map(key => prefix + key);
    if (final) counts.push("total_steps");
    const ids = final ? [] : ["prompt_token_ids", "completion_token_ids"];
    const cost = prefix + "cost_usd";
    fields(value, [...counts, cost, ...ids, ...(final ? [] : ["logprobs"])], true);
    if (counts.some(key => value[key] != null && !count(value[key])) ||
        (value[prefix + "cached_tokens"] ?? 0) > (value[prefix + "prompt_tokens"] ?? 0) ||
        (value[cost] != null && (!Number.isFinite(value[cost]) || value[cost] < 0)) ||
        ids.some(key => !list(value[key] ?? []).every(count)) || !list(value.logprobs ?? []).every(Number.isFinite)) {
        throw new Error("invalid ATIF metrics");
    }
}

const agentOnly = ["model_name", "reasoning_content", "reasoning_effort", "tool_calls", "metrics", "llm_call_count"];

function parseTrajectory(bytes: Uint8Array | string) {
    const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.charCodeAt(0) === 0xfeff || !text.isWellFormed()) throw new Error("invalid ATIF encoding");
    // Inspect every key and value before JSON.parse can discard overwritten members.
    const tokens = /["{}[\]]|(\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let depth = 0, token;
    while ((token = tokens.exec(text))) {
        if (token[0] === '"') {
            let end = tokens.lastIndex;
            while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
            const quoted = text.slice(token.index, end + 1);
            if (!JSON.parse(quoted).isWellFormed()) throw new Error("invalid ATIF Unicode");
            tokens.lastIndex = end + 1;
        } else if (token[0] === "{" || token[0] === "[") {
            if (++depth > 128) throw new Error("ATIF nesting limit exceeded");
        } else if (token[1]) {
            if (token[1].length > 4_300) throw new Error("ATIF number out of range");
        } else depth--;
    }
    return JSON.parse(text);
}

// The digest covers the entire embedded tree, including messages and tool results.
export function verifyTrajectory(bytes: Uint8Array | string, window: Window) {
    const contentSha256 = sha256(bytes);
    if (contentSha256 !== window.contentSha256) throw new Error("ATIF content digest mismatch");
    const root = parseTrajectory(bytes);
    if (!nonempty(window.attemptId) || root.session_id !== window.attemptId ||
        !Number.isSafeInteger(window.startedAtMs) || !Number.isSafeInteger(window.cutoffMs) ||
        window.cutoffMs < window.startedAtMs) throw new Error("invalid ATIF session or window");
    const seen = new Set<string>();
    let steps = 0;

    function visit(doc: any, start: number) {
        fields(doc, ["schema_version", "session_id", "trajectory_id", "agent", "steps", "notes", "final_metrics",
            "continued_trajectory_ref", "subagent_trajectories"], true);
        fields(doc.agent, ["name", "version", "model_name", "tool_definitions"], true);
        metrics(doc.final_metrics, true);
        if (doc.schema_version !== "ATIF-v1.8" || !nonempty(doc.agent.name) || !nonempty(doc.agent.version) ||
            !optionalText(doc.agent.model_name) || !list(doc.agent.tool_definitions ?? []).every(object) ||
            !optionalText(doc.notes) || !optionalText(doc.continued_trajectory_ref) ||
            (doc.session_id != null && doc.session_id !== window.attemptId) ||
            !nonempty(doc.trajectory_id) || seen.has(doc.trajectory_id)) throw new Error("invalid ATIF identity");
        seen.add(doc.trajectory_id);
        const children = new Map<string, any>();
        for (const child of list(doc.subagent_trajectories ?? [])) {
            if (!nonempty(child.trajectory_id) || children.has(child.trajectory_id)) throw new Error("duplicate child");
            children.set(child.trajectory_id, child);
        }
        let previous = start;
        const turns = list(doc.steps);
        if (!turns.some(step => step.source === "agent")) throw new Error("missing ATIF agent step");
        for (const [index, step] of turns.entries()) {
            fields(step, ["step_id", "timestamp", "source", "message", "observation", "is_copied_context", ...agentOnly], true);
            if (step.step_id !== index + 1 || !["agent", "user", "system"].includes(step.source) ||
                typeof step.message !== "string" || typeof step.timestamp !== "string" ||
                (step.source !== "agent" && agentOnly.some(key => step[key] != null)) ||
                !optionalText(step.model_name) || !optionalText(step.reasoning_content) ||
                (!optionalText(step.reasoning_effort) && !Number.isFinite(step.reasoning_effort)) ||
                (step.is_copied_context != null && typeof step.is_copied_context !== "boolean") ||
                (step.llm_call_count != null && !count(step.llm_call_count))) throw new Error("invalid ATIF step");
            metrics(step.metrics);
            if (step.llm_call_count === 0 && (!step.tool_calls?.length ||
                step.metrics != null || step.reasoning_content != null)) {
                throw new Error("contradictory deterministic ATIF dispatch");
            }
            const time = Date.parse(step.timestamp);
            if (!Number.isSafeInteger(time) || new Date(time).toISOString() !==
                step.timestamp.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z") || time < previous) {
                throw new Error("invalid ATIF step ordering or timestamp");
            }
            if (time > window.cutoffMs) throw new Error("post-cutoff ATIF step");
            previous = time;
            steps++;
            const tools = new Set<string>();
            for (const call of list(step.tool_calls ?? [])) {
                fields(call, ["tool_call_id", "function_name", "arguments"], true);
                if (!nonempty(call.tool_call_id) || tools.has(call.tool_call_id) ||
                    !nonempty(call.function_name) || !object(call.arguments)) throw new Error("invalid ATIF tool call");
                tools.add(call.tool_call_id);
            }
            if (step.observation == null) continue;
            fields(step.observation, ["results"], false);
            for (const result of list(step.observation.results)) {
                fields(result, ["source_call_id", "content", "subagent_trajectory_ref"], true);
                const refs = list(result.subagent_trajectory_ref ?? []);
                if (!optionalText(result.content) || (result.content == null && !refs.length) ||
                    (result.subagent_trajectory_ref != null && !refs.length)) {
                    throw new Error("invalid text ATIF observation result");
                }
                if (result.source_call_id != null && !tools.has(result.source_call_id)) {
                    throw new Error("unknown ATIF tool call");
                }
                for (const ref of refs) {
                    fields(ref, ["trajectory_id", "session_id", "trajectory_path"], true);
                    const child = children.get(ref.trajectory_id);
                    if (!nonempty(ref.trajectory_id) || !child ||
                        !tools.has(result.source_call_id) || ref.trajectory_path != null ||
                        (ref.session_id != null && ref.session_id !== window.attemptId)) {
                        throw new Error("invalid ATIF child reference");
                    }
                    children.delete(ref.trajectory_id);
                    visit(child, time);
                }
            }
        }
        if (children.size) throw new Error("unreferenced ATIF child");
    }

    visit(root, window.startedAtMs);
    if (window.requireChild && seen.size === 1) throw new Error("missing child trajectory for child usage");
    return { contentSha256, trajectories: seen.size, steps };
}
