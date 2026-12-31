// Run the fixture directly under private Linux container init with --network=none.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync,
  truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { constants as os } from "node:os";
import { basename, isAbsolute, join } from "node:path";

const [, , source, ...extra] = Bun.argv;
assert(source && isAbsolute(source) && !extra.length, "usage: bun worker-guard.ts /abs/codedive");
function isolated() {
  assert(process.platform === "linux" && process.pid > 1 && process.ppid === 1 &&
    /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "requires private Linux PID namespace with init");
}
isolated();
const candidate = realpathSync(source);
assert(lstatSync(candidate).isFile(), "candidate is not a regular executable");
const root = realpathSync(mkdtempSync("/tmp/cd-wg-")), binary = join(root, "client");
const state = join(root, "agent"), home = join(root, "home"), sessions = join(state, "sessions");
const door = join(state, "door.sock"), model = "guard-fixture";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C" };
const line = (row: object) => JSON.stringify(row) + "\n";
const faults: unknown[] = [], peers = new Set<Socket>();
let closing = false, total = 0;

type Room = { activeSessionId: string; socket: string; pid: number };
type Frame = Partial<Room> & { type?: string; seq?: number; turn?: number; queued?: boolean | number;
  sessions?: Room[]; recovering?: string; stopped?: string; shutdown?: boolean; state?: string };
function wire(path: string, request: object | undefined, observe: (row: Frame) => void, fail: (e: unknown) => void) {
  assert(path === join(state, basename(path)), "fixture socket escaped its state directory");
  const socket = createConnection({ path }).setEncoding("utf8");
  peers.add(socket);
  let buf = "";
  socket.on("connect", () => { if (request) socket.write(line(request)); });
  socket.on("data", (part: string) => {
    try {
      buf += part;
      assert(buf.length <= 65536, "fixture record too long");
      for (let end = buf.indexOf("\n"); end >= 0; end = buf.indexOf("\n")) {
        const row = JSON.parse(buf.slice(0, end)) as Frame;
        buf = buf.slice(end + 1);
        observe(row);
      }
    } catch (e) { fail(e); socket.destroy(); }
  });
  socket.on("error", fail);
  socket.on("close", () => peers.delete(socket));
  return socket;
}
const errno = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";
function one(path: string, request?: object, match: (row: Frame) => boolean = () => true) {
  return new Promise<Frame | undefined>((resolve, reject) => {
    const socket = wire(path, request, row => {
      if (match(row)) { resolve(row); socket.destroy(); }
    }, e => {
      if (["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(errno(e))) resolve(undefined);
      else reject(e);
    });
    socket.once("close", () => resolve(undefined));
    socket.setTimeout(3000, () => socket.destroy());
  });
}
const list = () => one(door, { op: "list", cwd: root });
async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 6000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (!closing && faults.length) throw faults[0];
    const value = await read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, label + " timed out");
    await Bun.sleep(15);
  }
}
function ready(row: Frame | undefined, id: string): Room {
  assert(row?.activeSessionId === id && Number.isSafeInteger(row.pid) && row.pid! > 1 &&
    typeof row.socket === "string" && /^chat-[a-f0-9]{64}\.sock$/.test(basename(row.socket)) &&
    row.socket === join(state, basename(row.socket)), "invalid worker identity");
  return { activeSessionId: id, pid: row.pid!, socket: row.socket };
}
async function prompt(room: Room, text: string, type: "accepted" | "queued") {
  const reply = await one(room.socket, { type: "prompt", text, streamingBehavior: "followUp" },
    row => row.seq === undefined && ["accepted", "queued", "error"].includes(row.type ?? ""));
  assert(reply?.type === type && reply.queued === (type === "queued") &&
    Number.isSafeInteger(reply.turn) && reply.turn! > 0, "unexpected admission");
  return reply.turn!;
}

function identity(path: string, follow = false) {
  const info = (follow ? statSync : lstatSync)(path, { bigint: true });
  return info.dev + ":" + info.ino;
}
function proc(pid: number) {
  try {
    const raw = readFileSync("/proc/" + pid + "/stat", "utf8");
    const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
    assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]!), "invalid proc birth");
    return { birth: fields[19]!, state: fields[0]! };
  } catch (e) { if (!["ENOENT", "ESRCH"].includes(errno(e))) throw e; }
}
function owned(pid: number, log?: string) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid, "invalid fixture PID");
  const dir = "/proc/" + pid, start = proc(pid);
  assert(start && !/^[ZXx]$/.test(start.state) && lstatSync(dir).uid === process.geteuid?.() &&
    realpathSync(dir + "/exe") === binary && identity(dir + "/exe", true) === binIdentity, "foreign process");
  const args = readFileSync(dir + "/cmdline", "utf8").split("\0"), resume = args.indexOf("--resume");
  assert(log ? args[1] === "worker" && resume > 1 && args[resume + 1] === log :
    args[1] === "--socket" && args[2] === door && args[3] === "serve" && args[4] === state, "wrong process role");
  assert.equal(proc(pid)?.birth, start.birth);
  return { pid, birth: start.birth };
}
type Identity = ReturnType<typeof owned>;
function gone(process: Identity) {
  const actual = proc(process.pid);
  return actual?.birth !== process.birth || /^[ZXx]$/.test(actual.state);
}
async function fenced<T>(target: Identity, log: string | undefined, run: (signal: (value: number) => void) => Promise<T>) {
  isolated();
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    assert.deepEqual(owned(target.pid, log), target);
    const fd = libc.symbols.pidfd_open(target.pid, 0);
    assert(fd >= 0, "fixture pidfd could not be opened");
    try {
      return await run(value => {
        assert.deepEqual(owned(target.pid, log), target);
        assert.equal(libc.symbols.pidfd_send_signal(fd, value, null, 0), 0, "fixture signal failed");
      });
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

type Case = { kind: "log" | "cwd"; a: number; b: number; cut: boolean; resumed: boolean;
  producer?: ReadableStreamDefaultController<Uint8Array> };
let current: Case | undefined;
let server: ReturnType<typeof Bun.serve> | undefined, manager: Identity | undefined, binIdentity = "";
let child: ReturnType<typeof Bun.spawn> | undefined, failure: unknown;
const workers: Identity[] = [];
function sse(body: string | ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
async function explicitResume(id: string, cwd: string) {
  const launch = Bun.spawn([binary, "--socket", door, "open", "--resume", id, "--json"],
    { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const result = new Response(launch.stdout).text();
  await wait("explicit CLI resume", () => launch.exitCode !== null || launch.signalCode ? true : undefined);
  assert(launch.exitCode === 0 && !launch.signalCode);
  const output = await result;
  assert(output.length < 16384, "oversized explicit resume receipt");
  return ready(JSON.parse(output), id);
}
async function emptyRoster() {
  const observed = await list();
  assert(observed?.pid === manager?.pid && observed?.sessions?.length === 0, "manager or roster changed");
}
function messages(bytes: Buffer) {
  assert(bytes.length < 65536 && bytes.at(-1) === 10, "invalid fixture journal boundary");
  return bytes.subarray(0, -1).toString("utf8").split("\n").map(value => JSON.parse(value))
    .filter(row => row.type === "message");
}

async function scenario(kind: Case["kind"], id: string) {
  const t: Case = { kind, a: 0, b: 0, cut: false, resumed: false };
  current = t;
  const cwd = join(root, "project-" + kind), log = join(sessions, id + ".jsonl"), stash = join(root, "original-" + kind);
  mkdirSync(cwd, { mode: 0o700 });
  const header = line({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00Z" });
  writeFileSync(log, header, { flag: "wx", mode: 0o600 });
  const original = ready(await one(door, { op: "open", id, cwd }), id);
  const victim = owned(original.pid, log), logId = identity(log), cwdId = identity(cwd);
  workers.push(victim);
  const updates: Frame[] = [];
  const watcher = wire(door, { op: "join", id, cwd }, row => updates.push(row), e => faults.push(e));
  try {
    assert.deepEqual(ready(await wait("passive worker watch", () => updates[0]), id), original);
    const first = await prompt(original, kind + " prompt A", "accepted");
    await wait("held provider request A", () => t.a === 1 && t.producer ? true : undefined);
    assert(await prompt(original, kind + " prompt B", "queued") > first);
    const pending = join(state, "waiting-" + createHash("sha256").update(basename(log)).digest("hex"));
    const names = readdirSync(pending).filter(name => /^[a-f0-9]{32}$/.test(name));
    assert.equal(names.length, 1);
    const ticketPath = join(pending, names[0]!);
    const ticketStat = lstatSync(ticketPath);
    assert(ticketStat.isFile() && ticketStat.nlink === 1 && ticketStat.size < 16384 && (ticketStat.mode & 0o077) === 0);
    const ticket = readFileSync(ticketPath), queued = JSON.parse(ticket.toString("utf8"));
    assert(queued.text === kind + " prompt B" && queued.lane === "followUp" && queued.ticket === names[0]);
    const clean = readFileSync(log), tail = Buffer.from("{damaged-" + kind + "-tail");
    assert(clean.subarray(0, Buffer.byteLength(header)).toString() === header);
    assert.deepEqual(messages(clean).map(row => [row.message.role, row.message.content]), [["user", kind + " prompt A"]]);
    const contaminated = Buffer.concat([clean, tail]);

    await fenced(manager!, undefined, async signal => {
      signal(os.signals.SIGSTOP);
      try {
        await wait("owned manager paused", () => proc(manager!.pid)?.state === "T" ? true : undefined);
        assert.notEqual(victim.pid, manager!.pid);
        assert(t.producer && !faults.length, "A was no longer in flight at the fault");
        await fenced(victim, log, async kill => { kill(os.signals.SIGKILL); t.cut = true; });
        await wait("original worker dead", () => gone(victim) ? true : undefined);
        if (kind === "log") {
          renameSync(log, stash);
          writeFileSync(log, contaminated, { flag: "wx", mode: 0o600 });
        } else {
          renameSync(cwd, stash);
          mkdirSync(cwd, { mode: 0o700 });
          appendFileSync(log, tail);
        }
      } finally { signal(os.signals.SIGCONT); }
    });
    t.producer?.close();
    t.producer = undefined;
    const substitute = identity(kind === "log" ? log : cwd);
    assert.notEqual(substitute, kind === "log" ? logId : cwdId);
    const poisoned = lstatSync(log, { bigint: true });
    function unchanged() {
      const seen = lstatSync(log, { bigint: true });
      assert(identity(log) === (kind === "log" ? substitute : logId) &&
        identity(cwd) === (kind === "cwd" ? substitute : cwdId) && seen.size === BigInt(contaminated.length) &&
        seen.mtimeNs === poisoned.mtimeNs && seen.ctimeNs === poisoned.ctimeNs && readFileSync(log).equals(contaminated),
        "a failed restart changed the substituted object or repaired its tail");
      assert(kind !== "cwd" || readdirSync(cwd).length === 0, "replacement project was modified");
      assert(readFileSync(ticketPath).equals(ticket) && t.a === 1 && t.b === 0, "genuine queue moved before resume");
    }
    const delays = () => updates.flatMap(row => row.recovering ? [row.recovering] : []);
    await wait("two identity rejections", () => {
      unchanged();
      return delays().length >= 3 ? true : undefined;
    });
    const notices = delays();
    assert.equal(notices.length, 3);
    assert.match(notices[0]!, /session process exited \(restart 1 of 5 in 250 ms\)$/);
    assert.match(notices[1]!, /session or project changed \(restart 2 of 5 in 1000 ms\)$/);
    assert.match(notices[2]!, /session or project changed \(restart 3 of 5 in 2000 ms\)$/);
    await emptyRoster();
    unchanged();
    assert.equal((await one(door, { op: "stop", id, cwd }))?.stopped, id);
    unchanged();

    if (kind === "log") {
      assert(identity(stash) === logId && readFileSync(stash).equals(clean));
      unlinkSync(log);
      renameSync(stash, log);
    } else {
      assert(identity(stash) === cwdId);
      rmdirSync(cwd);
      renameSync(stash, cwd);
      truncateSync(log, clean.length);
    }
    const quiet = performance.now() + 2400;
    while (performance.now() < quiet) {
      await emptyRoster();
      assert(t.a === 1 && t.b === 0 && delays().length === 3 && !faults.length);
      assert(identity(log) === logId && identity(cwd) === cwdId && readFileSync(log).equals(clean));
      assert(readFileSync(ticketPath).equals(ticket));
      await Bun.sleep(30);
    }

    t.resumed = true;
    const live = await explicitResume(id, cwd);
    const reopened = owned(live.pid, log);
    workers.push(reopened);
    assert.equal(live.socket, original.socket);
    await wait("genuine queue settled after explicit resume", async () => {
      const snap = await one(live.socket);
      return t.b === 1 && snap?.pid === live.pid && snap.state === "idle" && snap.queued === 0 ? true : undefined;
    });
    const after = readFileSync(log);
    assert(after.subarray(0, clean.length).equals(clean) && identity(log) === logId);
    const rows = messages(after), users = rows.filter(row => row.message.role === "user");
    assert.deepEqual(users.map(row => row.message.content), [kind + " prompt A", kind + " prompt B"]);
    assert.equal(users[1].id, queued.ticket, "the genuine queued ticket was not promoted");
    assert(!lstatSync(ticketPath, { throwIfNoEntry: false }), "promoted ticket still pending");
    const answers = rows.map(row => row.message).filter(row => row.role === "assistant" && ["stop", "length"].includes(row.stopReason));
    assert.equal(answers.length, 1);
    assert.equal(answers[0].content.map((part: {text: string}) => part.text).join(""), kind + " B once");
    assert.equal(t.a, 1);
    assert.equal(t.b, 1);
    assert.equal((await one(door, { op: "stop", id, cwd }))?.stopped, id);
    await wait("fixture worker stopped", () => gone(reopened) ? true : undefined);
    await emptyRoster();
  } finally { watcher.destroy(); }
}

try {
  copyFileSync(candidate, binary, constants.COPYFILE_EXCL);
  chmodSync(binary, 0o700);
  binIdentity = identity(binary);
  for (const dir of [state, sessions, home]) mkdirSync(dir, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 65536,
    async fetch(request) {
      total++;
      try {
        const t = current;
        assert(t && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
        const body = await request.json(), last = body.messages.at(-1), text = last?.content;
        assert(body.model === model && body.stream === true && last?.role === "user");
        const users = body.messages.filter((row: {role: string}) => row.role === "user").map((row: {content: string}) => row.content);
        if (text === t.kind + " prompt A") {
          assert(++t.a === 1 && !t.resumed, "A was replayed");
          assert.deepEqual(users, [text]);
          return sse(new ReadableStream<Uint8Array>({
            start(stream) { t.producer = stream; stream.enqueue(new TextEncoder().encode(": held\n\n")); },
            cancel() {
              t.producer = undefined;
              if (!t.cut && !closing) faults.push(new Error("A ended before the injected fault"));
            },
          }));
        }
        assert(text === t.kind + " prompt B" && t.resumed && ++t.b === 1 && t.a === 1, "premature or duplicate B");
        assert.deepEqual(users, [t.kind + " prompt A", text]);
        return sse("data: " + JSON.stringify({ choices: [{ index: 0,
          delta: { content: t.kind + " B once" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
      } catch (e) { faults.push(e); return new Response(null, { status: 400 }); }
    },
  });
  child = Bun.spawn([binary, "--socket", door, "serve", state, "--local", String(server.port), "--model", model],
    { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const fresh = await wait("fixture manager", list);
  assert(fresh.pid === child.pid && fresh.sessions?.length === 0);
  manager = owned(child.pid);
  await scenario("log", "019b8087-7c88-7000-8000-0000000000a1");
  await scenario("cwd", "019b8087-7c88-7000-8000-0000000000a2");
} catch (e) { failure = e; throw e; }
finally {
  closing = true;
  for (const peer of peers) peer.destroy();
  try {
    if (child) {
      assert(manager && (await list())?.pid === manager.pid, "fixture manager ownership unconfirmed");
      assert.deepEqual(owned(manager.pid), manager);
      assert((await one(door, { op: "shutdown", cwd: root }))?.shutdown === true, "cooperative shutdown failed");
      await wait("fixture stopped", () => child!.exitCode === 0 && workers.every(gone) ? true : undefined);
    }
    rmSync(root, { recursive: true, force: true });
  } catch (e) {
    if (!failure) throw e;
    console.error("Fixture cleanup unconfirmed. Remove the disposable container.");
  } finally { if (server) await server.stop(true); }
}
assert(!faults.length && total === 4, "unexpected provider request count");
console.log(JSON.stringify({ cases: 2, rejectedRetries: 4, stoppedSchedules: 2, explicitResumes: 2, providerPosts: total }));
