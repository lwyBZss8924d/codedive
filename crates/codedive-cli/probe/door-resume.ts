// Linux PTY probe. Run as a direct child of container init with --network=none.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , source, helper, ...extra] = Bun.argv;
assert(source && helper && isAbsolute(source) && isAbsolute(helper) && !extra.length,
  "usage: bun door-resume.ts /abs/codedive /abs/bench/c01-runner/pty.ts");
function isolated() {
  assert(process.platform === "linux" && process.pid > 1 && process.ppid === 1 &&
    /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "requires private Linux PID namespace with init");
}
isolated();
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const root = realpathSync(mkdtempSync("/tmp/cd-s23-")), binary = join(root, "client");
const state = join(root, "agent"), home = join(root, "home"), cwd = join(root, "project");
const doorSocket = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const prompt = "Keep this turn through manager loss", next = "Check the next turn after recovery";
const first = "Before manager loss", middle = " and after manager loss", last = " and a saved ending";
const answer = first + middle + last, nextAnswer = "Next turn completed once";
const encoder = new TextEncoder(), faults: unknown[] = [];
let allowed = 1, posts = 0, closing = false;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;

const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code;
const missing = (e: unknown) => ["ENOENT", "ESRCH"].includes(errorCode(e) ?? "");
function present<T>(read: () => T): T | undefined {
  try { return read(); } catch (e) { if (!missing(e)) throw e; }
}
async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 8000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (!closing && faults.length) throw faults[0];
    const value = await read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, label + " timed out at POST " + posts);
    await Bun.sleep(15);
  }
}
async function bounded<T>(work: Promise<T>, label: string, ms = 3500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}

type Room = { activeSessionId: string; pid: number; socket: string };
type Roster = { pid: number; sessions: Room[] };
function exchange(path: string, command: string): Promise<unknown> {
  assert(path.startsWith(state + "/"), "control socket is outside the fixture");
  return new Promise((resolve, reject) => {
    const connection = createConnection({ path }).setEncoding("utf8");
    let data = "";
    connection.setTimeout(1500, () => {
      connection.destroy();
      resolve(undefined);
    });
    connection.once("connect", () => connection.write(command));
    connection.on("data", (part: string) => {
      try {
        data += part;
        assert(data.length <= 16384, "oversized fixture control reply");
        const end = data.indexOf("\n");
        if (end < 0) return;
        resolve(JSON.parse(data.slice(0, end)));
      } catch (error) { reject(error); }
      connection.destroy();
    });
    connection.once("error", error => {
      if (["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(errorCode(error) ?? "")) resolve(undefined);
      else reject(error);
    });
    connection.once("close", () => resolve(undefined));
  });
}
function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 && value !== process.pid;
}
function readRoom(room: Room): Room {
  assert(room && isPid(room.pid) && typeof room.activeSessionId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(room.activeSessionId) &&
    typeof room.socket === "string" && room.socket === join(state, basename(room.socket)) &&
    /^chat-[0-9a-f]{64}\.sock$/.test(basename(room.socket)), "invalid fixture worker identity");
  return room;
}
async function roster(): Promise<Roster | undefined> {
  const answer = await exchange(doorSocket, JSON.stringify({ op: "list", cwd }) + "\n") as Roster | undefined;
  if (!answer) return;
  assert(isPid(answer.pid) && Array.isArray(answer.sessions) && answer.sessions.length <= 1, "invalid fixture roster");
  answer.sessions.forEach(readRoom);
  assert(answer.sessions[0]?.pid !== answer.pid, "manager and worker must be distinct");
  return answer;
}

function image(path: string) {
  const info = statSync(path, { bigint: true });
  return info.dev + ":" + info.ino;
}
type Identity = { pid: number; start: string; role: "manager" | "worker" };
function proc(pid: number) {
  const raw = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (raw === undefined) return;
  const end = raw.lastIndexOf(") "), info = raw.slice(end + 2).trim().split(/\s+/);
  assert(raw.startsWith(pid + " (") && end > 0 && /^\d+$/.test(info[19]!), "invalid process start identity");
  return { start: info[19]!, state: info[0]! };
}
function owned(pid: number, role: Identity["role"]): Identity {
  assert(isPid(pid), "invalid process ID");
  const entry = "/proc/" + pid, before = proc(pid);
  assert(before && !/^[ZXx]$/.test(before.state) && statSync(entry).uid === process.geteuid?.() &&
    image(entry + "/exe") === image(binary), "process is outside the staged fixture");
  const args = readFileSync(entry + "/cmdline", "utf8").split("\0");
  assert(role === "manager"
    ? args[1] === "--socket" && args[2] === doorSocket && args[3] === "serve" && args[4] === state
    : args[1] === "worker", "unexpected fixture process role");
  assert.equal(proc(pid)?.start, before.start, "process identity changed");
  return { pid, start: before.start, role };
}
function gone(identity: Identity): boolean {
  const now = proc(identity.pid);
  return now?.start !== identity.start || /^[ZXx]$/.test(now.state);
}
function killOwnedManager(manager: Identity, worker: Identity) {
  isolated();
  assert(manager.role === "manager" && worker.role === "worker" && manager.pid !== worker.pid);
  assert.deepEqual(owned(manager.pid, "manager"), manager);
  assert.deepEqual(owned(worker.pid, "worker"), worker);
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const fd = libc.symbols.pidfd_open(manager.pid, 0);
    assert(fd >= 0, "owned manager pidfd could not be opened");
    try {
      assert.deepEqual(owned(manager.pid, "manager"), manager);
      assert.equal(libc.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "owned manager signal failed");
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

type Frame = { type: string; seq: number; turn?: number; id?: string; pid?: number;
  state?: string; prompt?: string; text?: string; saved?: boolean; error?: string | null };
function observe(path: string) {
  const connection = createConnection({ path }).setEncoding("utf8");
  const frames: Frame[] = [];
  let pending = "";
  connection.on("error", error => { if (!closing) faults.push(error); });
  connection.on("close", () => { if (!closing) faults.push(new Error("worker event stream closed")); });
  connection.on("data", (part: string) => {
    try {
      pending += part;
      assert(pending.length <= 64 * 1024, "oversized worker event");
      for (;;) {
        const end = pending.indexOf("\n");
        if (end < 0) break;
        const frame = JSON.parse(pending.slice(0, end)) as Frame;
        pending = pending.slice(end + 1);
        const previous = frames.at(-1);
        assert(frames.length < 128 && Number.isSafeInteger(frame.seq) &&
          (previous ? frame.type !== "snapshot" && frame.seq === previous.seq + 1 : frame.type === "snapshot"),
          "gap, duplicate or replacement event stream");
        frames.push(frame);
      }
    } catch (error) { faults.push(error); }
  });
  return { connection, frames };
}

const active = (grid: string) => /^running\b/im.test(grid);
const idle = (grid: string) => /^idle\b/im.test(grid) && !/manager disconnected/i.test(grid);
const once = (grid: string, marker: string) => grid.split(marker).length === 2;
function display(resume?: string) {
  let grid = "", total = 0, closed = false;
  const screen = new TerminalScreen((frame: string) => { grid = frame; });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    if (total > 512 * 1024) return;
    total += bytes.length;
    try {
      assert(total <= 512 * 1024, "PTY output limit exceeded");
      screen.write(bytes, (reply: string) => { term.write(reply); });
    } catch (error) { faults.push(error); }
  } });
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([binary, "--socket", doorSocket, "ui", state, "--sync", "--local",
      String(server!.port), "--model", model, ...(resume ? ["--resume", resume] : [])], { cwd, env, terminal });
  } catch (error) { terminal.close(); throw error; }
  const alive = () => child.exitCode === null && !child.signalCode;
  return {
    draw(label: string, check: (frame: string) => boolean) {
      return wait(label, () => { assert(alive(), "display exited before " + label); return check(grid) ? true : undefined; });
    },
    send(keys: string) { assert(alive()); screen.input(); terminal.write(keys); },
    async quit() {
      this.send("\x04");
      assert.equal(await bounded(child.exited, "display detach"), 0);
      assert(!child.signalCode);
      terminal.close();
      closed = true;
    },
    async close() {
      if (!closed) terminal.close();
      closed = true;
      await bounded(child.exited, "display closeout");
    },
  };
}

function data(text: string, reason: string | null = null) {
  return "data: " + JSON.stringify({ id: "step23-fixture", model, choices: [{ index: 0,
    delta: { content: text }, finish_reason: reason }] }) + "\n\n";
}
const complete = (text: string) => data(text, "stop") + "data: [DONE]\n\n";
const sse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });
type Pair = [string, string];
const initialRows: Pair[] = [["user", prompt]], finishedRows: Pair[] = [...initialRows, ["assistant", answer]];
const followRows: Pair[] = [...finishedRows, ["user", next], ["assistant", nextAnswer]];
function history(path: string, id: string, rows: Pair[]) {
  const bytes = readFileSync(path);
  assert(bytes.length < 64 * 1024 && bytes.at(-1) === 10);
  const [header, ...log] = bytes.subarray(0, -1).toString("utf8").split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.id === id && header.cwd === cwd);
  const ids = new Set<string>([id]);
  let parent: string | null = null;
  assert.deepEqual(log.map(row => {
    assert(typeof row.id === "string" && !ids.has(row.id) && row.type === "message" && row.parentId === parent);
    ids.add(row.id);
    parent = row.id;
    if (row.message.role === "user") return ["user", row.message.content];
    assert(row.message.role === "assistant" && row.message.stopReason === "stop" &&
      row.message.content.length === 1 && row.message.content[0]?.type === "text");
    return ["assistant", row.message.content[0].text];
  }), rows, "missing or duplicate saved response");
  return bytes;
}

const screens: ReturnType<typeof display>[] = [];
let observer: Socket | undefined, room: Room | undefined, worker: Identity | undefined;
let oldManager: Identity | undefined, replacement: Identity | undefined, failure: unknown;
try {
  copyFileSync(realpathSync(source), binary, constants.COPYFILE_EXCL);
  chmodSync(binary, 0o700);
  for (const path of [state, home, cwd]) mkdirSync(path, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 64 * 1024,
    async fetch(request) {
      const index = posts++;
      try {
        assert(index < allowed && index < 2 && request.method === "POST" &&
          new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"), "unexpected provider POST");
        const body = await request.json();
        assert(body.model === model && body.stream === true && body.messages[0]?.role === "system");
        assert.deepEqual(body.messages.slice(1), (index === 0 ? initialRows : followRows.slice(0, 3))
          .map(([role, content]) => ({ role, content })), "model history changed across manager death");
        if (index === 1) return sse(complete(nextAnswer));
        return sse(new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; stream.enqueue(encoder.encode(data(first))); },
          cancel() { if (!closing && stream) faults.push(new Error("held provider stream was cancelled")); },
        }));
      } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
    },
  });
  const ui = display();
  screens.push(ui);
  await ui.draw("ready prompt", grid => grid.split("\n").includes("ready>"));
  ui.send(prompt + "\r");
  await ui.draw("held turn", grid => active(grid) && once(grid, prompt) && once(grid, first));
  const before = await wait("initial manager and worker", async () => {
    const list = await roster();
    return list?.sessions.length === 1 ? list : undefined;
  });
  room = before.sessions[0]!;
  worker = owned(room.pid, "worker");
  oldManager = owned(before.pid, "manager");
  const journal = join(sessions, room.activeSessionId + ".jsonl");
  const originalInode = image(journal), originalBytes = history(journal, room.activeSessionId, initialRows);
  const events = observe(room.socket);
  observer = events.connection;
  const seed = await wait("original stream snapshot", () => events.frames[0]);
  assert(seed.id === room.activeSessionId && seed.pid === worker.pid &&
    seed.state === "running" && seed.prompt === prompt && seed.text === first &&
    Number.isSafeInteger(seed.turn) && seed.turn! > 0 && posts === 1 && stream);

  killOwnedManager(oldManager, worker);
  await wait("old manager exited", () => gone(oldManager!) ? true : undefined);
  assert.deepEqual(owned(worker.pid, "worker"), worker);
  stream.enqueue(encoder.encode(data(middle)));
  await ui.draw("same display receives post-crash delta", grid => active(grid) && once(grid, first + middle));
  const recovered = await wait("manager replaced by the existing UI", async () => {
    // This socket query cannot start a manager, unlike the codedive list command.
    const list = await roster();
    return list && list.pid !== oldManager!.pid && list.sessions.length === 1 ? list : undefined;
  }, 12000);
  replacement = owned(recovered.pid, "manager");
  assert.deepEqual(recovered.sessions, [room], "replacement did not adopt the same live session");
  assert.deepEqual(owned(worker.pid, "worker"), worker);
  assert.equal(posts, 1);
  const held = stream;
  stream = undefined;
  held.enqueue(encoder.encode(complete(last)));
  held.close();
  await ui.draw("first answer once after automatic recovery", grid => idle(grid) && once(grid, prompt) && once(grid, answer));
  const saved = (turn: number) => events.frames.filter(frame => frame.type === "done" && frame.turn === turn);
  const done = await wait("original stream saved once", () => saved(seed.turn!).at(0));
  assert(done.saved === true && done.error == null && saved(seed.turn!).length === 1);
  assert.equal(events.frames.filter(frame => frame.type === "delta" && frame.turn === seed.turn)
    .reduce((text, frame) => text + frame.text, seed.text), answer);
  const finished = history(journal, room.activeSessionId, finishedRows);
  assert(finished.subarray(0, originalBytes.length).equals(originalBytes) && image(journal) === originalInode);

  allowed = 2;
  ui.send(next + "\r");
  const finalFrame = (grid: string) => idle(grid) && [prompt, answer, next, nextAnswer].every(marker => once(grid, marker));
  await ui.draw("same display completes next prompt", finalFrame);
  await wait("same stream completed both turns", () => events.frames.filter(frame => frame.type === "done").length >= 2 ? true : undefined);
  const finishes = events.frames.filter(frame => frame.type === "done");
  assert(finishes.length === 2 && finishes[0]?.turn === seed.turn && finishes[1]?.turn === seed.turn! + 1 &&
    finishes.every(frame => frame.saved === true && frame.error == null), "duplicate or missing saved events");
  const finalBytes = history(journal, room.activeSessionId, followRows);
  assert(finalBytes.subarray(0, finished.length).equals(finished) && image(journal) === originalInode);
  await ui.quit();

  const reattached = display(room.activeSessionId);
  screens.push(reattached);
  await reattached.draw("reattach shows the saved history once", finalFrame);
  assert.deepEqual(await roster(), recovered);
  assert.deepEqual(owned(worker.pid, "worker"), worker);
  assert.deepEqual(owned(replacement.pid, "manager"), replacement);
  assert.deepEqual(readdirSync(sessions), [basename(journal)]);
  assert(readFileSync(journal).equals(finalBytes) && image(journal) === originalInode);

  // A live screen must not countermand a user-requested shutdown.
  closing = true;
  observer.destroy();
  const stopped = await exchange(doorSocket, JSON.stringify({ op: "shutdown", cwd }) + "\n") as
    { shutdown?: boolean; stopped?: number } | undefined;
  assert(stopped?.shutdown === true && stopped.stopped === 1, "orderly shutdown failed");
  await wait("manager exited after shutdown", () => gone(replacement!) ? true : undefined);
  await wait("worker stopped after shutdown", () => gone(worker!) ? true : undefined);
  await Bun.sleep(450);
  assert.equal(await roster(), undefined, "screen restarted a deliberately closed manager");
  await reattached.quit();
} catch (error) {
  failure = error;
  throw error;
} finally {
  closing = true;
  observer?.destroy();
  try {
    await Promise.all(screens.map(screen => screen.close()));
    const activeDoor = await roster();
    if (activeDoor) {
      const owner = owned(activeDoor.pid, "manager");
      for (const entry of activeDoor.sessions) owned(entry.pid, "worker");
      const stopped = (await exchange(doorSocket, JSON.stringify({ op: "shutdown", cwd }) + "\n")) as
        { shutdown?: boolean } | undefined;
      assert(stopped?.shutdown === true, "manager did not accept orderly shutdown");
      await wait("manager stopped", () => gone(owner) ? true : undefined, 5000);
    } else if (room && worker && !gone(worker)) {
      assert.deepEqual(owned(worker.pid, "worker"), worker);
      const control = join(state, basename(room.socket).replace(/^chat-/, "ctl-"));
      const stopped = await exchange(control, "!") as Room | undefined;
      assert(stopped?.pid === worker.pid && stopped.activeSessionId === room.activeSessionId,
        "owned orphan worker did not acknowledge orderly shutdown");
    }
    if (worker) await wait("worker stopped", () => gone(worker!) ? true : undefined, 5000);
    assert(!present(() => lstatSync(doorSocket)) || !await roster(), "fixture manager still reachable");
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    if (!failure) throw error;
    console.error("Fixture cleanup unconfirmed. Remove the disposable container.");
  } finally {
    if (server) await bounded(Promise.resolve(server.stop(true)), "provider closeout");
  }
}
if (faults.length) throw faults[0];
assert.equal(posts, 2, "duplicate provider request through closeout");
console.log(JSON.stringify({ managerReplaced: true, sameWorker: true, continuousEvents: true,
  firstResultPersistedOnce: true, nextPromptSaved: true, reattachedHistory: true, cleanShutdown: true, providerPosts: posts }));
