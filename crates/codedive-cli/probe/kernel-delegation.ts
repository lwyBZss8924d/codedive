// Run in a disposable Linux container with only loopback. Run the real CLI first,
// then rebuild with one literal substitution from kernel-delegation.tsv per run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [binary, key = "baseline", ...extra] = Bun.argv.slice(2);
const cases = readFileSync(join(import.meta.dir, "kernel-delegation.tsv"), "utf8").trim().split("\n");
assert(binary && isAbsolute(binary) && !extra.length && (key === "baseline" || cases.some(row => row.startsWith(key + "\t"))));
assert.equal(process.platform, "linux");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
process.umask(0o077);

const root = mkdtempSync("/tmp/kernel-"), state = join(root, "state"), door = join(state, "door.sock");
const cwd = join(root, "project");
mkdirSync(state);
mkdirSync(cwd);
const env = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C" };
const launch = (args: string[], vars = {}) => Bun.spawn([binary, ...args], {
  cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...env, ...vars },
});

async function call(args: string[], vars = {}) {
  const cli = launch(args, vars);
  const timeout = setTimeout(() => cli.kill(), 20000);
  try {
    const [code, out, err] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
    assert(!cli.signalCode);
    return { code, out, err };
  } finally { clearTimeout(timeout); }
}

async function wait(test: () => boolean) {
  const end = performance.now() + 16000;
  while (!test()) {
    assert(performance.now() < end, "missing expected CLI observation for " + key);
    await Bun.sleep(20);
  }
}

let requests = 0, proxyLogin = "", admitted = false, follow = false, child = false;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json() as { messages: { role: string; content: unknown }[] };
  requests++;
  proxyLogin = req.headers.get("proxy-authorization") ?? "";
  const last = body.messages.at(-1)!;
  const content = JSON.stringify(last.content);
  const spawn = last.role === "user" && content.includes("start-one");
  const message = spawn ? { role: "assistant", content: "", tool_calls: [
    { id: "call-1", type: "function", function: { name: "spawn", arguments: JSON.stringify({ name: "one", prompt: "child-only" }) } },
  ] } : { role: "assistant", content: "ok" };
  if (last.role === "tool") { follow = true; admitted = content.includes("rlm_child_id"); }
  if (last.role === "user" && content.includes("child-only")) child = true;
  return Response.json({ choices: [{ index: 0, message, finish_reason: spawn ? "tool_calls" : "stop" }] });
} });

let manager: ReturnType<typeof launch> | undefined, peer: ReturnType<typeof createConnection> | undefined;
try {
  if (["baseline", "K3-loopback", "K4-header"].includes(key)) {
    const result = await call(["--offline", "--no-session", "--base-url", "http://127.0.0.1:" + server.port + "/v1",
      "--model", "local", "-p", "hello"]);
    if (key === "baseline") {
      assert.deepEqual(result, { code: 0, out: "ok\n", err: "" });
      assert.equal(requests, 1);
    } else {
      assert(result.code !== 0 && !result.out && requests === 0);
      assert.match(result.err, key === "K4-header" ? /invalid provider request header/ : /offline mode permits only a loopback/);
    }
  }
  if (key === "baseline" || key === "K4-alphabet") {
    const result = await call(["--no-session", "--base-url", "http://provider.example:81/v1", "--model", "local", "-p", "hello"],
      { ALL_PROXY: "http://fixture:pass%20word@127.0.0.1:" + server.port });
    assert.equal(result.code, 0);
    assert.equal(result.out, "ok\n");
    assert.equal(proxyLogin, "Basic " + (key === "baseline" ? btoa("fixture:pass word") : "?".repeat(23) + "="));
  }
  if (["baseline", "K1-frame", "K3-name", "K8-rank"].includes(key)) {
    writeFileSync(join(state, "settings.json"), JSON.stringify({ tools: { allowSubagents: true } }));
    manager = launch(["--socket", door, "serve", state, "--local", String(server.port), "--model", "local"], { PI_OFFLINE: "1" });
    await wait(() => existsSync(door));
    const list = await call(["--socket", door, "list", "--json"]);
    if (key === "K1-frame") {
      assert(list.code !== 0 && !list.out);
      assert.match(list.err, /invalid session control record/);
    } else {
      assert.equal(list.code, 0);
      const opened = await call(["--socket", door, "open", "--json"]);
      assert.equal(opened.code, 0, opened.err);
      const socket = JSON.parse(opened.out).socket;
      assert(typeof socket === "string" && socket.startsWith(state + "/chat-"));
      peer = createConnection(socket);
      let bytes = "";
      peer.on("data", buf => { bytes += buf.toString(); });
      await wait(() => bytes.includes('"snapshot"'));
      peer.write(JSON.stringify({ type: "prompt", text: "start-one" }) + "\n");
      await wait(() => follow && bytes.includes('"type":"done"'));
      if (key === "baseline") await wait(() => child);
      if (key === "K3-name") assert.match(bytes, /invalid subagent request or state/);
      if (key === "K8-rank") await wait(() => bytes.includes("cannot deliver child session: invalid subagent request or state"));
      assert.equal(admitted, key !== "K3-name");
      assert.equal(child, key === "baseline");
    }
  }
  console.log(JSON.stringify({ key, requests, admitted, child, passed: true }));
} finally {
  peer?.destroy();
  if (manager) {
    if (existsSync(door)) {
      const client = createConnection(door);
      client.on("error", () => {});
      client.write('{"op":"shutdown"}\n');
      client.resume();
      await wait(() => manager!.exitCode !== null).catch(() => manager!.kill());
      client.destroy();
    } else manager.kill();
    await manager.exited;
  }
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
