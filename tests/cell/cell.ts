// Linux x86-64. Run against the session API and adjacent deterministic fixture.py.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.arch === "x64" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun cell.ts /absolute/client");
const binary = realpathSync(supplied), python = "/usr/bin/python3";
const fixture = join(import.meta.dir, "fixture.py");
assert(isAbsolute(fixture) && lstatSync(fixture).isFile() && realpathSync(fixture) === fixture, "fixture.py must be private source without aliases");
const image = (path: string) => { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; };
const pythonImage = image(python);
const c = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
});
const root = realpathSync(mkdtempSync("/tmp/cd-cell-")), home = join(root, "agent"), cwd = join(root, "project");
const marker = "CODEDIVE_TEST_PROVIDER_MARKER", contents = "Private fixture file 文\nsecond line\n";
const cellArgs = ["-I", "-B", fixture, "--state-root", home];
const monitorArgs = ["--codedive-process-monitor", "--with-application-channel"];
const env = { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C",
  PI_OFFLINE: "1", [marker]: "synthetic-cell-fixture-marker" };
const faults: unknown[] = [];

function proc(pid: number) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8"), end = raw.lastIndexOf(") ");
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    assert(raw.startsWith(`${pid} (`) && end >= 0 && /^\d+$/.test(fields[19]), "invalid proc stat");
    return { parent: Number(fields[1]), birth: fields[19], state: fields[0] };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

type Identity = { pid: number; birth: string };
type Owner = Identity & { image: string };
type Pin = Identity & { fd: number; parent: Identity };
const pins: Pin[] = [];
const monitors: Identity[] = [];
const same = (id: Identity) => proc(id.pid)?.birth === id.birth;
const ownedChild = (id: Identity, parent: Identity) => {
  const row = proc(id.pid);
  return row?.birth === id.birth && row.parent === parent.pid && !/[ZXx]/.test(row.state) && same(parent);
};
function pin(pid: number, parent: Identity, args: string[]): Pin {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== parent.pid, "unsafe fixture PID");
  const before = proc(pid);
  assert(before && ownedChild({ pid, birth: before.birth }, parent), "fixture process must be a live child of its recorded parent");
  const fd = c.symbols.pidfd_open(pid, 0);
  assert(fd >= 0, "owned fixture pidfd unavailable");
  try {
    const target = { pid, birth: before.birth, fd, parent };
    assert(ownedChild(target, parent) && image(`/proc/${pid}/exe`) === pythonImage);
    assert.equal(readlinkSync(`/proc/${pid}/cwd`), cwd);
    assert.deepEqual(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(1, -1), args);
    assert(ownedChild(target, parent), "fixture process or parent identity changed");
    return target;
  } catch (error) { c.symbols.close(fd); throw error; }
}

function verifyMonitor(monitor: Identity, owner: Owner) {
  assert(ownedChild(monitor, owner) && image(`/proc/${owner.pid}/exe`) === owner.image,
    "monitor birth or owning session changed");
  assert.equal(image(`/proc/${monitor.pid}/exe`), owner.image, "monitor executable differs from the running session");
  assert.equal(readlinkSync(`/proc/${monitor.pid}/cwd`), "/");
  assert.deepEqual(readFileSync(`/proc/${monitor.pid}/cmdline`, "utf8").split("\0"),
    [`/proc/${owner.pid}/exe`, ...monitorArgs, ""], "unexpected application-channel monitor arguments");
  assert(ownedChild(monitor, owner), "monitor identity changed during verification");
}

function pinKernel(pid: number, owner: Owner) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== owner.pid && pid !== process.pid, "invalid reported kernel PID");
  const row = proc(pid);
  assert(row && row.parent > 1 && row.parent !== owner.pid && row.parent !== process.pid, "reported kernel has no monitor parent");
  const parent = proc(row.parent);
  assert(parent, "kernel monitor disappeared");
  const monitor = { pid: row.parent, birth: parent.birth };
  verifyMonitor(monitor, owner);
  const kernel = pin(pid, monitor, cellArgs);
  try {
    assert(kernel.birth === row.birth && ownedChild(kernel, monitor), "reported kernel identity changed");
    verifyMonitor(monitor, owner);
    monitors.push(monitor);
    pins.push(kernel);
    return { kernel, monitor };
  } catch (error) { c.symbols.close(kernel.fd); throw error; }
}

function hasMarker(pid: number) {
  const env = readFileSync(`/proc/${pid}/environ`), key = Buffer.from(marker + "=");
  return env.subarray(0, key.length).equals(key) || env.includes(Buffer.concat([Buffer.of(0), key]));
}

async function wait<T>(label: string, read: () => T | undefined, ms = 3500): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, label + " timed out");
    await Bun.sleep(3);
  }
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 3500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}

async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let line = "";
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "session exited before its ready record");
      line += decoder.decode(value, { stream: true });
      const end = line.indexOf("\n");
      if (end >= 0) return JSON.parse(line.slice(0, end));
      assert(line.length < 4096, "ready record exceeds fixture limit");
    }
  } finally { reader.releaseLock(); }
}

type Data = { event: string; data?: Record<string, unknown>; pid?: number; text?: string; ename?: string; evalue?: string; reason?: string;
  status?: string; saved?: string[]; names?: string[]; restored?: string[]; failed?: string[] };
type Frame = { type: string; id?: string; seq?: number; turn?: number; data?: Data;
  message?: string; activeCell?: string | null; tools?: { function: { name: string } }[] };
type Seen = { frame: Frame; received: number };
class Peer {
  readonly socket: ReturnType<typeof createConnection>;
  readonly inbox: Seen[] = [];
  private suffix = "";
  private readonly maxCellBytes = 32 * 1024 * 1024 + 1024;
  private sequence = -1;

  constructor(path: string) {
    this.socket = createConnection({ path }).setEncoding("utf8");
    this.socket.on("error", error => faults.push(error));
    this.socket.on("data", (chunk: string) => {
      try {
        const lines = (this.suffix + chunk).split("\n");
        this.suffix = lines.pop()!;
        assert(this.suffix.length <= this.maxCellBytes, "cell fixture received oversized pending frame");
        for (const line of lines) {
          assert(this.inbox.length < 4096 && line.length <= this.maxCellBytes, "cell fixture frame budget exceeded");
          const frame = JSON.parse(line) as Frame;
          assert(Buffer.byteLength(line) + 1 <= (frame.type === "cell" ? this.maxCellBytes : 128 * 1024),
            "cell fixture received an oversized frame");
          if (frame.type === "cell") {
            assert(typeof frame.id === "string" && frame.id.length && frame.turn === 0 &&
              Number.isSafeInteger(frame.seq) && frame.seq! > this.sequence && typeof frame.data?.event === "string");
            this.sequence = frame.seq!;
          }
          this.inbox.push({ frame, received: performance.now() });
        }
      } catch (error) { faults.push(error); this.socket.destroy(); }
    });
  }

  send(frame: object) { this.socket.write(JSON.stringify(frame) + "\n"); }
  rows(from: number, id: string) {
    return this.inbox.slice(from).filter(({ frame }) => frame.type === "cell" && frame.id === id);
  }
  starts() { return this.inbox.filter(({ frame }) => frame.type === "cell" && frame.data?.event === "started"); }
}

type Action = "execute" | "snapshot" | "restore" | "list_names";
type Request = { id: string; from: number; other: number };
type Result = { done: Data; events: Data[]; received: number };
type Child = ReturnType<typeof Bun.spawn>;
let session: Child | undefined, primary: Peer | undefined, mirror: Peer | undefined, active: string | undefined;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;

function startedPid(expected: number) {
  const starts = primary!.starts();
  assert.equal(starts.length, expected, "unexpected kernel start count");
  assert.deepEqual(mirror!.starts().map(row => row.frame), starts.map(row => row.frame), "kernel start report was not mirrored");
  return starts.at(-1)!.frame.data!.pid!;
}

async function accept(action: Action, code?: string): Promise<Request> {
  const from = primary!.inbox.length, other = mirror!.inbox.length;
  primary!.send({ type: "cell", action, ...(code === undefined ? {} : { code }) });
  const seen = await wait(`cellAccepted ${action}`, () => primary!.inbox.slice(from).find(row => row.frame.type === "cellAccepted"));
  assert(typeof seen.frame.id === "string" && seen.frame.id.length, "cell accepted without a correlation ID");
  active = seen.frame.id;
  return { id: active, from, other };
}

async function finish(request: Request, ms?: number): Promise<Result> {
  const terminal = (peer: Peer, from: number) => peer.rows(from, request.id).find(row => row.frame.data?.event === "done");
  const done = await wait("correlated cell done", () => terminal(primary!, request.from), ms);
  await wait("mirrored cell done", () => terminal(mirror!, request.other), ms);
  assert.deepEqual(mirror!.rows(request.other, request.id).map(row => row.frame),
    primary!.rows(request.from, request.id).map(row => row.frame), "broadcast frames differ between peers");
  assert(!mirror!.inbox.slice(request.other).some(row => ["cellAccepted", "cellInterrupt"].includes(row.frame.type)),
    "private cell reply reached observer");
  const events = primary!.rows(request.from, request.id).map(row => row.frame.data!);
  assert.equal(events.filter(row => row.event === "done").length, 1);
  active = undefined;
  return { done: done.frame.data!, events, received: done.received };
}

const run = async (action: Action, code?: string) => finish(await accept(action, code));
function successful(result: Result) {
  assert.equal(result.done.status, "ok");
  assert(!result.events.some(event => event.event === "error"));
  return result.done;
}
function failed(result: Result, reason: RegExp) {
  assert.equal(result.done.status, "error");
  assert.match([result.done.reason, ...result.events.filter(e => e.event === "error").flatMap(e => [e.ename, e.evalue])]
    .filter(Boolean).join("\n"), reason);
}
function output(result: Result, event = "stdout") {
  successful(result);
  return result.events.filter(row => row.event === event).map(row => row.text).join("");
}

let failure: unknown;
try {
  for (const dir of [home, cwd]) mkdirSync(dir, { mode: 0o700 });
  const settings = join(home, "settings.json");
  writeFileSync(settings, JSON.stringify({
    cell: { program: python, args: cellArgs, deny: ["list_files"] },
    tools: { allowShell: true, deny: ["bash_kill"] },
  }), { flag: "wx", mode: 0o600 });
  const meta = lstatSync(settings);
  assert(meta.isFile() && (meta.mode & 0o777) === 0o600 && realpathSync(settings) === settings);
  writeFileSync(join(cwd, "fixture.txt"), contents, { flag: "wx", mode: 0o600 });
  writeFileSync(join(cwd, "capacity.txt"), "中".repeat(1000000) + "\n", {flag:"wx", mode:0o600});
  const child = Bun.spawn([binary, "session", "serve", "--offline", "--base-url", "http://127.0.0.1:1/v1", "--model", "fake"],
    { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  session = child;
  const ready = await bounded(firstLine(child.stdout), "session ready");
  assert(ready.pid === child.pid && typeof ready.socket === "string" && ready.socket.startsWith(home + "/") &&
    lstatSync(ready.socket).isSocket() && hasMarker(child.pid), "session identity or synthetic marker missing");
  const sessionRow = proc(child.pid);
  assert(sessionRow?.parent === process.pid && !/[ZXx]/.test(sessionRow.state), "session is not the live owned child");
  const owner = { pid: child.pid, birth: sessionRow.birth, image: image(`/proc/${child.pid}/exe`) };
  assert.equal(owner.image, image(binary), "session is running a different executable");
  primary = new Peer(ready.socket);
  mirror = new Peer(ready.socket);
  for (const peer of [primary, mirror]) await wait("initial session snapshot", () => peer.inbox.find(row => row.frame.type === "snapshot"));

  async function refused(command: object, pattern: RegExp) {
    const before = primary!.inbox.length;
    primary!.send({ type: "cell", ...command });
    const entry = await wait("cell command rejected", () => primary!.inbox.slice(before).find(row => row.frame.type === "error"));
    assert.match(entry.frame.message ?? "", pattern);
  }
  primary.send({type: "cell", action: "tools"});
  const schemas = await wait("enabled schemas", () => primary!.inbox.find(row => row.frame.type === "tools"));
  assert.deepEqual(schemas.frame.tools?.map(t => t.function.name), ["echo", "read_file", "bash", "bash_poll"]);
  await refused({action: "execute", program: python, code: "pass"}, /invalid cell command/);
  await refused({action: "restore", path: "other"}, /invalid cell command/);
  assert.equal(primary.starts().length, 0);
  successful(await run("execute", "pass"));
  const { kernel, monitor } = pinKernel(startedPid(1), owner);
  assert(!hasMarker(kernel.pid), "synthetic provider marker crossed into cell subprocess");
  assert.deepEqual(successful(await run("list_names")).names, []);
  assert.deepEqual(successful(await run("snapshot")).saved, []);
  successful(await run("execute", "x = 41"));
  assert.equal(output(await run("execute", "print(x + 1)")), "42\n");
  assert.deepEqual(successful(await run("list_names")).names, ["x"]);
  assert.deepEqual(successful(await run("restore")).restored, []);
  failed(await run("execute", "x"), /NameError[\s\S]*undefined/);
  successful(await run("execute", "x = 41"));
  assert.deepEqual(successful(await run("snapshot")).saved, ["x"]);
  failed(await run("execute", "raise ValueError('fixture error')"), /fixture error/);
  assert.equal(output(await run("execute", "x"), "result"), "41");
  assert.equal(output(await run("execute", "host_echo()")), "fixture echo\n");
  failed(await run("execute", "host_denied()"), /deny:list_files/);
  const job = JSON.parse(output(await run("execute", "host_shell()"), "result"));
  const merged = "cell stdout\ncell stderr\n";
  assert.equal(job.handle, "job-1");
  assert.equal(job.output, merged);
  assert.equal(job.exit_code, 23);
  assert.equal(job.running, false);
  assert.equal(job.bytes, Buffer.byteLength(merged));
  failed(await run("execute", "host_shell_denied()"), /deny:bash_kill/);
  for (const code of ["host_capacity()", "host_capacity_poll()"]) {
    const result = await finish(await accept("execute", code), 14000);
    assert.equal(output(result, "result"), "full job data verified");
  }
  assert.equal(output(await run("execute", "read_fixture()")), contents);
  assert.equal(output(await run("execute", String.raw`print("one\ntwo\tthree C:\\new")`)), "one\ntwo\tthree C:\\new\n");

  const large = await run("execute", "large_output()");
  const pieces = Array.from({length: 8}, (_, i) => String(i).repeat(32768)).join("");
  assert(output(large) === "x".repeat(150000) + pieces, "large cell stdout was lost or reordered");
  assert(output(large, "stderr") === "文\t\n".repeat(50000), "large escaped stderr differs");
  assert(output(large, "result") === "end-".repeat(40000), "large result differs");
  assert(large.events.find(e => e.event === "display")?.data?.["text/plain"] === "d".repeat(150000),
    "structured cell display differs");
  assert.equal(output(await run("execute", "x"), "result"), "41", "the original program must still be live");

  const waiting = await accept("execute", "wait()");
  await wait("waiting output", () => primary!.rows(waiting.from, waiting.id).find(row => row.frame.data?.text === "waiting\n"));
  await refused({action: "interrupt", id: "stale"}, /invalid cell command/);
  await refused({action: "execute", code: "pass"}, /busy/);
  const late = new Peer(ready.socket);
  try {
    await wait("late attach sees active cell", () => late.inbox.find(row =>
      row.frame.type === "snapshot" && row.frame.activeCell === waiting.id));
  } finally { late.socket.destroy(); }
  const before = primary.inbox.length;
  primary.send({ type: "cell", action: "interrupt", id: waiting.id });
  await wait("private cellInterrupt", () => primary!.inbox.slice(before).find(row =>
    row.frame.type === "cellInterrupt" && row.frame.id === waiting.id));
  failed(await finish(waiting), /KeyboardInterrupt|interrupt/i);
  assert.equal(output(await run("execute", "print(x + 1)")), "42\n");
  assert.equal(primary.starts().length, 1, "ordinary completion or interrupt restarted the kernel");

  const holding = await accept("execute", "hold_child()");
  const announced = await wait("fixture descendant PID", () => primary!.rows(holding.from, holding.id)
    .find(row => row.frame.data?.event === "stdout" && /^descendant [1-9]\d*\n$/.test(row.frame.data.text ?? "")));
  const descendantPid = Number(announced.frame.data!.text!.trim().split(" ")[1]);
  let descendant: Pin;
  try {
    verifyMonitor(monitor, owner);
    assert(ownedChild(kernel, monitor), "kernel identity changed");
    descendant = pin(descendantPid, kernel, ["-I", "-B", fixture, "--sleep-descendant"]);
    pins.push(descendant);
    verifyMonitor(monitor, owner);
    assert(ownedChild(kernel, monitor) && ownedChild(descendant, kernel), "fixture ancestry changed before signal");
  } catch (error) { throw new Error("SIGKILL case skipped because ownership could not be established", { cause: error }); }
  const killedAt = performance.now();
  assert.equal(c.symbols.pidfd_send_signal(kernel.fd, 9, null, 0), 0, "owned cell SIGKILL failed");
  const crash = await finish(holding, 1000);
  assert(crash.received >= killedAt && crash.received - killedAt < 1000, "cell crash reported too late");
  failed(crash, /\S/);
  assert(crash.done.reason?.trim() || crash.events.some(event => event.event === "error" && event.evalue?.trim()),
    "cell crash must include its failure reason");
  await wait("monitor, kernel and descendant reaped by product", () =>
    !same(monitor) && !same(kernel) && !same(descendant) ? true : undefined, 2000);

  successful(await run("execute", "pass"));
  const { kernel: replacement, monitor: replacementMonitor } = pinKernel(startedPid(2), owner);
  assert(!hasMarker(replacement.pid));
  const restored = successful(await run("restore"));
  assert.deepEqual(restored.restored, ["x"]);
  assert.deepEqual(restored.failed, []);
  assert.equal(output(await run("execute", "print(x + 1)")), "42\n");
  assert.equal(primary.starts().length, 2);
  const ignored = await accept("execute", "ignore_interrupt()");
  await wait("unresponsive fixture", () => primary!.rows(ignored.from, ignored.id).find(row => row.frame.data?.text === "waiting\n"));
  primary.send({type: "cell", action: "interrupt", id: ignored.id});
  failed(await finish(ignored, 2500), /interrupt/);
  await wait("escalation reaps unresponsive kernel", () => !same(replacement) &&
    !same(replacementMonitor) ? true : undefined, 2500);
  successful(await run("execute", "pass"));
  assert.equal(primary.starts().length, 3);
  const final = pinKernel(startedPid(3), owner);
  primary.send({ type: "shutdown" });
  assert.equal(await bounded(child.exited, "session shutdown"), 0);
  assert(!child.signalCode);
  await wait("final monitor and kernel reaped at shutdown", () =>
    !same(final.monitor) && !same(final.kernel) ? true : undefined, 1500);
} catch (error) {
  failure = error;
  throw error;
} finally {
  if (session && alive(session) && primary && !primary.socket.destroyed) {
    if (active) primary.send({ type: "cell", action: "interrupt", id: active });
    primary.send({ type: "shutdown" });
    try { await bounded(session.exited, "graceful fixture closeout", 700); }
    catch { if (alive(session)) session.kill("SIGTERM"); }
  }
  primary?.socket.destroy();
  mirror?.socket.destroy();
  if (session && alive(session)) session.kill("SIGTERM");
  // Cleanup signals apply only to previously verified fixture processes.
  for (const target of pins.toReversed()) {
    if (ownedChild(target, target.parent)) c.symbols.pidfd_send_signal(target.fd, 15, null, 0);
    c.symbols.close(target.fd);
  }
  try {
    if (session) await bounded(session.exited, "owned session closeout", 1200);
    const cleanupDeadline = performance.now() + 1000;
    const observed = [...pins, ...monitors];
    while (observed.some(same) && performance.now() < cleanupDeadline) await Bun.sleep(10);
    assert(!observed.some(same), "owned fixture still present after cleanup; retained private state");
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    if (failure) throw new AggregateError([failure, error], "fixture check and closeout failed");
    throw error;
  } finally { c.close(); }
}
if (faults.length) throw faults[0];
console.log("PASS cell v3 large and burst output to two peers, results and recovery, private replies, host policy, UTF-8 job and poll, state, interrupt, crash and cleanup");
