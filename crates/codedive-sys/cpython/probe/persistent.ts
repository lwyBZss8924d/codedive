// Run directly under Linux container init with a private PID namespace and loopback only.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const paths = Bun.argv.slice(2);
const boundaryMode = paths.at(-1) === "--boundary";
if (boundaryMode) paths.pop();
assert(process.platform === "linux" && process.arch === "x64" && process.ppid === 1 &&
  paths.length === 3 && paths.every(isAbsolute),
  "usage under --init: bun persistent.ts /abs/codedive /abs/python3.11 /abs/plugin [--boundary]");
assert(/^(?:docker-init|tini(?:-static)?)$/.test(readFileSync("/proc/1/comm", "utf8").trim()));
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "expected loopback-only fixture network");
const [binary, python, library] = paths.map(path => realpathSync(path));
const tag = ".cpython-311-x86_64-linux-gnu.so", site = join(library, "sitecustomize" + tag),
  module = join(library, "child", "rlm" + tag), shell = realpathSync("/bin/bash");
const inode = (path: string) => {
  const m = statSync(path, { bigint: true });
  return m.dev + ":" + m.ino;
};
assert([binary, python, shell, site, module].every(path => lstatSync(path).isFile()));
assert.equal(inode(site), inode(module), "expected native CPython bridge hard links");

const root = realpathSync(mkdtempSync("/tmp/cd-s30-"));
const project = join(root, "project"), home = join(root, "state"), launchFile = join(project, "launches");
const shellImage = inode(shell), model = "fixture-s30";
const flags = { flag: "wx", mode: 0o600 } as const;
const env = { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, SHELL: shell,
  PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };

function available<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
type Process = { pid: number; birth: string; parent: number; state: string };
function proc(pid: number): Process | undefined {
  const raw = available(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(end !== -1 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]), "invalid process identity");
  return { pid, birth: fields[19], parent: Number(fields[1]), state: fields[0] };
}
const sameBirth = (before: Process) => proc(before.pid)?.birth === before.birth;
function running(before: Process) {
  const after = proc(before.pid);
  return after?.birth === before.birth && !/[ZXx]/.test(after.state);
}
function liveShell(pid: number): Process {
  assert(Number.isSafeInteger(pid) && pid > 1);
  const child = proc(pid);
  assert(child && !/[ZXx]/.test(child.state) &&
    inode("/proc/" + pid + "/exe") === shellImage &&
    realpathSync("/proc/" + pid + "/cwd") === project && sameBirth(child), "expected a live fixture Bash");
  return child;
}

const shellA = [
  "umask 077", "printf 'A %s\\n' \"$$\" >> ./launches", "printf 'A 0\\n'",
  "for ((i = 1; i <= 240; i++)); do",
  "  if [[ -f ./release-a ]]; then printf 'A done\\n'; exit 23; fi",
  "  sleep 0.25", "  printf 'A %s\\n' \"$i\"", "done", "printf 'A watchdog\\n'; exit 91",
].join("\n");
const shellB = [
  "umask 077", "printf 'B %s\\n' \"$$\" >> ./launches", "printf 'B ready\\n'",
  "for ((i = 1; i <= 240; i++)); do",
  "  if [[ -f ./release-b ]]; then printf 'B fixture cleanup\\n'; exit 24; fi",
  "  sleep 0.25", "done", "printf 'B watchdog\\n'; exit 92",
].join("\n");
const boot = [
  "import asyncio, json, rlm",
  "assert rlm.persistent_shells() == []",
  "a = bash(" + JSON.stringify(shellA) + ", persistent=True)",
  "b = rlm.bash(" + JSON.stringify(shellB) + ", persistent=True)",
  "def snapshot(job, output):",
  "    assert job.running is True and job.poll() is None",
  "    return dict(handle=job.handle, pid=job.pid, output=output)",
  "for _ in range(120):",
  "    out_a, out_b = a.output(), b.output()",
  "    if len(out_a.splitlines()) >= 4 and out_a.endswith('\\n') and out_b == 'B ready\\n': break",
  "    await asyncio.sleep(0.05)",
  "else: raise AssertionError('fixture shells did not reach their initial markers')",
  "print(json.dumps(dict(a=snapshot(a, out_a), b=snapshot(b, out_b))))",
].join("\n");

type Snapshot = { handle: string; pid: number; output: string };
type Pair = { a: Snapshot; b: Snapshot };
function observed(result: string): Pair {
  const pair = JSON.parse(result) as Pair;
  for (const item of [pair.a, pair.b]) {
    assert(typeof item.handle === "string" && item.handle.length > 0 && item.handle.length <= 4096 &&
      Number.isSafeInteger(item.pid) && item.pid > 1 && typeof item.output === "string");
  }
  assert(pair.a.handle !== pair.b.handle && pair.a.pid !== pair.b.pid);
  assert.equal(pair.b.output, "B ready\n");
  return pair;
}
function ticks(output: string, complete = false): number {
  assert(output.endsWith("\n"));
  const lines = output.slice(0, -1).split("\n");
  if (complete) assert.equal(lines.pop(), "A done");
  assert(lines.length >= 4 && lines.every((line, index) => line === "A " + index), "shell output has a gap or duplicate");
  return lines.length;
}
function launches(a: number, b: number) {
  assert(lstatSync(launchFile).isFile() && statSync(launchFile).size <= 128);
  assert.deepEqual(readFileSync(launchFile, "utf8").trimEnd().split("\n").sort(), ["A " + a, "B " + b],
    "expected one launch per fixture command");
}

function isolation(pair: Pair) {
  return [
    "import rlm",
    "assert rlm.persistent_shells() == []",
    "for handle in " + JSON.stringify([pair.a.handle, pair.b.handle]) + ":",
    "    for action in ('bash_poll', 'bash_kill'):",
    "        try: rlm.host_request_sync(action, {'handle': handle})",
    "        except RuntimeError: pass",
    "        else: raise AssertionError('foreign session used a persistent handle')",
    "assert rlm.persistent_shells() == []",
    "print('ISOLATED')",
  ].join("\n");
}
function resume(pair: Pair, minimum: number) {
  return [
    "import asyncio, json, rlm",
    "items = rlm.persistent_shells()",
    "assert len(items) == 2 and all(isinstance(item, rlm.BashHandle) for item in items)",
    "by_id = {item.handle: item for item in items}",
    "a, b = by_id[" + JSON.stringify(pair.a.handle) + "], by_id[" + JSON.stringify(pair.b.handle) + "]",
    "def snapshot(job, output):",
    "    assert job.running is True and job.poll() is None",
    "    return dict(handle=job.handle, pid=job.pid, output=output)",
    "for _ in range(120):",
    "    out_a = a.output()",
    "    if len(out_a.splitlines()) >= " + minimum + " and out_a.endswith('\\n'): break",
    "    await asyncio.sleep(0.05)",
    "else: raise AssertionError('resumed handle did not observe later output')",
    "print(json.dumps(dict(a=snapshot(a, out_a), b=snapshot(b, b.output()))))",
  ].join("\n");
}
const finish = [
  "result_a = a.poll()",
  "assert isinstance(result_a, rlm.BashResult) and result_a.running is False and a.running is False",
  "assert result_a.output == a.output()",
  "assert b.running is True and b.poll() is None",
  "assert b.kill() is None",
  "for _ in range(120):",
  "    if not b.running: break",
  "    await asyncio.sleep(0.05)",
  "else: raise AssertionError('killed shell still running')",
  "result_b = b.poll()",
  "assert isinstance(result_b, rlm.BashResult) and result_b.running is False",
  "print(json.dumps(dict(a=result_a.output, code_a=result_a.exit_code, b=result_b.output, code_b=result_b.exit_code)))",
].join("\n");

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: Call[]; stopReason?: string;
  isError?: boolean; toolCallId?: string; toolName?: string };
type Turn = { prompt: string; call: Call; answer: string; count: number; output?: string };
type Ready = { socket: string; id: string; activeSessionId: string; pid: number };
type Worker = { child: ReturnType<typeof Bun.spawn>; identity?: Process; ready?: Ready };
let active: Turn | undefined, fault: unknown, posts = 0;
const workers: Worker[] = [], shells: Process[] = [];
const line = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function stream(reply: string | Call) {
  const delta = typeof reply === "string" ? { content: reply } : { tool_calls: [{ index: 0, ...reply }] };
  return new Response(line({ id: "s30", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    line({ choices: [{ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
async function bounded<T>(completion: Promise<T>, label: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([completion, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function wait(label: string, predicate: () => boolean, ms = 18000) {
  const end = performance.now() + ms;
  for (;;) {
    if (fault) throw fault;
    if (predicate()) return;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(20);
  }
}
async function readyLine(stdout: ReadableStream<Uint8Array>): Promise<Ready> {
  const input = stdout.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  try {
    for (;;) {
      const chunk = await input.read();
      assert(!chunk.done, "worker exited before readiness");
      text += decoder.decode(chunk.value, { stream: true });
      assert(text.length <= 8192);
      const at = text.indexOf("\n");
      if (at >= 0) return JSON.parse(text.slice(0, at));
    }
  } finally { input.releaseLock(); }
}

async function command(ready: Ready, type: "prompt" | "shutdown", text?: string) {
  const peer = createConnection({ path: ready.socket });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    return await bounded(new Promise<number>((resolve, reject) => {
      let pending = "";
      let snapshotBytes = 0;
      peer.once("error", reject);
      peer.once("close", () => reject(new Error("socket closed before " + type)));
      const accepted = type === "prompt" ? "accepted" : "closing";
      peer.on("data", (bytes: Uint8Array) => {
        try {
          pending += decoder.decode(bytes, { stream: true });
          assert(pending.length <= 1024 * 1024);
          const rows = pending.split("\n");
          pending = rows.pop()!;
          for (const raw of rows) {
            const row = JSON.parse(raw);
            // A snapshot can span several flushes. Send exactly once, only
            // after decoding the initial frame from the intended worker.
            if (!snapshotBytes) {
              assert(row.type === "snapshot" && row.pid === ready.pid && row.id === ready.id);
              snapshotBytes = Buffer.byteLength(raw) + 1;
              peer.write(JSON.stringify({ type, text }) + "\n", error => { if (error) reject(error); });
              continue;
            }
            if (row.seq === undefined && row.type === accepted) resolve(snapshotBytes);
            else if (row.seq === undefined && ["error", "queued"].includes(row.type))
              throw new Error("fixture socket rejected " + type);
          }
        } catch (error) { reject(error); }
      });
    }), type, 4500);
  } finally {
    peer.destroy();
  }
}

const logPath = (ready: Ready) => join(home, "sessions", ready.id + ".jsonl");
function history(ready: Ready): Message[] {
  const bytes = readFileSync(logPath(ready));
  if (bytes.at(-1) !== 10) return [];
  assert(bytes.length <= 512 * 1024);
  const rows = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd().split("\n").map(value => JSON.parse(value));
  assert(rows[0]?.type === "session" && rows[0].version === 3 && rows[0].id === ready.id && rows[0].cwd === project);
  return rows.filter(row => row.type === "message").map(row => row.message);
}
function text(value: unknown): string {
  assert(Array.isArray(value));
  return value.filter(part => part.type === "text").map(part => part.text).join("\n");
}
async function turn(ready: Ready, name: string, code: string, tool = "python_repl"): Promise<string> {
  assert(active === undefined);
  const call: Call = { id: "fixture-" + name, type: "function",
    function: { name: tool, arguments: tool === "python_repl" ? JSON.stringify({ code }) : code } };
  const item = active = { prompt: "Run fixture " + name, call, answer: "Finished " + name, count: 0 } as Turn;
  try {
    await command(ready, "prompt", item.prompt);
    await wait(item.answer, () => history(ready).some(row =>
      row.role === "assistant" && row.stopReason === "stop" && text(row.content) === item.answer));
    assert.equal(item.count, 2);
    assert(typeof item.output === "string");
    const saved = history(ready).filter(row => row.role === "toolResult" && row.toolCallId === call.id);
    assert.equal(saved.length, 1);
    assert(saved[0].isError === false && saved[0].toolName === tool, name + " failed: " + item.output.slice(-840));
    assert.equal(text(saved[0].content), item.output);
    return item.output;
  } finally { active = undefined; }
}

let server: ReturnType<typeof Bun.serve> | undefined;
async function start(id?: string) {
  const child = Bun.spawn([binary, "session", "serve", "--offline", "--base-url",
    "http://127.0.0.1:" + server!.port + "/v1", "--model", model, ...(id ? ["--resume", id] : [])],
  { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const worker: Worker = { child, identity: proc(child.pid) };
  workers.push(worker);
  assert(worker.identity?.parent === process.pid);
  const ready = await bounded(readyLine(child.stdout), "worker readiness", 7500);
  assert(ready.pid === child.pid && ready.id === ready.activeSessionId && /^[a-z0-9-]{5,80}$/.test(ready.id) &&
    (!id || ready.id === id) && dirname(ready.socket) === home && /^chat-[0-9a-f]{64}\.sock$/.test(basename(ready.socket)) &&
    lstatSync(ready.socket).isSocket());
  worker.ready = ready;
  return { child, ready };
}
async function stop(worker: { child: Worker["child"]; ready: Ready }) {
  const bytes = await command(worker.ready, "shutdown");
  assert.equal(await bounded(worker.child.exited, "graceful worker shutdown", 7500), 0);
  return bytes;
}
function release(which: "a" | "b" | BoundarySlot | "boundary-extra") {
  try { writeFileSync(join(project, "release-" + which), "", flags); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}
async function quiet(expected: number) {
  const end = performance.now() + 2200;
  await wait("no background completion POST", () => {
    assert.equal(posts, expected, "persistent shell woke a provider turn");
    return performance.now() >= end;
  }, 4000);
}

const boundaryCap = 2 * 1024 * 1024, boundaryHead = 524_288, boundarySentinel = "UNIQUE_AT_BOUNDARY";
const boundaryMarker = "\n[... persistent shell output limit reached ...]\n";
const boundaryDigest = "c097add28a3f7ee839710d6bd9f36812bb6b3ce32f43d611daaa5e2b2f4bef98";
const boundarySlots = ["boundary-exact", "boundary-overflow"] as const;
type BoundarySlot = typeof boundarySlots[number];
type BoundaryRow = { handle: string; pid: number; raw: number; retained: number; rendered: number;
  markers: number; sentinelOffset: number; sha256: string; running: boolean; code: number | null };
type BoundaryRows = Record<BoundarySlot, BoundaryRow>;

function boundaryShell(slot: BoundarySlot) {
  const over = slot === "boundary-overflow";
  return [
    "set -euo pipefail", "umask 077", "printf '" + slot + " %s\\n' \"$$\" >> ./launches",
    "head -c " + boundaryHead + " /dev/zero | tr '\\000' 'A'",
    "printf '%s' '" + boundarySentinel + "'",
    "head -c " + (boundaryCap - boundaryHead - boundarySentinel.length) + " /dev/zero | tr '\\000' 'B'",
    "extra=0", "for ((i = 0; i < 720; i++)); do",
    ...(over ? [
      "  if [[ $extra == 0 && -f ./release-boundary-extra ]]; then",
      "    printf Z", "    extra=1", "  fi",
    ] : []),
    "  if [[ -f ./release-" + slot + " ]]; then",
    ...(over ? ["    [[ $extra == 1 ]]"] : []),
    "    exit 0", "  fi", "  sleep 0.25", "done", "exit 90",
  ].join("\n");
}
const pyBoundary = [
  "import asyncio, hashlib, json, rlm",
  "def raw(handle):",
  "    return rlm.host_request_sync('bash_poll', {'handle': handle})",
  "def expect_output(view, over):",
  "    data = view.encode('utf-8')",
  "    marker = " + JSON.stringify(boundaryMarker) + ".encode('ascii')",
  "    want = b'A' * 524288 + b'UNIQUE_AT_BOUNDARY' + b'B' * 1572846",
  "    assert len(want) == 2097152 and len(marker) == 49",
  "    assert len(data) == len(want) + (len(marker) if over else 0), ('retained plus marker', len(data), over)",
  "    assert data[:2097152] == want, ('retained bytes', data.find(b'UNIQUE_AT_BOUNDARY'))",
  "    assert data[2097152:] == (marker if over else b'') and data.count(marker) == int(over)",
  "    assert b'bytes dropped]' not in data and data.find(b'UNIQUE_AT_BOUNDARY') == 524288",
  "    return dict(retained=len(want), rendered=len(data), markers=data.count(marker),",
  "                sentinelOffset=data.find(b'UNIQUE_AT_BOUNDARY'), sha256=hashlib.sha256(data[:2097152]).hexdigest())",
  "async def inspect(handle, pid, live, over, job=None):",
  "    total = 2097152 + int(over)",
  "    for _ in range(180):",
  "        record = raw(handle)",
  "        if record['bytes'] >= total and record['running'] is live: break",
  "        await asyncio.sleep(0.05)",
  "    else: raise AssertionError(('missing boundary state', record['bytes'], record['running'], total, live))",
  "    assert record['handle'] == handle and record['pid'] == pid and record['persistent'] is True",
  "    assert record['bytes'] == total and record['bytes_exact'] is True, ('actual raw byte count', record['bytes'], total)",
  "    assert record['exit_code'] == (None if live else 0)",
  "    summary = expect_output(record['output'], over)",
  "    if job is not None:",
  "        assert isinstance(job, rlm.BashHandle) and job.handle == handle and job.pid == pid",
  "        assert job.output() == record['output'], 'handle output differed from native bash_poll'",
  "        checked = job.poll()",
  "        if live: assert checked is None",
  "        else:",
  "            assert isinstance(checked, rlm.BashResult) and checked.running is False and checked.exit_code == 0",
  "            assert checked.output == record['output'], 'terminal handle poll lost retained output'",
  "    return dict(handle=handle, pid=pid, raw=record['bytes'], running=record['running'], code=record['exit_code'], **summary)",
].join("\n");

function boundaryBoot() {
  return pyBoundary + "\n" + [
    "async def fixture():",
    "    assert rlm.persistent_shells() == []",
    "    exact = bash(" + JSON.stringify(boundaryShell("boundary-exact")) + ", persistent=True)",
    "    over = rlm.bash(" + JSON.stringify(boundaryShell("boundary-overflow")) + ", persistent=True)",
    "    return {'boundary-exact': await inspect(exact.handle, exact.pid, True, False, exact),",
    "            'boundary-overflow': await inspect(over.handle, over.pid, True, False, over)}",
    "print(json.dumps(await fixture()))",
  ].join("\n");
}
function boundaryInspect(handles: BoundaryRows, live: boolean, overflow: boolean,
  source: "discover" | "remember" | "held" | "raw" = "discover") {
  const saved = Object.fromEntries(boundarySlots.map(slot => [slot, [handles[slot].handle, handles[slot].pid]]));
  return pyBoundary + "\n" + [
    "async def fixture():",
    "    expected = " + JSON.stringify(saved),
    ...(source === "discover" || source === "remember" ? [
      "    jobs = {job.handle: job for job in rlm.persistent_shells()}",
    ] : source === "held" ? ["    jobs = boundary_handles"] : []),
    ...(source !== "raw" ? [
      "    assert set(jobs) == {handle for handle, _ in expected.values()}",
      "    assert all(isinstance(jobs[handle], rlm.BashHandle) and jobs[handle].pid == pid",
      "               for handle, pid in expected.values())",
    ] : []),
    ...(source === "remember" ? ["    global boundary_handles", "    boundary_handles = jobs"] : []),
    ...(live ? [] : ["    assert rlm.persistent_shells() == []"]),
    "    return {slot: await inspect(handle, pid, " + (live ? "True" : "False") + ", " +
      (overflow ? "slot == 'boundary-overflow'" : "False") + ", " +
      (source !== "raw" ? "jobs[handle]" : "None") + ") for slot, (handle, pid) in expected.items()}",
    "print(json.dumps(await fixture()))",
  ].join("\n");
}
function checkedBoundary(output: string, live: boolean, over: boolean, prior?: BoundaryRows) {
  const result = JSON.parse(output) as BoundaryRows;
  assert.deepEqual(Object.keys(result).sort(), [...boundarySlots].sort());
  for (const slot of boundarySlots) {
    const row = result[slot], truncated = Number(over && slot === "boundary-overflow");
    assert(/^ps-[a-f0-9]{32}$/.test(row.handle) && Number.isSafeInteger(row.pid) && row.pid > 1);
    if (prior) assert(row.handle === prior[slot].handle && row.pid === prior[slot].pid);
    assert.deepEqual({ raw: row.raw, retained: row.retained, rendered: row.rendered, markers: row.markers,
      sentinelOffset: row.sentinelOffset, sha256: row.sha256, running: row.running, code: row.code },
    { raw: boundaryCap + truncated, retained: boundaryCap, rendered: boundaryCap + boundaryMarker.length * truncated,
      markers: truncated, sentinelOffset: boundaryHead, sha256: boundaryDigest, running: live, code: live ? null : 0 });
  }
  assert(result["boundary-exact"].handle !== result["boundary-overflow"].handle &&
    result["boundary-exact"].pid !== result["boundary-overflow"].pid);
  return result;
}
function boundaryLaunches(rows: BoundaryRows) {
  assert(lstatSync(launchFile).isFile() && statSync(launchFile).size <= 128);
  assert.deepEqual(readFileSync(launchFile, "utf8").trimEnd().split("\n").sort(),
    boundarySlots.map(slot => slot + " " + rows[slot].pid));
}
function checkedModelBoundary(output: string, row: BoundaryRow, overflow: boolean) {
  const model = JSON.parse(output);
  assert(model.handle === row.handle && model.pid === row.pid && model.bytes === row.raw && model.bytes_exact === true &&
    model.running === false && model.exit_code === 0 && typeof model.output === "string");
  assert(model.output.length < 70_000 && model.output.startsWith("A".repeat(49_152)) &&
    /\n\.\.\. \[\d+ bytes dropped\] \.\.\.\nB/.test(model.output), "direct model poll lost its shorter view");
  assert.equal(model.output.split(boundaryMarker).length - 1, Number(overflow));
  assert(!model.output.includes(boundarySentinel) && !model.output.includes("Z"));
}

async function boundaryCase() {
  const firstWorker = await start();
  const first = checkedBoundary(await turn(firstWorker.ready, "boundary-start", boundaryBoot()), true, false);
  const owners = boundarySlots.map(slot => liveShell(first[slot].pid));
  shells.push(...owners);
  boundaryLaunches(first);

  await stop(firstWorker);
  assert(owners.every(running));
  const journal = logPath(firstWorker.ready), inodeBefore = inode(journal), prefix = readFileSync(journal);
  const reopenAtCap = await start(firstWorker.ready.id);
  assert.equal(reopenAtCap.ready.socket, firstWorker.ready.socket);
  checkedBoundary(await turn(reopenAtCap.ready, "boundary-reopen-at-cap", boundaryInspect(first, true, false)), true, false, first);
  assert(owners.every(running));
  release("boundary-extra");
  checkedBoundary(await turn(reopenAtCap.ready, "boundary-live-over", boundaryInspect(first, true, true)), true, true, first);
  await stop(reopenAtCap);

  assert(owners.every(running));
  const reopenOver = await start(firstWorker.ready.id);
  checkedBoundary(await turn(reopenOver.ready, "boundary-reopen-over", boundaryInspect(first, true, true, "remember")),
    true, true, first);
  for (const slot of boundarySlots) release(slot);
  await wait("boundary shells reaped", () => owners.every(owner => !sameBirth(owner)), 8500);
  const finished = checkedBoundary(await turn(reopenOver.ready, "boundary-finish", boundaryInspect(first, false, true, "held")),
    false, true, first);
  await stop(reopenOver);

  const reopenedCompleted = await start(firstWorker.ready.id);
  checkedBoundary(await turn(reopenedCompleted.ready, "boundary-reopen-completed", boundaryInspect(first, false, true, "raw")),
    false, true, first);
  for (const slot of boundarySlots) {
    checkedModelBoundary(await turn(reopenedCompleted.ready, "model-" + slot, JSON.stringify({ handle: first[slot].handle }),
      "bash_poll"), finished[slot], slot === "boundary-overflow");
  }
  await quiet(16);
  const finalSnapshotBytes = await stop(reopenedCompleted);
  assert(finalSnapshotBytes > 64 * 1024, "expected a multi-flush shutdown snapshot");
  assert.equal(posts, 16);
  assert.equal(inode(journal), inodeBefore);
  assert(readFileSync(journal).subarray(0, prefix.length).equals(prefix));
  boundaryLaunches(first);
  assert(owners.every(owner => !sameBirth(owner)));
  return { providerPosts: posts, shellLaunches: 2, cap: boundaryCap, exactBytes: finished["boundary-exact"].raw,
    overflowBytes: finished["boundary-overflow"].raw, markers: [0, 1], retainedSha256: boundaryDigest,
    liveRediscovery: true, completeReopen: true, directModelView: true, finalSnapshotBytes };
}

let complete = false;
try {
  for (const dir of [project, home]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"), JSON.stringify({
    cell: { python, library }, tools: { allowShell: true, deny: ["echo", "list_files", "read_file"], maxRequests: 4 },
  }), flags);
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      posts++;
      const item = active;
      assert(item && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"), "unsolicited or invalid POST");
      const body = await request.json();
      assert(body.model === model && body.stream === true && body.tools.some((tool: { function: { name: string } }) =>
        tool.function.name === "python_repl"));
      const messages: Message[] = body.messages;
      // The first restored cell also delivers an explicit variable-recovery
      // note. Neither live process handle is a serialized Python value.
      if (item.count === 1 && item.prompt === "Run fixture reopen") {
        const note = messages.pop();
        assert(note?.role === "user" && typeof note.content === "string" &&
          /^Restored [0-9]+ Python variables\./.test(note.content) &&
          note.content.includes("a (unsupported-type)") && note.content.includes("b (unsupported-type)"),
          "missing recovery note for non-serializable handles");
      }
      if (boundaryMode && item.count === 1) {
        const last = messages.at(-1);
        if (last?.role === "user" && typeof last.content === "string" &&
            /^Restored [0-9]+ Python variables\./.test(last.content)) messages.pop();
      }
      const last = messages.at(-1);
      if (++item.count === 1) {
        assert(last?.role === "user" && last.content === item.prompt);
        return stream(item.call);
      }
      assert.equal(item.count, 2, "extra explicit-turn POST");
      assert(last?.role === "tool" && last.tool_call_id === item.call.id && typeof last.content === "string",
        JSON.stringify({ prompt: item.prompt, last: messages.slice(-2) }).slice(-950));
      assert.equal(messages.at(-2)?.role, "assistant");
      assert.deepEqual(messages.at(-2)?.tool_calls, [item.call], "callback request changed");
      item.output = last.content;
      return stream(item.answer);
    } catch (error) {
      fault ??= error;
      return new Response("synthetic provider assertion failed", { status: 500 });
    }
  } });

  if (boundaryMode) {
    const result = await boundaryCase();
    complete = true;
    console.log(JSON.stringify(result));
  } else {
    const original = await start(), first = observed(await turn(original.ready, "start", boot));
    const firstTicks = ticks(first.a.output);
    const a = liveShell(first.a.pid), b = liveShell(first.b.pid);
    shells.push(a, b);
    launches(a.pid, b.pid);
    await stop(original);
    assert(running(a) && running(b), "shell died on the owning worker's graceful shutdown");
    const journal = logPath(original.ready), prior = readFileSync(journal), priorInode = inode(journal);

    const foreign = await start();
    assert.notEqual(foreign.ready.id, original.ready.id);
    assert.equal((await turn(foreign.ready, "isolation", isolation(first))).trim(), "ISOLATED");
    await stop(foreign);
    assert(running(a) && running(b), "separate session disturbed the owned shells");
    assert.deepEqual(readFileSync(journal), prior);

    const reopened = await start(original.ready.id);
    assert.equal(reopened.ready.socket, original.ready.socket);
    const resumed = observed(await turn(reopened.ready, "reopen", resume(first, firstTicks + 2)));
    for (const key of ["a", "b"] as const) {
      assert.equal(resumed[key].handle, first[key].handle);
      assert.equal(resumed[key].pid, first[key].pid);
      assert(resumed[key].output.startsWith(first[key].output));
    }
    assert(running(a) && running(b));
    assert(ticks(resumed.a.output) >= firstTicks + 2);
    assert.equal(inode(journal), priorInode);
    assert(readFileSync(journal).subarray(0, prior.length).equals(prior));
    launches(a.pid, b.pid);

    release("a");
    await wait("first shell reaped after exit", () => !sameBirth(a), 8500);
    await quiet(6);
    const final = JSON.parse(await turn(reopened.ready, "finish", finish));
    assert.equal(final.code_a, 23);
    assert(final.a.startsWith(resumed.a.output));
    const finalTicks = ticks(final.a, true);
    assert.equal(final.b, "B ready\n");
    assert([143, 137, -15, -9].includes(final.code_b), "second shell did not exit by signal");
    await wait("second shell reaped after owning kill", () => !sameBirth(b), 8500);
    await quiet(8);
    await stop(reopened);
    launches(a.pid, b.pid);
    assert.equal(posts, 8);
    assert.deepEqual(history(reopened.ready).filter(row => row.role === "toolResult").map(row => row.toolCallId),
      ["fixture-start", "fixture-reopen", "fixture-finish"]);
    complete = true;
    console.log(JSON.stringify({ providerPosts: posts, shellLaunches: 2, preservedTicks: finalTicks,
      foreignRejected: 4, gracefulOwnerReopen: true, unsolicitedNotices: 0 }));
  }
} finally {
  if (!complete) {
    const gates = boundaryMode ? ["boundary-extra", ...boundarySlots] as const : ["a", "b"] as const;
    for (const job of gates) if (lstatSync(project, { throwIfNoEntry: false })) release(job);
    for (const worker of workers) {
      const { child, identity, ready } = worker;
      if (!identity || !sameBirth(identity)) continue;
      if (ready) await command(ready, "shutdown").catch(() => {});
      await bounded(child.exited, "fixture worker closeout", 2500).catch(() => {});
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!sameBirth(identity)) break;
        child.kill(signal);
        await bounded(child.exited, "owned fixture child exit", 2500).catch(() => {});
      }
    }
    const end = performance.now() + 3000;
    while (shells.some(sameBirth) && performance.now() < end) await Bun.sleep(20);
  }
  server?.stop(true);
  if (complete) rmSync(root, { recursive: true, force: true });
  else console.error("failed fixture state retained in disposable container: " + root);
}
