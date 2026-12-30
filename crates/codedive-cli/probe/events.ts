// Standalone Step 7 Linux fixture. Only a disposable Unix socket and an IPv4 loopback mock.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const [, , supplied, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && (!option || option === "--extended") && !extra.length,
  "usage: bun events.ts /path/to/codedive [--extended]");
const binary = resolve(supplied), extended = option === "--extended";
const root = realpathSync(mkdtempSync("/tmp/cd-ev-"));
const home = join(root, "h".repeat(150 - root.length - 1)), project = join(root, "project");
const env = { HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, CODEDIVE_STATE_DIR: home + "/", PATH: "/usr/bin:/bin", LC_ALL: "C" };
const model = "test-model", encoder = new TextEncoder();
const children = new Set<ReturnType<typeof launch>>();
const peers = new Set<Peer>();
const faults: unknown[] = [];

async function bound<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function until<T>(label: string, check: () => T | undefined | false, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = check();
    if (value !== undefined && value !== false) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(4);
  }
}

function launch(args: string[]) {
  const child = Bun.spawn(args, { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  children.add(child);
  return child;
}

async function reap(child: ReturnType<typeof launch>, kill = false) {
  if (kill && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  const code = await bound(child.exited, 3000, "owned child exit");
  children.delete(child);
  return code;
}

async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "owned child closed before its first line");
      buffer += decoder.decode(value, { stream: true });
      const end = buffer.indexOf("\n");
      if (end >= 0) return buffer.slice(0, end);
      assert(buffer.length < 4096, "owned child record too long");
    }
  } finally { reader.releaseLock(); }
}

type Frame = { type: string; seq?: number; text?: string; message?: string; turn?: number;
  state?: string; completedSeq?: number; lastError?: string | null; saved?: boolean; error?: string | null };
class Peer {
  readonly socket: ReturnType<typeof createConnection>;
  readonly events: Frame[] = [];
  readonly replies: Frame[] = [];
  first?: Frame;
  error?: unknown;
  closedAt?: number;
  seq = -1;
  done = -1;
  resets = 0;
  text = "";

  constructor(path: string) {
    this.socket = createConnection({ path });
    peers.add(this);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let suffix = "";
    this.socket.on("data", (data: Uint8Array) => {
      try {
        const lines = (suffix + decoder.decode(data, { stream: true })).split("\n");
        suffix = lines.pop()!;
        assert(suffix.length <= 2 * 1024 * 1024, "fixture frame exceeded its allowance");
        for (const line of lines) this.frame(JSON.parse(line));
      } catch (error) { this.error = error; this.close(); }
    });
    this.socket.on("error", error => { this.error ??= error; });
    this.socket.on("close", () => { this.closedAt = performance.now(); peers.delete(this); });
  }

  private frame(frame: Frame) {
    assert(frame && typeof frame.type === "string", "invalid wire frame");
    if (!this.first) {
      assert.equal(frame.type, "snapshot", "first wire frame");
      this.first = frame;
    }
    if (frame.type === "snapshot") {
      assert(Number.isSafeInteger(frame.seq) && frame.seq! >= Math.max(0, this.seq) &&
        typeof frame.text === "string", "invalid snapshot");
      this.seq = frame.seq!;
      assert(Number.isSafeInteger(frame.completedSeq) && frame.completedSeq! <= this.seq &&
        frame.completedSeq! >= Math.max(0, this.done), "invalid durable completion sequence");
      assert.equal(frame.lastError, null);
      this.done = frame.completedSeq!;
      this.text = frame.text;
      this.resets++;
      return;
    }
    if (frame.seq === undefined) {
      if (frame.type === "accepted") assert(Number.isSafeInteger(frame.turn) && frame.turn! >= 0);
      else assert(frame.type === "error" && typeof frame.message === "string" && frame.message.trim());
      this.replies.push(frame);
      return;
    }
    assert(Number.isSafeInteger(frame.seq) && frame.seq > this.seq, "broadcast sequence did not increase");
    this.seq = frame.seq;
    this.events.push(frame);
    if (frame.type === "start") this.text = "";
    if (frame.type === "delta") { assert(typeof frame.text === "string"); this.text += frame.text; }
    if (frame.type === "done") {
      assert.equal(frame.saved, true);
      assert.equal(frame.error, null);
      this.done = frame.seq;
    }
  }

  expect<T>(label: string, check: () => T | undefined | false, ms?: number) {
    return until(label, () => { if (this.error) throw this.error; return check(); }, ms);
  }
  send(frame: object) { this.socket.write(JSON.stringify(frame) + "\n"); }
  close() { this.socket.destroy(); }
}

async function connect(path: string, ms = 2500) {
  const link = new Peer(path);
  await link.expect("first snapshot", () => link.first, ms);
  return link;
}

function text(content: unknown) {
  return typeof content === "string" ? content : Array.isArray(content) ?
    content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "";
}

const head = { id: "synthetic-events", object: "chat.completion.chunk", model };
const data = (frame: object) => "data: " + JSON.stringify(frame) + "\n\n";
const plans = new Map<string, ReturnType<typeof plan>>();
function plan(parts: string[], cuts: number[] = []) {
  const gates = new Map(cuts.map(cut => [cut, Promise.withResolvers<void>()]));
  return { gates, used: 0, answer: parts.join(""), respond() {
    let index = 0;
    const frames = parts.map(part => data({ ...head, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }));
    frames.push(data({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      data({ ...head, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }), "data: [DONE]\n\n");
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        const gate = gates.get(index);
        if (gate) await gate.promise;
        if (index === frames.length) controller.close();
        else controller.enqueue(encoder.encode(frames[index++]));
      },
    }), { headers: { "content-type": "text/event-stream" } });
  } };
}

const submitterCode = [
  'const [path, prompt] = JSON.parse(Bun.argv.at(-1));',
  'const {createConnection} = await import("node:net");',
  'const s = createConnection({path}); s.setEncoding("utf8");',
  'let suffix = "", sent = false, accepted = false, partial = false, announced = false;',
  's.on("data", chunk => {',
  '  const lines = (suffix + chunk).split("\\n"); suffix = lines.pop();',
  '  for (const line of lines) { const f = JSON.parse(line);',
  '    if (f.type === "snapshot" && !sent) { sent = true; s.write(JSON.stringify({type:"prompt",text:prompt})+"\\n"); }',
  '    if (f.type === "accepted" && Number.isSafeInteger(f.turn) && f.turn >= 0) accepted = true;',
  '    if (f.type === "delta" && f.text.length) partial = true;',
  '  }',
  '  if (accepted && partial && !announced) { announced = true; console.log("accepted-partial"); }',
  '});',
].join("\n");

function diskMessages(id: string) {
  const directory = join(home, "sessions");
  if (!existsSync(directory)) return;
  const files = readdirSync(directory).filter(name => name.endsWith(".jsonl"));
  if (!files.length) return;
  assert.deepEqual(files, [id + ".jsonl"], "expected one session journal");
  const raw = readFileSync(join(directory, files[0]), "utf8");
  if (!raw.endsWith("\n")) return;
  const [header, ...rows] = raw.trimEnd().split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.cwd === project && header.id === id);
  return rows.filter(row => row.type === "message" && ["user", "assistant"].includes(row.message?.role))
    .map(row => ({ role: row.message.role, text: text(row.message.content) }));
}

let state = 0x75280a17;
function randomCuts(count: number) {
  const cuts = new Set<number>();
  while (cuts.size < count) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    cuts.add(2 + state % 253);
  }
  return [...cuts].sort((a, b) => a - b);
}

let mock: ReturnType<typeof Bun.serve> | undefined;
let posts = 0, rejoins = 0;
const expected: { role: string; text: string }[] = [];
try {
  assert.equal(Buffer.byteLength(home), 150);
  for (const directory of [home, project]) mkdirSync(directory, { mode: 0o700 });
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    posts++;
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), last = body.messages.at(-1);
      assert(body.model === model && body.stream === true && last.role === "user");
      const active = plans.get(text(last.content));
      assert(active && active.used === 0, "extra or unexpected provider request");
      active.used++;
      return active.respond();
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  const host = launch([binary, "session", "serve", "--offline", "--base-url",
    "http://127.0.0.1:" + mock.port + "/v1", "--model", model, "--message-timeout-ms", "200"]);
  const { socket, id, pid } = JSON.parse(await bound(firstLine(host.stdout), 5000, "session ready record"));
  assert(typeof socket === "string" && socket.length && pid === host.pid &&
    typeof id === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(id), "invalid ready record");
  const primary = await connect(socket), mirror = await connect(socket);
  assert.equal(primary.text, "");

  const idle = await Promise.all(Array.from({ length: 32 }, () => connect(socket)));
  const extra = await connect(socket, 1000);
  assert(idle.every(peer => peer.closedAt === undefined), "idle sockets were closed");
  extra.close();
  idle.forEach(peer => peer.close());

  const failures = [
    [JSON.stringify({ type: "cancel", turn: 99999 }), /turn|cancel|pending|active/i],
    [JSON.stringify({ type: "model", model: "nonexistent" }), /model|nonexistent/i],
    ['{"type":"unknown-fixture-command"}', /unknown|command|type|unsupported/i],
    ['{"type":', /json|parse|invalid|syntax|malformed|unexpected|EOF/i],
  ] as const;
  const distinct = new Set<string>();
  for (const [raw, reason] of failures) {
    const peer = await connect(socket);
    peer.socket.write(raw + "\n");
    const reply = await peer.expect("reasoned refusal", () => peer.replies[0]);
    assert(reply.type === "error" && reason.test(reply.message!) && !distinct.has(reply.message!));
    distinct.add(reply.message!);
    peer.close();
  }

  const drip = await connect(socket), start = performance.now();
  drip.socket.write("{");
  const parallel = connect(socket, 1000);
  try {
    const available = await parallel;
    assert(drip.closedAt === undefined, "a partial writer delayed another client");
    available.close();
    await Bun.sleep(Math.max(0, 150 - (performance.now() - start)));
    assert(drip.closedAt === undefined, "partial line closed before its second byte");
    drip.socket.write('"');
  } finally { await parallel.then(peer => peer.close(), () => {}); }
  const gap = await until("fixed 200 ms message deadline", () => drip.closedAt, 230) - start;
  assert(gap >= 175 && gap <= 320, "partial-line deadline moved " + Math.round(gap) + " ms");

  for (let wave = 0; wave < (extended ? 4 : 1); wave++) {
    const parts = Array.from({ length: 256 }, (_, i) => "fixture " + wave + "." + i + " Ω 文 🐚\n");
    const random = randomCuts(extended ? 25 : 5), cuts = wave === 0 ? [1, ...random] : random;
    const prompt = "Stream fixture turn " + wave, active = plan(parts, cuts), baseSeq = primary.seq;
    plans.set(prompt, active);
    const submitter = wave === 0 ? launch([process.execPath, "-e", submitterCode, JSON.stringify([socket, prompt])]) : undefined;
    if (!submitter) primary.send({ type: "prompt", text: prompt });
    const joined: Peer[] = [];
    for (const cut of cuts) {
      const prefix = parts.slice(0, cut).join("");
      await primary.expect("provider held at a partial answer", () => primary.text === prefix);
      if (cut === 1 && submitter) {
        assert.equal(await bound(firstLine(submitter.stdout), 2500, "submitter partial marker"), "accepted-partial");
        await reap(submitter, true);
        assert.equal(submitter.signalCode, "SIGKILL");
      }
      const peer = await connect(socket);
      assert.equal(peer.first?.text, prefix, "joining client saw the wrong partial answer");
      joined.push(peer);
      if (cut !== 1) rejoins++;
      active.gates.get(cut)!.resolve();
    }
    await Promise.all([primary, mirror, ...joined].map(peer => peer.expect("complete streamed answer", () => peer.done > baseSeq)));
    for (const peer of [primary, mirror, ...joined]) assert.equal(peer.text, active.answer);
    const delivered = (peer: Peer) => peer.events.filter(frame => frame.seq! > baseSeq && frame.seq! <= peer.done);
    assert.equal(delivered(primary).filter(frame => frame.type === "start").length, 1);
    assert.deepEqual(delivered(primary), delivered(mirror), "two clients saw different broadcasts");
    joined.forEach(peer => peer.close());
    expected.push({ role: "user", text: prompt }, { role: "assistant", text: active.answer });
    const saved = await until("saved turn after disconnect", () => {
      const current = diskMessages(id);
      return current && current.length >= expected.length ? current : undefined;
    });
    assert.deepEqual(saved, expected);
  }

  const slow = await connect(socket);
  const pausedAt = slow.seq;
  slow.socket.pause();
  const pressure = plan(Array.from({ length: 384 }, (_, i) => String(i) + " " + "r".repeat(2048) + " Ω\n"));
  const prompt = "Slow reader pressure", before = primary.seq, replies = primary.replies.length;
  plans.set(prompt, pressure);
  primary.send({ type: "prompt", text: prompt });
  assert.equal((await primary.expect("pressure prompt acceptance", () => primary.replies[replies])).type, "accepted");
  await primary.expect("fast client completed while the slow reader was paused", () => primary.done > before);
  await mirror.expect("second reader caught up", () => mirror.done >= primary.done);
  assert.equal(mirror.done, primary.done);
  assert.equal(mirror.text, pressure.answer);
  assert.equal(primary.text, pressure.answer);
  assert.equal(slow.seq, pausedAt, "paused client consumed data during the pressure turn");
  slow.socket.resume();
  await slow.expect("slow reader snapshot catch-up", () =>
    slow.resets > 1 && slow.seq >= primary.done && slow.done === primary.done && slow.text === pressure.answer);
  expected.push({ role: "user", text: prompt }, { role: "assistant", text: pressure.answer });
  const saved = await until("saved pressure turn", () => {
    const current = diskMessages(id);
    return current && current.length >= expected.length ? current : undefined;
  });
  assert.deepEqual(saved, expected);
  primary.send({ type: "shutdown" });
  assert.equal(await reap(host), 0, "session did not shut down cleanly");
  assert(!host.signalCode);
  if (faults.length) throw faults[0];
  assert(posts === plans.size && [...plans.values()].every(row => row.used === 1));
  console.log(JSON.stringify({ random_rejoins: rejoins, held_join: 1, idle: idle.length, refusals: distinct.size,
    slow_bytes: Buffer.byteLength(pressure.answer), partial_ms: Math.round(gap), saved_turns: posts,
    completed_seq: primary.done, resets: [primary.resets, mirror.resets, slow.resets] }));
} finally {
  for (const active of plans.values()) for (const gate of active.gates.values()) gate.resolve();
  for (const peer of peers) peer.close();
  const cleanup = await Promise.allSettled([...children].map(async child => {
    try { await reap(child, true); } finally { child.unref(); }
  }));
  try { if (mock) await bound(Promise.resolve(mock.stop(true)), 2000, "mock shutdown"); }
  finally {
    assert(cleanup.every(result => result.status === "fulfilled"), "unconfirmed child reaping; fixture directory preserved");
    rmSync(root, { recursive: true, force: true });
  }
}
