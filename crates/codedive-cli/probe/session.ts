// Step 5 print/session probe. All files and replies belong to this offline fixture.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

const binary = Bun.argv[2];
assert(binary && isAbsolute(binary) && Bun.argv.length === 3, "usage: bun session.ts /absolute/path/to/codedive");
process.umask(0o077);
const scratch = realpathSync(mkdtempSync("/tmp/codedive-session-probe-"));
const home = join(scratch, "home");
const largeProject = join(scratch, "large");
const shortProject = join(scratch, "short");
const ephemeralProject = join(scratch, "ephemeral");
const sessions = join(home, "sessions");
const env = { HOME: scratch, TMPDIR: scratch, PATH: "/usr/bin:/bin", LC_ALL: "C", CODEDIVE_HOME: home };
const encoder = new TextEncoder();
let cleanupSafe = true;
let contacts = 0;
const errors: unknown[] = [];

type TextRow = { role: "user" | "assistant"; text: string };
type Message = { role?: string; content?: unknown };
const user = (text: string): TextRow => ({ role: "user", text });
const assistant = (text: string): TextRow => ({ role: "assistant", text });

function messages(rows: Message[]) {
  return rows.filter(row => row.role === "user" || row.role === "assistant").map(row => ({
    role: row.role,
    text: typeof row.content === "string" ? row.content : Array.isArray(row.content) ?
      row.content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "",
  }));
}

function paths() {
  return readdirSync(sessions).filter(name => name.endsWith(".jsonl")).sort().map(name => join(sessions, name));
}

function fileFor(project: string) {
  const matching = paths().filter(path => JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]).cwd === project);
  assert.equal(matching.length, 1, "expected one session file for this fixture project");
  return matching[0];
}

function readSession(path: string, project: string) {
  const raw = readFileSync(path, "utf8");
  assert(raw.endsWith("\n"), "session contains an incomplete JSONL record");
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert.equal(header.type, "session");
  assert.equal(header.version, 3);
  assert.equal(header.cwd, project);
  assert.match(header.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  assert.equal(basename(path), header.id + ".jsonl");
  assert(typeof header.timestamp === "string" && header.timestamp.length > 0);
  const ids = new Set<string>();
  let parent: string | null = null;
  for (const row of rows) {
    assert(typeof row.id === "string" && row.id.length > 0 && !ids.has(row.id), "invalid or duplicate row ID");
    assert.equal(row.parentId ?? null, parent, "broken parent link in a linear print session");
    assert(typeof row.timestamp === "string" && row.timestamp.length > 0);
    ids.add(row.id);
    parent = row.id;
  }
  return { raw, id: header.id as string, rows, messages: messages(rows.filter(row => row.type === "message").map(row => row.message)) };
}

async function bounded<T>(label: string, work: Promise<T>, timeout = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function launch(project: string, port: number, prompt: string, args: string[]) {
  const child = Bun.spawn([binary, "--offline", "--base-url", "http://127.0.0.1:" + port + "/v1",
    "--model", "unit", "-p", prompt, ...args], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([code, stdout, stderr]) => ({ code, stdout, stderr, signal: child.signalCode }));
  void result.catch(() => {});
  return { child, result };
}

type Owned = ReturnType<typeof launch>;
type Reply = Awaited<Owned["result"]>;
const alive = ({ child }: Owned) => child.exitCode === null && !child.signalCode;

async function reap(product: Owned) {
  try {
    if (alive(product)) product.child.kill("SIGTERM");
    await bounded("reap owned print client", product.child.exited, 2_000);
  } catch (error) {
    cleanupSafe = false;
    throw error;
  }
}

function answerOnly(reply: Reply, expected: string) {
  assert(!reply.signal && reply.code === 0, reply.stderr);
  assert(reply.stdout === expected || reply.stdout === expected + "\n", "stdout differed from the answer bytes");
}

const head = { id: "fixture-session", object: "chat.completion.chunk", model: "unit" };
const data = (value: object) => "data: " + JSON.stringify(value) + "\r\n\r\n";
const delta = (text: string) => data({ ...head, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
const done = "data: [DONE]\r\n\r\n";

function* answerFrames(text: string, pieces?: string[]) {
  if (pieces) for (const piece of pieces) yield delta(piece);
  else for (let i = 0; i < text.length; i += 2048) yield delta(text.slice(i, i + 2048));
  yield data({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  yield data({ ...head, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } });
  yield done;
}

function stream(frames: Iterable<string>) {
  const iterator = frames[Symbol.iterator]();
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

type Plan = { check(actual: { role?: string; text: string }[]): void; respond(): Response };
let active: Plan | undefined;

function exactPlan(expected: TextRow[], respond: () => Response): Plan {
  return { check: actual => assert.deepEqual(actual, expected, "provider history"), respond };
}

let peer: ReturnType<typeof Bun.serve> | undefined;
try {
  for (const dir of [home, largeProject, shortProject, ephemeralProject]) mkdirSync(dir, { mode: 0o700 });
  peer = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    contacts += 1;
    try {
      const plan = active;
      assert(plan, "unexpected extra provider request");
      assert.equal(request.method, "POST");
      assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json();
      assert.equal(body.model, "unit");
      assert.equal(body.stream, true);
      assert(Array.isArray(body.messages));
      plan.check(messages(body.messages));
      return plan.respond();
    } catch (error) {
      errors.push(error);
      return new Response(null, { status: 400 });
    }
  } });
  const port = Number(peer.port);
  assert(Number.isSafeInteger(port) && port > 0);

  async function print(project: string, prompt: string, args: string[], plan: Plan) {
    const before = contacts;
    active = plan;
    const product = launch(project, port, prompt, args);
    try {
      const reply = await bounded("print turn", product.result);
      assert.equal(contacts, before + 1, "one print turn must produce exactly one request");
      return reply;
    } finally {
      active = undefined;
      await reap(product);
    }
  }

  async function turn(project: string, history: TextRow[], prompt: string, answer: string, args: string[], pieces?: string[]) {
    answerOnly(await print(project, prompt, args,
      exactPlan([...history, user(prompt)], () => stream(answerFrames(answer, pieces)))), answer);
    history.push(user(prompt), assistant(answer));
  }

  const large: TextRow[] = [];
  const start = "Large answer starts.\n", end = "\nLarge answer ends.";
  const longAnswer = start + "a".repeat(100_000 - start.length - end.length) + end;
  assert.equal(Buffer.byteLength(longAnswer), 100_000);
  await turn(largeProject, large, "Large first prompt.", longAnswer, []);
  const largePath = fileFor(largeProject);
  const largeId = readSession(largePath, largeProject).id;
  await turn(largeProject, large, "Read the complete saved answer.", "Second large-session answer.", ["--continue"]);
  const largeSaved = readSession(largePath, largeProject);
  assert.deepEqual(largeSaved.messages, large);

  const short: TextRow[] = [];
  for (let i = 1; i <= 40; i += 1) {
    await turn(shortProject, short, "Order prompt " + i, "Order answer " + i, i === 1 ? [] : ["--continue"]);
  }
  const shortPath = fileFor(shortProject);
  assert.notEqual(shortPath, largePath);
  assert.equal(readFileSync(largePath, "utf8"), largeSaved.raw, "another project changed the session");
  assert.deepEqual(readSession(shortPath, shortProject).messages, short);
  await turn(largeProject, large, "Continue the other project.", "Project-specific answer.", ["--continue"]);
  await turn(largeProject, large, "Resume the saved ID.", "Resumed ID.", ["--resume", largeId]);
  await turn(largeProject, large, "Resume the saved path.", "Resumed path.", ["--resume", realpathSync(largePath)]);
  assert.deepEqual(readSession(largePath, largeProject).messages, large);

  const snapshot = () => paths().map(path => ({ path, bytes: readFileSync(path) }));
  // Checking a saved chat sends nothing and writes nothing.
  async function verify(task: string, expected?: string) {
    const before = snapshot(), requests = contacts;
    const child = Bun.spawn([binary, "resume", "--state-dir", home, "--task", task, "--verify"],
      { cwd: largeProject, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await bounded("verify", Promise.all(
      [child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]));
    assert.deepEqual([snapshot(), contacts], [before, requests], "verification changed the chat or sent a request");
    if (expected === undefined) { assert(code === 1 && stdout === "", stdout); return stderr; }
    assert.equal(code, 0, stderr);
    const sha256 = createHash("sha256").update(expected).digest("hex");
    assert.deepEqual(JSON.parse(stdout), { result: expected, sha256 });
  }
  await verify(largeId, "Resumed path.");
  assert.match((await verify("00000000-0000-4000-8000-000000000000"))!, /no saved session with this ID/);
  const damaged = join(sessions, "damaged.jsonl");
  const [top, ...others] = readFileSync(largePath, "utf8").split("\n");
  const last = JSON.parse(others.at(-2)!).id, prompt = { role: "user", content: "more", stopReason: "stop" };
  const message = (message: unknown, parentId: string | null = last, id = "extra") => JSON.stringify({ type: "message", id, parentId, message });
  const half = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "half written" }, { type: "text" }] };
  const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "later" }] };
  const shell = { role: "bashExecution", command: "pwd", output: "here", exitCode: "1", content: "x" };
  const note = JSON.stringify({ type: "custom_message", id: "extra", parentId: last, role: "bashExecution" });
  // A cut record, a prompt instead of an answer, and records that a resume would skip or only read in part.
  for (const rows of [[others[0].slice(0, -9), ...others.slice(1)], [message(prompt, null), ""],
    ...[null, prompt].map(bad => [...others.slice(0, -1), message(bad), ""]),
    ...[message(half), message({ role: "other", content: "x" }), message(shell), note].flatMap(bad =>
      [[bad, ""], [bad, message(reply, "extra", "later"), ""]].map(more => [...others.slice(0, -1), ...more]))]) {
    writeFileSync(damaged, [top, ...rows].join("\n"), { mode: 0o600 });
    await verify("damaged.jsonl");
  }
  rmSync(damaged);
  const beforeEphemeral = snapshot();
  await turn(ephemeralProject, [], "Temporary print prompt.", "Temporary answer.", ["--no-session"]);
  assert.deepEqual(snapshot(), beforeEphemeral, "--no-session wrote session files");

  // An explicit provider directory suffices for a stateless invocation,
  // even when a container has no HOME and no Codedive state location.
  const override = join(scratch, "provider");
  mkdirSync(override, { mode: 0o700 });
  writeFileSync(join(override, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "unit" }));
  writeFileSync(join(override, "models.json"), JSON.stringify({
    providers: { fixture: { baseUrl: "http://127.0.0.1:" + port + "/v1" } },
  }));
  const bare = "Stateless without HOME.";
  active = exactPlan([user(bare)], () => stream(answerFrames("override selected")));
  const child = Bun.spawn([binary, "--offline", "--no-session", "-p", bare], {
    cwd: ephemeralProject, env: { PATH: env.PATH, PRIME_AGENT_CODING_AGENT_DIR: override },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([code, stdout, stderr]) => ({ code, stdout, stderr, signal: child.signalCode }));
  try { answerOnly(await bounded("stateless override", result), "override selected"); }
  finally { active = undefined; await reap({ child, result }); }
  assert.deepEqual(readdirSync(override).sort(), ["models.json", "settings.json"]);
  assert.deepEqual(readdirSync(ephemeralProject), []);

  const failPrompt = "Synthetic transient failure.";
  const failText = "Fixture provider temporarily unavailable";
  const beforeError = readSession(largePath, largeProject);
  const failure = await print(largeProject, failPrompt, ["--continue"],
    exactPlan([...large, user(failPrompt)], () => new Response(JSON.stringify({ error: { message: failText } }), {
      status: 503, headers: { "content-type": "application/json" },
    })));
  assert(!failure.signal && failure.code !== 0);
  assert.equal(failure.stdout, "");
  assert(failure.stderr.includes("503") && failure.stderr.includes(failText));
  const recorded = readSession(largePath, largeProject);
  assert(recorded.raw.startsWith(beforeError.raw), "failed turn rewrote the session");
  assert(recorded.rows.slice(beforeError.rows.length).some(row => {
    const encoded = JSON.stringify(row);
    return encoded.includes("503") && encoded.includes(failText);
  }), "session did not record the provider failure");
  assert.match((await verify(largeId))!, /the last turn has no finished answer/);
  const recovery = "Fresh prompt after a recorded error.";
  answerOnly(await print(largeProject, recovery, ["--continue"], {
    check(actual) {
      assert.deepEqual(actual, [...large, user(failPrompt), user(recovery)]);
    },
    respond: () => stream(answerFrames("Error recovery answer.")),
  }), "Error recovery answer.");
  assert.deepEqual(readSession(largePath, largeProject).messages.slice(-2), [user(recovery), assistant("Error recovery answer.")]);

  const pieces = Array.from({ length: 2000 }, (_, i) => "part-" + i + "|");
  await turn(shortProject, short, "Return all numbered pieces.", pieces.join(""), ["--continue"], pieces);
  assert.deepEqual(readSession(shortPath, shortProject).messages, short, "stream fragments became extra or duplicate rows");

  const provisional = "Uncommitted synthetic reply.";
  const interrupted: TextRow[] = [];
  for (let attempt = 0; attempt < 5; ++attempt) {
    const pending = "Pending synthetic prompt " + attempt;
    interrupted.push(user(pending));
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    active = exactPlan([...short, ...interrupted], () => {
      let disconnected = false;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(delta(provisional)));
          arrived.resolve();
          void release.promise.then(() => { if (!disconnected) controller.close(); });
        },
        cancel() { disconnected = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    });
    const beforePending = contacts;
    const held = launch(shortProject, port, pending, ["--continue"]);
    try {
      await bounded("held local provider response", arrived.promise);
      assert.equal(contacts, beforePending + 1);
      assert.deepEqual(readSession(shortPath, shortProject).messages, [...short, ...interrupted]);
      assert(alive(held), "owned client exited before the interruption");
      const deadline = performance.now() + 4000;
      const dir = join(home, "session-leases");
      const lock = readdirSync(dir).find(path => path.endsWith(".lock"));
      assert(lock);
      const partial = join(dir, lock, "codedive-answer.partial");
      while ((!existsSync(partial) || readFileSync(partial, "utf8") !== provisional) &&
             performance.now() < deadline) await Bun.sleep(5);
      assert.equal(readFileSync(partial, "utf8"), provisional);
      held.child.kill("SIGKILL");
      const killed = await bounded("reap interrupted client", held.result);
      assert(killed.signal === "SIGKILL" || killed.code === 137, "expected an owned SIGKILL exit");
    } finally {
      release.resolve();
      active = undefined;
      await reap(held);
    }
  }

  const whole = [...short, ...interrupted];
  await turn(shortProject, whole, "Fresh prompt after interruption.", "Healthy continuation.", ["--continue"]);
  const recovered = readSession(shortPath, shortProject).messages;
  assert.deepEqual(recovered, whole);
  assert.deepEqual(readdirSync(join(home, "session-leases")), []);
  assert(!recovered.some(row => row.role === "assistant" && row.text === provisional));
  assert.deepEqual(paths(), [largePath, shortPath].sort());
  assert.equal(errors.length, 0, "synthetic provider validation failed");
  console.log("session probe passed: ordered replay, independent projects, error records and interrupted continuation");
} finally {
  try {
    if (peer) await bounded("close fixture peer", peer.stop(true), 2_000);
  } finally {
    if (cleanupSafe) rmSync(scratch, { recursive: true, force: true });
    else console.error("Preserved private fixture state because reaping was unconfirmed.");
  }
  if (errors.length) throw errors[0];
}
