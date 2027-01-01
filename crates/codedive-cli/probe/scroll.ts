// Linux x86-64, synthetic same-namespace loopback provider, no shell.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";

const [, , supplied, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.arch === "x64" && supplied && isAbsolute(supplied) &&
  (!option || option === "--extended" || option === "--details") && !extra.length,
  "usage: bun scroll.ts /absolute/client [--extended|--details]");
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-scroll-"));
const state = join(root, "agent"), home = join(root, "home"), cwd = join(root, "project");
const socket = join(state, "door.sock"), model = "mock", rows = 36;
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root, PI_OFFLINE: "1",
  PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const begin = "scroll answer start", end = "scroll answer end";
const wrap = "Net revenue in the last year: 4820000 euros";
const tabs = ["Tab one:\tvalue", "Tab two:\t\tvalue"];
const wideLeft = "A" + "界".repeat(11), wideRight = "❤️ end", wide = wideLeft + wideRight;
const glyphs = "汉字👩‍🚀é❤️森林🙂";
const corpus = Array.from({ length: 5200 }, (_, i) => `r${String(i).padStart(4, "0")} ${glyphs}`);
const prefix = [begin, wrap, ...tabs, wide];
const answer = [...prefix, ...corpus, end].join("\n");
const bytes = Buffer.byteLength(answer);
assert(bytes >= 200 * 1024 && Bun.stringWidth(corpus[0]) <= 24);
const starter = "give the scroll test answer", draft = "0123456789".repeat(14);
const limitPrompt = "give a truncated answer", holdPrompt = "give an interrupted answer";
const rich = "explain the report", tool = "show the call", full = "force overflow", cut = "cut the stream";
const expected = [starter, draft, rich, tool, full, cut, limitPrompt, holdPrompt], posted: string[] = [], faults: unknown[] = [];
const answerGate = Promise.withResolvers<void>();
const lines = ["abcd".repeat(70), ...Array.from({length: 8}, (_, i) => "item " + i), "Status: NOT PAID"];
const report = lines.join("\n");
const release = Promise.withResolvers<void>(), stopRelease = Promise.withResolvers<void>();
const encoder = new TextEncoder(), advance = "\x1b[6~", rewind = "\x1b[5~";
let allowed = 1, results = 0;
if (option === "--details") { expected.splice(0, 2); allowed = 0; }

async function wait<T>(label: string, read: () => T | undefined, ms = 5000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, label + " timed out at POST " + posted.length + " / " + text.slice(-600));
    await Bun.sleep(3);
  }
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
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
    await bounded(child.exited, `${args[0]} closeout`, 1500);
  }
}

let terminal: Bun.Terminal | undefined, door: Child | undefined, ui: Child | undefined;
let server: ReturnType<typeof Bun.serve> | undefined, generation = 0, text = "", outputBytes = 0;
let columns = 80;
const screen = new TerminalScreen(value => { text = value; generation++; });
const flat = (value: string) => value.replace(/\s/g, "");
const fits = (value: string) => value.split("\n").every(row => Bun.stringWidth(row) <= columns);

function send(input: string) {
  assert(ui && alive(ui), "cannot write to a stopped PTY");
  screen.input();
  terminal!.write(input);
}

function painted(label: string, test: (value: string) => boolean, after = 0, ms?: number) {
  return wait(label, () => {
    assert(ui && alive(ui), "screen exited before " + label);
    // The accepted emulator has a 120×36 grid. Codedive addresses each row,
    // so narrower views also have to fit the actual PTY before comparison.
    return generation > after && fits(text) && test(text) ? text : undefined;
  }, ms);
}

async function resize(width: number, test: (value: string) => boolean) {
  const after = generation;
  columns = width;
  terminal!.resize(width, rows);
  return painted(`${width}-column resize`, test, after);
}

function page(value: string) {
  const ids: number[] = [];
  for (const row of value.split("\n")) {
    const match = /^r(\d{4})\b/.exec(row);
    if (!match) continue;
    const id = Number(match[1]);
    assert.equal(row, corpus[id], `corpus row ${id} at ${columns} columns`);
    if (ids.length) assert.equal(id, ids.at(-1)! + 1, "visible answer rows out of order or missing");
    ids.push(id);
  }
  return ids;
}

async function verifyScroll() {
  let view = await painted("answer tail", value => value.includes(end));
  assert(!view.includes(begin), "long answer should extend above the visible area");
  const found = new Set<number>();
  const deadline = performance.now() + 60000;
  let pages = 0;
  for (;;) {
    const ids = page(view);
    for (const id of ids) found.add(id);
    if (view.includes(begin)) break;
    assert(ids.length && ++pages <= corpus.length && performance.now() < deadline, "Page Up did not traverse the answer");
    const before = generation;
    send(rewind);
    view = await painted("Page Up advances toward first row", value =>
      value.includes(begin) || (page(value)[0] ?? Infinity) < ids[0], before, 2500);
  }
  assert.equal(found.size, corpus.length, `unreadable corpus rows at ${columns} columns`);
  const lines = view.split("\n");
  assert(flat(view).includes(flat(wrap)), `wrapped sentence incomplete at ${columns} columns`);
  assert.equal(lines.includes(wrap), columns >= Bun.stringWidth(wrap));
  for (const tab of tabs) assert(lines.includes(tab.replaceAll("\t", "   ")), "visible tabs must use three spaces");
  if (columns === 24) {
    const row = lines.indexOf(wideLeft);
    assert(row >= 0 && lines[row + 1] === wideRight, "wide heart must move off the last column");
  } else assert(lines.includes(wide));
  for (let batch = 0; !view.includes(end); batch++) {
    assert(batch <= pages && performance.now() < deadline, "Page Down did not return to the answer tail");
    const last = page(view).at(-1) ?? -1, before = generation;
    send(advance.repeat(8));
    view = await painted("Page Down advances toward final row", value =>
      value.includes(end) || (page(value).at(-1) ?? -1) > last, before, 2500);
  }
  assert(!view.includes(begin));
}

const content = (value: string | { text?: string }[]) =>
  Array.isArray(value) ? value.map(part => part.text ?? "").join("") : value;
const chunk = (value: string, finish_reason: string | null = null) => "data: " + JSON.stringify({
  id: "scroll", model, choices: [{ index: 0, delta: value ? { content: value } : {}, finish_reason }],
}) + "\n\n";
const done = (reason: string) => chunk("", reason) + "data: [DONE]\n\n";
const sse = (body: string | ReadableStream<Uint8Array>) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const frame = (delta: object, finish_reason: string | null = null) =>
  "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";

function detailed() {
  let first = true;
  return sse(new ReadableStream<Uint8Array>({ async pull(controller) {
    if (first) {
      first = false;
      controller.enqueue(encoder.encode(frame({ reasoning_content: "checking totals" })));
      return;
    }
    await answerGate.promise;
    controller.enqueue(encoder.encode(chunk("# Findings\n- " + wrap + "\n~~~go\n\tfmt.Println(42)\n~~~\n完毕 ❤️") +
      'data: {"choices":[],"usage":{"total_tokens":9000}}\n\n' + done("stop")));
    controller.close();
  } }));
}

async function details() {
  const enter = (prompt: string) => { allowed++; send(prompt + "\r"); };
  enter(rich);
  const held = await painted("thinking without final answer", value =>
    value.includes("Thinking") && value.includes("checking totals") && value.includes("running"));
  assert(!held.includes("Findings"));
  await resize(40, value => value.includes("checking totals"));
  answerGate.resolve();
  const done = await painted("Markdown, wide text and token usage", value =>
    value.includes("9000 / 10000 tokens") && value.includes("完毕 ❤️") && value.includes("idle"));
  assert(done.includes("▸ Findings") && done.includes("• Net") && flat(done).includes(flat(wrap)));
  assert(done.includes("── go") && done.includes("fmt.Println(42)"));
  await resize(80, value => value.includes("9000 / 10000 tokens"));
  enter(tool);
  const all = (value: string) => value.includes("Tool error · Tool view not found") && value.includes("Tool · view") && value.includes("Next step") &&
    flat(value).includes(lines[0]) && lines.slice(1).every(line => flat(value).includes(flat(line)));
  await painted("inert tool arguments and complete status", all);
  for (const width of [100, 120, 80]) await resize(width, all);
  await resize(24, value => flat(value).includes("Toolerror·Toolviewnotfound"));
  enter(full);
  await painted("narrow context window warning", value => flat(value).includes("contextwindowfull") &&
    value.includes("incomplete") && value.includes("…"));
  enter(cut);
  await painted("narrow stream cut", value => value.includes("cut prefix") &&
    value.includes("incomplete") && value.includes("idle") && !value.includes("context window full"));
}

function bulk() {
  let from = 0, first = true;
  return sse(new ReadableStream<Uint8Array>({ async pull(controller) {
    if (first) { first = false; controller.enqueue(encoder.encode(chunk(prefix.join("\n") + "\n"))); return; }
    await release.promise;
    if (from === corpus.length) { controller.enqueue(encoder.encode(chunk(end) + done("stop"))); controller.close(); return; }
    const to = Math.min(from + 48, corpus.length);
    controller.enqueue(encoder.encode(chunk(corpus.slice(from, to).join("\n") + "\n")));
    from = to;
  } }));
}

function verifyLog(id: string) {
  const log = readFileSync(join(state, "sessions", `${id}.jsonl`), "utf8");
  if (!log.endsWith("\n")) return;
  const messages = log.trimEnd().split("\n").map(row => JSON.parse(row)).filter(row => row.type === "message");
  if (messages.length < 2) return;
  assert.deepEqual(messages.map(row => [row.message.role, content(row.message.content)]),
    [["user", starter], ["assistant", answer]], "durable large answer including literal tabs");
  return true;
}

let clean = false;
try {
  for (const path of [state, home, cwd]) mkdirSync(path, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), last = body.messages.at(-1), prompt = content(last.content);
      if (last.role === "tool") {
        assert.equal(++results, 1);
        assert.equal(last.tool_call_id, "tc1");
        const error = JSON.parse(last.content);
        assert.match(error.error, /Tool view not found/);
        assert.equal(JSON.parse(error.raw).text, report);
        return sse(chunk("Next step") + done("stop"));
      }
      assert(body.model === model && body.stream === true && last.role === "user" &&
        posted.length < allowed && prompt === expected[posted.length], "unexpected provider prompt");
      posted.push(prompt);
      if (prompt === starter) return bulk();
      if (prompt === draft) return sse(chunk("draft received") + done("stop"));
      if (prompt === rich) return detailed();
      if (prompt === tool) return sse(frame({ tool_calls: [{ index: 0, id: "tc1", type: "function",
        function: { name: "view", arguments: JSON.stringify({ text: report }) } }] }, "tool_calls") + "data: [DONE]\n\n");
      if (prompt === full) return Response.json({ error: { code: "context_length_exceeded",
        message: "context ".repeat(80) + "end" } }, { status: 400 });
      if (prompt === cut) return sse(chunk("cut prefix"));
      if (prompt === limitPrompt) return sse(chunk("limit answer prefix") + done("length"));
      let first = true;
      return sse(new ReadableStream<Uint8Array>({ async pull(controller) {
        if (first) { first = false; controller.enqueue(encoder.encode(chunk("held answer prefix"))); return; }
        await stopRelease.promise;
        try { controller.close(); } catch { /* the owned session may have cancelled the stream */ }
      } }));
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 200000, maxTokens: 80000 }],
  } } }));
  // This case checks the incomplete prefix after one cut. retry.ts checks replay.
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model, retry: { enabled: false } }));
  mkdirSync(join(state, "models"));
  writeFileSync(join(state, "models/provider-model-catalog.v1.json"),
    JSON.stringify({ models: [{ provider: "fixture", id: model, contextWindow: 10000 }] }));
  const local = ["--local", String(server.port), "--model", model];
  door = Bun.spawn(cmd("serve", state, ...local), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  await wait("foreground door", () => lstatSync(socket, { throwIfNoEntry: false })?.isSocket() ? true : undefined);
  terminal = new Bun.Terminal({ cols: columns, rows, data(_, value) {
    outputBytes += value.byteLength;
    if (outputBytes > 16 * 1024 * 1024) { faults.push(new Error("PTY output limit exceeded")); return; }
    try { screen.write(value, reply => { terminal!.write(reply); }); }
    catch (error) { faults.push(error); }
  } });
  ui = Bun.spawn(cmd("ui", state, ...local, "--sync"), { cwd, env, terminal });
  await painted("UI ready", value => value.includes("ready>"));
  const roster = await request("list", "--json");
  assert.equal(roster.pid, door.pid);
  assert.equal(roster.sessions.length, 1);
  const id = roster.sessions[0].activeSessionId;
  assert(typeof id === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(id));

  if (option !== "--details") {
    send(starter + "\r");
    await painted("held stream prefix", value => value.includes(begin));
    send(draft);
    await painted("draft visible during stream", value => flat(value).includes(draft.slice(-30)));
    await resize(24, value => value.includes(begin) && flat(value).includes(flat(wrap)));
    assert.deepEqual(posted, [starter]);
    release.resolve();
    await painted("complete streamed tail at 24 columns", value => value.includes(end), 0, 25000);
    await wait("durable unmodified answer", () => verifyLog(id), 12000);

    await verifyScroll();
    for (const width of [80, 120]) {
      await resize(width, value => value.includes(end));
      await verifyScroll();
    }
    allowed = 2;
    send("\r");
    await painted("retained draft POST answered", value => value.includes("draft received"));
    assert.deepEqual(posted, expected.slice(0, 2));
  }

  if (option) {
    await details();
    assert.equal(results, 1);
    allowed++;
    send(limitPrompt + "\r");
    await painted("narrow token-limit notice", value => value.includes("limit answer prefix") &&
      flat(value).includes("cutattokenlimit") && !/\bcomplete\b/i.test(value));
    allowed++;
    send(holdPrompt + "\r");
    await painted("partially streamed answer before stop", value => value.includes("held answer prefix"));
    const before = generation;
    await Promise.all([request("stop", id), painted("idle interruption after stop", value =>
      /\binterrupted\b/i.test(value) && !/\brunning\b/i.test(value), before, 1000)]);
    assert.deepEqual(posted, expected);
  }
  send("\x04");
  assert.equal(await bounded(ui.exited, "UI detach"), 0);
  assert(!ui.signalCode);
  clean = true;
} finally {
  release.resolve();
  stopRelease.resolve();
  answerGate.resolve();
  if (ui && alive(ui)) {
    terminal?.close();
    terminal = undefined;
    try { await bounded(ui.exited, "PTY closeout", 1000); }
    catch { if (alive(ui)) ui.kill("SIGKILL"); }
  }
  let shut = !door;
  try {
    if (door && alive(door)) { await request("shutdown", "--force"); shut = await bounded(door.exited, "door exit") === 0; }
  } finally {
    if (door && alive(door)) door.kill("SIGKILL");
    await Promise.allSettled([ui, door].filter(Boolean).map(child => bounded(child!.exited, "owned exit", 1500)));
    terminal?.close();
    if (server) await bounded(Promise.resolve(server.stop(true)), "provider closeout", 1500);
    if (shut) rmSync(root, { recursive: true, force: true });
    else if (clean) assert.fail("door shutdown unconfirmed; fixture state retained");
  }
}
if (faults.length) throw faults[0];
console.log(JSON.stringify({ answer_bytes: option === "--details" ? 0 : bytes,
  verified_rows: option === "--details" ? 0 : corpus.length, details: Boolean(option), posts: posted.length + results }));
