// Run as the direct command in a disposable Linux x86-64 container with --init.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";

const binary = Bun.argv[2];
assert(process.platform === "linux" && process.arch === "x64" && binary &&
  isAbsolute(binary) && Bun.argv.length === 3, "usage: bun owner.ts /absolute/path/to/sys_probe");
assert(process.pid > 1 && process.ppid === 1 &&
  /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"),
  "run directly under a private PID namespace init, such as docker run --init");

function readWhilePresent<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function identity(pid: number) {
  const stat = readWhilePresent(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (stat === undefined) return;
  const end = stat.lastIndexOf(") ");
  assert(stat.startsWith(pid + " (") && end > 0, "invalid proc stat");
  // The fields after comm start at 3. State, PPID, PGRP and starttime are 3, 4, 5 and 22.
  const tail = stat.slice(end + 2).trim().split(/\s+/);
  assert([tail[1], tail[2], tail[19]].every(field => /^\d+$/.test(field)), "invalid proc identity");
  return { pid, comm: stat.slice(String(pid).length + 2, end),
    state: tail[0], parent: Number(tail[1]), group: Number(tail[2]), start: tail[19] };
}

type Identity = NonNullable<ReturnType<typeof identity>>;
const dead = (row: Identity) => ["Z", "X", "x"].includes(row.state);
const key = (row: Identity) => row.pid + ":" + row.start;
const image = (pid: number) => readWhilePresent(() => readlinkSync("/proc/" + pid + "/exe"));

function processes(): Identity[] {
  return readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).map(name => identity(Number(name)))
    .filter((row): row is Identity => row !== undefined);
}

function liveProcess(pid: number): Identity {
  assert(Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff, "invalid fixture PID");
  const row = identity(pid);
  assert(row && !dead(row), "fixture process disappeared before the owner was killed");
  return row;
}

function ignoresTerm(pid: number) {
  const status = readFileSync("/proc/" + pid + "/status", "utf8");
  const mask = /^SigIgn:\s*([0-9a-f]+)$/mi.exec(status)?.[1];
  assert(mask && (BigInt("0x" + mask) & (1n << 14n)) !== 0n, "workload did not ignore SIGTERM");
}

async function bounded<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function readiness(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    assert(!done, "sys_probe exited before reporting three groups");
    text += decoder.decode(value, { stream: true });
    assert(text.length <= 512, "excess readiness output");
    const lines = text.split("\n");
    if (lines.length < 4) continue;
    assert.equal(lines.length, 4, "unexpected readiness lines");
    assert.equal(lines.pop(), "", "readiness had unexpected trailing output");
    return lines.map(line => {
      const match = /^owned ([1-9]\d*) ([1-9]\d*)$/.exec(line);
      assert(match, "expected an owned leader and child");
      return { leader: Number(match[1]), child: Number(match[2]) };
    });
  }
}

const before = new Set(processes().map(key));
const root = mkdtempSync("/tmp/codedive-owner-");
let child: ReturnType<typeof launch> | undefined;
let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let killSent = false;

function launch() {
  return Bun.spawn([binary, "orphan"], {
    cwd: root, env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C" },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
}

try {
  child = launch();
  reader = child.stdout.getReader();
  const owner = liveProcess(child.pid);
  assert.equal(owner.parent, process.pid, "sys_probe must be the fixture body's direct child");
  const ready = await bounded(readiness(reader), 6000, "three workload readiness records");
  const groups = ready.map(({ leader, child: sleeper }) => {
    const leaderRow = liveProcess(leader), sleeperRow = liveProcess(sleeper), monitor = liveProcess(leaderRow.parent);
    assert.equal(monitor.parent, owner.pid, "leader requires its own direct monitor");
    assert(leaderRow.group === leader && sleeperRow.group === leader && monitor.group !== leader &&
      sleeperRow.parent === leader, "expected a private process group with one sleeping child");
    ignoresTerm(leader);
    ignoresTerm(sleeper);
    const executable = image(monitor.pid);
    assert(executable, "could not identify the live monitor executable");
    return { leaderRow, sleeperRow, monitor, executable };
  });

  const members = groups.flatMap(({ leaderRow, sleeperRow, monitor }) => [leaderRow, sleeperRow, monitor]);
  assert.equal(new Set([owner, ...members].map(row => row.pid)).size, 10, "expected distinct workload and monitor PIDs");
  assert([owner, ...members].every(row => key(liveProcess(row.pid)) === key(row)), "fixture PID changed before SIGKILL");
  const leaders = new Map(groups.map(({ leaderRow }) => [leaderRow.pid, leaderRow]));
  const monitorImages = new Set(groups.map(row => row.executable));
  const monitorNames = new Set(groups.map(row => row.monitor.comm));
  const tracked = new Set([owner, ...members].map(key));

  const deadline = performance.now() + 6000;
  child.kill("SIGKILL");
  killSent = true;
  await bounded(child.exited, Math.max(1, deadline - performance.now()), "owner reaping");
  assert.equal(child.signalCode, "SIGKILL", "owned sys_probe did not die by SIGKILL");
  for (;;) {
    const current = new Map(processes().map(row => [row.pid, row]));
    const remaining = [...current.values()].filter(row => {
      if (tracked.has(key(row))) return true;
      if (before.has(key(row))) return false;
      const leader = leaders.get(row.group), reused = current.get(row.group);
      if (leader && (!reused || reused.start === leader.start)) return true;
      const executable = image(row.pid);
      return executable === undefined ? dead(row) && monitorNames.has(row.comm) : monitorImages.has(executable);
    });
    const left = deadline - performance.now();
    assert(left >= 0, "unreaped group or monitor at deadline " + remaining.map(row => row.pid + "/" + row.state).join(", "));
    if (remaining.length === 0) break;
    await Bun.sleep(Math.min(25, left));
  }
  console.log("PASS owner SIGKILL reaped three process groups and three independent monitors within 6 seconds");
} finally {
  try {
    if (child && !killSent && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    if (child) await bounded(child.exited, 1500, "fixture child closeout");
  } finally {
    child?.unref();
    try { if (reader) await bounded(reader.cancel(), 1000, "fixture stdout closeout"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}
