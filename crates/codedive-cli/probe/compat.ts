// Offline checks of foreground prompt input and provider configuration.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const bin = Bun.argv[2];
assert(bin && isAbsolute(bin));
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-io-"));
const project = join(root, "project");
mkdirSync(project, { mode: 0o700 });
const token = "synthetic-" + crypto.randomUUID();
const alias = "FIXTURE_REMOTE_KEY";
const results: Record<string, boolean> = {};
let headers = "", answer = "", seen = "", auth = "", count = 0;
let fault: unknown;
const server = createServer(socket => {
  let bytes = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", data => {
    try {
      bytes = Buffer.concat([bytes, data]);
      const at = bytes.indexOf("\r\n\r\n");
      if (at < 0) return;
      const head = bytes.subarray(0, at).toString();
      const size = Number(head.match(/\r\nContent-Length:\s*(\d+)/i)?.[1]);
      if (bytes.length < at + 4 + size) return;
      assert.equal(bytes.length, at + 4 + size);
      count++;
      auth = head.match(/\r\nAuthorization: Bearer ([^\r\n]+)/i)?.[1] ?? "";
      const raw = bytes.subarray(at + 4).toString();
      assert(!raw.includes(token));
      seen = JSON.parse(raw).messages.at(-1).content;
      const response = JSON.stringify({ choices: [{ message: { content: answer }, finish_reason: "stop" }] });
      socket.end("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" + headers +
        "Content-Length: " + Buffer.byteLength(response) + "\r\n\r\n" + response);
    } catch (e) { fault = e; socket.destroy(); }
  });
});

type Case = { name: string; key?: string; input?: Uint8Array; raw?: string; open?: boolean;
  prompt?: string; expected?: string; extra?: string[]; stream?: boolean; zero?: boolean };
try {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  writeFileSync(join(project, "real.txt"), "attachment text");
  symlinkSync("real.txt", join(project, "link.txt"));
  symlinkSync("loop", join(project, "loop"));
  async function run(item: Case) {
    const home = join(root, item.name);
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "settings.json"), '{"defaultProvider":"local","defaultModel":"fake"}');
    writeFileSync(join(home, "models.json"), JSON.stringify({ providers: { local: {
      api: "openai-completions", baseUrl: "http://127.0.0.1:" + addr!.port + "/v1", apiKey: item.key ?? "" } } }));
    const env: Record<string, string> = { HOME: root, CODEDIVE_HOME: home, PATH: "/usr/bin:/bin",
      TMPDIR: root, PI_OFFLINE: "1", [alias]: token };
    if (item.zero) env.PI_STDIN_TIMEOUT_MS = "0";
    env.CODEDIVE_STATE_DIR = item.name === "alias" ? home : join(root, "unused");
    if (item.name === "alias") delete env.CODEDIVE_HOME;
    const start = performance.now();
    seen = ""; auth = ""; count = 0;
    answer = item.expected ?? "reply";
    headers = item.raw ?? "";
    const child = Bun.spawn([bin, "--no-session", "-p", item.prompt ?? "help", ...(item.extra ?? [])], { cwd: project, env,
      stdin: item.open ? "pipe" : item.input ?? "ignore", stdout: "pipe", stderr: "pipe", timeout: 2400 });
    let code: number, out: string, err: string;
    try {
      if (item.stream) {
        for (const bit of [" a", "b", "c", "d "]) {
          child.stdin.write(bit);
          await child.stdin.flush();
          await Bun.sleep(95);
        }
      }
      [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    } finally {
      if (item.open) { try { await child.stdin.end(); } catch {} }
      if (child.exitCode === null && !child.signalCode) { child.kill("SIGKILL"); await child.exited; }
    }
    if (fault) throw fault;
    assert(!out.includes(token) && !err.includes(token), "synthetic credential exposed");
    let ok = !child.signalCode && code === 0 && count === 1 && out === answer + "\n";
    if (item.open) ok &&= item.zero ? !/stdin/i.test(err) : /stdin/i.test(err);
    if (item.stream) ok &&= seen === "abcd\n\nhelp";
    if (item.zero) ok &&= seen === "help";
    if (item.name === "lossy") ok &&= seen === "a�b\n\nhelp";
    if (item.name === "trim") ok &&= seen === "clean\n\nhelp";
    if (item.name === "configuration") ok &&= auth === token;
    if (item.name === "link") ok &&= seen.includes('name="' + join(project, "link.txt") + '"') && seen.includes("attachment text");
    if (item.name === "loop") ok = code !== 0 && !child.signalCode && count === 0 && !out;
    results[item.name] = !!ok;
    console.log(item.name, !!ok, "requests", count, "exit", code, "ms", Math.round(performance.now() - start));
  }

  for (const item of [
    { name: "idle", open: true }, { name: "producer", open: true, stream: true },
    { name: "skip", zero: true, input: Buffer.from("ignored") },
    { name: "trim", input: Buffer.from("  clean \n") },
    { name: "lossy", input: Buffer.from([32, 97, 255, 98, 10]) },
    { name: "configuration", key: alias },
    { name: "alias" },
    { name: "dummy_reply", key: "test", expected: "Run the test suite with cargo test." },
    { name: "dummy_prompt", key: "test", prompt: "please test it" },
    { name: "link", extra: ["@link.txt"] }, { name: "loop", extra: ["@loop"] },
    { name: "upgrade", raw: "Connection: Upgrade\r\nUpgrade: h2c\r\n" },
  ]) await run(item);
  const failed = Object.keys(results).filter(k => !results[k]);
  assert.deepEqual(failed, [], "foreground compatibility failures");
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
