// A provider behind a private certificate, in print mode and in a chat through the manager.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createServer } from "node:tls";

const [, , binary, ...extra] = Bun.argv;
assert(process.platform === "linux" && binary && isAbsolute(binary) && !extra.length, "usage: bun https.ts /absolute/client");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-tls-")), cert = join(root, "cert.pem"), key = join(root, "key.pem");
const plain = { HOME: root, CODEDIVE_HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C",
  TERM: "xterm-256color" };
const trusting = { ...plain, NODE_EXTRA_CA_CERTS: cert };
const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
  "-days", "2", "-subj", "/CN=fixture", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
assert(made.success, made.stderr.toString());

const event = (content: string) => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
const requests: string[] = [];
let held = false, dropped = 0;
const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, socket => {
  let text = "";
  socket.on("error", () => {});
  socket.on("data", async piece => {
    text += piece;
    const end = text.indexOf("\r\n\r\n");
    if (end < 0 || text.length < end + 4 + Number(text.match(/Content-Length: (\d+)/)![1])) return;
    requests.push(text);
    socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + event("first "));
    if (text.includes("hold the line")) {
      socket.on("close", () => { dropped = performance.now(); });
      held = true;
      return;
    }
    await Bun.sleep(200);
    socket.end(event("second") + "data: [DONE]\n\n");
  });
});
server.on("tlsClientError", () => {});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as { port: number };

async function client(env: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn([binary!, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20000 });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}
const print = (env: Record<string, string>, host: string) => client(env, "--no-session", "--offline",
  "--base-url", `https://${host}:${port}/v1`, "--model", "unit", "-p", "probe");

async function wait(label: string, check: () => boolean, ms = 8000) {
  for (const end = performance.now() + ms; !check(); await Bun.sleep(5)) assert(performance.now() < end, label + " timed out");
}

let ui: ReturnType<typeof Bun.spawn> | undefined, terminal: Bun.Terminal | undefined;
try {
  const unknown = await print(plain, "127.0.0.1"), other = await print(trusting, "localhost");
  assert(unknown.code && !unknown.out && unknown.err.includes("certificate is not trusted"), unknown.err);
  assert(other.code && !other.out && other.err.includes("certificate is for a different host"), other.err);
  assert.deepEqual(requests, [], "a refused server received a request");
  assert.deepEqual(await print(trusting, "127.0.0.1"), { code: 0, out: "first second\n", err: "" });
  assert(requests[0]!.startsWith(`POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`));

  writeFileSync(join(root, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `https://127.0.0.1:${port}/v1`, api: "openai-completions", models: [{ id: "unit" }] } } }));
  writeFileSync(join(root, "settings.json"), '{"defaultProvider":"fixture","defaultModel":"unit"}');
  let screen = "";
  terminal = new Bun.Terminal({ cols: 100, rows: 30, data(_, bytes) { screen += Buffer.from(bytes).toString(); } });
  ui = Bun.spawn([binary], { cwd: root, env: trusting, terminal });
  await wait("prompt", () => screen.includes("ready>"));
  terminal.write("hello\r");
  await wait("answer through the manager", () => requests.length === 2 && screen.includes("second"));
  terminal.write("hold the line\r");
  await wait("held answer", () => held);
  await Bun.sleep(200);
  const pressed = performance.now();
  terminal.write("\x1b");
  await wait("cancelled connection", () => dropped > 0, 2000);
  console.log(JSON.stringify({ requests: requests.length, cancel_ms: Math.round(dropped - pressed) }));
} finally {
  ui?.kill();
  await ui?.exited;
  terminal?.close();
  await client(plain, "shutdown", "--force");
  server.close();
  rmSync(root, { recursive: true, force: true });
}
