// Step 21 row 38. Run in a disposable Linux namespace with only loopback and the signed strace on PATH.
import assert from "node:assert/strict";
import { dlopen, ptr } from "bun:ffi";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync,
  statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";

const [, , supplied, ...extra] = Bun.argv, tracer = Bun.which("strace");
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length && tracer &&
  isAbsolute(tracer), "usage: bun finish.ts /absolute/client (Linux with strace required)");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-finish-"));
const state = join(root, "state"), home = join(root, "home"), cwd = join(root, "project"), socket = join(state, "door.sock");
const managerLog = join(root, "manager"), uiLog = join(root, "ui");
const model = "mock", prompt = "Answer the synthetic durability control";
const prefix = "The fixture answer is ", marker = "done38-" + crypto.randomUUID().slice(0, 8), answer = prefix + marker;
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root, PI_OFFLINE: "1",
  PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const command = (...args: string[]) => [binary, "--socket", socket, ...args];
const c = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  clock_gettime: { args: ["i32", "ptr"], returns: "i32" },
}).symbols;
const timespec = new BigInt64Array(2), faults: unknown[] = [];
function realtime() {
  assert.equal(c.clock_gettime(0, ptr(timespec)), 0);
  return timespec[0] * 1000000n + timespec[1] / 1000n;
}

async function bound<T>(task: Promise<T>, label: string, ms = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function until<T>(label: string, ready: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  do {
    if (faults.length) throw new Error("synthetic provider or terminal failed", { cause: faults[0] });
    const value = ready();
    if (value !== undefined) return value;
    await Bun.sleep(4);
  } while (performance.now() < end);
  throw Error(label + " timed out");
}
async function readyLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "manager exited before readiness");
      pending += decoder.decode(value, { stream: true });
      const end = pending.indexOf("\n");
      if (end >= 0) return JSON.parse(pending.slice(0, end));
      assert(pending.length < 4096, "oversized readiness line");
    }
  } finally { reader.releaseLock(); }
}

function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function processInfo(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  const stat = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!stat) return;
  const end = stat.lastIndexOf(") "), fields = stat.slice(end + 2).trim().split(/\s+/);
  assert(stat.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]));
  return { pid, parent: +fields[1], birth: fields[19], state: fields[0] };
}
type Owned = NonNullable<ReturnType<typeof processInfo>>;
const live = (row: Owned | undefined) => row && !["Z", "X", "x"].includes(row.state);
const sameLive = (row: Owned) => { const now = processInfo(row.pid); return now?.birth === row.birth && live(now); };
const identity = (row: Owned) => row.pid + ":" + row.birth;
function image(path: string) {
  const row = statSync(path, { bigint: true });
  return row.dev + ":" + row.ino;
}
const executable = image(binary), roots = new Map<number, Owned>(), recorded = new Map<string, Owned>();
function tree(seeds: Owned[]) {
  const owned = new Map(seeds.filter(sameLive).map(p => [p.pid, p]));
  const table = readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).map(name => processInfo(+name))
    .filter((row): row is Owned => Boolean(live(row)));
  for (;;) {
    const size = owned.size;
    for (const row of table) {
      const parent = owned.get(row.parent);
      if (parent && sameLive(parent) && !owned.has(row.pid)) owned.set(row.pid, row);
    }
    if (owned.size === size) return owned;
  }
}
function target(tree: Map<number, Owned>, pid: number, role: string) {
  const result = tree.get(pid);
  assert(result && sameLive(result) && image("/proc/" + pid + "/exe") === executable, "unproven owned " + role);
  return result;
}
function argv(row: Owned) {
  return present(() => readFileSync("/proc/" + row.pid + "/cmdline", "utf8"))?.split("\0") ?? [];
}
function kill(row: Owned) {
  if (!sameLive(row)) return false;
  const fd = c.pidfd_open(row.pid, 0);
  if (fd < 0) { assert(!sameLive(row), "owned pidfd unavailable"); return false; }
  try {
    if (!sameLive(row)) return false;
    const result = c.pidfd_send_signal(fd, 9, null, 0);
    assert(result === 0 || !sameLive(row), "owned crash signal failed");
    return result === 0;
  } finally { c.close(fd); }
}

function traced(path: string, calls: string, args: string[]) {
  return [tracer!, "-ff", "-ttt", "-T", "-yy", "-x", "-qq", "-s", "4096", "-e", "trace=" + calls, "-o", path, "--", ...args];
}
function recordRoot(pid: number) {
  const row = processInfo(pid);
  assert(row && row.parent === process.pid && live(row), "launcher must be the fixture's child");
  roots.set(pid, row);
  return row;
}
function launchDoor(port: number, trace: boolean) {
  const args = command("serve", state, "--local", String(port), "--model", model);
  const child = Bun.spawn(trace ? traced(managerLog, "write,pwrite64,fsync,fdatasync", args) : args,
    { env, cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  return { child, root: recordRoot(child.pid) };
}
const finished = (frame: string) => {
  const rows = frame.split("\n");
  return rows.includes(answer) && rows.some(row => /^idle\b/i.test(row)) && !rows.some(row => /^running\b/i.test(row));
};
function launchUI(port: number, id?: string) {
  let grid = "", seen = 0, finishAt: bigint | undefined;
  const screen = new TerminalScreen(frame => { grid = frame; if (finished(frame)) finishAt ??= realtime(); });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(_, chunk) {
    try {
      seen += chunk.byteLength;
      assert(seen <= 512 * 1024, "excessive fixture terminal output");
      screen.write(chunk, reply => terminal.write(reply));
    } catch (error) { faults.push(error); }
  } });
  const args = command("ui", state, "--local", String(port), "--model", model, "--sync", ...(id ? ["--resume", id] : []));
  const child = Bun.spawn(id ? args : traced(uiLog, "write", args), { cwd, env, terminal });
  return { child, root: recordRoot(child.pid), terminal, grid: () => grid, finishedAt: () => finishAt,
    send(keys: string) { screen.input(); assert.equal(terminal.write(keys), Buffer.byteLength(keys)); } };
}
async function list() {
  const child = Bun.spawn(command("list", "--json"), { env, cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  try {
    const [code, stdout] = await bound(Promise.all([child.exited, new Response(child.stdout).text()]), "private roster");
    assert.equal(code, 0);
    const row = JSON.parse(stdout);
    assert(Array.isArray(row.sessions) && row.sessions.length === 1);
    const session = row.sessions[0];
    assert(Number.isSafeInteger(row.pid) && Number.isSafeInteger(session.pid) &&
      typeof session.activeSessionId === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(session.activeSessionId));
    return { door: row.pid, session: session.pid, id: session.activeSessionId as string };
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await bound(child.exited, "owned roster closeout", 2000);
  }
}

function micros(word: string) {
  const [seconds, fraction] = word.split(".");
  return BigInt(seconds) * 1000000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}
function traceRows(path: string) {
  return readFileSync(path, "utf8").split("\n").flatMap(line => {
    const match = /^(\d+\.\d+)\s+(.*?)\s+<(\d+\.\d+)>\s*$/.exec(line);
    return match ? [{ at: micros(match[1]), end: micros(match[1]) + micros(match[3]), call: match[2] }] : [];
  });
}
function decodeStrace(text: string) {
  const escapes: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, v: 11, a: 7, "\\": 92, '"': 34 };
  const bytes: number[] = [];
  for (let pos = 0; pos < text.length; pos++) {
    if (text[pos] !== "\\") { bytes.push(text.charCodeAt(pos)); continue; }
    const rest = text.slice(++pos), numeric = /^(?:x([0-9a-f]{2})|([0-7]{1,3}))/i.exec(rest);
    if (numeric) { bytes.push(parseInt(numeric[1] ?? numeric[2], numeric[1] ? 16 : 8)); pos += numeric[0].length - 1; }
    else { assert(escapes[text[pos]] !== undefined, "unknown strace string escape"); bytes.push(escapes[text[pos]]); }
  }
  return Uint8Array.from(bytes);
}
function durability(session: Owned, screen: Owned, tty: string, journal: string, observed: bigint) {
  const rows = traceRows(managerLog + "." + session.pid), destination = "<" + journal + ">";
  const at = rows.findIndex(row => /^(?:pwrite64|write)\(\d+</.test(row.call) &&
    row.call.includes(destination) && row.call.includes(marker) && /\)\s+=\s+[1-9]\d*$/.test(row.call));
  assert(at >= 0, "no successful synthetic answer write on the exact journal descriptor");
  const fd = /^(?:pwrite64|write)\((\d+)</.exec(rows[at].call)![1];
  const sync = rows.slice(at + 1).find(row => (row.call.startsWith("fsync(" + fd + destination + ")") ||
    row.call.startsWith("fdatasync(" + fd + destination + ")")) && /\)\s+=\s+0$/.test(row.call));
  assert(sync && sync.at >= rows[at].end - 2n, "no completed transcript sync after the answer write");

  let entered = 0n, painted: bigint | undefined;
  const replay = new TerminalScreen(frame => { if (finished(frame)) painted ??= entered; });
  for (const row of traceRows(uiLog + "." + screen.pid)) {
    const write = /^write\(\d+<(.+?)>,\s*"((?:[^"\\]|\\.)*)",\s*\d+\)\s+=\s+([1-9]\d*)$/.exec(row.call);
    if (!write || !(write[1] === tty || write[1].startsWith(tty + "<char "))) continue;
    const count = Number(write[3]), bytes = decodeStrace(write[2]);
    assert(bytes.length >= count, "truncated traced terminal write");
    entered = row.at;
    replay.write(bytes.subarray(0, count));
  }
  assert(painted !== undefined && sync.end + 2n <= painted && painted <= observed,
    "sync return did not precede the completed idle-and-answer terminal write");
  return Number(painted - sync.end);
}

const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const chunk = (content: string, finish_reason: string | null = null) =>
  data({ id: "fixture-finish", model, choices: [{ index: 0, delta: content ? { content } : {}, finish_reason }] });
let provider: ReturnType<typeof Bun.serve> | undefined, stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let first: ReturnType<typeof launchUI> | undefined, reopened: ReturnType<typeof launchUI> | undefined;
let posts = 0, complete = false;
try {
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    for (const name of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"])
      assert(!lstatSync(join(dir, name), { throwIfNoEntry: false }), "unexpected ambient context in fixture ancestry");
    if (dir === dirname(dir)) break;
  }
  for (const dir of [state, home, cwd]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), "{}", { mode: 0o600 });
  provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(++posts === 1 && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json();
      assert(body.model === model && body.stream === true && body.messages.at(-1)?.content === prompt);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller; controller.enqueue(new TextEncoder().encode(chunk(prefix)));
      } }), { headers: { "content-type": "text/event-stream" } });
    } catch { faults.push(new Error("unexpected fixture provider request")); return new Response(null, { status: 400 }); }
  } });
  const door = launchDoor(provider.port, true);
  const ready = await bound(readyLine(door.child.stdout), "traced manager ready");
  first = launchUI(provider.port);
  await until("initial prompt", () => first!.grid().split("\n").includes("ready>") ? true : undefined);
  const room = await list();
  assert(ready.ready === true && room.door === ready.pid);
  const managerTree = tree([door.root]), ownerTree = tree([first.root]);
  const manager = target(managerTree, room.door, "manager"), session = target(managerTree, room.session, "session");
  const owner = [...ownerTree.values()].find(row => row.parent === first!.root.pid && argv(row).slice(1, 4).join("\0") ===
    ["--socket", socket, "ui"].join("\0"));
  assert(owner);
  target(ownerTree, owner.pid, "UI owner");
  const screen = [...ownerTree.values()].find(row => row.parent === owner.pid && argv(row)[1] === "__screen");
  assert(screen);
  target(ownerTree, screen.pid, "screen");
  const tty = readlinkSync("/proc/" + screen.pid + "/fd/1");
  assert(/^\/dev\/pts\/\d+$/.test(tty), "owned screen lacks a PTY slave");

  first.send(prompt + "\r");
  await until("visible running answer before completion", () => {
    const rows = first!.grid().split("\n");
    return rows.some(row => /^running\b/i.test(row)) && rows.includes(prefix.trimEnd()) ? true : undefined;
  });
  assert(stream);
  stream.enqueue(new TextEncoder().encode(chunk(marker) + chunk("", "stop") + "data: [DONE]\n\n"));
  stream.close();
  const observed = await until("live idle screen with exact answer", first.finishedAt);

  const crashTree = tree([door.root, first.root]), crashRoots = new Set([door.root.pid, first.root.pid]);
  const critical = [session, owner, manager, screen];
  assert(critical.every(row => crashTree.get(row.pid)?.birth === row.birth), "old run ancestry changed before crash");
  const owned = [...critical, ...[...crashTree.values()].filter(row => !crashRoots.has(row.pid) && !critical.some(p => p.pid === row.pid))];
  for (const row of owned) recorded.set(identity(row), row);
  assert(kill(session), "the observed session was not crashed");
  const killed = 1 + owned.slice(1).map(kill).filter(Boolean).length;
  assert(killed >= 2, "did not crash the old run");
  await until("crashed process births have no live members", () => owned.every(row => !sameLive(row)) ? true : undefined);
  await bound(Promise.all([door.child.exited, first.child.exited]), "strace log closeout");
  first.terminal.close();

  const journal = join(state, "sessions", room.id + ".jsonl"), before = readFileSync(journal, "utf8");
  assert(before.endsWith("\n"));
  const rows = before.slice(0, -1).split("\n").map(line => JSON.parse(line));
  const final = rows.at(-1)?.message;
  assert(rows[0].id === room.id && rows[0].version === 3 && final?.role === "assistant" && final.stopReason === "stop" &&
    final.content.filter((block: { type: string }) => block.type === "text").map((block: { text: string }) => block.text).join("") === answer,
    "journal lacks the exact finished answer");
  const gap = durability(session, screen, tty, journal, observed);

  const replacement = launchDoor(provider.port, false);
  const nextReady = await bound(readyLine(replacement.child.stdout), "replacement manager ready");
  reopened = launchUI(provider.port, room.id);
  await until("fresh resume shows the saved answer", () => {
    const rows = reopened!.grid().split("\n");
    return rows.includes(answer) && rows.includes("ready>") && !rows.some(row => /^running\b/i.test(row)) ? true : undefined;
  });
  const next = await list(), replacementTree = tree([replacement.root]);
  const newSession = target(replacementTree, next.session, "resumed session");
  assert(nextReady.ready === true && next.door === replacement.child.pid && next.id === room.id &&
    identity(newSession) !== identity(session) && posts === 1 && readFileSync(journal, "utf8") === before,
    "resume replayed the request, changed the journal or reused the former session");
  reopened.send("\x04");
  assert.equal(await bound(reopened.child.exited, "resumed UI exit"), 0);
  reopened.terminal.close();
  const shutdown = Bun.spawn(command("shutdown", "--force"), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try { assert.equal(await bound(shutdown.exited, "replacement shutdown"), 0); }
  finally {
    if (shutdown.exitCode === null && !shutdown.signalCode) shutdown.kill("SIGKILL");
    await bound(shutdown.exited, "owned shutdown closeout", 2000);
  }
  assert.equal(await bound(replacement.child.exited, "replacement door exit"), 0);
  await until("replacement session stopped", () => !sameLive(newSession) ? true : undefined);
  assert.equal(posts, 1);
  complete = true;
  console.log(JSON.stringify({ transcript_sync_to_finished_write_us: gap, old_processes_signalled: killed, resumed: true, provider_posts: posts }));
} finally {
  try {
    if (!complete) {
      const remaining = new Map(recorded);
      for (const row of tree([...roots.values()]).values()) remaining.set(identity(row), row);
      for (const row of [...remaining.values()].reverse()) kill(row);
    }
  } finally {
    first?.terminal.close();
    reopened?.terminal.close();
    try { if (provider) await bound(Promise.resolve(provider.stop(true)), "loopback shutdown", 2000); }
    finally { if (complete) rmSync(root, { recursive: true, force: true }); }
  }
}
