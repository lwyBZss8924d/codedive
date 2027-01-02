// Two independent foreground commands, a held provider request and a manager.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , binary] = Bun.argv;
assert(isAbsolute(binary) && process.platform === "linux");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-concurrent-")), state = join(root, "state");
mkdirSync(state, { mode: 0o700 });
const socket = join(root, "foreground.sock"), project = join(root, "project");
mkdirSync(project, { mode: 0o700 });
const env = { HOME: root, CODEDIVE_HOME: state, PI_OFFLINE: "1", LC_ALL: "C", PATH: "/usr/bin:/bin" };
const children = new Set<ReturnType<typeof start>>();
const calls: string[] = [];
const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
let fault: unknown;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 40, async fetch(req) {
  try {
    const content = (await req.json()).messages.at(-1).content;
    assert.equal(typeof content, "string");
    calls.push(content);
    if (content === "hold") { started.resolve(); await resume.promise; }
    return Response.json({ choices: [{ message: { content: "answer " + content }, finish_reason: "stop" }] });
  } catch (e) { fault = e; return new Response("failed", { status: 400 }); }
} });

function start(...args: string[]) {
  const process = Bun.spawn([binary, ...args], { env, cwd: project, stdin: "ignore",
    stdout: "pipe", stderr: "pipe", timeout: 25000 });
  children.add(process);
  void process.exited.then(() => children.delete(process));
  return process;
}

async function wait<T>(task: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error("process timeout")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function result(process: ReturnType<typeof start>, pass = true) {
  const [code, out, err] = await wait(Promise.all([process.exited,
    new Response(process.stdout).text(), new Response(process.stderr).text()]), 5000);
  if (fault) throw fault;
  assert(!process.signalCode && (pass ? code === 0 : code !== 0), "unexpected exit " + code + " " + err);
  return pass ? out : err;
}

const control = async (...args: string[]) => JSON.parse(await result(start("--daemon-socket", socket, ...args)));
try {
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "unit" }));
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: {
    local: { api: "openai-completions", baseUrl: server.url.origin + "/v1" },
  } }));
  const held = start("-p", "hold");
  await wait(started.promise, 6000);
  const logs = join(state, "sessions");
  const files = readdirSync(logs);
  assert.equal(files.length, 1);
  const first = JSON.parse(readFileSync(join(logs, files[0]), "utf8").split("\n")[0]);
  const door = start("--mode", "daemon", "--daemon-socket", socket);
  const end = Date.now() + 3000;
  while (!existsSync(socket) && Date.now() < end) await Bun.sleep(5);
  assert(existsSync(socket));
  assert.equal((await control("list", "--json")).pid, door.pid);
  const conflict = await result(start("--socket", socket, "open", "--resume", first.id), false);
  assert(conflict.includes("pid " + held.pid), "refusal must identify the active print writer");
  const room = await control("open", "--json");
  assert(room.activeSessionId && room.pid > 1);
  const again = await control("open", "--resume", room.activeSessionId, "--json");
  assert.equal(again.pid, room.pid);
  assert.equal(again.socket, room.socket);
  assert.equal((await control("list", "--json")).sessions.length, 1);
  const blocked = await result(start("-p", "busy", "--resume", room.activeSessionId), false);
  assert(blocked.includes("pid " + room.pid));
  assert.equal(await result(start("-p", "other")), "answer other\n");
  assert.equal(held.exitCode, null);
  assert.deepEqual(calls, ["hold", "other"]);
  resume.resolve();
  assert.equal(await result(held), "answer hold\n");
  assert.equal((await control("stop", room.activeSessionId)).stopped, room.activeSessionId);
  assert.equal((await control("shutdown", "--force")).shutdown, true);
  assert.equal(await wait(door.exited, 4000), 0);
  assert.equal(readdirSync(logs).length, 3);
  // The manager does not wait until the workers it stopped have put their leases away.
  const leases = () => readdirSync(join(state, "session-leases")), gone = Date.now() + 3000;
  while (leases().length && Date.now() < gone) await Bun.sleep(5);
  assert.deepEqual(leases(), []);
  console.log("PASS simultaneous print and daemon, both writer conflict directions, resume and clean shutdown");
} finally {
  resume.resolve();
  if (existsSync(socket)) {
    try { await control("shutdown", "--force"); } catch { /* preserve the first failure */ }
  }
  for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  await Promise.all([...children].map(child => child.exited));
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
