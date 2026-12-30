// Shell-free Linux x86-64 PTY probe for Step 11.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.arch === "x64" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun early.ts /absolute/client");
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-early-"));
const state = join(root, "state"), home = join(root, "home"), cwd = join(root, "project");
const socket = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root, PI_OFFLINE: "1",
  PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const early = "Grüße 中文 🌊", digits = "0123456789".repeat(14), first = "totl", stalled = "waiting for reply";
const expected = [early, digits, first, stalled], posted: string[] = [], faults: unknown[] = [];
let allowed = 1, output = "";
const c = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
});
const image = (path: string) => { const x = statSync(path, { bigint: true }); return `${x.dev}:${x.ino}`; };
const binaryImage = image(binary);

function present<T>(operation: () => T): T | undefined {
  try { return operation(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function proc(pid: number) {
  const raw = present(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(raw.startsWith(`${pid} (`) && end >= 0 && /^\d+$/.test(fields[19]), "invalid process stat");
  return { status: fields[0], parent: Number(fields[1]), birth: fields[19] };
}

function pin(pid: number, parent: number) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== parent);
  const before = proc(pid);
  assert(before?.parent === parent && !/[ZXx]/.test(before.status), "session must belong to the owned door");
  const descriptor = c.symbols.pidfd_open(pid, 0);
  assert(descriptor >= 0, "could not pin the owned session");
  try {
    const after = proc(pid);
    assert(after?.birth === before.birth && after.parent === parent && image(`/proc/${pid}/exe`) === binaryImage,
      "session identity changed before signaling");
  } catch (error) { c.symbols.close(descriptor); throw error; }
  return descriptor;
}

async function wait<T>(label: string, check: () => T | undefined, ms = 6000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const result = check();
    if (result !== undefined) return result;
    assert(performance.now() < deadline, label + " timed out");
    await Bun.sleep(4);
  }
}

async function bounded<T>(task: Promise<T>, label: string, ms = 4000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([task, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}

const cmd = (...args: string[]) => [binary, "--socket", socket, ...args];
type Child = ReturnType<typeof Bun.spawn>;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;
async function request(...args: string[]) {
  const child = Bun.spawn(cmd(...args), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const [code, out, err] = await bounded(Promise.all([child.exited, new Response(child.stdout).text(),
      new Response(child.stderr).text()]), args[0]);
    assert(code === 0 && !child.signalCode, `${args[0]} failed: ${err}`);
    return JSON.parse(out);
  } finally {
    if (alive(child)) child.kill("SIGKILL");
    await bounded(child.exited, args[0] + " closeout", 1500);
  }
}

function plain(from: number) {
  return output.slice(from).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}
function seen(from: number, text: string | RegExp) {
  const plainText = plain(from);
  return typeof text === "string" ? plainText.includes(text) : text.test(plainText);
}

const decoder = new TextDecoder();
let terminal: Bun.Terminal | undefined, door: Child | undefined, ui: Child | undefined;
let server: ReturnType<typeof Bun.serve> | undefined, worker = -1, workerStopped = false, doorStopped = false;
let parked: { file: string; temporary: string } | undefined, clean = false;
async function input(bytes: string | Uint8Array) {
  const raw = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  assert(ui && alive(ui));
  terminal!.write(raw);
  await Bun.sleep(1);
}

async function screen(from: number, label: string, check: () => boolean, ms?: number) {
  await wait(label, () => {
    assert(ui && alive(ui), "screen exited at " + label + ": " + plain(from).slice(-500));
    return check() ? true : undefined;
  }, ms);
}

const content = (value: string | { text?: string }[]) =>
  Array.isArray(value) ? value.map(part => part.text ?? "").join("") : value;
function durable(file: string, count: number) {
  const tail = present(() => readFileSync(file, "utf8"));
  if (!tail?.endsWith("\n")) return;
  const rows = tail.trimEnd().split("\n").map(line => JSON.parse(line));
  const messages = rows.filter(row => row.type === "message").map(row => [row.message.role, content(row.message.content)]);
  const expectedRows = expected.slice(0, count).flatMap((prompt, i) => [["user", prompt], ["assistant", `fixture reply ${i + 1}`]]);
  if (messages.length < expectedRows.length) return;
  assert.deepEqual(messages, expectedRows, "unexpected durable prompt or response");
  assert.deepEqual(posted, expected.slice(0, count), "unexpected provider request");
  return true;
}

try {
  for (const path of [state, home, cwd]) mkdirSync(path, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), user = body.messages.at(-1), prompt = content(user.content);
      assert(body.model === model && body.stream === true && user.role === "user" &&
        posted.length < allowed && prompt === expected[posted.length], "unexpected provider prompt");
      posted.push(prompt);
      const chunk = (delta: object, finish_reason: string | null) =>
        "data: " + JSON.stringify({ id: "fixture", model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      return new Response(chunk({ content: `fixture reply ${posted.length}` }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 200000, maxTokens: 8000 }],
  } } }));
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model }));
  door = Bun.spawn(cmd("serve", state, "--local", String(server.port), "--model", model),
    { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  await wait("foreground door socket", () => lstatSync(socket, { throwIfNoEntry: false })?.isSocket() ? true : undefined);
  assert(alive(door));
  door.kill("SIGSTOP");
  doorStopped = true;
  await wait("owned door stopped", () => proc(door!.pid)?.status === "T" ? true : undefined);

  terminal = new Bun.Terminal({ cols: 80, rows: 24, data(_, bytes) {
    if (output.length > 2 * 1024 * 1024) return;
    output += decoder.decode(bytes, { stream: true });
    if (output.length > 2 * 1024 * 1024) faults.push(new Error("PTY output limit exceeded"));
  } });
  ui = Bun.spawn(cmd("ui", state, "--sync"), { cwd, env, terminal });
  await screen(0, "opening prompt while door is stopped", () => seen(0, "opening>"), 1000);
  assert(!seen(0, "ready>") && !(present(() => readdirSync(sessions)) ?? []).some(name => name.endsWith(".jsonl")));
  for (const byte of Buffer.from(early + "\r")) { await input(Uint8Array.of(byte)); await Bun.sleep(2); }
  assert.equal(proc(door.pid)?.status, "T");
  assert.deepEqual(posted, []);
  door.kill("SIGCONT");
  doorStopped = false;
  await screen(0, "connected input prompt", () => seen(0, "ready>"));
  const roster = await request("list", "--json");
  assert.equal(roster.pid, door.pid);
  assert.equal(roster.sessions.length, 1);
  const { activeSessionId: id, pid } = roster.sessions[0];
  assert(typeof id === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(id));
  const log = join(sessions, `${id}.jsonl`);
  await wait("exact early turn persisted", () => durable(log, 1));

  let mark = output.length;
  const digitDraft = () => plain(mark).replace(/\s/g, "").includes(digits);
  await input(digits);
  await screen(mark, "140-digit draft", digitDraft);
  for (const [cols, rows] of [[40, 12], [80, 24]]) {
    mark = output.length;
    terminal.resize(cols, rows);
    await screen(mark, `idle ${cols}x${rows} redraw with all digits`, digitDraft);
  }
  await input("\x03");
  await Bun.sleep(100);
  assert(alive(ui), "Ctrl-C with a draft closed the screen");
  allowed = 2;
  await input("\r");
  await wait("Ctrl-C preserved exact draft for next Enter", () => durable(log, 2));

  mark = output.length;
  const temporary = log + ".fixture-paused";
  renameSync(log, temporary);
  parked = { file: log, temporary };
  await input(`${first}\rx = 250\ry = 9\rfinish line\r`);
  await screen(mark, "session refusal with real reason", () => seen(mark, /refused/i) &&
    seen(mark, /No such file or directory|os error 2/));
  assert(!seen(mark, /no answer/i), "refusal was classified as no answer");
  renameSync(temporary, log);
  parked = undefined;
  allowed = 3;
  await input("\r");
  await wait("only the retained first line persisted after retry", () => durable(log, 3));

  worker = pin(pid, door.pid);
  assert.equal(c.symbols.pidfd_send_signal(worker, 19, null, 0), 0, "stopping owned session");
  workerStopped = true;
  await wait("owned session stopped", () => proc(pid)?.status === "T" ? true : undefined);
  mark = output.length;
  await input(stalled + "\r");
  await screen(mark, "stopped session reports no answer", () => seen(mark, /no answer/i), 18000);
  assert(!seen(mark, /refused/i) && posted.length === 3, "stopped session was classified as refusal or ran a prompt");
  await input("\x7f".repeat(stalled.length) + "\x04");
  assert.equal(await bounded(ui.exited, "Ctrl-D on empty input"), 0);
  assert(!ui.signalCode);
  console.log("PASS early UTF-8 Enter, idle resize, draft Ctrl-C, refusal retry, stopped-session timeout and Ctrl-D");
  clean = true;
} finally {
  if (parked) {
    try { renameSync(parked.temporary, parked.file); }
    catch (error) { faults.push(error); }
  }
  if (workerStopped) { allowed = 4; c.symbols.pidfd_send_signal(worker, 18, null, 0); }
  if (worker >= 0) c.symbols.close(worker);
  if (doorStopped && door && alive(door)) door.kill("SIGCONT");
  if (ui && alive(ui)) {
    terminal?.close();
    terminal = undefined;
    try { await bounded(ui.exited, "PTY closeout", 1000); }
    catch { if (alive(ui)) ui.kill("SIGKILL"); }
  }
  let shut = !door;
  try {
    if (door && alive(door)) { await request("shutdown", "--force"); shut = await bounded(door.exited, "door closeout") === 0; }
  } finally {
    if (door && alive(door)) door.kill("SIGKILL");
    await Promise.allSettled([ui, door].filter(Boolean).map(child => bounded(child!.exited, "owned exit", 1500)));
    terminal?.close();
    if (server) await bounded(Promise.resolve(server.stop(true)), "provider closeout", 1500);
    c.close();
    if (shut) rmSync(root, { recursive: true, force: true });
    else if (clean) assert.fail("door shutdown unconfirmed; fixture state retained");
  }
}
if (faults.length) throw faults[0];
