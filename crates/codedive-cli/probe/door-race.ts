// Run as the direct child of init in a disposable Linux PID namespace.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , source, option, ...extra] = Bun.argv;
assert(source && isAbsolute(source) && (!option || option === "--early-bind") && !extra.length,
  "usage: bun door-race.ts /absolute/path/to/codedive [--early-bind]");
const initNames = /^(docker-init|tini|catatonit|dumb-init|podman-init)$/;
assert(process.platform === "linux" && process.pid > 1 && process.ppid === 1 &&
  initNames.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"),
  "requires a disposable private Linux PID namespace with init");

const deadlineMs = 8000;
const root = realpathSync(mkdtempSync("/tmp/cd-door-race-"));
const binary = join(root, "codedive");
const home = join(root, "home");
const roster = { pid: process.pid, sessions: [] };

function scope(name: string) {
  const state = join(root, name, "state"), cwd = join(root, name, "project");
  for (const path of [state, cwd]) mkdirSync(path, { mode: 0o700, recursive: true });
  return { state, cwd, socket: join(state, "door.sock") };
}

type Scope = ReturnType<typeof scope>;
type Op = "list" | "open" | "shutdown";

async function bounded<T>(job: Promise<T>, label: string, ms = deadlineMs): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([job, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function output(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.length;
      assert(bytes <= 16 * 1024, "CLI output limit exceeded");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function call(s: Scope, op: Op, afterLaunch?: () => Promise<void>) {
  const flag = op === "shutdown" ? "--force" : "--json";
  const child = Bun.spawn([binary, "--socket", s.socket, op, flag], {
    cwd: s.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { HOME: home, CODEDIVE_HOME: s.state, TMPDIR: root, XDG_RUNTIME_DIR: root,
      PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  const result = Promise.all([child.exited, output(child.stdout), output(child.stderr)]);
  try {
    const [[code, stdout, stderr]] = await bounded(
      Promise.all([result, afterLaunch?.()]), op);
    return { code, stdout, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await bounded(child.exited, "reap " + op, 1000);
  }
}

function listener(s: Scope, respond: (index: number) => object | string | undefined) {
  const sockets = new Set<Socket>();
  const frames: unknown[] = [];
  const faults: Error[] = [];
  let connections = 0, drops = 0;
  const server = createServer(socket => {
    const index = ++connections;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", error => faults.push(error));
    socket.setEncoding("utf8");
    let pending = "", handled = false;
    socket.on("data", data => {
      try {
        if (handled) throw new Error("second frame on one connection");
        pending += data;
        assert(Buffer.byteLength(pending) <= 4096, "request frame too large");
        const newline = pending.indexOf("\n");
        if (newline < 0) return;
        assert.equal(newline, pending.length - 1, "extra request bytes after LF");
        frames.push(JSON.parse(pending.slice(0, newline)));
        handled = true;
        const reply = respond(index);
        if (reply === undefined) {
          ++drops;
          socket.destroy();
        } else {
          socket.end(typeof reply === "string" ? reply : JSON.stringify(reply) + "\n");
        }
      } catch (error) {
        faults.push(error instanceof Error ? error : new Error(String(error)));
        socket.destroy();
      }
    });
  });
  server.on("error", error => faults.push(error));
  return {
    async bind() {
      await bounded(new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(s.socket, () => {
          server.off("error", reject);
          resolve();
        });
      }), "bind fixture socket");
      chmodSync(s.socket, 0o600);
    },
    verify(op: Op, count: number, expectedDrops: number) {
      assert.deepEqual(faults, []);
      assert.equal(connections, count, "unexpected connections");
      assert.equal(drops, expectedDrops, "missing injected loss");
      assert.deepEqual(frames, Array.from({ length: count }, () => ({ op, cwd: s.cwd })));
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await bounded(new Promise<void>(resolve => server.close(() => resolve())), "close fixture", 1000);
    },
  };
}

function assertRoster(result: Awaited<ReturnType<typeof call>>) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), roster);
}

async function retryList() {
  const s = scope("list");
  const peer = listener(s, index => index === 1 ? undefined : roster);
  try {
    await peer.bind();
    const result = await call(s, "list");
    assertRoster(result);
    peer.verify("list", 2, 1);
  } finally {
    await peer.close();
  }
}

async function malformedList() {
  for (const [name, reply] of [
    ["partial", '{"pid":'],
    ["malformed", "not JSON\n"],
    ["wrong-peer", { ...roster, pid: process.pid + 1 }],
    ["error", { type: "error", message: "no roster" }],
  ] as const) {
    const s = scope(name);
    const peer = listener(s, index => index === 1 ? reply : roster);
    try {
      await peer.bind();
      const result = await call(s, "list");
      peer.verify("list", 1, 0);
      assert(result.code === 1 && result.stdout === "" && result.stderr.trim(), name);
    } finally { await peer.close(); }
  }
  const s = scope("twice"), peer = listener(s, () => undefined);
  try {
    await peer.bind();
    const result = await call(s, "list");
    peer.verify("list", 2, 2);
    assert(result.code === 1 && result.stdout === "" && result.stderr.trim(), "retry cap");
  } finally { await peer.close(); }
}

async function noReplay(op: "open" | "shutdown") {
  const s = scope(op);
  const success = op === "open"
    ? { id: "fixture-session", activeSessionId: "fixture-session", socket: s.socket, pid: process.pid }
    : { shutdown: true, stopped: 0 };
  const peer = listener(s, index => index === 1 ? undefined : success);
  try {
    await peer.bind();
    const result = await call(s, op);
    peer.verify(op, 1, 1);
    assert.equal(result.code, 1, "mutation must fail on lost reply");
    assert.equal(result.stdout, "");
    assert(result.stderr.trim(), "lost reply needs a diagnostic");
  } finally {
    await peer.close();
  }
}

async function damagedPath() {
  const s = scope("damaged");
  const sentinel = "owned regular file\n";
  writeFileSync(s.socket, sentinel, { flag: "wx", mode: 0o600 });
  const before = lstatSync(s.socket);
  const result = await call(s, "list");
  assert.equal(result.code, 1, result.stdout);
  assert.equal(result.stdout, "");
  assert(result.stderr.includes(s.socket), "diagnostic must identify the damaged path: " + result.stderr);
  assert.match(result.stderr, /non-socket|not a socket/i);
  const after = lstatSync(s.socket);
  assert(after.isFile() && after.dev === before.dev && after.ino === before.ino,
    "startup replaced the occupied path");
  assert.equal(readFileSync(s.socket, "utf8"), sentinel);
}

async function earlyBind() {
  const s = scope("early"), peer = listener(s, () => roster);
  const libc = dlopen("libc.so.6", { flock: { args: ["i32", "i32"], returns: "i32" } });
  const owner = openSync(s.socket + ".owner", "wx", 0o600);
  try {
    assert.equal(libc.symbols.flock(owner, 2 | 4), 0, "fixture could not take the lifetime lock");
    assert(!existsSync(s.socket), "socket must start absent");
    const result = await call(s, "list", async () => {
      assert(!existsSync(s.socket), "caller bound the socket despite the owner lock");
      await Bun.sleep(250);
      assert(!existsSync(s.socket), "caller bound the socket during the pre-bind gap");
      await peer.bind();
    });
    assertRoster(result);
    peer.verify("list", 1, 0);
  } finally {
    try { await peer.close(); }
    finally {
      closeSync(owner);
      libc.close();
    }
  }
}

try {
  copyFileSync(source, binary);
  chmodSync(binary, 0o700);
  mkdirSync(home, { mode: 0o700 });
  const cases = [
    ["list retry after zero reply bytes", retryList],
    ["partial, malformed, wrong peer and repeated loss", malformedList],
    ["open is sent once after zero reply bytes", () => noReplay("open")],
    ["shutdown is sent once after zero reply bytes", () => noReplay("shutdown")],
    ["damaged path reports its cause", damagedPath],
    ...(option ? [["live owner binds after caller starts", earlyBind] as const] : []),
  ] as const;
  let failed = 0;
  for (const [label, run] of cases) {
    try {
      await run();
      console.log("PASS " + label);
    } catch (error) {
      ++failed;
      console.error("FAIL " + label + ": " + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (failed) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
