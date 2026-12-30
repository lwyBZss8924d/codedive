// Linux print-mode probe. Run with external networking disabled and loopback available.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , clientArg, pythonArg, libraryArg, ...extra] = Bun.argv;
assert(process.platform === "linux" && clientArg && pythonArg && libraryArg && !extra.length &&
  [clientArg, pythonArg, libraryArg].every(isAbsolute), "usage: bun cell-print.ts /abs/codedive /abs/python3.11 /abs/plugin-dir");
const client = realpathSync(clientArg), python = realpathSync(pythonArg), library = realpathSync(libraryArg);
assert(statSync(python).isFile() && statSync(library).isDirectory());
const image = (path: string) => { const stat = statSync(path, { bigint: true }); return `${stat.dev}:${stat.ino}`; };
const pythonImage = image(python), model = "mock";
const root = realpathSync(mkdtempSync("/tmp/cd-cell-print-")), cwd = join(root, "project");
const plainAsk = "Give the plain fixture response", missingAsk = "Use a direct tool without Python";
const cellAsk = "Run the persistent fixture cells", resumeAsk = "Confirm the saved tool results";
const plainAnswer = "Plain response complete", directAnswer = "Direct echo complete";
const cellAnswer = "Cell recovery complete", resumeAnswer = "Saved results recovered";
const echoText = "private echo fixture result", middle = "omitted fixture middle";
const head = "cell output head|", tail = "|cell output tail\n";
const setup = "import asyncio as prepared\nimport os\nsaved = 41\nprint(f'first private result {os.getpid()}')";
const large = ["await prepared.sleep(0)",
  `print(f'second private result {saved + 1} {os.getpid()}\\n${head}' + '中' * 500000 + '${middle}' + '界' * 500000 + '${tail.trimEnd()}')`,
].join("\n");
const faults: unknown[] = [];

type Identity = { pid: number; birth: string; parent: number; state: string };
function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function proc(pid: number): Identity | undefined {
  const raw = present(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(end >= 0 && raw.startsWith(`${pid} (`) && /^\d+$/.test(fields[19]), "invalid proc identity");
  return { pid, birth: fields[19], parent: Number(fields[1]), state: fields[0] };
}

function pythonChildren(pid: number) {
  const found: Identity[] = [], owner = proc(pid);
  if (!owner || owner.parent !== process.pid || /[ZXx]/.test(owner.state)) return found;
  const queue = [owner], visited = new Set([pid]);
  for (const parent of queue) {
    if (proc(parent.pid)?.birth !== parent.birth) continue;
    const task = `/proc/${parent.pid}/task`;
    for (const tid of present(() => readdirSync(task)) ?? []) {
      const children = present(() => readFileSync(`${task}/${tid}/children`, "utf8")) ?? "";
      for (const word of children.trim().split(/\s+/).filter(Boolean)) {
        const childPid = Number(word);
        if (!Number.isSafeInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
        const child = proc(childPid);
        if (!child || child.parent !== parent.pid || /[ZXx]/.test(child.state)) continue;
        visited.add(childPid);
        assert(visited.size <= 64, "fixture process tree exceeds its bound");
        if (present(() => image(`/proc/${child.pid}/exe`)) === pythonImage && proc(child.pid)?.birth === child.birth) found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, name: string, args: object): Call =>
  ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const echo = call("fixture-echo", "echo", { text: echoText });
const first = call("fixture-cell-1", "python_repl", { code: setup });
const second = call("fixture-cell-2", "python_repl", { code: large });
const third = call("fixture-cell-3", "python_repl", { code: "print('seen')\nsaved + 1" });
const fourth = call("fixture-cell-4", "python_repl", { code: "print('before error')\nsaved // 0" });
const fifth = call("fixture-cell-5", "python_repl", { code: "await rlm.host_request('echo', {'text':str(saved + 1)})" });
const thirdText = "seen\n\n42", fifthText = "{'text': '42'}";
let fourthText = "";
const user = (content: string) => ({ role: "user", content });
const assistant = (content: string) => ({ role: "assistant", content });
const requested = (item: Call) => ({ role: "assistant", content: null, tool_calls: [item] });
const result = (item: Call, content: string) => ({ role: "tool", tool_call_id: item.id, content });
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function sse(answer: string | Call) {
  const delta = typeof answer === "string" ? { content: answer } : { tool_calls: [{ index: 0, ...answer }] };
  const stop = typeof answer === "string" ? "stop" : "tool_calls";
  return new Response(data({ id: "cell-print", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    data({ choices: [{ index: 0, delta: {}, finish_reason: stop }] }) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

function assertCut(value: string, pid: number) {
  const leading = `second private result 42 ${pid}\n` + head;
  assert(value.length <= 65536 + 256 && value.startsWith(leading) && value.endsWith(tail) &&
    !value.includes(middle) && !value.includes("\uFFFD"), "large output lost a valid end or retained the middle");
  const match = /^(中+)([^中界]+)(界+)$/.exec(value.slice(leading.length, -tail.length));
  assert(match, "large cell output must keep both Chinese spans around one marker");
  const [, left, marker, right] = match, kept = leading + left + right + tail;
  assert(kept.length <= 65536 && marker.length <= 256 && /omit|drop|truncat/i.test(marker) && /\bbytes\b/i.test(marker),
    "large output exceeded the character limit or omitted the byte marker");
  const omitted = 3_000_000 + Buffer.byteLength(leading + middle + tail) - Buffer.byteLength(kept);
  const counts = marker.match(/\d[\d,]*/g)?.map(word => Number(word.replaceAll(",", "")));
  assert(counts?.includes(omitted), "marker byte count does not match omitted UTF-8 content");
}

type Child = ReturnType<typeof Bun.spawn>;
type Mode = "plain" | "missing" | "cells" | "resume";
type Run = { mode: Mode; process: Child; posts: number; observed: Map<string, Identity> };
let active: Run | undefined, server: ReturnType<typeof Bun.serve> | undefined;
let firstText = "", secondText = "", kernel: Identity | undefined;
const continuation = () => [user(cellAsk), requested(first), result(first, firstText),
  requested(second), result(second, secondText), requested(third), result(third, thirdText),
  requested(fourth), result(fourth, fourthText), requested(fifth), result(fifth, fifthText),
  assistant(cellAnswer), user(resumeAsk)];
const alive = (child: Child) => child.exitCode === null && !child.signalCode;

function observe(run: Run) {
  const found = pythonChildren(run.process.pid);
  if (run.mode !== "cells" || run.posts === 0) assert.equal(found.length, 0, "Python started before any cell call");
  else assert(found.length <= 1, "more than one Python cell process is live");
  for (const item of found) run.observed.set(`${item.pid}:${item.birth}`, item);
  return found;
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 18000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  })]); }
  finally { clearTimeout(timer); }
}

async function print(mode: Mode, home: string, text: string, answer: string, expectedPosts: number, args: string[]) {
  assert(!active);
  const child = Bun.spawn([client, "--offline", "--base-url", `http://127.0.0.1:${server!.port}/v1`,
    "--model", model, ...args, "-p", text], {
    cwd, env: { CODEDIVE_HOME: home, HOME: root, TMPDIR: root, PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const run = active = { mode, process: child, posts: 0, observed: new Map() };
  const sample = setInterval(() => {
    if (!alive(child) || faults.length) return;
    try { observe(run); } catch (error) { faults.push(error); }
  }, 4);
  try {
    const [code, output, stderr] = await bounded(Promise.all([child.exited, new Response(child.stdout).text(),
      new Response(child.stderr).text()]), mode);
    if (faults.length) throw faults[0];
    assert(code === 0 && !child.signalCode, `${mode} failed: ${stderr.slice(-300)}`);
    assert.equal(output, answer + "\n");
    assert.equal(run.posts, expectedPosts, `${mode} unexpected POST count`);
    assert.equal(run.observed.size, mode === "cells" ? 1 : 0, "unexpected Python process count across print turn");
    const deadline = performance.now() + 2500;
    for (const seen of run.observed.values()) {
      while (proc(seen.pid)?.birth === seen.birth && performance.now() < deadline) await Bun.sleep(4);
      assert(proc(seen.pid)?.birth !== seen.birth, "Python cell outlived print closeout");
    }
  } finally {
    clearInterval(sample);
    if (alive(child)) child.kill("SIGKILL");
    await bounded(child.exited, "print closeout", 1500);
    active = undefined;
  }
}

function sessionFiles(home: string) {
  return (present(() => readdirSync(join(home, "sessions"))) ?? []).filter(name => name.endsWith(".jsonl"));
}
function persisted(path: string) {
  const raw = readFileSync(path), lines = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  assert(lines.endsWith("\n"), "unfinished v3 journal record");
  const [header, ...rows] = lines.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.cwd === cwd);
  const results = rows.filter(row => row.message?.role === "toolResult").map(({ message: item }) =>
    [item.toolCallId, item.toolName, item.content.map((part: { text: string }) => part.text).join("\n"), item.isError]);
  assert.deepEqual(results, [[first.id, "python_repl", firstText, false], [second.id, "python_repl", secondText, false],
    [third.id, "python_repl", thirdText, false], [fourth.id, "python_repl", fourthText, true],
    [fifth.id, "python_repl", fifthText, false]],
    "journal tool results differ from provider history");
  return raw;
}

try {
  const plain = join(root, "plain"), missing = join(root, "missing"), cells = join(root, "cells");
  for (const path of [cwd, plain, missing, cells]) mkdirSync(path, { mode: 0o700 });
  const unavailable = join(root, "missing-python3.11");
  assert(!lstatSync(unavailable, { throwIfNoEntry: false }));
  for (const home of [plain, missing, cells]) writeFileSync(join(home, "settings.json"),
    JSON.stringify({ cell: { python: home === missing ? unavailable : python, library } }), { flag: "wx", mode: 0o600 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), run = active;
      assert(run && body.model === model && body.stream === true && body.messages[0]?.role === "system");
      const names = body.tools.map((item: { function: { name: string } }) => item.function.name).sort();
      const tools = ["echo", "list_files", "read_file", ...(run.mode === "missing" ? [] : ["python_repl"])].sort();
      assert.deepEqual(names, tools);
      const current = body.messages.slice(1), seen = observe(run), index = run.posts++;
      if (run.mode === "plain" || run.mode === "resume") {
        assert.equal(index, 0, "extra plain provider POST");
        assert.deepEqual(current, run.mode === "plain" ? [user(plainAsk)] : continuation());
        return sse(run.mode === "plain" ? plainAnswer : resumeAnswer);
      }
      if (run.mode === "missing") {
        if (index === 0) { assert.deepEqual(current, [user(missingAsk)]); return sse(echo); }
        assert.equal(index, 1, "extra direct-tool POST");
        assert.deepEqual(current, [user(missingAsk), requested(echo), result(echo, JSON.stringify({ text: echoText }))]);
        return sse(directAnswer);
      }
      if (index === 0) { assert.deepEqual(current, [user(cellAsk)]); return sse(first); }
      assert.equal(seen.length, 1, "provider follow-up did not observe exactly one Python child");
      const outcome = current.at(-1)?.content;
      assert(typeof outcome === "string");
      if (index === 1) {
        kernel = seen[0];
        firstText = `first private result ${kernel.pid}\n`;
        assert.deepEqual(current, [user(cellAsk), requested(first), result(first, firstText)]);
        return sse(second);
      }
      assert(kernel && seen[0].pid === kernel.pid && seen[0].birth === kernel.birth, "cell used a new interpreter");
      if (index === 2) {
        assertCut(outcome, kernel.pid);
        secondText = outcome;
      }
      if (index === 4) {
        assert(outcome.startsWith("before error\n\nTraceback") && outcome.includes("saved // 0") &&
          outcome.includes("ZeroDivisionError") && !outcome.includes("asyncio/base_events.py"));
        fourthText = outcome;
      }
      assert(index <= 5, "extra Python provider POST");
      assert.deepEqual(current, continuation().slice(0, index * 2 + 1));
      return sse([third, fourth, fifth, cellAnswer][index - 2]);
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });

  await print("plain", plain, plainAsk, plainAnswer, 1, ["--no-session"]);
  await print("missing", missing, missingAsk, directAnswer, 2, ["--no-session"]);
  assert.deepEqual(sessionFiles(plain), []);
  assert.deepEqual(sessionFiles(missing), []);
  await print("cells", cells, cellAsk, cellAnswer, 6, []);
  const files = sessionFiles(cells);
  assert.equal(files.length, 1);
  const path = join(cells, "sessions", files[0]), saved = persisted(path);
  await print("resume", cells, resumeAsk, resumeAnswer, 1, ["--continue"]);
  assert.deepEqual(sessionFiles(cells), files);
  assert(persisted(path).subarray(0, saved.length).equals(saved), "continue rewrote earlier journal bytes");
} finally {
  if (server) await bounded(Promise.resolve(server.stop(true)), "mock closeout", 1500);
  if (!active) rmSync(root, { recursive: true, force: true });
}
if (faults.length) throw faults[0];
console.log("PASS no eager Python, missing interpreter fallback, five persistent cells, traceback, callback and bounded durable output");
