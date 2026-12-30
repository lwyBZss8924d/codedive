// Only the selected endpoint may receive a configured environment value.
// The synthetic key must never reach a control message or process argument.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const bin = Bun.argv[2];
assert(isAbsolute(bin) && process.platform === "linux");
process.umask(0o077);
const root = mkdtempSync("/tmp/codedive-model-");
const token = "fixture-" + crypto.randomUUID();
const unrelated = "dummy-" + crypto.randomUUID();
const env = { HOME: root, CODEDIVE_HOME: root, PI_OFFLINE: "1", PRETEND_KEY: token, UNUSED: unrelated,
  PATH: "/usr/bin:/bin" };
let posts = 0, right = false;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  posts++;
  right = req.headers.get("authorization") === "Bearer " + token && !(await req.text()).includes(token);
  return Response.json({ choices: [{ message: { content: "received" }, finish_reason: "stop" }] });
} });
function configure(url: string) {
  writeFileSync(join(root, "settings.json"), JSON.stringify({ defaultProvider: "demo", defaultModel: "mock" }));
  writeFileSync(join(root, "models.json"), JSON.stringify({ providers: {
    demo: { baseUrl: url, apiKey: "PRETEND_KEY" }, other: { baseUrl: url, apiKey: "UNUSED" },
  } }));
}
async function command(args: string[], ok = true) {
  const proc = Bun.spawn([bin, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12000 });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  assert(!proc.signalCode && ![token, unrelated].some(s => out.includes(s) || err.includes(s)));
  assert(ok ? code === 0 : code !== 0, "unexpected management result");
  return ok ? JSON.parse(out) : { err };
}
function checkProcess(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  assert(!readFileSync("/proc/" + pid + "/cmdline").includes(token));
  assert(!readFileSync("/proc/" + pid + "/environ").includes(unrelated));
}
async function ask(path: string) {
  const peer = createConnection({ path }).setEncoding("utf8");
  let wire = "", fault: unknown;
  peer.on("error", err => { fault = err; });
  peer.on("data", bytes => { wire += bytes; });
  try {
    peer.write('{"type":"prompt","text":"hello"}\n');
    const deadline = Date.now() + 4000;
    while (!wire.includes('"type":"done"') && !fault && Date.now() < deadline) await Bun.sleep(10);
    if (fault) throw fault;
    assert(!wire.includes(token) && wire.includes('"type":"done"') && wire.includes("received"));
  } finally { peer.destroy(); }
}
try {
  const url = server.url.origin + "/v1";
  configure(url);
  const primary = await command(["open", "--json"]);
  const door = await command(["list", "--json"]);
  checkProcess(door.pid);
  checkProcess(primary.pid);
  await ask(primary.socket);
  assert.equal(posts, 1);
  assert(right, "named profile was lost while starting the manager or worker");
  configure(server.url.origin + "/other");
  const refused = await command(["open", "--json"], false);
  assert(/credential|profile/.test(refused.err));
  assert.equal(posts, 1);
  configure(url);
  const second = await command(["open", "--json"]);
  await ask(second.socket);
  assert(right && posts === 2);
  console.log("PASS manager profile handoff, unrelated variable excluded, endpoint change refused and recovery");
} finally {
  try { await command(["shutdown", "--force"]); }
  finally { server.stop(true); rmSync(root, { recursive: true, force: true }); }
}
