// Run directly: bun child-queued.ts /abs/codedive in disposable Linux --init --network=none.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const [arg, ...extra] = Bun.argv.slice(2);
const cancelFirst = extra.length === 1 && extra[0] === "--cancel-first";
assert(arg && isAbsolute(arg) && (!extra.length || cancelFirst), "usage: bun child-queued.ts /abs/codedive [--cancel-first]");
assert(process.platform === "linux" && process.arch === "x64" && process.pid === 2 && process.ppid === 1 &&
  /^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "disposable Linux PID namespace required");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);

process.umask(0o077);
const bin = realpathSync(arg), root = realpathSync(mkdtempSync("/tmp/cd33q-"));
const state = join(root, "s"), project = join(root, "p"), door = join(state, "door.sock"), model = "child-queue-fixture";
const name = "queued-child", parentAsk = "Start the child fixture.", childAsk = "Produce the original finding.",
  followAsk = "Do the separate later task.", originalHead = "Original child finding.",
  originalTail = "\nOriginal last line.", laterHead = "Later work held.", laterTail = "\nLater answer.",
  admitted = "Child admitted.", acknowledgement = "Original result received.";
const original = originalHead + originalTail, initialTokens = cancelFirst ? 0 : 23;
const notice = "Child " + name + (cancelFirst ? " (Crashed)\nchild 1 crashed (exit 1)" : " (Done)\n" + original);
const call = { id: "fixture-spawn", type: "function",
  function: { name: "spawn", arguments: JSON.stringify({ name, prompt: childAsk }) } };

type Room = { activeSessionId: string; socket: string; pid: number };
type Frame = Partial<Room> & { type?: string; seq?: number; turn?: number; state?: string;
  message?: string; id?: string; prompt?: string; error?: unknown; saved?: boolean;
  queued?: boolean; sessions?: Room[]; command?: string; body?: string; shutdown?: boolean };
type Msg = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown;
  stopReason?: string; usageKnown?: boolean; usage?: { totalTokens: number } };
const sockets = new Set<ReturnType<typeof createConnection>>();
const pending = new Map<string, ReadableStreamDefaultController<Uint8Array>>(), released = new Set<string>();
const phases = new Set<string>(), workers = new Map<number, string>(), encoder = new TextEncoder();
const deadline = performance.now() + 45_000;
let fault: unknown, posts = 0, manager: Bun.Subprocess | undefined, managerBirth: string | undefined;

function birth(pid: number) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8"), end = stat.lastIndexOf(") ");
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    assert(end > 0 && stat.startsWith(pid + " (") && /^\d+$/.test(fields[19]));
    return { parent: Number(fields[1]), stamp: fields[19], state: fields[0] };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
async function wait<T>(label: string, probe: () => T | undefined | Promise<T | undefined>, ms = 7000, observe = true): Promise<T> {
  const end = Math.min(performance.now() + ms, observe ? deadline : Infinity);
  for (;;) {
    if (observe && fault) throw fault;
    const value = await probe();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out, provider phases: " + [...phases].join(", "));
    await Bun.sleep(20);
  }
}
function connect(path: string) {
  const socket = createConnection({ path }), rows: Frame[] = [], decoder = new TextDecoder("utf-8", { fatal: true });
  let tail = "", error: unknown, ended = false;
  sockets.add(socket);
  socket.once("close", () => { ended = true; sockets.delete(socket); });
  socket.on("error", reason => { error = reason; });
  socket.on("data", (bytes: Uint8Array) => {
    try {
      const lines = (tail + decoder.decode(bytes, { stream: true })).split("\n");
      tail = lines.pop()!;
      assert(tail.length <= 512 * 1024 && rows.length + lines.length <= 512);
      for (const line of lines) rows.push(JSON.parse(line));
    } catch (reason) { error = reason; socket.destroy(); }
  });
  return {
    close: () => socket.destroy(),
    send: (object: object) => socket.write(JSON.stringify(object) + "\n"),
    seen(match: (frame: Frame) => boolean) {
      if (error) throw error;
      const row = rows.find(match);
      assert(row || !ended, "fixture socket closed before reply");
      return row;
    },
  };
}
async function request(path: string, wire: object, observe = true) {
  const peer = connect(path);
  try {
    peer.send(wire);
    return await wait("private response", () => peer.seen(row =>
      path === door || row.seq === undefined && (row.type === "info" || row.type === "error")), 3500, observe);
  } finally { peer.close(); }
}
function owned(room: Room) {
  assert(manager && /^[a-z0-9-]{5,96}$/.test(room.activeSessionId) && Number.isSafeInteger(room.pid) && room.pid > 2 &&
    dirname(room.socket) === state && /^chat-[0-9a-f]{64}\.sock$/.test(basename(room.socket)) && lstatSync(room.socket).isSocket());
  const process = birth(room.pid);
  assert(process && process.parent === manager.pid && !/[ZXx]/.test(process.state));
  workers.set(room.pid, process.stamp);
  return room;
}
const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
function journal(room: Room): Msg[] {
  const bytes = readFileSync(join(state, "sessions", room.activeSessionId + ".jsonl"));
  assert(bytes.length <= 256 * 1024);
  if (bytes.at(-1) !== 10) return [];
  const rows = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd().split("\n").map(line => JSON.parse(line));
  assert(rows[0]?.type === "session" && rows[0].version === 3 && rows[0].id === room.activeSessionId && rows[0].cwd === project);
  return rows.filter(row => row.type === "message").map(row => row.message);
}
const saved = (room: Room, answer: string) => journal(room).filter(row =>
  row.role === "assistant" && row.stopReason === "stop" && text(row.content) === answer).length === 1;
function oneNotice(rows: Msg[]) {
  assert.deepEqual(rows.filter(row => row.role === "user" && text(row.content).startsWith("Child " + name + " "))
    .map(row => text(row.content)), [notice]);
}

const sse = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
const chunk = (delta: object) => sse({ model, choices: [{ index: 0, delta, finish_reason: null }] });
const finish = (tokens: number, reason = "stop") => sse({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }) +
  sse({ choices: [], usage: { prompt_tokens: tokens - 1, completion_tokens: 1, total_tokens: tokens } }) + "data: [DONE]\n\n";
const headers = { "content-type": "text/event-stream" };
const answer = (content: string, tokens: number) => new Response(chunk({ content }) + finish(tokens), { headers });
function hold(key: string, head: string) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { pending.set(key, controller); controller.enqueue(encoder.encode(chunk({ content: head }))); },
    cancel() { pending.delete(key); },
  }), { headers });
}
function release(key: string, tail: string, tokens: number) {
  const controller = pending.get(key);
  assert(controller && !released.has(key), "missing held " + key + " response");
  released.add(key);
  pending.delete(key);
  controller.enqueue(encoder.encode(chunk({ content: tail }) + finish(tokens)));
  controller.close();
}
function phase(key: string) {
  assert(!phases.has(key), "duplicate provider request: " + key);
  phases.add(key);
}
function reply(rows: Msg[], tools: string[]) {
  assert(!tools.includes("python_repl"), "fixture uses direct spawn");
  const last = rows.at(-1);
  assert(last);
  if (last.role === "tool") {
    phase("admitted");
    assert.equal(last.tool_call_id, call.id);
    assert.deepEqual(rows.at(-2)?.tool_calls, [call]);
    const receipt = JSON.parse(text(last.content));
    assert(receipt.name === name && typeof receipt.rlm_child_id === "string" && !("error" in receipt));
    return answer(admitted, 11);
  }
  assert.equal(last.role, "user");
  switch (text(last.content)) {
    case parentAsk:
      phase("parent spawn");
      assert(tools.includes("spawn"));
      return new Response(chunk({ tool_calls: [{ index: 0, ...call }] }) + finish(7, "tool_calls"), { headers });
    case childAsk:
      phase("child original");
      assert(phases.has("admitted"));
      return hold("original", originalHead);
    case followAsk:
      phase("child later");
      assert.equal(released.has("original"), !cancelFirst);
      assert.equal(rows.filter(row => row.role === "assistant" && text(row.content) === original).length, cancelFirst ? 0 : 1);
      return hold("later", laterHead);
    case notice:
      phase("parent notice");
      assert(released.has("original") === !cancelFirst && !released.has("later"), "original notice waited for the later turn");
      oneNotice(rows);
      return answer(acknowledgement, 13);
    default: throw new Error("unexpected fixture provider prompt");
  }
}
async function context(room: Room, expected: number) {
  let observed: number[] | undefined;
  try {
    await wait("parent child-usage checkpoint", async () => {
      const row = await request(room.socket, { type: "info", command: "context", argument: "all" });
      if (row.type === "error" && row.message?.includes("session pool already owned")) return;
      assert(row.type === "info" && row.command === "context" && typeof row.body === "string", row.message);
      const labels = ["Total tokens", "Child tokens reported", "Child tasks", "Child tasks pending",
        "Child tasks with incomplete usage"];
      observed = labels.map(label => Number(row.body!.match(new RegExp("^" + label + "  (\\d+)$", "m"))?.[1]));
      return observed.every((value, index) => value === [31, expected, 1, 0, Number(cancelFirst)][index]) ? true : undefined;
    });
  } catch (cause) { throw new Error("expected child tokens " + expected + ", observed " + observed?.join("/"), { cause }); }
}
function usage(room: Room, expected: number[]) {
  const rows = journal(room).filter(row => row.role === "assistant");
  assert(rows.every(row => row.usageKnown === true));
  assert.deepEqual(rows.map(row => row.usage?.totalTokens), expected);
}

let server: ReturnType<typeof Bun.serve> | undefined, complete = false;
try {
  for (const dir of [state, project]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ tools: { allowSubagents: true } }), { flag: "wx", mode: 0o600 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 25, maxRequestBodySize: 1024 * 1024,
    async fetch(req) {
      try {
        assert(++posts <= 5 && req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions" &&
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
  const started = birth(manager.pid);
  assert(started?.parent === process.pid);
  managerBirth = started.stamp;
  await wait("private Door listener", () => lstatSync(door, { throwIfNoEntry: false })?.isSocket() ? true : undefined);
  const parent = owned(await request(door, { op: "open", cwd: project }) as Room), p = connect(parent.socket);
  const rootSnapshot = await wait("parent snapshot", () => p.seen(row => row.type === "snapshot"));
  assert(rootSnapshot.id === parent.activeSessionId && rootSnapshot.state === "idle");
  p.send({ type: "prompt", text: parentAsk });
  const accepted = await wait("parent admission", () => p.seen(row => row.type === "error" ||
    row.type === "accepted" && row.seq === undefined));
  assert(accepted.type === "accepted" && Number.isSafeInteger(accepted.turn), accepted.message);
  await wait("child original response held", () => pending.has("original") && saved(parent, admitted) ? true : undefined);

  const list = await request(door, { op: "list" });
  assert(list.pid === manager.pid && list.sessions?.length === 2);
  const child = owned(list.sessions.find(room => room.activeSessionId !== parent.activeSessionId)!);
  const c = connect(child.socket);
  const snapshot = await wait("child active snapshot", () => c.seen(row => row.type === "snapshot"));
  assert(snapshot.id === child.activeSessionId && snapshot.pid === child.pid && snapshot.state === "running" &&
    snapshot.prompt === childAsk && Number.isSafeInteger(snapshot.turn));
  c.send({ type: "prompt", text: followAsk, streamingBehavior: "followUp" });
  const queued = await wait("durable child queue", () => c.seen(row => row.type === "error" ||
    row.type === "queued" && row.seq === undefined));
  assert(queued.type === "queued" && queued.queued === true && queued.turn! > snapshot.turn!, queued.message);

  if (cancelFirst) c.send({ type: "cancel", turn: snapshot.turn });
  else release("original", originalTail, 23);
  const done = await wait("original child turn committed", () => c.seen(row => row.type === "done" && row.turn === snapshot.turn));
  assert.equal(done.saved, true);
  if (cancelFirst) {
    assert.equal(done.error, "cancelled");
    const failed = journal(child).filter(row => row.role === "assistant");
    assert(failed.length === 1 && failed[0].stopReason === "aborted" && failed[0].usageKnown === false);
  } else assert(done.error === null && saved(child, original));
  await wait("later child response held", () => pending.has("later") ? true : undefined);
  await wait("parent received original while child's later turn is held", () => saved(parent, acknowledgement) ? true : undefined);
  oneNotice(journal(parent));
  if (!cancelFirst) usage(child, [23]);
  await context(parent, initialTokens);
  assert(pending.has("later") && !released.has("later") && posts === 5);

  release("later", laterTail, 31);
  await wait("child's later answer committed", () => saved(child, laterHead + laterTail) ? true : undefined);
  if (cancelFirst) {
    const turns = journal(child).filter(row => row.role === "assistant");
    assert(turns.length === 2 && turns[0].stopReason === "aborted" && turns[0].usageKnown === false &&
      turns[1].usageKnown === true && turns[1].usage?.totalTokens === 31);
  } else usage(child, [23, 31]);
  usage(parent, [7, 11, 13]);
  await context(parent, initialTokens + 31);
  await Bun.sleep(250);
  await context(parent, initialTokens + 31);
  oneNotice(journal(parent));
  assert.equal(posts, 5);
  assert.equal(phases.size, 5);
  p.close();
  c.close();

  assert.equal((await request(door, { op: "shutdown" })).shutdown, true);
  await wait("manager and workers reaped", () => manager!.exitCode !== null &&
    [...workers].every(([pid, stamp]) => birth(pid)?.stamp !== stamp) ? true : undefined);
  assert.equal(manager.exitCode, 0);
  complete = true;
  console.log(JSON.stringify({ posts, notices: 1, cancelFirst, incomplete: Number(cancelFirst),
    childTokensWhileHeld: initialTokens, childTokensAfterFollowup: initialTokens + 31, parentTokens: 31 }));
} finally {
  for (const socket of sockets) socket.destroy();
  server?.stop(true);
  if (manager && managerBirth) {
    const child = manager, stamp = managerBirth;
    const alive = () => child.exitCode === null && !child.signalCode && birth(child.pid)?.stamp === stamp;
    if (alive()) {
      try { await request(door, { op: "shutdown" }, false); } catch {}
      await wait("owned manager shutdown", () => alive() ? undefined : true, 2500, false).catch(() => {});
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!alive()) break;
        child.kill(signal);
        await wait("owned manager termination", () => alive() ? undefined : true, 1250, false).catch(() => {});
      }
    }
  }
  if (complete) rmSync(root, { recursive: true, force: true });
  else console.error("failed fixture retained in its disposable container: " + root);
}
