// Saved image history must follow the effective model across live switches.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

const [, , binary] = Bun.argv;
assert(process.platform === "linux" && isAbsolute(binary));
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const root = realpathSync(mkdtempSync("/tmp/codedive-switch-"));
const state = join(root, "state");
const env = { HOME: root, TMPDIR: root, CODEDIVE_HOME: state, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" };
const posts: [string, boolean][] = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const body = await req.json() as {model: string; messages: object[]};
    posts.push([body.model, JSON.stringify(body.messages).includes(png)]);
    return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  },
});
type Frame = { type: string; command?: string; saved?: boolean; error?: unknown; message?: string };
async function switches(id: string) {
  const worker = Bun.spawn([binary, "session", "serve", "--offline", "--resume", id],
    { env, cwd: root, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 60000 });
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    const reader = worker.stdout.getReader();
    let line = "";
    while (!line.includes("\n")) {
      const next = await reader.read();
      assert(!next.done && line.length < 4096);
      line += Buffer.from(next.value).toString();
    }
    reader.releaseLock();
    const info = JSON.parse(line.split("\n")[0]);
    assert.equal(info.pid, worker.pid);
    assert.equal(info.id, id);
    assert.equal(realpathSync(dirname(info.socket)), state);
    const peer = socket = createConnection({ path: info.socket });
    const frames: Frame[] = [];
    let buf = "";
    peer.setEncoding("utf8");
    peer.on("data", (chunk: string) => {
      const lines = (buf + chunk).split("\n");
      buf = lines.pop()!;
      for (const line of lines) frames.push(JSON.parse(line));
    });
    const ask = async (type: string, command?: object) => {
      const from = frames.length;
      if (command) peer.write(JSON.stringify(command) + "\n");
      for (let end = performance.now() + 10000; performance.now() < end; await Bun.sleep(10)) {
        const frame = frames.slice(from).find(f => f.type === type || f.type === "error");
        if (!frame) continue;
        assert.equal(frame.type, type, frame.message);
        return frame;
      }
      throw Error("missing " + type);
    };
    await ask("snapshot");
    for (const [argument, model, hasImage] of [
      ["/select loopback/eyes", "eyes", true],
      ["/select loopback/writer", "writer", false],
      ["/model next", "eyes", true],
    ] as const) {
      const reply = await ask("info", { type: "info", command: "preference", argument });
      assert.equal(reply.command, "preference");
      const done = await ask("done", { type: "prompt", text: "Recall the saved attachment." });
      assert.equal(done.saved, true);
      assert.equal(done.error, null);
      assert.deepEqual(posts.at(-1), [model, hasImage]);
    }
    peer.write('{"type":"shutdown"}\n');
    assert.equal(await worker.exited, 0);
  } finally {
    socket?.destroy();
    if (worker.exitCode === null) worker.kill("SIGKILL");
    await worker.exited;
  }
}
try {
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    defaultProvider: "loopback", defaultModel: "writer", imageModel: "loopback/eyes", compaction: { enabled: false },
  }));
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { loopback: {
    baseUrl: server.url.origin + "/v1", api: "openai-completions",
    models: [{ id: "writer", input: ["text"] }, { id: "eyes", supportsImages: true }],
  } } }));
  writeFileSync(join(root, "pixel.png"), Buffer.from(png, "base64"));
  const first = Bun.spawn([binary, "--offline", "-p", "Inspect the attachment.", "@pixel.png"],
    { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "inherit", timeout: 30000 });
  assert.equal(await first.exited, 0);
  assert.deepEqual(posts, [["eyes", true]]);
  const dir = join(state, "sessions");
  const [file] = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
  const original = readFileSync(join(dir, file), "utf8");
  assert(original.includes(png));
  await switches(JSON.parse(original.split("\n")[0]).id);
  assert.equal(posts.length, 4);
  assert(readFileSync(join(dir, file), "utf8").startsWith(original));
  console.log(JSON.stringify({ posts, prefixIntact: true }));
} finally {
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
