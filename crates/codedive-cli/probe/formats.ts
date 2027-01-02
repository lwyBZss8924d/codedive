// Provider formats other than chat completions: print mode, a refused request, and a chat through the manager.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { isAbsolute, join } from "node:path";

const [, , binary, ...extra] = Bun.argv;
assert(process.platform === "linux" && binary && isAbsolute(binary) && !extra.length, "usage: bun formats.ts /absolute/client");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-formats-"));
const plain = { HOME: root, CODEDIVE_HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C",
  TERM: "xterm-256color" };
const aws = { ...plain, AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "fixture-id", AWS_SECRET_ACCESS_KEY: "fixture-secret" };

const sse = (...events: { type: string }[]) => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const messages = (text: string) => sse(
  { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "unit", content: [], usage: { input_tokens: 3, output_tokens: 0 } } } as any,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as any,
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as any,
  { type: "content_block_stop", index: 0 } as any,
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } as any, { type: "message_stop" });

// The gateway streams a draft and then sends another text as the final message.
const revised = sse(
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "a", role: "assistant", content: [] } } as any,
  { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } } as any,
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "a draft that nobody keeps" } as any,
  { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "a", role: "assistant",
    content: [{ type: "output_text", text: "final words" }] } } as any,
  { type: "response.completed", response: { status: "completed", output: [] } } as any);

// Here only the summary of the thinking changes.
const rethought = sse(
  { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "r", summary: [] } } as any,
  { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } } as any,
  { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "a hasty thought" } as any,
  { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "r",
    summary: [{ type: "summary_text", text: "the final thought" }] } } as any,
  { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "a", role: "assistant", content: [] } } as any,
  { type: "response.content_part.added", output_index: 1, content_index: 0, part: { type: "output_text", text: "" } } as any,
  { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "steady words" } as any,
  { type: "response.output_item.done", output_index: 1, item: { type: "message", id: "a", role: "assistant",
    content: [{ type: "output_text", text: "steady words" }] } } as any,
  { type: "response.completed", response: { status: "completed", output: [] } } as any);

// AWS event stream frames carry a checksum of their first eight bytes and one of the whole frame.
function frame(name: string, body: object) {
  const text = (s: string) => Buffer.from(s), number = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const headers = Buffer.concat([[":message-type", "event"], [":event-type", name], [":content-type", "application/json"]]
    .map(([key, value]) => Buffer.concat([Buffer.from([key!.length]), text(key!), Buffer.from([7, 0, value!.length]), text(value!)])));
  const data = text(JSON.stringify(body)), start = Buffer.concat([number(16 + headers.length + data.length), number(headers.length)]);
  const rest = Buffer.concat([start, number(Bun.hash.crc32(start)), headers, data]);
  return Buffer.concat([rest, number(Bun.hash.crc32(rest))]);
}
const converse = (answer: string) => Buffer.concat([frame("messageStart", { role: "assistant" }),
  frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: answer } }), frame("contentBlockStop", { contentBlockIndex: 0 }),
  frame("messageStop", { stopReason: "end_turn" }), frame("metadata", { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } })]);

const requests: { url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
const server = createServer(async (request, response) => {
  let body = "";
  for await (const piece of request) body += piece;
  requests.push({ url: request.url!, headers: request.headers, body });
  if (body.includes("refuse this")) {
    return response.writeHead(400, { "content-type": "application/json" }).end('{"message":"no such model for fixture-key fixture-secret"}');
  }
  const native = request.url!.endsWith("/converse-stream");
  response.writeHead(200, { "content-type": native ? "application/vnd.amazon.eventstream" : "text/event-stream" });
  const answer = native ? converse(`answer ${requests.length}`) :
    Buffer.from(request.url!.endsWith("/responses") ? body.includes("think again") ? rethought : revised : messages("hello from a block"));
  const draft = answer.indexOf("event: response.output_item.done");
  response.write(answer.subarray(0, draft < 0 ? 100 : draft));
  await Bun.sleep(50);
  response.end(answer.subarray(draft < 0 ? 100 : draft));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as { port: number }, baseUrl = `http://127.0.0.1:${port}`;
writeFileSync(join(root, "models.json"), JSON.stringify({ providers: {
  blocks: { baseUrl, api: "anthropic-messages", apiKey: "fixture-key", models: [{ id: "unit", maxTokens: 9000 }] },
  items: { baseUrl, api: "openai-responses", apiKey: "fixture-key", models: [{ id: "unit" }] },
  // The profile names a local placeholder. The real key comes from the environment.
  cloud: { baseUrl, api: "bedrock-converse-stream", apiKey: "test", models: [{ id: "unit" }] } } }));
writeFileSync(join(root, "settings.json"), '{"defaultProvider":"cloud","defaultModel":"unit","tools":{}}');

async function client(env: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn([binary!, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20000 });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}
async function wait(label: string, check: () => boolean, ms = 8000) {
  for (const end = performance.now() + ms; !check(); await Bun.sleep(5)) assert(performance.now() < end, label + " timed out");
}

let ui: ReturnType<typeof Bun.spawn> | undefined, terminal: Bun.Terminal | undefined;
try {
  const blocks = ["--no-session", "--provider", "blocks", "--model", "unit", "-p"];
  assert.deepEqual(await client(plain, ...blocks, "probe"), { code: 0, out: "hello from a block\n", err: "" });
  assert.equal(requests[0]!.url, "/v1/messages");
  assert.equal(requests[0]!.headers["x-api-key"], "fixture-key");
  assert.equal(JSON.parse(requests[0]!.body).max_tokens, 9000);
  const refused = await client(plain, ...blocks, "refuse this");
  assert(refused.code && !refused.out && refused.err.includes("no such model for [redacted]"), refused.err);
  const hidden = await client(aws, "--no-session", "-p", "refuse this test");
  assert(hidden.code && hidden.err.includes("no such model for fixture-key [redacted]"), hidden.err);
  const leak = await client(aws, "--no-session", "-p", "send fixture-secret");
  assert(leak.code && leak.err.includes("includes the configured credential"), leak.err);
  assert.equal(requests.length, 3, "a request left with the credential in its text");
  const missing = await client(plain, "--no-session", "-p", "probe");
  assert(missing.code && missing.err.includes("AWS_ACCESS_KEY_ID"), missing.err);
  assert.equal(requests.length, 3, "a request left without a credential");

  const items = ["--provider", "items", "--model", "unit"];
  assert.deepEqual(await client(plain, "--no-session", ...items, "-p", "probe"), { code: 0, out: "final words\n", err: "" });

  let screen = "";
  const open = (...args: string[]) => {
    screen = "";
    terminal = new Bun.Terminal({ cols: 100, rows: 30, data(_, bytes) { screen += Buffer.from(bytes).toString(); } });
    return ui = Bun.spawn([binary!, ...args], { cwd: root, env: aws, terminal });
  };
  requests.length = 2;
  const cloud = open();
  await wait("prompt", () => screen.includes("ready>"));
  terminal!.write("one\r");
  await wait("first answer through the manager", () => screen.includes("answer 3"));
  terminal!.write("two\r");
  await wait("second answer", () => screen.includes("answer 4"));
  const [first, second] = requests.slice(2);
  assert(first!.headers.authorization!.startsWith("AWS4-HMAC-SHA256 Credential=fixture-id/"));
  assert.deepEqual(JSON.parse(second!.body).messages.map((m: any) => [m.role, m.content[0].text]),
    [["user", "one"], ["assistant", "answer 3"], ["user", "two"]]);
  const folder = join(root, "sessions");
  const journals = () => (readdirSync(folder, { recursive: true }) as string[]).filter(name => name.endsWith(".jsonl"))
    .map(name => readFileSync(join(folder, name), "utf8"));
  const saved = journals().join("");
  assert.equal(saved.match(/"api":"bedrock-converse-stream"/g)?.length, 2);
  assert(!saved.includes("fixture-secret"));
  cloud.kill();
  await cloud.exited;
  terminal!.close();
  // A running manager keeps the options of its first terminal.
  assert.equal((await client(plain, "shutdown", "--force")).code, 0);

  open(...items);
  await wait("other prompt", () => screen.includes("ready>"));
  terminal!.write("probe\r");
  await wait("the replaced answer", () => screen.includes("[replaced by the provider]") && screen.includes("final words"));
  await wait("the end of the turn", () => screen.includes("idle"));
  assert(!screen.includes("incomplete"), screen);
  // The live screen, the saved session and a second terminal agree on the final thinking.
  terminal!.write("think again\r");
  await wait("the replaced thinking", () => screen.includes("the final thought") && screen.includes("steady words"));
  const final = () => journals().find(text => text.includes("the final thought"));
  await wait("the saved thinking", () => !!final());
  assert(!final()!.includes("a hasty thought"));
  ui!.kill();
  await ui!.exited;
  terminal!.close();
  open("attach", JSON.parse(final()!.split("\n")[0]!).id);
  await wait("the reconnected screen", () => screen.includes("steady words"));
  assert(screen.includes("the final thought") && !screen.includes("a hasty thought"), screen);
  console.log(JSON.stringify({ requests: requests.length }));
} finally {
  ui?.kill();
  await ui?.exited;
  terminal?.close();
  await client(plain, "shutdown", "--force");
  server.close();
  rmSync(root, { recursive: true, force: true });
}
