// A provider behind a private certificate and behind a proxy, in print mode and in a chat through the manager.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { connect, createServer as createProxy } from "node:net";
import { createServer } from "node:tls";

const [, , binary, ...extra] = Bun.argv;
assert(process.platform === "linux" && binary && isAbsolute(binary) && !extra.length, "usage: bun https.ts /absolute/client");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-tls-")), cert = join(root, "cert.pem"), key = join(root, "key.pem");
const plain = { HOME: root, CODEDIVE_HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C",
  TERM: "xterm-256color" };
const trusting = { ...plain, NODE_EXTRA_CA_CERTS: cert };
const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
  "-days", "2", "-subj", "/CN=fixture", "-addext", "subjectAltName=IP:127.0.0.1,DNS:provider.example", "-keyout", key, "-out", cert]);
assert(made.success, made.stderr.toString());

const event = (content: string) => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
const requests: string[] = [];
let held = false, dropped = 0, stall = "";
const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, socket => {
  let text = "";
  socket.on("error", () => {});
  socket.on("data", async piece => {
    text += piece;
    const end = text.indexOf("\r\n\r\n");
    if (end < 0 || text.length < end + 4 + Number(text.match(/Content-Length: (\d+)/)![1])) return;
    requests.push(text);
    socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + event("first "));
    if (stall) {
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

// Only the proxy knows where provider.example is.
const seen: string[] = [];
let refusal = "";
const proxy = createProxy(socket => {
  let text = "";
  socket.on("error", () => {});
  const read = (piece: Buffer) => {
    text += piece.toString("latin1");
    if (!text.includes("\r\n\r\n")) return;
    socket.off("data", read);
    seen.push(text);
    if (refusal) return socket.end(refusal + "\r\n\r\n");
    if (stall === "proxy" || stall === "encryption") {
      socket.on("close", () => { dropped = performance.now(); });
      if (stall === "proxy") { held = true; return; }
      socket.on("data", () => { held = true; });
      return socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    }
    if (!text.startsWith("CONNECT ")) {
      return socket.end("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + event("clear") + "data: [DONE]\n\n");
    }
    const target = connect(port, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection established\r\n\r\n"); socket.pipe(target).pipe(socket); });
    target.on("error", () => socket.destroy());
  };
  socket.on("data", read);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const proxyPort = (proxy.address() as { port: number }).port, relay = `http://fixture:pass%20word@127.0.0.1:${proxyPort}`;
const login = "Proxy-Authorization: Basic " + btoa("fixture:pass word") + "\r\n";
const names = (text: string) => /pass(%20| )word|fixture/.test(text) || text.includes(String(proxyPort));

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

  // A tunnel through the proxy. The provider does not see the login of the proxy.
  // PI_OFFLINE stops requests at startup, as in Prime. Only --offline keeps the program on this machine.
  const far = `https://provider.example:${port}/v1`, proxied = { ...trusting, HTTPS_PROXY: relay };
  const ask = (env: Record<string, string>, base: string, ...more: string[]) => client(env, "--no-session", ...more,
    "--base-url", base, "--model", "unit", "-p", "probe");
  assert.deepEqual(await ask({ ...proxied, PI_OFFLINE: "1" }, far), { code: 0, out: "first second\n", err: "" });
  assert.deepEqual(seen.splice(0), [`CONNECT provider.example:${port} HTTP/1.1\r\nHost: provider.example:${port}\r\n${login}\r\n`]);
  assert(requests[1]!.startsWith(`POST /v1/chat/completions HTTP/1.1\r\nHost: provider.example:${port}\r\n`));
  assert(!requests[1]!.includes("Proxy-Authorization"));
  const forged = await ask({ ...plain, HTTPS_PROXY: relay }, far);
  assert(forged.code && forged.err.includes("certificate is not trusted"), forged.err);
  refusal = "HTTP/1.1 407 Login required";
  const closed = await ask(proxied, far);
  assert(closed.code && closed.err.includes("HTTP 407") && !names(closed.err), closed.err);
  refusal = "HTTP/1.1 407 Login required\r\n\r\nCache of 127.0.0.1:" + proxyPort;
  const page = await ask({ ...plain, HTTP_PROXY: relay }, "http://provider.example:81/v1");
  assert(page.code && page.err.includes("HTTP 407") && !names(page.err), page.err);
  refusal = "";
  assert.equal(seen.splice(0).length, 3);
  // Without encryption the proxy reads the request and needs the address of the server.
  const clear = await ask({ ...plain, ALL_PROXY: relay }, "http://provider.example:81/v1");
  assert.deepEqual(clear, { code: 0, out: "clear\n", err: "" });
  assert(seen.splice(0)[0]!.startsWith("POST http://provider.example:81/v1/chat/completions HTTP/1.1\r\n" + login));
  // None of these may reach the proxy, and the last two must not connect directly either.
  const offline = await ask(proxied, far, "--offline");
  assert(offline.code && offline.err.includes("offline mode"), offline.err);
  const near = `https://0.0.0.0:${port}/v1`, direct = await ask({ ...proxied, NO_PROXY: "other.example, 0.0.0.0/8" }, near);
  assert(direct.code && direct.err.includes("certificate is for a different host"), direct.err);
  assert.equal((await ask(proxied, `https://127.0.0.1:${port}/v1`)).out, "first second\n");
  const socks = await ask({ ...trusting, HTTPS_PROXY: relay.replace("http", "socks5") }, near);
  assert(socks.code && socks.err.includes("http://HOST:PORT") && !names(socks.err), socks.err);
  // A value that is not valid text. Only a shell can set one.
  const broken = Bun.spawnSync(["sh", "-c", 'HTTPS_PROXY=$(printf "http://p\\344") exec "$0" --no-session --base-url "$1" --model unit -p probe', binary, near],
    { cwd: root, env: trusting, timeout: 20000 });
  assert(broken.exitCode && broken.stderr.toString().includes("http://HOST:PORT"), broken.stderr.toString());
  assert.deepEqual(seen, []);
  assert.equal(requests.splice(1).length, 2);

  writeFileSync(join(root, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: far, api: "openai-completions", models: [{ id: "unit" }] } } }));
  writeFileSync(join(root, "settings.json"), '{"defaultProvider":"fixture","defaultModel":"unit"}');
  let screen = "";
  terminal = new Bun.Terminal({ cols: 100, rows: 30, data(_, bytes) { screen += Buffer.from(bytes).toString(); } });
  ui = Bun.spawn([binary], { cwd: root, env: proxied, terminal });
  await wait("prompt", () => screen.includes("ready>"));
  terminal.write("hello\r");
  await wait("answer through the manager and the proxy", () => requests.length === 2 && screen.includes("second"));
  assert.equal(seen.length, 1);
  // Esc ends a request at once, whatever it waits for. A stop before the encryption sends nothing.
  const times = [];
  for (stall of ["proxy", "encryption", "answer"]) {
    held = false;
    dropped = 0;
    terminal.write("wait\r");
    await wait("request that waits for the " + stall, () => held);
    await Bun.sleep(200);
    assert.equal(requests.length, stall === "answer" ? 3 : 2);
    const pressed = performance.now();
    terminal.write("\x1b");
    await wait("end of the wait for the " + stall, () => dropped > 0, 2000);
    times.push(Math.round(dropped - pressed));
  }
  stall = screen = "";
  terminal.write("hello again\r");
  await wait("answer after the stops", () => requests.length === 4 && screen.includes("second"));
  assert.equal(seen.length, 5);
  console.log(JSON.stringify({ requests: requests.length, cancel_ms: times }));
} finally {
  ui?.kill();
  await ui?.exited;
  terminal?.close();
  await client(plain, "shutdown", "--force");
  server.close();
  proxy.close();
  rmSync(root, { recursive: true, force: true });
}
