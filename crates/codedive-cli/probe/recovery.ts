// Crash, partial-write and gap checks. Only the temporary CLI children
// created by this probe receive a signal. No real providers or user data.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync,
         readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [bin, option] = Bun.argv.slice(2);
assert(bin && isAbsolute(bin) && (!option || option === "--extended"));
process.umask(0o077);
const home = realpathSync(mkdtempSync("/tmp/codedive-recover-"));
const cwd = join(home, "project"), folder = join(home, "sessions"), path = join(folder, "fixture.jsonl");
const env = { CODEDIVE_HOME: home, HOME: home, PATH: "/usr/bin:/bin", LC_ALL: "C", TMPDIR: home };
for (const dir of [folder, cwd]) mkdirSync(dir, { mode: 0o700 });
const time = "2026-01-01T00:00:00.000Z";
const header = JSON.stringify({ type: "session", version: 3, id: "fixture", cwd, timestamp: time });
function row(id: string, parentId: string | null, role: string, content: string) {
  const message = role === "user" ? { role, content, timestamp: 1 } : {
    role, content: [{ type: "text", text: content }], stopReason: "stop", timestamp: 2,
  };
  return JSON.stringify({ id, parentId, timestamp: time, type: "message", message });
}
const base = header + "\n" + row("one", null, "user", "saved") + "\n";
const tail = Buffer.from(row("two", "one", "assistant", "你好 🌱") + "\n");
const calls = new Map<string, number>();
const interrupted = new Set<string>();
let expectedDisconnects = 0;
let unexpected: unknown;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 30,
  async fetch(request) {
    try {
      const body = await request.json();
      const prompt = body.messages.at(-1).content;
      assert.equal(typeof prompt, "string");
      calls.set(prompt, (calls.get(prompt) ?? 0) + 1);
      if (prompt.startsWith("interrupt")) await Bun.sleep(38);
      const text = "reply-" + prompt;
      return Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
    } catch (error) {
      const id = new URL(request.url).pathname.split("/")[1];
      if (interrupted.has(id) && error instanceof Error && error.name === "AbortError") {
        ++expectedDisconnects;
        return new Response(null, { status: 400 });
      }
      unexpected = error;
      return new Response(null, { status: 500 });
    }
  },
});

function run(prompt: string, mode = ["--resume", "fixture"]) {
  const route = prompt.startsWith("interrupt") ? "/" + prompt + "/v1" : "/v1";
  const child = Bun.spawn([bin, "--offline", "--base-url", server.url.origin + route, "--model", "fixture",
    "-p", prompt, ...mode], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 });
  const done = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([code, text, err]) => ({ code, text, err, signal: child.signalCode }));
  return { child, done };
}

async function committed(prompt: string, mode?: string[]) {
  const result = await run(prompt, mode).done;
  if (unexpected) throw unexpected;
  assert(!result.signal && result.code === 0, "resume refused: " + result.err.slice(-280));
  assert.equal(result.text.trimEnd(), "reply-" + prompt);
  assert.equal(calls.get(prompt), 1);
  const text = readFileSync(path, "utf8");
  assert(text.endsWith("\n"));
  const last = JSON.parse(text.trimEnd().split("\n").at(-1)!);
  assert.equal(last.message.content[0].text, "reply-" + prompt);
  return result;
}

function unique() {
  const ids = new Set<string>();
  const responses = new Set<string>();
  for (const line of readFileSync(path, "utf8").trimEnd().split("\n")) {
    const row = JSON.parse(line);
    assert(row.id && !ids.has(row.id));
    ids.add(row.id);
    if (row.message?.role === "assistant") {
      const answer = row.message.content[0].text;
      assert(!responses.has(answer), "duplicate response");
      responses.add(answer);
    }
  }
  return responses;
}

try {
  // Cut in keys, values, UTF-8 sequences, the final brace and newline.
  const cuts = option ? Array.from({ length: tail.length + 1 }, (_, i) => i)
    : [0, 1, tail.indexOf(Buffer.from("你")) + 1, tail.length - 2, tail.length - 1, tail.length];
  for (const cut of cuts) {
    writeFileSync(path, Buffer.concat([Buffer.from(base), tail.subarray(0, cut)]));
    await committed("cut" + cut);
    assert(readFileSync(path, "utf8").startsWith(base));
    assert.equal(unique().has("你好 🌱"), cut >= tail.length - 1);
  }
  for (const cut of [0, 23, tail.length - 1, tail.length]) {
    writeFileSync(path, Buffer.concat([Buffer.from(base), tail.subarray(0, cut), Buffer.alloc(32871)]));
    await committed("zeros" + cut);
    assert(!readFileSync(path).includes(0));
    assert.equal(unique().has("你好 🌱"), cut >= tail.length - 1);
  }
  console.log("PASS", cuts.length, "last row cuts, four zero-filled suffixes");
  const next = row("three", "two", "user", "later") + "\n" + row("four", "three", "assistant", "later text") + "\n";
  for (const [i, middle] of ["{bad row}\n", ""].entries()) {
    writeFileSync(path, base + middle + next);
    const result = await committed("gap" + i);
    assert(result.err.includes("fixture.jsonl") && result.err.includes("byte"));
    assert(readFileSync(path, "utf8").startsWith(base + middle + next));
  }
  const external = join(home, "outside");
  writeFileSync(external, "unchanged");
  const alias = join(folder, "alias.jsonl");
  symlinkSync(external, alias);
  const denied = await run("forbidden", ["--resume", alias]).done;
  assert(denied.code !== 0 && !calls.has("forbidden"));
  assert.equal(readFileSync(external, "utf8"), "unchanged");
  assert(lstatSync(alias).isSymbolicLink());
  rmSync(alias);

  writeFileSync(path, Buffer.concat([Buffer.from(base), tail]));
  const reported: string[] = [];
  let signals = 0;
  let seed = 296;
  const attempts = option ? 200 : 6;
  for (let n = 0; n < attempts; ++n) {
    const prompt = "interrupt" + n;
    const { child, done } = run(prompt);
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const timer = setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill(n % 2 ? "SIGINT" : "SIGKILL");
        interrupted.add(prompt);
      }
    }, seed % 61);
    const result = await done.finally(() => clearTimeout(timer));
    if (result.signal) {
      assert(interrupted.has(prompt) && result.signal === (n % 2 ? "SIGINT" : "SIGKILL"));
      ++signals;
    }
    else assert.equal(result.code, 0, result.err);
    if (result.text.length > 0) reported.push(result.text.trimEnd());
    const after = "after" + n;
    await committed(after, ["--continue"]);
    reported.push("reply-" + after);
  }
  assert(signals > 0);
  assert(expectedDisconnects <= signals);
  console.log("provider requests interrupted during body read", expectedDisconnects);
  const settled = unique();
  for (const text of reported) assert(settled.has(text), "reported answer missing from the file");
  for (const n of calls.values()) assert.equal(n, 1);
  assert.deepEqual(readdirSync(folder), ["fixture.jsonl"]);
  assert.deepEqual(readdirSync(join(home, "session-leases")), []);
  console.log("PASS", attempts, "attempts,", signals, "signaled,", reported.length, "reported results preserved");
} finally {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
