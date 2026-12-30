// Run directly in a disposable Linux Docker container with --init.
import assert from "node:assert/strict";
import { dlopen, read } from "bun:ffi";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(supplied && isAbsolute(supplied) && !extra.length, "usage: bun restart.ts /absolute/client");
assert(process.platform === "linux" && existsSync("/.dockerenv") &&
  /^(docker-init|tini(?:-static)?)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "requires a disposable Linux Docker container with --init");
const binary = realpathSync(supplied);
const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(row => row.split(" "));
const mount = (path: string) => mounts.find(row => row[4] === path);
const sys = mount("/sys");
assert(sys && [sys[5], sys[sys.indexOf("-") + 3]].some(flags => flags.split(",").includes("ro")),
  "requires a read-only /sys mount for the state-error fixture");

type Fixture = { state: string; socket: string };
type Outcome = { code: number; out: string; err: string; signal?: string | null };
const root = realpathSync(mkdtempSync("/tmp/cd-restart-"));
const project = join(root, "cwd");
const model = "test-model", port = "34879", timeout = 6000;
const env = { HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin",
  LC_ALL: "C", PI_OFFLINE: "1" };
const children = new Set<ReturnType<typeof launch>>();
const automatic = new Set<Fixture>();
let otherRoot: string | undefined;

function fixture(state: string, socket = join(state, "door.sock")): Fixture {
  assert(Buffer.byteLength(socket) < 108, "control socket must fit sun_path");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "models.json"), JSON.stringify({
    providers: { local: { baseUrl: `http://127.0.0.1:${port}/v1` } },
  }));
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: model }));
  return { state, socket };
}

function launch(f: Fixture, args: string[]) {
  const child = Bun.spawn([binary, "--socket", f.socket, ...args], {
    cwd: project, env: { ...env, CODEDIVE_HOME: f.state }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([code, out, err]): Outcome => ({ code, out, err, signal: child.signalCode }));
  const run = { child, result };
  children.add(run);
  void result.then(() => children.delete(run), () => {});
  return run;
}

async function bounded<T>(promise: Promise<T>, label: string, ms = timeout): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function until(label: string, check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + timeout;
  do {
    if (await check()) return;
    await Bun.sleep(2);
  } while (performance.now() < deadline);
  throw new Error(`${label} timed out`);
}

const alive = ({ child }: ReturnType<typeof launch>) => child.exitCode === null && !child.signalCode;
const serve = (f: Fixture) => ["serve", f.state, "--local", port, "--model", model];
const command = (f: Fixture, ...args: string[]) => bounded(launch(f, args).result, args.join(" "));
const good = (r: Outcome, label: string) => {
  assert(r.code === 0 && !r.signal, `${label} failed: ${r.err}`);
  return r.out;
};
const bad = (r: Outcome, label: string) => {
  assert(r.code !== 0 && !r.signal, `${label} must report a normal error`);
  return r.err;
};
const inode = (path: string) => {
  const s = lstatSync(path);
  return [s.dev, s.ino];
};
const mode = (path: string) => lstatSync(path).mode & 0o777;
const isSocket = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSocket() === true;

function connectStatus(path: string): Promise<string> {
  return new Promise(resolve => {
    const socket = createConnection({ path });
    const timer = setTimeout(() => finish("timeout"), 500);
    function finish(status: string) {
      clearTimeout(timer);
      socket.destroy();
      resolve(status);
    }
    socket.once("connect", () => finish("connected"));
    socket.once("error", error => finish((error as NodeJS.ErrnoException).code ?? "socket error"));
  });
}

// Some Unix socket wrappers map a refused connection to ENOENT. Use
// Linux connect(2) directly so the fixture distinguishes a missing path
// from an actual dead socket before invoking the recovery code.
function refused(path: string) {
  const libc = dlopen("libc.so.6", {
    socket: { args: ["i32", "i32", "i32"], returns: "i32" },
    connect: { args: ["i32", "ptr", "u32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const name = Buffer.from(path);
    assert(name.length < 108 && isSocket(path));
    const address = Buffer.alloc(name.length + 3);
    address.writeUInt16LE(1);
    name.copy(address, 2);
    const fd = libc.symbols.socket(1, 1 | 0x80000, 0);
    assert(fd >= 0);
    try {
      const location = libc.symbols.__errno_location()!;
      const rc = libc.symbols.connect(fd, address, address.length);
      const code = read.i32(location);
      assert.equal(rc, -1);
      assert.equal(code, 111, "expected ECONNREFUSED on a dead Unix socket");
    } finally { libc.symbols.close(fd); }
  } finally { libc.close(); }
}

async function list(f: Fixture) {
  const value = JSON.parse(good(await command(f, "list", "--json"), "list"));
  assert(Number.isSafeInteger(value.pid) && value.pid > 1 && Array.isArray(value.sessions), "invalid door listing");
  return value as { pid: number; sessions: unknown[] };
}

async function stop(f: Fixture) {
  good(await command(f, "shutdown", "--force"), "shutdown");
  await until("shutdown released the door", async () => ["ENOENT", "ECONNREFUSED"].includes(await connectStatus(f.socket)));
  automatic.delete(f);
}

async function crashAtBind(f: Fixture) {
  assert(!existsSync(f.socket), "crash fixture must start without a socket");
  const owner = launch(f, serve(f));
  // Signal in the first poll observing the pathname, before any readiness call.
  await until("foreground socket appeared", () => {
    assert(alive(owner), "foreground door exited before binding");
    if (!isSocket(f.socket)) return false;
    owner.child.kill("SIGKILL");
    return true;
  });
  const exit = await bounded(owner.result, "crashed foreground door reaped");
  assert.equal(exit.signal, "SIGKILL");
  assert(isSocket(f.socket), "SIGKILL must leave a socket inode for the fixture");
  refused(f.socket);
  return owner.child.pid;
}

async function recoverForeground(f: Fixture) {
  const owner = launch(f, serve(f));
  await until("replacement foreground door listening", async () => {
    assert(alive(owner), "replacement door exited before listening");
    return await connectStatus(f.socket) === "connected";
  });
  const found = await list(f);
  assert.equal(found.pid, owner.child.pid, "list must reach the replacement foreground door");
  assert.equal(found.sessions.length, 0);
  await stop(f);
  good(await bounded(owner.result, "foreground shutdown exit"), "foreground shutdown");
}

async function relist(f: Fixture, oldPid: number) {
  automatic.add(f);
  const found = await list(f);
  assert.notEqual(found.pid, oldPid, "list must start a replacement door");
  assert.equal(found.sessions.length, 0);
  assert.equal(await connectStatus(f.socket), "connected");
  return found;
}

function copy(source: string, destination: string) {
  const result = Bun.spawnSync(["cp", "-a", source, destination], { env, timeout, stderr: "pipe" });
  assert(result.exitCode === 0 && !result.signalCode, `cp -a failed: ${result.stderr.toString()}`);
}

try {
  mkdirSync(project, { mode: 0o700 });
  const dead = fixture(join(root, "dead"));
  const oldPid = await crashAtBind(dead);
  chmodSync(dead.socket, 0o000);
  assert.equal(mode(dead.socket), 0o000);
  const original = inode(dead.socket);

  const recreated = fixture(join(root, "recreated"));
  copy(dead.socket, recreated.socket);
  assert(isSocket(recreated.socket));
  assert.notDeepEqual(inode(recreated.socket), original);
  chmodSync(recreated.socket, 0o666);
  assert.equal(mode(recreated.socket), 0o666);
  refused(recreated.socket);
  await recoverForeground(recreated);

  const other = mount("/other");
  if (other && other[other.indexOf("-") + 1] === "tmpfs" && other[5].split(",").includes("rw") &&
      statSync("/other").dev !== statSync(root).dev) {
    otherRoot = realpathSync(mkdtempSync("/other/cd-restart-"));
  }
  const copied = fixture(join(otherRoot ?? root, "copied"));
  copy(`${dead.state}/.`, copied.state);
  assert(isSocket(copied.socket));
  assert.equal(mode(copied.socket), 0o000);
  assert.notDeepEqual(inode(copied.socket), original);
  if (otherRoot) assert.notEqual(lstatSync(copied.socket).dev, original[0]);
  await recoverForeground(copied);
  assert.deepEqual(inode(dead.socket), original, "copied recovery changed the source socket");
  await relist(dead, oldPid);
  await stop(dead);
  console.log(`PASS stale modes, recreated inode, ${otherRoot ? "cross-mount" : "same-mount"} copy and crash relist`);

  const occupied = fixture(join(root, "file"));
  writeFileSync(occupied.socket, "keep this fixture\n");
  const marker = inode(occupied.socket);
  assert.match(bad(await command(occupied, ...serve(occupied)), "ordinary file collision"), /socket/i);
  assert.deepEqual(inode(occupied.socket), marker);
  assert.equal(readFileSync(occupied.socket, "utf8"), "keep this fixture\n");

  const foreign = fixture(join(root, "live"));
  const listener = Bun.listen({ unix: foreign.socket, socket: { data() {} } });
  try {
    const live = inode(foreign.socket);
    assert.equal(await connectStatus(foreign.socket), "connected");
    bad(await command(foreign, ...serve(foreign)), "live socket collision");
    assert.deepEqual(inode(foreign.socket), live);
    assert.equal(await connectStatus(foreign.socket), "connected");
  } finally { listener.stop(true); }

  const readonly = { state: join("/sys", basename(root)), socket: join(root, "readonly.sock") };
  assert(!existsSync(readonly.state));
  const reason = bad(await command(readonly, ...serve(readonly)), "read-only state");
  assert(reason.includes(readonly.state), "read-only error omitted the state path");
  assert.match(reason, /read-only file system|EROFS/i);
  assert(!existsSync(readonly.socket));
  console.log("PASS non-socket and live collisions preserve their paths, read-only reason identifies state");

  const long = fixture(join(root, "s".repeat(240 - root.length - 1)), join(root, "long.sock"));
  assert.equal(Buffer.byteLength(long.state), 240);
  const after = await relist(long, await crashAtBind(long));
  const opened = JSON.parse(good(await command(long, "open", "--json"), "open"));
  assert(Number.isSafeInteger(opened.pid) && opened.pid > 1 &&
    typeof opened.activeSessionId === "string" && opened.activeSessionId.length > 0 &&
    typeof opened.socket === "string" && isAbsolute(opened.socket) &&
    Buffer.byteLength(opened.socket) < 108 && opened.socket !== long.socket, "invalid open response");
  assert.equal(await connectStatus(opened.socket), "connected");
  const listed = await list(long);
  assert.equal(listed.pid, after.pid);
  assert.equal(listed.sessions.length, 1);
  await stop(long);
  console.log("PASS long-state crash relist and open reach the replacement door and a live session");
} finally {
  for (const f of automatic) {
    if (await connectStatus(f.socket) === "connected") {
      await command(f, "shutdown", "--force").catch(() => {});
    }
  }
  for (const run of children) if (alive(run)) run.child.kill("SIGKILL");
  await Promise.allSettled([...children].map(run => bounded(run.result, "fixture cleanup", 2000)));
  if (otherRoot) rmSync(otherRoot, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
