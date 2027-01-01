// Run in a disposable Linux x86-64 container with --init --network=none.
// Requires Bun, a Codedive candidate, procfs, and glibc with pidfd support.
// Provider traffic stays on numeric loopback. A failed run retains its private root.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const [, , arg, ...extra] = Bun.argv;
function isolated() {
  assert(process.platform === "linux" && process.arch === "x64" && process.pid === 2 && process.ppid === 1 &&
    /^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "expected disposable Linux PID namespace init");
  assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "expected a loopback-only namespace");
}
assert(arg && isAbsolute(arg) && extra.length === 0, "usage: bun children.ts /abs/codedive");
isolated();
process.umask(0o077);
const binary = realpathSync(arg), root = realpathSync(mkdtempSync("/tmp/cd33-")), model = "children-fixture";
const image = (path: string) => {
  const entry = statSync(path, { bigint: true });
  return entry.dev + ":" + entry.ino;
};
const binaryImage = image(binary), encoder = new TextEncoder();
const cancelName = "cancel-child", lostName = "lost-child", cancelTask = "FIXTURE-CANCEL-TASK",
  lostTask = "FIXTURE-LOSS-TASK", badTask = "BAD-FIXTURE-DUPLICATE-TASK",
  cancelPartial = "Fixture parent continuation is held.", childPartial = "Fixture child answer is still incomplete.",
  lossAck = "Child crash recorded.",
  launchAnswer = "The parent completed the child admission.", healthAnswer = "The parent still answers.";
const forbidden = new Set([cancelTask, badTask, "FIXTURE-ABSENT-TASK", "FIXTURE-DENIED-TASK"]);

type Room = { activeSessionId: string; pid: number; socket: string };
type Worker = Room & { birth: string; family: string };
type Scope = { state: string; project: string; door: string; manager: Bun.Subprocess; birth: string; seen: Map<string, Worker> };
type Frame = { type?: string; turn?: number; seq?: number; id?: string; pid?: number; saved?: boolean;
  error?: unknown; message?: string; state?: string; text?: string; prompt?: string };
type Msg = { role: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string; toolCallId?: string;
  toolName?: string; isError?: boolean; stopReason?: string };
type Call = { id: string; type: "function"; function: { name: "spawn"; arguments: string } };
type Request = { rows: Msg[]; last: Msg | undefined; user: string; tools: string[] };
type Step = { label: string; reply: (request: Request) => Response };
let fault: unknown, closing = false, posts = 0, crashNotices = 0;
const steps: Step[] = [], scopes: Scope[] = [], connections = new Set<ReturnType<typeof createConnection>>();
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();

function available<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function processInfo(pid: number) {
  const raw = available(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]));
  return { birth: fields[19], ppid: Number(fields[1]), state: fields[0] };
}
const gone = (row: Worker) => processInfo(row.pid)?.birth !== row.birth;
const same = (a: Worker, b: Worker) => a.activeSessionId === b.activeSessionId && a.pid === b.pid &&
  a.birth === b.birth && a.socket === b.socket && a.family === b.family;
function owned(s: Scope, row: Room): Worker {
  assert(row && /^[a-z0-9-]{5,96}$/.test(row.activeSessionId) && Number.isSafeInteger(row.pid) && row.pid > 2 &&
    dirname(row.socket) === s.state && /^chat-[0-9a-f]{64}\.sock$/.test(basename(row.socket)) && lstatSync(row.socket).isSocket());
  const before = processInfo(row.pid), dir = "/proc/" + row.pid;
  assert(before && before.ppid === s.manager.pid && !/[ZXx]/.test(before.state) &&
    image(dir + "/exe") === binaryImage && statSync(dir).uid === process.geteuid?.(), "foreign worker identity");
  const args = readFileSync(dir + "/cmdline", "utf8").split("\0"), management = args.indexOf("--managed-by");
  assert(args[1] === "worker" && management > 1 && args[management + 1] === s.door &&
    processInfo(row.pid)?.birth === before.birth, "worker role or birth changed");
  return { ...row, birth: before.birth, family: args[management + 2] };
}
function signalFixtureChild(s: Scope, parent: Worker, child: Worker, signal: 9 | 18 | 19) {
  isolated();
  const recheck = () => {
    assert(child.pid !== parent.pid && child.activeSessionId !== parent.activeSessionId &&
      /^[0-9a-f]{64}:[1-9]\d*$/.test(child.family));
    assert(processInfo(s.manager.pid)?.birth === s.birth && same(owned(s, parent), parent) && same(owned(s, child), child));
  };
  recheck();
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const fd = libc.symbols.pidfd_open(child.pid, 0);
    assert(fd >= 0, "kernel pidfd_open required");
    try {
      recheck();
      assert.equal(libc.symbols.pidfd_send_signal(fd, signal, null, 0), 0, "owned child signal failed");
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

async function wait<T>(label: string, check: () => T | undefined | Promise<T | undefined>, ms = 8500, observe = true): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (observe && fault) throw fault;
    const value = await check();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(15);
  }
}
function socket<T extends object>(path: string) {
  const peer = createConnection({ path }), decoder = new TextDecoder("utf-8", { fatal: true }), received: T[] = [];
  let pending = "", error: unknown, ended = false;
  connections.add(peer);
  peer.on("error", reason => { error = reason; });
  peer.once("close", () => { ended = true; connections.delete(peer); });
  peer.on("data", (bytes: Uint8Array) => {
    try {
      const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
      pending = lines.pop()!;
      assert(pending.length < 512 * 1024 && received.length + lines.length <= 512);
      for (const line of lines) received.push(JSON.parse(line) as T);
    } catch (reason) { error = reason; peer.destroy(); }
  });
  return {
    send: (value: object) => peer.write(JSON.stringify(value) + "\n"),
    close: () => peer.destroy(),
    seen(predicate: (row: T) => boolean) {
      if (error) throw error;
      const row = received.find(predicate);
      if (!row && ended) throw new Error("fixture socket closed before reply");
      return row;
    },
  };
}
async function rpc<T extends object>(s: Scope, op: string, extra: object = {}): Promise<T> {
  assert(processInfo(s.manager.pid)?.birth === s.birth, "private Door changed");
  const p = socket<T & { type?: string; error?: unknown }>(s.door);
  try {
    p.send({ op, ...extra });
    const frame = await wait("Door " + op, () => p.seen(() => true), 5000, false);
    assert(frame.type !== "error" && frame.error === undefined, "Door refused " + op);
    return frame;
  } finally { p.close(); }
}
async function list(s: Scope): Promise<Worker[]> {
  const response = await rpc<{ pid: number; sessions: Room[] }>(s, "list");
  assert(response.pid === s.manager.pid && Array.isArray(response.sessions) && response.sessions.length <= 16);
  const rows = response.sessions.map(room => owned(s, room));
  assert.equal(new Set(rows.map(row => row.activeSessionId)).size, rows.length);
  for (const row of rows) s.seen.set(row.pid + ":" + row.birth, row);
  return rows;
}
async function open(s: Scope): Promise<Worker> {
  const room = owned(s, await rpc<Room>(s, "open", { cwd: s.project }));
  s.seen.set(room.pid + ":" + room.birth, room);
  assert.equal(room.family, "");
  return room;
}
async function start(tag: string, tools: object, port: number): Promise<Scope> {
  const dir = join(root, tag), state = join(dir, "s"), project = join(dir, "p"), door = join(state, "door.sock");
  for (const item of [dir, state, project]) mkdirSync(item, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ tools }), { flag: "wx", mode: 0o600 });
  const manager = Bun.spawn([binary, "--socket", door, "serve", state, "--local", String(port), "--model", model],
    { cwd: project, env: { HOME: dir, CODEDIVE_HOME: state, TMPDIR: dir, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
      PI_OFFLINE: "1" }, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  const birth = processInfo(manager.pid);
  assert(birth && birth.ppid === process.pid, "Door is not the fixture's direct child");
  const s = { state, project, door, manager, birth: birth.birth, seen: new Map<string, Worker>() };
  scopes.push(s);
  await wait("private Door listener", () => available(() => lstatSync(door))?.isSocket() ? true : undefined);
  const ready = processInfo(manager.pid);
  assert(ready && ready.birth === s.birth && ready.ppid === process.pid &&
    image("/proc/" + manager.pid + "/exe") === binaryImage, "ready Door process identity changed");
  assert.deepEqual(await list(s), []);
  return s;
}
function messages(s: Scope, row: Room): Msg[] {
  const file = join(s.state, "sessions", row.activeSessionId + ".jsonl"), bytes = readFileSync(file);
  if (bytes.at(-1) !== 10) return [];
  assert(bytes.length <= 512 * 1024);
  const rows = new TextDecoder("utf8", { fatal: true }).decode(bytes).trimEnd().split("\n").map(value => JSON.parse(value));
  assert(rows[0]?.type === "session" && rows[0].version === 3 && rows[0].id === row.activeSessionId && rows[0].cwd === s.project);
  return rows.filter(row => row.type === "message").map(row => row.message);
}
const logs = (s: Scope) => readdirSync(join(s.state, "sessions")).filter(name => name.endsWith(".jsonl"));
function tasks(s: Scope) {
  const families = readdirSync(s.state).filter(name => /^family-[0-9a-f]{64}$/.test(name));
  return families.flatMap(name => readdirSync(join(s.state, name)).filter(file => /^session-[1-9]\d*$/.test(file)));
}
const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
function saved(s: Scope, room: Room, value: string) {
  return messages(s, room).filter(row => row.role === "assistant" && row.stopReason === "stop" && text(row.content) === value).length === 1;
}
async function snapshot(room: Room): Promise<Frame> {
  const peer = socket<Frame>(room.socket);
  try { return await wait("session snapshot", () => peer.seen(row => row.type === "snapshot"), 1000); }
  finally { peer.close(); }
}
type Peer = ReturnType<typeof socket<Frame>>;
async function prompt(peer: Peer, value: string, after = 0) {
  if (after === 0) {
    const opened = await wait("fresh parent snapshot", () => peer.seen(row => row.type === "snapshot"));
    assert.equal(opened.state, "idle");
  }
  peer.send({ type: "prompt", text: value });
  const row = await wait("prompt accepted after " + after + " with " + posts + " calls", () =>
    peer.seen(row => row.type === "error" || (row.type === "accepted" && row.seq === undefined &&
      Number.isSafeInteger(row.turn) && row.turn! > after)));
  assert.equal(row.type, "accepted", `unexpected refusal after turn ${after}, POST ${posts}, ${row.message ?? "missing reason"}`);
  return row.turn!;
}
async function done(peer: Peer, turn: number, error: string | null = null) {
  const row = await wait("turn saved", () => peer.seen(row => row.type === "done" && row.turn === turn));
  assert(row.saved === true && row.error === error, "unexpected persisted turn outcome");
}
async function quiet(ms: number, check?: () => void | Promise<void>) {
  const end = performance.now() + ms;
  await wait("quiet window", async () => {
    await check?.();
    return performance.now() >= end ? true : undefined;
  }, ms + 2000);
}

const line = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const headers = { "content-type": "text/event-stream" };
function reply(value: string | Call[]) {
  const delta = typeof value === "string" ? { content: value } : { tool_calls: value.map((item, index) => ({ index, ...item })) };
  return new Response(line({ model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    line({ choices: [{ index: 0, delta: {}, finish_reason: typeof value === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n", { headers });
}
function hold(value: string) {
  let live: ReadableStreamDefaultController<Uint8Array>;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      live = controller;
      streams.add(controller);
      controller.enqueue(encoder.encode(line({ model, choices: [{ index: 0, delta: { content: value }, finish_reason: null }] })));
    },
    cancel() { streams.delete(live); },
  }), { headers });
}
const call = (id: string, name: string, prompt: string): Call => ({ id, type: "function",
  function: { name: "spawn", arguments: JSON.stringify({ prompt, name }) } });
function plan(label: string, fn: Step["reply"]) { steps.push({ label, reply: fn }); }
function kickoff(request: Request, prompt: string, calls: Call[], allowed: boolean) {
  assert(request.last?.role === "user" && request.user === prompt &&
    request.tools.includes("spawn") === allowed, "wrong direct-tool advertisement or prompt");
  return reply(calls);
}
function results(rows: Msg[], calls: Call[]) {
  const batch = rows.slice(-1 - calls.length);
  assert.equal(batch[0]?.role, "assistant");
  assert.deepEqual(batch[0]?.tool_calls, calls, "wrong tool batch in continuation");
  return batch.slice(1).map((row, index) => {
    assert(row.role === "tool" && row.tool_call_id === calls[index].id);
    return JSON.parse(text(row.content));
  });
}
function confirmTools(s: Scope, room: Worker, expected: [Call, boolean][]) {
  const rows = messages(s, room).filter(row => row.role === "toolResult");
  assert.deepEqual(rows.map(row => [row.toolCallId, row.isError, row.toolName]),
    expected.map(([call, error]) => [call.id, error, "spawn"]));
}
function admission(value: { name?: string; rlm_child_id?: string }, name: string) {
  assert(value.name === name && typeof value.rlm_child_id === "string" && value.rlm_child_id.length > 0 &&
    !("error" in value), "missing successful child handle");
}
const cancelled = (rows: Msg[]) => rows.filter(row => row.role === "user" && text(row.content).startsWith("Child " + cancelName + " (Cancelled)\n"));
const crashed = (rows: Msg[]) => rows.filter(row => row.role === "user" && text(row.content).startsWith("Child " + lostName + " (Crashed)\n"));

async function shutdown(s: Scope, observe = true) {
  await list(s);
  const result = await rpc<{ shutdown: boolean }>(s, "shutdown");
  assert.equal(result.shutdown, true);
  await wait("Door and observed workers reaped", () => s.manager.exitCode !== null && [...s.seen.values()].every(gone)
    ? true : undefined, 5500, observe);
  assert.equal(s.manager.exitCode, 0);
}
async function negative(tag: "absent" | "denied", port: number) {
  const s = await start(tag, tag === "denied" ? { allowSubagents: true, deny: ["spawn"] } : {}, port);
  const parent = await open(s), p = socket<Frame>(parent.socket), ask = "Check spawn gate " + tag, answer = "Gate verified " + tag;
  const proposed = call("fixture-" + tag, "never-child", tag === "denied" ? "FIXTURE-DENIED-TASK" : "FIXTURE-ABSENT-TASK");
  plan(tag + " kickoff", input => kickoff(input, ask, [proposed], false));
  plan(tag + " refusal", input => {
    const [observed] = results(input.rows, [proposed]);
    assert(typeof observed.error === "string" && (tag === "denied" ? /deny:spawn/i : /allowSubagents|not enabled/i).test(observed.error));
    return reply(answer);
  });
  const turn = await prompt(p, ask);
  await done(p, turn);
  p.close();
  assert(saved(s, parent, answer));
  confirmTools(s, parent, [[proposed, true]]);
  const rooms = await list(s);
  assert(rooms.length === 1 && same(parent, rooms[0]) && logs(s).length === 1 && tasks(s).length === 0);
  await shutdown(s);
}

let server: ReturnType<typeof Bun.serve> | undefined, complete = false;
try {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 25, maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      try {
        posts++;
        assert(!closing && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
        const body = await request.json() as { model: string; stream: boolean; messages: Msg[];
          tools?: { function: { name: string } }[] };
        assert(body.model === model && body.stream === true && body.messages[0]?.role === "system");
        const rows = body.messages, last = rows.at(-1), user = text(rows.findLast(row => row.role === "user")?.content);
        const tools = body.tools?.map(tool => tool.function.name) ?? [];
        assert(!tools.includes("python_repl"), "fixture unexpectedly enabled a plugin");
        assert(!(last?.role === "user" && cancelled([last]).length), "cancellation started another turn");
        assert(!Array.from(forbidden).some(task => user.includes(task)), "forbidden child task reached provider");
        const step = steps.shift();
        assert(step, "unsolicited or duplicate provider POST");
        try { return step.reply({ rows, last, user, tools }); }
        catch (cause) { throw new Error("provider phase " + step.label, { cause }); }
      } catch (error) {
        fault ??= error;
        return new Response("fixture assertion failed", { status: 500 });
      }
    },
  });
  await negative("absent", server.port);
  await negative("denied", server.port);

  const s = await start("on", { allowSubagents: true }, server.port), parent = await open(s), peer = socket<Frame>(parent.socket);
  const cancelAsk = "Admit one child and refuse its duplicate.", good = call("fixture-held", cancelName, cancelTask),
    bad = call("fixture-bad-duplicate", cancelName, badTask);
  plan("cancel kickoff", input => kickoff(input, cancelAsk, [good, bad], true));
  plan("duplicate refusal", input => {
    const [first, second] = results(input.rows, [good, bad]);
    admission(first, cancelName);
    assert(typeof second.error === "string" && /child|subagent|duplicate/i.test(second.error) && !("rlm_child_id" in second));
    return hold(cancelPartial);
  });
  const cancelTurn = await prompt(peer, cancelAsk);
  await wait("held parent continuation", () => peer.seen(row => row.type === "delta" && row.turn === cancelTurn &&
    row.text?.includes(cancelPartial)));
  const first = await list(s), cancelledChild = first.find(row => row.activeSessionId !== parent.activeSessionId);
  assert(first.length === 2 && first.some(row => same(parent, row)) && cancelledChild?.family && logs(s).length === 2 && tasks(s).length === 1);
  confirmTools(s, parent, [[good, false], [bad, true]]);
  const postsBeforeCancel = posts;
  assert.equal(postsBeforeCancel, 6);
  await quiet(400);
  // Force a control timeout before normal retirement. A stale delivery
  // warning must never block a later, unrelated parent prompt.
  signalFixtureChild(s, parent, cancelledChild, 19);
  try {
    await wait("held child stopped", () => processInfo(cancelledChild.pid)?.state === "T" ? true : undefined);
    peer.send({ type: "cancel", turn: cancelTurn });
    await wait("cancellation acknowledged", () => peer.seen(row => row.type === "cancelling" && row.turn === cancelTurn));
    await done(peer, cancelTurn, "cancelled");
    const warning = await wait("temporary child warning", () => peer.seen(row =>
      row.type === "warning" && row.message?.startsWith("cannot deliver child session: ") === true));
    assert(warning.message?.length);
  } finally {
    signalFixtureChild(s, parent, cancelledChild, 18);
  }
  await wait("cancelled child reaped", async () => {
    const rows = await list(s);
    return gone(cancelledChild) && rows.length === 1 && same(parent, rows[0]) ? true : undefined;
  });
  await quiet(700);
  await wait("parent idle after cancellation", async () => (await snapshot(parent)).state === "idle" ? true : undefined);
  assert.equal(posts, postsBeforeCancel);

  const launchAsk = "Admit the independent loss fixture child.", launch = call("fixture-loss", lostName, lostTask);
  let childPost = false, injected = false;
  plan("separate normal kickoff", input => kickoff(input, launchAsk, [launch], true));
  plan("separate normal admission", input => {
    const [outcome] = results(input.rows, [launch]);
    admission(outcome, lostName);
    return reply(launchAnswer);
  });
  plan("held child POST", input => {
    assert(input.last?.role === "user" && input.user.includes(lostTask) && saved(s, parent, launchAnswer));
    assert(!childPost);
    childPost = true;
    return hold(childPartial);
  });
  plan("one crash notice", input => {
    const reason = input.user.split("\n")[1] ?? "";
    assert(injected && input.last?.role === "user" && crashed([input.last]).length === 1 &&
      crashed(input.rows).length === 1 && /crashed|exit/i.test(reason) && ++crashNotices === 1,
    "missing or repeated crash notice");
    return reply(lossAck);
  });
  const launchTurn = await prompt(peer, launchAsk, cancelTurn);
  await done(peer, launchTurn);
  await wait("child provider POST held", () => childPost ? true : undefined);
  const live = await list(s), victim = live.find(row => row.activeSessionId !== parent.activeSessionId);
  assert(live.length === 2 && live.some(row => same(parent, row)) && victim && victim.activeSessionId !== cancelledChild.activeSessionId);
  assert(logs(s).length === 3);
  await wait("partial reply present on the owned child", async () => {
    const row = await snapshot(victim);
    assert(row.id === victim.activeSessionId && row.pid === victim.pid);
    return row.state === "running" && row.prompt?.includes(lostTask) && row.text === childPartial ? true : undefined;
  });
  signalFixtureChild(s, parent, victim, 9);
  injected = true;
  await wait("killed worker reaped", () => gone(victim) ? true : undefined);
  await wait("exact crash notice saved", () => saved(s, parent, lossAck) ? true : undefined);
  assert.equal(crashed(messages(s, parent)).length, 1);
  // Door recovery may restore the same logical child as an idle session.
  // Give the retry timers room while refusing any second provider attempt.
  const replacementBirths = new Set<string>();
  await quiet(3500, async () => {
    const census = await list(s);
    assert(census.some(row => same(parent, row)) && census.every(row =>
      row.activeSessionId === parent.activeSessionId || row.activeSessionId === victim.activeSessionId));
    for (const row of census.filter(row => row.activeSessionId === victim.activeSessionId)) {
      assert(!same(row, victim));
      const birth = row.pid + ":" + row.birth;
      if (!replacementBirths.has(birth)) {
        const restored = await snapshot(row);
        assert(restored.id === victim.activeSessionId && restored.pid === row.pid && restored.state === "idle",
          "recovered child resumed work");
        replacementBirths.add(birth);
      }
    }
    assert(replacementBirths.size <= 1, "child worker restart loop");
    await Bun.sleep(35);
  });
  assert.equal(messages(s, victim).filter(row => row.role === "user" && text(row.content).includes(lostTask)).length, 1);

  const healthAsk = "Check the live parent after child loss.";
  plan("parent health", input => {
    assert(input.last?.role === "user" && input.user === healthAsk && crashed(input.rows).length === 1);
    return reply(healthAnswer);
  });
  const healthTurn = await prompt(peer, healthAsk, launchTurn);
  await done(peer, healthTurn);
  assert(saved(s, parent, healthAnswer));
  confirmTools(s, parent, [[good, false], [bad, true], [launch, false]]);
  peer.close();
  await shutdown(s);
  if (fault) throw fault;
  assert(steps.length === 0 && posts === 11 && crashNotices === 1);
  complete = true;
  console.log(JSON.stringify({ posts, policyRefusals: 2, duplicateRefusals: 1, cancelledChildPosts: 0,
    lostChildPosts: 1, cancelNotices: 0, crashNotices, idleReplacementBirths: replacementBirths.size, cleanup: "reaped" }));
} finally {
  closing = true;
  for (const peer of connections) peer.destroy();
  for (const stream of streams) { try { stream.close(); } catch {} }
  for (const s of scopes.reverse()) if (processInfo(s.manager.pid)?.birth === s.birth) {
    try { await shutdown(s, false); }
    catch {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (processInfo(s.manager.pid)?.birth !== s.birth) break;
        s.manager.kill(signal);
        await wait("owned manager exit", () => processInfo(s.manager.pid)?.birth !== s.birth ? true : undefined,
          2500, false).catch(() => {});
      }
    }
  }
  server?.stop(true);
  if (complete) rmSync(root, { recursive: true, force: true });
  else console.error("failed fixture state retained in its private container directory: " + root);
}
