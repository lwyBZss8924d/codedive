// Linux Step 5 lease compatibility probe. The provider and all records are synthetic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

assert(process.platform === "linux", "Linux /proc required");
const [supplied, flag, ...extra] = Bun.argv.slice(2);
assert(supplied && isAbsolute(supplied) && (flag === undefined || flag === "--extended") && extra.length === 0,
  "usage: bun lease.ts /abs/codedive [--extended]");
const binary = realpathSync(supplied);
assert(lstatSync(binary).isFile(), "expected an executable file");
accessSync(binary, constants.X_OK);

type Child = Pick<Bun.Subprocess, "pid" | "exitCode" | "signalCode" | "exited" | "kill">;
type Reply = { code: number; stdout: string; stderr: string; signal: unknown };
type Owner = {
  version: 1; token: string; pid: number; processStartId: string;
  sessionPath: string; createdAt: string; activeSessionId?: string;
};
const answer = "fixture lease answer";
const sse = [
  { choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
].map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n";
const alive = (child: Child) => child.exitCode === null && !child.signalCode;
let cleanupSafe = true;

async function bounded<T>(label: string, work: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error(label + " timed out")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function stop(child: Child) {
  try {
    if (alive(child)) child.kill("SIGKILL");
    await bounded("reap fixture child", child.exited, 3000);
  } catch (error) {
    cleanupSafe = false;
    throw error;
  }
}

function startId(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1, "invalid fixture PID");
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  const close = stat.lastIndexOf(") ");
  assert(stat.startsWith(pid + " (") && close >= 0, "invalid /proc stat");
  // Field 3 (state) starts the suffix. Field 22 (starttime) is index 19.
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  assert(!["Z", "X", "x"].includes(fields[0]) && /^[0-9]+$/.test(fields[19]), "fixture owner is not live");
  return "proc:" + fields[19];
}

process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-lease-"));
const suffix = "/sessions/demo.jsonl";
const padding = 55 - Buffer.byteLength(root + "/" + suffix);
const home = join(root, "h".repeat(Math.max(1, padding)));
const sessions = join(home, "sessions");
const session = join(home, suffix.slice(1));
// Prime f607828c5: SHA-256 of the canonical path's UTF-8 bytes.
const leaseRoot = join(home, "session-leases");
const lease = join(leaseRoot, createHash("sha256").update(session, "utf8").digest("hex") + ".lock");
const ownerFile = join(lease, "owner.json");
const env = { CODEDIVE_HOME: home, HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" };

function owner(pid: number, processStartId: string): Owner {
  return { version: 1, token: crypto.randomUUID(), pid, processStartId,
    sessionPath: session, createdAt: new Date().toISOString() };
}

function publish(contents: string) {
  assert(!existsSync(lease), "fixture lease already exists");
  const candidate = lease + ".candidate-fixture";
  mkdirSync(candidate, { mode: 0o700 });
  writeFileSync(join(candidate, "owner.json"), contents, { flag: "wx", mode: 0o600 });
  renameSync(candidate, lease);
}

function checkOwner(pid: number) {
  assert(lstatSync(lease).isDirectory() && lstatSync(ownerFile).isFile(), "missing Prime-compatible owner");
  const stored: Owner = JSON.parse(readFileSync(ownerFile, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.pid, pid);
  assert.equal(stored.processStartId, startId(pid));
  assert.equal(stored.sessionPath, session);
  assert(typeof stored.token === "string" && stored.token.length > 0, "invalid lease token");
  assert(typeof stored.createdAt === "string" && Number.isFinite(Date.parse(stored.createdAt)), "invalid lease date");
  assert(stored.activeSessionId === undefined || typeof stored.activeSessionId === "string");
}

const inventory = () => [readdirSync(leaseRoot).sort(), readdirSync(sessions).sort()];
function unchanged(bytes: Buffer, leaseBytes: Buffer, names: string[][]) {
  assert(readFileSync(session).equals(bytes), "refused contender modified the session");
  assert(readFileSync(ownerFile).equals(leaseBytes), "refused contender modified the lease");
  assert.deepEqual(inventory(), names, "refused contender left extra files");
}

type Plan = { prompt: string; pid: number; arrived: () => void; gate?: Promise<void> };
let plan: Plan | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let calls = 0, providerFailure: unknown;

function launch(prompt: string) {
  assert(server);
  const child = Bun.spawn({
    cmd: [binary, "--offline", "--base-url", "http://127.0.0.1:" + server.port + "/v1",
      "--model", "unit", "-p", prompt, "--resume", session],
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const result: Promise<Reply> = Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]).then(([code, stdout, stderr]) => ({ code, stdout, stderr, signal: child.signalCode }));
  void result.catch(() => {});
  return { child, result };
}

async function refused(prompt: string, pid?: number, ms = 4000) {
  const during = calls;
  const contender = launch(prompt);
  try {
    const result = await bounded("lease refusal", contender.result, ms);
    assert(!result.signal && result.code > 0 && result.stdout === "", "contender was not refused cleanly");
    assert.match(result.stderr, /lease|active|corrupt|owner|session.*use/i);
    if (pid !== undefined) assert.match(result.stderr, new RegExp("\\b" + pid + "\\b"), "refusal omitted owner PID");
    assert.equal(calls, during, "refused contender reached the provider");
  } finally {
    await stop(contender.child);
  }
}

function complete(result: Reply) {
  assert(!result.signal && result.code === 0, "resume failed: " + result.stderr.slice(-256));
  assert(result.stdout === answer || result.stdout === answer + "\n", "wrong fixture answer");
  assert(!existsSync(lease), "successful writer left its lease behind");
  if (providerFailure) throw providerFailure;
}

async function resumed(prompt: string) {
  const previous = readFileSync(session);
  const contacts = calls;
  const client = launch(prompt);
  try {
    plan = { prompt, pid: client.child.pid, arrived() {} };
    complete(await bounded("resume after stale owner", client.result));
    assert.equal(calls, contacts + 1);
    const saved = readFileSync(session);
    assert(saved.length > previous.length && saved.subarray(0, previous.length).equals(previous),
      "successful resume did not append to the same session");
  } finally {
    plan = undefined;
    await stop(client.child);
  }
}

async function departedOwner() {
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", "await new Response(Bun.stdin.stream()).text()"],
    cwd: root, env, stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  try {
    const record = owner(child.pid, startId(child.pid));
    child.stdin.end();
    assert.equal(await bounded("synthetic holder exit", child.exited), 0);
    assert(!child.signalCode, "synthetic holder did not exit normally");
    return record;
  } finally {
    await stop(child);
  }
}

try {
  assert(padding > 0, "canonical /tmp location is too long for the 55-byte fixture");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(sessions, { mode: 0o700 });
  mkdirSync(leaseRoot, { mode: 0o700 });
  writeFileSync(session, JSON.stringify({
    type: "session", version: 3, id: "demo", timestamp: new Date().toISOString(), cwd: root,
  }) + "\n", { flag: "wx", mode: 0o600 });
  assert.equal(realpathSync(session), session);
  assert.equal(Buffer.byteLength(session, "utf8"), 55);
  assert.equal(lstatSync(home).mode & 0o777, 0o700);

  server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 32768, idleTimeout: 15,
    async fetch(request) {
      calls++;
      try {
        const current = plan;
        assert(current, "unexpected provider request");
        assert.equal(request.method, "POST");
        assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
        assert(!request.headers.has("authorization"), "fixture request inherited authorization");
        const data = await request.json();
        assert.equal(data.model, "unit");
        assert.equal(data.messages.at(-1).role, "user");
        assert(JSON.stringify(data.messages.at(-1).content).includes(current.prompt), "wrong fixture prompt");
        checkOwner(current.pid);
        current.arrived();
        await current.gate;
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      } catch (error) {
        providerFailure = error;
        return new Response("fixture rejected request", { status: 400 });
      }
    },
  });

  const initial = readFileSync(session);
  const ownId = startId(process.pid);
  publish(JSON.stringify(owner(process.pid, ownId)) + "\n");
  const liveOwner = readFileSync(ownerFile);
  const liveNames = inventory();
  await refused("fake-live-refusal", process.pid);
  unchanged(initial, liveOwner, liveNames);
  rmSync(lease, { recursive: true });

  publish(JSON.stringify(await departedOwner()) + "\n");
  await resumed("dead-holder-recovered");
  const wrongStart = "proc:" + (BigInt(ownId.slice(5)) + 1n);
  publish(JSON.stringify(owner(process.pid, wrongStart)) + "\n");
  await resumed("mismatched-start-recovered");

  publish('{"version":1,"token":\n');
  const broken = readFileSync(ownerFile);
  const malformedBaseline = readFileSync(session);
  const malformedNames = inventory();
  await refused("malformed-published-owner");
  unchanged(malformedBaseline, broken, malformedNames);
  rmSync(lease, { recursive: true });

  // A crash can leave a synced owner before the lease rename, or a
  // staged header before the first transcript rename. Both have an ID
  // the next session will never choose.
  const dead = await departedOwner();
  const debris = (kind: "candidate" | "header" | "live" | "foreign" | "saved" | "mismatch" | "extra" | "link" | "busy") => {
    const who = kind === "live" ? owner(process.pid, ownId) : dead;
    const token = kind === "foreign" ? crypto.randomUUID() : crypto.randomUUID().replaceAll("-", "");
    const path = join(sessions, crypto.randomUUID().replace(/-4/, "-7") + ".jsonl");
    const key = createHash("sha256").update(path).digest("hex");
    const suffix = ".candidate-" + who.pid + "-codedive-" + who.processStartId.slice(5) + "-" + token;
    const dir = join(leaseRoot, key + ".lock" + (kind === "candidate" ? suffix : ""));
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ version: 1, token, pid: who.pid,
      processStartId: who.processStartId, sessionPath: kind === "mismatch" ? session : path,
      createdAt: who.createdAt }) + "\n", { mode: 0o600 });
    if (kind === "saved") writeFileSync(path, "published", { mode: 0o600 });
    if (kind === "extra") writeFileSync(join(dir, "unrelated"), "keep");
    if (kind === "busy") mkdirSync(dir + ".guard", { mode: 0o700 });
    if (kind === "link") symlinkSync(session, join(dir, "codedive-header.new"));
    else if (kind !== "candidate") writeFileSync(join(dir, "codedive-header.new"), "in progress", { mode: 0o600 });
    return dir;
  };
  const orphaned = [debris("candidate"), debris("header")];
  const retained = [debris("live"), debris("foreign"), debris("saved"), debris("mismatch"),
    debris("extra"), debris("link"), debris("busy")];
  const before = retained.map(d => readdirSync(d).sort().map(f => [f, readFileSync(join(d, f), "utf8")]));
  await resumed("reclaim-unpublished");
  for (const dir of orphaned) assert(!existsSync(dir), "unpublished dead owner survived");
  // The symlink points at the active transcript, whose contents just grew.
  for (const [i, dir] of retained.entries()) {
    assert.deepEqual(readdirSync(dir).sort(), before[i].map(([name]) => name));
    for (const [name, bytes] of before[i]) {
      const file = join(dir, name);
      if (dir === retained[5] && name === "codedive-header.new") assert(lstatSync(file).isSymbolicLink());
      else assert.equal(readFileSync(file, "utf8"), bytes);
    }
  }

  const seen = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const prior = calls;
  const holder = launch("held-writer");
  try {
    plan = { prompt: "held-writer", pid: holder.child.pid, arrived: () => seen.resolve(), gate: release.promise };
    await bounded("real holder reached gated provider", seen.promise);
    checkOwner(holder.child.pid);
    const during = readFileSync(session);
    const currentOwner = readFileSync(ownerFile);
    const currentNames = inventory();
    const deadline = performance.now() + 10000;
    const rounds = flag === "--extended" ? 100 : 1;
    for (let i = 0; i < rounds; i++) {
      assert(alive(holder.child), "real writer exited before release");
      const remaining = deadline - performance.now();
      assert(remaining > 0, "refusal exercise exceeded the provider hold budget");
      await refused("blocked-writer-" + i, holder.child.pid, Math.min(4000, remaining));
      unchanged(during, currentOwner, currentNames);
    }
    assert(alive(holder.child), "real writer did not wait for response release");
    release.resolve();
    complete(await bounded("gated writer finish", holder.result));
    assert.equal(calls, prior + 1, "contender sent a provider request");
    const final = readFileSync(session);
    assert(final.length > during.length && final.subarray(0, during.length).equals(during), "holder did not append");
    assert(!final.includes("blocked-writer-"), "a refused prompt entered the session");
    console.log("PASS " + basename(lease) + " with live/stale/malformed owners and " + rounds + " real refusals");
  } finally {
    release.resolve();
    plan = undefined;
    await stop(holder.child);
  }
} finally {
  try {
    if (server) await bounded("close fixture loopback listener", Promise.resolve(server.stop(true)), 3000);
  } finally {
    if (cleanupSafe) rmSync(root, { recursive: true });
    else console.error("Preserved fixture after incomplete cleanup at " + root);
  }
}
