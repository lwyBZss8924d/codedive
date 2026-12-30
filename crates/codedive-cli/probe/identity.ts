// Run directly under a reaping init, with private procfs and loopback only.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { basename, isAbsolute, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";

const [binary, ...extra] = Bun.argv.slice(2);
assert(binary && isAbsolute(binary) && !extra.length && process.platform === "linux" && process.ppid === 1);
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-id-"));
const state = join(root, "state"), folder = join(state, "sessions"), path = join(state, "door.sock");
for (const d of [state, folder]) mkdirSync(d, { mode: 0o700 });
const env = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", PI_OFFLINE: "1" };
const spawn = (...args: string[]) => Bun.spawn([binary, "--socket", path, ...args],
  { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
const records = new Map<string, string>();
function save(name: string, id: string) {
  const file = join(folder, name + ".jsonl");
  const contents = [
    { type: "session", version: 3, id, cwd: root, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "message", id: "a", parentId: null, message: { role: "user", content: name } },
  ].map(row => JSON.stringify(row) + "\n").join("");
  writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
  records.set(file, contents);
  return file;
}
function endpoint(file: string) {
  return join(state, "chat-" + new Bun.CryptoHasher("sha256").update(basename(file)).digest("hex") + ".sock");
}
async function until(label: string, test: () => boolean) {
  const end = performance.now() + 6000;
  while (!test()) {
    assert(performance.now() < end, label);
    await Bun.sleep(5);
  }
}
async function call(...args: string[]) {
  const child = spawn(...args);
  const timer = setTimeout(() => { child.kill("SIGKILL"); }, 13000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert(!child.signalCode, "command timed out");
    return { code, err, result: out.trim().startsWith("{") ? JSON.parse(out) : undefined };
  } finally { clearTimeout(timer); }
}
const open = (file: string) => call("open", "--resume", file, "--json");
const start = () => spawn("serve", state, "--local", "12345", "--model", "offline");
let manager = start();
async function list() {
  const r = await call("list", "--json");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.result.pid, manager.pid);
  return r.result.sessions as {activeSessionId: string, pid: number}[];
}
function stat(pid: number) {
  const data = readFileSync("/proc/" + pid + "/stat", "utf8");
  return data.slice(data.lastIndexOf(") ") + 2).split(" ");
}
const libc = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
});
async function paused(pid: number, parent: number, action: () => Promise<void>) {
  const birth = stat(pid)[19], fd = libc.symbols.pidfd_open(pid, 0);
  assert(fd >= 0, "a Linux pidfd is required");
  try {
    assert.equal(Number(stat(pid)[1]), parent);
    assert.equal(stat(pid)[19], birth);
    assert.equal(libc.symbols.pidfd_send_signal(fd, 19, null, 0), 0);
    try {
      await until("owner did not pause", () => stat(pid)[0] === "T");
      await action();
    } finally { assert.equal(libc.symbols.pidfd_send_signal(fd, 18, null, 0), 0); }
  } finally { libc.symbols.close(fd); }
}

try {
  await until("manager listener", () => existsSync(path));
  assert.deepEqual(await list(), []);
  const id = "imported", left = save("alpha", id), right = save("beta", id);
  const other = save("gamma", "separate");
  assert.match((await open(id)).err, /several files/);
  // Both CLI processes can connect to the listener before the manager
  // takes either request. Exactly one copy may reach readiness.
  let concurrent!: ReturnType<typeof open>[];
  await paused(manager.pid, process.pid, async () => {
    concurrent = [open(left), open(right)];
    await Bun.sleep(225);
  });
  const pair = await Promise.all(concurrent);
  const index = pair.findIndex(r => r.code === 0);
  assert.deepEqual(pair.map(x => x.code).sort(), [0, 1], "two copies became live");
  const chosen = [left, right][index], rejected = [right, left][index], pid = pair[index].result.pid;
  assert.equal(pair[index].result.activeSessionId, id);
  assert.match(pair[1 - index].err, /already active/);
  assert.equal((await list()).length, 1);
  assert.equal((await open(chosen)).result.pid, pid);

  // A scan may temporarily omit the silent owner. It must still exclude
  // the other file, even after its original manager has gone away.
  let second = 0;
  await paused(pid, manager.pid, async () => {
    const blocked = await open(rejected);
    assert.equal(blocked.code, 1);
    assert.match(blocked.err, /already active/);
    const fresh = await open(other);
    assert.equal(fresh.code, 0, fresh.err);
    second = fresh.result.pid;
    assert.notEqual(second, pid);
    manager.kill("SIGKILL");
    await manager.exited;
    assert.equal(manager.signalCode, "SIGKILL");
    manager = start();
    const readiness = await manager.stdout.getReader().read();
    assert(!readiness.done && JSON.parse(new TextDecoder().decode(readiness.value)).pid === manager.pid);
    const stillBlocked = await open(rejected);
    assert.equal(stillBlocked.code, 1);
    assert.match(stillBlocked.err, /already active/);
  });
  assert.equal((await open(chosen)).result.pid, pid);
  assert.equal((await list()).length, 2);
  assert.equal((await call("stop", id)).code, 0);
  await until("stopped worker still exists", () => !existsSync("/proc/" + pid));
  assert.deepEqual((await list()).map(room => room.pid), [second]);

  // A non-socket forces a real launch failure after admission. It must
  // stay untouched and both the pending and worker claims must unwind.
  const blockedPath = endpoint(rejected);
  writeFileSync(blockedPath, "occupied", { flag: "wx", mode: 0o600 });
  const failure = await open(rejected);
  assert.equal(failure.code, 1);
  assert.match(failure.err, /non-socket/);
  assert.equal(readFileSync(blockedPath, "utf8"), "occupied");
  unlinkSync(blockedPath);
  const reopened = await open(rejected);
  assert.equal(reopened.code, 0, reopened.err);
  assert.equal(reopened.result.activeSessionId, id);
  assert.equal(basename(reopened.result.socket), basename(blockedPath));
  assert.equal((await open(chosen)).code, 1);
  assert.equal((await call("stop", id)).code, 0);
  await until("replacement still exists", () => !existsSync("/proc/" + reopened.result.pid));
  assert.deepEqual((await list()).map(room => room.pid), [second]);
  for (const [file, contents] of records) assert.equal(readFileSync(file, "utf8"), contents);
  console.log(JSON.stringify({ copies: 1, silentOwner: true, managerRestart: true, distinctLive: true,
    stoppedOnlyOwner: true, retryAfterFailedLaunch: true, transcriptsUnchanged: records.size }));
} finally {
  libc.close();
  if (manager.exitCode === null && !manager.signalCode) {
    const done = await call("shutdown", "--force");
    if (done.code !== 0) manager.kill("SIGKILL");
    assert.equal(await manager.exited, 0, done.err);
  }
  rmSync(root, { recursive: true, force: true });
}
