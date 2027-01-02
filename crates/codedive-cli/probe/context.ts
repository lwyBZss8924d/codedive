// Offline context across failed answers, full history and directory errors.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, chmodSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [bin, option] = Bun.argv.slice(2);
assert(bin && isAbsolute(bin) && (!option || option === "--extended"));
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-context-"));
const agent = join(root, "state");
mkdirSync(agent, { mode: 0o700 });
// The cut stream must fail this turn so the next request tests saved history.
writeFileSync(join(agent, "settings.json"), '{"retry":{"enabled":false}}');
const env = { HOME: root, CODEDIVE_HOME: agent, TMPDIR: root, PATH: "/usr/bin:/bin" };
let submitted: string[] = [], requests = 0;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  requests++;
  const body = await req.json();
  submitted = body.messages.slice(1).map((m: { role: string; content: string }) => m.role + ":" + m.content);
  const prompt = body.messages.at(-1).content;
  if (prompt === "provider error") return new Response("unavailable", { status: 500 });
  if (body.messages.at(-1).role === "tool") {
    assert.equal(body.messages.at(-1).tool_call_id, "1");
    assert.deepEqual(JSON.parse(prompt), { error: "Tool example not found", raw: "{}" });
    return Response.json({ choices: [{ message: {content: "tool unavailable"}, finish_reason: "stop" }] });
  }
  if (prompt === "mixed tool") return Response.json({ choices: [{
    message: { content: "intermediate", tool_calls: [
      { id: "1", function: { name: "example", arguments: "{}" } },
    ] }, finish_reason: "stop",
  }] });
  if (prompt === "hidden tool") {
    return new Response('data: {"choices":[{"delta":{"content":"hidden prefix"}}]}\n\n' +
      'data: {"choices":[{"message":{"tool_calls":[{"id":"hidden","function":{"name":"lookup","arguments":"{}"}}]},"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n', {headers: {"content-type": "text/event-stream"}});
  }
  if (prompt === "legacy call") return Response.json({ choices: [{
    message: { content: "ignore legacy text", function_call: { name: "lookup", arguments: "{}" } },
    finish_reason: "stop",
  }] });
  if (prompt === "truncated") return Response.json({ choices: [
    { message: { content: "unfinished" }, finish_reason: "truncated" },
  ] });
  if (prompt === "contradiction") {
    return new Response('data: {"choices":[{"delta":{"content":"do not reuse"},"finish_reason":"incomplete"}]}\n\n' +
      'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  }
  if (prompt === "filter" || prompt === "named error") {
    const last = prompt === "filter" ? 'data: {"choices":[{"finish_reason":"content_filter"}]}'
      : 'event: error\ndata: {"message":"declined"}';
    return new Response('data: {"choices":[{"delta":{"content":"discard this"}}]}\n\n' + last + '\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  }
  if (prompt === "stream cut") {
    return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  }
  return Response.json({ choices: [{ message: { content: "reply " + prompt }, finish_reason: "stop" }] });
} });
async function run(prompt: string) {
  const p = Bun.spawn([bin, "-p", prompt, "--offline", "--continue", "--model", "test",
    "--base-url", server.url.origin + "/v1"], { cwd: root, env, stdin: "ignore",
    stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  assert(!p.signalCode);
  return { code, out, err };
}

try {
  const history: string[] = [];
  const turns = option === "--extended" ? 150 : 3;
  for (let i = 1; i <= turns; i++) {
    const question = "question " + i;
    const result = await run(question);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.out, "reply " + question + "\n");
    history.push("user:" + question, "assistant:reply " + question);
  }
  const messages = submitted.length, first = submitted[0];
  const all = JSON.stringify(submitted) === JSON.stringify(history.slice(0, -1));
  const mixed = await run("mixed tool");
  assert.equal(mixed.code, 0, mixed.err);
  assert.equal(mixed.out, "tool unavailable\n");
  history.push("user:mixed tool", "assistant:intermediate",
    "tool:" + JSON.stringify({error: "Tool example not found", raw: "{}"}), "assistant:tool unavailable");
  const failures = ["provider error", "stream cut", "filter", "named error", "legacy call", "hidden tool", "truncated", "contradiction"];
  for (const prompt of failures) {
    const result = await run(prompt);
    assert(result.code !== 0 && !result.out);
    history.push("user:" + prompt);
  }
  const next = await run("please go on");
  assert.equal(next.code, 0);
  history.push("user:please go on");
  const restored = JSON.stringify(submitted) === JSON.stringify(history);
  chmodSync(agent, 0o755);
  const invalid = await run("do not send");
  assert(invalid.code !== 0 && !invalid.out);
  const named = invalid.err.includes(agent);
  console.log(JSON.stringify({ turns, messages, first, all, restored, named, requests }));
  assert.equal(requests, turns + failures.length + 3);
  assert(all && restored && named, "lost context or directory diagnostic");
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
