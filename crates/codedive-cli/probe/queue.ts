// Linux Step 7 fixture for admission, FIFO execution, context and running cancellation.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , binary, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && binary && isAbsolute(binary) && (!option || option === "--extended") &&
  !extra.length, "usage: bun queue.ts /absolute/client [--extended]");
const extended = option === "--extended";
const root = realpathSync(mkdtempSync("/tmp/cd-queue-")), home = join(root, "home"), project = join(root, "project");
const env = { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C" };
const model = "test-model", encoder = new TextEncoder();
const faults: unknown[] = [];
const sockets = new Set<ReturnType<typeof createConnection>>();
const admitted = new Set<number>();
let posted = 0, longContexts = 0, sessionId = "";

async function bounded<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function until<T>(label: string, ready: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const result = ready();
    if (result !== undefined) return result;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(3);
  }
}

type Frame = { type: string; seq?: number; turn?: number; text?: string; prompt?: string;
  message?: string; state?: string; queued?: number; saved?: boolean; error?: string | null };

async function connect(path: string) {
  const socket = createConnection({ path }), decoder = new TextDecoder("utf-8", { fatal: true });
  const events: Frame[] = [], replies: Frame[] = [];
  let first: Frame | undefined, suffix = "", seq = -1;
  sockets.add(socket);
  socket.on("data", (bytes: Uint8Array) => {
    try {
      const lines = (suffix + decoder.decode(bytes, { stream: true })).split("\n");
      suffix = lines.pop()!;
      assert(suffix.length < 65536, "oversized queue fixture frame");
      for (const line of lines) {
        const frame: Frame = JSON.parse(line);
        assert(frame && typeof frame.type === "string");
        if (!first) { assert.equal(frame.type, "snapshot"); first = frame; }
        if (frame.type === "snapshot") {
          assert(Number.isSafeInteger(frame.seq) && frame.seq! >= Math.max(0, seq));
          seq = frame.seq!;
        } else if (frame.seq === undefined) replies.push(frame);
        else {
          assert(Number.isSafeInteger(frame.seq) && frame.seq > seq);
          seq = frame.seq;
          events.push(frame);
        }
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  socket.on("error", error => faults.push(error));
  socket.on("close", () => sockets.delete(socket));
  const snapshot = await until("initial session snapshot", () => first, 2500);
  return { socket, events, replies, snapshot, send: (frame: object) => socket.write(JSON.stringify(frame) + "\n") };
}
type Peer = Awaited<ReturnType<typeof connect>>;
const replyAt = (peer: Peer, index: number) => until("private command reply", () => peer.replies[index]);

function admittedId(frame: Frame, type: "accepted" | "queued") {
  assert.equal(frame.type, type, "unexpected admission disposition");
  const id = frame.turn;
  assert(Number.isSafeInteger(id) && id! > 0 && !admitted.has(id!), "turn identity reused");
  admitted.add(id!);
  return id!;
}

async function done(observer: Peer, id: number, error: string | null = null) {
  const frame = await until("durable turn " + id, () => observer.events.find(row => row.type === "done" && row.turn === id));
  assert(frame.saved === true && frame.error === error, "unexpected durable completion for turn " + id);
}

async function submit(peer: Peer, prompt: string) {
  const index = peer.replies.length;
  peer.send({ type: "prompt", text: prompt });
  return admittedId(await replyAt(peer, index), "accepted");
}

type Message = { role: string; content?: unknown; stopReason?: string };
type TextRow = { role: string; text: string };
const user = (text: string): TextRow => ({ role: "user", text });
const assistant = (text: string): TextRow => ({ role: "assistant", text });
function readable(rows: Message[]): TextRow[] {
  return rows.filter(row => row.role === "user" || row.role === "assistant").map(row => ({
    role: row.role, text: typeof row.content === "string" ? row.content : Array.isArray(row.content) ?
      row.content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "",
  }));
}
function journal() {
  assert(sessionId, "session identity is not available");
  const path = join(home, "sessions", sessionId + ".jsonl");
  if (!existsSync(path)) return;
  const raw = readFileSync(path, "utf8");
  if (!raw.endsWith("\n")) return;
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.id === sessionId && header.cwd === project);
  const messages: Message[] = rows.filter(row => row.type === "message" &&
    ["user", "assistant"].includes(row.message?.role)).map(row => row.message);
  return { raw, messages };
}

type Settings = { held?: string; omitResult?: boolean; checkContext?: false };
const expected: TextRow[] = [];
const plans: ReturnType<typeof plan>[] = [];
function plan(prompt: string, answer: string, settings: Settings = {}) {
  const previous = settings.checkContext === false ? undefined : expected.slice();
  if (!settings.omitResult) expected.push(user(prompt), assistant((settings.held ?? "") + answer));
  const gate = settings.held === undefined ? undefined : Promise.withResolvers<void>();
  return { prompt, answer, previous, held: settings.held, gate };
}
function schedule(prompt: string, answer: string, settings?: Settings) {
  const item = plan(prompt, answer, settings);
  plans.push(item);
  return item;
}
const head = { id: "fixture-queue", object: "chat.completion.chunk", model };
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const delta = (content: string) => data({ ...head, choices: [{ index: 0, delta: { content }, finish_reason: null }] });
function respond(item: ReturnType<typeof plan>) {
  let index = 0, closed = false;
  const frames = [
    ...(item.held === undefined ? [] : [delta(item.held)]),
    delta(item.answer), data({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    data({ ...head, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }),
    "data: [DONE]\n\n",
  ];
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index === 1 && item.gate) await item.gate.promise;
      if (closed) return;
      if (index === frames.length) controller.close();
      else controller.enqueue(encoder.encode(frames[index++]));
    },
    cancel() { closed = true; },
  }), { headers: { "content-type": "text/event-stream" } });
}

function launch(port: number) {
  return Bun.spawn([binary, "session", "serve", "--offline", "--base-url", "http://127.0.0.1:" + port + "/v1",
    "--model", model, "--message-timeout-ms", "200"], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}
async function ready(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "session exited before readiness");
      buffer += decoder.decode(value, { stream: true });
      const end = buffer.indexOf("\n");
      if (end >= 0) return JSON.parse(buffer.slice(0, end));
      assert(buffer.length < 4096, "oversized session ready record");
    }
  } finally { reader.releaseLock(); }
}

let server: ReturnType<typeof Bun.serve> | undefined, child: ReturnType<typeof launch> | undefined;
const target = extended ? 40 : 3, warmup = extended ? 50 : 0;
let maxGap = 0, inWindow = 0, pairs = 0;
try {
  for (const dir of [home, project]) mkdirSync(dir, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    const item = plans[posted++];
    try {
      assert(item && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), actual = readable(body.messages);
      assert(body.model === model && body.stream === true);
      assert.deepEqual(actual.at(-1), user(item.prompt));
      if (item.previous) {
        if (item.previous.length > 256) longContexts++;
        assert.deepEqual(actual, [...item.previous, user(item.prompt)], "provider prompt order or context");
        if (item.previous.length) {
          const prior = journal();
          assert(prior, "prior context was not durable before the next POST");
          assert.deepEqual(readable(prior.messages).slice(0, item.previous.length), item.previous, "prior journal order");
        }
      }
      return respond(item);
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  child = launch(server.port);
  const { socket, id, pid } = await bounded(ready(child.stdout), 5000, "session startup");
  assert(typeof socket === "string" && socket.length && typeof id === "string" &&
    /^[a-zA-Z0-9_-]{1,96}$/.test(id) && pid === child.pid);
  sessionId = id;
  const left = await connect(socket), right = await connect(socket), observer = await connect(socket);

  for (let i = 0; i < warmup; i++) {
    const item = schedule("history fixture " + i, "warmup answer " + i);
    await done(observer, await submit(left, item.prompt));
  }
  const pairStart = observer.events.length, pairTurns: number[] = [];
  // Keep every result. A delayed scheduler may require extra pairs to
  // observe forty actual send gaps inside the three millisecond window.
  for (let i = 0; i < target || (extended && inWindow < target && i < target + 12); i++) {
    pairs++;
    const prompt = "Equal prompt Ω " + i;
    const first = schedule(prompt, "first answer " + i, { held: "first prefix " });
    schedule(prompt, "second answer " + i);
    const [lead, follow] = i % 2 === 0 ? [left, right] : [right, left];
    const leadIndex = lead.replies.length, followIndex = follow.replies.length, heard = follow.events.length;
    const contacts = posted, gap = i % 3;
    follow.socket.pause();
    try {
      const sent = performance.now();
      lead.send({ type: "prompt", text: prompt });
      // Keep the two writes adjacent. Yielding here lets the fixture's own
      // provider parse the entire history before the second write. The
      // session serving both sockets runs in a separate process.
      if (gap) Bun.sleepSync(gap);
      assert.equal(follow.events.length, heard, "second writer saw the first turn before sending");
      follow.send({ type: "prompt", text: prompt });
      const actual = performance.now() - sent;
      if (actual <= 3) inWindow++;
      maxGap = Math.max(maxGap, actual);
    } finally { follow.socket.resume(); }
    const replies = await Promise.all([replyAt(lead, leadIndex), replyAt(follow, followIndex)]);
    const accepted = replies.find(row => row.type === "accepted"), waiting = replies.find(row => row.type === "queued");
    assert(accepted && waiting, "both equal prompts must receive separate turns");
    const ids = [admittedId(accepted, "accepted"), admittedId(waiting, "queued")];
    assert(ids[0] < ids[1]);
    pairTurns.push(...ids);
    await until("first equal prompt reached provider", () => posted > contacts ? true : undefined);
    assert.equal(posted, contacts + 1, "second equal prompt started before the first finished");
    first.gate!.resolve();
    for (const turned of ids) await done(observer, turned);
  }
  assert.deepEqual(observer.events.slice(pairStart).filter(row => row.type === "start").map(row => row.turn), pairTurns);
  assert.equal(posted, warmup + pairs * 2);
  assert.equal(pairTurns.length, pairs * 2);
  if (extended) assert(inWindow >= target,
    `only ${inWindow}/${pairs} measured pairs within 3 ms, maximum ${maxGap.toFixed(2)} ms`);
  if (extended) assert(longContexts > 0, "exercise histories longer than 256 messages");
  assert.deepEqual(readable(journal()!.messages), expected);

  const full = schedule("Hold while queue fills", "release complete", { held: "running prefix Ω " });
  const headId = await submit(left, full.prompt), repliesStart = right.replies.length;
  await until("held turn emitted a delta", () => observer.events.find(row => row.type === "delta" && row.turn === headId));
  const contacts = posted, startIndex = observer.events.length, fifo: number[] = [];
  for (let i = 0; i < 40; i++) {
    const prompt = "Queue fixture " + i;
    if (i < 32) schedule(prompt, "queued answer " + i);
    right.send({ type: "prompt", text: prompt });
  }
  for (let i = 0; i < 40; i++) {
    const reply = await replyAt(right, repliesStart + i);
    if (i < 32) fifo.push(admittedId(reply, "queued"));
    else assert(reply.type === "error" && /queue/i.test(reply.message ?? "") &&
      /full|limit|capacity/i.test(reply.message ?? "") && reply.turn === undefined, "overflow lacked a queue reason");
  }
  const peek = await connect(socket);
  assert(peek.snapshot.state === "running" && peek.snapshot.turn === headId && peek.snapshot.queued === 32);
  peek.socket.destroy();
  assert.equal(posted, contacts, "queued or refused work contacted the provider before release");
  full.gate!.resolve();
  await done(observer, headId);
  for (const turned of fifo) await done(observer, turned);
  assert.deepEqual(observer.events.slice(startIndex).filter(row => row.type === "start").map(row => row.turn), fifo);
  assert.equal(posted, contacts + 32);
  assert.deepEqual(readable(journal()!.messages), expected);

  const cancelled = schedule("Cancel a held turn", "late answer must never be saved", { held: "cancelled prefix 文", omitResult: true });
  const cancelId = await submit(left, cancelled.prompt);
  await until("cancellable turn emitted its prefix", () => observer.events.filter(row =>
    row.type === "delta" && row.turn === cancelId).map(row => row.text).join("") === cancelled.held ? true : undefined);
  const cancelReply = right.replies.length;
  right.send({ type: "cancel", turn: cancelId });
  const acknowledgement = await replyAt(right, cancelReply);
  assert(acknowledgement.type === "cancelling" && acknowledgement.turn === cancelId);
  await done(observer, cancelId, "cancelled");
  const afterCancel = journal()!.messages;
  assert.deepEqual(readable(afterCancel.slice(0, expected.length)), expected, "cancellation rewrote settled context");
  assert.equal(afterCancel.length, expected.length + 2);
  assert.deepEqual(readable(afterCancel.slice(-2))[0], user(cancelled.prompt));
  assert(afterCancel.at(-1)?.role === "assistant" && afterCancel.at(-1)?.stopReason === "aborted");
  assert.deepEqual(readable(afterCancel.slice(-1)), [assistant(cancelled.held!)]);
  expected.push(user(cancelled.prompt), assistant(cancelled.held!));
  const next = schedule("Continue after cancel", "next answer", { omitResult: true });
  await done(observer, await submit(left, next.prompt));
  const saved = journal()!;
  assert.deepEqual(readable(saved.messages), [...readable(afterCancel), user(next.prompt), assistant(next.answer)]);
  assert(!saved.raw.includes(cancelled.answer));

  cancelled.gate!.resolve();
  left.send({ type: "shutdown" });
  assert.equal(await bounded(child.exited, 4000, "normal shutdown"), 0);
  assert(!child.signalCode);
  if (faults.length) throw faults[0];
  assert.equal(journal()!.raw, saved.raw, "late cancelled bytes changed the journal");
  assert.equal(posted, plans.length);
  assert.deepEqual(observer.events.filter(row => row.type === "done").map(row => row.turn), [...admitted]);
  console.log(JSON.stringify({ equal_pairs: pairs, within_3ms: inWindow, paired_posts: pairTurns.length, queued: fifo.length,
    refused: 40 - fifo.length, cancelled: 1, full_over_256: longContexts, max_send_gap_ms: +maxGap.toFixed(2) }));
} finally {
  for (const item of plans) item.gate?.resolve();
  for (const socket of sockets) socket.destroy();
  let reaped = !child;
  try {
    if (child && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    if (child) { await bounded(child.exited, 2500, "fixture child reaping"); reaped = true; }
  } finally {
    child?.unref();
    try { if (server) await bounded(Promise.resolve(server.stop(true)), 2000, "mock shutdown"); }
    finally { if (reaped) rmSync(root, { recursive: true, force: true }); }
  }
}
