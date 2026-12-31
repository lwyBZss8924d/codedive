// Run under private Linux container init with --network=none. No UI is launched.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, isAbsolute, join } from "node:path";

const [, , source, ...extra] = Bun.argv;
assert(source && isAbsolute(source) && !extra.length, "usage: bun worker-crash.ts /abs/codedive");
function isolated() {
  assert(process.platform === "linux" && process.pid > 1 && process.ppid === 1 &&
    /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "requires private PID namespace with init");
}
isolated();
const candidate = realpathSync(source);
assert(statSync(candidate).isFile(), "expected a regular candidate executable");
const root = realpathSync(mkdtempSync("/tmp/cd-wc-")), binary = join(root, "client");
const state = join(root, "agent"), home = join(root, "home"), cwd = join(root, "project");
const door = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C" };
const encoder = new TextEncoder(), seed = 0x23c0de, faults: unknown[] = [];
let random = seed, closing = false, posts = 0, trialNumber = 0;
function draw() {
  random ^= random << 13;
  random ^= random >>> 17;
  random ^= random << 5;
  return random >>> 0;
}
type Trial = { id: string; a: string; b: string; reply: string; queued: boolean; prefix: boolean; delay: number;
  killed: boolean; seenA: number; seenB: number; stream?: ReadableStreamDefaultController<Uint8Array> };
const trials: Trial[] = Array.from({ length: 50 }, (_, n) => ({
  id: "019b8087-7c88-7000-8000-" + String(n + 1).padStart(12, "0"),
  a: "Fixture A " + (n + 1), b: "Fixture B " + (n + 1), reply: "B completed " + (n + 1),
  queued: n % 2 === 0, prefix: (draw() & 1) === 1, delay: draw() % 121,
  killed: false, seenA: 0, seenB: 0,
}));
const prompts = new Map(trials.flatMap(t => [[t.a, t] as const, [t.b, t] as const]));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";
function present<T>(read: () => T): T | undefined {
  try { return read(); } catch (error) { if (!["ENOENT", "ESRCH"].includes(errorCode(error))) throw error; }
}
async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 7000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (!closing && faults.length) throw faults[0];
    const result = await read();
    if (result !== undefined) return result;
    assert(performance.now() < deadline, "trial " + trialNumber + ": " + label + " timed out");
    await Bun.sleep(12);
  }
}

type Room = { activeSessionId: string; pid: number; socket: string };
type Packet = Partial<Room> & { id?: string; type?: string; seq?: number; turn?: number; text?: string; state?: string;
  queued?: number | boolean; shutdown?: boolean; stopped?: string; sessions?: Room[] };
const line = (data: object) => JSON.stringify(data) + "\n";
function exchange(path: string, message?: object, select: (row: Packet) => boolean = () => true) {
  assert(path === join(state, basename(path)), "socket is outside fixture state");
  return new Promise<Packet | undefined>((resolve, reject) => {
    const socket = createConnection({ path }).setEncoding("utf8");
    let bytes = "";
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("connect", () => { if (message) socket.write(line(message)); });
    socket.on("data", (part: string) => {
      try {
        bytes += part;
        assert(bytes.length <= 65536, "oversized fixture socket reply");
        for (let end = bytes.indexOf("\n"); end >= 0; end = bytes.indexOf("\n")) {
          const row: Packet = JSON.parse(bytes.slice(0, end));
          bytes = bytes.slice(end + 1);
          if (select(row)) { resolve(row); socket.destroy(); return; }
        }
      } catch (error) { reject(error); socket.destroy(); }
    });
    socket.once("error", error => {
      if (["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(errorCode(error))) resolve(undefined);
      else reject(error);
    });
    socket.once("close", () => resolve(undefined));
  });
}
const list = () => exchange(door, { op: "list", cwd });
function room(row: Packet, id: string): Room {
  assert(row.activeSessionId === id && Number.isSafeInteger(row.pid) && row.pid! > 1 &&
    typeof row.socket === "string" && row.socket === join(state, basename(row.socket)) &&
    /^chat-[0-9a-f]{64}\.sock$/.test(basename(row.socket)), "invalid owned room");
  return { activeSessionId: id, pid: row.pid!, socket: row.socket };
}
async function submit(target: Room, text: string, expect: "accepted" | "queued") {
  const reply = await exchange(target.socket, { type: "prompt", text, streamingBehavior: "followUp" },
    row => row.seq === undefined && ["accepted", "queued", "error"].includes(row.type ?? ""));
  assert(reply?.type === expect && Number.isSafeInteger(reply.turn) && reply.turn! > 0 &&
    reply.queued === (expect === "queued"), "prompt admission differed");
  return reply.turn!;
}

function image(path: string) {
  const meta = statSync(path, { bigint: true });
  return meta.dev + ":" + meta.ino;
}
function proc(pid: number) {
  const raw = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (raw === undefined) return;
  const last = raw.lastIndexOf(") "), fields = raw.slice(last + 2).trim().split(/\s+/);
  assert(last > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]!), "invalid process birth");
  return { start: fields[19]!, state: fields[0]! };
}
function owned(pid: number, log?: string) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid, "invalid fixture process ID");
  const path = "/proc/" + pid, before = proc(pid);
  assert(before && !/^[ZXx]$/.test(before.state) && statSync(path).uid === process.geteuid?.() &&
    image(path + "/exe") === image(binary), "process is outside the staged fixture");
  const args = readFileSync(path + "/cmdline", "utf8").split("\0");
  const resume = args.indexOf("--resume");
  assert(log ? args[1] === "worker" && resume > 1 && args[resume + 1] === log :
    args[1] === "--socket" && args[2] === door && args[3] === "serve" && args[4] === state,
    "process argv disagrees with the owned role and path");
  assert.equal(proc(pid)?.start, before.start, "process birth changed");
  return { pid, start: before.start };
}
type Identity = ReturnType<typeof owned>;
function gone(identity: Identity) {
  const current = proc(identity.pid);
  return current?.start !== identity.start || /^[ZXx]$/.test(current.state);
}
function killWorker(victim: Identity, log: string, manager: Identity) {
  isolated();
  assert.notEqual(victim.pid, manager.pid);
  assert.deepEqual(owned(manager.pid), manager);
  assert.deepEqual(owned(victim.pid, log), victim);
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const fd = libc.symbols.pidfd_open(victim.pid, 0);
    assert(fd >= 0, "worker pidfd could not be opened");
    try {
      assert.deepEqual(owned(victim.pid, log), victim);
      assert.equal(libc.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "fixture worker signal failed");
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

function sse(value: string | ReadableStream<Uint8Array>) {
  return new Response(value, { headers: { "content-type": "text/event-stream" } });
}
function frame(text: string, finish_reason: string | null) {
  return "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason }] }) + "\n\n";
}
function journal(log: string, id: string) {
  const bytes = readFileSync(log);
  assert(bytes.length < 65536, "fixture journal exceeded its bound");
  if (bytes.at(-1) !== 10) return;
  const [header, ...rows] = bytes.subarray(0, -1).toString("utf8").split("\n").map(item => JSON.parse(item));
  assert(header?.type === "session" && header.version === 3 && header.id === id && header.cwd === cwd);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length, "duplicate journal row ID");
  const messages = rows.filter(row => row.type === "message").map(row => row.message);
  assert(messages.every(row => row.role === "user" || row.role === "assistant"), "unexpected tool or message row");
  assert(messages.filter(row => row.role === "assistant" && !["stop", "length"].includes(row.stopReason)).length <= 1,
    "duplicate interrupted outcome");
  const users = messages.filter(row => row.role === "user").map(row => row.content);
  const answers = messages.filter(row => row.role === "assistant" &&
    ["stop", "length"].includes(row.stopReason)).map(row => row.content.map((block: { text: string }) => block.text).join(""));
  return { bytes, users, answers };
}
function tickets(log: string) {
  const key = createHash("sha256").update(basename(log)).digest("hex");
  return join(state, "waiting-" + key);
}

let server: ReturnType<typeof Bun.serve> | undefined, managerChild: ReturnType<typeof Bun.spawn> | undefined;
let manager: Identity | undefined, failure: unknown;
const observedWorkers: Identity[] = [];
try {
  copyFileSync(candidate, binary, constants.COPYFILE_EXCL);
  chmodSync(binary, 0o700);
  for (const path of [state, home, cwd, sessions]) mkdirSync(path, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 65536,
    async fetch(request) {
      posts++;
      try {
        assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"), "unexpected provider request");
        const body = await request.json();
        const last = body.messages.at(-1), t = prompts.get(last?.content);
        assert(t && t === trials[trialNumber - 1] && last.role === "user" &&
          body.model === model && body.stream === true, "unsolicited or replayed prompt");
        const users = body.messages.filter((row: { role: string }) => row.role === "user")
          .map((row: { content: string }) => row.content);
        if (last.content === t.b) {
          assert(++t.seenB === 1 && t.queued && t.killed && t.seenA === 1, "unexpected B POST");
          assert.deepEqual(users, [t.a, t.b]);
          return sse(frame(t.reply, "stop") + "data: [DONE]\n\n");
        }
        assert(++t.seenA === 1 && !t.killed, "A was reposted");
        assert.deepEqual(users, [t.a]);
        return sse(new ReadableStream<Uint8Array>({
          start(controller) {
            t.stream = controller;
            controller.enqueue(encoder.encode(t.prefix ? frame("Partial " + t.a, null) : ": held\n\n"));
          },
          cancel() {
            t.stream = undefined;
            if (!t.killed && !closing) faults.push(new Error("A stream closed before its injected crash"));
          },
        }));
      } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
    },
  });
  managerChild = Bun.spawn([binary, "--socket", door, "serve", state, "--local", String(server.port), "--model", model],
    { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const ready = await wait("fresh manager", async () => await list());
  assert(ready.pid === managerChild.pid && ready.sessions?.length === 0, "unexpected manager bootstrap");
  manager = owned(ready.pid);

  for (const t of trials) {
    trialNumber++;
    const log = join(sessions, t.id + ".jsonl");
    writeFileSync(log, line({ type: "session", version: 3, id: t.id, cwd, timestamp: "2026-01-01T00:00:00.000Z" }),
      { flag: "wx", mode: 0o600 });
    const opened = await exchange(door, { op: "open", id: t.id, cwd });
    assert(opened, "fixture open did not answer");
    const active = room(opened, t.id), victim = owned(active.pid, log), inode = image(log);
    observedWorkers.push(victim);
    const initialTurn = await submit(active, t.a, "accepted");
    await wait("provider has seen A", () => t.seenA === 1 && t.stream ? true : undefined);
    if (t.queued) {
      assert(await submit(active, t.b, "queued") > initialTurn, "waiting turn identity reused");
      const waiting = tickets(log);
      const files = readdirSync(waiting).filter(name => /^[0-9a-f]{32}$/.test(name));
      assert.equal(files.length, 1);
      const ticketPath = join(waiting, files[0]!), stat = lstatSync(ticketPath);
      assert(stat.isFile() && stat.nlink === 1 && stat.size < 16384 && (stat.mode & 0o077) === 0);
      const saved = JSON.parse(readFileSync(ticketPath, "utf8"));
      assert(saved.text === t.b && saved.lane === "followUp" && saved.ticket === files[0]);
    }
    if (t.prefix) await wait("pre-crash partial", async () => {
      const snapshot = await exchange(active.socket);
      return snapshot?.text === "Partial " + t.a ? true : undefined;
    });
    const before = journal(log, t.id);
    assert(before && t.seenB === 0);
    assert.deepEqual(before.users, [t.a]);
    assert.equal(before.answers.length, 0);
    await Bun.sleep(t.delay);
    assert(t.seenA === 1 && t.stream && !faults.length);
    killWorker(victim, log, manager);
    t.killed = true;

    await wait("faulted worker exited", () => gone(victim) ? true : undefined);
    t.stream?.close();
    t.stream = undefined;
    const replacement = await wait("autonomous replacement", async () => {
      const roster = await list();
      assert(roster?.pid === manager!.pid && roster.sessions && roster.sessions.length <= 1, "manager or roster changed");
      if (!roster.sessions[0]) return;
      const row = room(roster.sessions[0], t.id), birth = proc(row.pid);
      return birth && !/^[ZXx]$/.test(birth.state) &&
        (row.pid !== victim.pid || birth.start !== victim.start) ? row : undefined;
    }, 12000);
    assert.equal(replacement.socket, active.socket, "replacement changed the session socket");
    const revived = owned(replacement.pid, log);
    observedWorkers.push(revived);
    await wait("replacement idle and queued input settled", async () => {
      const snap = await exchange(replacement.socket);
      const saved = journal(log, t.id);
      return snap?.type === "snapshot" && snap.id === t.id && snap.pid === revived.pid && snap.state === "idle" &&
        snap.queued === 0 && saved && saved.answers.length === Number(t.queued) ? true : undefined;
    });
    await Bun.sleep(100);
    const after = journal(log, t.id);
    assert(after && after.bytes.subarray(0, before.bytes.length).equals(before.bytes) && image(log) === inode);
    assert.deepEqual(after.users, t.queued ? [t.a, t.b] : [t.a]);
    assert.deepEqual(after.answers, t.queued ? [t.reply] : []);
    assert(t.seenA === 1 && t.seenB === Number(t.queued) && !faults.length);
    assert.deepEqual(owned(manager.pid), manager);

    // The passive observation is complete. Drain this fixture before the next one.
    assert.deepEqual(owned(revived.pid, log), revived);
    assert.equal((await exchange(door, { op: "stop", id: t.id, cwd }))?.stopped, t.id);
    await wait("orderly trial stop", async () => gone(revived) && (await list())?.sessions?.length === 0 ? true : undefined);
  }
} catch (error) {
  failure = error;
  throw new Error("worker crash fixture failed at trial " + trialNumber, { cause: error });
} finally {
  closing = true;
  try {
    if (managerChild) {
      if (!manager) throw new Error("fixture manager identity was never confirmed");
      assert.deepEqual(owned(manager.pid), manager);
      assert((await exchange(door, { op: "shutdown", cwd }))?.shutdown === true, "orderly shutdown was refused");
      await wait("fixture manager and workers exited", () =>
        managerChild!.exitCode === 0 && observedWorkers.every(gone) ? true : undefined);
    }
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    if (!failure) throw error;
    console.error("Fixture cleanup unconfirmed. Remove the disposable container.");
  } finally {
    if (server) await server.stop(true);
  }
}
if (faults.length) throw faults[0];
assert(posts === 75 && trials.every(t => t.seenA === 1 && t.seenB === Number(t.queued)));
console.log(JSON.stringify({ seed, trials: trials.length, replacements: trials.length,
  withWaiting: trials.filter(t => t.queued).length, prefixTrials: trials.filter(t => t.prefix).length,
  providerPostsA: 50, providerPostsB: 25, providerPosts: posts }));
