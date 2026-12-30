// Exercise the advertised menu and actual dispatch over both public entry points.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , binary] = Bun.argv;
assert(process.platform === "linux" && binary && isAbsolute(binary), "supply an absolute Linux client path");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-policy-"));
const checks: { live: boolean; deny: string[]; menus: string[][]; refused: string[] }[] = [];

async function drive(stream: ReadableStream<Uint8Array>, pid: number) {
  const reader = stream.getReader();
  let first = "";
  while (!first.includes("\n")) {
    const row = await reader.read();
    assert(!row.done && first.length <= 4096, "bad service greeting");
    first += Buffer.from(row.value).toString();
  }
  const ready = JSON.parse(first.split("\n")[0]);
  assert(ready.pid === pid && isAbsolute(ready.socket));
  const socket = createConnection({ path: ready.socket });
  let pending = "", finished = false;
  socket.setEncoding("utf8");
  try {
    for await (const chunk of socket) {
      const rows = (pending + chunk).split("\n");
      pending = rows.pop()!;
      for (const line of rows) {
        const event = JSON.parse(line);
        if (event.type === "snapshot") socket.write('{"type":"prompt","text":"menu"}\n');
        if (event.type === "done") {
          assert(!finished && event.saved && event.error === null);
          finished = true;
          socket.write('{"type":"shutdown"}\n');
        }
      }
    }
    assert(finished, "missing durable completion");
  } finally { socket.destroy(); }
}

async function run(live: boolean, deny: string[]) {
  const cwd = join(root, "case-" + checks.length), home = join(cwd, "state");
  mkdirSync(cwd);
  mkdirSync(home);
  const marker = join(cwd, "unexpected-launch");
  const cell = { program: "/bin/sh", args: ["-c", 'echo started > "$1"', "probe", marker], deny: ["echo"] };
  writeFileSync(join(home, "settings.json"), JSON.stringify({ cell, tools: { deny, maxRequests: 2 } }));
  const menus: string[][] = [], refused: string[] = [];
  const calls = ["echo", ...(deny.includes("python_repl") ? ["python_repl"] : [])].map(name => ({
    id: "ask-" + name, type: "function", function: { name,
      arguments: JSON.stringify(name === "echo" ? { text: "disabled" } : { code: "pass" }) },
  }));
  let fault: unknown;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      assert.equal(request.method, "POST");
      assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
      const body = await request.json();
      menus.push(body.tools.map((tool: {function: {name: string}}) => tool.function.name));
      assert(menus.length <= 2);
      const first = menus.length === 1;
      if (!first) {
        for (const row of body.messages.filter((m: {role: string}) => m.role === "tool")) {
          const call = calls.find(c => c.id === row.tool_call_id);
          assert(call, "unexpected tool response");
          if (row.content.includes("deny:" + call.function.name)) refused.push(call.function.name);
        }
      }
      const message = first ? { role: "assistant", content: null, tool_calls: calls } :
        { role: "assistant", content: "ready" };
      return Response.json({ choices: [{ index: 0, message, finish_reason: first ? "tool_calls" : "stop" }] });
    } catch (error) { fault = error; return new Response(null, { status: 400 }); }
  } });
  const flags = ["--offline", "--model", "local", "--base-url", server.url.origin + "/v1"];
  const proc = Bun.spawn([binary, ...(live ? ["session", "serve", ...flags] : ["-p", ...flags, "menu"])], {
    cwd, env: { PATH: "/usr/bin:/bin", HOME: home, CODEDIVE_HOME: home, TMPDIR: root, PI_OFFLINE: "1" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12000,
  });
  try {
    const [code, err, answer] = await Promise.all([proc.exited, new Response(proc.stderr).text(),
      live ? drive(proc.stdout, proc.pid) : new Response(proc.stdout).text()]);
    if (fault) throw fault;
    assert.equal(code, 0, err);
    if (!live) assert.equal(answer?.trim(), "ready");
    assert(!existsSync(marker), "denied interpreter launched");
    checks.push({ live, deny, menus, refused });
  } finally {
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    await proc.exited;
    await server.stop(true);
  }
}

try {
  for (const live of [false, true]) {
    for (const deny of [[], ["python_repl"], ["python_repl", "echo"]]) await run(live, deny);
  }
  console.log(JSON.stringify(checks));
  for (const { deny, menus, refused } of checks) {
    const names = ["read_file", "list_files"];
    if (deny.length === 0) names.unshift("python_repl");
    assert.deepEqual(menus, [names, names]);
    assert.deepEqual(refused, deny.length ? ["echo", "python_repl"] : ["echo"]);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
