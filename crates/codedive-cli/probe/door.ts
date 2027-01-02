// Run directly under a disposable Linux PID namespace init, e.g. with docker run --init.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , source, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && source && isAbsolute(source) && (!option || option === "--extended") &&
  !extra.length, "usage: bun door.ts /absolute/client [--extended]");
const initNames = /^(docker-init|tini|catatonit|dumb-init|podman-init)$/;
function isolated() {
  assert(process.pid > 1 && process.ppid === 1 && initNames.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "requires a disposable private PID namespace with init");
}
isolated();
const extended = option === "--extended", model = "test-model";
const root = realpathSync(mkdtempSync("/tmp/cd-door-")), home = join(root, "home");
const images = new Set<string>(), faults: unknown[] = [];
const handles = new Set<ReturnType<typeof launch>>();
const sockets = new Set<ReturnType<typeof createConnection>>();
const remembered = new Map<string, Identity>();
const encoder = new TextEncoder(), release = Promise.withResolvers<void>();
const prompts = new Map([
  ["hold the first session", { prefix: "held Ω\n", answer: "held Ω\nresumed 文", hold: true, count: 0 }],
  ["check the other session", { prefix: "", answer: "second chat works", hold: false, count: 0 }],
]);

function readPresent<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function proc(pid: number) {
  const stat = readPresent(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (stat === undefined) return;
  const end = stat.lastIndexOf(") "), fields = stat.slice(end + 2).trim().split(/\s+/);
  assert(stat.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]), "invalid process stat");
  return { pid, state: fields[0], parent: Number(fields[1]), start: fields[19] };
}

function image(path: string) {
  const stat = statSync(path, { bigint: true });
  return stat.dev + ":" + stat.ino;
}
const liveImage = (pid: number) => readPresent(() => image("/proc/" + pid + "/exe"));
type Identity = NonNullable<ReturnType<typeof proc>> & { image: string };
const identityKey = (row: Identity) => row.pid + ":" + row.start;
const gone = (row: Identity) => proc(row.pid)?.start !== row.start;

function owned(pid: number, expected?: string): Identity {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid, "invalid fixture process number");
  const id = proc(pid), actual = liveImage(pid);
  assert(id && !["Z", "X", "x"].includes(id.state) && proc(pid)?.start === id.start &&
    actual && images.has(actual) && (!expected || expected === actual), "process ownership or birth mismatch");
  const result = { ...id, image: actual };
  remembered.set(identityKey(result), result);
  return result;
}

function same(row: Identity) {
  assert.equal(owned(row.pid, row.image).start, row.start, "process identity changed");
}

function imageProcesses() {
  return readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).map(Number).filter(pid => {
    try { return images.has(liveImage(pid) ?? ""); }
    catch (error) {
      if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  });
}

async function bounded<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function until<T>(label: string, check: () => T | undefined | Promise<T | undefined>, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = await check();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}

function stage(path: string) {
  copyFileSync(source, path);
  chmodSync(path, 0o700);
  const fingerprint = image(path);
  images.add(fingerprint);
  return fingerprint;
}

function scope(name: string, port: number) {
  const base = join(root, name), state = join(base, "state"), cwd = join(base, "project");
  for (const dir of [base, state, cwd]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model }));
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: "http://127.0.0.1:" + port + "/v1", api: "openai-completions", apiKey: "",
    models: [{ id: model, name: model, contextWindow: 200000, maxTokens: 8000 }],
  } } }));
  return { state, cwd, door: join(state, "door.sock"), port };
}
type Scope = ReturnType<typeof scope>;
const client = join(root, "client");

function launch(state: Scope, args: string[], executable = client) {
  const child = Bun.spawn([executable, "--socket", state.door, ...args], {
    cwd: state.cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: { HOME: home, CODEDIVE_HOME: state.state, TMPDIR: root, XDG_RUNTIME_DIR: root, PI_OFFLINE: "1",
      PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  handles.add(child);
  void child.exited.then(() => handles.delete(child), error => faults.push(error));
  return child;
}

async function call(state: Scope, args: string[]) {
  const child = launch(state, args);
  const [code, stdout] = await bounded(Promise.all([child.exited, new Response(child.stdout).text()]), 8000, args[0]);
  assert(code === 0 && !child.signalCode, args[0] + " did not exit successfully");
  return stdout;
}

type Room = { id: string; socket: string; process: Identity };
async function open(state: Scope, door: Identity): Promise<Room> {
  const reply = JSON.parse(await call(state, ["open", "--json"]));
  assert(typeof reply.activeSessionId === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(reply.activeSessionId) &&
    typeof reply.socket === "string" && reply.socket.length, "invalid session admission");
  const process = owned(reply.pid, door.image);
  assert.equal(process.parent, door.pid, "new session is not a child of the serving door");
  return { id: reply.activeSessionId, socket: reply.socket, process };
}

type Roster = { pid: number; sessions: (string | { id?: string; sessionId?: string; activeSessionId?: string; pid?: number })[] };
async function list(state: Scope): Promise<Roster> {
  const reply = JSON.parse(await call(state, ["list", "--json"]));
  assert(Number.isSafeInteger(reply.pid) && Array.isArray(reply.sessions), "invalid door roster");
  return reply;
}

function roster(reply: Roster, rooms: Room[]) {
  const ids = reply.sessions.map(row => typeof row === "string" ? row : row.id ?? row.sessionId ?? row.activeSessionId);
  assert.deepEqual(ids.sort(), rooms.map(room => room.id).sort(), "door roster lost or added a session");
  for (const room of rooms) {
    const details = reply.sessions.find(row => typeof row === "object" &&
      (row.id ?? row.sessionId ?? row.activeSessionId) === room.id);
    if (details && typeof details === "object" && details.pid !== undefined) assert.equal(details.pid, room.process.pid);
    same(room.process);
  }
}

function doorConnect(path: string) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ path });
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("error", () => { socket.destroy(); resolve(false); });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
  });
}

async function foreground(state: Scope, executable = client) {
  const child = launch(state, ["serve", state.state, "--local", String(state.port), "--model", model], executable);
  await until("foreground door listener", async () => {
    assert(child.exitCode === null && !child.signalCode, "foreground door exited early");
    return await bounded(doorConnect(state.door), 500, "door socket readiness") ? true : undefined;
  });
  const reply = await list(state);
  assert.equal(reply.pid, child.pid, "foreground socket belongs to another process");
  roster(reply, []);
  return { child, door: owned(reply.pid, image(executable)) };
}

function killDetachedDoor(door: Identity) {
  isolated();
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const fd = libc.symbols.pidfd_open(door.pid, 0);
    assert(fd >= 0, "could not open the owned door pidfd");
    try {
      same(door);
      assert.equal(libc.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "SIGKILL failed for owned door");
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

type Frame = { type: string; seq?: number; text?: string; id?: string; pid?: number; turn?: number;
  saved?: boolean; error?: string | null };
async function attach(room: Room) {
  const socket = createConnection({ path: room.socket }), decoder = new TextDecoder("utf-8", { fatal: true });
  const frames: Frame[] = [], replies: Frame[] = [];
  let pending = "", text = "", seq = -1;
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", error => faults.push(error));
  socket.on("data", (data: Uint8Array) => {
    try {
      const lines = (pending + decoder.decode(data, { stream: true })).split("\n");
      pending = lines.pop()!;
      assert(pending.length < 65536, "oversized session frame");
      for (const line of lines) {
        const frame: Frame = JSON.parse(line);
        if (!frames.length) assert.equal(frame.type, "snapshot");
        if (frame.seq === undefined) { replies.push(frame); continue; }
        assert(Number.isSafeInteger(frame.seq) && frame.seq >= 0 &&
          (frame.type === "snapshot" ? frame.seq >= seq : frame.seq > seq), "session event order");
        frames.push(frame);
        seq = frame.seq;
        if (frame.type === "snapshot") {
          assert(frame.id === room.id && frame.pid === room.process.pid && typeof frame.text === "string");
          text = frame.text;
        }
        if (frame.type === "start") text = "";
        if (frame.type === "delta") { assert(typeof frame.text === "string"); text += frame.text; }
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  await until("session snapshot", () => frames[0]);
  return { socket, frames, replies, text: () => text,
    send: (prompt: string) => socket.write(JSON.stringify({ type: "prompt", text: prompt }) + "\n") };
}

function visible(content: unknown) {
  return typeof content === "string" ? content : Array.isArray(content) ? content.map(part => part?.text ?? "").join("") : "";
}

function persisted(state: Scope, room: Room, prompt: string, answer: string) {
  const raw = readFileSync(join(state.state, "sessions", room.id + ".jsonl"), "utf8");
  assert(raw.endsWith("\n"), "session file has a partial final row");
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.id === room.id);
  const messages = rows.filter(row => row.type === "message").map(row => [row.message.role, visible(row.message.content)]);
  assert.deepEqual(messages, [["user", prompt], ["assistant", answer]], "durable answer after door interruption");
}

async function accepted(peer: Awaited<ReturnType<typeof attach>>, prompt: string) {
  peer.send(prompt);
  const reply = await until("accepted prompt", () => peer.replies[0]);
  assert(reply.type === "accepted" && Number.isSafeInteger(reply.turn));
  return reply.turn!;
}

async function complete(peer: Awaited<ReturnType<typeof attach>>, turn: number, answer: string) {
  const done = await until("durable session completion", () => peer.frames.find(frame => frame.type === "done" && frame.turn === turn));
  assert(done.saved === true && done.error === null && peer.text() === answer, "session did not settle its exact response");
}

async function shutdown(state: Scope, door: Identity, rooms: Room[]) {
  await call(state, ["shutdown", "--force"]);
  await until("force shutdown and init reaping", () => [door, ...rooms.map(room => room.process)].every(gone) ? true : undefined, 15000);
}
async function updateCase(mode: "replace" | "delete", port: number) {
  const state = scope(mode, port), bin = join(root, mode + "-bin");
  mkdirSync(bin, { mode: 0o700 });
  const path = join(bin, "codedive"), pinned = stage(path);
  const { door } = await foreground(state, path);
  if (mode === "replace") {
    const replacement = join(bin, "update");
    assert.notEqual(stage(replacement), pinned);
    renameSync(replacement, path);
  } else rmSync(bin, { recursive: true, force: true });
  const room = await open(state, door), peer = await attach(room);
  assert.equal(room.process.image, pinned, "new session launched a different executable image after update");
  peer.socket.destroy();
  await shutdown(state, door, [room]);
}

let mock: ReturnType<typeof Bun.serve> | undefined;
const data = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
const header = { id: "fixture-door", object: "chat.completion.chunk", model };
const delta = (text: string) => data({ ...header, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
try {
  mkdirSync(home, { mode: 0o700 });
  const clientImage = stage(client);
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), last = body.messages.at(-1);
      assert(body.model === model && body.stream === true && last.role === "user");
      const plan = prompts.get(visible(last.content));
      assert(plan && plan.count === 0, "unexpected provider prompt or replay");
      plan.count++;
      const preview = plan.hold ? [plan.prefix.slice(0, 2), plan.prefix.slice(2)] : [];
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (preview.length) {
            if (preview.length === 1) await Bun.sleep(20);
            controller.enqueue(encoder.encode(delta(preview.shift()!)));
            return;
          }
          if (plan.hold) await release.promise;
          controller.enqueue(encoder.encode(delta(plan.answer.slice(plan.prefix.length)) +
            data({ ...header, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });

  const state = { ...scope("main", mock.port), door: join(root, "selected.sock") };
  const first = await foreground(state);
  let door = first.door;
  const one = await open(state, door), two = await open(state, door), rooms = [one, two];
  assert(one.id !== two.id && one.process.pid !== two.process.pid);
  // Same ID in two roots, with the manager socket in neither directory.
  const shadow = scope("shadow", mock.port);
  const selected = { ...shadow, door: state.door };
  const journal = (s: Scope) => join(s.state, "sessions", one.id + ".jsonl");
  mkdirSync(join(shadow.state, "sessions"), { mode: 0o700 });
  copyFileSync(journal(state), journal(shadow));
  const original = readFileSync(journal(state));
  for (const [path, args, status] of [
    [state.door, ["rename", one.id, "--json"], 2], [state.door, ["rename", one.id, "--"], 2],
    [state.door, ["list", "--all"], 2], ["--bad", ["list", "--all", "--json"], 2],
    [join(root, "missing.sock"), ["rename", one.id, "wrong"], 1],
  ] as const) {
    const denied = launch({ ...state, door: path }, [...args]);
    assert.equal(await denied.exited, status);
    assert.equal(await new Response(denied.stdout).text(), "");
    assert.deepEqual(readFileSync(journal(state)), original);
  }
  assert.equal(await call(selected, ["rename", one.id, "--", "--json"]), "--json\n");
  const renamed = JSON.parse(await call(selected, ["rename", one.id, "selected", "--json"]));
  assert.equal(renamed.command, "name");
  const inventory = JSON.parse(await call(selected, ["list", "--all", "--json"]));
  assert.equal(inventory.sessions.find((s: any) => s.activeSessionId === one.id).name, "selected");
  assert.deepEqual(readFileSync(journal(shadow)), original);
  const initial = await list(state);
  assert.equal(initial.pid, door.pid);
  roster(initial, rooms);
  const view = await attach(one), other = await attach(two);
  const prompt = "hold the first session", hold = prompts.get(prompt)!;
  const turn = await accepted(view, prompt);
  await until("actual held provider partial", () => view.text() === hold.prefix ? true : undefined);

  const cycles = extended ? 20 : 1;
  for (let i = 0; i < cycles; i++) {
    const previous = door;
    assert(rooms.every(room => room.process.pid !== previous.pid), "door PID matched a surviving session");
    rooms.forEach(room => same(room.process));
    if (i === 0) { same(previous); first.child.kill("SIGKILL"); }
    else killDetachedDoor(previous);
    const replacement = list(state);
    const interrupted = i === 0 ? bounded(first.child.exited, 3000, "foreground door death").then(() => release.resolve()) : undefined;
    const [reply] = await Promise.all([replacement, interrupted]);
    door = owned(reply.pid, clientImage);
    assert.notEqual(identityKey(door), identityKey(previous), "list did not start a replacement door");
    roster(reply, rooms);
    await until("killed door was reaped", () => gone(previous) ? true : undefined);
    if (i === 0) {
      assert.equal(first.child.signalCode, "SIGKILL");
      await complete(view, turn, hold.answer);
      persisted(state, one, prompt, hold.answer);
      const next = "check the other session", answer = prompts.get(next)!.answer;
      await complete(other, await accepted(other, next), answer);
      persisted(state, two, next, answer);
    }
  }
  await call(state, ["stop", two.id]);
  await until("stopped session was reaped", () => gone(two.process) ? true : undefined, 15000);
  const left = await list(state);
  assert.equal(left.pid, door.pid);
  roster(left, [one]);
  const restored = await attach(one);
  assert.equal(restored.text(), hold.answer);
  await shutdown(state, door, [one]);

  const race = scope("race", mock.port);
  const starters = await Promise.all(Array.from({ length: 10 }, async () => {
    const reply = await list(race);
    roster(reply, []);
    return owned(reply.pid, clientImage);
  }));
  const only = starters[0];
  assert.equal(new Set(starters.map(identityKey)).size, 1, "parallel first clients observed different doors");
  assert.deepEqual(imageProcesses(), [only.pid], "parallel first clients left extra door processes");
  await shutdown(race, only, []);
  if (extended) for (const mode of ["replace", "delete"] as const) await updateCase(mode, mock.port);
  await until("all recorded Codedive processes reaped", () =>
    [...remembered.values()].every(gone) && imageProcesses().length === 0 ? true : undefined, 15000);
  assert([...prompts.values()].every(plan => plan.count === 1));
  console.log(JSON.stringify({ door_restarts: cycles, live_sessions_retained: 2, racing_first_clients: 10,
    replacement_cases: extended ? 2 : 0, provider_posts: 2 }));
} finally {
  release.resolve();
  for (const socket of sockets) socket.destroy();
  const settlements = await Promise.allSettled([...handles].map(async child => {
    try {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      await bounded(child.exited, 2500, "fixture child reaping");
    } finally { child.unref(); }
  }));
  try { if (mock) await bounded(Promise.resolve(mock.stop(true)), 2000, "mock shutdown"); }
  finally {
    if (settlements.every(row => row.status === "fulfilled") && imageProcesses().length === 0 &&
      [...remembered.values()].every(gone)) rmSync(root, { recursive: true, force: true });
    else console.error("Preserved private fixture state for the disposable namespace to close out.");
  }
}
