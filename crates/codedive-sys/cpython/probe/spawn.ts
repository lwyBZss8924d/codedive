// Offline managed-session probe. Run as PID 2 under a disposable Linux init.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const paths = Bun.argv.slice(2);
assert(process.platform === "linux" && process.arch === "x64" && process.pid === 2 && process.ppid === 1 &&
  paths.length === 3 && paths.every(isAbsolute), "usage under --init: bun spawn.ts /abs/codedive /abs/python3.11 /abs/plugin");
assert(/^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "expected a private PID namespace init");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "expected loopback-only fixture network");
const [binary, python, library] = paths.map(path => realpathSync(path));
const abi = ".cpython-311-x86_64-linux-gnu.so", site = join(library, "sitecustomize" + abi),
  extension = join(library, "child", "rlm" + abi);
const image = (path: string) => {
  const value = statSync(path, { bigint: true });
  return value.dev + ":" + value.ino;
};
assert([binary, python, site, extension].every(path => lstatSync(path).isFile()));
assert.equal(image(site), image(extension), "expected CPython plugin hard links");
const workerImage = image(binary);
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-s33-")), state = join(root, "state"),
  project = join(root, "project"), doorPath = join(state, "door.sock");

const model = "fixture-s33", ask = "Start the Step 33 fixture child.", name = "child-a",
  task = "Step 33 fixture child task, return the full synthetic answer.",
  parentAnswer = "The parent has finished its spawning turn.", noticeAnswer = "The parent received the child result.",
  health = "Check the reconnected parent session.", healthAnswer = "The reconnected parent can still answer.";
const code = "h = await rlm.spawn(" + JSON.stringify(task) + ", name=" + JSON.stringify(name) + ")\nassert h.session_dir.is_dir() and h.model == 'fixture-s33'\nprint(h.name)";
const spawnCall = { id: "fixture-spawn", type: "function",
  function: { name: "python_repl", arguments: JSON.stringify({ code }) } };
const childAnswer = ["S33 CHILD BEGIN Ω", ...Array.from({ length: 240 }, (_, i) =>
  "S33 DATA " + String(i).padStart(3, "0") + " — exact, ordered synthetic line 海"), "S33 CHILD END Ω"].join("\n");
const usage = [[31, 7], [37, 11], [173, 601], [709, 9], [733, 13]] as const;

type Room = { pid: number; activeSessionId: string; socket: string };
type Owner = Room & { birth: string };
type Frame = { type?: string; seq?: number; id?: string; pid?: number; turn?: number; saved?: boolean;
  state?: string; body?: string; ready?: boolean; tokens?: number | null; lastError?: unknown; error?: unknown };
type Message = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown[];
  toolCallId?: string; toolName?: string; isError?: boolean; stopReason?: string; usageKnown?: boolean;
  usage?: { input: number; output: number; totalTokens: number } };
type LogRow = { type: string; version?: number; id?: string; cwd?: string; message?: Message; customType?: string };
const parentGate = Promise.withResolvers<void>(), childGate = Promise.withResolvers<void>();
let fault: unknown, posts = 0, heldParent = false, heldChild = false, parentReleaseAt = 0, childReleaseAt = 0,
  childArrival = 0, explicitHealth = false, closing = false;
let parent: Owner | undefined, child: Owner | undefined, doorBirth = "";
const sockets = new Set<ReturnType<typeof createConnection>>();
function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function proc(pid: number) {
  const stat = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!stat) return;
  const end = stat.lastIndexOf(") "), fields = stat.slice(end + 2).trim().split(/\s+/);
  assert(end > 0 && stat.startsWith(pid + " (") && /^\d+$/.test(fields[19]));
  return { birth: fields[19], ppid: Number(fields[1]), state: fields[0] };
}
function own(room: Room, managerPid: number): Owner {
  assert(room && Number.isSafeInteger(room.pid) && room.pid > 2 && room.pid !== managerPid &&
    /^[a-z0-9-]{5,96}$/.test(room.activeSessionId) && dirname(room.socket) === state &&
    /^chat-[0-9a-f]{64}\.sock$/.test(basename(room.socket)) && lstatSync(room.socket).isSocket());
  const process = proc(room.pid), descriptor = "/proc/" + room.pid;
  assert(process && process.ppid === managerPid && !/[ZXx]/.test(process.state) &&
    image(descriptor + "/exe") === workerImage && proc(room.pid)?.birth === process.birth, "wrong managed worker identity");
  assert.equal(readFileSync(descriptor + "/cmdline", "utf8").split("\0")[1], "worker",
    "roster process did not use the ordinary worker entry point");
  return { ...room, birth: process.birth };
}
const same = (expected: Owner, actual: Owner) => expected.pid === actual.pid && expected.birth === actual.birth &&
  expected.activeSessionId === actual.activeSessionId && expected.socket === actual.socket;
const gone = (value: Owner) => proc(value.pid)?.birth !== value.birth;
async function bounded<T>(task: Promise<T>, label: string, ms = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function wait<T>(label: string, value: () => T | undefined | Promise<T | undefined>, ms = 10000, observe = true): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (observe && fault) throw fault;
    const found = await value();
    if (found !== undefined) return found;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(15);
  }
}
function connect<T extends object>(path: string) {
  const socket = createConnection({ path }), frames: T[] = [], utf8 = new TextDecoder("utf-8", { fatal: true });
  let pending = "", closed = false, error: unknown;
  sockets.add(socket);
  socket.once("close", () => { closed = true; sockets.delete(socket); });
  socket.on("error", reason => { error = reason; });
  socket.on("data", (bytes: Uint8Array) => {
    try {
      const lines = (pending + utf8.decode(bytes, { stream: true })).split("\n");
      pending = lines.pop()!;
      assert(pending.length < 512 * 1024 && frames.length + lines.length <= 512, "fixture socket frame limit");
      for (const line of lines) frames.push(JSON.parse(line) as T);
    } catch (reason) { error = reason; socket.destroy(); }
  });
  return {
    close: () => socket.destroy(),
    send: (data: object) => socket.write(JSON.stringify(data) + "\n"),
    seen: (predicate: (frame: T) => boolean) => {
      if (error) throw error;
      const found = frames.find(predicate);
      if (!found && closed) throw new Error("fixture socket closed before reply");
      return found;
    },
  };
}
async function door<T extends object>(message: object): Promise<T> {
  const peer = connect<T & { type?: string; error?: unknown }>(doorPath);
  try {
    peer.send(message);
    const reply = await wait("Door reply", () => peer.seen(() => true), 8000, false);
    assert(reply.type !== "error" && reply.error === undefined, "Door rejected fixture operation");
    return reply;
  } finally { peer.close(); }
}
async function firstLine(stdout: ReadableStream<Uint8Array>): Promise<Frame> {
  const reader = stdout.getReader(), utf8 = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (pending.length < 4096) {
      const { done, value } = await reader.read();
      assert(!done, "Door exited before readiness");
      pending += utf8.decode(value, { stream: true });
      const end = pending.indexOf("\n");
      if (end >= 0) return JSON.parse(pending.slice(0, end));
    }
    throw new Error("oversized Door ready record");
  } finally { reader.releaseLock(); }
}
function log(room: Room): LogRow[] {
  const path = join(state, "sessions", room.activeSessionId + ".jsonl"), bytes = present(() => readFileSync(path));
  if (!bytes?.length || bytes.at(-1) !== 10) return [];
  assert(bytes.length < 512 * 1024, "fixture journal size");
  const rows = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd().split("\n").map(line => JSON.parse(line)) as LogRow[];
  assert(rows[0].type === "session" && rows[0].version === 3 && rows[0].id === room.activeSessionId && rows[0].cwd === project);
  return rows;
}
const messages = (room: Room) => log(room).flatMap(row => row.type === "message" && row.message ? [row.message] : []);
function text(value: unknown): string {
  return typeof value === "string" ? value : Array.isArray(value)
    ? value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
}
const matching = (room: Room, answer: string) => messages(room).filter(row =>
  row.role === "assistant" && row.stopReason === "stop" && text(row.content) === answer);
const saved = (room: Room | undefined, answer: string) => room !== undefined && matching(room, answer).length === 1;
const occurrences = (value: string, part: string) => value.split(part).length - 1;
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function stream(index: number, answer: string | typeof spawnCall) {
  const finish = typeof answer === "string" ? "stop" : "tool_calls";
  const frames = typeof answer === "string" ? Array.from({ length: Math.ceil(answer.length / 2048) },
    (_, i) => ({ content: answer.slice(i * 2048, (i + 1) * 2048) })) : [{ tool_calls: [{ index: 0, ...answer }] }];
  const [input, output] = usage[index - 1];
  return new Response(frames.map(delta => data({ id: "s33-" + index, model,
    choices: [{ index: 0, delta, finish_reason: null }] })).join("") +
    data({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
    data({ choices: [], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } }) +
    "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
function verifiedUsage(row: Message, step: number): number {
  const [input, output] = usage[step - 1];
  assert(row.usageKnown === true && row.usage?.input === input && row.usage.output === output &&
    row.usage.totalTokens === input + output, "wrong committed usage for POST " + step);
  return input + output;
}

let server: ReturnType<typeof Bun.serve> | undefined, manager: Bun.Subprocess | undefined;
let complete = false;
async function roster() {
  assert(manager && doorBirth && proc(manager.pid)?.birth === doorBirth, "private Door process changed");
  const reply = await door<{ pid: number; sessions: Room[] }>({ op: "list" });
  assert(reply.pid === manager.pid && Array.isArray(reply.sessions) && reply.sessions.length <= 2);
  const rows = reply.sessions.map(room => own(room, reply.pid));
  assert.equal(new Set(rows.map(row => row.activeSessionId)).size, rows.length);
  return rows;
}
async function stop(room: Owner) {
  assert((await roster()).some(actual => same(room, actual)), "refusing to stop a changed session");
  assert.equal((await door<{ stopped: string }>({ op: "stop", id: room.activeSessionId })).stopped, room.activeSessionId);
  await wait("stopped worker reaped", () => gone(room) ? true : undefined, 8000);
}
async function quiet(count: number, ms = 1200) {
  const end = performance.now() + ms;
  await wait("provider silence", () => {
    assert.equal(posts, count, "unexpected extra POST");
    return performance.now() >= end ? true : undefined;
  }, ms + 2000);
}
async function prompt(peer: ReturnType<typeof connect<Frame>>, content: string, after = 0) {
  peer.send({ type: "prompt", text: content });
  return await wait("prompt accepted", () => peer.seen(row =>
    row.type === "accepted" && row.seq === undefined && Number.isSafeInteger(row.turn) && row.turn! > after));
}

try {
  for (const path of [state, project]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ cell: { python, library },
    tools: { allowSubagents: true, deny: ["echo", "read_file", "list_files"] } }), { flag: "wx", mode: 0o600 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 24, maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      try {
        const step = ++posts, at = performance.now();
        assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
        if (step === 3) assert(parentReleaseAt > 0 && at >= parentReleaseAt && saved(parent, parentAnswer),
          "child contacted provider before the parent committed its spawning answer");
        if (step === 4) assert(childReleaseAt > 0 && at >= childReleaseAt && saved(child, childAnswer),
          "parent notice preceded the committed child answer");
        const body = await request.json() as { model: string; stream: boolean; messages: Message[];
          tools?: { function: { name: string } }[] };
        assert(body.model === model && body.stream === true && Array.isArray(body.messages) && body.messages[0]?.role === "system");
        const rows = body.messages, last = rows.at(-1);
        if (step === 1) {
          assert(last?.role === "user" && text(last.content) === ask &&
            body.tools?.[0]?.function.name === "python_repl" &&
            body.tools.filter(tool => tool.function.name === "spawn").length === 1);
          return stream(step, spawnCall);
        }
        if (step === 2) {
          assert(last?.role === "tool" && last.tool_call_id === spawnCall.id && text(last.content).trim() === name);
          assert.equal(rows.at(-2)?.role, "assistant");
          assert.deepEqual(rows.at(-2)?.tool_calls, [spawnCall]);
          heldParent = true;
          await bounded(parentGate.promise, "held parent continuation", 14000);
          return closing ? new Response(null, { status: 503 }) : stream(step, parentAnswer);
        }
        if (step === 3) {
          assert(last?.role === "user" && occurrences(text(last.content), task) === 1);
          childArrival = at;
          heldChild = true;
          await bounded(childGate.promise, "held child answer", 14000);
          return closing ? new Response(null, { status: 503 }) : stream(step, childAnswer);
        }
        if (step === 4) {
          const cut = rows.findIndex(row => row.role === "assistant" && text(row.content) === parentAnswer);
          assert(cut >= 0 && rows.length > cut + 1);
          const notice = rows.slice(cut + 1).map(row => text(row.content)).join("\n");
          assert(notice.includes(name) && occurrences(notice, childAnswer) === 1, "child notice did not carry one full answer");
          return stream(step, noticeAnswer);
        }
        assert(step === 5 && explicitHealth && saved(parent, noticeAnswer), "unexpected or duplicate provider POST");
        assert(last?.role === "user" && text(last.content) === health);
        assert.equal(occurrences(rows.map(row => text(row.content)).join("\n"), childAnswer), 1, "reconnect changed child notice history");
        return stream(step, healthAnswer);
      } catch (error) {
        fault ??= error;
        return new Response("synthetic provider assertion failed", { status: 500 });
      }
    },
  });
  const daemon = Bun.spawn([binary, "--socket", doorPath, "serve", state, "--local", String(server.port), "--model", model],
    { cwd: project, env: { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
      PI_OFFLINE: "1" }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  manager = daemon;
  const spawned = proc(daemon.pid);
  assert(spawned && spawned.ppid === process.pid);
  doorBirth = spawned.birth;
  const ready = await bounded(firstLine(daemon.stdout), "Door readiness");
  assert(ready.ready === true && ready.pid === daemon.pid && lstatSync(doorPath).isSocket());
  assert.deepEqual(await roster(), []);
  parent = own(await door<Room>({ op: "open", cwd: project }), daemon.pid);

  const first = connect<Frame>(parent.socket);
  const initial = await wait("initial parent snapshot", () => first.seen(row => row.type === "snapshot"));
  assert(initial.id === parent.activeSessionId && initial.pid === parent.pid && initial.state === "idle");
  const admitted = await prompt(first, ask);
  await wait("spawn handle returned before parent reply", () => heldParent ? true : undefined);
  const before = await wait("two held managed sessions", async () => {
    const list = await roster();
    return list.length === 2 ? list : undefined;
  });
  assert(before.some(actual => same(parent!, actual)));
  child = before.find(actual => actual.activeSessionId !== parent!.activeSessionId)!;
  assert(child.pid !== parent.pid && child.socket !== parent.socket);
  assert(log(child).length > 0, "held child has no independent session file");
  await quiet(2);
  parentReleaseAt = performance.now();
  parentGate.resolve();

  await wait("parent turn saved", () => first.seen(row => row.type === "done" && row.turn === admitted.turn && row.saved));
  await wait("child started after parent", () => heldChild ? true : undefined);
  const during = await roster();
  assert(during.length === 2 && during.some(actual => same(parent!, actual)) && during.some(actual => same(child!, actual)));
  first.close();
  await quiet(3, 250);
  childReleaseAt = performance.now();
  childGate.resolve();
  await wait("autonomous child notice saved", () => saved(parent, noticeAnswer) ? true : undefined);
  await quiet(4);

  const second = connect<Frame>(parent.socket);
  const reattached = await wait("reattached parent snapshot", () => second.seen(row => row.type === "snapshot"));
  assert(reattached.id === parent.activeSessionId && reattached.pid === parent.pid &&
    reattached.state === "idle" && reattached.lastError == null);
  if (typeof reattached.tokens === "number") assert.equal(reattached.tokens, usage[3][0] + usage[3][1]);
  await quiet(4);
  explicitHealth = true;
  const after = await prompt(second, health, admitted.turn!);
  await wait("reconnected parent health turn", () => second.seen(row => row.type === "done" && row.turn === after.turn && row.saved));
  second.send({ type: "info", command: "context", argument: "all" });
  const report = await wait("parent context", () => second.seen(row => row.type === "info"));
  second.close();
  await quiet(5, 250);

  const p = messages(parent), c = messages(child);
  const tools = p.filter(row => row.role === "toolResult" && row.toolCallId === spawnCall.id);
  assert(tools.length === 1 && tools[0].isError === false && tools[0].toolName === "python_repl");
  assert.equal(c.filter(row => row.role === "user").reduce((count, row) => count + occurrences(text(row.content), task), 0), 1);
  const toolUse = p.filter(row => row.role === "assistant" && row.stopReason === "toolUse");
  assert.equal(toolUse.length, 1);
  let parentTokens = verifiedUsage(toolUse[0], 1);
  for (const [answer, step] of [[parentAnswer, 2], [noticeAnswer, 4], [healthAnswer, 5]] as const) {
    const rows = matching(parent, answer);
    assert.equal(rows.length, 1);
    parentTokens += verifiedUsage(rows[0], step);
  }
  const childRows = matching(child, childAnswer);
  assert.equal(childRows.length, 1);
  const childTokens = verifiedUsage(childRows[0], 3);
  assert(report.body?.includes("Total tokens  " + parentTokens + "\n"));
  assert(report.body.includes("Child tasks  1\nChild tokens reported  " + childTokens +
    "\nChild tasks with incomplete usage  0\nChild tasks pending  0\nCost  unavailable"));
  const afterWork = await roster();
  if (afterWork.some(row => same(child!, row))) await stop(child);
  else assert(gone(child), "child disappeared from the roster while its process remained");
  const remaining = await roster();
  assert(remaining.length === 1 && same(parent, remaining[0]));
  await stop(parent);
  assert.deepEqual(await roster(), []);
  assert.equal((await door<{ shutdown: boolean }>({ op: "shutdown" })).shutdown, true);
  assert.equal(await bounded(daemon.exited, "Door exit"), 0);
  assert.equal(posts, 5);
  complete = true;
  console.log(JSON.stringify({ posts, managedWorkers: 2, fullChildAnswerBytes: Buffer.byteLength(childAnswer),
    childAfterParentReleaseMs: Math.round(childArrival - parentReleaseAt), childNotices: 1, parentTokens, childTokens }));
} finally {
  closing = true;
  parentGate.resolve();
  childGate.resolve();
  for (const socket of sockets) socket.destroy();
  if (!complete && manager && proc(manager.pid)?.birth === doorBirth) {
    try {
      await roster();
      await door({ op: "shutdown" });
      await bounded(manager.exited, "fixture cleanup", 4000);
    } catch {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (proc(manager.pid)?.birth !== doorBirth) break;
        manager.kill(signal);
        await bounded(manager.exited, "owned Door exit", 3000).catch(() => {});
      }
    }
  }
  server?.stop(true);
  if (complete) rmSync(root, { recursive: true, force: true });
  else console.error("failed fixture state retained within the disposable container: " + root);
}
