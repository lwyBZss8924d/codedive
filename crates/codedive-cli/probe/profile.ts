// Only the selected endpoint may receive a configured environment value.
// The synthetic key must never reach a control message or process argument.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , bin, mode = "home", ...extra] = Bun.argv;
assert(bin && isAbsolute(bin) && process.platform === "linux" && !extra.length &&
  ["home", "state", "compat", "fallback", "local"].includes(mode));
process.umask(0o077);
const root = mkdtempSync("/tmp/cd-model-");
const state = join(root, ".codedive"), fallback = join(root, ".prime/agent"), other = join(root, "chosen");
const selected = mode === "fallback" ? fallback : mode === "compat" ? other : state;
for (const path of [state, fallback, other]) mkdirSync(path, { recursive: true, mode: 0o700 });
const token = "fixture-" + crypto.randomUUID();
const unrelated = "dummy-" + crypto.randomUUID();
const trust: Record<string, string> = {};
if (mode === "home" || mode === "compat") trust.SSL_CERT_FILE = join(root, "roots.pem");
if (mode === "state" || mode === "compat") trust.SSL_CERT_DIR = root;
const env = { HOME: root, PI_OFFLINE: "1", PRETEND_KEY: token, UNUSED: unrelated, ...trust,
  ...(mode === "home" ? { CODEDIVE_HOME: state } : {}),
  ...(mode === "state" ? { CODEDIVE_STATE_DIR: state } : {}),
  ...(["compat", "home", "state"].includes(mode) ? { PRIME_AGENT_CODING_AGENT_DIR: other } : {}),
  PATH: "/usr/bin:/bin" };
let posts = 0, right = false;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  posts++;
  const raw = await req.text();
  right = req.headers.get("authorization") === "Bearer " + token && !raw.includes(token) &&
    JSON.parse(raw).model === "mock" && !raw.includes(unrelated);
  return Response.json({ choices: [{ message: { content: "received" }, finish_reason: "stop" }] });
} });
function configure(url: string) {
  writeFileSync(join(selected, "settings.json"), JSON.stringify({ defaultProvider: "demo", defaultModel: "mock" }));
  writeFileSync(join(selected, "models.json"), JSON.stringify({ providers: {
    demo: { baseUrl: url, apiKey: "PRETEND_KEY" }, other: { baseUrl: url, apiKey: "UNUSED" },
  } }));
}
async function command(args: string[], ok = true) {
  const proc = Bun.spawn([bin, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12000 });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  assert(!proc.signalCode && ![token, unrelated].some(s => out.includes(s) || err.includes(s)));
  assert(ok ? code === 0 : code !== 0, mode + (err.includes("defaultModel")
    ? " manager lost defaultModel" : " unexpected management result"));
  return ok ? JSON.parse(out) : { err };
}
function checkProcess(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  assert(!readFileSync("/proc/" + pid + "/cmdline").includes(token));
  const vars = readFileSync("/proc/" + pid + "/environ", "utf8").split("\0");
  assert(!vars.some(pair => pair.includes(unrelated)));
  for (const [key, value] of Object.entries(trust)) assert(vars.includes(key + "=" + value), "lost " + key);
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
  // First prove that a normal foreground call resolves the model and key.
  const foreground = Bun.spawn([bin, "--no-session", "-p", "hello"], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12000,
  });
  const [exit, out, err] = await Promise.all([foreground.exited, new Response(foreground.stdout).text(),
    new Response(foreground.stderr).text()]);
  assert(exit === 0 && out === "received\n" && !err.includes(token) && !err.includes(unrelated));
  assert(posts === 1 && right);
  console.log("PASS", mode, "foreground profile and synthetic credential");
  posts = 0;
  right = false;
  const primary = await command(["open", "--json"]);
  assert(existsSync(join(state, "sessions", primary.activeSessionId + ".jsonl")));
  if (selected !== state) assert(!existsSync(join(selected, "sessions")));
  // Creating local tools settings after launch must not switch profiles.
  if (mode === "fallback") writeFileSync(join(state, "settings.json"), "{}");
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
  console.log("PASS", mode, "manager handoff, isolated state, unrelated variable excluded, endpoint change refused and recovery");
} finally {
  try { await command(["shutdown", "--force"]); }
  finally { server.stop(true); rmSync(root, { recursive: true, force: true }); }
}
