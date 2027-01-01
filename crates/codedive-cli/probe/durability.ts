// Offline Step 5 durability checks. The file-size limit is Linux-only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const binary = Bun.argv[2];
assert(process.platform === "linux" && binary && isAbsolute(binary) && Bun.argv.length === 3,
  "usage on Linux: bun durability.ts /absolute/path/to/codedive");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-durability-"));
const home = join(root, "home"), sessions = join(home, "sessions");
const [limited, errors, headers] = ["limited", "errors", "headers"].map(name => join(root, name));
const env = { HOME: root, TMPDIR: root, CODEDIVE_HOME: home, PATH: "/usr/bin:/bin", LC_ALL: "C" };
let contacts = 0, cleanupSafe = true;

async function bounded<T>(task: Promise<T>, ms = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("fixture operation timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

const files = () => existsSync(sessions) ?
  readdirSync(sessions).filter(name => name.endsWith(".jsonl")).map(name => join(sessions, name)).sort() : [];
const user = (text: string) => ({ role: "user", text });
const assistant = (text: string) => ({ role: "assistant", text });
type Message = { role: string; content?: unknown; stopReason?: string };
type View = { role: string; text: string };
function text(rows: Message[]): View[] {
  return rows.filter(row => row.role === "user" || row.role === "assistant").map(row => ({
    role: row.role, text: typeof row.content === "string" ? row.content :
      Array.isArray(row.content) ? row.content.map(part => part?.text ?? "").join("") : "",
  }));
}
function records(path: string, allowTornTail = false) {
  const bytes = readFileSync(path, "utf8");
  assert(allowTornTail || bytes.endsWith("\n"), "session lacks its final record boundary");
  return bytes.slice(0, bytes.lastIndexOf("\n")).split("\n").map(line => JSON.parse(line));
}
function savedAnswers(path: string, allowTornTail = false) {
  return text(records(path, allowTornTail).filter(row => row.type === "message" && row.message?.stopReason !== "error")
    .map(row => row.message)).filter(row => row.role === "assistant" && row.text !== "");
}

const data = (value: object) => "data: " + JSON.stringify(value) + "\r\n\r\n";
function answer(value: string) {
  const head = { id: "synthetic-durability", model: "unit" };
  return new Response(data({ ...head, choices: [{ index: 0, delta: { content: value }, finish_reason: null }] }) +
    data({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\r\n\r\n", { headers: { "content-type": "text/event-stream" } });
}
let active: { prompt: string; history?: View[]; reply: () => Response } | undefined;
const mockErrors: unknown[] = [];
let server: ReturnType<typeof Bun.serve> | undefined;
type Options = { flags?: string[]; history?: View[]; cap?: boolean };

try {
  for (const dir of [home, limited, errors, headers]) mkdirSync(dir, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 5, async fetch(request) {
    contacts += 1;
    try {
      const plan = active;
      assert(plan, "unexpected fixture request");
      assert.equal(request.method, "POST");
      assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json();
      assert.equal(body.model, "unit");
      const actual = text(body.messages);
      assert.deepEqual(actual.at(-1), user(plan.prompt));
      if (plan.history) assert.deepEqual(actual, [...plan.history, user(plan.prompt)]);
      return plan.reply();
    } catch (error) {
      mockErrors.push(error);
      return new Response(null, { status: 400 });
    }
  } });
  const base = "http://127.0.0.1:" + server.port + "/v1";

  async function run(project: string, prompt: string, reply: () => Response, options: Options = {}) {
    const before = contacts;
    active = { prompt, history: options.history, reply };
    const args = [binary, "--offline", "--base-url", base, "--model", "unit", "-p", prompt, ...(options.flags ?? [])];
    const owned = Bun.spawn(options.cap ?
      ["/bin/bash", "--noprofile", "--norc", "-c", 'ulimit -f 2 || exit 125\nexec "$@"', "fixture-limit", ...args] :
      args, { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      const [code, stdout, stderr] = await bounded(Promise.all([
        owned.exited, new Response(owned.stdout).text(), new Response(owned.stderr).text(),
      ]));
      assert.equal(contacts, before + 1, "print must make one provider request");
      return { code, stdout, stderr, signal: owned.signalCode };
    } finally {
      active = undefined;
      if (owned.exitCode === null && !owned.signalCode) {
        try { owned.kill("SIGTERM"); await bounded(owned.exited, 2_000); }
        catch (error) { cleanupSafe = false; throw error; }
      }
    }
  }

  async function good(project: string, prompt: string, expected: string, options: Options = {}) {
    const result = await run(project, prompt, () => answer(expected), options);
    assert(!result.signal && result.code === 0, result.stderr);
    assert(result.stdout === expected || result.stdout === expected + "\n", "stdout differed from the answer");
  }
  async function seed(project: string, prompt: string, result: string) {
    const before = new Set(files());
    await good(project, prompt, result, { history: [] });
    const fresh = files().filter(path => !before.has(path));
    assert.equal(fresh.length, 1);
    return fresh[0];
  }

  const cappedPath = await seed(limited, "Tiny prior prompt", "Tiny prior answer");
  const prefix = readFileSync(cappedPath);
  assert(prefix.length < 1024, "expected a tiny pre-existing session for the size limit");
  const prior = [user("Tiny prior prompt"), assistant("Tiny prior answer")];
  const oversized = "v".repeat(8192);
  const cap = await run(limited, "Answer too large to save", () => answer(oversized),
    { flags: ["--resume", realpathSync(cappedPath)], history: prior, cap: true });
  if (cap.signal) assert.equal(cap.signal, "SIGXFSZ", "unexpected signal from capped client");
  else assert(cap.code !== 0 || /save|writ|file.*limit|file too large/i.test(cap.stderr), "limited write went unreported");
  assert(readFileSync(cappedPath).subarray(0, prefix.length).equals(prefix), "limited write damaged earlier records");
  assert.deepEqual(savedAnswers(cappedPath, true), [prior[1]], "limited write counted a saved answer");
  await good(limited, "Fresh prompt after the file limit", "Recovered intact",
    { flags: ["--resume", realpathSync(cappedPath)], history: [...prior, user("Answer too large to save")] });
  assert(readFileSync(cappedPath).subarray(0, prefix.length).equals(prefix));
  assert.deepEqual(savedAnswers(cappedPath), [prior[1], assistant("Recovered intact")]);

  const errorPath = await seed(errors, "Start error fixture", "Started");
  for (const [index, code] of [400, 401, 404, 413, 422, 429, 500, 503].entries()) {
    const notice = "Synthetic provider refusal";
    const prior = readFileSync(errorPath, "utf8");
    // A structured 413 is itself a size rejection. Disable recovery for this
    // one request to exercise the original error row and its continuation.
    // compact.ts checks recovery with both an empty and a nonempty body.
    const settings = join(home, "settings.json");
    if (code === 413) writeFileSync(settings, JSON.stringify({ compaction: { enabled: false } }),
      { flag: "wx", mode: 0o600 });
    const result = await run(errors, "Failed fixture turn " + index, () => new Response(
      JSON.stringify({ error: { message: notice } }), { status: code, headers: { "content-type": "application/json" } }),
      { flags: ["--continue"] });
    if (code === 413) unlinkSync(settings);
    assert(!result.signal && result.code !== 0 && result.stdout === "");
    const statusCode = new RegExp("\\b" + code + "\\b");
    assert(statusCode.test(result.stderr) && result.stderr.includes(notice));
    const after = readFileSync(errorPath, "utf8");
    assert(after.startsWith(prior) && after.endsWith("\n"));
    assert(after.slice(prior.length).trim().split("\n").map(line => JSON.stringify(JSON.parse(line)))
      .some(row => statusCode.test(row) && row.includes(notice)), "missing durable provider error");
    await good(errors, "Fresh turn " + index, "Recovered " + index, { flags: ["--continue"] });
    assert.deepEqual(savedAnswers(errorPath).at(-1), assistant("Recovered " + index));
  }

  const old = await seed(headers, "Earlier prompt", "Earlier answer");
  const valid = await seed(headers, "Valid prior prompt", "Valid prior answer");
  const original = readFileSync(old, "utf8");
  await Bun.sleep(20);
  const broken = "{invalid fixture header\n" + original.slice(original.indexOf("\n") + 1);
  writeFileSync(old, broken);
  const before = files();
  await good(headers, "Resume past bad header", "Valid chat resumed", { flags: ["--continue"],
    history: [user("Valid prior prompt"), assistant("Valid prior answer")] });
  assert.deepEqual(files(), before);
  assert.equal(readFileSync(old, "utf8"), broken, "continue rewrote an unrelated damaged session");
  assert.deepEqual(savedAnswers(valid), [assistant("Valid prior answer"), assistant("Valid chat resumed")]);
  assert.equal(contacts, 23);
  console.log("durability probe passed: size limit, eight provider errors and invalid-header selection");
} finally {
  try { if (server) await bounded(server.stop(true), 2_000); }
  finally {
    if (cleanupSafe) rmSync(root, { recursive: true, force: true });
    else console.error("Preserved private fixture files because process reaping was unconfirmed.");
  }
  if (mockErrors.length) throw mockErrors[0];
}
