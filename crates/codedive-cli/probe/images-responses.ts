// Check image routing across an HTTP retry, project policy change and three restarts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [client, ...extra] = Bun.argv.slice(2);
const retry = extra.length === 1 && extra[0] === "--retry";
assert(process.platform === "linux" && client && isAbsolute(client) && (!extra.length || retry));
const dir = realpathSync(mkdtempSync("/tmp/codedive-vision-"));
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const image = { type: "input_image", detail: "auto", image_url: "data:image/png;base64," + png };
const attachment = join(dir, "shot.png");
const policy = join(dir, ".codedive", "settings.json");
type Part = { type: string; text?: string; image_url?: string };
type Body = { model: string; input: { role?: string; content?: Part[] }[] };
const raw: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const expected = raw.length === 3 + Number(retry) ? "fixture-writer" : "fixture-native";
    if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/responses" ||
        req.headers.get("authorization") !== "Bearer " + expected) return new Response(null, { status: 400 });
    raw.push(await req.text());
    if (retry && raw.length === 1) return Response.json({ error: { message: "busy" } }, { status: 429 });
    const turnNumber = raw.length - Number(retry);
    const id = "msg_" + turnNumber;
    const message = { id, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "answer " + turnNumber }] };
    const event = { type: "response.completed", response: { status: "completed", output: [message],
      usage: { input_tokens: turnNumber === 1 ? 14400 : 5, output_tokens: 2 } } };
    return new Response("event: response.completed\ndata: " + JSON.stringify(event) + "\n\n",
      { headers: { "content-type": "text/event-stream" } });
  },
});

async function turn(vision: boolean, prompt: string, ...args: string[]) {
  const index = raw.length;
  const target = index + (retry && index === 0 ? 2 : 1);
  const model = vision ? ["--provider", "local", "--model", "eyes"] : [];
  const child = Bun.spawn([client, "-p", "--offline", ...model, ...args, prompt], {
    cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
    env: { HOME: dir, CODEDIVE_HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(code, 0, err);
  assert.equal(out, "answer " + (target - Number(retry)) + "\n");
  assert.equal(raw.length, target);
  const body = JSON.parse(raw[target - 1]) as Body;
  assert.equal(body.model, vision || index === 0 ? "eyes" : "writer");
  const users = body.input.filter(m => m.role === "user").flatMap(m => m.content ?? []);
  assert(users.some(p => p.type === "input_text" && p.text?.includes(prompt)));
  return { body: JSON.stringify(body), users, images: users.filter(p => p.type === "input_image") };
}

try {
  mkdirSync(join(dir, ".codedive"));
  writeFileSync(attachment, Buffer.from(png, "base64"));
  const baseUrl = "http://127.0.0.1:" + server.port + "/v1";
  const configure = (enabled: boolean) => writeFileSync(join(dir, "settings.json"), JSON.stringify({
    defaultProvider: "text", defaultModel: "writer", imageModel: "local/eyes",
    retry: { baseDelayMs: 10, maxRetries: 1 }, compaction: { enabled, reserveTokens: 1024, keepRecentTokens: 1 },
  }));
  configure(false);
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {
    text: { api: "openai-responses", baseUrl, apiKey: "fixture-writer", models: [{ id: "writer", input: ["text"] }] },
    local: {
      api: "openai-responses", baseUrl, apiKey: "fixture-native", models: [{ id: "eyes", supportsImages: true, contextWindow: 16384, maxTokens: 512 }],
    },
  } }));
  // Twelve images would exceed the text-only turn's threshold if counted
  // from the original journal or from the previous request's usage.
  const copies = Array(12).fill(image);
  assert.deepEqual((await turn(false, "Describe this", ...Array(12).fill("@shot.png"))).images, copies);
  if (retry) assert.equal(raw[0], raw[1], "retry changed request bytes");
  const sessions = join(dir, "sessions");
  const files = readdirSync(sessions).filter(f => f.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  const journal = join(sessions, files[0]);
  const first = readFileSync(journal, "utf8");
  assert(first.includes(png));
  unlinkSync(attachment);
  writeFileSync(policy, JSON.stringify({ images: { blockImages: true } }));
  configure(true);
  const blocked = await turn(true, "Use text only", "--continue");
  assert.deepEqual(blocked.images, []);
  assert(!blocked.body.includes(png) && blocked.body.includes("Describe this") && blocked.body.includes("answer 1"));
  assert(blocked.users.some(p => p.type === "input_text" && p.text?.includes("image omitted")));
  const second = readFileSync(journal, "utf8");
  assert(second.startsWith(first) && second.includes("Use text only"));
  assert(!second.includes('"type":"compaction"'));
  unlinkSync(policy);
  configure(false);
  const restored = await turn(true, "Revisit the image", "--continue");
  assert.deepEqual(restored.images, copies);
  for (const text of ["Describe this", "answer 1", "Use text only", "answer 2"]) assert(restored.body.includes(text));
  assert(readFileSync(journal, "utf8").startsWith(second));
  const plain = await turn(false, "Summarize", "--continue");
  assert(!plain.body.includes(png) && plain.body.includes("answer 3"));
  assert(raw.every(body => !body.includes("fixture-writer") && !body.includes("fixture-native")));
  const log = readFileSync(journal, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const attempts = log.filter(row => row.customType === "model_usage" && row.data.source === "retry_attempt");
  assert.equal(attempts.length, Number(retry));
  if (retry) {
    const charge = attempts[0].data;
    assert.deepEqual([charge.provider, charge.modelId, charge.usageKnown, charge.usage.totalTokens],
      ["local", "eyes", false, null]);
  }
  const answers = log.filter(row => row.message?.role === "assistant").map(row => row.message);
  assert.deepEqual(answers.map(m => [m.provider, m.model, m.usage.totalTokens]), [
    ["local", "eyes", 14402], ["local", "eyes", 7], ["local", "eyes", 7], ["text", "writer", 7],
  ]);
  console.log(JSON.stringify({ responses: raw.length, blocked: true, exactImageRestored: true,
    images: restored.images.length, reported: 14423, missing: attempts.length, returnedToDefault: true }));
} finally {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
