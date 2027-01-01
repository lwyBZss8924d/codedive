// Linux CLI attachment admission with a credential-free loopback provider.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [binary, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && binary && isAbsolute(binary) && extra.length === 0,
  "usage on Linux: bun image-admission.ts /absolute/path/to/codedive");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64",
);
const maxBytes = 3_375_000;
const question = "Inspect the attachment.";
const reply = "Fixture received.";

function crc32(data: Uint8Array) {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    }
  }
  return (~value) >>> 0;
}

function paddedPng(length: number) {
  const chunk = Buffer.alloc(length - png.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("teSt", 4, "ascii");
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

function pixelBmp() {
  // One black 24-bit pixel with its row padded to four bytes.
  const image = Buffer.alloc(58);
  image.write("BM");
  image.writeUInt32LE(image.length, 2);
  image.writeUInt32LE(54, 10);
  image.writeUInt32LE(40, 14);
  image.writeInt32LE(1, 18);
  image.writeInt32LE(1, 22);
  image.writeUInt16LE(1, 26);
  image.writeUInt16LE(24, 28);
  image.writeUInt32LE(4, 34);
  return image;
}

type Block = { type: string; image_url?: { url: string } };
type Message = { role: string; content: string | Block[] };
type RequestBody = { model: string; messages: Message[] };

const scratch = realpathSync(mkdtempSync("/tmp/codedive-image-admission-"));
const project = join(scratch, "project");
const state = join(scratch, "agent");
const sessions = join(state, "sessions");
let requests = 0;
let last: RequestBody | undefined;
let fault: unknown;
let server: ReturnType<typeof Bun.serve> | undefined;
const expectedUrl = (image: Buffer) => "data:image/png;base64," + image.toString("base64");

function journals() {
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions).filter(name => name.endsWith(".jsonl")).sort().map(name => [
    name, readFileSync(join(sessions, name)),
  ]);
}

async function run(words: string[], flags: string[] = []) {
  const before = requests;
  last = undefined;
  const cli = Bun.spawn([binary, "-p", "--offline", ...flags, question, ...words], {
    cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000,
    env: { HOME: scratch, CODEDIVE_HOME: state, TMPDIR: scratch, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
  });
  const [code, stdout, stderr] = await Promise.all([
    cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text(),
  ]);
  assert.equal(cli.signalCode, null);
  if (fault) throw fault;
  return { code, stdout, stderr, posts: requests - before, body: last as RequestBody | undefined };
}

async function sent(words: string[], images: Buffer[], flags = ["--no-session"]) {
  const result = await run(words, flags);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, reply + "\n");
  assert.equal(result.posts, 1);
  assert.equal(result.body?.model, images.length > 0 ? "eyes" : "writer");
  const message = result.body?.messages.at(-1);
  assert.equal(message?.role, "user");
  if (images.length > 0) {
    assert(Array.isArray(message?.content));
    const urls = message.content.filter(block => block.type === "image_url").map(block => block.image_url?.url);
    assert.equal(urls.length, images.length);
    for (const [index, image] of images.entries()) {
      assert(urls[index] === expectedUrl(image), "provider received different image bytes");
    }
  }
  return message?.content;
}

async function refused(name: string, words: string[], flags: string[] = []) {
  const before = journals();
  const result = await run(words, flags);
  assert.equal(result.posts, 0, name + " reached the provider");
  assert.deepEqual(journals(), before, name + " changed saved sessions");
  assert.notEqual(result.code, 0, name + " exited successfully");
  assert.equal(result.stdout, "");
  assert(result.stderr.trim().length > 0, name + " has no diagnostic");
}

try {
  mkdirSync(project, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 15, maxRequestBodySize: 24 * 1024 * 1024,
    async fetch(request) {
      requests++;
      try {
        assert.equal(request.method, "POST");
        assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
        assert.equal(request.headers.get("authorization"), null);
        last = await request.json() as RequestBody;
        return Response.json({
          choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        });
      } catch (error) {
        fault = error;
        return new Response("fixture rejected request", { status: 400 });
      }
    },
  });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    defaultProvider: "loopback", defaultModel: "writer", imageModel: "loopback/eyes",
    compaction: { enabled: false },
  }), { mode: 0o600 });
  writeFileSync(join(state, "models.json"), JSON.stringify({
    providers: {
      loopback: {
        api: "openai-completions", baseUrl: "http://127.0.0.1:" + server.port + "/v1",
        models: [{ id: "writer", input: ["text"] }, { id: "eyes", input: ["text", "image"] }],
      },
    },
  }), { mode: 0o600 });

  const file = (name: string, content: string | Uint8Array) => {
    writeFileSync(join(project, name), content, { mode: 0o600 });
    return "@" + name;
  };
  const good = file("fixture.png", png);
  const extensionless = file("fixture", png);
  const atLimit = paddedPng(maxBytes);
  const limit = file("limit.png", atLimit);
  const overLimit = file("over.png", paddedPng(maxBytes + 1));
  const badCrc = Buffer.from(png);
  badCrc[32] ^= 1;
  const zeroWidth = Buffer.from(png);
  zeroWidth.writeUInt32BE(0, 16);
  zeroWidth.writeUInt32BE(crc32(zeroWidth.subarray(12, 29)), 29);
  const truncated = file("truncated.png", png.subarray(0, 40));
  const many = Array.from({ length: 17 }, (_, index) => file("small-" + index + ".png", png));
  const text = "Ordinary text, including café.";
  const note = file("note.txt", text);
  const bad: [string, string[]][] = [
    ["truncated PNG", [truncated]],
    ["PNG signature alone", [file("signature.png", png.subarray(0, 8))]],
    ["incorrect IHDR checksum", [file("bad-crc.png", badCrc)]],
    ["zero PNG width with an intact checksum", [file("zero-width.png", zeroWidth)]],
    ["size limit plus one byte", [overLimit]],
    ["mixed valid and truncated PNG", [good, truncated]],
    ["aggregate encoded limit exceeded", [limit, limit, limit, limit, good]],
    ["BMP with a text suffix", [file("bitmap.txt", pixelBmp())]],
    ["unsupported BMP", [file("unsupported.bmp", pixelBmp())]],
    ["empty PNG", [file("empty.png", "")]],
    ["seventeen PNGs", many],
  ];
  // Run both refusals before the first journal and refusals during resume.
  const failures: string[] = [];
  const check = async (label: string, words: string[], flags: string[]) => {
    try { await refused(label, words, flags); }
    catch (error) { failures.push(String(error)); }
  };
  await sent([good], [png]);
  await sent([extensionless], [png]);
  await sent([limit], [atLimit]);
  await sent(Array<string>(4).fill(limit), Array<Buffer>(4).fill(atLimit));
  await sent(many.slice(0, 16), Array<Buffer>(16).fill(png));
  const plain = await sent([note], []);
  assert(typeof plain === "string" && plain.includes(text) && plain.includes(question));
  assert.equal(journals().length, 0);
  for (const [name, words] of bad) await check("fresh " + name, words, []);
  assert.equal(failures.length, 0, failures.join("\n"));
  assert.equal(journals().length, 0);
  await sent([note], [], []);
  assert.equal(journals().length, 1);
  for (const [name, words] of bad) await check("resume " + name, words, ["--continue"]);
  assert.equal(failures.length, 0, failures.join("\n"));
  assert.equal(requests, 7);
  console.log(JSON.stringify({ accepted: 7, refused: 2 * bad.length, posts: requests, journalUnchangedOnRefusal: true }));
} finally {
  server?.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}
