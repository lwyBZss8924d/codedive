// Linux x86-64, in a disposable --init --network=none container. Loopback only.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const [, , ...paths] = Bun.argv;
assert(process.platform === "linux" && process.arch === "x64" && process.ppid === 1 &&
  paths.length === 3 && paths.every(isAbsolute),
  "run directly under Linux --init: bun background.ts /abs/codedive /abs/python3.11 /abs/plugin");
assert(/^(?:docker-init|tini(?:-static)?)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "expected fixture container init");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "expected loopback-only fixture network");

const [binary, python, library] = paths.map(path => realpathSync(path));
const moduleTag = ".cpython-311-x86_64-linux-gnu.so";
const site = join(library, "sitecustomize" + moduleTag), extension = join(library, "child", "rlm" + moduleTag);
const image = (path: string) => {
  const value = statSync(path, { bigint: true });
  return value.dev + ":" + value.ino;
};
assert([binary, python, site, extension].every(path => lstatSync(path).isFile()));
assert.equal(image(site), image(extension), "expected CPython bridge hard links");
const pythonImage = image(python);

const root = mkdtempSync("/tmp/cd-s31-"), cwd = join(root, "project"), home = join(root, "state");
const model = "mock", askOverlap = "Exercise shared cells", askCoop = "Exercise cooperative stop",
  askReset = "Exercise retiring a stubborn cell";
const overlapDone = "Overlap done", noticeDone = "Notice answered",
  coopDone = "Cooperative stop done", resetDone = "Python was replaced and its previous state was lost.";
const aSource = [
  "import asyncio", "kept = 41", "release_a = asyncio.Event()", "print('A-before')",
  "await release_a.wait()", "print('L' * 100000 + 'omitted-fixture-middle' + 'R' * 100000)", "print('A-after', kept)",
].join("\n");
const bSource = "kept += 1\nprint('B', kept)\nrelease_a.set()";
const coopSource = [
  "kept18 = 7", "ended18 = False", "try:", "    await asyncio.Event().wait()", "finally:", "    ended18 = True",
].join("\n");
const markerProbes = "'bad_timeout_marker' in globals(), 'bad_stop_marker' in globals()";
const stuckSource = [
  "import time", "stubborn_marker = True", "stubborn_until = time.monotonic() + 30",
  "while True:", "    try:", "        while time.monotonic() < stubborn_until:", "            time.sleep(1)",
  "        print('stubborn fixture watchdog expired')", "        break", "    except KeyboardInterrupt:", "        pass",
].join("\n");
const freshSource = "print('FRESH', 'kept18' in globals(), 'kept' in globals(), 'release_a' in globals(), " +
  "'ended18' in globals(), 'stubborn_marker' in globals())";

type Identity = { pid: number; birth: string; ppid: number; state: string };
function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function proc(pid: number): Identity | undefined {
  const stat = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!stat) return;
  const end = stat.lastIndexOf(") "), fields = stat.slice(end + 2).trim().split(/\s+/);
  assert(end >= 0 && stat.startsWith(pid + " (") && /^\d+$/.test(fields[19]), "invalid proc identity");
  return { pid, birth: fields[19], ppid: Number(fields[1]), state: fields[0] };
}
function same(a: Identity | undefined, b: Identity) { return a?.pid === b.pid && a.birth === b.birth; }

let owner: Identity | undefined, original: Identity | undefined, replacement: Identity | undefined;
function pythonChild(): Identity {
  assert(owner && same(proc(owner.pid), owner) && owner.ppid === process.pid);
  const queue = [owner], seen = new Set([owner.pid]), kernels: Identity[] = [];
  for (const parent of queue) {
    if (!same(proc(parent.pid), parent)) continue;
    const tasks = "/proc/" + parent.pid + "/task";
    for (const task of present(() => readdirSync(tasks)) ?? []) {
      const children = present(() => readFileSync(join(tasks, task, "children"), "utf8")) ?? "";
      for (const field of children.trim().split(/\s+/).filter(Boolean)) {
        const pid = Number(field);
        assert(Number.isSafeInteger(pid) && pid > 1);
        if (seen.has(pid)) continue;
        const child = proc(pid);
        if (!child || child.ppid !== parent.pid || /[ZXx]/.test(child.state)) continue;
        seen.add(pid);
        assert(seen.size <= 64, "unexpected fixture process tree");
        queue.push(child);
        if (present(() => image("/proc/" + pid + "/exe")) === pythonImage && same(proc(pid), child)) kernels.push(child);
      }
    }
  }
  assert.equal(kernels.length, 1, "expected one native fixture Python");
  return kernels[0];
}
function expectOriginal() {
  assert(original && same(pythonChild(), original), "the fixture replaced a healthy interpreter");
}

type Ready = { socket: string; id: string; activeSessionId: string; pid: number };
type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: Call[];
  stopReason?: string; toolCallId?: string; toolName?: string; isError?: boolean };
let ready: Ready | undefined, posts = 0, prompts = 0, notices = 0, attached = 0;
let aId = "", coopId = "", stuckId = "", opened = 0;
let fault: unknown;
const sent = new Map<string, Call>(), results = new Map<string, string>();
const callErrorIds = new Set(["fixture-bad-timeout", "fixture-bad-stop"]);
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
const bytes = (value: string) => encoder.encode(value).length;
const cellId = (value: string) => {
  const match = /\(cell (c\d+)\)\s+keeps running\b/.exec(value);
  assert(match, "missing numbered background tool result");
  assert(performance.now() - opened >= 850, "background wait ended too early");
  return match[1];
};
function cell(id: string, args: object, timed = false): Call {
  assert(!sent.has(id));
  const spec: Call = { id, type: "function", function: { name: "python_repl", arguments: JSON.stringify(args) } };
  sent.set(id, spec);
  if (timed) opened = performance.now();
  return spec;
}
function tool(messages: Message[], id: string): string {
  const last = messages.at(-1), request = messages.at(-2);
  assert(last?.role === "tool" && last.tool_call_id === id && typeof last.content === "string", "wrong current tool result " + id);
  assert.equal(request?.role, "assistant");
  assert.deepEqual(request?.tool_calls, [sent.get(id)], "tool request changed in continuation " + id);
  assert.equal(messages.filter(message => message.tool_call_id === id).length, 1, "duplicate tool projection " + id);
  assert(!results.has(id));
  results.set(id, last.content);
  return last.content;
}
function user(messages: Message[], text: string) {
  const last = messages.at(-1);
  assert(last?.role === "user" && last.content === text, "unexpected explicit prompt");
}
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
}
function journal(): Message[] {
  assert(ready && /^[A-Za-z0-9_-]{1,128}$/.test(ready.id));
  const source = present(() => readFileSync(join(home, "sessions", ready!.id + ".jsonl")));
  if (!source?.length || source.at(-1) !== 10) return [];
  assert(source.length <= 2 * 1024 * 1024, "unexpected fixture journal size");
  const rows = decoder.decode(source).trimEnd().split("\n").map(line => JSON.parse(line));
  assert(rows[0]?.type === "session" && rows[0].version === 3 && rows[0].id === ready.id, "wrong session journal");
  return rows.filter(row => row.type === "message").map(row => row.message);
}
function saved(value: string) {
  return journal().filter(message => message.role === "assistant" && message.stopReason === "stop" &&
    text(message.content) === value).length === 1;
}
const line = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function stream(reply: string | Call) {
  const delta = typeof reply === "string" ? { content: reply } : { tool_calls: [{ index: 0, ...reply }] };
  return new Response(line({ id: "background", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    line({ choices: [{ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function respond(step: number, messages: Message[]): string | Call {
  switch (step) {
    case 1:
      user(messages, askOverlap);
      return cell("fixture-a", { code: aSource, timeout: 1 }, true);
    case 2: {
      const outcome = tool(messages, "fixture-a");
      aId = cellId(outcome);
      assert(!outcome.includes("A-after 42"), "A completed before B released it");
      original = pythonChild();
      return cell("fixture-b", { code: bSource });
    }
    case 3:
      assert.equal(tool(messages, "fixture-b").trimEnd(), "B 42", "B had wrong state or inherited A output");
      expectOriginal();
      return overlapDone;
    case 4: {
      assert(prompts === 1 && attached === 0 && saved(overlapDone), "notice should follow the saved answer without a client");
      const boundary = messages.findIndex(message => message.role === "assistant" && message.content === overlapDone);
      assert(boundary >= 0, "notice request lacks the preceding assistant answer");
      const suffix = messages.slice(boundary + 1);
      assert(suffix.length > 0 && suffix.every(message => message.role !== "tool" && !message.tool_calls?.length));
      const notice = suffix.map(message => text(message.content)).join("\n");
      assert(new RegExp("\\b" + aId + "\\b").test(notice) && notice.split("A-after 42").length === 2,
        "completion notice missing the correct cell or its output");
      assert(bytes(notice) <= 70 * 1024 && notice.includes("L".repeat(128)) && notice.includes("R".repeat(128)) &&
        !/B 42|omitted-fixture-middle|\ufffd/.test(notice),
        "completion notice exceeded bounds or mixed outputs");
      expectOriginal();
      notices++;
      return noticeDone;
    }
    case 5:
      user(messages, askCoop);
      return cell("fixture-coop-hold", { code: coopSource, timeout: 1 }, true);
    case 6:
      coopId = cellId(tool(messages, "fixture-coop-hold"));
      expectOriginal();
      return cell("fixture-bad-timeout", { code: "bad_timeout_marker = True", stop_cell: coopId, timeout: "1" });
    case 7:
      assert(/timeout|invalid|integer|expected/i.test(tool(messages, "fixture-bad-timeout")));
      return cell("fixture-bad-stop", { code: "bad_stop_marker = True", stop_cell: "not-a-cell" });
    case 8:
      assert(/stop|cell|invalid|malformed|unknown/i.test(tool(messages, "fixture-bad-stop")));
      return cell("fixture-audit", { code: "print('PRESTOP', ended18, kept18, " + markerProbes + ")" });
    case 9:
      assert.equal(tool(messages, "fixture-audit").trimEnd(), "PRESTOP False 7 False False");
      return cell("fixture-coop-stop", { stop_cell: coopId, code: "print('COOP', ended18, kept18, " + markerProbes + ")" });
    case 10: {
      const outcome = tool(messages, "fixture-coop-stop");
      assert(outcome.split("\n").includes("COOP True 7 False False") && !/lost/i.test(outcome),
        "cooperative finally did not run before follow-up in the same namespace");
      expectOriginal();
      return coopDone;
    }
    case 11:
      user(messages, askReset);
      return cell("fixture-stubborn", { code: stuckSource, timeout: 1 }, true);
    case 12:
      stuckId = cellId(tool(messages, "fixture-stubborn"));
      expectOriginal();
      return cell("fixture-reset", { stop_cell: stuckId, code: freshSource });
    case 13: {
      const outcome = tool(messages, "fixture-reset");
      assert(/lost|loss/i.test(outcome) && /state|variables|namespace/i.test(outcome) &&
        outcome.split("\n").includes("FRESH False False False False False") && !outcome.includes("watchdog expired"),
        "replacement failed to disclose the loss or ran with stale Python state");
      replacement = pythonChild();
      assert(original && !same(replacement, original) && !same(proc(original.pid), original),
        "old interpreter persisted through replacement");
      return resetDone;
    }
    default:
      throw new Error("unexpected provider POST " + step);
  }
}

async function bounded<T>(completion: Promise<T>, name: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([completion, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(name + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function wait(name: string, predicate: () => boolean, ms = 17000) {
  const deadline = performance.now() + ms;
  for (;;) {
    if (fault) throw fault;
    if (predicate()) return;
    assert(performance.now() < deadline, name + " timed out after POST " + posts);
    await Bun.sleep(20);
  }
}
async function readReady(output: ReadableStream<Uint8Array>) {
  const reader = output.getReader(), decode = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      assert(!chunk.done, "session exited before readiness");
      pending += decode.decode(chunk.value, { stream: true });
      assert(pending.length <= 8192, "oversized readiness record");
      const newline = pending.indexOf("\n");
      if (newline !== -1) return JSON.parse(pending.slice(0, newline)) as Ready;
    }
  } finally { reader.releaseLock(); }
}
async function command(socketName: string, request: { type: string; text?: string }) {
  const socket = createConnection({ path: socketName });
  const decode = new TextDecoder("utf-8", { fatal: true });
  attached++;
  try {
    await bounded(new Promise<void>((resolve, reject) => {
      let pending = "";
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("session socket closed before " + request.type)));
      socket.once("connect", () => {
        socket.write(JSON.stringify(request) + "\n", error => {
          if (error) reject(error);
        });
      });
      // A successful write says nothing about whether the session
      // accepted the request. Drain its snapshot and wait for the reply.
      const expected = request.type === "shutdown" ? "closing" : "accepted";
      socket.on("data", (chunk: Uint8Array) => {
        try {
          pending += decode.decode(chunk, { stream: true });
          assert(pending.length <= 4 * 1024 * 1024, "unexpected fixture frame size");
          const rows = pending.split("\n");
          pending = rows.pop()!;
          for (const raw of rows) {
            const row = JSON.parse(raw);
            if (row.seq === undefined && row.type === expected) resolve();
            else if (row.seq === undefined && ["error", "queued"].includes(row.type))
              throw new Error("fixture expected " + expected + ", got " + row.type + " " + (row.message ?? ""));
          }
        } catch (error) { reject(error); }
      });
    }), request.type, 5000);
  } finally {
    if (request.type === "shutdown") socket.end();
    else socket.destroy();
    attached--;
  }
}

let child: ReturnType<typeof Bun.spawn> | undefined, server: ReturnType<typeof Bun.serve> | undefined;
let exited = false, complete = false;
try {
  for (const path of [cwd, home]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"),
    JSON.stringify({ cell: { python, library }, tools: { deny: ["echo", "list_files", "read_file"] } }),
    { mode: 0o600, flag: "wx" });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const envelope = await request.json();
      assert(envelope.model === model && envelope.stream === true && Array.isArray(envelope.messages) &&
        envelope.messages[0]?.role === "system", "unexpected provider envelope");
      assert.deepEqual(envelope.tools.map((item: { function: { name: string } }) => item.function.name), ["python_repl"]);
      return stream(respond(++posts, envelope.messages));
    } catch (error) {
      fault ??= error;
      return new Response("fixture assertion failed", { status: 500 });
    }
  } });
  const session = Bun.spawn([binary, "session", "serve", "--offline", "--base-url",
    "http://127.0.0.1:" + server.port + "/v1", "--model", model], {
    cwd, env: { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" },
    stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  child = session;
  void session.exited.then(() => { exited = true; });
  owner = proc(session.pid);
  assert(owner?.ppid === process.pid, "session is not the fixture's direct child");
  const endpoint = await bounded(readReady(session.stdout), "read session readiness", 8000);
  assert.equal(endpoint.pid, session.pid);
  assert.equal(endpoint.id, endpoint.activeSessionId);
  assert(typeof endpoint.socket === "string" && dirname(endpoint.socket) === home &&
    /^chat-[0-9a-f]{64}\.sock$/.test(basename(endpoint.socket)) && lstatSync(endpoint.socket).isSocket(),
    "session endpoint escaped the fixture");
  ready = endpoint;

  for (const [prompt, answer] of [[askOverlap, noticeDone], [askCoop, coopDone], [askReset, resetDone]]) {
    prompts++;
    await command(endpoint.socket, { type: "prompt", text: prompt });
    await wait(answer, () => saved(answer));
  }
  await Bun.sleep(1700);
  if (fault) throw fault;
  const recorded = journal().filter(row => row.role === "toolResult");
  assert.equal(posts, 13);
  assert.equal(notices, 1);
  assert.equal(results.size, 9);
  assert.deepEqual(recorded.map(row => row.toolCallId), [...results.keys()]);
  for (const row of recorded) {
    const id = row.toolCallId!;
    assert.equal(row.toolName, "python_repl");
    assert.equal(text(row.content), results.get(id));
    if (callErrorIds.has(id)) assert.equal(row.isError, true, "malformed call did not report an error");
  }

  await command(endpoint.socket, { type: "shutdown" });
  assert.equal(await bounded(session.exited, "graceful shutdown", 8000), 0);
  assert(replacement);
  await wait("replacement Python reaped", () => !same(proc(replacement!.pid), replacement!), 3000);
  complete = true;
  console.log(JSON.stringify({ posts, prompts, notices, results: recorded.length, rejected: 2, kernelGenerations: 2 }));
} finally {
  if (!complete && child && owner && !exited && same(proc(owner.pid), owner)) {
    if (ready) await command(ready.socket, { type: "shutdown" }).catch(() => {});
    await bounded(child.exited, "fixture shutdown", 3000).catch(() => {});
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (exited || !same(proc(owner.pid), owner)) break;
      child.kill(signal);
      await bounded(child.exited, "fixture child exit", 3000).catch(() => {});
    }
  }
  server?.stop(true);
  if ((!child || exited) && [original, replacement].every(item => !item || !same(proc(item.pid), item)))
    rmSync(root, { recursive: true, force: true });
  else console.error("fixture root retained until its processes exit: " + root);
}
