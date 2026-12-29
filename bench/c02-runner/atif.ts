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

// The digest covers the entire embedded tree, including messages and tool results.
export function verifyTrajectory(bytes: Uint8Array | string, window: Window) {
    const contentSha256 = sha256(bytes);
    if (contentSha256 !== window.contentSha256) throw new Error("ATIF content digest mismatch");
    const root = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!nonempty(window.attemptId) || root.session_id !== window.attemptId ||
        !Number.isSafeInteger(window.startedAtMs) || !Number.isSafeInteger(window.cutoffMs) ||
        window.cutoffMs < window.startedAtMs) throw new Error("invalid ATIF session or window");
    const seen = new Set<string>();
    let steps = 0;

    function visit(doc: any, start: number) {
        if (doc.schema_version !== "ATIF-v1.8" || !nonempty(doc.agent?.name) || !nonempty(doc.agent?.version) ||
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
            if (step.step_id !== index + 1 || !["agent", "user", "system"].includes(step.source) ||
                typeof step.message !== "string") throw new Error("invalid ATIF step");
            if (step.llm_call_count != null && (step.source !== "agent" ||
                !Number.isSafeInteger(step.llm_call_count) || step.llm_call_count < 0)) {
                throw new Error("invalid ATIF call count");
            }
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
                if (step.source !== "agent" || !nonempty(call.tool_call_id) || tools.has(call.tool_call_id) ||
                    !nonempty(call.function_name) || !call.arguments || typeof call.arguments !== "object" ||
                    Array.isArray(call.arguments)) throw new Error("invalid ATIF tool call");
                tools.add(call.tool_call_id);
            }
            for (const result of step.observation == null ? [] : list(step.observation.results)) {
                if (!result || typeof result !== "object" || Array.isArray(result) ||
                    (result.content !== undefined && typeof result.content !== "string") ||
                    (result.content === undefined && !result.subagent_trajectory_ref?.length)) {
                    throw new Error("invalid text ATIF observation result");
                }
                if (result.source_call_id != null && !tools.has(result.source_call_id)) {
                    throw new Error("unknown ATIF tool call");
                }
                for (const ref of list(result.subagent_trajectory_ref ?? [])) {
                    const child = children.get(ref.trajectory_id);
                    if (!child || !tools.has(result.source_call_id) || ref.trajectory_path != null ||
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
