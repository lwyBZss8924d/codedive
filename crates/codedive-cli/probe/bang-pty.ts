// Step 26 row 10. Copy into crates/codedive-cli/probe and run under a disposable Linux init.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun bang-pty.ts /absolute/client");
assert(process.pid > 1 && process.ppid === 1 &&
  /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "use a private --init Linux namespace");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-bang-"));
const model = "mock", faults: unknown[] = [];
const started = "live-bang-witness", saved = "durable-bang-result", hidden = "private-bang-result";
const poll = "Check whether job output is accessible.", denied = "No command output was shared.";
const questions = ["Use the saved command result.", "Does the normal prompt still work?"] as const;
const answers = ["First synthetic reply.", "Second synthetic reply."] as const;
const visible = (rows: string[], text: string) => rows.some(row => row.includes(text));
const ready = (rows: string[]) => rows.includes("ready>");
// A visible input box can accept steering while a job still runs. Only
// an idle frame proves the worker committed the previous result.
const settled = (rows: string[]) => ready(rows) && rows.some(row => /^idle\b/.test(row));
let allowedPosts = 0, posts = 0;

async function bound<T>(task: Promise<T>, label: string, ms = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function wait<T>(label: string, check: () => T | undefined, ms = 7000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = check();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}
async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), utf8 = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      assert(!done, "manager exited before readiness");
      pending += utf8.decode(value, { stream: true });
      const end = pending.indexOf("\n");
      if (end >= 0) return JSON.parse(pending.slice(0, end));
      assert(pending.length < 4096, "oversized manager readiness");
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
function proc(pid: number) {
  const stat = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!stat) return;
  const end = stat.lastIndexOf(") "), fields = stat.slice(end + 2).trim().split(/\s+/);
  assert(stat.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]));
  return { pid, ppid: +fields[1], group: +fields[2], birth: fields[19], state: fields[0] };
}
type Identity = NonNullable<ReturnType<typeof proc>>;
const same = (row: Identity) => proc(row.pid)?.birth === row.birth;
function live(row: Identity) {
  const current = proc(row.pid);
  return current?.birth === row.birth && !["Z", "X", "x"].includes(current.state);
}
function descendants(root: Identity) {
  const result = new Map<number, Identity>(), pending = [root];
  for (let i = 0; i < pending.length; i++) {
    const parent = pending[i];
    if (!live(parent)) continue;
    const base = "/proc/" + parent.pid + "/task";
    for (const tid of present(() => readdirSync(base)) ?? []) {
      const ids = present(() => readFileSync(join(base, tid, "children"), "utf8"))?.trim().split(/\s+/) ?? [];
      for (const id of ids.filter(id => /^[1-9]\d*$/.test(id))) {
        const child = proc(+id);
        if (child && child.ppid === parent.pid && !result.has(child.pid)) {
          result.set(child.pid, child);
          pending.push(child);
        }
      }
    }
  }
  return [...result.values()];
}
function image(path: string) {
  const info = statSync(path, { bigint: true });
  return info.dev + ":" + info.ino;
}
const sleepImage = image("/bin/sleep"), binaryImage = image(binary);
function sleeperGroup(session: Identity) {
  const owned = descendants(session);
  const sleep = owned.find(row => {
    if (!live(row) || present(() => image("/proc/" + row.pid + "/exe")) !== sleepImage) return false;
    const args = present(() => readFileSync("/proc/" + row.pid + "/cmdline", "utf8"))?.split("\0").slice(0, -1);
    return args?.length === 2 && basename(args[0]) === "sleep" && args[1] === "300";
  });
  if (!sleep) return;
  const group = owned.filter(row => row.group === sleep.group && live(row));
  assert(sleep.group > 1 && group.some(row => row.pid === sleep.group), "sleeper did not have an owned group leader");
  return group;
}

function scope(name: string, allowShell: boolean, port: number) {
  const dir = join(root, name), state = join(dir, "agent"), cwd = join(dir, "project"), home = join(dir, "home");
  const socket = join(state, "door.sock"), local = ["--local", String(port), "--model", model];
  for (const path of [dir, state, cwd, home]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model,
    ...(allowShell ? { tools: { allowShell: true } } : {}) }), { mode: 0o600 });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: "http://127.0.0.1:" + port + "/v1", api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 20000, maxTokens: 1000 }],
  } } }), { mode: 0o600 });
  const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: dir, XDG_RUNTIME_DIR: dir, PI_OFFLINE: "1",
    PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
  return { state, cwd, local, env, cmd: (...args: string[]) => [binary, "--socket", socket, ...args] };
}
type Scope = ReturnType<typeof scope>;
const alive = (child: Bun.Subprocess) => child.exitCode === null && !child.signalCode;
const doors: { scope: Scope; child: Bun.Subprocess }[] = [];
const screens: ReturnType<typeof openUI>[] = [];
async function cli(s: Scope, ...args: string[]) {
  const child = Bun.spawn(s.cmd(...args), { cwd: s.cwd, env: s.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  try {
    const [code, stdout] = await bound(Promise.all([child.exited, new Response(child.stdout).text()]), args[0]);
    assert(code === 0 && !child.signalCode, args[0] + " failed");
    return stdout;
  } finally { child.unref(); }
}
async function launchDoor(s: Scope) {
  const child = Bun.spawn(s.cmd("serve", s.state, ...s.local),
    { cwd: s.cwd, env: s.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  doors.push({ scope: s, child });
  const row = await bound(firstLine(child.stdout), "foreground manager ready");
  assert(row.ready === true && row.pid === child.pid);
  return child;
}
async function list(s: Scope, door: Bun.Subprocess) {
  const row = JSON.parse(await cli(s, "list", "--json"));
  assert(row.pid === door.pid && row.sessions.length === 1);
  const { activeSessionId: id, pid } = row.sessions[0], session = proc(pid);
  assert(typeof id === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(id) && session && live(session) &&
    image("/proc/" + pid + "/exe") === binaryImage && session.ppid === door.pid, "wrong private session");
  return { id, session };
}
async function stopDoor(s: Scope, child: Bun.Subprocess) {
  await cli(s, "shutdown", "--force");
  assert.equal(await bound(child.exited, "foreground manager exit"), 0);
}
function openUI(s: Scope, id?: string) {
  let grid = "", serial = 0, received = 0;
  const screen = new TerminalScreen(frame => { grid = frame; serial++; });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(_, chunk) {
    try {
      received += chunk.byteLength;
      assert(received <= 512 * 1024, "fixture exceeded terminal output allowance");
      screen.write(chunk, reply => terminal.write(reply));
    } catch (error) { faults.push(error); }
  } });
  const child = Bun.spawn(s.cmd("ui", s.state, ...s.local, "--sync", ...(id ? ["--resume", id] : [])),
    { cwd: s.cwd, env: s.env, terminal });
  let closed = false;
  const ui = { child, serial: () => serial, rows: () => grid.split("\n"),
    send(keys: string) { assert(alive(child), "UI exited before input"); screen.input(); terminal.write(keys); },
    close() { if (!closed) { closed = true; terminal.close(); } } };
  screens.push(ui);
  return ui;
}
type UI = ReturnType<typeof openUI>;
function drawn(ui: UI, label: string, test: (rows: string[]) => boolean, from = 0) {
  return wait(label, () => {
    assert(alive(ui.child), "UI exited before " + label);
    return ui.serial() > from && test(ui.rows()) ? true : undefined;
  });
}
async function submit(ui: UI, keys: string, label: string, test: (rows: string[]) => boolean) {
  const from = ui.serial();
  ui.send(keys + "\r");
  await drawn(ui, label, test, from);
}
async function detach(ui: UI) {
  ui.send("\x04");
  assert.equal(await bound(ui.child.exited, "UI detach"), 0);
  ui.close();
}
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
let mock: ReturnType<typeof Bun.serve> | undefined, complete = false;
try {
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    for (const name of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"])
      assert(!lstatSync(join(dir, name), { throwIfNoEntry: false }), "ambient context in fixture ancestry");
    if (dir === dirname(dir)) break;
  }
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    try {
      const index = posts++;
      assert(index < allowedPosts && index < 4 && request.method === "POST" &&
        new URL(request.url).pathname === "/v1/chat/completions" && !request.headers.has("authorization") &&
        !request.headers.has("proxy-authorization"), "unexpected fixture provider contact");
      const body = await request.json(), last = body.messages.at(-1);
      assert(body.model === model && body.stream === true);
      const context = JSON.stringify(body.messages);
      assert(context.includes(saved) && !context.includes(hidden) && !context.includes("private-bang-%s"),
        "wrong ! or !! context projection");
      if (index === 0) {
        assert(last.role === "user" && last.content === poll);
        const calls = ["bash_poll", "bash_kill"].map((name, i) => ({
          index: i, id: "handle-" + i, type: "function",
          function: { name, arguments: JSON.stringify({ handle: "job-2" }) },
        }));
        return new Response(data({ choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: "tool_calls" }] }) +
          "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      }
      if (index === 1) {
        const results = body.messages.slice(-2);
        assert.equal(results.length, 2);
        for (const [n, message] of results.entries()) {
          assert(message.role === "tool" && message.tool_call_id === "handle-" + n);
          assert.match(JSON.parse(message.content).error, /terminal job is unavailable to tools/);
        }
      } else assert(last.role === "user" && last.content === questions[index - 2]);
      const reply = index === 1 ? denied : answers[index - 2];
      return new Response(data({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] }) +
        data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });

  const off = scope("off", false, mock.port), offDoor = await launchDoor(off), offUI = openUI(off);
  await drawn(offUI, "default-off ready prompt", ready);
  await submit(offUI, "!printf 'unexpected\\n' > refused-executed", "visible permission cause",
    rows => rows.some(row => /allowShell|shell.{0,30}(?:disabled|denied|not enabled|not allowed)/i.test(row)));
  assert(posts === 0 && !existsSync(join(off.cwd, "refused-executed")));
  offUI.send("\x01\x0b");
  await drawn(offUI, "empty editor after denial", ready);
  await detach(offUI);
  await stopDoor(off, offDoor);
  assert(!existsSync(join(off.cwd, "refused-executed")), "disabled command took effect during closeout");

  const enabled = scope("enabled", true, mock.port), firstDoor = await launchDoor(enabled), first = openUI(enabled);
  await drawn(first, "enabled ready prompt", ready);
  const initial = await list(enabled, firstDoor);
  const command = "!printf 'live-bang-%s\\n' witness; n=0; " +
    "while [ ! -e release-visible ] && [ \"$n\" -lt 250 ]; do n=$((n+1)); /bin/sleep 0.1; done; " +
    "[ -e release-visible ] || exit 9; printf 'durable-bang-%s\\n' result; /bin/sleep 0.35";
  await submit(first, command, "live local output before release", rows => visible(rows, started));
  assert(posts === 0 && !visible(first.rows(), saved));
  await detach(first);

  const second = openUI(enabled, initial.id);
  await drawn(second, "reattached UI sees held local output", rows => ready(rows) && visible(rows, started));
  const attached = await list(enabled, firstDoor);
  assert(attached.id === initial.id && attached.session.pid === initial.session.pid &&
    attached.session.birth === initial.session.birth && posts === 0);
  await submit(second, "!printf busy > refused-busy", "busy shell stays editable", rows =>
    visible(rows, "session is busy") && visible(rows, "ready> !printf busy > refused-busy"));
  assert(!existsSync(join(enabled.cwd, "refused-busy")) && posts === 0);
  second.send("\x01\x0b");
  await drawn(second, "clear unsent command", ready);
  writeFileSync(join(enabled.cwd, "release-visible"), "release\n");
  await drawn(second, "completed local output", rows => settled(rows) && visible(rows, saved));
  await submit(second, "!!printf 'private-bang-%s\\n' result; /bin/sleep 0.35", "output of excluded command",
    rows => settled(rows) && visible(rows, hidden));
  assert(posts === 0);
  allowedPosts = 2;
  await submit(second, poll, "private terminal handles refused", rows => settled(rows) && visible(rows, denied));
  assert.equal(posts, 2);
  await detach(second);
  await stopDoor(enabled, firstDoor);
  await wait("first session stopped", () => !live(initial.session) ? true : undefined);

  const secondDoor = await launchDoor(enabled), fresh = openUI(enabled, initial.id);
  await drawn(fresh, "fresh resume restores ! output from saved session", rows => ready(rows) && visible(rows, saved));
  const resumed = await list(enabled, secondDoor);
  assert(resumed.id === initial.id &&
    (resumed.session.pid !== initial.session.pid || resumed.session.birth !== initial.session.birth) && posts === 2);
  allowedPosts = 3;
  await submit(fresh, questions[0], "ordinary prompt after resume", rows => settled(rows) && visible(rows, answers[0]));
  assert.equal(posts, 3);

  fresh.send("!sleep 300\r");
  const group = await wait("owned !sleep group", () => sleeperGroup(resumed.session));
  assert(posts === 3);
  const pressed = performance.now();
  fresh.send("\x1b");
  await drawn(fresh, "Esc acknowledged before the cleanup deadline", rows => visible(rows, "Stopping shell command"));
  const acknowledged = performance.now() - pressed;
  assert(acknowledged < 1000, "waiting for group cleanup blocked the UI");
  const stopped = await wait("Esc reaps owned !sleep members", () =>
    group.every(row => !same(row)) ? performance.now() : undefined, 6000);
  assert(stopped - pressed <= 6000 && alive(fresh.child) && live(resumed.session));
  allowedPosts = 4;
  await submit(fresh, questions[1], "provider prompt after stopping !sleep", rows => settled(rows) && visible(rows, answers[1]));
  assert.equal(posts, 4);
  assert(!sleeperGroup(resumed.session));
  assert(!existsSync(join(enabled.cwd, "refused-busy")));
  await detach(fresh);
  await stopDoor(enabled, secondDoor);
  if (faults.length) throw faults[0];
  complete = true;
  console.log(JSON.stringify({ provider_posts: posts, resumed_output: true, blocked_handles: 2, stopped_members: group.length, ack_ms: Math.round(acknowledged), stop_ms: Math.round(stopped - pressed) }));
} finally {
  for (const ui of screens) {
    if (alive(ui.child)) { try { ui.send("\x1b"); } catch { /* PTY may already be closed */ } }
    ui.close();
    ui.child.unref();
  }
  for (const door of [...doors].reverse()) {
    if (alive(door.child)) { try { await stopDoor(door.scope, door.child); } catch { /* disposable init owns exceptional cleanup */ } }
    door.child.unref();
  }
  try { if (mock) await bound(Promise.resolve(mock.stop(true)), "loopback closeout", 2000); }
  finally { if (complete) rmSync(root, { recursive: true, force: true }); }
}
