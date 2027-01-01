// bun descendants.ts /abs/codedive in a disposable Linux x86-64 --init --network=none container.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const [arg, ...extra] = Bun.argv.slice(2);
assert(arg && isAbsolute(arg) && !extra.length, "usage: bun descendants.ts /abs/codedive");
assert(process.platform === "linux" && process.arch === "x64" && process.pid === 2 && process.ppid === 1 &&
  /^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "disposable Linux PID namespace required");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
process.umask(0o077);

const bin = realpathSync(arg), root = realpathSync(mkdtempSync("/tmp/cd33d-"));
const state = join(root, "s"), project = join(root, "p"), door = join(state, "door.sock");
const model = "descendants-fixture", childName = "depth-child", leafName = "depth-grandchild";
const rootAsk = "Start the ancestor fixture.", childAsk = "Perform the first descendant task.",
  leafAsk = "Perform the second descendant task.", deniedAsk = "This third descendant must never run.";
const rootFirst = "Root admission complete.", childFirst = "Original child finding A, B and C.\nOriginal final line.",
  leafHead = "Grandchild partial answer.", leafTail = "\nGrandchild released result.",
  rootReceipt = "Root retained the original result.", childLater = "Child incorporated the grandchild result.",
  rootAudit = "Check the preserved notice.", auditAnswer = "Root context stayed intact.";
const childNotice = "Child " + childName + " (Done)\n" + childFirst;
const leafNotice = "Child " + leafName + " (Done)\n" + leafHead + leafTail;

type Room = { activeSessionId: string; pid: number; socket: string };
type Frame = Partial<Room> & { type?: string; turn?: number; seq?: number; saved?: boolean;
  state?: string; id?: string; prompt?: string; text?: string; message?: string; error?: unknown;
  command?: string; body?: string; shutdown?: boolean; sessions?: Room[] };
type Msg = { role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string;
  usageKnown?: boolean; usage?: { totalTokens: number }; stopReason?: string };
const phases = new Set<string>(), links = new Set<ReturnType<typeof createConnection>>();
const workers = new Map<number, string>();
const deadline = performance.now() + 50_000;
let fault: unknown, posts = 0, released = false, manager: Bun.Subprocess | undefined, managerBirth: string | undefined;
let held: ReadableStreamDefaultController<Uint8Array> | undefined;
const encode = new TextEncoder();

async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 8000, observe = true): Promise<T> {
  const end = Math.min(observe ? deadline : Infinity, performance.now() + ms);
  for (;;) {
    if (observe && fault) throw fault;
    const value = await read();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out after " + posts + " provider POSTs");
    await Bun.sleep(20);
  }
}
function connect(path: string) {
  const socket = createConnection({ path }), frames: Frame[] = [];
  const decode = new TextDecoder("utf-8", { fatal: true });
  let spill = "", error: unknown, ended = false;
  links.add(socket);
  socket.on("error", reason => { error = reason; });
  socket.once("close", () => { ended = true; links.delete(socket); });
  socket.on("data", (bytes: Uint8Array) => {
    try {
      const lines = (spill + decode.decode(bytes, { stream: true })).split("\n");
      spill = lines.pop()!;
      assert(spill.length < 512 * 1024 && frames.length + lines.length < 512, "fixture frame bound");
      for (const line of lines) frames.push(JSON.parse(line));
    } catch (reason) { error = reason; socket.destroy(); }
  });
  return {
    count: () => frames.length,
    close: () => socket.destroy(),
    send: (value: object) => socket.write(JSON.stringify(value) + "\n"),
    seen(match: (row: Frame) => boolean, after = 0) {
      if (error) throw error;
      const row = frames.slice(after).find(match);
      assert(row || !ended, "private socket closed before reply");
      return row;
    },
  };
}
async function request(path: string, payload: object, observe = true) {
  const conn = connect(path);
  try {
    conn.send(payload);
    return await wait("private response", () => conn.seen(row =>
      path === door || row.seq === undefined && (row.type === "info" || row.type === "error")), 4000, observe);
  } finally { conn.close(); }
}
function proc(pid: number) {
  try {
    const raw = readFileSync("/proc/" + pid + "/stat", "utf8"), end = raw.lastIndexOf(") ");
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]));
    return { birth: fields[19], ppid: Number(fields[1]), state: fields[0] };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function live(room: Room) {
  assert(manager && /^[a-z0-9-]{5,96}$/.test(room.activeSessionId) && Number.isSafeInteger(room.pid) && room.pid > 2 &&
    dirname(room.socket) === state && /^chat-[0-9a-f]{64}\.sock$/.test(basename(room.socket)) && lstatSync(room.socket).isSocket());
  const detail = proc(room.pid), executable = statSync("/proc/" + room.pid + "/exe", { bigint: true }),
    candidate = statSync(bin, { bigint: true });
  assert(detail && detail.ppid === manager.pid && !/[ZXx]/.test(detail.state));
  assert(executable.dev === candidate.dev && executable.ino === candidate.ino && proc(room.pid)?.birth === detail.birth);
  const prior = workers.get(room.pid);
  assert(!prior || prior === detail.birth, "worker birth changed");
  workers.set(room.pid, detail.birth);
  return room;
}
const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
function journal(room: Room): Msg[] {
  const bytes = readFileSync(join(state, "sessions", room.activeSessionId + ".jsonl"));
  assert(bytes.length <= 512 * 1024);
  if (bytes.at(-1) !== 10) return [];
  const rows = new TextDecoder("utf8", { fatal: true }).decode(bytes).trimEnd().split("\n").map(row => JSON.parse(row));
  assert(rows[0]?.type === "session" && rows[0].version === 3 && rows[0].id === room.activeSessionId && rows[0].cwd === project);
  return rows.filter(row => row.type === "message").map(row => row.message);
}
const saved = (room: Room, answer: string) => journal(room).filter(row =>
  row.role === "assistant" && row.stopReason === "stop" && text(row.content) === answer).length === 1;
function oneNotice(rows: Msg[], name: string, exact: string) {
  assert.deepEqual(rows.filter(row => row.role === "user" && text(row.content).startsWith("Child " + name + " "))
    .map(row => text(row.content)), [exact]);
}
function phase(label: string) {
  assert(!phases.has(label), "repeated provider phase " + label);
  phases.add(label);
}

const call = (id: string, name: string, prompt: string) =>
  ({ id, type: "function", function: { name: "spawn", arguments: JSON.stringify({ prompt, name }) } });
const rootCall = call("fixture-root", childName, childAsk), childCall = call("fixture-child", leafName, leafAsk),
  leafCall = call("fixture-grandchild", "depth-denied", deniedAsk);
const sse = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
const chunk = (delta: object) => sse({ model, choices: [{ index: 0, delta, finish_reason: null }] });
const finish = (tokens: number, reason = "stop") => sse({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }) +
  sse({ choices: [], usage: { prompt_tokens: Math.max(0, tokens - 1), completion_tokens: Number(tokens > 0),
    total_tokens: tokens } }) + "data: [DONE]\n\n";
const headers = { "content-type": "text/event-stream" };
const answer = (content: string, tokens: number) => new Response(chunk({ content }) + finish(tokens), { headers });
const tool = (entry: typeof rootCall, tokens: number) =>
  new Response(chunk({ tool_calls: [{ index: 0, ...entry }] }) + finish(tokens, "tool_calls"), { headers });

function continuation(rows: Msg[], entry: typeof rootCall, name?: string) {
  assert.deepEqual(rows.at(-2)?.tool_calls, [entry]);
  const value = JSON.parse(text(rows.at(-1)?.content));
  if (name) assert(value.name === name && typeof value.rlm_child_id === "string" && value.rlm_child_id.length > 0 &&
    !("error" in value), "child admission failed");
  else assert(typeof value.error === "string" && /depth/i.test(value.error) && /\b2\b/.test(value.error) &&
    !("rlm_child_id" in value), "expected default depth 2 refusal");
}

function reply(rows: Msg[], tools: string[]) {
  const last = rows.at(-1);
  assert(last && !tools.includes("python_repl"), "fixture requires direct tools without an interpreter");
  if (last.role === "tool") {
    if (last.tool_call_id === rootCall.id) {
      phase("root admitted child");
      continuation(rows, rootCall, childName);
      return answer(rootFirst, 7);
    }
    if (last.tool_call_id === childCall.id) {
      phase("child admitted grandchild");
      continuation(rows, childCall, leafName);
      return answer(childFirst, 23);
    }
    assert.equal(last.tool_call_id, leafCall.id);
    phase("grandchild depth refusal");
    continuation(rows, leafCall);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { held = controller; controller.enqueue(encode.encode(chunk({ content: leafHead }))); },
      cancel() { held = undefined; },
    }), { headers });
  }
  assert.equal(last.role, "user");
  const input = text(last.content);
  if (input === rootAsk || input === childAsk || input === leafAsk) {
    phase(input);
    if (input !== leafAsk) assert(tools.includes("spawn"));
    return input === rootAsk ? tool(rootCall, 5) : input === childAsk ? tool(childCall, 17) : tool(leafCall, 0);
  }
  if (input === childNotice) {
    phase("root notice");
    assert(!released);
    oneNotice(rows, childName, childNotice);
    assert(rows.some(row => row.role === "assistant" && text(row.content) === rootFirst));
    return answer(rootReceipt, 11);
  }
  if (input === leafNotice) {
    phase("child follow-up");
    assert(released);
    oneNotice(rows, leafName, leafNotice);
    assert.equal(rows.filter(row => row.role === "assistant" && text(row.content) === childFirst).length, 1);
    return answer(childLater, 31);
  }
  assert.equal(input, rootAudit, "unexpected provider prompt");
  phase("root audit");
  assert(released && phases.has("child follow-up"));
  oneNotice(rows, childName, childNotice);
  assert(!rows.some(row => row.role === "user" && text(row.content).startsWith("Child " + leafName + " ")));
  return answer(auditAnswer, 13);
}

async function totals(room: Room) {
  const row = await request(room.socket, { type: "info", command: "context", argument: "all" });
  if (row.type === "error" && row.message?.includes("session pool already owned")) return;
  assert(row.type === "info" && row.command === "context" && typeof row.body === "string", row.message);
  const fields = new Map(row.body.split("\n").map(line => {
    const match = line.match(/^(.+?) {2}(\d+)$/);
    return match ? [match[1], Number(match[2])] as const : ["", 0] as const;
  }));
  const get = (key: string) => {
    const field = fields.get(key);
    assert(Number.isSafeInteger(field), "missing context total " + key);
    return field!;
  };
  const own = get("Total tokens"), descendants = get("Child tokens reported");
  return [own, descendants, own + descendants, get("Child tasks"),
    get("Child tasks pending"), get("Child tasks with incomplete usage")];
}
function providerUsage(room: Room, expected: number[]) {
  const rows = journal(room).filter(row => row.role === "assistant");
  assert(rows.every(row => row.usageKnown === true));
  assert.deepEqual(rows.map(row => row.usage?.totalTokens), expected);
}
async function submit(conn: ReturnType<typeof connect>, prompt: string) {
  const before = conn.count();
  conn.send({ type: "prompt", text: prompt });
  const admitted = await wait("prompt admission", () => conn.seen(row =>
    row.type === "error" || row.type === "accepted" && row.seq === undefined, before));
  assert(admitted.type === "accepted" && Number.isSafeInteger(admitted.turn), admitted.message);
  const done = await wait("prompt completion", () => conn.seen(row => row.type === "done" && row.turn === admitted.turn, before));
  assert(done.saved === true && done.error === null, "expected successful durable answer");
}

let server: ReturnType<typeof Bun.serve> | undefined, complete = false;
try {
  for (const dir of [state, project]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ tools: { allowSubagents: true } }), { flag: "wx", mode: 0o600 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 25, maxRequestBodySize: 1024 * 1024,
    async fetch(req) {
      try {
        assert(++posts <= 9 && req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions" &&
          !req.headers.has("authorization") && !req.headers.has("proxy-authorization"));
        const body = await req.json() as { model: string; stream: boolean; messages: Msg[];
          tools?: { function: { name: string } }[] };
        assert(body.model === model && body.stream === true && body.messages[0]?.role === "system");
        return reply(body.messages, body.tools?.map(row => row.function.name) ?? []);
      } catch (error) { fault ??= error; return new Response("fixture assertion failed", { status: 500 }); }
    },
  });
  manager = Bun.spawn([bin, "--socket", door, "serve", state, "--local", String(server.port), "--model", model],
    { cwd: project, env: { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin",
      LC_ALL: "C.UTF-8", PI_OFFLINE: "1" }, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  const born = proc(manager.pid);
  assert(born?.ppid === process.pid);
  managerBirth = born.birth;
  await wait("private Door listener", () => lstatSync(door, { throwIfNoEntry: false })?.isSocket() ? true : undefined);
  const parent = live(await request(door, { op: "open", cwd: project }) as Room);
  const parentPeer = connect(parent.socket);
  const initial = await wait("initial worker snapshot", () => parentPeer.seen(row => row.type === "snapshot"));
  assert(initial.id === parent.activeSessionId && initial.pid === parent.pid && initial.state === "idle");
  await submit(parentPeer, rootAsk);
  await wait("grandchild held and original child notice committed", () => held && saved(parent, rootReceipt) ? true : undefined);
  assert(!released && !phases.has("child follow-up"));

  const census = await request(door, { op: "list" });
  assert(census.pid === manager.pid && census.sessions?.length === 3);
  const rooms = census.sessions.map(live);
  assert.equal(new Set(rooms.map(room => room.pid)).size, 3);
  assert.equal(rooms.find(room => room.activeSessionId === parent.activeSessionId)?.pid, parent.pid);
  const firstUser = (room: Room) => text(journal(room).find(row => row.role === "user")?.content);
  const child = rooms.find(room => firstUser(room) === childAsk), leaf = rooms.find(room => firstUser(room) === leafAsk);
  assert(child && leaf && saved(child, childFirst));
  oneNotice(journal(parent), childName, childNotice);

  const leafPeer = connect(leaf.socket);
  try {
    const snapshot = await wait("grandchild partial visible", () => leafPeer.seen(row =>
      (row.type === "snapshot" || row.type === "delta") && row.text === leafHead));
    if (snapshot.type === "snapshot") assert(snapshot.id === leaf.activeSessionId && snapshot.pid === leaf.pid &&
      snapshot.state === "running" && snapshot.prompt === leafAsk);
  } finally { leafPeer.close(); }
  assert.equal(posts, 7);
  const controller = held;
  assert(controller);
  released = true;
  controller.enqueue(encode.encode(chunk({ content: leafTail }) + finish(37)));
  controller.close();
  held = undefined;

  await wait("grandchild answer and child follow-up saved", () => saved(leaf, leafHead + leafTail) && saved(child, childLater) ? true : undefined);
  await submit(parentPeer, rootAudit);
  assert(saved(parent, auditAnswer));
  oneNotice(journal(parent), childName, childNotice);
  oneNotice(journal(child), leafName, leafNotice);
  providerUsage(parent, [5, 7, 11, 13]);
  providerUsage(child, [17, 23, 31]);
  providerUsage(leaf, [0, 37]);

  const own = [36, 71, 37], rootTotals = [36, 108, 144, 2, 0, 0], childTotals = [71, 37, 108, 1, 0, 0];
  const expectedTotals = [[parent, rootTotals], [child, childTotals]] as const;
  for (const [room, expected] of expectedTotals) {
    let observed: number[] | undefined;
    try {
      await wait("descendant usage rollup", async () => {
        observed = await totals(room);
        return observed?.every((value, index) => value === expected[index]) ? true : undefined;
      });
    } catch (cause) { throw new Error("expected " + expected.join("/") + ", observed " + observed?.join("/"), { cause }); }
  }
  await Bun.sleep(300);
  for (const [room, expected] of expectedTotals) {
    assert.deepEqual(await wait("stable usage readback", () => totals(room)), expected);
  }
  if (fault) throw fault;
  assert.equal(posts, 9);
  assert.equal(phases.size, 9);
  assert.equal(readdirSync(join(state, "sessions")).filter(name => name.endsWith(".jsonl")).length, 3);
  oneNotice(journal(parent), childName, childNotice);
  oneNotice(journal(child), leafName, leafNotice);
  parentPeer.close();
  assert.equal((await request(door, { op: "shutdown" })).shutdown, true);
  await wait("manager and workers reaped", () => manager!.exitCode !== null &&
    [...workers].every(([pid, stamp]) => proc(pid)?.birth !== stamp) ? true : undefined);
  assert.equal(manager.exitCode, 0);
  complete = true;
  console.log(JSON.stringify({ posts, defaultDepth: 2, notices: [1, 1], own, inclusive: [144, 108, 37], cleanup: "reaped" }));
} finally {
  for (const conn of links) conn.destroy();
  if (held) { try { held.close(); } catch {} }
  if (manager && managerBirth) {
    const doorProcess = manager, birth = managerBirth;
    const alive = () => doorProcess.exitCode === null && !doorProcess.signalCode && proc(doorProcess.pid)?.birth === birth;
    if (alive()) {
      try { await request(door, { op: "shutdown" }, false); } catch {}
      await wait("owned manager shutdown", () => alive() ? undefined : true, 3500, false).catch(() => {});
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!alive()) break;
        doorProcess.kill(signal);
        await wait("owned manager termination", () => alive() ? undefined : true, 1500, false).catch(() => {});
      }
    }
  }
  server?.stop(true);
  if (complete) rmSync(root, { recursive: true, force: true });
  else console.error("failed fixture retained in its disposable container: " + root);
}
