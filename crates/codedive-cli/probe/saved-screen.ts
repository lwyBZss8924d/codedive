// Linux PTY probe. Run in an isolated namespace with only local loopback.
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun saved-screen.ts /absolute/client");
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-saved-screen-"));
const state = join(root, "agent"), cwd = join(root, "project"), home = join(root, "home");
const socket = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const stamp = "2026-01-02T03:04:05.000Z", id = "019b8087-7c88-7000-8000-0000000000aa";
const original = join(sessions, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
const old = [["user", "old ask one"], ["assistant", "old answer one 文"],
  ["user", "old ask two"], ["assistant", "old answer two 🌊"]] as const;
const side = ["off-branch question marker", "off-branch answer marker"];
const next = ["continue the saved branch", "saved branch reply marker"];
const fresh = ["start a genuinely new chat", "new chat reply marker"];
const pending = "old prompt whose answer tore", tornMarker = "torn answer marker";
const torn = tornMarker + " 文";
const repaired = ["continue after repairing the tail", "repair reply marker"];
type Pair = readonly ["user" | "assistant", string];
const reply = ([ask, answer]: string[]): Pair[] => [["user", ask], ["assistant", answer]];
const saved: Pair[] = [...old, ...reply(next)];
const repairContext: Pair[] = [...saved, ["user", pending]];
const exchanges = [
  { context: old, turn: next }, { context: [], turn: fresh }, { context: repairContext, turn: repaired },
];

const line = (value: object) => JSON.stringify(value) + "\n";
function message(rowId: string, parentId: string | null, [role, text]: Pair) {
  const base = { type: "message", id: rowId, parentId, timestamp: stamp };
  return line({ ...base, message: role === "user" ? { role, content: text, timestamp: Date.parse(stamp) } : {
    role, content: [{ type: "text", text }], stopReason: "stop", api: "openai-completions",
    provider: "fixture", model, timestamp: Date.parse(stamp),
  } });
}
const seed = Buffer.from([
  line({ type: "session", version: 3, id, cwd, timestamp: stamp }),
  message("c0010001", null, old[0]), message("c0010002", "c0010001", old[1]),
  message("c00100a1", "c0010002", ["user", side[0]]), message("c00100a2", "c00100a1", ["assistant", side[1]]),
  `{ "type": "weather", "id": "c0010003", "parentId": "c0010002", "timestamp": "${stamp}", "data": {"score": 1e3, "other": 2.50} }\n`,
  line({ type: "session_info", id: "c0010004", parentId: "c0010003", timestamp: stamp, name: "Named fixture chat" }),
  message("c0010005", "c0010004", old[2]), message("c0010006", "c0010005", old[3]),
].join(""));

type Text = string | { text?: string }[] | null;
type Message = { role: string; content: Text };
type Row = { type: string; id: string; parentId?: string | null; version?: number; cwd?: string; message?: Message };
function text(content: Text) { return Array.isArray(content) ? content.map(part => part.text ?? "").join("") : content; }
function inode(path: string) {
  const file = lstatSync(path, { bigint: true });
  assert(file.isFile() && file.nlink === 1n);
  return `${file.dev}:${file.ino}`;
}

function disk(path: string, fileId: string, identity: string, expected: readonly Pair[], prefix?: Buffer) {
  assert.equal(inode(path), identity, "saved transcript inode changed");
  const bytes = readFileSync(path);
  if (prefix) assert(bytes.subarray(0, prefix.length).equals(prefix), "complete original bytes changed");
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  assert(decoded.endsWith("\n") && !decoded.includes("\0"), "transcript has an invalid final boundary");
  const [header, ...rows] = decoded.slice(0, -1).split("\n").map(value => JSON.parse(value) as Row);
  assert(header.type === "session" && header.version === 3 && header.id === fileId && header.cwd === cwd);
  const byId = new Map(rows.map(row => [row.id, row]));
  assert.equal(byId.size, rows.length, "duplicate record IDs");
  const active = [], visited = new Set<string>();
  let row = rows.at(-1);
  while (row) {
    assert(typeof row.id === "string" && !visited.has(row.id), "invalid active branch");
    visited.add(row.id);
    if (row.message) active.push([row.message.role, text(row.message.content)]);
    if (row.parentId == null) break;
    row = byId.get(row.parentId);
    assert(row, "missing active branch parent");
  }
  assert.deepEqual(active.reverse(), expected, "saved active conversation differs");
  return { bytes, tail: rows.at(-1)?.id };
}

const posted: string[] = [], faults: unknown[] = [];
let allowed = 0, grid = "", generation = 0, received = 0;
async function wait<T>(label: string, read: () => T | undefined, ms = 6000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const found = read();
    if (found !== undefined) return found;
    assert(performance.now() < deadline, `${label} timed out after ${posted.length} POSTs\n${grid.slice(-480)}`);
    await Bun.sleep(4);
  }
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 4000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}

type Child = ReturnType<typeof Bun.spawn>;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;
const cmd = (...args: string[]) => [binary, "--socket", socket, ...args];
const workerSockets = () => readdirSync(state).filter(name => /^(?:chat|ctl)-.*\.sock$/.test(name));
let terminal: Bun.Terminal | undefined, ui: Child | undefined, door: Child | undefined;
let server: ReturnType<typeof Bun.serve> | undefined, stopped = false, local: string[];

async function request(...args: string[]) {
  const child = Bun.spawn(cmd(...args), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const [code, out, err] = await bounded(Promise.all([child.exited, new Response(child.stdout).text(),
      new Response(child.stderr).text()]), args[0]);
    assert(code === 0 && !child.signalCode, `${args[0]} failed: ${err.slice(-400)}`);
    return JSON.parse(out);
  } finally {
    if (alive(child)) child.kill("SIGKILL");
    await bounded(child.exited, `${args[0]} closeout`, 1500);
  }
}

async function manager() {
  assert(!door && !ui);
  door = Bun.spawn(cmd("serve", state, ...local), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await wait("foreground manager socket", () => {
    assert(door && alive(door), "manager exited before binding");
    return lstatSync(socket, { throwIfNoEntry: false })?.isSocket() ? true : undefined;
  });
  const list = await request("list", "--json");
  assert.equal(list.pid, door.pid);
  assert.deepEqual(list.sessions, [], "a fresh manager must not start a saved worker by itself");
  return door;
}

async function stopManager() {
  assert(door && !ui && !stopped);
  await request("shutdown", "--force");
  assert.equal(await bounded(door.exited, "manager shutdown"), 0);
  assert(!door.signalCode);
  await wait("worker sockets removed", () => workerSockets().length === 0 ? true : undefined);
  door = undefined;
}

function open(...args: string[]) {
  assert(!ui && !terminal);
  grid = "";
  generation = 0;
  const screen = new TerminalScreen(value => { grid = value; generation++; });
  terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    if (received > 512 * 1024) return;
    received += bytes.byteLength;
    if (received > 512 * 1024) { faults.push(new Error("PTY output limit exceeded")); return; }
    try { screen.write(bytes, reply => { term.write(reply); }); }
    catch (error) { faults.push(error); }
  } });
  ui = Bun.spawn(cmd("ui", state, ...local, "--sync", ...args), { cwd, env, terminal });
}

function draw(label: string, check: (view: string) => boolean, after = 0) {
  return wait(label, () => {
    assert(ui && alive(ui), "UI exited before " + label);
    return generation > after && check(grid) ? true : undefined;
  });
}

function shown(view: string, messages: readonly Pair[]) {
  let cursor = 0;
  for (const [, value] of messages) {
    const offset = view.indexOf(value, cursor);
    if (offset < 0 || view.indexOf(value, offset + value.length) >= 0) return false;
    cursor = offset + value.length;
  }
  return side.every(value => !view.includes(value)) && !view.includes(tornMarker);
}

const attached = (view: string) => /^ready>\s*$/m.test(view);
const noPost = (count: number) => assert.equal(posted.length, count, "unexpected resume POST");
const files = () => readdirSync(sessions).filter(name => name.endsWith(".jsonl")).map(name => join(sessions, name));
async function closeUI() {
  assert(ui && terminal && alive(ui));
  terminal.write("\x04");
  assert.equal(await bounded(ui.exited, "UI detach"), 0);
  assert(!ui.signalCode);
  terminal.close();
  ui = terminal = undefined;
}

async function submit(index: number) {
  noPost(index);
  const before = generation, [ask, answer] = exchanges[index].turn;
  allowed = index + 1;
  terminal!.write(ask + "\r");
  await draw("settled answer for explicit prompt " + (index + 1), view =>
    view.includes(answer) && /^idle\b/m.test(view) && attached(view), before);
  noPost(index + 1);
}

function response(value: string) {
  const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({ id: "saved-screen", model,
    choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
  return new Response(chunk({ content: value }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

try {
  for (const path of [state, sessions, cwd, home]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(original, seed, { mode: 0o600, flag: "wx" });
  const originalInode = inode(original);
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), index = posted.length;
      assert(index < allowed && index < exchanges.length, "unsolicited or duplicate provider POST");
      const plan = exchanges[index];
      assert(body.model === model && body.stream === true);
      assert.deepEqual((body.messages as Message[]).filter(row => row.role !== "system").map(row => [row.role, text(row.content)]),
        [...plan.context, ["user", plan.turn[0]]], "provider context must be exactly the active branch");
      posted.push(plan.turn[0]);
      return response(plan.turn[1]);
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 20000, maxTokens: 1000 }],
  } } }), { mode: 0o600 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model }), { mode: 0o600 });
  local = ["--local", String(server.port), "--model", model];

  // Ambiguous or invalid headers must fail before any call to the
  // provider. An explicit path can still select one of two copies.
  const duplicate = join(sessions, "copy.jsonl");
  writeFileSync(duplicate, seed, { mode: 0o600, flag: "wx" });
  async function refuse(selector: string, expected: RegExp) {
    const child = Bun.spawn([binary, "-p", "--resume", selector, "--offline",
      "--model", model, "--base-url", server!.url.origin + "/v1", "refused"],
      { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000 });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(),
      new Response(child.stderr).text()]);
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, expected);
    noPost(0);
  }
  await refuse(id, /several files|ambiguous/);
  const held = await manager();
  const status = () => readFileSync(`/proc/${held.pid}/stat`, "utf8").split(") ").at(-1)![0];
  held.kill("SIGSTOP");
  stopped = true;
  await wait("owned manager stopped", () => status() === "T" ? true : undefined);
  // The path is explicit while the header ID is ambiguous.
  open("--resume", original);
  await draw("saved branch painted before a worker exists", view =>
    /^(?:opening(?:>| session)|offline>)/m.test(view) && !attached(view) && shown(view, old));
  assert.equal(status(), "T");
  assert.deepEqual(workerSockets(), [], "worker socket appeared before offline preview");
  assert.equal(readFileSync(`/proc/${held.pid}/task/${held.pid}/children`, "utf8").trim(), "",
    "the stopped manager already has a worker child");
  assert(inode(original) === originalInode && readFileSync(original).equals(seed), "offline preview changed the seed");
  noPost(0);
  held.kill("SIGCONT");
  stopped = false;
  await draw("explicit resume attached with original branch", view => attached(view) && shown(view, old));
  assert(readFileSync(duplicate).equals(seed));
  rmSync(duplicate);
  await submit(0);
  disk(original, id, originalInode, saved, seed);
  await closeUI();
  await stopManager();

  await manager();
  let resumedPid: number | undefined;
  for (const selector of [["--resume", id], ["--resume", original], ["--continue"]]) {
    open(...selector);
    await draw(`${selector[0]} restores original and appended messages`, view => attached(view) && shown(view, saved));
    disk(original, id, originalInode, saved, seed);
    const roster = (await request("list", "--json")).sessions;
    assert.equal(roster.length, 1);
    assert.equal(roster[0].activeSessionId, id);
    assert(Number.isSafeInteger(roster[0].pid));
    resumedPid ??= roster[0].pid;
    assert.equal(roster[0].pid, resumedPid, "the two selectors started different workers");
    assert.deepEqual(files(), [original], "resume created a duplicate transcript");
    noPost(1);
    await closeUI();
  }

  open();
  await draw("new ID opens an empty chat", view => attached(view) && !view.includes(old[0][1]));
  const newFiles = files().filter(path => path !== original);
  assert.equal(newFiles.length, 1);
  const newFile = newFiles[0], newInode = inode(newFile);
  const newId = JSON.parse(readFileSync(newFile, "utf8").split("\n", 1)[0]).id;
  assert(typeof newId === "string" && newId.length > 0 && newId !== id);
  await submit(1);
  const newSaved = disk(newFile, newId, newInode, reply(fresh));
  await closeUI();
  await stopManager();

  const beforeDamage = disk(original, id, originalInode, saved, seed);
  assert(beforeDamage.tail);
  const promptRow = message("c00100b1", beforeDamage.tail, ["user", pending]);
  const broken = Buffer.from(message("c00100b2", "c00100b1", ["assistant", torn]));
  const at = broken.indexOf(Buffer.from("文"));
  assert(at >= 0);
  const valid = Buffer.concat([beforeDamage.bytes, Buffer.from(promptRow)]);
  appendFileSync(original, Buffer.concat([Buffer.from(promptRow), broken.subarray(0, at + 1)]));

  await manager();
  open("--resume", newId);
  await draw("new ID reconnect after manager restart", view => attached(view) && shown(view, reply(fresh)) && !view.includes(old[0][1]));
  disk(newFile, newId, newInode, reply(fresh), newSaved.bytes);
  noPost(2);
  await closeUI();

  open("--resume", id);
  await draw("torn UTF-8 answer omitted and finished rows restored", view => attached(view) && shown(view, repairContext));
  disk(original, id, originalInode, repairContext, valid);
  noPost(2);
  await submit(2);
  disk(original, id, originalInode, [...repairContext, ...reply(repaired)], valid);
  assert.deepEqual(posted, exchanges.map(plan => plan.turn[0]));
  await closeUI();
  await stopManager();
} finally {
  if (stopped && door && alive(door)) door.kill("SIGCONT");
  if (ui && alive(ui)) {
    terminal?.close();
    terminal = undefined;
    try { await bounded(ui.exited, "PTY closeout", 1000); }
    catch { if (alive(ui)) ui.kill("SIGKILL"); }
  }
  terminal?.close();
  let shut = !door;
  try {
    if (door && alive(door)) { await request("shutdown", "--force"); shut = await bounded(door.exited, "manager closeout") === 0; }
  } finally {
    if (door && alive(door)) door.kill("SIGKILL");
    await Promise.allSettled([ui, door].filter(Boolean).map(child => bounded(child!.exited, "owned exit", 1500)));
    if (server) await bounded(Promise.resolve(server.stop(true)), "provider closeout", 1500);
    if (shut) rmSync(root, { recursive: true, force: true });
  }
}
if (faults.length) throw faults[0];
console.log(JSON.stringify({ provider_posts: posted.length, resume_selectors: 3, offline_preview: true,
  new_session_reconnected: true, repaired_tail: "torn-utf8" }));
