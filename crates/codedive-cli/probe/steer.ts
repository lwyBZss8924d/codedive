// Step 20 private socket fixture with controlled model streams on IPv4 loopback.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun steer.ts /absolute/client");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-steer-"));
const model = "fake", faults: unknown[] = [], bytes = new TextEncoder();

async function bound<T>(task: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function until<T>(label: string, ready: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = ready();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}
async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "session closed before ready");
      pending += decoder.decode(value, { stream: true });
      const end = pending.indexOf("\n");
      if (end >= 0) return JSON.parse(pending.slice(0, end));
      assert(pending.length < 4096, "oversized session readiness");
    }
  } finally { reader.releaseLock(); }
}

type Entry = { turn: number; text: string };
type Lane = "steering" | "followUp";
type Queue = { steering: Entry[]; followUp: Entry[]; parked: boolean };
type Mutation = { type: "replace"; text: string; lane: Lane } | { type: "delete" };
type Frame = { type: string; seq?: number; turn?: number; text?: string; error?: string | null; saved?: boolean;
  id?: string; pid?: number; data?: Queue | { status: string } };
function connect(path: string) {
  const socket = createConnection({ path }), decoder = new TextDecoder("utf-8", { fatal: true });
  let suffix = "", seq = -1, initial: Frame | undefined;
  const events: Frame[] = [], replies: Frame[] = [];
  socket.on("error", error => faults.push(error));
  socket.on("data", (data: Uint8Array) => {
    try {
      const lines = (suffix + decoder.decode(data, { stream: true })).split("\n");
      suffix = lines.pop()!;
      assert(suffix.length < 65536, "oversized steering fixture frame");
      for (const line of lines) {
        const frame: Frame = JSON.parse(line);
        if (frame.type === "snapshot") {
          assert(Number.isSafeInteger(frame.seq) && frame.seq! >= Math.max(0, seq), "snapshot sequence reversed");
          initial ??= frame;
          seq = frame.seq!;
        } else {
          assert(initial, "first socket frame must be a snapshot");
          if (frame.seq === undefined) replies.push(frame);
          else {
            assert(Number.isSafeInteger(frame.seq) && frame.seq > seq, "broadcast sequence did not increase");
            seq = frame.seq;
            events.push(frame);
          }
        }
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  return { socket, events, replies, initial: () => initial, send: (frame: object) => socket.write(JSON.stringify(frame) + "\n") };
}
type Peer = ReturnType<typeof connect>;
async function command(peer: Peer, frame: object, expected: string) {
  const index = peer.replies.length;
  peer.send(frame);
  const reply = await until(expected + " reply", () => peer.replies[index]);
  assert.equal(reply.type, expected);
  return reply;
}
async function prompt(peer: Peer, text: string, streamingBehavior?: "steer" | "followUp"): Promise<Entry> {
  const wire = streamingBehavior === undefined ? { type: "prompt", text } : { type: "prompt", text, streamingBehavior };
  const reply = await command(peer, wire, streamingBehavior === undefined ? "accepted" : "queued");
  assert(Number.isSafeInteger(reply.turn) && reply.turn! > 0, "invalid prompt turn ID");
  return { turn: reply.turn!, text };
}
async function preview(peer: Peer, steering: Entry[], followUp: Entry[]) {
  const { data } = await command(peer, { type: "get_queue" }, "queue");
  assert(data && "parked" in data && Array.isArray(data.steering) && Array.isArray(data.followUp));
  const project = (rows: Entry[]) => rows.map(({ turn, text }) => ({ turn, text }));
  assert.deepEqual({ steering: project(data.steering), followUp: project(data.followUp), parked: data.parked },
    { steering, followUp, parked: false }, "queue preview disagreed with accepted edits");
}
async function mutate(peer: Peer, lane: Lane, index: number, expectedText: string, mutation: Mutation,
  expected: "applied" | "rejected", turn?: number) {
  const { data } = await command(peer, { type: "mutate_queued_message", lane, index, expectedText, mutation,
    ...(turn === undefined ? {} : { turn }) }, "mutation");
  assert(data && "status" in data && data.status === expected, "unexpected queue mutation outcome");
}

type Role = { role: "user" | "assistant"; content: string };
const user = (content: string): Role => ({ role: "user", content });
const assistant = (content: string): Role => ({ role: "assistant", content });
const partialTool = "fixture-unfinished-tool";
const data = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
const delta = (value: object, finish_reason: string | null = null) =>
  data({ id: "fixture-steer", model, choices: [{ index: 0, delta: value, finish_reason }] });
const terminal = delta({}, "stop") + "data: [DONE]\n\n";

type Mode = "default" | "alternate" | "abort";
function plan(mode: Mode) {
  const ongoing = mode + " held prompt", partial = mode + " visible partial Ω";
  const heldSuffix = " and its normal ending";
  const groups = mode === "default" ? [["default steering edited", "default steer B"], ["default follow A"], ["default follow B"]] :
    mode === "alternate" ? [["alternate steer A"], ["alternate steer B"], ["alternate follow moved", "alternate follow B"]] :
    [["abort steer A", "abort steer B"], ["abort follow A"]];
  const initial = [user(ongoing)], replies = [{ messages: initial, answer: partial + heldSuffix }];
  const history: Role[] = [...initial, assistant(mode === "abort" ? partial : partial + heldSuffix)];
  for (const [i, group] of groups.entries()) {
    const answer = mode + " completed " + (i + 1);
    history.push(...group.map(user));
    replies.push({ messages: history.slice(), answer });
    history.push(assistant(answer));
  }
  return { mode, ongoing, partial, heldSuffix, history, replies, posts: 0, released: false, cancelSent: false,
    gate: Promise.withResolvers<void>() };
}
type Plan = ReturnType<typeof plan>;

function held(run: Plan) {
  const abort = run.mode === "abort", split = Math.floor(run.partial.length / 2);
  const prefix = abort ? delta({ content: run.partial.slice(0, split) }) +
    delta({ tool_calls: [{ index: 0, id: partialTool, type: "function",
      function: { name: "echo", arguments: '{"text":"inert unfinished tool payload"}' } }] }) +
    delta({ content: run.partial.slice(split) }) : delta({ content: run.partial });
  let started = false, closed = false;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) { started = true; controller.enqueue(bytes.encode(prefix)); return; }
      await run.gate.promise;
      if (closed) return;
      if (!abort) controller.enqueue(bytes.encode(delta({ content: run.heldSuffix }) + terminal));
      controller.close();
    },
    cancel() { closed = true; },
  }), { headers: { "content-type": "text/event-stream" } });
}
function text(content: unknown) {
  return typeof content === "string" ? content : Array.isArray(content) ?
    content.filter(part => part?.type === "text").map(part => part.text).join("") : "";
}
function checkJournal(home: string, id: string, run: Plan) {
  const raw = readFileSync(join(home, "sessions", id + ".jsonl"), "utf8");
  assert(raw.endsWith("\n"), "journal contains a partial final record");
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.id === id);
  const messages = rows.filter(row => row.type === "message").map(row => row.message);
  assert.deepEqual(messages.map(row => ({ role: row.role, content: text(row.content) })), run.history,
    "journal changed individual user rows or assistant replay");
  const aborted = messages.filter(row => row.stopReason === "aborted");
  assert.equal(aborted.length, run.mode === "abort" ? 1 : 0);
  if (run.mode === "abort") assert(aborted[0].role === "assistant" && text(aborted[0].content) === run.partial);
}

async function defaultQueue(peer: Peer) {
  const f1 = await prompt(peer, "default follow A", "followUp");
  const first = await prompt(peer, "default steer old", "steer");
  const drop = await prompt(peer, "default follow delete", "followUp");
  const second = await prompt(peer, "default steer B", "steer");
  const f2 = await prompt(peer, "default follow B", "followUp");
  await preview(peer, [first, second], [f1, drop, f2]);
  const edited = { ...first, text: "default steering edited" };
  const replacement = { type: "replace", text: edited.text, lane: "steering" } as const;
  await mutate(peer, "steering", 0, first.text, replacement, "applied", first.turn);
  await mutate(peer, "steering", 0, first.text, replacement, "rejected", first.turn);
  await mutate(peer, "steering", 0, edited.text, { type: "delete" }, "rejected", second.turn);
  await mutate(peer, "followUp", 1, drop.text, { type: "delete" }, "applied");
  await preview(peer, [edited, second], [f1, f2]);
}
async function alternateQueue(peer: Peer) {
  const original = await prompt(peer, "alternate move old", "steer");
  const moved = { ...original, text: "alternate follow moved" };
  await mutate(peer, "steering", 0, original.text, { type: "replace", lane: "followUp", text: moved.text }, "applied", original.turn);
  const first = await prompt(peer, "alternate steer A", "steer");
  const other = await prompt(peer, "alternate follow B", "followUp");
  const second = await prompt(peer, "alternate steer B", "steer");
  await preview(peer, [first, second], [moved, other]);
}
async function abortQueue(peer: Peer) {
  const follow = await prompt(peer, "abort follow A", "followUp");
  const first = await prompt(peer, "abort steer A", "steer");
  const second = await prompt(peer, "abort steer B", "steer");
  await preview(peer, [first, second], [follow]);
}

function launch(home: string, port: number) {
  return Bun.spawn([binary, "session", "serve", "--offline", "--base-url", "http://127.0.0.1:" + port + "/v1", "--model", model],
    { cwd: home, env: { HOME: home, CODEDIVE_HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin", PI_OFFLINE: "1", LC_ALL: "C" },
      stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}
async function scenario(run: Plan, port: number) {
  const home = join(root, run.mode);
  mkdirSync(home, { mode: 0o700 });
  // abort_and_send_queued groups the visible steering prefix once,
  // even if ordinary steering would send only one prompt per request.
  const settings = run.mode === "alternate" ? { steeringMode: "one-at-a-time", followUpMode: "all" }
    : run.mode === "abort" ? { steeringMode: "oneAtATime" } : {};
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
  const host = launch(home, port);
  let peer: Peer | undefined;
  try {
    const ready = await bound(firstLine(host.stdout), "session ready record");
    assert(ready.pid === host.pid && typeof ready.socket === "string" && ready.socket.length &&
      typeof ready.id === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(ready.id));
    peer = connect(ready.socket);
    const initial = await until("initial snapshot", peer.initial);
    assert(initial.id === ready.id && initial.pid === ready.pid);
    const current = await prompt(peer, run.ongoing);
    const visible = (id: number) => peer!.events.filter(row => row.type === "delta" && row.turn === id).map(row => row.text).join("");
    await until("held answer is actually visible", () => visible(current.turn) === run.partial ? true : undefined);
    if (run.mode === "default") await defaultQueue(peer);
    else if (run.mode === "alternate") await alternateQueue(peer);
    else await abortQueue(peer);
    assert(run.posts === 1 && !peer.events.some(event => event.type === "done" && event.turn === current.turn),
      "queue activity changed the held provider turn");
    if (run.mode === "abort") {
      run.cancelSent = true;
      const reply = await command(peer, { type: "abort_and_send_queued" }, "cancelling");
      if (reply.turn !== undefined) assert.equal(reply.turn, current.turn);
    } else { run.released = true; run.gate.resolve(); }

    const initialDone = await until("held turn settled", () =>
      peer!.events.find(row => row.type === "done" && row.turn === current.turn));
    assert.equal(initialDone.saved, true);
    if (run.mode !== "abort") assert.equal(initialDone.error, null);
    const final = await until("final queued reply saved", () => peer!.events.find(row => row.type === "done" &&
      row.turn !== undefined && visible(row.turn) === run.replies.at(-1)!.answer));
    assert(final.saved === true && final.error === null && final.seq! > initialDone.seq!, "queued turn settled before the held turn");
    await preview(peer, [], []);
    assert.equal(run.posts, run.replies.length, "extra or missing provider POST");
    assert(!peer.events.some(row => row.type === "toolResult"), "an unfinished tool call ran");
    checkJournal(home, ready.id, run);
    peer.send({ type: "shutdown" });
    assert.equal(await bound(host.exited, "session shutdown"), 0);
    assert(!host.signalCode);
    return { mode: run.mode, posts: run.posts, user_rows: run.history.filter(row => row.role === "user").length };
  } finally {
    run.gate.resolve();
    peer?.socket.destroy();
    if (host.exitCode === null && !host.signalCode) host.kill("SIGKILL");
    try { await bound(host.exited, "owned session reaping", 2500); } finally { host.unref(); }
  }
}

let mock: ReturnType<typeof Bun.serve> | undefined, active: Plan | undefined, complete = false;
try {
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(active && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const run = active, index = run.posts++, step = run.replies[index], body = await request.json();
      assert(step && body.model === model && body.stream === true && body.messages[0]?.role === "system");
      assert.deepEqual(body.messages.slice(1), step.messages, "queue dropped, merged, duplicated or reordered a provider message");
      if (index === 0) return held(run);
      assert(run.mode === "abort" ? run.cancelSent && !run.released : run.released, "queued provider request started too early");
      return new Response(delta({ content: step.answer }) + terminal, { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  const results = [];
  for (const mode of ["default", "alternate", "abort"] as const) {
    active = plan(mode);
    results.push(await scenario(active, mock.port));
  }
  if (faults.length) throw faults[0];
  complete = true;
  console.log(JSON.stringify(results));
} finally {
  active?.gate.resolve();
  try { if (mock) await bound(Promise.resolve(mock.stop(true)), "mock closeout", 2000); }
  finally { if (complete) rmSync(root, { recursive: true, force: true }); }
}
