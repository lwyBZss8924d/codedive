// Offline print-level durability checks. The only process interrupted by
// this test is the print client returned directly by Bun.spawn.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";

const [, , binary] = Bun.argv;
assert(isAbsolute(binary) && process.platform === "linux");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/turn-resume-"));
const home = join(root, "agent"), cwd = join(root, "project");
mkdirSync(home);
mkdirSync(cwd);
const config = join(home, "settings.json"), launches = join(root, "launches");
const peer = join(import.meta.dir, "fixture.py");
const cell = { program: "/bin/sh", args: ["-c", 'printf "%s\\n" "$$" >> "$1"; shift; exec "$@"',
  "count", launches, "/usr/bin/python3", "-I", "-B", peer, "--state-root", home] };
const settings = (policy: object = {}) => writeFileSync(config, JSON.stringify(policy));
const env = { PATH: "/usr/bin:/bin", HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PI_OFFLINE: "1" };
const large = "one\t" + "abc".repeat(3334) + "\nend";
const log = () => {
  const dir = join(home, "sessions");
  const files = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  const raw = readFileSync(join(dir, files[0]), "utf8");
  assert(raw.endsWith("\n"));
  return raw.slice(0, -1).split("\n").slice(1).map(line => JSON.parse(line).message);
};
const ids = () => existsSync(launches) ? readFileSync(launches, "utf8").trim().split("\n").map(Number) : [];
let count = 0, failure: unknown;
const tool = (id: string, name: string, args: object) =>
  ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const response = (text: string, tool_calls?: ReturnType<typeof tool>[]) => Response.json({
  choices: [{ index: 0, message: { role: "assistant", content: text, tool_calls },
    finish_reason: tool_calls ? "tool_calls" : "end" }],
  usage: { prompt_tokens: 4700, completion_tokens: 4, total_tokens: 4704 },
});
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  try {
    assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
    const body = await request.json(), messages = body.messages.slice(1), last = messages.at(-1);
    assert(Array.isArray(body.tools));
    const rows = log();
    // Every write must be visible before its dependent provider request.
    assert(rows.length > 0);
    switch (++count) {
      case 1:
        assert.deepEqual(rows.map(r => r.role), ["user"]);
        return response("checking", [tool("a", "echo", {text: large}), tool("b", "echo", { text: "done" })]);
      case 2:
        assert.deepEqual(rows.map(r => r.role), ["user", "assistant", "toolResult", "toolResult"]);
        assert.deepEqual(messages.map(m => m.role), ["user", "assistant", "tool", "tool"]);
        assert.deepEqual(messages.slice(2).map(m => m.tool_call_id), ["a", "b"]);
        assert.equal(JSON.parse(messages[2].content).text, large);
        assert.equal(rows[1].usage.totalTokens, 4704);
        return new Response("try later", { status: 503 });
      case 3:
        assert.equal(last.content, "follow up");
        assert.deepEqual(body.tools, []);
        assert.deepEqual(messages.map(m => m.role), ["user", "assistant", "tool", "tool", "user"]);
        assert.equal(JSON.parse(messages[2].content).text, large);
        assert.equal(JSON.parse(messages[3].content).text, "done");
        return response("still here");
      case 4:
        assert.equal(last.content, "interrupted");
        return response("waiting", [tool("wait", "python_repl", { code: "wait()" })]);
      case 5: {
        assert.equal(last.content, "recover");
        const toolResults = messages.filter(row => row.tool_call_id === "wait");
        assert.equal(toolResults.length, 1);
        assert.match(toolResults[0].content, /unknown after interruption/i);
        assert(!rows.some(r => r.toolCallId === "wait"));
        assert.equal(ids().length, 1, "recovery re-executed a lost operation");
        return response("recovered");
      }
      case 6:
        assert.equal(last.content, "stop at the limit");
        return response("must not run", [tool("budget", "python_repl", {code: "x = 41"})]);
      default: throw new Error("unplanned provider request");
    }
  } catch (e) { failure = e; return new Response("fixture failure", {status: 400}); }
} });
function begin(prompt: string) {
  const child = Bun.spawn([binary, "-p", "--continue", "--offline", "--model", "loop",
    "--base-url", server.url.origin + "/v1", prompt],
    {cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 16000});
  const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return {child, result};
}
async function check(prompt: string, expect: string, reason?: RegExp) {
  const [code, out, err] = await begin(prompt).result;
  if (failure) throw failure;
  assert.equal(code, reason ? 1 : 0, err);
  assert.equal(out, expect);
  if (reason) assert.match(err, reason);
}
try {
  settings();
  await check("two calls", "", /503/);
  settings({ tools: {deny: ["echo", "list_files", "read_file"]} });
  await check("follow up", "still here\n");
  settings({cell});
  const {child, result} = begin("interrupted");
  try {
    const end = performance.now() + 9000;
    while (!ids().length) {
      if (failure) throw failure;
      assert(performance.now() < end && child.exitCode === null, "cell failed to start");
      await Bun.sleep(10);
    }
    assert.equal(ids().length, 1);
    assert.equal(log().at(-1).content.at(-1).id, "wait", "effect launched before durable call");
    child.kill("SIGKILL");
    const [, out] = await result;
    assert.equal(child.signalCode, "SIGKILL");
    assert.equal(out, "");
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await result;
  }
  await check("recover", "recovered\n");
  settings({cell, tools: {maxRequests: 1}});
  await check("stop at the limit", "", /budget exhausted/);
  assert.equal(ids().length, 1, "a cell started after the budget was exhausted");
  assert(log().some(r => r.toolCallId === "budget" && r.isError));
  assert.equal(count, 6);
  console.log("PASS two calls, 10000-byte argument, 503 continuation, empty tool list, killed cell, no replay, request ceiling");
} finally {
  await server.stop(true);
  rmSync(root, {force: true, recursive: true});
}
