// A child agent starts with the model its parent uses at that moment, and keeps it.
// Run in a disposable Linux container with --init and --network none.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length, "usage: bun child-model.ts /absolute/codedive");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-child-"));
const state = join(root, "s"), cwd = join(root, "p"), door = join(state, "door.sock");
const env = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
type Frame = { type: string; command?: string; message?: string; saved?: boolean; error?: unknown };
type Room = { activeSessionId: string; pid: number; socket: string };

async function wait<T>(label: string, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (const end = performance.now() + 8000; performance.now() < end; await Bun.sleep(15)) {
    const value = await check();
    if (value !== undefined) return value;
  }
  throw new Error(`${label} timed out after ${JSON.stringify(seen)}`);
}
function connect(path: string) {
  const peer = createConnection({ path }).setEncoding("utf8"), frames: Frame[] = [];
  let pending = "";
  peer.on("error", () => {}).on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    frames.push(...lines.map(line => JSON.parse(line)));
  });
  async function ask(request: object, until: (frame: Frame) => boolean) {
    const from = frames.length;
    peer.write(JSON.stringify(request) + "\n");
    return wait(JSON.stringify(request), () => frames.slice(from).find(until));
  }
  const preference = (argument: string) =>
    ask({ type: "info", command: "preference", argument }, frame => frame.type === "error" || frame.command === "preference");
  return {
    close: () => peer.destroy(),
    async prompt(text: string) {
      const done = await ask({ type: "prompt", text }, frame => frame.type === "done" || frame.type === "error");
      assert(done.saved === true && done.error === null, JSON.stringify(done));
    },
    // A notice can still keep the chat busy for a moment.
    choose: (argument: string) => wait(argument, async () => {
      const reply = await preference(argument);
      assert(reply.type === "info" || reply.message?.includes("busy"), JSON.stringify(reply));
      return reply.type === "info" ? true : undefined;
    }),
    async refused(argument: string) {
      const reply = await preference(argument);
      assert(reply.type === "error" && reply.message?.includes("busy"), JSON.stringify(reply));
    },
  };
}

// Each entry is the model, effort and service tier of one request and what it was for.
const seen: string[] = [];
// Keeps the turn of a parent open after its tool call.
let held: Promise<void> | undefined;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const { model, reasoning, service_tier, messages } = await request.json() as
    { model: string; reasoning?: { effort: string }; service_tier?: string; messages: { role: string; content: string | { text: string }[] }[] };
  const last = messages.at(-1)!, text = typeof last.content === "string" ? last.content : last.content.map(part => part.text).join("");
  const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: "call-" + seen.length, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] });
  let delta: object = { content: "answer to " + text };
  if (last.role === "tool") { await held; delta = { content: "ok" }; }
  else if (text.startsWith("start ")) delta = call("spawn", { prompt: "task " + text.slice(6), name: text.slice(6) });
  seen.push(`${model} ${reasoning?.effort ?? "-"} ${service_tier ?? "-"} ${last.role === "tool" ? "result" : text.split("\n")[0]}`);
  const chunk = (value: object, finish: string | null) => "data: " + JSON.stringify({ model, choices: [{ index: 0, delta: value, finish_reason: finish }] }) + "\n\n";
  return new Response(chunk(delta, null) + chunk({}, "tool_calls" in delta ? "tool_calls" : "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}, error(reason) { seen.push(String(reason)); return new Response(null, { status: 400 }); } });
const expect = (label: string, ...rows: string[]) => wait(label, () => {
  if (seen.length < rows.length) return undefined;
  // The child and the end of its parent's turn run side by side.
  assert.deepEqual(seen.splice(0).sort(), rows.sort(), label);
  return true;
});

const command = (...args: string[]) => Bun.spawn([binary, "--socket", door, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
const json = async (...args: string[]) => JSON.parse(await new Response(command(...args, "--json").stdout).text());
async function restarted(id: string) {
  const room = async () => ((await json("list")).sessions as Room[]).find(row => row.activeSessionId === id);
  const before = (await room())!.pid;
  process.kill(before, "SIGKILL");
  return wait("worker restart", async () => { const now = await room(); return now && now.pid !== before ? now : undefined; });
}

let manager: Bun.Subprocess | undefined;
try {
  for (const dir of [state, cwd]) mkdirSync(dir);
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "openrouter", defaultModel: "a", tools: { allowSubagents: true } }));
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: `http://127.0.0.1:${server.port}/v1`,
    api: "openai-completions", models: [{ id: "a", contextWindow: 100000, maxTokens: 1000 },
      { id: "b", contextWindow: 100000, maxTokens: 1000, reasoning: true }] } } }));
  manager = command("serve", state);
  await wait("manager", () => existsSync(door) || undefined);
  const rooms = async () => (await json("list")).sessions as Room[];
  const parent = connect((await json("open")).socket), other = connect((await json("open")).socket), known = (await rooms()).map(row => row.activeSessionId);

  // The choice of another chat becomes the saved default. It must not reach this family.
  await other.choose("/select openrouter/b");
  await parent.prompt("start one");
  await expect("first child", "a - - start one", "a - - result", "a - - task one", "a - - Child one (Done)");
  const id = (await rooms()).find(row => !known.includes(row.activeSessionId))!.activeSessionId;

  await parent.choose("/select openrouter/b");
  await parent.choose("/effort high");
  await parent.choose("/tier flex");
  await other.choose("/select openrouter/a");
  await parent.prompt("start two");
  await expect("second child", "b high flex start two", "b high flex result", "b high flex task two", "b high flex Child two (Done)");

  // A child waits until the turn of its parent ends. Its task keeps the model it was given for.
  const end = Promise.withResolvers<void>(), before = (await rooms()).map(row => row.activeSessionId);
  held = end.promise;
  const turn = parent.prompt("start three");
  const third = await wait("waiting child", async () => (await rooms()).find(row => !before.includes(row.activeSessionId)));
  const early = connect(third.socket);
  await early.refused("/select openrouter/a");
  end.resolve();
  await turn;
  await expect("waiting child", "b high flex start three", "b high flex result", "b high flex task three", "b high flex Child three (Done)");
  await early.choose("/select openrouter/a");
  early.close();

  await other.choose("/select openrouter/b");
  let child = connect((await restarted(id)).socket);
  await child.prompt("hello");
  await expect("first child after a crash", "a - - hello");
  await child.choose("/select openrouter/b");
  await other.choose("/select openrouter/a");
  child.close();
  child = connect((await restarted(id)).socket);
  await child.prompt("hello");
  await expect("own choice of the child after a crash", "b high flex hello");
  child.close();
  child = connect((await restarted(third.activeSessionId)).socket);
  await child.prompt("hello");
  await expect("own choice of the third child after a crash", "a - flex hello");
  child.close();

  // The parent asked for "high", but its model cannot think. A child that gets another model remembers it.
  await parent.choose("/select openrouter/a");
  await parent.prompt("start four");
  await expect("fourth child", "a - flex start four", "a - flex result", "a - flex task four", "a - flex Child four (Done)");
  const fourth = (await rooms()).find(row => ![...before, third.activeSessionId].includes(row.activeSessionId))!;
  await other.choose("/select openrouter/b");
  await other.choose("/effort low");
  child = connect((await restarted(fourth.activeSessionId)).socket);
  await child.choose("/select openrouter/b");
  await child.prompt("hello");
  await expect("what the parent of the fourth child asked for", "b high flex hello");
  for (const peer of [child, parent, other]) peer.close();
  console.log(JSON.stringify({ children: 4, crashes: 4 }));
} finally {
  await command("shutdown", "--force").exited;
  manager?.kill("SIGKILL");
  await manager?.exited;
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
