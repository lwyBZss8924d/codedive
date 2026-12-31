// Run directly under init in a disposable Linux x86-64 container with --network=none.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { basename, isAbsolute, join } from "node:path";

const [, , ...paths] = Bun.argv;
assert(paths.length === 3 && paths.every(isAbsolute),
  "usage: bun notice-recovery.ts /abs/codedive /abs/python3.11 /abs/plugin");

function isolated() {
  assert(process.platform === "linux" && process.arch === "x64" &&
    process.pid > 1 && process.ppid === 1 &&
    /^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(
      readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"),
    "requires a disposable Linux x86-64 PID namespace with init");
  assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires loopback-only networking");
}
isolated();
const [source, python, library] = paths.map(path => realpathSync(path));
const extension = ".cpython-311-x86_64-linux-gnu.so";
const site = join(library, "sitecustomize" + extension);
const childModule = join(library, "child", "rlm" + extension);
const image = (path: string) => {
  const stat = statSync(path, { bigint: true });
  return [stat.dev, stat.ino].join(":");
};
assert([source, python, site, childModule].every(path => lstatSync(path).isFile()));
assert.equal(image(site), image(childModule), "use the bundled CPython 3.11 bridge directory");

process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-s31-notice-"));
const binary = join(root, "codedive"), state = join(root, "state"), home = join(root, "home");
const cwd = join(root, "project"), door = join(state, "door.sock");
const counter = join(cwd, "fixture-executions"), gate = join(cwd, "fixture-release");
const marker = "fixture_background_" + randomUUID();
const initial = "Run one bounded background cell", check = "Confirm the reopened session is responsive";
const recovered = "Background completion received", checked = "Reopened session responded";
const model = "fixture-model", callId = "fixture-cell";
const execution = [
  "import asyncio, os, time",
  "with open('fixture-executions', 'ab', buffering=0) as executions:",
  "    executions.write(b'executed\\n')", "    os.fsync(executions.fileno())",
  "deadline = time.monotonic() + 20",
  "while not os.path.exists('fixture-release'):",
  "    if time.monotonic() >= deadline: raise RuntimeError('fixture gate timed out')",
  "    await asyncio.sleep(0.02)",
  "print(" + JSON.stringify(marker) + ")",
].join("\n");
const tool = {
  id: callId, type: "function",
  function: { name: "python_repl", arguments: JSON.stringify({ code: execution, timeout: 1 }) },
};

type Proc = { pid: number; start: string; state: string; ppid: number };
type Identity = { pid: number; start: string };
type Room = { activeSessionId: string; socket: string; pid: number };
type Queue = { steering: { turn: number; text: string }[]; followUp: { turn: number; text: string }[]; parked: boolean };
type Packet = Partial<Room> & { type?: string; message?: string; id?: string; state?: string; seq?: number;
  turn?: number; queued?: boolean | number; data?: Queue; stopped?: string; shutdown?: boolean; sessions?: Room[] };
type Message = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown[];
  toolCallId?: string; toolName?: string; isError?: boolean; stopReason?: string };
type Entry = { id: string; type: string; message: Message };

let provider: ReturnType<typeof Bun.serve> | undefined;
let managerChild: ReturnType<typeof Bun.spawn> | undefined;
let manager: Identity | undefined, target: Room | undefined;
const workers: Identity[] = [];
let fault: unknown, runError: unknown, closing = false;
let injected = false, held = false, cell = "", continuation = "", notice = "", posts = 0, admissions = 0;
let canCheck = false, heldStream: ReadableStreamDefaultController<Uint8Array> | undefined;

function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
function proc(pid: number): Proc | undefined {
  const raw = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (raw === undefined) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]), "invalid process birth record");
  return { pid, start: fields[19], state: fields[0], ppid: Number(fields[1]) };
}
function gone(who: Identity) {
  const live = proc(who.pid);
  return !live || live.start !== who.start || /^[ZXx]$/.test(live.state);
}
function owned(pid: number, role: "manager" | "worker", log?: string): Identity {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  const path = "/proc/" + pid, live = proc(pid);
  assert(live && !/^[ZXx]$/.test(live.state) && statSync(path).uid === process.geteuid?.() &&
    image(path + "/exe") === image(binary) && readlinkSync(path + "/cwd") === cwd,
    "unexpected fixture process");
  const args = readFileSync(path + "/cmdline", "utf8").split("\0");
  const resume = args.indexOf("--resume");
  if (role === "manager") {
    assert(live.ppid === process.pid && pid === managerChild?.pid);
    assert.deepEqual(args.slice(1, 5), ["--socket", door, "serve", state]);
  } else {
    assert(args[1] === "worker" &&
      (log ? resume > 1 && args[resume + 1] === log : resume === -1),
      "worker arguments do not match its room");
  }
  assert.equal(proc(pid)?.start, live.start, "process birth changed");
  return { pid, start: live.start };
}
function killWorker(who: Identity) {
  isolated();
  assert(manager && who.pid !== manager.pid);
  assert.deepEqual(owned(manager.pid, "manager"), manager);
  assert.deepEqual(owned(who.pid, "worker"), who);
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const fd = libc.symbols.pidfd_open(who.pid, 0);
    assert(fd >= 0, "could not pin the owned worker");
    try {
      assert.deepEqual(owned(who.pid, "worker"), who);
      assert.equal(libc.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "SIGKILL failed");
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

async function wait<T>(label: string, poll: () => T | undefined | Promise<T | undefined>, ms = 8000): Promise<T> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (!closing && fault) throw fault;
    const result = await poll();
    if (result !== undefined) return result;
    await Bun.sleep(15);
  }
  throw new Error(label + " timed out after " + posts + " provider requests");
}
function exchange(path: string, data?: object, select: (row: Packet) => boolean = () => true) {
  assert(path === join(state, basename(path)), "socket outside fixture");
  return new Promise<Packet | undefined>((resolve, reject) => {
    const socket = createConnection({ path }).setEncoding("utf8");
    let pending = "", bytes = 0;
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.on("connect", () => { if (data) socket.write(JSON.stringify(data) + "\n"); });
    socket.on("data", (part: string) => {
      try {
        bytes += Buffer.byteLength(part);
        assert(bytes <= 128 * 1024, "fixture socket reply exceeded limit");
        pending += part;
        for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
          const row: Packet = JSON.parse(pending.slice(0, end));
          pending = pending.slice(end + 1);
          if (row.type === "error") throw new Error(row.message ?? "socket error");
          if (select(row)) { resolve(row); socket.destroy(); return; }
        }
      } catch (error) { reject(error); socket.destroy(); }
    });
    socket.once("error", error => {
      if (!["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(error.code ?? "")) reject(error);
    });
    socket.once("close", () => { clearTimeout(timer); resolve(undefined); });
  });
}
const list = () => exchange(door, { op: "list", cwd });
const snapshot = (room: Room) => exchange(room.socket, undefined, row => row.type === "snapshot");
const queue = (room: Room) => exchange(room.socket, { type: "get_queue" }, row => row.type === "queue");
async function prompt(room: Room, text: string) {
  const ack = await exchange(room.socket, { type: "prompt", text, streamingBehavior: "followUp" },
    row => row.type === "accepted" && row.seq === undefined);
  assert(ack?.queued === false && Number.isSafeInteger(ack.turn) && ack.turn! > 0, "prompt not accepted");
  return ack.turn!;
}
function room(row: Packet, id?: string): Room {
  assert(typeof row.activeSessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(row.activeSessionId) &&
    (!id || row.activeSessionId === id) && typeof row.socket === "string" &&
    row.socket === join(state, basename(row.socket)) && /^chat-[0-9a-f]{64}\.sock$/.test(basename(row.socket)) &&
    lstatSync(row.socket).isSocket() && Number.isSafeInteger(row.pid) && row.pid! > 1, "invalid fixture room");
  return { activeSessionId: row.activeSessionId, socket: row.socket, pid: row.pid! };
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
}
const sseLine = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function sse(value: string | ReadableStream<Uint8Array>) {
  return new Response(value, { headers: { "content-type": "text/event-stream" } });
}
function answer(reply: string | typeof tool) {
  const delta = typeof reply === "string" ? { content: reply } : { tool_calls: [{ index: 0, ...reply }] };
  return sse(sseLine({ id: "notice-fixture", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    sseLine({ choices: [{ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n");
}
function journal(log: string, id: string) {
  const bytes = readFileSync(log);
  assert(bytes.length <= 128 * 1024, "fixture journal exceeded limit");
  if (bytes.at(-1) !== 10) return;
  const [header, ...rows] = bytes.subarray(0, -1).toString("utf8").split("\n").map(value => JSON.parse(value));
  assert(header?.type === "session" && header.version === 3 && header.id === id && header.cwd === cwd);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length, "journal row ID repeated");
  return { bytes, rows: rows.filter(row => row.type === "message") as Entry[] };
}
function saved(rows: Entry[], value: string) {
  return rows.filter(({ message }) => message.role === "assistant" && message.stopReason === "stop" &&
    text(message.content) === value).length;
}
function assertOnce(rows: Entry[], ticket: string, afterCheck = false) {
  const users = rows.filter(({ message }) => message.role === "user");
  assert.deepEqual(users.map(({ message }) => text(message.content)), afterCheck ? [initial, notice, check] : [initial, notice]);
  assert.equal(users[1].id, ticket, "admission did not preserve the saved ticket ID");
  const results = rows.filter(({ message }) => message.role === "toolResult");
  assert.equal(results.length, 1, "unexpected extra tool result");
  assert.equal(results[0].message.toolCallId, callId);
  assert.equal(results[0].message.isError, false);
  assert.equal(text(results[0].message.content), continuation);
  assert.equal(saved(rows, recovered), 1);
  assert.equal(saved(rows, checked), Number(afterCheck));
  assert.equal(readFileSync(counter, "utf8"), "executed\n", "background source ran more than once");
}
function idle(target: Room, label: string) {
  return wait(label, async () => {
    const row = await snapshot(target);
    if (!row) return;
    assert(row.id === target.activeSessionId && row.pid === target.pid, "snapshot identity changed");
    return row.state === "idle" && row.queued === 0 ? true : undefined;
  });
}
const empty: Queue = { steering: [], followUp: [], parked: false };

try {
  for (const dir of [state, home, cwd]) mkdirSync(dir, { mode: 0o700 });
  copyFileSync(source, binary, constants.COPYFILE_EXCL);
  chmodSync(binary, 0o700);
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    cell: { python, library }, tools: { deny: ["echo", "list_files", "read_file"] },
  }), { mode: 0o600, flag: "wx" });

  provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 128 * 1024,
    async fetch(request) {
      const number = ++posts;
      try {
        assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
        const body = await request.json();
        assert(body.model === model && body.stream === true && Array.isArray(body.messages) &&
          body.messages[0]?.role === "system");
        assert.deepEqual(body.tools.map((item: { function: { name: string } }) => item.function.name), ["python_repl"]);
        const messages: Message[] = body.messages;
        const last = messages.at(-1), users = messages.filter(value => value.role === "user").map(value => text(value.content));
        if (last?.role === "user" && notice && text(last.content) === notice) ++admissions;
        switch (number) {
          case 1:
            assert(last?.role === "user" && text(last.content) === initial);
            assert.deepEqual(users, [initial]);
            return answer(tool);
          case 2: {
            assert(last?.role === "tool" && last.tool_call_id === callId && typeof last.content === "string");
            assert.deepEqual(messages.at(-2)?.tool_calls, [tool]);
            assert.deepEqual(users, [initial]);
            continuation = last.content;
            const match = /\(cell (c\d+)\) keeps running\b/.exec(continuation);
            assert(match && !continuation.includes(marker), "tool did not time out before completion");
            cell = match[1];
            return sse(new ReadableStream<Uint8Array>({
              start(controller) {
                held = true;
                heldStream = controller;
                controller.enqueue(new TextEncoder().encode(": held continuation\n\n"));
              },
              cancel() {
                heldStream = undefined;
                held = false;
                if (!injected && !closing) fault ??= new Error("held continuation ended before SIGKILL");
              },
            }));
          }
          case 3:
            assert(injected && admissions === 1 && last?.role === "user" && text(last.content) === notice,
              "unexpected or replayed task after crash");
            assert.deepEqual(users, [initial, notice]);
            return answer(recovered);
          case 4:
            assert(canCheck && admissions === 1 && last?.role === "user" && text(last.content) === check,
              "unexpected request after clean reopen");
            assert.deepEqual(users, [initial, notice, check]);
            return answer(checked);
          default:
            throw new Error("unexpected additional provider request " + number);
        }
      } catch (error) {
        fault ??= error;
        return new Response("fixture assertion failed", { status: 400 });
      }
    },
  });

  managerChild = Bun.spawn([binary, "--socket", door, "serve", state, "--local",
    String(provider.port), "--model", model], {
    cwd, env: { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
      PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" },
    stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  const ready = await wait("fresh Door", list);
  assert(ready.pid === managerChild.pid && ready.sessions?.length === 0);
  manager = owned(ready.pid, "manager");
  const opened = await exchange(door, { op: "open", cwd });
  assert(opened, "Door did not open the test room");
  target = room(opened);
  const { activeSessionId: id, socket } = target;
  const log = join(state, "sessions", id + ".jsonl"), inode = image(log);
  const waiting = join(state, "waiting-" + createHash("sha256").update(basename(log)).digest("hex"));
  const tickets = () => present(() => readdirSync(waiting))?.filter(name => /^[0-9a-f]{32}$/.test(name)) ?? [];
  const victim = owned(target.pid, "worker");
  workers.push(victim);
  const initialTurn = await prompt(target, initial);
  await wait("timeout result and held continuation", () => held && cell && posts === 2 ? true : undefined);
  assert.equal(readFileSync(counter, "utf8"), "executed\n");
  assert.deepEqual((await queue(target))?.data, empty);
  writeFileSync(gate, "release\n", { flag: "wx", mode: 0o600 });

  const queued = await wait("public queued completion", async () => {
    const data = (await queue(target!))?.data;
    assert(data && !data.parked && data.steering.length === 0 && data.followUp.length <= 1);
    return data.followUp[0];
  });
  assert(queued.turn > initialTurn);
  assert.equal(queued.text.trimEnd(), "Background Python (cell " + cell + ") completed.\n" + marker);
  notice = queued.text;
  const [ticket] = tickets();
  assert(ticket && tickets().length === 1);
  const path = join(waiting, ticket), entry = lstatSync(path);
  assert(entry.isFile() && entry.nlink === 1 && entry.uid === process.geteuid?.() &&
    (entry.mode & 0o777) === 0o600 && entry.size < 16384, "invalid private ticket");
  const persisted = JSON.parse(readFileSync(path, "utf8"));
  assert(persisted.ticket === ticket && persisted.lane === "followUp" &&
    persisted.text === notice && persisted.turn === queued.turn, "ticket disagrees with the public queue");
  const before = journal(log, id);
  assert(before && held && posts === 2 && admissions === 0 && !fault &&
    !before.rows.some(({ id }) => id === ticket), "notice was admitted before the crash");

  killWorker(victim);
  injected = true;
  await wait("original worker exit", () => gone(victim) ? true : undefined);
  if (heldStream) { heldStream.close(); heldStream = undefined; }
  const rebuilt = await wait("automatic replacement", async () => {
    const row = await list();
    if (!row) return;
    assert(row.pid === manager!.pid && row.sessions && row.sessions.length <= 1);
    const active = row.sessions[0];
    if (!active || active.pid === victim.pid) return;
    return room(active, id);
  }, 12000);
  assert.equal(rebuilt.socket, socket, "replacement changed room socket");
  const revived = owned(rebuilt.pid, "worker", log);
  workers.push(revived);
  await wait("recovered answer saved", () => {
    const savedLog = journal(log, id);
    return savedLog && saved(savedLog.rows, recovered) === 1 ? savedLog : undefined;
  });
  await idle(rebuilt, "replacement idle");
  const after = journal(log, id);
  assert(after && after.bytes.subarray(0, before.bytes.length).equals(before.bytes) && image(log) === inode);
  assertOnce(after.rows, ticket);
  assert.equal(posts, 3);
  assert.equal(admissions, 1);
  assert.deepEqual(tickets(), []);
  assert.deepEqual((await queue(rebuilt))?.data, empty);

  assert.deepEqual(owned(rebuilt.pid, "worker", log), revived);
  assert.equal((await exchange(door, { op: "stop", id, cwd }))?.stopped, id);
  await wait("clean worker exit", async () =>
    gone(revived) && (await list())?.sessions?.length === 0 ? true : undefined);
  const reopened = await exchange(door, { op: "open", id, cwd });
  assert(reopened);
  const finalRoom = room(reopened, id);
  assert.equal(finalRoom.socket, socket);
  workers.push(owned(finalRoom.pid, "worker", log));
  await idle(finalRoom, "clean reopen idle");
  assert.deepEqual((await queue(finalRoom))?.data, empty);
  assert.deepEqual(tickets(), []);
  assert.equal(posts, 3);
  canCheck = true;
  await prompt(finalRoom, check);
  const final = await wait("clean reopen answer saved", () => {
    const savedLog = journal(log, id);
    return savedLog && saved(savedLog.rows, checked) === 1 ? savedLog : undefined;
  });
  await idle(finalRoom, "final worker idle");
  assertOnce(final.rows, ticket, true);
  assert.equal(posts, 4);
  assert.equal(admissions, 1);
  assert(!fault);
} catch (error) {
  runError = error;
  throw error;
} finally {
  closing = true;
  try {
    if (managerChild) {
      assert(manager, "fixture Door ownership was never established");
      assert.deepEqual(owned(manager.pid, "manager"), manager);
      assert.equal((await exchange(door, { op: "shutdown", cwd }))?.shutdown, true);
      await wait("fixture Door and tracked workers stopped", () =>
        managerChild!.exitCode === 0 && workers.every(gone) ? true : undefined);
    }
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    if (!runError) throw error;
    console.error("Fixture cleanup unconfirmed. Dispose of its PID namespace.");
  } finally {
    if (provider) await provider.stop(true);
  }
}
assert(!fault);
console.log(JSON.stringify({ providerPosts: posts, noticeAdmissions: admissions, cellExecutions: 1,
  recoveredWorker: true, cleanReopen: true }));
