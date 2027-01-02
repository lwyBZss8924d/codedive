// A child agent starts with the model its parent uses at that moment, and keeps it. Its web search can differ.
// Run in a disposable Linux container with --init and --network none.
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length, "usage: bun child-model.ts /absolute/codedive");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-child-"));
const state = join(root, "s"), cwd = join(root, "p"), door = join(state, "door.sock");
const env = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1", SERPER_API_KEY: "fixture-search-key" };
// No cell runs here. These files only have to exist.
const python = join(root, "python3.11"), library = join(root, "cells"), image = ".cpython-311-x86_64-linux-gnu.so";
mkdirSync(join(library, "child"), { recursive: true });
for (const path of [python, join(library, "sitecustomize" + image)]) writeFileSync(path, "", { mode: 0o700 });
linkSync(join(library, "sitecustomize" + image), join(library, "child/rlm" + image));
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
    ask,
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
// Whether the prompt of that request offers the web search.
const search = new Map<string, boolean>();
const project = (websearch: boolean) => writeFileSync(join(cwd, ".codedive/settings.json"), JSON.stringify({ bundledSkills: { websearch } }));
// Keeps the turn of a parent open after its tool call.
let held: Promise<void> | undefined;
// Keeps one chat and then eight children at work, so that others have to wait.
const busy = Promise.withResolvers<void>();
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const { model, reasoning, service_tier, messages } = await request.json() as
    { model: string; reasoning?: { effort: string }; service_tier?: string; messages: { role: string; content: string | { text: string }[] }[] };
  const last = messages.at(-1)!, text = typeof last.content === "string" ? last.content : last.content.map(part => part.text).join("");
  const call = (name: string, ...args: object[]) => ({ tool_calls: args.map((arg, index) => ({ index, id: "call-" + seen.length + "-" + index,
    type: "function", function: { name, arguments: JSON.stringify(arg) } })) });
  const spawn = (...names: string[]) => call("spawn", ...names.map(name => ({ prompt: "task " + name, name })));
  let delta: object = { content: "answer to " + text };
  if (last.role === "tool") { await held; delta = { content: "ok" }; }
  else if (text === "start a job") delta = call("bash", { command: "exit 7", background: true });
  else if (text === "start nine") delta = spawn(...Array.from({ length: 9 }, (_, at) => "n" + at));
  else if (text.startsWith("start ")) delta = spawn(text.slice(6));
  search.set(text.split("\n")[0]!, JSON.stringify(messages[0]!.content).includes("websearch("));
  seen.push(`${model} ${reasoning?.effort ?? "-"} ${service_tier ?? "-"} ${last.role === "tool" ? "result" : text.split("\n")[0]}`);
  const chunk = (value: object, finish: string | null) => "data: " + JSON.stringify({ model, choices: [{ index: 0, delta: value, finish_reason: finish }] }) + "\n\n";
  if (text.startsWith("task n") || text === "hold") await busy.promise;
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
  for (const dir of [state, cwd, join(cwd, ".codedive")]) mkdirSync(dir);
  const settings = (more = {}) => writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "openrouter", defaultModel: "a",
    tools: { allowSubagents: true, allowShell: true }, cell: { python, library }, ...more }));
  settings();
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: `http://127.0.0.1:${server.port}/v1`,
    api: "openai-completions", models: [{ id: "a", contextWindow: 100000, maxTokens: 1000 },
      { id: "b", contextWindow: 100000, maxTokens: 1000, reasoning: true }] } } }));
  manager = command("serve", state);
  await wait("manager", () => existsSync(door) || undefined);
  const rooms = async () => (await json("list")).sessions as Room[];
  const parent = connect((await json("open")).socket), another = await json("open"), other = connect(another.socket), known = (await rooms()).map(row => row.activeSessionId);

  // The choice of another chat becomes the saved default. It must not reach this family.
  await other.choose("/select openrouter/b");
  project(false);
  await parent.prompt("start one");
  await expect("first child", "a - - start one", "a - - result", "a - - task one", "a - - Child one (Done)");
  assert.deepEqual([search.get("start one"), search.get("task one")], [true, false]);
  project(true);
  const id = (await rooms()).find(row => !known.includes(row.activeSessionId))!.activeSessionId;

  await parent.choose("/select openrouter/b");
  await parent.choose("/effort high");
  await parent.choose("/tier flex");
  await other.choose("/select openrouter/a");
  await parent.prompt("start two");
  await expect("second child", "b high flex start two", "b high flex result", "b high flex task two", "b high flex Child two (Done)");
  assert(search.get("task two"));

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
  assert(search.get("hello"));
  project(false);
  child = connect((await restarted(id)).socket);
  await child.prompt("hello");
  await expect("own choice of the child after a crash", "b high flex hello");
  assert(!search.get("hello"));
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

  // What waits after a model switch survives a crash: the notice of a job and a prompt.
  project(true);
  await other.choose("/select openrouter/b");
  const count = (text: string) => seen.filter(row => row.endsWith(" " + text)).length, notice = "Background shell jobs finished.";
  await other.prompt("start a job");
  await other.ask({ type: "prompt", text: "hold" }, frame => frame.type === "accepted");
  await other.ask({ type: "follow_up", message: "later" }, frame => frame.type === "queued");
  await wait("the held request", () => count("hold") || undefined);
  assert.deepEqual([count(notice), count("later")], [0, 0]);
  await restarted(another.activeSessionId);
  await wait("waiting work", () => count(notice) && count("later") || undefined);

  // A child that still waits does not start with another search service than its parent had.
  const last = connect((await json("open")).socket);
  await last.prompt("start nine");
  await wait("eight children at work", () => seen.filter(row => row.includes("task n")).length === 8 || undefined);
  settings({ webSearchProvider: "eco" });
  busy.resolve();
  await wait("the ninth child", () => seen.some(row => row.includes("Child n8 (Crashed)")) || undefined);
  assert.deepEqual(["task n8", "hold", "later", notice].map(count), [0, 1, 1, 1], JSON.stringify(seen));
  for (const peer of [child, parent, other, last]) peer.close();
  console.log(JSON.stringify({ children: 13, crashes: 5 }));
} finally {
  await command("shutdown", "--force").exited;
  manager?.kill("SIGKILL");
  await manager?.exited;
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
