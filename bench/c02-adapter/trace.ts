import { sha256 } from "../c02-scorer/tariff";
import { verifyTrajectory } from "../c02-runner/atif";
import type { Lock } from "./cohort";
import { check, json } from "./pins";

export function relayEndpoints(env: NodeJS.ProcessEnv) {
    const { CODEDIVE_ATTEMPT_ID: id, OPENAI_BASE_URL: root, CODEDIVE_CHILD_BASE_URL: child } = env;
    check(id && /^[a-zA-Z0-9_-]+$/.test(id) && root && child, "missing runner environment");
    const origin = new URL(root).origin;
    check(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && root === origin + "/attempt/" + id + "/root/v1" &&
        child === origin + "/attempt/" + id + "/child/v1", "expected paired loopback routes");
    return { id, root, child };
}

// The runner already normalizes SSE framing. Observe the forwarded bytes without delaying the stream.
function observe(response: Response, step: { message: string; extra: Record<string, unknown> }) {
    const hash = new Bun.CryptoHasher("sha256");
    const decoder = new TextDecoder();
    const stream = response.headers.get("content-type")?.startsWith("text/event-stream");
    let buffer = "", text = "";
    function content(data: string) {
        if (!data || data === "[DONE]") return;
        const choice = JSON.parse(data)?.choices?.[0];
        const delta = (choice?.delta ?? choice?.message)?.content;
        if (typeof delta === "string") text += delta;
    }
    const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            hash.update(chunk);
            buffer += decoder.decode(chunk, { stream: true });
            if (stream) {
                const frames = buffer.split("\n\n");
                buffer = frames.pop()!;
                for (const frame of frames) {
                    content(frame.split("\n").filter(line => line.startsWith("data:"))
                        .map(line => line.slice(5).trimStart()).join("\n"));
                }
            }
            check(buffer.length + text.length <= 64 * 1024 * 1024, "oversize chat response");
            controller.enqueue(chunk);
        },
        flush() {
            if (!stream) content(buffer + decoder.decode());
            step.message = text;
            step.extra.responseSha256 = hash.digest("hex");
        },
    }));
    return new Response(body, { headers: response.headers, status: response.status });
}

// Record observed requests, not inferred token counts or simulated model/tool results.
export function record(socket: string, lock: Lock, prime: boolean, seed: number, prompt: Uint8Array) {
    const { id, root, child } = relayEndpoints(process.env);
    const startedAtMs = Date.now();
    const agent = { name: prime ? "prime-agent" : "codedive", version: (prime ? lock.prime : lock.codedive).version,
        model_name: lock.model.model };
    const document = (trajectory_id: string) => ({
        schema_version: "ATIF-v1.8", session_id: id, trajectory_id, agent, steps: [] as Record<string, unknown>[],
    });
    const trace = document("root");
    const children = new Map<string, ReturnType<typeof document>>();
    trace.steps.push({ step_id: 1, source: "user", timestamp: new Date(startedAtMs).toISOString(),
        message: "Task input", extra: { sha256: sha256(prompt), seed } });
    let affinity: string | undefined;
    let ok = true, roots = 0, pending = 0;
    const server = Bun.serve({
        unix: socket, maxRequestBodySize: 64 * 1024 * 1024,
        error() {
            ok = false;
            return new Response(null, { status: 502 });
        },
        async fetch(request, listener) {
            listener.timeout(request, 0);
            const route = /^\/(root|child)\/v1\/chat\/completions$/.exec(new URL(request.url).pathname);
            check(request.method === "POST" && route, "invalid route");
            const session = request.headers.get("x-session-affinity");
            if (prime) {
                check(session && session.length <= 256, "missing Prime session");
                affinity ??= session;
            }
            const subagent = route[1] === "child" || (prime && session !== affinity);
            const raw = await request.bytes();
            const body = json(raw);
            check(body.model === lock.model.model && (body.seed === undefined || body.seed === seed), "request drift");
            body.seed = seed;
            if (!subagent) {
                const effort = lock.thinking === "off" ? undefined : lock.thinking;
                check(body.reasoning_effort === undefined || body.reasoning_effort === effort, "root effort drift");
                body.reasoning_effort = effort;
            }
            const payload = JSON.stringify(body);
            const timestamp = new Date().toISOString();
            let doc = trace;
            if (subagent) {
                // A client without session headers can attest individual child calls only.
                const key = session || crypto.randomUUID();
                if (!children.has(key)) {
                    const ref = "child-" + (children.size + 1);
                    children.set(key, document(ref));
                    trace.steps.push({ step_id: trace.steps.length + 1, timestamp, source: "agent",
                        message: "Child relay dispatch", llm_call_count: 0,
                        tool_calls: [{ tool_call_id: ref, function_name: "relay_child", arguments: {} }],
                        observation: { results: [{ source_call_id: ref, subagent_trajectory_ref: [{ trajectory_id: ref }] }] } });
                }
                doc = children.get(key)!;
            } else roots++;
            const step = { step_id: doc.steps.length + 1, timestamp, source: "agent",
                message: "Chat completion request", model_name: agent.model_name, llm_call_count: 1,
                extra: { requestSha256: sha256(payload), httpStatus: 0 } };
            doc.steps.push(step);
            pending++;
            try {
                const options = {
                    method: "POST", headers: { "content-type": "application/json" }, body: payload,
                    redirect: "error", timeout: false,
                } as const;
                const response = await fetch((subagent ? child : root) + "/chat/completions", options);
                step.extra.httpStatus = response.status;
                return response.ok && response.body ? observe(response, step) : response;
            } finally {
                pending--;
            }
        },
    });
    return {
        id, server,
        finish(answer: Uint8Array) {
            check(ok && !pending && roots > 0, "incomplete relay trace");
            const data = JSON.stringify({ ...trace, extra: { stdoutSha256: sha256(answer) },
                subagent_trajectories: [...children.values()] });
            check(Buffer.byteLength(data) <= 64 * 1024 * 1024, "trajectory too large");
            const contentSha256 = sha256(data);
            verifyTrajectory(data, { attemptId: id, startedAtMs, cutoffMs: Date.now(), contentSha256, requireChild: !!children.size });
            return { data, trajectorySha256: contentSha256 };
        },
    };
}
