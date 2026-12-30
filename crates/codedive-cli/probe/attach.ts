// Linux PTY probe. Run directly in a disposable container with --init --network=none.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , candidate, helper, ...extra] = Bun.argv;
assert(process.platform === "linux" && candidate && helper && isAbsolute(candidate) &&
  isAbsolute(helper) && !extra.length, "usage: bun attach.ts /abs/codedive /abs/bench/c01-runner/pty.ts");
assert(process.ppid === 1 && /^(docker-init|tini|catatonit|dumb-init|podman-init)$/
  .test(readFileSync("/proc/1/comm", "utf8").trim()), "run under a private container init");
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const binary = realpathSync(candidate), root = realpathSync(mkdtempSync("/tmp/cd-step22-"));
const state = join(root, "agent"), home = join(root, "home"), cwd = join(root, "project");
const socket = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const prompt = "Start the detachable fixture", queued = "Run the queued fixture next";
const first = "Visible before detach", detached = " + received without a display";
const toolText = "Fixture file result marker", final = "First completed answer marker";
const follow = "Follow-up completed answer marker", filename = "fixture.txt";
const queueLine = "Follow-up 1: " + queued;
const call = { id: "fixture-read", type: "function",
  function: { name: "read_file", arguments: JSON.stringify({ path: filename }) } };
const result = JSON.stringify({ text: toolText });
const encoder = new TextEncoder(), faults: unknown[] = [];
const streams = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
let posts = 0, allowed = 1;
let server: ReturnType<typeof Bun.serve> | undefined;

type Child = ReturnType<typeof Bun.spawn>;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;
const command = (...args: string[]) => [binary, "--socket", socket, ...args];
const active = (frame: string) => /^running\b/im.test(frame);
const idle = (frame: string) => /^idle\b/im.test(frame);
const once = (frame: string, text: string) => frame.split(text).length === 2;
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const names = (path: string) => exists(path)?.isDirectory() ? readdirSync(path) : [];

async function wait<T>(label: string, read: () => T | undefined, ms = 8000, checkProvider = true): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    if (checkProvider && faults.length) throw faults[0];
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < until, label + " timed out at POST " + posts);
    await Bun.sleep(5);
  }
}
async function bounded<T>(operation: Promise<T>, label: string, ms = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}
async function control(...args: string[]) {
  const child = Bun.spawn(command(...args), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  try {
    const [code, output] = await bounded(Promise.all([child.exited, new Response(child.stdout).text()]), args[0]!);
    assert(code === 0 && !child.signalCode && output.length < 16384, args[0] + " failed");
    return JSON.parse(output);
  } finally {
    if (alive(child)) child.kill("SIGKILL");
    await bounded(child.exited, "control process reaped", 1500);
  }
}
async function denied(id: string, reason: RegExp, ...flags: string[]) {
  let output = "";
  const terminal = new Bun.Terminal({ cols: 120, rows: 32, data(_, bytes) {
    if (output.length < 8192) output += new TextDecoder().decode(bytes);
  } });
  let child: Child | undefined;
  try {
    child = Bun.spawn(command("attach", id, ...flags), { cwd, env, terminal });
    const code = await bounded(child.exited, "attach refusal");
    assert(code !== 0 && !child.signalCode, "invalid attach must fail");
    await wait("attach error", () => reason.test(output) ? true : undefined, 1500);
  } finally {
    if (child && alive(child)) child.kill("SIGKILL");
    if (child) await bounded(child.exited, "attach refusal cleanup", 1500);
    terminal.close();
  }
}

async function roster() {
  const list = await control("list", "--json");
  assert(Number.isSafeInteger(list.pid) && list.pid > 1 && Array.isArray(list.sessions) && list.sessions.length === 1);
  const entry = list.sessions[0];
  assert(typeof entry.activeSessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(entry.activeSessionId) &&
    Number.isSafeInteger(entry.pid) && entry.pid > 1 && typeof entry.socket === "string" &&
    entry.socket.startsWith(state + "/") && exists(entry.socket)?.isSocket(), "invalid live fixture session");
  return { manager: list.pid, id: entry.activeSessionId as string, worker: entry.pid, socket: entry.socket };
}

function screen(id?: string, live = false, literal = false) {
  let grid = "", received = 0, closed = false;
  const terminalScreen = new TerminalScreen((value: string) => { grid = value; });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    if (received > 512 * 1024) return;
    received += bytes.length;
    if (received > 512 * 1024) { faults.push(new Error("PTY output limit exceeded")); return; }
    try { terminalScreen.write(bytes, (reply: string) => { term.write(reply); }); }
    catch (error) { faults.push(error); }
  } });
  let child: Child;
  try {
    const args = literal ? command("attach", "--", id!, "--sync") :
      id === "-case-A" ? [binary, "attach", id] : command("attach", id!, "--sync");
    child = Bun.spawn(live ? args : command("ui", state, "--sync", "--local", String(server!.port), "--model", model,
      ...(id ? ["--resume", id] : [])), { cwd: live ? home : cwd, env, terminal });
  } catch (error) { terminal.close(); throw error; }
  return {
    draw(label: string, test: (frame: string) => boolean) {
      return wait(label, () => {
        assert(alive(child), "display exited before " + label);
        return test(grid) ? true : undefined;
      });
    },
    send(keys: string) {
      assert(alive(child), "display exited before input");
      terminalScreen.input();
      terminal.write(keys);
    },
    async quit() {
      this.send("\x04");
      assert.equal(await bounded(child.exited, "display detach"), 0);
      assert(!child.signalCode, "display exited on a signal");
      terminal.close();
      closed = true;
    },
    async cleanup() {
      if (!closed) terminal.close();
      closed = true;
      try { await bounded(child.exited, "display closeout", 1500); }
      catch {
        if (alive(child)) child.kill("SIGKILL");
        await bounded(child.exited, "display reaped", 1500);
      }
    },
  };
}

type Text = string | { type?: string; text?: string }[] | null;
type Message = { role: string; content: Text; tool_calls?: object[]; tool_call_id?: string };
function text(value: Text) {
  return Array.isArray(value) ? value.filter(part => part.type === "text").map(part => part.text).join("") : value;
}
const u = (content: string) => ({ role: "user", content });
const a = (content: string) => ({ role: "assistant", content });
const toolHistory = [u(prompt), { ...a(first + detached), tool_calls: [call] },
  { role: "tool", tool_call_id: call.id, content: result }];
const stop = ["Guest stops this", "Original stops this"], held = ["first held tail", "second held tail"];
const complete = [...toolHistory, a(final), u(queued), a(follow)];
const expected = [[u(prompt)], toolHistory, [...toolHistory, a(final), u(queued)],
  [...complete, u(stop[0])], [...complete, u(stop[0]), a(held[0]), u(stop[1])]];
let cancelling = -1;
function frame(delta: object, finish_reason: string | null = null) {
  return "data: " + JSON.stringify({ id: "step22-fixture", model,
    choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
}
const sse = (body: string | ReadableStream<Uint8Array>) => new Response(body,
  { headers: { "content-type": "text/event-stream" } });
const done = (delta: object, reason = "stop") => frame(delta, reason) + "data: [DONE]\n\n";
function hold(index: number, initial?: string) {
  return sse(new ReadableStream<Uint8Array>({
    start(channel) {
      streams.set(index, channel);
      if (initial) channel.enqueue(encoder.encode(frame({ content: initial })));
    },
    cancel() { if (streams.delete(index) && index !== cancelling) faults.push(new Error("held stream disconnected")); },
  }));
}
function push(index: number, data: string, close = false) {
  const stream = streams.get(index);
  assert(stream, "held stream is missing");
  stream.enqueue(encoder.encode(data));
  if (close) { streams.delete(index); stream.close(); }
}
function savedTickets() {
  return names(state).filter(name => /^waiting-[0-9a-f]{64}$/.test(name)).flatMap(dir =>
    names(join(state, dir)).filter(name => /^[0-9a-f]{32}$/.test(name)).map(name => {
      const path = join(state, dir, name);
      const stat = lstatSync(path);
      assert(stat.isFile() && (stat.mode & 0o077) === 0 && stat.size < 16384, "invalid fixture queue ticket");
      const row = JSON.parse(readFileSync(path, "utf8"));
      assert(row.ticket === name && row.lane === "followUp" && row.text === queued,
        "queued input was not saved in the follow-up lane");
      return name;
    }));
}
function draftPath() {
  const leases = names(join(state, "session-leases")).filter(name => /^[0-9a-f]{64}\.lock$/.test(name));
  assert.equal(leases.length, 1, "expected one session lease");
  return join(state, "session-leases", leases[0]!, "codedive-answer.partial");
}

function history(path: string, id: string) {
  const raw = readFileSync(path, "utf8");
  assert(raw.endsWith("\n"), "incomplete transcript row");
  const [header, ...log] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header?.type === "session" && header.version === 3 && header.id === id && header.cwd === cwd);
  assert.equal(new Set(log.map(row => row.id)).size, log.length, "duplicate transcript row ID");
  let parent = null;
  for (const row of log) {
    assert(row.type === "message" && typeof row.id === "string" && row.parentId === parent, "broken session chain");
    parent = row.id;
  }
  assert.deepEqual(log.map(row => [row.message.role, text(row.message.content), row.message.stopReason ?? null]), [
    ["user", prompt, null], ["assistant", first + detached, "toolUse"], ["toolResult", result, null],
    ["assistant", final, "stop"], ["user", queued, null], ["assistant", follow, "stop"],
  ], "saved conversation changed or repeated a message");
  const calls = log[1].message.content.filter((block: { type: string }) => block.type === "toolCall");
  assert.equal(calls.length, 1, "tool call was missing or repeated");
  const [toolCall] = calls;
  const toolResult = log[2].message;
  assert.deepEqual([toolCall.id, toolCall.name, toolCall.arguments], [call.id, call.function.name, { path: filename }]);
  assert.deepEqual([toolResult.toolCallId, toolResult.toolName, toolResult.isError], [call.id, call.function.name, false]);
}

const displays: ReturnType<typeof screen>[] = [];
function openDisplay(id?: string, live = false, literal = false) {
  const display = screen(id, live, literal);
  displays.push(display);
  return display;
}
async function imported(id: string, index: number) {
  const marker = "SOURCE_MARKER_" + index, decoy = "COPY_MARKER_" + index;
  const save = (name: string, content: string) => {
    const file = join(sessions, name + ".jsonl");
    const rows = [
      { type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00.000Z" },
      { type: "message", id: "a", parentId: null, message: { role: "user", content } },
    ].map(row => JSON.stringify(row) + "\n").join("");
    writeFileSync(file, rows, { flag: "wx", mode: 0o600 });
    return { file, rows };
  };
  const source = save("renamed-" + index, marker), copy = save(id, decoy);
  const opened = await control("open", "--resume", source.file, "--json");
  const owner = await roster();
  assert.equal(owner.id, id);
  assert.equal(owner.worker, opened.pid);
  assert.equal(owner.socket, opened.socket);
  const namesBefore = names(sessions).sort();
  if (id.startsWith("--")) await denied(id, /expected attach/);
  else await denied(id, /expected attach/, "--unknown");
  for (const literal of id.startsWith("--") ? [true] : id.startsWith("-") ? [false, true] : [false]) {
    const display = openDisplay(id, true, literal);
    await display.draw("selected import " + (literal ? "-- " : "") + id, grid => once(grid, marker) && !grid.includes(decoy));
    assert.deepEqual(await roster(), owner);
    await display.quit();
    assert.deepEqual(await roster(), owner);
    assert.deepEqual(names(sessions).sort(), namesBefore);
    for (const { file, rows } of [source, copy]) assert.equal(readFileSync(file, "utf8"), rows);
  }
  await control("stop", id);
  await wait("import stopped", () => !exists(owner.socket) ? true : undefined);
  assert.deepEqual((await control("list", "--json")).sessions, []);
  for (const { file, rows } of [source, copy]) assert.equal(readFileSync(file, "utf8"), rows);
}
const imports = ["case-A", "-case-A", "--route", "--browse", "--unknown"];
try {
  for (const dir of [state, cwd, home]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(cwd, filename), toolText, { mode: 0o600 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 256 * 1024,
    async fetch(req) {
      const index = posts++;
      try {
        assert(req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions" &&
          !req.headers.has("authorization") && !req.headers.has("proxy-authorization"), "unexpected fixture request");
        const body = await req.json();
        assert(index < allowed && index < expected.length && body.model === model && body.stream === true,
          "unexpected, duplicate or early provider POST");
        assert(body.messages[0]?.role === "system", "missing system message");
        assert.deepEqual((body.messages as Message[]).slice(1).map(row => ({ ...row, content: text(row.content) })),
          expected[index], "provider conversation differs at POST " + (index + 1));
        if (index === 0) {
          assert(body.tools.some((item: { function?: { name?: string } }) => item.function?.name === call.function.name),
            "read_file is not offered");
          return hold(0, first);
        }
        if (index === 1) return hold(1);
        if (index >= 3) return hold(index, held[index - 3]);
        return sse(done({ content: follow }));
      } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
    },
  });

  assert(!exists(socket), "initial door socket already exists");
  await denied("not-running", /no live session/);
  assert(!exists(socket), "invalid ID started a manager");
  const initial = openDisplay();
  await initial.draw("ready input", grid => grid.split("\n").includes("ready>"));
  initial.send(prompt + "\r");
  await initial.draw("first held reply", grid => active(grid) && once(grid, prompt) && once(grid, first));
  initial.send(queued + "\x1b\r");
  await initial.draw("acknowledged follow-up", grid => active(grid) && once(grid, queueLine));
  const room = await roster();
  const journal = join(sessions, room.id + ".jsonl");
  const identity = lstatSync(journal);
  const tickets = savedTickets();
  assert.equal(tickets.length, 1);
  assert.equal(posts, 1);

  const draft = draftPath();
  await initial.quit();
  push(0, frame({ content: detached }));
  await wait("stream progress with no display", () =>
    exists(draft)?.isFile() && readFileSync(draft, "utf8") === first + detached ? true : undefined);
  assert.deepEqual(await roster(), room, "manager or live session changed during detach");
  assert.deepEqual(savedTickets(), tickets);
  assert.equal(posts, 1);

  const pair = [openDisplay(room.id, true), openDisplay(room.id)];
  const bothDraw = (label: string, test: (frame: string) => boolean) =>
    Promise.all(pair.map((display, i) => display.draw(label + " display " + (i + 1), test)));
  await bothDraw("current prompt, partial answer and follow-up",
    grid => active(grid) && once(grid, prompt) && once(grid, first + detached) && once(grid, queueLine));
  assert.deepEqual(savedTickets(), tickets);
  assert.equal(posts, 1);

  allowed = 2;
  push(0, done({ tool_calls: [{ index: 0, ...call }] }, "tool_calls"), true);
  await wait("held tool continuation", () => streams.has(1) ? true : undefined);
  await bothDraw("tool result while follow-up still waits",
    grid => active(grid) && once(grid, toolText) && once(grid, queueLine));
  assert.equal(posts, 2);
  allowed = 3;
  push(1, done({ content: final }), true);
  await bothDraw("complete history exactly once",
    grid => idle(grid) && !grid.includes(queueLine) &&
      [prompt, first + detached, toolText, final, queued, follow].every(marker => once(grid, marker)));
  assert.equal(posts, 3);
  assert.deepEqual(savedTickets(), []);
  assert.deepEqual(await roster(), room);
  assert.deepEqual(names(sessions), [room.id + ".jsonl"]);
  const after = lstatSync(journal);
  assert(after.isFile() && after.nlink === 1 && after.dev === identity.dev && after.ino === identity.ino);
  history(journal, room.id);
  for (const i of [0, 1]) {
    const index = 3 + i;
    allowed = index + 1;
    pair[1 - i]!.send(stop[i]! + "\r");
    await bothDraw("shared answer " + i, grid => active(grid) && once(grid, held[i]!));
    cancelling = index;
    pair[i]!.send("\x1b");
    await bothDraw("stopped from the other display", grid => idle(grid) && once(grid, held[i]!) &&
      /aborted|cancelled|incomplete|interrupted/i.test(grid));
    await wait("provider received cancellation", () => !streams.has(index) || undefined, 1600);
    cancelling = -1;
    assert.equal(posts, allowed);
  }
  const latest = readFileSync(journal, "utf8").trimEnd().split("\n").slice(-4).map(line => JSON.parse(line).message);
  assert.deepEqual(latest.map(item => [text(item.content), item.stopReason ?? null]),
    [[stop[0], null], [held[0], "aborted"], [stop[1], null], [held[1], "aborted"]]);
  await Promise.all(pair.map(display => display.quit()));
  await denied(journal, /no live session|expected attach/);
  assert.deepEqual(await roster(), room);
  const bytes = readFileSync(journal);
  await control("stop", room.id);
  await wait("worker gone", () => !exists(room.socket) ? true : undefined);
  await denied(room.id, /no live session/);
  assert.deepEqual((await control("list", "--json")).sessions, []);
  assert.deepEqual(names(sessions), [room.id + ".jsonl"]);
  assert.deepEqual(readFileSync(journal), bytes, "attach changed a stopped transcript");
  for (const [i, id] of imports.entries()) await imported(id, i);
} finally {
  const screens = await Promise.allSettled(displays.map(display => display.cleanup()));
  let stopped = false;
  try {
    if (exists(socket)?.isSocket()) await control("shutdown", "--force");
    await wait("owned door and workers closed", () =>
      !exists(socket) && !names(state).some(name => /^(chat|ctl)-.*\.sock$/.test(name)) ? true : undefined, 6000, false);
    stopped = true;
  } finally {
    if (server) await bounded(Promise.resolve(server.stop(true)), "mock provider closeout", 1500);
    if (stopped) rmSync(root, { recursive: true, force: true });
  }
  assert(screens.every(result => result.status === "fulfilled"), "a display failed to close");
}
if (faults.length) throw faults[0];
assert.equal(posts, 5, "unexpected POST during closeout");
console.log(JSON.stringify({ providerPosts: posts, reattached: true, concurrentDisplays: 2,
  imported: imports.length, detachedProgress: true, savedFollowUp: true, cancellations: 2, historyRows: 10 }));
