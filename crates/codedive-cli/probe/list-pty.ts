// Run directly under disposable Linux container init with --network=none.
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , supplied, helper, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.ppid === 1 && supplied && helper &&
  isAbsolute(supplied) && isAbsolute(helper) && (!option || option === "--extended") && !extra.length,
  "usage: bun list-pty.ts /abs/codedive /abs/bench/c01-runner/pty.ts [--extended], directly under container init");
assert(/^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "expected a disposable container init");
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const binary = realpathSync(supplied), count = option ? 5000 : 100;
const root = realpathSync(mkdtempSync("/tmp/cd-s27-")), state = join(root, "agent"), home = join(root, "home");
const cwd = join(root, "project"), sessions = join(state, "sessions"), socket = join(state, "door.sock");
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const model = "picker-fixture", startPrompt = "Hold the live fixture worker", held = "Live keeper is streaming";
const draft = "Draft kept across the picker", finish = "Live keeper completed";
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const LEFT = "\x1b[D", DOWN = "\x1b[B", ESC = "\x1b", CLEAR = "\x01\x0b", ENTER = "\r";
const stamp = "2026-01-02T00:00:00.000Z", line = (row: object) => JSON.stringify(row) + "\n";
const faults: unknown[] = [], encoder = new TextEncoder();
let grid = "", output = "", daemonLog = "", generation = 0, posts = 0, ptyBytes = 0, rosterChecks = 0;
let closing = false, stream: ReadableStreamDefaultController<Uint8Array> | undefined;

type Child = ReturnType<typeof Bun.spawn>;
type Room = { activeSessionId: string; pid: number; socket: string };
type ManagerReply = Partial<Room> & { sessions?: Room[]; shutdown?: boolean };
let daemon: Child | undefined, display: Child | undefined, terminal: Bun.Terminal | undefined;
let provider: ReturnType<typeof Bun.serve> | undefined, live: Room | undefined;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;

async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 8000): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    if (!closing && faults.length) throw faults[0];
    const value = await read();
    if (value !== undefined) return value;
    assert(performance.now() < until, label + " timed out\n" + grid.slice(-600));
    await Bun.sleep(8);
  }
}
function door(request: object): Promise<ManagerReply | undefined> {
  return new Promise((resolve, reject) => {
    const peer = createConnection({ path: socket }).setEncoding("utf8");
    let data = "";
    peer.once("connect", () => peer.write(line({ cwd, ...request })));
    peer.on("data", (part: string) => {
      try {
        data += part;
        assert(data.length < 65536, "manager response exceeded fixture bound");
        const end = data.indexOf("\n");
        if (end < 0) return;
        resolve(JSON.parse(data.slice(0, end)));
      } catch (e) { reject(e); }
      peer.destroy();
    });
    peer.once("error", error => {
      if (["ECONNREFUSED", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) resolve(undefined);
      else reject(error);
    });
    peer.once("close", () => resolve(undefined));
    peer.setTimeout(3000, () => peer.destroy());
  });
}
async function sameWorker() {
  const roster = await door({ op: "list" });
  assert(roster && roster.pid === daemon?.pid && Array.isArray(roster.sessions) && live, "manager identity changed");
  const workers = roster.sessions.filter(row => Number.isSafeInteger(row.pid) && row.pid > 1)
    .map(({ activeSessionId, pid, socket }) => ({ activeSessionId, pid, socket }));
  assert.deepEqual(workers, [live], "picker started, switched or lost a worker");
  rosterChecks++;
}

function digits(n: number, alphabet: string, width: number): string {
  let value = "";
  for (let i = 0; i < width; i++) {
    value = alphabet[n % alphabet.length] + value;
    n = Math.floor(n / alphabet.length);
  }
  assert(n === 0);
  return value;
}
type Fixture = { ordinal: number; id: string; title: string; path: string; tail: string; last: string; bytes: string };
const known: Fixture[] = [];
function specify(ordinal: number, title?: string): Fixture {
  const tag = digits(ordinal, "abcdefghijklmnopqrstuvwxyz", 3);
  const suffix = digits(ordinal, "02345689", 8);
  const id = ordinal === 0 ? "00000017-7c88-7000-8000-000000000017" : suffix + "-7c88-7000-8000-0000" + suffix;
  const path = join(sessions, stamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
  const fixture = { ordinal, id, title: title ?? "Saved fixture " + tag,
    path, tail: "[tail:step27-" + tag + "]", last: "", bytes: "" };
  known.push(fixture);
  return fixture;
}
function writeSaved(f: Fixture) {
  // Make the ID-only hit newer than the title hit so recency alone fails ranking.
  const order = f.ordinal < 2 ? 1 - f.ordinal : f.ordinal;
  const time = new Date(Date.parse(stamp) + 1000 * order), at = time.toISOString();
  const make = (type: string, id: string, parentId: string | null, data: object) =>
    line({ type, id, parentId, timestamp: at, ...data });
  f.last = "0000a003";
  f.bytes = line({ type: "session", version: 3, id: f.id, cwd, timestamp: at }) +
    make("session_info", "0000a001", null, { name: f.title }) +
    make("message", "0000a002", "0000a001", { message: { role: "user", content: "Fixture prompt " + f.ordinal,
      timestamp: time.getTime() } }) +
    make("message", f.last, "0000a002", { message: { role: "assistant", content: [{ type: "text", text: f.tail }],
      stopReason: "stop", api: "openai-completions", provider: "fixture", model, usage, timestamp: time.getTime() } });
  writeFileSync(f.path, f.bytes, { flag: "wx", mode: 0o600 });
  utimesSync(f.path, time, time);
}
function retitle(f: Fixture, title: string) {
  const id = (Number.parseInt(f.last, 16) + 1).toString(16).padStart(8, "0");
  const row = line({ type: "session_info", id, parentId: f.last, timestamp: new Date().toISOString(), name: title });
  assert(readFileSync(f.path, "utf8") === f.bytes);
  appendFileSync(f.path, row);
  f.bytes += row;
  f.last = id;
  f.title = title;
}

// Check the visible header, focus marker and search prompt together.
const printed = () => grid.split("\n");
const isPicker = () => printed().some(row => /^Sessions\b/i.test(row));
const searchLine = (query: string) => printed().some(row => row.trimEnd() === ("search> " + query).trimEnd());
const isLive = () => !isPicker() && /^running\b/im.test(grid) && grid.includes(held) &&
  printed().some(row => row === "ready> " + draft);
function idHint(row: string, f: Fixture) {
  const tokens = row.match(/[0-9a-f-]{8,}/gi) ?? [];
  return tokens.includes(f.id) || tokens.includes(f.id.slice(0, 8)) || tokens.includes(f.id.slice(-8));
}
const includesFixture = (row: string, f: Fixture) => row.includes(f.title) || idHint(row, f);
const diagnostic = /\b(?:invalid|corrupt|damaged|skipping|UTF-?8)\b/i;
const results = () => printed().filter(row => !/^(?:search>|Sessions\b)/i.test(row) &&
  !diagnostic.test(row) && known.some(item => includesFixture(row, item)));
function focused() {
  const selected = results().find(row => /^[>›❯▶]\s/.test(row));
  if (!selected) return;
  const matches = known.filter(item => includesFixture(selected, item));
  return matches.length === 1 ? matches[0] : matches.find(item => idHint(selected, item));
}
function send(keys: string) {
  assert(display && alive(display) && terminal, "display exited before input");
  emulation.input();
  const before = generation;
  terminal.write(keys);
  return before;
}
const paint = (label: string, check: () => boolean, before = -1) =>
  wait(label, () => {
    assert(display && alive(display), "display exited before " + label);
    return generation > before && check() ? true : undefined;
  });
async function picker() {
  assert(isLive(), "the unsent draft must be on the live screen before entering the picker");
  const from = send("\x01" + LEFT);
  await paint("Left opens Sessions and its search", () => isPicker() && printed().some(row => /^search>/.test(row)), from);
  if (!searchLine("")) await search("");
}
async function search(query: string) {
  assert(isPicker());
  const from = send(CLEAR + query);
  await paint("picker query " + query, () => isPicker() && searchLine(query), from);
}
async function only(f: Fixture) {
  await paint("one result for " + f.title, () => results().length === 1 && includesFixture(results()[0]!, f));
}
async function back() {
  assert(!isLive());
  if (!isPicker()) await paint("Esc leaves the saved preview", () => isPicker() || isLive(), send(ESC));
  if (isPicker()) await paint("Esc restores the active draft", isLive, send(ESC));
  await sameWorker();
}
async function preview(f: Fixture) {
  const before = lstatSync(f.path, { bigint: true }), raw = readFileSync(f.path);
  await paint("read-only tail of " + f.title, () => !isPicker() && grid.split(f.tail).length === 2, send(ENTER));
  await sameWorker();
  const after = lstatSync(f.path, { bigint: true });
  assert(before.dev === after.dev && before.ino === after.ino && before.mtimeNs === after.mtimeNs &&
    readFileSync(f.path).equals(raw), "preview wrote or replaced a saved journal");
  await back();
}

async function sweep(expected: Fixture[]) {
  const wanted = new Set(expected.map(f => f.id)), seen = new Set<string>();
  const first = await wait("first visible selection", focused);
  let item = first;
  while (seen.size < wanted.size) {
    assert(wanted.has(item.id) && !seen.has(item.id), "picker omits, duplicates or adds a session while scrolling");
    seen.add(item.id);
    if (seen.size === wanted.size) break;
    const earlier = item.id, changed = send(DOWN);
    item = await wait("next picker selection", () => {
      const row = focused();
      return generation > changed && row && row.id !== earlier ? row : undefined;
    });
  }
  send(DOWN);
  await Bun.sleep(100);
  const boundary = focused();
  assert(boundary && (boundary.id === item.id || boundary.id === first.id), "unexpected row after the final session");
  await sameWorker();
  return seen.size;
}

const emulation = new TerminalScreen((frame: string) => { grid = frame; generation++; });
const saved = Array.from({ length: count }, (_, i) => specify(i, ["Invoice May", "Bug 17 login"][i]));
const keeper = specify(count + 10, "Hold fixture"), newcomer = specify(count + 20, "Arrived fixture");
const sse = (text: string, finish_reason: string | null) =>
  "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason }] }) + "\n\n";
let firstSweep: number | null = null, secondSweep: number | null = null;
let openMs = 0, firstResultsMs = 0, failure: unknown, monitor: Promise<void> | undefined;
try {
  for (const dir of [state, home, cwd, sessions]) mkdirSync(dir, { mode: 0o700 });
  for (const f of [...saved, keeper]) writeSaved(f);
  provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, maxRequestBodySize: 65536,
    async fetch(req) {
      try {
        assert(++posts === 1 && req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions" &&
          !req.headers.has("authorization") && !req.headers.has("proxy-authorization"), "unexpected picker POST");
        const body = await req.json();
        assert(body.model === model && body.messages.at(-1)?.content === startPrompt);
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; stream.enqueue(encoder.encode(sse(held, null))); },
          cancel() { if (stream && !closing) faults.push(new Error("picker interrupted the held worker")); },
        }), { headers: { "content-type": "text/event-stream" } });
      } catch (e) { faults.push(e); return new Response(null, { status: 400 }); }
    },
  });
  const base = [binary, "--socket", socket], local = ["--local", String(provider.port), "--model", model];
  daemon = Bun.spawn([...base, "serve", state, ...local], { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  void daemon.stderr.pipeTo(new WritableStream<Uint8Array>({ write(chunk) {
    daemonLog = (daemonLog + new TextDecoder().decode(chunk)).slice(-65536);
  } })).catch(e => { if (!closing) faults.push(e); });
  const rosterBefore = await wait("fresh manager", () => door({ op: "list" }));
  assert(rosterBefore.pid === daemon.pid && rosterBefore.sessions &&
    rosterBefore.sessions.every(row => !Number.isSafeInteger(row.pid) || row.pid <= 1));
  const opened = await door({ op: "open", id: keeper.id });
  assert(opened?.activeSessionId === keeper.id && opened.pid && opened.socket);
  live = { activeSessionId: keeper.id, pid: opened.pid, socket: opened.socket };
  await sameWorker();
  monitor = (async () => {
    while (!closing) { await sameWorker(); await Bun.sleep(75); }
  })().catch(e => { if (!closing) faults.push(e); });

  const decoder = new TextDecoder();
  terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    try {
      ptyBytes += bytes.length;
      assert(ptyBytes < 4 * 1024 * 1024, "picker PTY output exceeded fixture bound");
      output = (output + decoder.decode(bytes, { stream: true })).slice(-65536);
      emulation.write(bytes, (reply: string) => term.write(reply));
    } catch (e) { faults.push(e); }
  } });
  display = Bun.spawn([...base, "ui", state, "--sync", ...local, "--resume", keeper.id], { cwd, env, terminal });
  await paint("initial prompt", () => printed().includes("ready>"));
  await paint("held live answer", () => grid.includes(held), send(startPrompt + ENTER));
  await paint("unsent draft", isLive, send(draft));
  const started = performance.now();
  await picker();
  openMs = performance.now() - started;
  await paint("active worker is running", () => results().some(row =>
    includesFixture(row, keeper) && /\brunning\b/.test(row)));
  firstResultsMs = performance.now() - started;
  if (!option) firstSweep = await sweep([...saved, keeper]);
  else {
    for (const f of [saved[1]!, saved.at(-1)!]) { await search(f.title); await only(f); }
  }

  await search(saved[2]!.title);
  await only(saved[2]!);
  await preview(saved[2]!);
  await picker();
  await search("17");
  await paint("title result precedes ID-only result", () => {
    const rows = results();
    return rows.length === 2 && rows[0]!.includes(saved[1]!.title) &&
      rows[1]!.includes(saved[0]!.title) && idHint(rows[1]!, saved[0]!);
  });
  await preview(saved[1]!);
  await picker();

  const removed = saved[5]!, removedPath = join(root, "removed.jsonl");
  await search(removed.title);
  await only(removed);
  renameSync(removed.path, removedPath);
  await paint("deleted session disappears without input", () => results().length === 0);
  await search(newcomer.title);
  await paint("new title initially absent", () => results().length === 0);
  writeSaved(newcomer);
  await only(newcomer);
  const renamed = saved[4]!, renamedTitle = "Retitled fixture";
  await search(renamedTitle);
  await paint("replacement title initially absent", () => results().length === 0);
  retitle(renamed, renamedTitle);
  await only(renamed);
  await search(removed.title);
  await paint("removed session still absent", () => results().length === 0);
  renameSync(removedPath, removed.path);
  await only(removed);
  await back();
  await picker();
  await search(renamedTitle);
  await only(renamed);

  const bad = saved[8]!, badPath = join(root, "invalid-original.jsonl");
  await search(bad.title);
  await only(bad);
  renameSync(bad.path, badPath);
  const damaged = Buffer.from(bad.bytes);
  damaged[0] = 0xff;
  writeFileSync(bad.path, damaged, { flag: "wx", mode: 0o600 });
  await paint("invalid UTF-8 file disappears", () => results().length === 0);
  await wait("diagnostic names the damaged file", () => {
    const combined = (grid + "\n" + output + "\n" + daemonLog).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const name = combined.lastIndexOf(basename(bad.path));
    return name >= 0 && diagnostic.test(combined.slice(Math.max(0, name - 180), name + 180)) ? true : undefined;
  });
  await back();
  await picker();
  if (!option) secondSweep = await sweep([...saved.filter(f => f !== bad), keeper, newcomer]);
  else {
    for (const f of [saved[1]!, saved.at(-1)!, newcomer, renamed]) { await search(f.title); await only(f); }
  }
  assert(readFileSync(bad.path).equals(damaged), "picker rewrote the damaged file");
  await search(bad.title);
  unlinkSync(bad.path);
  renameSync(badPath, bad.path);
  await only(bad);
  const [left, right] = saved.slice(6, 8);
  retitle(left!, "Ambiguous fixture");
  retitle(right!, "Ambiguous fixture");
  await search("Ambiguous fixture");
  await paint("equal titles have distinguishable IDs", () => {
    const rows = results();
    return rows.length === 2 && rows.some(row => idHint(row, left!)) && rows.some(row => idHint(row, right!));
  });
  await search(right!.id);
  await only(right!);
  await preview(right!);

  for (const f of [...saved, newcomer]) assert(readFileSync(f.path, "utf8") === f.bytes, "saved log changed while browsing");
  assert.equal(posts, 1);
  await paint("blank editor before detach", () => printed().includes("ready>"), send(CLEAR));
  assert(stream);
  const heldStream = stream;
  stream = undefined;
  heldStream.enqueue(encoder.encode(sse(finish, "stop") + "data: [DONE]\n\n"));
  heldStream.close();
  await paint("same worker completed", () => /^idle\b/im.test(grid) && grid.includes(finish));
  await sameWorker();
  send("\x04");
  await wait("normal UI detach", () => display!.exitCode === 0 ? true : undefined);
  assert(!display.signalCode);
} catch (e) { failure = e; throw e; }
finally {
  closing = true;
  terminal?.close();
  try {
    await monitor;
    if (display) await wait("display closeout", () => !alive(display!) ? true : undefined, 3500);
    if (daemon) {
      assert((await door({ op: "list" }))?.pid === daemon.pid, "owned manager not confirmed for closeout");
      assert((await door({ op: "shutdown" }))?.shutdown === true);
      await wait("manager closeout", () => daemon!.exitCode === 0 ? true : undefined, 5000);
    }
    rmSync(root, { recursive: true, force: true });
  } catch (e) {
    if (!failure) throw e;
    console.error("Fixture cleanup unconfirmed. Remove the disposable container.");
  } finally { if (provider) await provider.stop(true); }
}
assert(!faults.length && posts === 1);
console.log(JSON.stringify({ saved: count, firstSweep, secondSweep, matchedWorkerCount: 1, rosterChecks,
  openMs: Math.round(openMs * 10) / 10, firstResultsMs: Math.round(firstResultsMs * 10) / 10, providerPosts: posts, draftPreserved: true }));
