// Runs inside the agent namespace. The only outbound transport is the attempt socket.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [binary, cwd, arm, model, thinking, input, output, attempt, socket, seed] = process.argv.slice(2) as string[];
const home = process.env.HOME!;
const profile = join(home, "profile");
mkdirSync(profile, { mode: 0o700 });
const prefix = "/attempt/" + attempt;
const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    error: () => new Response(null, { status: 502 }),
    async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method !== "POST" || !path.startsWith(prefix + "/")) return new Response(null, { status: 404 });
        // Do not forward authorization, proxy, host or client-controlled scope headers.
        const options = {
            unix: socket, method: "POST", body: await request.bytes(), timeout: false, redirect: "error",
            headers: { "content-type": "application/json", "x-session-affinity": request.headers.get("x-session-affinity") ?? "" },
        } as const;
        return fetch("http://localhost" + path.slice(prefix.length), options);
    },
});

try {
    const root = server.url.origin + prefix + "/root/v1";
    const child = server.url.origin + prefix + "/child/v1";
    const args = [binary!, "--offline", "--no-session", "--print", "--model", model!, "--thinking", thinking!];
    const env: Record<string, string> = {
        HOME: home, TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, PI_OFFLINE: "1", DO_NOT_TRACK: "1",
        OPENAI_BASE_URL: root, CODEDIVE_CHILD_BASE_URL: child, CODEDIVE_ATTEMPT_ID: attempt!, C02_SEED: seed!,
        PYTHONDONTWRITEBYTECODE: "1", UV_OFFLINE: "1", PIP_NO_INDEX: "1",
    };
    if (arm === "prime" || arm === "prime_high") {
        // Stock Prime reads models.json, not OPENAI_BASE_URL. Its inline children have their own session IDs.
        env.PRIME_AGENT_CODING_AGENT_DIR = profile;
        env.PRIME_AGENT_DAEMON_SOCKET = join(home, "unused.sock");
        // --offline alone still bootstraps the kernel in a fresh HOME.
        env.PRIME_AGENT_KERNEL_PYTHON = join(dirname(binary!), "kernel-venv/bin/python");
        env.C02_LOOPBACK = "unused";
        const provider = { api: "openai-completions", apiKey: "C02_LOOPBACK", baseUrl: root,
            models: [{ id: model, name: model, reasoning: thinking !== "off", input: ["text"],
                contextWindow: Number(input) + Number(output), maxTokens: Number(output),
                compat: { sendSessionAffinityHeaders: true, supportsUsageInStreaming: true } }] };
        writeFileSync(join(profile, "models.json"), JSON.stringify({ providers: { c02: provider } }),
            { flag: "wx", mode: 0o600 });
        args.push("--provider", "c02");
        if (arm === "prime_high") args.push("--subagent-effort", "high");
    } else {
        env.CODEDIVE_HOME = profile;
        args.push("--base-url", root);
        if (arm === "on") {
            env.ULTRA_SWARM_CODE_MODE = "1";
            args.push("--ultra-swarm");
        }
    }
    const agent = Bun.spawn(args, { cwd, env, stdin: "inherit", stdout: "inherit", stderr: "ignore" });
    process.exitCode = (await agent.exited) === 0 ? 0 : 2;
} finally {
    await server.stop(true);
}
