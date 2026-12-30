// Place this probe next to tests/cell/fixture.py. All provider traffic is disposable IPv4 loopback.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun tests/cell/turn-loop.ts /absolute/client");
const binary = realpathSync(supplied), fixture = join(import.meta.dir, "fixture.py");
assert(lstatSync(fixture).isFile() && realpathSync(fixture) === fixture, "fixed adjacent fixture.py required");
const root = realpathSync(mkdtempSync("/tmp/cd-turn-loop-")), model = "fake";
const faults: unknown[] = [];
const sentinel = "fixture-file-a-denied-list-must-not-reveal.txt";
const wireText = "intermediate tool turn ";

type Outcome = { text?: string; runtimeError?: RegExp; reject?: RegExp };
type Round = Outcome & { id: string; name: string; args: string; json: boolean; stop: string; kernel?: boolean };
type Lane = {
  label: string; prompt: string; final: string; rounds: Round[]; cell: boolean; deny: boolean;
  seen: string[]; contacts: number; launches: string;
};
function round(lane: string, index: number, name: string, args: string, outcome: Outcome = {},
  options: { kernel?: boolean; stop?: string } = {}): Round {
  return { id: lane + "-call:" + (index + 1), name, args, ...outcome, kernel: options.kernel,
    json: index % 2 === 1, stop: options.stop ?? "tool_calls" };
}
function lane(label: string, rounds: Round[], cell = false, deny = false): Lane {
  return { label, prompt: "Synthetic turn loop " + label, final: "Only the final " + label + " answer.",
    rounds, cell, deny, seen: [], contacts: 0, launches: join(root, label, "launches") };
}
const echoes = lane("echo", Array.from({ length: 30 }, (_, i) => {
  const text = "fixture echo " + i + " 文\tline\nsecond";
  return round("echo", i, "echo", JSON.stringify({ text }), { text });
}));
const cellCodes = ["x = 41", "print(x + 1)", "x", ...Array.from({ length: 27 }, (_, i) => ["pass", "x", "print(x + 1)"][i % 3])];
const cells = lane("cell", cellCodes.map((code, i) => round("cell", i, "python_repl", JSON.stringify({ code }),
  { text: code === "x" ? "41" : code === "print(x + 1)" ? "42\n" : undefined }, { kernel: true })), true);

const rejectedCells = lane("bad-cell", [
  round("bad-cell", 0, "python_repl", '{"code":"x = 41"', { reject: /json|parse|arguments/i }),
  round("bad-cell", 1, "python_repl", '{ "code": "x = 41" }', { reject: /trunc|length|incomplete|finish|token/i }, { stop: "length" }),
  round("bad-cell", 2, "python_repl", '{ "code" : "x = 41" }', { reject: /trunc|length|incomplete|finish|token/i }, { stop: "length" }),
  round("bad-cell", 3, "python_repl", '{"code":"x"}', { runtimeError: /x is undefined/i }, { kernel: true }),
  round("bad-cell", 4, "python_repl", '{"code":"x = 41"}', {}, { kernel: true }),
  round("bad-cell", 5, "python_repl", '{"code":"print(x + 1)"}', { text: "42\n" }, { kernel: true }),
], true);
const refused = lane("refused", [
  round("refused", 0, "nonexistent_fixture_tool", '{ "text": "inert callback" }',
    { reject: /unknown|unsupported|no such|not found|unavailable|unrecognized|not enabled/i }),
  round("refused", 1, "list_files", "{ }", { reject: /denied|disabled|refus|not allowed|permission|policy/i }),
  round("refused", 2, "echo", '{"text":"still usable"}', { text: "still usable" }),
], false, true);
// A syntactically complete prefix can still be part of a truncated turn.
// None of these responses may even launch the configured interpreter.
const damage = ["max_tokens", "incomplete", "invalid-marker", "late-error", "cut",
  "wrong-type", "duplicate-code", "extra", "after-finish", "contradiction",
  "marked-object", "marked-control", "marked-escape", "control", "escape"];
const damaged = lane("damaged", damage.map((reason, index) => {
  let args = JSON.stringify({code: "x = 41"});
  if (reason === "invalid-marker") args = '{"INVALID_JSON":"cut","code":"x = 41"}';
  const control = '{"code":"x = 41\n"}', escape = '{"code":"a\\q"}';
  if (reason === "marked-object") args = JSON.stringify({ INVALID_JSON: '{"code":"x = 41"}' });
  if (reason === "marked-control") args = JSON.stringify({ INVALID_JSON: control });
  if (reason === "marked-escape") args = JSON.stringify({ INVALID_JSON: escape });
  if (reason === "control") args = control;
  if (reason === "escape") args = escape;
  if (reason === "duplicate-code") args = '{"code":"pass","code":"x = 41"}';
  if (reason === "extra") args = '{"code":"x = 41","extra":1}';
  return {...round("damaged", index, "python_repl", args, {reject: /invalid|truncated|incomplete|finish|declaration/i}),
          json: false, stop: reason};
}), true);
// A long task has no request limit by default.
const memory = lane("volatile", Array.from({ length: 300 }, (_, i) =>
  round("volatile", i, "echo", '{"text":"only here"}', { text: "only here" })));
// Some servers number the calls of every answer from zero or end with [DONE]
// alone. A last answer without text is a normal end after tool calls.
const gateway = lane("gateway", ["x = 41", "print(x + 1)", "x"].map((code, i) => ({
  ...round("gateway", 0, "python_repl", JSON.stringify({ code }), { text: [undefined, "42\n", "41"][i] },
    { kernel: true, stop: i === 1 ? "missing" : "tool_calls" }), id: "call_0" })), true);
gateway.final = "";
const bare = lane("no-home", [round("no-home", 0, "echo", '{"text":"direct"}', { text: "direct" })]);
const lanes = [bare, echoes, cells, rejectedCells, refused, damaged, memory, gateway];

function parsed(content: string): unknown {
  try { return JSON.parse(content); } catch { return content; }
}
function strings(node: unknown): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  return node && typeof node === "object" ? Object.values(node).flatMap(strings) : [];
}
function verifyResult(content: unknown, expected: Round) {
  assert(typeof content === "string" && !content.includes(sentinel), "tool result wire content");
  const value = parsed(content);
  if (expected.reject) {
    assert(value && typeof value === "object" && "error" in value && "raw" in value &&
      typeof value.error === "string" && value.error.trim() && expected.reject.test(value.error), "untyped or unrelated refusal");
    assert.equal(value.raw, expected.args, "refusal changed the original argument string");
  } else if (expected.runtimeError) {
    assert(expected.runtimeError.test(content), "uninitialized kernel lookup did not fail");
  } else {
    assert(!(value && typeof value === "object" && "error" in value && value.error), "accepted tool returned an error");
    if (expected.text !== undefined) {
      // Numeric-looking stdout still includes its exact trailing newline.
      if (expected.name === "python_repl") assert.equal(content, expected.text, expected.id);
      else assert(strings(value).includes(expected.text), "tool output lost expected text in " + expected.id);
    }
  }
}
function starts(path: string) {
  if (!existsSync(path)) return 0;
  const raw = readFileSync(path, "utf8");
  assert(/^(?:started\n)+$/.test(raw), "invalid fixture-only launch log");
  return raw.split("\n").length - 1;
}

type WireCall = { id: string; type: string; function: { name: string; arguments: string } };
function wireCall(step: Round): WireCall {
  return { id: step.id, type: "function", function: { name: step.name, arguments: step.args } };
}
// Servers that parse earlier calls refuse the whole chat for one broken text.
function replayed(step: Round): WireCall {
  const call = wireCall(step), value = parsed(step.args);
  if (!value || typeof value !== "object" || Array.isArray(value)) call.function.arguments = "{}";
  return call;
}
function history(active: Lane, body: any, index: number) {
  assert(body.model === model && body.stream === true && Array.isArray(body.messages) && Array.isArray(body.tools));
  const names = body.tools.map((tool: { function?: { name?: string } }) => tool.function?.name);
  if (active.cell) assert.equal(names[0], "python_repl", "configured cell tool must be first");
  else {
    assert(names.includes("echo") && !names.includes("python_repl"), "direct dispatch tools absent or unexpected cell");
    if (active.deny) assert(!names.includes("list_files"), "denied tool was advertised");
  }
  const messages = body.messages.filter((row: { role: string }) => !["system", "developer"].includes(row.role));
  assert.equal(messages.length, 1 + 2 * index, "missing, duplicated or reordered tool history");
  assert(messages[0].role === "user" && messages[0].content === active.prompt);
  for (let i = 0; i < index; i++) {
    const step = active.rounds[i], calling = messages[2 * i + 1], result = messages[2 * i + 2];
    assert(calling.role === "assistant" && calling.content === wireText + step.id);
    assert.deepEqual(calling.tool_calls, [replayed(step)], "changed assistant call id, name or valid arguments");
    assert(result.role === "tool" && result.tool_call_id === step.id, "missing original call ID in tool observation");
    verifyResult(result.content, step);
    if (i === active.seen.length) active.seen.push(result.content);
    else assert.equal(result.content, active.seen[i], "previous tool observation changed");
  }
  if (active.cell) assert.equal(starts(active.launches), Number(active.rounds.slice(0, index).some(row => row.kernel)),
    "a rejected call launched a cell, or the persistent peer was restarted");
}

const header = { id: "fixture-turn-loop", model }, usage = { prompt_tokens: 4700, completion_tokens: 5, total_tokens: 4705 };
const data = (row: object) => "data: " + JSON.stringify(row) + "\r\n\r\n";
const delta = (value: object, finish_reason: string | null = null) =>
  data({ ...header, object: "chat.completion.chunk", choices: [{ index: 0, delta: value, finish_reason }] });
const tail = data({ ...header, choices: [], usage }) + "data: [DONE]\r\n\r\n";
function reply(step: Round | undefined, final: string, jsonFinal: boolean) {
  const content = step ? wireText + step.id : final, stop = step?.stop ?? "stop";
  if (step?.json || (!step && jsonFinal)) return Response.json({ ...header, object: "chat.completion", usage,
    choices: [{ index: 0, message: { role: "assistant", content, ...(step ? { tool_calls: [wireCall(step)] } : {}) },
      finish_reason: stop }],
  });
  let wire = delta({ role: "assistant", content });
  if (step) {
    const first = wireCall(step);
    first.function.arguments = "";
    if (step.stop === "wrong-type") first.type = "unexpected";
    if (step.stop === "after-finish") wire += delta({}, "tool_calls");
    wire += delta({ tool_calls: [{ index: 0, ...first }] });
    const chars = [...step.args];
    for (let offset = 0; offset < chars.length; offset += 3) {
      wire += delta({ tool_calls: [{ index: 0, function: { arguments: chars.slice(offset, offset + 3).join("") } }] });
    }
  }
  let terminal = stop === "missing" ? tail : delta({}, stop) + tail;
  if (step?.id.startsWith("damaged-call:")) {
    if (stop === "cut") terminal = "";
    else if (stop === "late-error") terminal = 'event: error\ndata: {"message":"bad tool stream"}\n\n';
    else if (stop === "contradiction") terminal = delta({}, "tool_calls") + delta({}, "length") + tail;
    else if (!["max_tokens", "incomplete"].includes(stop)) terminal = delta({}, "tool_calls") + tail;
  }
  return new Response(wire + terminal, { headers: { "content-type": "text/event-stream" } });
}

function checkJournal(home: string, cwd: string, run: Lane) {
  const directory = join(home, "sessions"), names = readdirSync(directory).filter(name => name.endsWith(".jsonl"));
  assert.equal(names.length, 1, "unexpected session count");
  const raw = readFileSync(join(directory, names[0]), "utf8");
  assert(raw.endsWith("\n") && !raw.includes(sentinel), "incomplete or leaking session file");
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.cwd === cwd);
  const messages = rows.filter(row => row.type === "message").map(row => row.message);
  const roles = ["user", ...run.rounds.flatMap(() => ["assistant", "toolResult"]), "assistant"];
  assert.deepEqual(messages.map(message => message.role), roles, "v3 roles or order");
  for (const [i, step] of run.rounds.entries()) {
    const [assistant, result] = messages.slice(1 + i * 2, 3 + i * 2);
    const calls = Array.isArray(assistant.content) ? assistant.content.filter((part: { type: string }) => part.type === "toolCall") : [];
    assert.deepEqual(calls.map((part: { id: string }) => part.id), [step.id], "v3 assistant call ID");
    assert.equal(result.toolCallId, step.id, "v3 result call ID");
    if (step.reject) assert.equal(result.isError, true, "rejection was saved as success");
  }
  for (const [i, message] of messages.filter(m => m.role === "assistant").entries()) {
    if (run.label !== "damaged") {
      assert.equal(message.usage.input, 4700, "input count on response " + i);
      assert.equal(message.usage.output, 5, "output count on response " + i);
      assert.equal(message.usage.totalTokens, 4705);
    }
  }
  const final = messages.at(-1).content;
  const text = typeof final === "string" ? final : final.filter((part: { type: string }) => part.type === "text")
    .map((part: { text: string }) => part.text).join("");
  assert.equal(text, run.final);
}

async function bounded<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function execute(run: Lane, base: string) {
  const parent = join(root, run.label), home = join(parent, "state"), cwd = join(parent, "project");
  for (const dir of [parent, home, cwd]) mkdirSync(dir, { mode: 0o700 });
  if (run.deny) writeFileSync(join(cwd, sentinel), "synthetic fixture only\n");
  const settings: { defaultModel: string; tools?: object; cell?: object } = { defaultModel: model };
  if (run.deny) settings.tools = { deny: ["list_files"] };
  if (run.cell) {
    // The wrapper only counts native launches before exec'ing the unmodified fixed-command Python fixture.
    settings.cell = { program: "/bin/sh", deny: ["list_files"], args: [
      "-c", 'printf "started\\n" >> "$1" || exit 97; shift; exec "$@"',
      "fixture-launch-count", run.launches, "/usr/bin/python3", "-I", "-B", fixture, "--state-root", home,
    ] };
  }
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
  const volatile = run === memory || run === bare;
  const child = Bun.spawn([binary, "-p", ...(volatile ? ["--no-session"] : []), "--offline", "--model", model, "--base-url", base, run.prompt], {
    cwd, env: { ...(run === bare ? {} : { HOME: parent, CODEDIVE_HOME: home }),
      TMPDIR: parent, PATH: "/usr/bin:/bin", LC_ALL: "C", PI_OFFLINE: "1" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  try {
    const [code, stdout, stderr] = await bounded(Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]), 45000, run.label);
    if (faults.length) throw faults[0];
    assert(code === 0 && !child.signalCode, "print failed for " + run.label + " " + stderr.slice(-180));
    assert(stdout === run.final || stdout === run.final + "\n", "tool chatter or wrong final on stdout");
    if (run === gateway) {
      assert.equal(stdout, "");
      assert.match(stderr, /without a text answer/);
    }
    assert(!stderr.includes(sentinel), "denied file was revealed in diagnostics");
    assert.equal(run.contacts, run.rounds.length + 1);
    assert.equal(run.seen.length, run.rounds.length);
    if (run.cell) assert.equal(starts(run.launches), Number(run.rounds.some(row => row.kernel)));
    if (volatile) assert.deepEqual(readdirSync(home), ["settings.json"]);
    else checkJournal(home, cwd, run);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    try { await bounded(child.exited, 2500, "owned print child reaping"); } finally { child.unref(); }
  }
}

let mock: ReturnType<typeof Bun.serve> | undefined, active: Lane | undefined, complete = false;
try {
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    try {
      assert(active && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const run = active, body = await request.json(), index = run.contacts++;
      assert(index <= run.rounds.length, "extra provider call");
      assert(!JSON.stringify(body).includes(sentinel), "denied file path leaked to the provider");
      history(run, body, index);
      return reply(run.rounds[index], run.final, run.cell);
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  const base = "http://127.0.0.1:" + mock.port + "/v1";
  for (const run of lanes) { active = run; await execute(run, base); }
  complete = true;
  console.log(JSON.stringify({ echo_calls: 30, cell_calls: 30, inert_errors: 5 + damage.length,
    volatile_rounds: memory.rounds.length, reused_id_calls: gateway.rounds.length,
    volatile_no_files: true, no_home_posts: bare.contacts, successful_peer_launches: starts(cells.launches), provider_posts: lanes.reduce((sum, run) => sum + run.contacts, 0) }));
} finally {
  try { if (mock) await bounded(Promise.resolve(mock.stop(true)), 2000, "mock closeout"); }
  finally { if (complete) rmSync(root, { recursive: true, force: true }); }
}
