// Offline Step 3 print-mode probe. The synthetic provider binds only IPv4 loopback.
import assert from "node:assert/strict";
import { existsSync, readdirSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [binary, option, ...extra] = Bun.argv.slice(2);
assert(binary && isAbsolute(binary) && extra.length === 0 && (option === undefined || option === "--extended"),
  "usage: bun print.ts /absolute/path/to/codedive [--extended]");
process.umask(0o077);
const scratch = realpathSync(mkdtempSync("/tmp/codedive-print-"));
const home = join(scratch, "agent");
const project = join(scratch, "project");
const env = { HOME: scratch, TMPDIR: scratch, PATH: "/usr/bin:/bin", LC_ALL: "C", DO_NOT_TRACK: "1",
  CODEDIVE_HOME: home, PRIME_AGENT_CODING_AGENT_DIR: home };
const marker = "synthetic-fixture-" + crypto.randomUUID();
const encoder = new TextEncoder();
let cleanupSafe = true;

async function bounded<T>(label: string, task: Promise<T>, timeout = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Input null is a pipe that stays open and silent.
type Input = string | Uint8Array | null;

async function invoke(args: string[], input?: Input, earlyClose = false, timeout?: number) {
  if (args.includes("-p") && !args.includes("--mode")) args = ["--no-session", ...args];
  const variables: Record<string, string> = { ...env, FIXTURE_CREDENTIAL: marker };
  if (args.includes("PROMPT57")) {
    delete variables.CODEDIVE_HOME;
    delete variables.PRIME_AGENT_CODING_AGENT_DIR;
    variables.CODEDIVE_STATE_DIR = home;
  }
  // Bun's socket-based cancellation can produce ENOTCONN on macOS.
  // Exercise an actual shell pipe, passing all client arguments as data.
  const cmd = earlyClose
    ? ["/bin/bash", "-o", "pipefail", "-c", '"$@" | head -n 1', "pipe-test", binary, ...args]
    : [binary, ...args];
  const child = Bun.spawn(cmd, {
    cwd: project, env: variables,
    stdin: input === undefined ? "ignore" : input === null ? "pipe" : new Blob([input]),
    stdout: "pipe", stderr: "pipe",
  });
  try {
    const [code, stdout, stderr] = await bounded("fixture child", Promise.all([
      child.exited, new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]), timeout);
    assert(!stdout.includes(marker) && !stderr.includes(marker), "client output disclosed the synthetic marker");
    assert(!child.signalCode, "fixture exited on a signal");
    if (earlyClose) assert(code === 0 || code === 141, "unexpected exit through head");
    return { code, stdout: earlyClose ? stdout.replace(/\n$/, "") : stdout, stderr };
  } finally {
    if (child.exitCode === null && !child.signalCode) {
      try {
        child.kill("SIGTERM");
        await bounded("reap owned print client", child.exited, 2_000);
      } catch {
        cleanupSafe = false;
        throw new Error("could not reap fixture client");
      }
    }
  }
}

type Reply = Awaited<ReturnType<typeof invoke>>;
function visible(reply: Reply, expected: string, warning?: RegExp) {
  assert.equal(reply.code, 0, reply.stderr);
  assert(reply.stdout === expected || reply.stdout === expected + "\n", "stdout differed from the answer bytes");
  if (warning) assert.match(reply.stderr, warning);
  else assert.equal(reply.stderr, "");
}

function failed(reply: Reply, reason: RegExp) {
  assert.notEqual(reply.code, 0);
  assert.equal(reply.stdout, "");
  assert.match(reply.stderr, reason);
}

function models(baseUrl: string, apiKey = marker) {
  const list = ["fake-1", "fake-2"].map(id => ({ id, name: id, contextWindow: 200_000, maxTokens: 8_000 }));
  writeFileSync(join(home, "models.json"), "/* synthetic JSONC model setup */\n" + JSON.stringify({
    providers: { parity: { baseUrl, apiKey, api: "openai-completions", models: list } },
  }));
}

function data(value: object) {
  return "data: " + JSON.stringify(value) + "\r\n\r\n";
}
const header = { id: "synthetic-print", object: "chat.completion.chunk", model: "fake-1" };
function delta(value: object, finish_reason: string | null = null) {
  return data({ ...header, choices: [{ index: 0, delta: value, finish_reason }] });
}
const done = "data: [DONE]\r\n\r\n";

function stream(frames: Iterable<string>) {
  const chunks = frames[Symbol.iterator]();
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function answer(text: string, reason = "stop") {
  return stream([delta({ role: "assistant", content: text }), delta({}, reason), done]);
}

function* largeFrames(text: string) {
  for (let i = 0; i < text.length; i += 4096) yield delta({ content: text.slice(i, i + 4096) });
  yield delta({}, "stop");
  yield done;
}

function* reasoningFrames() {
  for (let i = 0; i < 100_000; i += 1) yield delta({ reasoning_content: "." });
  yield delta({ content: "Many reasoning events complete." });
  yield done;
}

function holdAfterDone(text: string, release: Promise<void>) {
  let disconnected = false;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(delta({ content: text }) + done));
      void release.then(() => { if (!disconnected) controller.close(); });
    },
    cancel() { disconnected = true; },
  }), { headers: { "content-type": "text/event-stream" } });
}

function newText(rows: { role?: string; content?: unknown }[]) {
  const last = rows.findLastIndex(row => row.role === "assistant");
  return rows.slice(last + 1).filter(row => row.role !== "system" && row.role !== "developer").map(row =>
    typeof row.content === "string" ? row.content : Array.isArray(row.content) ?
      row.content.map(block => typeof block?.text === "string" ? block.text : "").join("\n") : "").join("\n");
}

type Plan = {
  prompt: string; content?: unknown; contents?: string[]; model?: string; key?: string;
  response: () => Response | Promise<Response>;
};
let active: Plan | undefined;
let contacts = 0;
const mockErrors: unknown[] = [];

async function requestHandler(request: Request) {
  contacts += 1;
  try {
    const expected = active;
    assert(expected, "unexpected provider request");
    assert.equal(request.method, "POST");
    assert(!request.url.includes(marker), "provider endpoint disclosed the synthetic marker");
    const target = new URL(request.url);
    assert.equal(target.pathname + target.search, "/v1/chat/completions");
    assert(request.headers.get("authorization") === "Bearer " + (expected.key ?? marker), "wrong authorization header");
    for (const [name, value] of request.headers) {
      assert(name === "authorization" || !value.includes(marker), "another request header disclosed the synthetic marker");
    }
    const raw = await request.text();
    assert(!raw.includes(marker), "provider request body disclosed the synthetic marker");
    const body = JSON.parse(raw);
    assert(!JSON.stringify(body).includes(marker), "decoded request body disclosed the synthetic marker");
    assert.equal(body.model, expected.model ?? "fake-1");
    assert.equal(body.stream, true);
    if (expected.content !== undefined) assert.deepEqual(body.messages.at(-1).content, expected.content);
    const tail = newText(body.messages);
    for (const text of [expected.prompt, ...(expected.contents ?? [])]) {
      assert(tail.includes(text), "provider did not receive a complete print input");
    }
    return await expected.response();
  } catch (error) {
    mockErrors.push(error);
    return new Response(null, { status: 400 });
  }
}

async function print(plan: Plan, args: string[] = [], input?: Input, earlyClose = false, timeout?: number) {
  const before = contacts;
  active = plan;
  try {
    const reply = await invoke(["--offline", "-p", plan.prompt, ...args], input, earlyClose, timeout);
    assert.equal(contacts, before + 1, "print did not send exactly one provider request");
    return reply;
  } finally {
    active = undefined;
  }
}

function quietPipe(reply: Reply, line?: string) {
  assert.notEqual(reply.code, 101, "early reader close caused a panic");
  assert.equal(reply.stderr, "");
  if (line !== undefined) assert.equal(reply.stdout, line);
  else assert(reply.stdout.length > 0);
}

let server: ReturnType<typeof Bun.serve> | undefined;
try {
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(project, { mode: 0o700 });
  for (const flags of [["--version"], ["-v"], ["--help"], ["-h"], ["help"], ["help", "list"], ["print", "--help"]]) {
    const result = await invoke(flags);
    assert.equal(result.code, 0, result.stderr);
    assert(result.stdout.trim().length > 0);
  }
  quietPipe(await invoke(["--help"], undefined, true));

  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 45, fetch: requestHandler });
  writeFileSync(join(home, "settings.json"), "// synthetic JSONC settings\n" + JSON.stringify({
    // Exercise terminal diagnostics here. retry.ts covers recovery.
    retry: { enabled: false }, onboardingShown: true, agentTraces: { enabled: false }, defaultProvider: "parity", defaultModel: "fake-1",
  }));
  models(server.url.origin + "/v1");
  failed(await invoke(["--offline", "-p", "missing", "--api-key-env", "DOES_NOT_EXIST"]), /credential/);
  assert.equal(contacts, 0);
  // A complete HTTP 200 response can still be a failed turn. Do not print
  // the prefix, even if the provider appends a second finish reason.
  failed(await print({ prompt: "FILTER", response: () => answer("partial answer", "content_filter") }), /filter/i);
  failed(await print({ prompt: "FILTER_JSON", response: () => Response.json({
    choices: [{ index: 0, message: { content: "partial answer" }, finish_reason: "content_filter" }],
  }) }), /filter/i);
  const detail = "blocked \x1b" + marker;
  for (const failure of [
    data({ choices: [{ index: 0, finish_reason: "error", error: { message: detail } }] }),
    data({ choices: [{ error: { message: detail } }] }),
    "event: error\r\n" + data({ message: detail }),
  ]) {
    const result = await print({ prompt: "LATE_ERROR", response: () => stream([
      delta({ content: "partial answer" }), failure, delta({}, "stop"), done,
    ]) });
    failed(result, /blocked\s+\[redacted\]/);
    assert(!result.stderr.includes("\x1b"), "control characters escaped into the terminal");
  }
  failed(await print({ prompt: "PLAIN_ERROR", response: () => stream([
    delta({ content: "partial" }), "event: error\ndata: invalid\n\n", done,
  ]) }), /provider error/i);
  visible(await print({ prompt: "CONFINED", response: () => answer("Reply " + marker) },
    ["--base-url", server.url.origin + "/v1", "--api-key-env", "FIXTURE_CREDENTIAL"]),
    "Reply [redacted]");
  failed(await print({ prompt: "ERROR_DETAIL", response: () => new Response(
    JSON.stringify({ error: { message: "rejected " + marker } }), { status: 401 }) }),
    /rejected \[redacted\]/);

  const file = "FILE57 controlled text.";
  const input = "PIPED57 synthetic standard input.";
  writeFileSync(join(project, "note.txt"), file);
  visible(await print({ prompt: "PROMPT57", contents: [file, input], response: () => answer("only-answer57") },
    ["@note.txt"], input), "only-answer57");

  // Links, full names, damaged text, a silent pipe and the two kinds of key follow Prime.
  symlinkSync("note.txt", join(project, "link.txt"));
  visible(await print({ prompt: "LINK57", contents: ['<file name="' + join(project, "link.txt") + '">\n' + file],
    response: () => answer("Link read.") }, ["@./link.txt"]), "Link read.");
  visible(await print({ prompt: "BYTES57", contents: ["a\ufffdb\n\nBYTES57"], response: () => answer("Bytes read.") },
    [], new Uint8Array([32, 97, 255, 98, 10])), "Bytes read.");
  visible(await print({ prompt: "SILENT57", response: () => answer("Did not wait.") }, [], null, false, 4_000),
    "Did not wait.", /^stdin did not close within 250ms/);
  models(server.url.origin + "/v1", "FIXTURE_CREDENTIAL");
  visible(await print({ prompt: "VARIABLE57", response: () => answer("Key found.") }), "Key found.");
  models(server.url.origin + "/v1", "test");
  visible(await print({ prompt: "run the test suite", key: "test", response: () => answer("The test suite passed.") }),
    "The test suite passed.");
  models(server.url.origin + "/v1", "short-key");
  visible(await print({ prompt: "SHORT", key: "short-key", response: () => answer("Reply short-key") }),
    "Reply [redacted]");
  models(server.url.origin + "/v1");

  const prefix = "FILE100K-HEAD\n", suffix = "\nFILE100K-TAIL";
  const largeFile = prefix + "u".repeat(100_000 - prefix.length - suffix.length) + suffix;
  assert.equal(Buffer.byteLength(largeFile), 100_000);
  writeFileSync(join(project, "large.txt"), largeFile);
  visible(await print({ prompt: "READ100K", model: "fake-2", contents: [largeFile], response: () => answer("Full file read.") },
    ["@large.txt", "--provider", "parity", "--model", "fake-2"]), "Full file read.");

  const first = "First visible line";
  const largeAnswer = first + "\n" + "v".repeat(1_048_576 - first.length - 1);
  assert.equal(Buffer.byteLength(largeAnswer), 1_048_576);
  visible(await print({ prompt: "PRINT1M", response: () => stream(largeFrames(largeAnswer)) }), largeAnswer);
  quietPipe(await print({ prompt: "PIPE1M", response: () => stream(largeFrames(largeAnswer)) }, [], undefined, true), first);

  const release = Promise.withResolvers<void>();
  try {
    visible(await print({ prompt: "HELD_DONE", response: () => holdAfterDone("Answer before an open socket.", release.promise) },
      [], undefined, false, 4_000), "Answer before an open socket.");
  } finally {
    release.resolve();
  }
  visible(await print({ prompt: "CLOSED_DONE", response: () => stream([delta({ content: "Answer before close." }), done]) }),
    "Answer before close.");

  visible(await print({ prompt: "HARMLESS", response: () => stream([
    ": keepalive\r\n\r\n", "event: ping\r\n" + data({}), data({}), data({ choices: null }),
    data({ choices: [{}] }), data({ choices: [{ index: null, delta: null, finish_reason: "" }] }),
    delta({ content: "Harmless ", reasoning: false, refusal: "" }),
    delta({ content: "events ", reasoning: true }), delta({ content: "ignored.", reasoning: 0 }),
    "data: [DONE] \n",
  ]) }), "Harmless events ignored.");

  visible(await print({ prompt: "PARTIAL_LENGTH", response: () => answer("Kept partial text", "length") }),
    "Kept partial text", /token.{0,25}limit|truncat/i);
  const thinkingOnly = /(?:thinking|reasoning).*(?:no (?:visible |final )?answer|without an? (?:visible |final )?answer)|(?:no (?:visible |final )?answer|without an? (?:visible |final )?answer).*(?:thinking|reasoning)/is;
  for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
    const result = await print({ prompt: "ONLY_" + field, response: () => stream([delta({ [field]: "Synthetic thought." }), done]) });
    failed(result, thinkingOnly);
  }
  failed(await print({ prompt: "THINKING_LENGTH", response: () => stream([
    delta({ reasoning_content: "Synthetic thought." }), delta({}, "length"), done,
  ]) }), /limit.{0,60}(?:before|no).{0,30}answer|(?:no|before).{0,30}answer.{0,60}limit/is);

  for (const status of [400, 401, 404, 429, 500, 503]) {
    const notice = "Synthetic provider failure";
    const result = await print({ prompt: "HTTP_" + status, response: () => new Response(
      JSON.stringify({ error: { message: notice + "\u001b[31m affected\u0001" } }),
      { status, headers: { "content-type": "application/json", "retry-after": "2" } }) });
    failed(result, new RegExp("\\b" + status + "\\b"));
    assert(result.stderr.includes(notice), "missing provider error text");
    assert(!/[\x00-\x08\x0b-\x1f\x7f]/.test(result.stderr), "provider diagnostic contained control bytes");
  }

  if (option === "--extended") {
    visible(await print({ prompt: "DELAY20", async response() {
      await Bun.sleep(20_000);
      return answer("Delayed response complete.");
    } }, [], undefined, false, 35_000), "Delayed response complete.");
    visible(await print({ prompt: "EVENT100K", response: () => stream(reasoningFrames()) },
      [], undefined, false, 60_000), "Many reasoning events complete.");
  }

  const journals = () => existsSync(join(home, "sessions")) ? readdirSync(join(home, "sessions")).sort() : [];
  const before = journals();
  for (const words of [[], [""], ["  "], ["hello", "--unknown"], ["hello", "--model"], ["hello", "--model", "--offline"],
    ["hello", "--resume", "s", "--no-session"], ["--", " "]]) {
    const bad = await invoke(["-p", "--mode", "json", ...words]);
    assert.equal(bad.code, 2);
    assert(!bad.stdout && bad.stderr);
  }
  for (const prompt of ["hello", "-leading"]) {
    active = { prompt, content: prompt, model: "fake-2", response: () => answer("ok") };
    const args = ["--offline", "--model", "fake-2", "--no-session"];
    const run = await invoke(["-p", "--mode", "json", ...(prompt === "hello" ? [prompt, ...args] : [...args, "--", prompt])]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout.trimEnd().split("\n").at(-1)!).type, "agent_end");
  }
  assert.deepEqual(journals(), before);
  // Exercise a real ACP answer after loading a session, including the
  // distinction between replayed messages and the new text update.
  Object.assign(env, { PI_OFFLINE: "1" });
  active = { prompt: "first question", response: () => answer("previous answer") };
  const start = await invoke(["--mode", "json", active.prompt]);
  assert.equal(start.code, 0, start.stderr);
  const sessionId = JSON.parse(start.stdout.split("\n")[0]).id;
  assert(sessionId);
  active = { prompt: "next question", response: () => answer("new answer") };
  const frames = [
    { id: 1, method: "initialize", params: { protocolVersion: 1 } },
    { id: 2, method: "session/load", params: { sessionId, cwd: project } },
    { id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: active.prompt }] } },
  ].map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join("");
  const acp = await invoke(["--mode", "acp"], frames);
  assert.equal(acp.code, 0, acp.stderr);
  const lines = acp.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines.filter(v => v.params?.update?.sessionUpdate === "agent_message_chunk")
    .map(v => v.params.update.content.text), ["previous answer", "new answer"]);
  assert.equal(lines.at(-1).result.stopReason, "end_turn");
  const gif = "R0lGODlhAwACAPAAAAAAgAAAACH5BAAAAAAALAAAAAADAAIAAAIChF8AOw==";
  for (const text of ["describe", ""]) {
    const words = text ? [{ type: "text", text }] : [];
    active = { prompt: text, content: [...words, { type: "image_url", image_url: { url: "data:image/gif;base64," + gif } }],
      response: () => answer("image received") };
    const input = frames.split("\n").slice(0, 2).join("\n") + "\n" + JSON.stringify({
      jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId,
        prompt: [...words, { type: "image", data: gif, mimeType: "image/gif" }] },
    }) + "\n";
    const result = await invoke(["--mode", "acp"], input);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trimEnd().split("\n").at(-1)!).result.stopReason, "end_turn");
  }
  active = undefined;

  const beforeExternal = contacts;
  models("http://0.0.0.0:" + server.port + "/v1");
  Reflect.deleteProperty(env, "PI_OFFLINE");
  const offline = await invoke(["--mode", "json", "blocked", "--offline", "--no-session"]);
  const terminal = JSON.parse(offline.stdout.trimEnd().split("\n").at(-1)!);
  assert.equal(terminal.type, "agent_end");
  assert.equal(terminal.messages[0].stopReason, "error");
  assert.notEqual(offline.code, 0);
  assert.match(offline.stderr, /offline mode permits only a loopback endpoint/);
  assert.equal(contacts, beforeExternal);
  models("http://provider-do-not-contact.invalid/v1");
  failed(await invoke(["--offline", "-p", "EXTERNAL_NEGATIVE"]), /\boffline\b|\bloopback\b/i);
  assert.equal(contacts, beforeExternal);
  assert.equal(mockErrors.length, 0, "synthetic provider validation failed");
  console.log("print probe passed: offline inputs, large output, stream close, diagnostics and argument help");
} finally {
  try {
    if (server) await bounded("close synthetic peer", server.stop(true), 2_000);
  } finally {
    if (cleanupSafe) rmSync(scratch, { recursive: true, force: true });
    else console.error("Preserved private fixture files because child reaping was unconfirmed.");
  }
  if (mockErrors.length) throw mockErrors[0];
}
