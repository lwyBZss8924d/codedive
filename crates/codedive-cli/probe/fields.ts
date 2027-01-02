// What a chat completions request says besides its messages. Run on Linux. Loopback only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , product, ...extra] = Bun.argv;
assert(process.platform === "linux" && product && isAbsolute(product) && !extra.length, "usage: bun fields.ts /absolute/codedive");
process.umask(0o077);
const binary = realpathSync(product), root = realpathSync(mkdtempSync("/tmp/cd-fields-"));
const state = join(root, "state"), cwd = join(root, "project"), door = join(state, "door.sock"), bodies: any[] = [];
const env = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  bodies.push(await request.json());
  const event = (choices: unknown[], more = {}) => "data: " + JSON.stringify({ choices, ...more }) + "\n\n";
  // With stream_options OpenAI reports the token counts after the last choice.
  return new Response(event([{ index: 0, delta: { content: "ok" }, finish_reason: null }]) + event([{ index: 0, delta: {}, finish_reason: "stop" }]) +
    event([], { usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
} });
const baseUrl = `http://127.0.0.1:${server.port}/v1`;

async function sent(...args: string[]) {
  bodies.length = 0;
  const child = Bun.spawn([binary, "-p", ...args, "hello"], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.deepEqual([code, stdout.trim(), bodies.length], [0, "ok", 1], stderr);
  const { messages, tools, ...fields } = bodies[0];
  assert(tools.length > 0);
  return [messages[0].role, fields];
}

async function wait<T>(label: string, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (const end = performance.now() + 8000; performance.now() < end; await Bun.sleep(15)) {
    const value = await check();
    if (value !== undefined) return value;
  }
  throw new Error(label + " timed out");
}
function join_chat(path: string) {
  const peer = createConnection({ path }).setEncoding("utf8"), frames: any[] = [];
  let pending = "";
  peer.on("error", () => {}).on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    frames.push(...lines.map(line => JSON.parse(line)));
  });
  async function ask(request: object, until: (frame: any) => boolean) {
    const from = frames.length;
    peer.write(JSON.stringify(request) + "\n");
    const found = await wait(JSON.stringify(request), () => frames.slice(from).find(frame => until(frame) || frame.type === "error"));
    assert(found.type !== "error", JSON.stringify(found));
  }
  return {
    close: () => peer.destroy(),
    choose: (argument: string) => ask({ type: "info", command: "preference", argument }, frame => frame.command === "preference"),
    async sent() {
      bodies.length = 0;
      await ask({ type: "prompt", text: "hello" }, frame => frame.type === "done");
      assert.equal(bodies.length, 1);
      return [bodies[0].model, bodies[0].reasoning_effort, bodies[0].max_completion_tokens];
    },
  };
}

// The level belongs to the session. A model that cannot think does not change it, and neither does another chat.
async function lasting(asked: string | undefined, saved: string | undefined, level: string) {
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "deep", defaultThinkingLevel: saved }));
  const plain = ["plain", undefined, 16384], deep = ["deep", level, 900];
  const command = (...args: string[]) => Bun.spawn([binary, "--socket", door, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const json = async (name: string) => JSON.parse(await new Response(command(name, "--json").stdout).text());
  const manager = command("serve", state, ...(asked ? ["--thinking", asked] : []));
  try {
    await wait("manager", () => existsSync(door) || undefined);
    const room = await json("open"), other = join_chat((await json("open")).socket);
    let chat = join_chat(room.socket);
    const around = async () => {
      await chat.choose("/select openai/plain");
      assert.deepEqual(await chat.sent(), plain);
      await chat.choose("/select openai/deep");
      return chat.sent();
    };
    assert.deepEqual(await chat.sent(), deep);
    assert.deepEqual(await around(), deep);
    await other.choose("/effort low");
    await chat.choose("/tier flex");
    assert.deepEqual(await chat.sent(), deep, "another chat changed the level");
    process.kill(room.pid, "SIGKILL");
    chat.close();
    chat = join_chat((await wait("new worker", async () =>
      (await json("list")).sessions.find((row: any) => row.activeSessionId === room.activeSessionId && row.pid !== room.pid))).socket);
    assert.deepEqual(await chat.sent(), deep, "a new worker forgot the level");
    // Without a wish of its own the chat gives another model the saved default.
    assert.deepEqual(await around(), ["deep", asked ? level : "low", 900]);
    chat.close(); other.close();
  } finally {
    await command("shutdown", "--force").exited;
    manager.kill("SIGKILL");
    await manager.exited;
  }
}

try {
  mkdirSync(state); mkdirSync(cwd);
  writeFileSync(join(state, "settings.json"), '{"defaultProvider":"openai","defaultModel":"deep"}');
  const models = [{ id: "deep", reasoning: true, maxTokens: 900 }, { id: "plain" }];
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { openai: { baseUrl, models, api: "openai-completions" },
    old: { baseUrl, api: "openai-completions", models: [...models, { ...models[0], id: "own", compat: { supportsStore: null, thinkingFormat: null } }],
      compat: { supportsStore: false, supportsUsageInStreaming: false, maxTokensField: "max_tokens", thinkingFormat: "qwen" } } } }));
  const common = { stream: true, stream_options: { include_usage: true }, store: false };
  const deep = { model: "deep", ...common, max_completion_tokens: 900 };
  assert.deepEqual(await sent(), ["developer", { ...deep, reasoning_effort: "medium" }]);
  const saved = (readdirSync(state, { recursive: true }) as string[]).filter(name => name.endsWith(".jsonl"))
    .flatMap(name => readFileSync(join(state, name), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)));
  const usage = saved.filter(row => row.message?.role === "assistant").map(row => row.message.usage);
  assert.deepEqual(usage.map(u => [u.input, u.output, u.totalTokens]), [[7, 5, 12]], "the token counts were lost");
  assert.deepEqual(await sent("--thinking", "off"), ["developer", { ...deep, reasoning_effort: "none" }]);
  assert.deepEqual(await sent("--thinking", "max"), ["developer", { ...deep, reasoning_effort: "high" }]);
  assert.deepEqual(await sent("--model", "plain", "--thinking", "high"), ["system", { model: "plain", ...common, max_completion_tokens: 16384 }]);
  // Nobody describes this model, so the level stays as it is.
  assert.deepEqual(await sent("--model", "unlisted", "--thinking", "max"), ["system", { model: "unlisted", ...common, reasoning_effort: "max" }]);
  assert.deepEqual(await sent("--provider", "old"), ["developer", { model: "deep", stream: true, max_tokens: 900, enable_thinking: true }]);
  // A null of the model gives a field back to the server.
  assert.deepEqual(await sent("--provider", "old", "--model", "own"), ["developer", { model: "own", stream: true, store: false, max_tokens: 900, reasoning_effort: "medium" }]);
  await lasting(undefined, undefined, "medium");
  await lasting(undefined, "minimal", "minimal");
  await lasting("off", "minimal", "none");
  await lasting("high", "minimal", "high");
  console.log(JSON.stringify({ requests: 7, chats: 4, passed: true }));
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
