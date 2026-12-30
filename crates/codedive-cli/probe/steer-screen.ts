// Linux PTY probe. Use an isolated namespace with loopback only, e.g. --network none.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun steer-screen.ts /absolute/client");
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-steer-screen-"));
const state = join(root, "agent"), cwd = join(root, "project"), home = join(root, "home");
const socket = join(state, "door.sock"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const enter = "\r", followEnter = "\x1b\r", up = "\x1b[1;3A", down = "\x1b[1;3B";
const escape = "\x1b", clear = "\x01\x0b";
const starter = "begin held answer", original = "original steering prompt", edited = "edited steering prompt";
const deleted = "discard this queued prompt", follow = "follow after controls", draft = "unsent draft marker";
const stopPrompt = "show a partial result", recovery = "continue with this prompt";
const firstPrefix = "first visible sample", firstTail = " and its ending";
const retained = "visible partial marker", late = "late tail must stay out";
const turns = [
  [starter, firstPrefix + firstTail],
  [edited, "steering delivered marker"],
  [follow, "follow-up delivered marker"],
  [stopPrompt, retained],
  [recovery, "recovery delivered marker"],
] as const;
const posted: string[] = [], faults: unknown[] = [];
let allowed = 1, lateAttempted = false;
let firstStream: ReadableStreamDefaultController<Uint8Array> | undefined;
let stopStream: ReadableStreamDefaultController<Uint8Array> | undefined;

async function wait<T>(label: string, read: () => T | undefined, ms = 6000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, `${label} timed out after ${posted.length} POSTs\n${grid.slice(-500)}`);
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
async function shutdown() {
  const child = Bun.spawn(cmd("shutdown", "--force"), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try { assert.equal(await bounded(child.exited, "shutdown request"), 0); }
  finally {
    if (alive(child)) child.kill("SIGKILL");
    await bounded(child.exited, "shutdown request reaped", 1500);
  }
}

let terminal: Bun.Terminal | undefined, ui: Child | undefined, door: Child | undefined;
let server: ReturnType<typeof Bun.serve> | undefined, serial = 0, grid = "", received = 0;
const screen = new TerminalScreen(value => { grid = value; serial++; });
function send(input: string) {
  assert(ui && alive(ui), "UI exited before input");
  screen.input();
  terminal!.write(input);
}

function drawn(label: string, matches: (rows: string[]) => boolean, after = 0) {
  return wait(label, () => {
    assert(ui && alive(ui), "UI exited before " + label);
    const rows = grid.split("\n");
    return serial > after && matches(rows) ? rows : undefined;
  });
}

const rowLabel = /^(?:> )?(?:Steering|Follow-up) [1-9]\d*: /;
const running = (rows: string[]) => rows.some(row => /^running\b/i.test(row));
const idle = (rows: string[]) => rows.some(row => /^idle\b/i.test(row));
function waiting(steering: string[], followUp: string[], editor: string, selected?: string) {
  const lane = (label: string, items: string[]) => items.map((text, index) =>
    `${selected === text ? "> " : ""}${label} ${index + 1}: ${text}`);
  const expected = [...lane("Steering", steering), ...lane("Follow-up", followUp)];
  return (rows: string[]) => {
    const actual = rows.filter(row => rowLabel.test(row));
    const input = `${selected ? "edit>" : "ready>"} ${editor}`.trimEnd();
    return running(rows) && actual.length === expected.length && expected.every((line, i) => actual[i] === line) &&
      rows.includes(input);
  };
}

async function action(keys: string, label: string, check: (rows: string[]) => boolean) {
  const before = serial;
  send(keys);
  await drawn(label, check, before);
}

type Message = { role: string; content: string | { text?: string }[] | null };
function content(value: Message["content"]) {
  return Array.isArray(value) ? value.map(part => part.text ?? "").join("") : value;
}
function history(index: number) {
  const rows: (readonly [string, string])[] = [];
  for (const [prompt, reply] of turns.slice(0, index)) rows.push(["user", prompt], ["assistant", reply]);
  rows.push(["user", turns[index][0]]);
  return rows;
}

const encoder = new TextEncoder();
function chunk(value: string, finish_reason: string | null = null) {
  return "data: " + JSON.stringify({ id: "steer-screen", model, choices: [{ index: 0,
    delta: value ? { content: value } : {}, finish_reason }] }) + "\n\n";
}
const finished = (value: string) => chunk(value) + chunk("", "stop") + "data: [DONE]\n\n";
const sse = (body: string | ReadableStream<Uint8Array>) => new Response(body, { headers: { "content-type": "text/event-stream" } });
function held(prefix: string, save: (channel: ReadableStreamDefaultController<Uint8Array>) => void) {
  return sse(new ReadableStream<Uint8Array>({ start(channel) {
    save(channel);
    channel.enqueue(encoder.encode(chunk(prefix)));
  } }));
}
function release(channel: ReadableStreamDefaultController<Uint8Array>, tail: string) {
  channel.enqueue(encoder.encode(finished(tail)));
  channel.close();
}

let completed = false, pressed = 0, closed = 0;
try {
  for (const directory of [state, cwd, home]) mkdirSync(directory, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json();
      const index = posted.length;
      assert(body.model === model && body.stream === true && index < allowed && index < turns.length,
        "unexpected provider request");
      const messages = body.messages as Message[];
      assert.deepEqual(messages.filter(row => row.role !== "system").map(row => [row.role, content(row.content)]),
        history(index), "provider conversation at POST " + (index + 1));
      if (index === 4) assert(lateAttempted, "recovery POST preceded the late-stream check");
      posted.push(turns[index][0]);
      if (index === 0) return held(firstPrefix, channel => { firstStream = channel; });
      if (index === 3) {
        request.signal.addEventListener("abort", () => { closed = performance.now(); }, { once: true });
        return held(retained, channel => { stopStream = channel; });
      }
      return sse(finished(turns[index][1]));
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 20000, maxTokens: 1000 }],
  } } }), { mode: 0o600 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model }), { mode: 0o600 });
  const local = ["--local", String(server.port), "--model", model];
  door = Bun.spawn(cmd("serve", state, ...local), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await wait("foreground door socket", () => {
    assert(door && alive(door), "foreground door exited before binding");
    return lstatSync(socket, { throwIfNoEntry: false })?.isSocket() ? true : undefined;
  });
  terminal = new Bun.Terminal({ cols: 120, rows: 36, data(_, bytes) {
    if (received > 512 * 1024) return;
    received += bytes.byteLength;
    if (received > 512 * 1024) { faults.push(new Error("PTY output limit exceeded")); return; }
    try { screen.write(bytes, reply => { terminal?.write(reply); }); }
    catch (error) { faults.push(error); }
  } });
  ui = Bun.spawn(cmd("ui", state, ...local, "--sync"), { cwd, env, terminal });
  await drawn("ready input", rows => rows.includes("ready>"));
  await action(starter + enter, "held first answer", rows => running(rows) && rows.includes(firstPrefix));

  await action(follow + followEnter, "follow-up outside editor", waiting([], [follow], ""));
  await action(original + enter, "steering outside editor", waiting([original], [follow], ""));
  const queued = [original, deleted];
  await action(deleted + enter, "both steering prompts queued", waiting(queued, [follow], ""));
  await action(draft, "unsent draft before browse", waiting(queued, [follow], draft));
  await action(up, "Alt+Up selects last follow-up", waiting(queued, [follow], follow, follow));
  await action(up, "Alt+Up selects previous steering", waiting(queued, [follow], deleted, deleted));
  await action(down, "Alt+Down returns to follow-up", waiting(queued, [follow], follow, follow));
  await action(escape, "Escape restores draft without abort", waiting(queued, [follow], draft));

  await action(down, "select first steering for edit", waiting(queued, [follow], original, original));
  await action(clear + edited, "edit buffer distinct from admitted queue row", waiting(queued, [follow], edited, original));
  const changed = [edited, deleted];
  await action(enter, "edited queue row replaces original", waiting(changed, [follow], draft));
  await action(down, "select replacement steering row", waiting(changed, [follow], edited, edited));
  await action(down, "select second steering for deletion", waiting(changed, [follow], deleted, deleted));
  await action(clear, "blank edit has not yet deleted queue row", waiting(changed, [follow], "", deleted));
  await action(enter, "blank submission deletes only selected row", waiting([edited], [follow], draft));
  assert.deepEqual(posted, [starter]);
  await action(clear, "clear draft without submitting it", waiting([edited], [follow], ""));

  assert(firstStream, "held queue stream not started");
  allowed = 3;
  release(firstStream, firstTail);
  await drawn("steering then follow-up drained", rows => idle(rows) && rows.includes(turns[2][1]) &&
    !rows.some(row => rowLabel.test(row)));
  assert.deepEqual(posted, [starter, edited, follow]);

  allowed = 4;
  await action(stopPrompt + enter, "active turn paints retained partial", rows => running(rows) && rows.includes(retained));
  pressed = performance.now();
  await action(escape, "active Escape leaves an interrupted partial", rows => idle(rows) && rows.includes(retained) &&
    rows.some(row => /\b(?:aborted|interrupted|cancelled|canceled|incomplete)\b/i.test(row)) && !rows.includes(late));
  assert(stopStream, "held abort stream not started");
  await wait("provider connection closed by Escape", () => closed || undefined, 1200);
  assert(closed >= pressed && closed - pressed < 1000, "provider did not disconnect within a second");
  lateAttempted = true;
  try { release(stopStream, late); } catch { /* abort may already have closed the mock stream */ }
  allowed = 5;
  await action(recovery + enter, "next turn answers after abort", rows => idle(rows) && rows.includes(turns[4][1]) &&
    !rows.includes(late));
  assert.deepEqual(posted, turns.map(([prompt]) => prompt));
  send("\x04");
  assert.equal(await bounded(ui.exited, "UI detach"), 0);
  assert(!ui.signalCode);
  completed = true;
} finally {
  if (ui && alive(ui)) {
    terminal?.close();
    terminal = undefined;
    try { await bounded(ui.exited, "PTY closeout", 1000); }
    catch { if (alive(ui)) ui.kill("SIGKILL"); }
  }
  let shut = !door;
  try {
    if (door && alive(door)) { await shutdown(); shut = await bounded(door.exited, "door closeout") === 0; }
  } finally {
    if (door && alive(door)) door.kill("SIGKILL");
    await Promise.allSettled([ui, door].filter(Boolean).map(child => bounded(child!.exited, "owned exit", 1500)));
    terminal?.close();
    if (server) await bounded(Promise.resolve(server.stop(true)), "provider closeout", 1500);
    if (shut) rmSync(root, { recursive: true, force: true });
    else if (completed) assert.fail("door shutdown unconfirmed; fixture state retained");
  }
}
if (faults.length) throw faults[0];
console.log(JSON.stringify({ provider_posts: posted.length, queue_edits: 1, queue_deletions: 1, close_ms: Math.round(closed - pressed), abort_recovery: true }));
