// Run directly as PID 2 under Linux x86-64 --init --network=none.
// Usage: bun groups.ts /abs/codedive /abs/python3.11 /abs/plugin [--large|--paged|--distinct]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const args = Bun.argv.slice(2);
const paged = args.at(-1) === "--paged";
const distinct = args.at(-1) === "--distinct";
const large = distinct || paged || args.at(-1) === "--large";
if (large) args.pop();
assert(process.platform === "linux" && process.arch === "x64" && process.pid === 2 && process.ppid === 1 &&
  args.length === 3 && args.every(isAbsolute), "expected PID 2 and three absolute paths");
assert(/^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
  readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "expected disposable namespace init");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "expected loopback-only network");
const [binary, python, library] = args.map(path => realpathSync(path));
const abi = ".cpython-311-x86_64-linux-gnu.so", site = join(library, "sitecustomize" + abi),
  extension = join(library, "child", "rlm" + abi);
const image = (path: string) => {
  const entry = statSync(path, { bigint: true });
  return entry.dev + ":" + entry.ino;
};
assert([binary, python, site, extension].every(path => lstatSync(path).isFile()));
assert.equal(image(site), image(extension), "expected plugin ABI hard links");
const workerImage = image(binary), pythonImage = image(python);
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd34-")), state = join(root, "state"), cwd = join(root, "project"),
  doorPath = join(state, "door.sock"), markers = join(cwd, "sync");
const model = "fixture-s34", ask = "Exercise the ten-child group fixture.",
  parentAnswer = "The nine fast children were collected.", cellOutput = "S34 GROUP CHECKPOINTS READY";
const specs = ["held", "zulu", "bravo", "delta", "charlie", "echo", "whiskey", "golf", "tango", "india"]
  .map((name, i) => ({ name, prompt: "S34 TASK " + i }));
const indices = specs.map((_, i) => i), fast = indices.slice(1), mix = [8, 2, 5];
const childAnswer = (i: number) => "S34 RESULT " + i + "\nComplete synthetic child answer Ω" + i +
  (large && i >= (distinct ? 1 : 8) ? "雪🙂".repeat(distinct ? 135000 : 19400) + "-ONLY-IN-TAIL-" + i : "");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function notice(i: number): string {
  const full = "Child " + specs[i].name + " (Done)\n" + childAnswer(i);
  const bytes = Buffer.from(full);
  if (bytes.length <= 128 * 1024) return full;
  let end = 128 * 1024 - 96;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString() + "\n[child answer truncated in notice]";
}
const acknowledgment = (i: number) => "S34 NOTICE ACK " + i;
type Usage = readonly [number, number];
const childUsage = (i: number): Usage => [100 + i * 3, 11 + i * 2];
const noticeUsage = (i: number): Usage => [300 + i * 5, 13 + i];
const initialUsage: Usage = [19, 7], continuationUsage: Usage = [81, 13];
const total = ([input, output]: Usage) => input + output;
const pageRepeats = 14, pageSelectors = 6 * pageRepeats;
const pageExpected = paged ? [8, 9].map(i => {
  const answer = childAnswer(i);
  return [Buffer.byteLength(answer), digest(answer), ...childUsage(i)];
}) : [];

const code = [
  "import asyncio, hashlib, json, os, time",
  "specs = " + JSON.stringify(specs),
  "def checkpoint(name, value):",
  "    path = 'sync/' + name",
  "    with open(path + '.tmp', 'x', encoding='utf-8') as out: json.dump(value, out)",
  "    os.replace(path + '.tmp', path)",
  "async def gate(name):",
  "    until = time.monotonic() + 18",
  "    while not os.path.isfile('sync/go-' + name):",
  "        assert time.monotonic() < until, 'fixture gate expired: ' + name",
  "        await asyncio.sleep(0.02)",
  "async def refuse(make, kind, reason):",
  "    try: await make()",
  "    except kind as exc: assert reason in str(exc).lower(), str(exc)",
  "    else: raise AssertionError('unexpected child admission or selector success')",
  // Keep the full result in the cell. Compare digests outside it so
  // a truncated notice or a clipped display cannot pass this check.
  "def evidence(text):",
  "    if text is None: return None",
  "    return " + (large ? "hashlib.sha256(text.encode()).hexdigest()" : "text"),
  "def view(items):",
  "    return [dict(id=r.rlm_child_id, name=r.session_name, status=r.status, settled=r.settled,",
  "                 answer=evidence(r.answer_text), input=r.input_tokens, output=r.output_tokens, cost=r.cost_usd) for r in items]",
  "bad = [{'name':'bad-fresh','prompt':'S34 FORBIDDEN 1'}, {'name':'same','prompt':'S34 FORBIDDEN 2'},",
  "       {'name':' same ','prompt':'S34 FORBIDDEN 3'}]",
  "await refuse(lambda: rlm.spawn_many(bad), ValueError, 'unique')",
  "assert await rlm.list_subagents() == []",
  "checkpoint('refused', dict(children=0))",
  "await gate('admit')",
  "handles = await rlm.spawn_many(specs, max_concurrency=8)",
  "identity = [[h.name, h.rlm_child_id] for h in handles]",
  "assert all(h.model == " + JSON.stringify(model) + " for h in handles)",
  "conflict = [{'name':'new-before-conflict','prompt':'S34 FORBIDDEN 4'},",
  "            {'name':specs[0]['name'],'prompt':'S34 FORBIDDEN 5'}]",
  "await refuse(lambda: rlm.spawn_many(conflict), RuntimeError, 'a child named \"held\" already exists')",
  "await refuse(lambda: rlm.collect([handles[0], 'absent-child'], timeout_ms=500, wait_any=True), RuntimeError, 'unknown child selector')",
  "at = time.monotonic()",
  "now = await rlm.collect(timeout_ms=0)",
  "checkpoint('snapshot', dict(handles=identity, rows=view(now), ms=round((time.monotonic()-at)*1000)))",
  "await gate('kick')",
  "at = time.monotonic()",
  "any_rows = await rlm.collect(handles, timeout_ms=18000, wait_any=True)",
  "checkpoint('any', dict(rows=view(any_rows), ms=round((time.monotonic()-at)*1000)))",
  "at = time.monotonic()",
  "timed = await rlm.collect(handles[0], timeout_ms=800)",
  "checkpoint('timeout', dict(rows=view(timed), ms=round((time.monotonic()-at)*1000)))",
  "await gate('drain')",
  "settled = await rlm.collect(handles[1:], timeout_ms=18000)",
  "held = await rlm.collect(handles[0], timeout_ms=0)",
  "roster = {r.session_name:r for r in await rlm.list_subagents()}",
  "selected = await rlm.collect([handles[8], roster[specs[2]['name']], ' '+specs[5]['name']+' '], timeout_ms=0)",
  "checkpoint('fast', dict(rows=view(settled), held=view(held), mixed=view(selected),",
  "                        roster=[[r.session_name,r.rlm_child_id,r.session_id,r.status] for r in roster.values()]))",
  ...(paged ? [
    "await gate('paged')",
    // Simulate a busy writer after settlement. The cell must get a bounded
    // refusal, then be able to read the original results without a restart.
    "import fcntl",
    "lease = os.open(os.path.dirname(handles[8].session_dir), os.O_RDONLY | os.O_DIRECTORY)",
    "try:",
    "    until = time.monotonic() + 3",
    "    while True:",
    "        try: fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB); break",
    "        except BlockingIOError:",
    "            assert time.monotonic() < until, 'fixture could not hold the pool'",
    "            await asyncio.sleep(0.01)",
    "    waiting = time.monotonic()",
    "    await refuse(lambda: rlm.collect(handles[8]), RuntimeError, 'session pool already owned')",
    "    waited = time.monotonic() - waiting",
    "    assert 1.9 <= waited < 5, 'unexpected admission wait'",
    "finally:",
    "    os.close(lease)",
    "expected = " + JSON.stringify(pageExpected),
    "selectors = [handles[8], handles[9], specs[8]['name'], ' '+specs[9]['name']+' ',",
    "             roster[specs[8]['name']], roster[specs[9]['name']]] * " + pageRepeats,
    "assert len(selectors) == " + pageSelectors,
    "at = time.monotonic()",
    "group = await rlm.collect(selectors, timeout_ms=0)",
    "elapsed = round((time.monotonic()-at)*1000)",
    "assert len(group) == len(selectors), 'collected selector count changed'",
    "proof = []",
    "combined = hashlib.sha256()",
    "answer_bytes = 0",
    "for offset, row in enumerate(group):",
    "    idx = 8 + (offset % 2)",
    "    assert (row.rlm_child_id, row.session_name) == (handles[idx].rlm_child_id, specs[idx]['name']), 'collect reordered selectors'",
    "    assert row.settled and row.status == 'done' and row.cost_usd is None",
    "    assert isinstance(row.answer_text, str), 'missing full answer'",
    "    raw = row.answer_text.encode('utf-8')",
    "    checksum = hashlib.sha256(raw).hexdigest()",
    "    answer_bytes += len(raw)",
    "    combined.update(raw)",
    "    assert [len(raw), checksum, row.input_tokens, row.output_tokens] == expected[idx-8], 'collect altered answer or usage'",
    "    proof.append(dict(id=row.rlm_child_id, name=row.session_name, status=row.status, settled=row.settled,",
    "                      answer=checksum, bytes=len(raw), input=row.input_tokens, output=row.output_tokens, cost=row.cost_usd))",
    "assert answer_bytes > 8 * 1024 * 1024, 'fixture did not cross aggregate limit'",
    "checkpoint('paged', dict(rows=proof, answerBytes=answer_bytes, sha256=combined.hexdigest(), ms=elapsed, lockMs=round(waited*1000)))",
    "await gate('finish-paged')",
  ] : []),
  "print(" + JSON.stringify(cellOutput) + ")",
].join("\n");
const call = { id: "fixture-ten-children", type: "function",
  function: { name: "python_repl", arguments: JSON.stringify({ code }) } };
const cancelName = "abandoned-parent-child",
  cancelSpawnAsk = "S34 spawn a child in a turn that will be cancelled.",
  cancelCollectAsk = "S34 collect the child from the cancelled turn.",
  cancelChildPrompt = "S34 abandoned child must never reach the provider.",
  cancelAnswer = "The abandoned child was cancelled.";
const cancelSpawn = { id: "fixture-abandoned-spawn", type: "function",
  function: { name: "spawn", arguments: JSON.stringify({ name: cancelName, prompt: cancelChildPrompt }) } };
const cancelCollect = { id: "fixture-abandoned-collect", type: "function",
  function: { name: "python_repl", arguments: JSON.stringify({
    code: [
      "import json",
      "items = await rlm.collect(" + JSON.stringify(cancelName) + ", timeout_ms=5000)",
      "print(json.dumps([dict(status=r.status, settled=r.settled, answer=r.answer_text) for r in items]))",
    ].join("\n"),
  }) } };
const dropAbandonedReply = Promise.withResolvers<void>();
let abandonedHandle: string | undefined, cancelledChildPosts = 0;
type Room = { activeSessionId: string; socket: string; pid: number };
type Birth = { pid: number; birth: string };
type Owned = Room & Birth;
type Frame = { type?: string; seq?: number; id?: string; pid?: number; turn?: number; state?: string;
  completedSeq?: number; lastError?: unknown; error?: unknown; message?: string; command?: string; body?: string; saved?: boolean };
type Message = { role: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string; toolCallId?: string;
  toolName?: string; isError?: boolean; stopReason?: string; usageKnown?: boolean;
  usage?: { input: number; output: number; totalTokens: number } };
type Collected = { id: string; name: string; status: string; settled: boolean; answer: string | null;
  input: number | null; output: number | null; cost: number | null };

let fault: unknown, closing = false, allowed = false, complete = false, initial = false, continuation = false,
  posts = 0, peak = 0, doorBirth = "";
let parent: Owned | undefined, manager: Bun.Subprocess | undefined, server: ReturnType<typeof Bun.serve> | undefined;
const started: number[] = [], active = new Set<number>(), noticed = new Set<number>(), ended = new Set<number>();
const gates = indices.map(() => Promise.withResolvers<void>()), released = new Set<number>();
const rooms = new Map<string, Owned>(), probes = new Set<ReturnType<typeof createConnection>>();
let interpreter: Birth | undefined;
const marked = { flag: "wx", mode: 0o600 } as const;
function available<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function processInfo(pid: number) {
  const value = available(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!value) return;
  const end = value.lastIndexOf(") "), fields = value.slice(end + 2).trim().split(/\s+/);
  assert(end >= 0 && value.startsWith(pid + " (") && /^\d+$/.test(fields[19]));
  return { pid, birth: fields[19], ppid: Number(fields[1]), state: fields[0] };
}
const gone = (role: Birth) => processInfo(role.pid)?.birth !== role.birth;
function observe(room: Room, managerPid: number): Owned {
  assert(Number.isSafeInteger(room.pid) && room.pid > 2 && room.pid !== managerPid &&
    /^[a-z0-9-]{5,96}$/.test(room.activeSessionId) && dirname(room.socket) === state &&
    /^chat-[0-9a-f]{64}\.sock$/.test(basename(room.socket)) && lstatSync(room.socket).isSocket());
  const role = processInfo(room.pid), path = "/proc/" + room.pid;
  assert(role && role.ppid === managerPid && !/[ZXx]/.test(role.state) && image(path + "/exe") === workerImage &&
    readFileSync(path + "/cmdline", "utf8").split("\0")[1] === "worker" &&
    processInfo(room.pid)?.birth === role.birth, "invalid Door worker birth");
  // Open can carry a redundant ID alias. Check it when present and
  // compare the same four worker fields with each listing.
  if ("id" in room) assert.equal(room.id, room.activeSessionId);
  const found = { activeSessionId: room.activeSessionId, socket: room.socket, pid: room.pid, birth: role.birth };
  const prior = rooms.get(room.activeSessionId);
  if (prior) assert.deepEqual(found, prior, "logical session changed its worker");
  rooms.set(room.activeSessionId, found);
  return found;
}
function pythonChild(parent: Owned): Birth {
  const first = processInfo(parent.pid);
  assert(first?.birth === parent.birth);
  const queue = [first], visited = new Set([first.pid]), found: Birth[] = [];
  for (const owner of queue) {
    if (gone(owner)) continue;
    const threads = "/proc/" + owner.pid + "/task";
    for (const tid of available(() => readdirSync(threads)) ?? []) {
      const children = available(() => readFileSync(join(threads, tid, "children"), "utf8")) ?? "";
      for (const word of children.trim().split(/\s+/).filter(Boolean)) {
        const pid = Number(word);
        if (visited.has(pid)) continue;
        const child = processInfo(pid);
        if (!child || child.ppid !== owner.pid || /[ZXx]/.test(child.state)) continue;
        visited.add(pid);
        assert(visited.size <= 30);
        queue.push(child);
        if (available(() => image("/proc/" + child.pid + "/exe")) === pythonImage && !gone(child)) found.push(child);
      }
    }
  }
  assert.equal(found.length, 1, "expected one fixture Python interpreter");
  return found[0];
}
async function wait<T>(label: string, read: () => T | undefined, ms = 9000, inspectFault = true): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (inspectFault && fault) throw fault;
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(15);
  }
}
async function bounded<T>(task: Promise<T>, label: string, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function connect<T extends object>(path: string) {
  const session = createConnection({ path }), frames: T[] = [], decoder = new TextDecoder("utf8", { fatal: true });
  let pending = "", closed = false, error: unknown;
  probes.add(session);
  session.on("error", value => { error = value; });
  session.once("close", () => { closed = true; probes.delete(session); });
  session.on("data", (bytes: Uint8Array) => {
    try {
      const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
      pending = lines.pop()!;
      assert(pending.length < 512 * 1024 && frames.length + lines.length < 1024, "fixture socket frame limit");
      for (const line of lines) frames.push(JSON.parse(line) as T);
    } catch (value) { error = value; session.destroy(); }
  });
  return {
    send: (value: object) => session.write(JSON.stringify(value) + "\n"),
    close: () => session.destroy(),
    position: () => frames.length,
    seen(predicate: (frame: T) => boolean, from = 0) {
      if (error) throw error;
      const response = frames.find((frame, index) => index >= from && predicate(frame));
      if (!response && closed) throw new Error("fixture socket closed before reply");
      return response;
    },
  };
}
async function request<T extends object>(op: string, fields: object = {}): Promise<T> {
  assert(manager && processInfo(manager.pid)?.birth === doorBirth, "fixture Door identity changed");
  const peer = connect<T & { error?: unknown; type?: string }>(doorPath);
  try {
    peer.send({ op, ...fields });
    const response = await wait("Door " + op, () => peer.seen(() => true), 6500, false);
    assert(response.type !== "error" && response.error === undefined, "Door rejected fixture operation");
    return response;
  } finally { peer.close(); }
}
async function roster() {
  const result = await request<{ pid: number; sessions: Room[] }>("list");
  assert(result.pid === manager!.pid && Array.isArray(result.sessions) && result.sessions.length <= 12);
  const owned = result.sessions.map(room => observe(room, result.pid));
  assert.equal(new Set(owned.map(row => row.activeSessionId)).size, owned.length);
  return owned;
}
function journal(id: string): Message[] {
  assert(/^[a-z0-9-]{5,96}$/.test(id));
  const bytes = available(() => readFileSync(join(state, "sessions", id + ".jsonl")));
  if (!bytes?.length || bytes.at(-1) !== 10) return [];
  assert(bytes.length <= (distinct ? 2 * 1024 * 1024 : 512 * 1024));
  const rows = new TextDecoder("utf8", { fatal: true }).decode(bytes).trimEnd().split("\n").map(line => JSON.parse(line));
  assert(rows[0].type === "session" && rows[0].version === 3 && rows[0].cwd === cwd && rows[0].id === id);
  return rows.filter(row => row.type === "message").map(row => row.message);
}
const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
const answers = (id: string, value: string) => journal(id).filter(row =>
  row.role === "assistant" && row.stopReason === "stop" && text(row.content) === value);
const recorded = (value: string) => !!parent && answers(parent.activeSessionId, value).length === 1;
function checkUsage(row: Message, usage: Usage) {
  const [input, output] = usage;
  assert(row.usageKnown === true && row.usage?.input === input && row.usage.output === output && row.usage.totalTokens === total(usage));
}
async function checkpoint<T>(name: string, ms = 15000): Promise<T> {
  return await wait("CPython " + name, () => {
    const bytes = available(() => readFileSync(join(markers, name)));
    if (!bytes) return;
    assert(bytes.length <= 128 * 1024);
    return JSON.parse(bytes.toString("utf8")) as T;
  }, ms);
}
const proceed = (name: string) => writeFileSync(join(markers, "go-" + name), "", marked);
const families = () => readdirSync(state).filter(name => /^family-[0-9a-f]{64}$/.test(name));
function admitCount(pattern: RegExp) {
  return families().flatMap(name => readdirSync(join(state, name))).filter(file => pattern.test(file)).length;
}
const journals = () => readdirSync(join(state, "sessions")).filter(name => name.endsWith(".jsonl"));
function release(index: number) {
  assert(active.has(index) && !released.has(index));
  released.add(index);
  gates[index].resolve();
}
function checkRows(rows: Collected[], want: number[], done: number[], handles: string[]) {
  assert.deepEqual(rows.map(r => [r.name, r.id]), want.map(i => [specs[i].name, handles[i]]));
  for (const [at, i] of want.entries()) {
    const result = rows[at];
    assert.equal(result.cost, null);
    if (done.includes(i)) {
      assert(result.settled && result.status === "done" && result.answer === (large ? digest(childAnswer(i)) : childAnswer(i)));
      assert.deepEqual([result.input, result.output], childUsage(i));
    } else {
      assert(!result.settled && ["queued", "running"].includes(result.status));
      assert.deepEqual([result.answer, result.input, result.output], [null, null, null]);
    }
  }
}
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function sse(value: string | typeof call, usage: Usage) {
  const delta = typeof value === "string" ? { content: value } : { tool_calls: [{ index: 0, ...value }] };
  return new Response(data({ id: "s34", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    data({ choices: [{ index: 0, delta: {}, finish_reason: typeof value === "string" ? "stop" : "tool_calls" }] }) +
    data({ choices: [], usage: { prompt_tokens: usage[0], completion_tokens: usage[1], total_tokens: total(usage) } }) +
    "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

try {
  for (const path of [state, cwd, markers]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ cell: { python, library },
    tools: { allowSubagents: true, deny: ["echo", "read_file", "list_files"] } }), marked);
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: paged ? 80 : 50, maxRequestBodySize: distinct ? 2 * 1024 * 1024 : 1024 * 1024,
    async fetch(request) {
      try {
        posts++;
        assert(!closing && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
        const body = await request.json() as { model: string; stream: boolean; messages: Message[];
          tools?: { function: { name: string } }[] };
        assert(body.model === model && body.stream === true && body.messages[0]?.role === "system");
        const rows = body.messages, last = rows.at(-1), utterance = text(last?.content);
        if (last?.role === "user" && utterance === cancelChildPrompt) {
          cancelledChildPosts++;
          assert.fail("positive collect started the child of a cancelled spawning turn");
        }
        if (last?.role === "user" && utterance === cancelSpawnAsk) {
          assert(body.tools?.some(item => item.function.name === "spawn"));
          return sse(cancelSpawn, initialUsage);
        }
        if (last?.role === "tool" && last.tool_call_id === cancelSpawn.id) {
          const handle = JSON.parse(utterance);
          assert(handle.name === cancelName && /^[0-9a-f]{32}$/.test(handle.rlm_child_id));
          abandonedHandle = handle.rlm_child_id;
          await bounded(dropAbandonedReply.promise, "held spawning continuation", 25000);
          return new Response(null, { status: 503 });
        }
        if (last?.role === "user" && utterance === cancelCollectAsk) {
          return sse(cancelCollect, initialUsage);
        }
        if (last?.role === "tool" && last.tool_call_id === cancelCollect.id) {
          assert(!utterance.trimStart().startsWith("Traceback"), utterance.slice(-640));
          assert.deepEqual(JSON.parse(utterance), [{ status: "cancelled", settled: true, answer: null }]);
          return sse(cancelAnswer, continuationUsage);
        }
        if (last?.role === "user" && utterance === ask) {
          assert(!initial && body.tools?.some(item => item.function.name === "python_repl"));
          initial = true;
          return sse(call, initialUsage);
        }
        if (last?.role === "tool" && last.tool_call_id === call.id) {
          assert(initial && !continuation, "unexpected cell continuation");
          assert(utterance.trim() === cellOutput,
            utterance.includes("collect fewer children") ? "collect refused the aggregate result" :
            "unexpected cell output " + utterance.slice(-320));
          assert.deepEqual(rows.at(-2)?.tool_calls, [call]);
          continuation = true;
          return sse(parentAnswer, continuationUsage);
        }
        const index = specs.findIndex(item => item.prompt === utterance);
        if (last?.role === "user" && index >= 0) {
          assert(allowed && !started.includes(index), "early or repeated child POST");
          started.push(index);
          active.add(index);
          peak = Math.max(peak, active.size);
          assert(peak <= 8, "ninth concurrent provider request");
          try {
            await bounded(gates[index].promise, "held child " + index, paged ? 75000 : 45000);
            if (closing) return new Response(null, { status: 503 });
            ended.add(index);
            return sse(childAnswer(index), childUsage(index));
          } finally { active.delete(index); }
        }
        const child = indices.find(i => notice(i) === utterance);
        assert(last?.role === "user" && child !== undefined && ended.has(child) && !noticed.has(child) &&
          continuation && recorded(parentAnswer), "unexpected provider POST or malformed child notice");
        noticed.add(child);
        return sse(acknowledgment(child), noticeUsage(child));
      } catch (error) {
        fault ??= error;
        return new Response("fixture provider assertion failed", { status: 500 });
      }
    },
  });
  const door = Bun.spawn([binary, "--socket", doorPath, "serve", state, "--local", String(server.port), "--model", model],
    { cwd, env: { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
      PI_OFFLINE: "1" }, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  manager = door;
  const birth = processInfo(door.pid);
  assert(birth?.ppid === process.pid);
  doorBirth = birth.birth;
  await wait("private Door listener", () => available(() => lstatSync(doorPath))?.isSocket() ? true : undefined);
  const ready = processInfo(door.pid);
  assert(ready?.birth === doorBirth && ready.ppid === process.pid && image("/proc/" + door.pid + "/exe") === workerImage);
  assert.deepEqual(await roster(), []);
  parent = observe(await request<Room>("open", { cwd }), door.pid);
  const peer = connect<Frame>(parent.socket);
  const initialState = await wait("parent snapshot", () => peer.seen(row => row.type === "snapshot"));
  assert(initialState.id === parent.activeSessionId && initialState.pid === parent.pid && initialState.state === "idle");
  peer.send({ type: "prompt", text: ask });
  const turn = await wait("parent turn accepted", () => peer.seen(row => row.type === "accepted" && row.seq === undefined));

  assert.deepEqual(await checkpoint("refused"), { children: 0 });
  assert.equal(posts, 1);
  assert.deepEqual(await roster(), [parent]);
  assert.equal(journals().length, 1);
  assert.equal(admitCount(/^session-[1-9]\d*$/), 0);
  interpreter = pythonChild(parent);
  proceed("admit");

  const snap = await checkpoint<{ handles: [string, string][]; rows: Collected[]; ms: number }>("snapshot");
  const names = specs.map(item => item.name), handles = snap.handles.map(([, id]) => id);
  assert.deepEqual(snap.handles.map(([name]) => name), names);
  assert(handles.length === 10 && handles.every(id => /^[0-9a-f]{32}$/.test(id)) && new Set(handles).size === 10);
  checkRows(snap.rows, indices, [], handles);
  assert.deepEqual(snap.rows.map(row => row.status), [...Array(8).fill("running"), "queued", "queued"]);
  assert(snap.ms >= 0 && snap.ms < 1500, "zero-time snapshot blocked");
  assert.equal(admitCount(/^session-[1-9]\d*$/), 10);
  assert.equal(admitCount(/^go-[0-9a-f]{32}$/), 0, "preflight or snapshot released a child");
  assert.equal((await roster()).length, 9);
  assert.equal(posts, 1);
  allowed = true;
  proceed("kick");
  await wait("all eight provider requests held", () => started.length >= 8 ? true : undefined, 11000);
  assert.deepEqual([...started].sort((a, b) => a - b), indices.slice(0, 8), "FIFO first wave");
  assert.equal(active.size, 8);
  release(1);
  const any = await checkpoint<{ rows: Collected[]; ms: number }>("any");
  checkRows(any.rows, indices, [1], handles);
  assert(any.ms >= 0 && any.ms < 13000, "positive wait-any reached its timeout");
  await wait("first overflow slot admitted", () => started.includes(8) ? true : undefined);
  assert(!started.includes(9) && active.has(0));
  await roster();
  const timed = await checkpoint<{ rows: Collected[]; ms: number }>("timeout");
  checkRows(timed.rows, [0], [], handles);
  assert(timed.ms >= 680 && timed.ms < 4500, "positive wait-all did not time out on the held child");

  proceed("drain");
  release(2);
  await wait("second overflow slot admitted", () => started.includes(9) ? true : undefined);
  assert.deepEqual(started.slice(8), [8, 9], "FIFO overflow order");
  assert.equal(active.size, 8);
  assert.equal((await roster()).length, 11);
  for (const i of indices.slice(3)) release(i);
  const nine = await checkpoint<{ rows: Collected[]; held: Collected[]; mixed: Collected[];
    roster: [string, string, string, string][] }>("fast");
  checkRows(nine.rows, fast, fast, handles);
  checkRows(nine.mixed, mix, mix, handles);
  checkRows(nine.held, [0], [], handles);
  assert(nine.roster.length === 10 && new Set(nine.roster.map(row => row[2])).size === 10);
  for (const [name, id, savedId, status] of nine.roster) {
    const index = names.indexOf(name);
    assert(index >= 0 && id === handles[index] && rooms.has(savedId) && savedId !== parent.activeSessionId &&
      status === (index === 0 ? "running" : "completed"), "wrong native child roster record");
  }
  let pagedCollect: { selectors: number; answerBytes: number; sha256: string; ms: number; lockMs: number; providerPosts: number } | undefined;
  if (paged) {
    // Keep the parent from posting its continuation until the outer
    // assertions finish, so any extra POST during collection is observable.
    assert.equal(posts, 11);
    const before = posts;
    assert.equal(started.length, 10);
    assert.deepEqual([...active], [0]);
    proceed("paged");
    const evidence = await checkpoint<{ rows: (Collected & { bytes: number })[];
      answerBytes: number; sha256: string; ms: number; lockMs: number }>("paged", 25000);
    assert.equal(posts, before, "large collect caused an extra provider POST");
    assert.equal(started.length, 10);
    assert.deepEqual([...active], [0]);
    const order = Array.from({ length: pageSelectors }, (_, at) => 8 + (at % 2));
    assert.equal(evidence.rows.length, 84);
    checkRows(evidence.rows, order, [8, 9], handles);
    const aggregate = createHash("sha256");
    const buffers = [Buffer.from(childAnswer(8)), Buffer.from(childAnswer(9))];
    assert.deepEqual(buffers.map(buffer => buffer.length), [135863, 135863]);
    let totalBytes = 0;
    for (const [at, row] of evidence.rows.entries()) {
      const buffer = buffers[order[at] - 8];
      assert.equal(row.bytes, buffer.length);
      aggregate.update(buffer);
      totalBytes += buffer.length;
    }
    assert(evidence.answerBytes === totalBytes && totalBytes === 11412492 && totalBytes > 8 * 1024 * 1024);
    assert.equal(evidence.sha256, aggregate.digest("hex"));
    assert(evidence.ms >= 0 && evidence.ms < 25000, "paged collect exceeded checkpoint window");
    pagedCollect = { selectors: evidence.rows.length, answerBytes: evidence.answerBytes, sha256: evidence.sha256,
      ms: evidence.ms, lockMs: evidence.lockMs, providerPosts: posts - before };
    proceed("finish-paged");
  }

  // Many long child notifications can replace the event backlog with a
  // snapshot. Confirm the same worker and the actual saved parent answer.
  const completion = await wait("spawning parent answer saved", () => {
    const end = peer.seen(row => row.type === "done" && row.turn === turn.turn);
    if (end) assert(end.saved === true && end.error === null);
    if (end && recorded(parentAnswer)) return "done";
    if (!distinct || !continuation) return;
    const replacement = peer.seen(row => row.type === "snapshot" && row.id === parent!.activeSessionId &&
      row.pid === parent!.pid && (row.turn ?? 0) >= turn.turn! &&
      (row.completedSeq ?? 0) > (initialState.seq ?? 0) && (row.completedSeq ?? 0) <= (row.seq ?? 0) &&
      row.lastError === null);
    if (replacement && recorded(parentAnswer)) return "snapshot";
  });
  await wait("nine notices saved while the first child is held", () => fast.every(i => recorded(acknowledgment(i))) ? true : undefined);
  assert.deepEqual([...active], [0]);
  assert.deepEqual([...noticed].sort((a, b) => a - b), fast);
  release(0);
  await wait("last child notice saved", () => recorded(acknowledgment(0)) ? true : undefined);
  assert.equal(noticed.size, 10);

  const parentRows = journal(parent.activeSessionId), toolRows = parentRows.filter(row => row.role === "toolResult");
  assert(toolRows.length === 1 && toolRows[0].toolCallId === call.id && toolRows[0].toolName === "python_repl" &&
    toolRows[0].isError === false && text(toolRows[0].content).trim() === cellOutput);
  const toolUse = parentRows.filter(row => row.role === "assistant" && row.stopReason === "toolUse");
  assert.equal(toolUse.length, 1);
  checkUsage(toolUse[0], initialUsage);
  checkUsage(answers(parent.activeSessionId, parentAnswer)[0], continuationUsage);
  for (const [name, , savedId] of nine.roster) {
    const i = names.indexOf(name), childRows = journal(savedId), heard = answers(savedId, childAnswer(i));
    assert.equal(childRows.filter(row => row.role === "user" && text(row.content) === specs[i].prompt).length, 1);
    assert.equal(heard.length, 1);
    checkUsage(heard[0], childUsage(i));
    assert.equal(parentRows.filter(row => row.role === "user" && text(row.content) === notice(i)).length, 1);
    checkUsage(answers(parent.activeSessionId, acknowledgment(i))[0], noticeUsage(i));
  }
  const childTokens = indices.map(i => total(childUsage(i))).reduce((a, b) => a + b, 0),
    parentTokens = total(initialUsage) + total(continuationUsage) + indices.map(i => total(noticeUsage(i))).reduce((a, b) => a + b, 0);
  // Only this read is safe to repeat on the specific busy response.
  // A fresh cursor excludes every earlier frame on the same connection.
  const context = async (until: number) => {
    const cursor = peer.position();
    peer.send({ type: "info", command: "context", argument: "all" });
    const frame = await wait("parent context totals", () => peer.seen(row =>
      row.type === "error" || (row.type === "info" && row.command === "context"), cursor),
      until - performance.now());
    if (frame.type !== "error") return frame;
    if (frame.message === "session pool already owned") return;
    throw new Error("parent context refused: " + frame.message);
  };

  let contextBusyMs: number | undefined;
  if (paged) {
    // Keep the writer lease until the worker explicitly refuses the read.
    // Releasing it in finally also covers a failure in the timing check.
    const dirs = families();
    assert.equal(dirs.length, 1);
    const lock = Bun.spawn([python, "-I", "-S", "-B", "-c", [
      "import fcntl, os, sys",
      "fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)",
      "fcntl.flock(fd, fcntl.LOCK_EX)",
      "print('ready', flush=True)",
      "sys.stdin.buffer.read(1)",
    ].join("\n"), join(state, dirs[0])], {
      cwd, env: { HOME: root, PATH: "/usr/bin:/bin" }, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 6000,
    });
    try {
      const ready = await bounded(lock.stdout.getReader().read(), "context writer", 3000);
      assert.equal(new TextDecoder().decode(ready.value), "ready\n");
      const at = performance.now();
      assert.equal(await context(at + 2000), undefined, "report escaped the held lease");
      contextBusyMs = Math.round(performance.now() - at);
      assert(contextBusyMs >= 90 && contextBusyMs < 2000, "context acquisition wait was not bounded: " + contextBusyMs);
    } finally {
      lock.stdin.end();
      assert.equal(await bounded(lock.exited, "context writer exit", 3000), 0);
    }
  }
  const until = performance.now() + 3000;
  let report = await context(until);
  while (!report && performance.now() < until) {
    await Bun.sleep(20);
    if (performance.now() < until) report = await context(until);
  }
  assert(report, "parent context stayed busy");
  const lines = report.body?.split("\n") ?? [];
  const peakLine = lines.find(line => /^Child collection peak acquisition \(us\)  \d+$/.test(line));
  assert(peakLine, "missing collection acquisition timing");
  const peakAcquireUs = Number(peakLine.split("  ")[1]);
  assert(Number.isSafeInteger(peakAcquireUs) && peakAcquireUs > 0);
  for (const line of ["Total tokens  " + parentTokens, "Child tasks  10", "Child tokens reported  " + childTokens,
    "Child tasks with incomplete usage  0", "Child tasks pending  0"]) assert(lines.includes(line), "parent usage report: " + line);
  peer.close();
  assert.equal(journals().length, 11);
  assert.equal(posts, 22);

  // An accepted follow-up advances immediately after cancellation, before
  // the normal idle child sweep can settle the previous turn's parked work.
  const cancellation = connect<Frame>(parent.socket);
  await wait("parent ready for cancellation regression", () =>
    cancellation.seen(row => row.type === "snapshot" && row.state === "idle"));
  cancellation.send({ type: "prompt", text: cancelSpawnAsk });
  const abandonedTurn = await wait("spawning turn accepted", () =>
    cancellation.seen(row => row.type === "accepted" && row.seq === undefined && row.turn !== undefined));
  const token = await wait("post-spawn provider request held", () => abandonedHandle);
  const permit = new RegExp("^go-" + token + "$");
  assert.equal(admitCount(permit), 0, "spawning turn released its child before cancellation");
  assert.equal((await roster()).length, 12);
  cancellation.send({ type: "follow_up", text: cancelCollectAsk, requireBusy: true });
  const queued = await wait("positive collect prompt queued while parent request is held", () =>
    cancellation.seen(row => row.type === "queued" && row.turn !== undefined));
  assert.notEqual(queued.turn, abandonedTurn.turn);
  cancellation.send({ type: "cancel", turn: abandonedTurn.turn });
  const aborted = await wait("spawning turn cancelled and saved", () =>
    cancellation.seen(row => row.type === "done" && row.turn === abandonedTurn.turn));
  assert(aborted.saved === true && aborted.error === "cancelled");
  dropAbandonedReply.resolve();
  const collected = await wait("queued positive collect settled", () =>
    cancellation.seen(row => row.type === "done" && row.turn === queued.turn));
  assert(collected.saved === true && collected.error === null);
  const afterCancel = journal(parent.activeSessionId);
  const spawningAt = afterCancel.findIndex(row => row.role === "user" && text(row.content) === cancelSpawnAsk);
  const collectingAt = afterCancel.findIndex(row => row.role === "user" && text(row.content) === cancelCollectAsk);
  assert(spawningAt >= 0 && collectingAt > spawningAt &&
    afterCancel[collectingAt - 1]?.role === "assistant" && afterCancel[collectingAt - 1].stopReason === "aborted",
    "the cancelled spawning turn must be committed before the queued collect starts");
  assert.equal(answers(parent.activeSessionId, cancelAnswer).length, 1);
  assert.equal(admitCount(permit), 0, "positive collect created a permit after the spawning turn was cancelled");
  assert.equal(cancelledChildPosts, 0);
  cancellation.close();

  const live = await roster();
  const stopped = await request<{ shutdown: boolean; stopped: number }>("shutdown");
  assert(stopped.shutdown && stopped.stopped === live.length);
  assert.equal(await bounded(door.exited, "Door exit", 8000), 0);
  await wait("all observed worker and Python births reaped", () =>
    [...rooms.values(), interpreter!].every(gone) ? true : undefined, 5000);
  if (fault) throw fault;
  assert(posts === 26 && started.length === 10 && ended.size === 10 && peak === 8 && active.size === 0);
  const largeResults = large ? (distinct ? fast : [8, 9]).map(i => {
    const answer = childAnswer(i);
    assert(answer.endsWith("-ONLY-IN-TAIL-" + i) && !notice(i).includes("ONLY-IN-TAIL"));
    return { index: i, bytes: Buffer.byteLength(answer), sha256: digest(answer), noticeBytes: Buffer.byteLength(notice(i)) };
  }) : [];
  complete = true;
  if (distinct) {
    assert.equal(largeResults.length, 9);
    assert.equal(new Set(largeResults.map(r => r.sha256)).size, 9);
    assert(largeResults.reduce((sum, r) => sum + r.bytes, 0) > 8 * 1024 * 1024);
  }
  console.log(JSON.stringify({ ...(distinct ? { distinctBytes: largeResults.reduce((sum, r) => sum + r.bytes, 0), completion } : {}),
    ...(pagedCollect ? { pagedCollect, contextBusyMs } : {}), largeResults, posts,
    handles: handles.length, childRequests: started.length, peak,
    overflow: started.slice(8), directNotices: noticed.size, childTokens, parentTokens, cancelledChildPosts,
    peakAcquireUs, snapshotMs: snap.ms, waitAnyMs: any.ms, timeoutMs: timed.ms, cleanup: "reaped" }));
} finally {
  closing = true;
  dropAbandonedReply.resolve();
  for (const socket of probes) socket.destroy();
  for (const gate of gates) gate.resolve();
  if (!complete && manager && processInfo(manager.pid)?.birth === doorBirth) {
    try {
      await roster();
      await request("shutdown");
      await bounded(manager.exited, "fixture cleanup", 4000);
    } catch {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (processInfo(manager.pid)?.birth !== doorBirth) break;
        manager.kill(signal);
        await bounded(manager.exited, "owned Door cleanup", 2500).catch(() => {});
      }
    }
  }
  server?.stop(true);
  if (complete) rmSync(root, { recursive: true, force: true });
  else console.error("failed fixture state retained in the disposable container: " + root);
}
