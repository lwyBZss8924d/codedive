import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun init03.ts /absolute/native/codedive");
const binary = realpathSync(supplied);
assert(lstatSync(binary).isFile());
const root = realpathSync(mkdtempSync("/tmp/cd-init03-"));
const home = join(root, "home"), cwd = join(root, "project"), state = join(root, "state");
const transcriptDir = join(state, "sessions"), input = join(cwd, "input.txt");
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C" };
const prompt = "Read input.txt once and report the INIT03 fixture result.";
const answer = "init03:hello", model = "init03-fixture", operation = "read_file";
const callId = "init03-read-once", args = { path: "input.txt" };
const toolText = JSON.stringify({ text: "hello\n" });
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const files = () => readdirSync(transcriptDir).filter(name => name.endsWith(".jsonl")).sort();
const children = new Set<ReturnType<typeof Bun.spawn>>();
const faults: unknown[] = [];
let posts = 0;
let server: ReturnType<typeof Bun.serve> | undefined;

async function bounded<T>(label: string, work: Promise<T>, ms = 12_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function launch(...argv: string[]) {
  assert(server);
  const child = Bun.spawn([binary, ...argv, "--offline", "--base-url",
    "http://127.0.0.1:" + server.port + "/v1", "--model", model],
    { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  children.add(child);
  return child;
}

async function run(...argv: string[]) {
  const child = launch(...argv);
  const [code, out, err] = await bounded(argv[0], Promise.all(
    [child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]));
  assert.equal(child.signalCode, null);
  return { code, out, err };
}

function response(delta: object, stop: string, round: number) {
  const chunk = (content: object, finish_reason: string | null) => "data: " + JSON.stringify({
    id: "init03-fixture-" + round, model,
    choices: [{ index: 0, delta: content, finish_reason }],
  }) + "\n\n";
  return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, stop) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

function noExtraRequests() {
  if (faults.length) throw faults[0];
  assert.equal(posts, 2, "expected one tool request and one subsequent answer request");
}

async function readyLine(source: ReadableStream<Uint8Array>) {
  const reader = source.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      assert(!done && value, "session exited before readiness");
      text += decoder.decode(value, { stream: true });
      assert(text.length <= 8192, "oversized ready record");
      const end = text.indexOf("\n");
      if (end >= 0) return JSON.parse(text.slice(0, end));
    }
  } finally {
    reader.releaseLock();
  }
}

async function replay(selector: string, id: string, check?: (workerPid: number) => Promise<void>) {
  const worker = launch("session", "serve", "--resume", selector);
  const stderr = new Response(worker.stderr).text();
  const ready = await bounded("session readiness", readyLine(worker.stdout), 8000);
  assert.equal(ready.pid, worker.pid);
  assert.equal(ready.id, id);
  assert.equal(ready.activeSessionId, id);
  assert.equal(dirname(ready.socket), state, "unexpected replay socket directory");
  assert(lstatSync(ready.socket).isSocket(), "ready endpoint was not a Unix socket");

  const socket = createConnection({ path: ready.socket }).setEncoding("utf8");
  let pending = "", fault: Error | undefined;
  socket.on("error", error => { fault = error; });
  socket.on("data", (text: string) => {
    pending += text;
    if (pending.length > 16_384) socket.destroy(new Error("oversized replay frame"));
  });
  async function receive(label: string) {
    const end = performance.now() + 5000;
    for (;;) {
      if (fault) throw fault;
      const newline = pending.indexOf("\n");
      if (newline >= 0) {
        const reply = JSON.parse(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        return reply;
      }
      assert(!socket.destroyed && performance.now() < end, "no " + label + " reply");
      await Bun.sleep(5);
    }
  }
  const send = (body: object) => { socket.write(JSON.stringify(body) + "\n"); };

  try {
    const snapshot = await receive("snapshot");
    assert.deepEqual([snapshot.type, snapshot.id, snapshot.pid, snapshot.state, snapshot.queued],
      ["snapshot", id, worker.pid, "idle", 0]);
    send({ type: "info", command: "copy", argument: "" });
    const copied = await receive("copy");
    assert.deepEqual(copied, { type: "info", command: "copy", body: answer });
    send({ type: "info", command: "session", argument: "" });
    const stats = await receive("session statistics");
    assert(stats.type === "info" && stats.command === "session");
    assert.match(stats.body, /^User messages  1\nAssistant messages  2\nTool results  1$/m);
    if (check) await check(worker.pid);
    send({ type: "shutdown" });
    assert.equal(await bounded("replay shutdown", worker.exited), 0, await stderr);
    assert.equal(worker.signalCode, null);
    assert(!existsSync(ready.socket), "replay socket still exists after service exit");
    return copied.body as string;
  } finally {
    socket.destroy();
  }
}

let receipt: object;
try {
  for (const directory of [home, cwd, state]) mkdirSync(directory, { mode: 0o700 });
  writeFileSync(input, "hello\n", { mode: 0o600 });
  writeFileSync(join(state, "settings.json"), '{"tools":{"maxRequests":2}}\n', { mode: 0o600 });

  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 10, async fetch(request) {
    const round = ++posts;
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json();
      assert(body.stream === true && body.model === model);
      assert.deepEqual(body.messages.filter((message: { role: string }) => message.role === "user")
        .map((message: { content: string }) => message.content), [prompt]);
      const last = body.messages.at(-1);
      if (round === 1) {
        assert.equal(last.role, "user");
        assert(body.tools.some((tool: { function?: { name: string } }) => tool.function?.name === operation));
        return response({ tool_calls: [{ index: 0, id: callId, type: "function",
          function: { name: operation, arguments: JSON.stringify(args) } }] }, "tool_calls", round);
      }
      assert.equal(round, 2, "unexpected or duplicate provider request");
      assert.deepEqual([last.role, last.tool_call_id, last.content], ["tool", callId, toolText]);
      const prior = body.messages.at(-2);
      assert.equal(prior.role, "assistant");
      assert.deepEqual(prior.tool_calls.map((call: { id: string }) => call.id), [callId]);
      return response({ content: "init03:" + JSON.parse(last.content).text.trim() }, "stop", round);
    } catch (error) {
      faults.push(error);
      return new Response("fixture rejected the request", { status: 400 });
    }
  } });

  const original = await run("-p", prompt);
  noExtraRequests();
  assert.equal(original.code, 0, original.err);
  assert.equal(original.out, answer + "\n");

  assert.equal(files().length, 1, "expected exactly one journal");
  const [file] = files();
  const path = join(transcriptDir, file);
  const saved = readFileSync(path);
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(saved);
  assert(raw.endsWith("\n"));
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(typeof header.id === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(header.id));
  assert.deepEqual([header.type, header.version, header.cwd, file], ["session", 3, cwd, header.id + ".jsonl"]);
  assert.equal(rows.length, 4, "expected one user, call, result and final answer");
  const ids = new Set<string>();
  let parent: string | null = null;
  for (const row of rows) {
    assert(row.type === "message" && typeof row.id === "string" && !ids.has(row.id));
    assert.equal(row.parentId, parent);
    ids.add(row.id);
    parent = row.id;
  }
  const [user, call, result, final] = rows.map(row => row.message);
  assert.deepEqual([user.role, user.content], ["user", prompt]);
  assert.deepEqual([call.role, call.stopReason, call.content], ["assistant", "toolUse",
    [{ type: "toolCall", id: callId, name: operation, arguments: args }]]);
  assert.deepEqual([result.role, result.toolCallId, result.toolName, result.isError, result.content],
    ["toolResult", callId, operation, false, [{ type: "text", text: toolText }]]);
  assert.deepEqual([final.role, final.stopReason, final.content],
    ["assistant", "stop", [{ type: "text", text: answer }]]);
  const savedDigest = digest(saved);

  writeFileSync(input, "changed after the original turn\n");
  const first = await replay(header.id, header.id, async pid => {
    const duplicate = await run("-p", "--resume", header.id, prompt);
    assert.equal(duplicate.code, 1, duplicate.err);
    assert.equal(duplicate.out, "");
    assert(duplicate.err.includes("session is already active (pid " + pid + ")"), duplicate.err);
    noExtraRequests();
    assert(readFileSync(path).equals(saved), "contending writer changed the journal");
  });
  assert(readFileSync(path).equals(saved), "first replay changed the journal");
  const second = await replay(path, header.id);
  assert.equal(digest(first + "\n"), digest(original.out));
  assert.equal(digest(second + "\n"), digest(original.out));
  assert.deepEqual(files(), [file]);
  assert(readFileSync(path).equals(saved), "second replay changed the journal");
  noExtraRequests();

  const corrupt = join(transcriptDir, "invalid-init03.jsonl");
  const broken = Buffer.concat([Buffer.from("{invalid committed header}\n"), saved.subarray(saved.indexOf(10) + 1)]);
  writeFileSync(corrupt, broken, { mode: 0o600, flag: "wx" });
  const rejected = await run("session", "serve", "--resume", corrupt);
  assert.equal(rejected.code, 1, rejected.err);
  assert.equal(rejected.out, "", "a worker started for the invalid header");
  assert.match(rejected.err, /invalid session log/);
  assert.deepEqual(files(), [file, "invalid-init03.jsonl"].sort());
  assert(readFileSync(path).equals(saved) && readFileSync(corrupt).equals(broken));
  noExtraRequests();

  receipt = { test: "init03-replay", provider_requests: posts, tool_results: 1, post_exit_replays: 2,
    live_duplicate_refused: true, invalid_header_refused: true, journal_sha256: savedDigest,
    result_sha256: digest(original.out) };
} finally {
  await server?.stop(true);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await bounded("child reaping", child.exited, 2000);
  }
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(receipt));
