// Linux PTY fixture. Run directly under disposable container init with --network none.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , candidate, helper, ...extra] = Bun.argv;
assert(process.platform === "linux" && candidate && helper && isAbsolute(candidate) && isAbsolute(helper) && !extra.length,
  "usage: bun slash-pty.ts /abs/codedive /abs/bench/c01-runner/pty.ts");
assert(process.ppid === 1 && /^(docker-init|tini|catatonit|dumb-init|podman-init)$/
  .test(readFileSync("/proc/1/comm", "utf8").trim()), "run directly under a private container init");
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "expected isolated loopback");
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const binary = realpathSync(candidate), root = realpathSync(mkdtempSync("/tmp/cd-slash-"));
const state = join(root, "agent"), home = join(root, "home"), cwd = join(root, "project");
const socket = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const system = "Synthetic system note for the slash fixture";
const expected = ["/zzzz hello", "first words", "public main", "question one", "question two", "focus on the result"], name = "Test Name";
const replies = ["Clipboard fixture Ω\nSecond assistant line", "New conversation reply marker", "main end", "private response one", "private response two"];
let release: (() => void) | undefined;
const usage = { prompt_tokens: 321, completion_tokens: 45, total_tokens: 366 };
const faults: unknown[] = [], posted: string[] = [];
let allowed = 0, contacts = 0, revision = 0, grid = "", raw = "", bytesSeen = 0;
const deadline = performance.now() + 90000;
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const command = (...args: string[]) => [binary, "--socket", socket, ...args];

async function wait<T>(label: string, measure: () => T | undefined, ms = 6500): Promise<T> {
  const end = Math.min(deadline, performance.now() + ms);
  for (;;) {
    if (faults.length) throw faults[0];
    const value = measure();
    if (value !== undefined) return value;
    assert(performance.now() < end, `${label} timed out after ${contacts} provider contacts\n${grid.slice(-350)}`);
    await Bun.sleep(5);
  }
}
async function bounded<T>(work: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}

type Child = ReturnType<typeof Bun.spawn>;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;
let door: Child | undefined, ui: Child | undefined, terminal: Bun.Terminal | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
const parser = new TerminalScreen((frame: string) => { grid = frame; revision++; });
function send(bytes: string) { assert(ui && alive(ui)); parser.input(); terminal!.write(bytes); }
function drawn(label: string, test: (view: string) => boolean, after = 0) {
  return wait(label, () => {
    assert(ui && alive(ui), `display exited before ${label}`);
    return revision > after && test(grid) ? true : undefined;
  });
}
function action(bytes: string, label: string, test: (view: string) => boolean) {
  const before = revision;
  send(bytes);
  return drawn(label, test, before);
}

const rows = (value: string) => value.split("\n");
const ready = (value: string, text = "") => rows(value).includes(text ? "ready> " + text : "ready>");
const idle = (value: string) => /^idle\b/im.test(value);
const panelOpen = (value: string) => /\bEsc\s+(?:to\s+)?close\b/i.test(value);
const countPosts = (count: number) => assert(contacts === count && posted.length === count, "local action reached the provider");
function menu(value: string) {
  return rows(value).flatMap(row => {
    const match = /^\s*(?:(?:>|›|▸|»|•)\s+)?(\/[a-z][a-z-]*)\s+\S/.exec(row);
    return match ? [match[1]] : [];
  });
}
async function empty() {
  if (!ready(grid)) await action("\x01\x0b", "empty editor", value => ready(value) && !panelOpen(value));
}
async function panel(input: string, title: RegExp, inspect: (view: string) => boolean) {
  await empty();
  const count = posted.length;
  await action(input + "\r", `${input} panel`, value => panelOpen(value) && title.test(rows(value)[0]) && inspect(value));
  countPosts(count);
  await action("\x1b", `${input} Esc close`, value => !panelOpen(value) && ready(value));
  countPosts(count);
}

function count(value: string, label: string, number: number) {
  const gap = "[ \\t:·=–-]*";
  return new RegExp(`(?:\\b${label}${gap}${number}\\b|\\b${number}${gap}${label}\\b)`, "i").test(value);
}
function sessionPanel(id: string, pairs: number, title?: string) {
  return panel("/session", /^session\b/i, view => view.includes(id) && (!title || view.includes(title)) &&
    count(view, "users?(?: messages?)?", pairs) && count(view, "assistants?(?: messages?)?", pairs));
}

function logs() {
  return (exists(sessions) ? readdirSync(sessions) : []).filter(file => file.endsWith(".jsonl")).map(file => {
    const path = join(sessions, file), bytes = readFileSync(path), stat = lstatSync(path, { bigint: true });
    assert(stat.isFile() && bytes.at(-1) === 10, "unfinished session journal");
    const [header, ...records] = bytes.subarray(0, -1).toString("utf8").split("\n").map(line => JSON.parse(line));
    assert(header.type === "session" && header.version === 3 && typeof header.id === "string" && header.cwd === cwd);
    const messages = records.filter(row => row.type === "message").map(({ message }) => [message.role,
      typeof message.content === "string" ? message.content : message.content.map((part: { text?: string }) => part.text ?? "").join("")]);
    return { id: header.id as string, bytes, inode: `${stat.dev}:${stat.ino}`, messages };
  });
}
type Journal = ReturnType<typeof logs>[number];
function same(saved: Journal) {
  const current = logs().find(row => row.id === saved.id);
  assert(current && current.inode === saved.inode && current.bytes.equals(saved.bytes), "previous chat changed on session switch");
}
function chat(index: number, except: string[] = []) {
  const found = logs().filter(row => !except.includes(row.id));
  assert.equal(found.length, 1, "expected one matching saved chat");
  assert.deepEqual(found[0].messages, [["user", expected[index]], ["assistant", replies[index]]]);
  return found[0];
}

function answer(text: string) {
  const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
  return new Response(data({ id: "slash-fixture", model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) +
    data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + data({ choices: [], usage }) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}
const clip = (after: number) => [...raw.slice(after).matchAll(/\x1b\]52;[^;\x1b\x07]*;([A-Za-z0-9+/]+={0,2})(?:\x07|\x1b\\)/g)];
const completeReply = (value: string, index: number) => ready(value) && idle(value) &&
  replies[index].split("\n").every(text => rows(value).includes(text));

let failure: unknown;
try {
  for (const dir of [state, home, cwd]) mkdirSync(dir, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 65536, async fetch(request) {
    const index = contacts++;
    try {
      assert(index < allowed && index < expected.length && request.method === "POST" &&
        new URL(request.url).pathname === "/v1/chat/completions" && !request.headers.has("authorization") &&
        !request.headers.has("proxy-authorization"), "unexpected provider contact");
      const body = await request.json();
      if (index === 5) {
        assert(body.model === model && body.stream === true && body.messages[0].content.includes("You write summaries."));
        assert.equal(body.tools, undefined);
        assert(body.messages[1].content.includes(expected[index]) && body.messages[1].content.includes(expected[2]));
        assert(!/question one|question two|private response/.test(JSON.stringify(body)));
        posted.push(expected[index]);
        return answer("Public context compressed");
      }
      assert(body.model === model && body.stream === true && body.messages[0]?.role === "system" &&
        typeof body.messages[0].content === "string" && body.messages[0].content.includes(system));
      if (index <= 2) {
        assert.deepEqual(body.messages.slice(1), [{ role: "user", content: expected[index] }], "wrong raw prompt or inherited chat history");
      } else {
        assert.equal(body.tools, undefined);
        const history = body.messages.slice(1).map((m: any) => [m.role,
          typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text).join("")]);
        assert.deepEqual(history[0], ["user", expected[2]]);
        assert.equal(history[1][0], "user");
        assert(history[1][1].endsWith("\n" + expected[3] + "\n</side_question>"));
        if (index === 3) assert.equal(history.length, 2);
        else assert.deepEqual(history.slice(2), [["assistant", replies[3]], ["user", "<side_question>\n" + expected[4] + "\n</side_question>"]]);
      }
      posted.push(expected[index]);
      if (index === 2) {
        return new Response(new ReadableStream({ start(controller) {
          const write = (content: string) => controller.enqueue(new TextEncoder().encode("data: " +
            JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + "\n\n"));
          write("main prefix ");
          release = () => {
            write(replies[2]);
            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n"));
            controller.close();
          };
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      return answer(replies[index]);
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model }), { mode: 0o600 });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 20000, maxTokens: 1000 }],
  } } }), { mode: 0o600 });
  const local = ["--local", String(server.port), "--model", model, "--system-prompt", system];
  door = Bun.spawn(command("serve", state, ...local), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await wait("owned manager socket", () => {
    assert(door && alive(door));
    return exists(socket)?.isSocket() ? true : undefined;
  });
  const decoder = new TextDecoder();
  terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    if (bytesSeen > 256 * 1024) return;
    bytesSeen += bytes.length;
    if (bytesSeen > 256 * 1024) { faults.push(new Error("PTY output limit exceeded")); return; }
    raw += decoder.decode(bytes, { stream: true });
    try { parser.write(bytes, (reply: string) => { term.write(reply); }); }
    catch (error) { faults.push(error); }
  } });
  ui = Bun.spawn(command("ui", state, ...local, "--sync"), { cwd, env, terminal });
  await drawn("empty input", value => ready(value));
  await action("/", "slash menu opens", value => ready(value, "/") && menu(value).includes("/model") && menu(value).length > 1);
  await action("mod", "menu filters independently of the editor", value => ready(value, "/mod") &&
    menu(value).length === 1 && menu(value)[0] === "/model");
  await action("\t", "Tab completes /model", value => ready(value, "/model"));
  await action("\r", "model picker", value => value.includes("Search models") && value.includes("fixture/" + model));
  await action("no-such-model\r", "empty search cannot select", value => panelOpen(value) && value.includes("No matches"));
  await action("\x1b", "dismiss model picker", value => ready(value) && !panelOpen(value));
  await panel("/settings", /Type to search/, value => /Quiet startup\s+false/.test(value));
  await action("/reload\r", "keybindings reload", value => ready(value) && value.includes("Reloaded keybindings"));
  for (const input of ["/effort HIGH", "/thinking unknown", "/tier scale"]) {
    await action(input, "preference draft", value => ready(value, input));
    await action("\r", "invalid preference", value => ready(value) && value.includes("Invalid preference"));
    assert.deepEqual(JSON.parse(readFileSync(join(state, "settings.json"), "utf8")),
      { defaultProvider: "fixture", defaultModel: model });
  }
  countPosts(0);
  await empty();
  // Pin the public spellings independently of the command implementation.
  // None of these requests is allowed to fall through to a provider.
  const pending = [
    "fast", "export", "import", "share", "logs",
    "traces", "telemetry", "update", "nightly", "fork", "clone", "tree", "login",
    "logout", "mcp", "plugins", "refine", "goal", "autonomous", "rlm-max-depth",
    "heartbeat", "heartbeats", "factory", "speed",
  ];
  for (const typed of pending) {
    await action("/" + typed + "\r", "recognized /" + typed, value =>
      ready(value) && value.includes("/" + typed + " is not available in this build"));
    countPosts(0);
  }
  await action("/compact\r", "nothing to compact yet", view =>
    ready(view, "/compact") && view.includes("too short to compact"));
  await empty();
  countPosts(0);
  for (const name of ["btw", "side"]) {
    await action("/" + name + "\r", "empty side question refused", value =>
      ready(value, "/" + name) && value.includes("Use /btw QUESTION"));
    countPosts(0);
    await empty();
  }
  for (const name of ["resume", "list", "switch"]) {
    await action("/" + name + "\r", "session picker via /" + name,
      value => /^Sessions\b/m.test(value) && /^search>/m.test(value));
    await action("\x1b", "dismiss session picker", value => ready(value) && !/^Sessions\b/m.test(value));
    countPosts(0);
  }
  await action("/modle\r", "close typo suggests /model", value => /(?:did you mean|suggestion)\s*[: ]*\/model\b/i.test(value));
  countPosts(0);
  await empty();
  await action("/new --name 'open\r", "unclosed name retained", value =>
    value.includes("unclosed session name") && ready(value, "/new --name 'open"));
  await empty();
  await action("/clear now\r", "bare alias refuses arguments", value =>
    value.includes("/clear takes no arguments") && ready(value, "/clear now"));
  await empty();
  assert.equal(logs().length, 1);
  countPosts(0);
  allowed = 1;
  await action(expected[0] + "\r", "distant slash prompt answered", value => completeReply(value, 0));
  countPosts(1);
  const original = chat(0);

  await sessionPanel(original.id, 1);
  for (const alias of ["/name", "/rename"]) {
    await panel(alias, /^session\b/i, view => view.includes(original.id));
  }
  for (const input of ["/context", "/usage"]) await panel(input, /^(?:context|usage)\b/i, view => /\b366\b/.test(view));
  await panel("/hotkeys", /^(?:hotkeys|keyboard shortcuts)\b/i, view => /\bEnter\b/.test(view) && /Ctrl[ +\-]+D/i.test(view));
  await panel("/system-prompt", /^system (?:prompt|instructions)\b/i, view => view.includes(system));
  await panel("/changelog", /^(?:changelog|what.s new)\b/i, view => /\bCodedive\b|\brelease notes\b/i.test(rows(view).slice(1, -1).join("\n")));
  const rawAt = raw.length;
  send("/copy\r");
  const copy = await wait("OSC 52 clipboard control", () => clip(rawAt)[0]);
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(copy[1], "base64")), replies[0]);
  await drawn("/copy returns to ready input", value => ready(value) && !panelOpen(value));
  assert.equal(clip(rawAt).length, 1, "duplicate clipboard request");
  countPosts(1);

  allowed = 2;
  await action(`/new --name "${name}" -- ${expected[1]}\r`, "named fresh chat answers first words", value => completeReply(value, 1) && !value.includes(replies[0].split("\n")[0]));
  const next = chat(1, [original.id]);
  assert.notEqual(next.id, original.id);
  same(original);
  await sessionPanel(next.id, 1, name);
  countPosts(2);
  await action("/clear\r", "clear opens an empty chat", value => ready(value) && !value.includes(replies[1]));
  const cleared = await wait("fresh third journal", () => logs().find(row => row.id !== original.id && row.id !== next.id));
  assert.deepEqual(cleared.messages, []);
  await sessionPanel(cleared.id, 0);
  same(original);
  same(next);
  countPosts(2);
  allowed = 3;
  await action(expected[2] + "\r", "held main answer", view => view.includes("main prefix") && !idle(view));
  for (const [cmd, i] of [["btw", 3], ["side", 4]] as const) {
    allowed = i + 1;
    await action("/" + cmd + " " + expected[i] + "\r", "private side answer", view =>
      panelOpen(view) && view.includes("Side answer") && view.includes(replies[i]));
    countPosts(allowed);
    await action("\x1b", "back to held answer", view => !panelOpen(view) && view.includes("main prefix") &&
      !view.includes("private response") && !idle(view));
  }
  await action("/btw --close\r", "close side conversation", view => view.includes("side thread closed"));
  countPosts(5);
  assert(release);
  release();
  await drawn("original answer completed", view => ready(view) && idle(view) && view.includes("main prefix main end"));
  const finished = logs().find(row => row.id === cleared.id);
  assert(finished && !/private response|question one|question two/.test(finished.bytes.toString()));
  assert.deepEqual(finished.messages, [["user", expected[2]], ["assistant", "main prefix main end"]]);
  allowed = 6;
  await action("/compact " + expected[5] + "\r", "summary success notice", view => ready(view) && idle(view) &&
    view.includes("A summary has replaced"));
  countPosts(6);
  const compacted = logs().find(row => row.id === cleared.id);
  assert(compacted?.bytes.toString().includes("Public context compressed"));
  assert.deepEqual(compacted.messages, finished.messages);
  send("/quit\r");
  assert.equal(await bounded(ui.exited, "slash quit"), 0);
  assert(!ui.signalCode && alive(door), "quit must detach the display and leave the manager up");
  assert.deepEqual(posted, expected);
} catch (error) { failure = error; throw error; }
finally {
  const cleanup: unknown[] = [];
  try { terminal?.close(); if (ui) await bounded(ui.exited, "PTY closeout", 2000); } catch (error) { cleanup.push(error); }
  try {
    if (door && alive(door) && exists(socket)?.isSocket()) {
      const stop = Bun.spawn(command("shutdown", "--force"), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try { assert.equal(await bounded(stop.exited, "manager shutdown request"), 0); }
      finally { if (alive(stop)) stop.kill("SIGKILL"); await bounded(stop.exited, "control process reaped", 1500); }
    }
    if (door) await bounded(door.exited, "owned manager exit");
  } catch (error) { cleanup.push(error); }
  for (const child of [ui, door]) {
    if (!child || !alive(child)) continue;
    try { child.kill("SIGKILL"); await bounded(child.exited, "fixture child reaped", 1500); }
    catch (error) { cleanup.push(error); }
  }
  try { if (server) await bounded(Promise.resolve(server.stop(true)), "mock closeout", 1500); } catch (error) { cleanup.push(error); }
  if (cleanup.length) throw new AggregateError(failure ? [failure, ...cleanup] : cleanup, "fixture closeout unconfirmed");
  rmSync(root, { recursive: true, force: true });
}
if (faults.length) throw faults[0];
countPosts(6);
console.log(JSON.stringify({ providerPosts: posted.length, summaries: 1, heldMainSidePanels: 2, localPanels: 10, clipboardRequests: 1, freshSessions: 2 }));
