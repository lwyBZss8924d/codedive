// Linux CLI regression for effective image capabilities. Run with --network none.
// bun override.ts /absolute/path/to/codedive
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const [path, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && path && isAbsolute(path) && extra.length === 0,
  "usage on Linux: bun override.ts /absolute/path/to/codedive");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "run in a loopback-only namespace");
process.umask(0o077);

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const pngUrl = "data:image/png;base64," + png;
const attachment = "@pixel.png";
const originalPrompt = "Inspect this fixture pixel.";
const answer = "Fixture response.";
const binary = realpathSync(path);
const root = realpathSync(mkdtempSync("/tmp/cd-override-"));
const cwd = join(root, "project");
const text = ["text"], vision = ["text", "image"];

type Block = { type: string; text?: string; image_url?: { url: string } };
type Message = { role: string; content: string | Block[] };
type Body = { model: string; max_completion_tokens: number; messages: Message[] };
type Model = { id: string; input: string[]; maxTokens: number; supportsImages?: boolean; inputModalities?: string[] };
type Overrides = Record<string, { input: unknown; maxTokens: number; supportsImages?: boolean; inputModalities?: string[] }>;

const posts: Body[] = [], faults: string[] = [], passed: string[] = [], failures: string[] = [];
let attempts = 0;
let server: ReturnType<typeof Bun.serve> | undefined;

function makeState(label: string, fallback = false) {
  const state = join(root, label);
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    defaultProvider: "openai", defaultModel: "deep", imageModel: fallback ? "openai/vision" : undefined,
    compaction: { enabled: false },
  }));
  return state;
}

function configure(state: string, models: Model[], modelOverrides: Overrides = {}) {
  assert(server);
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { openai: {
    api: "openai-completions", baseUrl: server.url.origin + "/v1", models, modelOverrides,
  } } }));
}

function journals(state: string) {
  const dir = join(state, "sessions");
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".jsonl")).sort()
    .map(name => ({ name, bytes: readFileSync(join(dir, name)) })) : [];
}

async function run(state: string, prompt: string, image: boolean, flags: string[] = []) {
  const first = posts.length, sent = attempts, faulty = faults.length;
  const cli = Bun.spawn([binary, "--offline", "-p", ...flags, prompt, ...(image ? [attachment] : [])], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12_000,
    env: { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" },
  });
  const [code, stdout, stderr] = await Promise.all([
    cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text(),
  ]);
  assert(!cli.signalCode, "the fixture CLI must exit normally");
  assert.deepEqual(faults.slice(faulty), [], "unexpected mock provider request");
  return { code, stdout, stderr, attempts: attempts - sent, bodies: posts.slice(first) };
}

async function denied(state: string, flags: string[] = []) {
  const before = journals(state);
  const result = await run(state, "A new attachment must be refused.", true, flags);
  assert.notEqual(result.code, 0, "image request was accepted");
  assert.equal(result.stdout, "");
  assert(result.stderr.trim(), "refusal needs a diagnostic");
  assert.equal(result.attempts, 0, "refusal must precede any POST");
  assert.deepEqual(journals(state), before, "refusal changed the saved history");
}

function urls(messages: Message[]) {
  return messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === "image_url").map(block => block.image_url?.url);
}

function messageText(message: Message) {
  return typeof message.content === "string" ? message.content : message.content.map(block => block.text ?? "").join("\n");
}

async function accepted(state: string, prompt: string, attached: boolean, model: string, limit: number,
  expectedImage: boolean, flags: string[] = ["--no-session"]) {
  const result = await run(state, prompt, attached, flags);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, answer + "\n");
  assert.deepEqual([result.attempts, result.bodies.length], [1, 1]);
  const [body] = result.bodies;
  assert.deepEqual([body.model, body.max_completion_tokens], [model, limit], "wrong effective model or token limit");
  assert.deepEqual(urls(body.messages), expectedImage ? [pngUrl] : [], "request contains unexpected image bytes");
  const last = body.messages.at(-1);
  assert(last?.role === "user" && messageText(last).includes(prompt));
  if (!attached) assert.equal(last.content, prompt);
  return body;
}

async function check(label: string, runCase: () => Promise<void>) {
  try { await runCase(); passed.push(label); }
  catch (error) { failures.push(label + " — " + String(error)); }
}

const active = (input: string[] = vision, maxTokens = 900): Model => ({ id: "deep", input, maxTokens });
const destination = (input: string[] = vision): Model => ({ id: "vision", input, maxTokens: 800 });
const plainPrompt = "This request uses plain text only.";

try {
  mkdirSync(cwd, { mode: 0o700 });
  writeFileSync(join(cwd, "pixel.png"), Buffer.from(png, "base64"));
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 15, maxRequestBodySize: 256 * 1024,
    async fetch(request) {
      attempts++;
      try {
        assert.equal(request.method, "POST");
        assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
        assert.equal(request.headers.get("authorization"), null);
        posts.push(await request.json() as Body);
        return Response.json({ choices: [
          { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
        ] });
      } catch {
        faults.push("invalid fixture request");
        return new Response("invalid fixture request", { status: 400 });
      }
    },
  });

  await check("active model downgraded", async () => {
    const state = makeState("downgrade");
    configure(state, [active()], { deep: { input: text, maxTokens: 70 } });
    await denied(state);
    assert.deepEqual(journals(state), []);
    await accepted(state, plainPrompt, false, "deep", 70, false);
  });
  await check("fallback downgraded", async () => {
    const state = makeState("fallback-down", true);
    configure(state, [active(text), destination()], { vision: { input: text, maxTokens: 71 } });
    await denied(state);
    assert.deepEqual(journals(state), []);
  });
  await check("active model upgraded", async () => {
    const state = makeState("upgrade");
    configure(state, [active(text)], { deep: { input: vision, maxTokens: 72 } });
    await accepted(state, originalPrompt, true, "deep", 72, true);
    assert.deepEqual(journals(state), []);
  });
  await check("only a fresh fallback validates the recipient", async () => {
    const state = makeState("unused");
    writeFileSync(join(state, "settings.json"), JSON.stringify({
      defaultProvider: "openai", defaultModel: "deep", imageModel: false,
    }));
    configure(state, [active(text)], { deep: { input: vision, maxTokens: 75 } });
    await accepted(state, plainPrompt, false, "deep", 75, false);
    configure(state, [active(text)]);
    await denied(state);
    assert.deepEqual(journals(state), []);
  });
  await check("fallback upgraded", async () => {
    const state = makeState("fallback-up", true);
    configure(state, [active(text), destination(text)], { vision: { input: vision, maxTokens: 76 } });
    await accepted(state, originalPrompt, true, "vision", 76, true);
    assert.deepEqual(journals(state), []);
  });
  await check("malformed override cannot grant or redirect images", async () => {
    const state = makeState("malformed", true);
    configure(state, [active(), destination()], { deep: { input: "image", maxTokens: 73 } });
    await denied(state);
    assert.deepEqual(journals(state), []);
  });
  await check("malformed metadata preserves text dispatch", async () => {
    const state = makeState("malformed-text", true);
    configure(state, [active(), destination()], { deep: { input: "image", maxTokens: 73 } });
    await accepted(state, plainPrompt, false, "deep", 73, false);
  });
  await check("conflicting effective aliases cannot redirect images", async () => {
    const state = makeState("alias-conflict", true);
    configure(state, [active(), destination()], {
      deep: { input: text, supportsImages: true, maxTokens: 77 },
    });
    await denied(state);
    assert.deepEqual(journals(state), []);
  });

  await check("durable image replay follows the current override", async () => {
    const state = makeState("saved");
    const listed = [active(vision, 500)];
    configure(state, listed);
    await accepted(state, originalPrompt, true, "deep", 500, true, []);
    const [original, ...others] = journals(state);
    assert(original && others.length === 0 && original.bytes.includes(png), "original image was not saved");
    const unchangedPrefix = () => {
      const [saved, ...extra] = journals(state);
      assert(saved && extra.length === 0 && saved.name === original.name, "resume changed journal identity");
      assert(saved.bytes.subarray(0, original.bytes.length).equals(original.bytes), "resume changed the original journal");
      assert.equal(saved.bytes.toString("utf8").split(png).length, 2, "original image must remain stored exactly once");
    };

    configure(state, listed, { deep: { input: text, maxTokens: 74 } });
    await denied(state, ["--continue"]);
    const followUp = "Continue using text during the image restriction.";
    const restricted = await accepted(state, followUp, false, "deep", 74, false, ["--continue"]);
    const oldText = restricted.messages.slice(0, -1).map(messageText).join("\n");
    assert(oldText.includes(originalPrompt) && oldText.includes(answer), "restriction lost saved text");
    assert.match(oldText, /image omitted/i, "saved image must be replaced by an omission notice");
    assert(!JSON.stringify(restricted.messages).includes(png), "restricted request leaked saved image bytes");
    unchangedPrefix();

    configure(state, listed, { deep: { input: vision, maxTokens: 75 } });
    const restored = await accepted(state, "Images can be replayed again.", false, "deep", 75, true, ["--continue"]);
    assert(restored.messages.some(message => message.role === "user" && messageText(message).includes(followUp)),
      "restoring image input lost the restricted turn");
    unchangedPrefix();
  });

  assert.deepEqual(failures, [], failures.join("\n"));
  assert.equal(attempts, 8);
  console.log(JSON.stringify({ passed, posts: attempts, exactImageBytes: true, journalPreserved: true }));
} finally {
  await server?.stop(true);
  rmSync(root, { recursive: true, force: true });
}
