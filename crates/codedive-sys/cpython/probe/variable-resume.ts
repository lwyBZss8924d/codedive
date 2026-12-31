import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";

const [, , binaryArg, pythonArg, libraryArg, option, ...extra] = Bun.argv;
assert([binaryArg, pythonArg, libraryArg].every(path => path && isAbsolute(path)) &&
  (!option || ["--extended", "--trusted-dill", "--missing-dill"].includes(option)) && !extra.length,
  "usage: bun variable-resume.ts /abs/codedive /abs/python3.11 /abs/plugin [--extended|--trusted-dill|--missing-dill]");
assert(process.platform === "linux" && process.arch === "x64" && process.ppid === 1 &&
  /^(?:docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "run directly in a disposable Linux x86-64 PID namespace with init");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires a loopback-only namespace");
const [binary, python, library] = [binaryArg, pythonArg, libraryArg].map(path => realpathSync(path));
function image(path: string) {
  const stat = statSync(path, { bigint: true });
  return [stat.dev, stat.ino].join(":");
}
const tag = ".cpython-311-x86_64-linux-gnu.so";
const site = join(library, "sitecustomize" + tag), extension = join(library, "child", "rlm" + tag);
assert([binary, python, site, extension].every(path => lstatSync(path).isFile()));
assert.equal(image(site), image(extension), "expected the bundled CPython hard links");
const pythonImage = image(python), clientImage = image(binary);
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-var32-"));
const model = "mock", savedPrompt = "Earlier synthetic prompt.", savedAnswer = "Earlier saved answer.";
const seedPrompt = "Set the fixture variables.", checkPrompt = "Inspect the fixture namespace.";
const seedAnswer = "Variables were set.", checkAnswer = "Namespace check finished.";
const corruptPrompt = "Inspect the fixture after reopening it again.", corruptAnswer = "Second namespace check finished.";
const typed = "KEPT 4100 TYPED", empty = "EMPTY NAMESPACE";
const u = "東京 🐍 é";
const nested = "{'outer': (None, -7, 3.25, ('λ', b'\\x00')), 'inner': {'items': [True, False, '雪']}}";
const dill = option === "--trusted-dill", missing = option === "--missing-dill";
const dillSeed = [
  "import dill as _dill", "assert _dill.__version__ == '0.4.1'",
  "def plus25(n): return kept25 + n", "wide25 = 1 << 96",
  "def _make(n): return lambda extra: n + extra", "closure25 = _make(40)",
  "set25 = {'hi', 5}", "cyclic25 = []", "cyclic25.append(cyclic25)",
  "with open('reopen-check', 'w') as _out: _out.write('retained')",
  "files25 = [_out]", "del _out",
  "class _Tracked:",
  "    def plus(self, n): return self.n + n",
  "    def __getstate__(self): return {'n': 12}",
  "    def __setstate__(self, state):",
  "        with open('loaded-marker', 'ab') as mark: mark.write(b'x')",
  "        self.n = state['n']",
  "custom25 = _Tracked()",
];
const seedCode = [
  "import socket as _s, os as _o", "kept25 = 4100", "unicode25 = " + JSON.stringify(u),
  "bytes25 = b'\\x00\\xff\\x10OK'", "nested25 = " + nested,
  "sock25 = _s.socket()", "oversize25 = b'x' * (20 * 1024 * 1024)",
  ...(dill ? dillSeed : []),
  "with open('seed-count', 'ab', buffering=0) as _count:",
  "    _count.write(b'once\\n')", "    _o.fsync(_count.fileno())",
  "print('SET VARIABLES', _o.getpid())", "del _s, _o, _count",
].join("\n");
function checkCode(revoke: boolean) {
  const extras = revoke ? ["    assert all(k not in globals() for k in ('plus25', 'wide25', 'custom25', 'set25', 'cyclic25', 'closure25'))"] : [
    "    assert plus25(2) == 4102 and wide25 == (1 << 96)",
    "    assert closure25(2) == 42 and custom25.plus(3) == 15",
    "    assert set25 == {'hi', 5} and cyclic25[0] is cyclic25 and custom25.n == 12",
    "    kept25 += 1", "    assert plus25(1) == 4102", "    kept25 -= 1",
  ];
  return [
  "import os as _o",
  "if not any(k in globals() for k in ('kept25', 'unicode25', 'bytes25', 'nested25', 'sock25', 'oversize25')):",
  "    print('" + empty + "', _o.getpid())",
  "else:",
  "    assert type(kept25) is int and kept25 == 4100",
  "    assert type(unicode25) is str and unicode25 == " + JSON.stringify(u),
  "    assert type(bytes25) is bytes and bytes25 == b'\\x00\\xff\\x10OK'",
  "    assert type(nested25) is dict and nested25 == " + nested,
  "    assert type(nested25['outer']) is tuple and type(nested25['inner']['items']) is list",
  "    assert 'sock25' not in globals() and 'oversize25' not in globals()",
  ...(dill ? ["    assert 'files25' not in globals()", ...extras] : []),
  "    print('" + typed + "', _o.getpid())", "del _o",
  ].join("\n");
}

function present<T>(run: () => T): T | undefined {
  try { return run(); }
  catch (error) {
    if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
function proc(pid: number) {
  const raw = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (raw === undefined) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]), "invalid process identity");
  return { pid, birth: fields[19], parent: Number(fields[1]) };
}
type Proc = NonNullable<ReturnType<typeof proc>>;
function kernel(text: string, owner: Proc, cwd: string) {
  const match = /^(SET VARIABLES|KEPT 4100 TYPED|EMPTY NAMESPACE) ([1-9][0-9]*)$/.exec(text.trim());
  assert(match, "unexpected Python tool output");
  const pid = Number(match[2]), child = proc(pid);
  assert(Number.isSafeInteger(pid) && pid > 1 && child && image("/proc/" + pid + "/exe") === pythonImage &&
    realpathSync("/proc/" + pid + "/cwd") === cwd, "wrong interpreter identity");
  let descendant: Proc | undefined = child;
  for (let depth = 0; depth < 8 && descendant && descendant.pid > 1; depth++) {
    if (descendant.parent === owner.pid && proc(owner.pid)?.birth === owner.birth &&
        proc(pid)?.birth === child.birth) return { marker: match[1], child };
    descendant = proc(descendant.parent);
  }
  throw new Error("interpreter did not belong to the owned session");
}
async function bound<T>(task: Promise<T>, label: string, ms = 9000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function readyLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    let pending = "";
    for (;;) {
      const next = await reader.read();
      assert(!next.done, "session closed before readiness");
      pending += Buffer.from(next.value).toString("utf8");
      assert(pending.length <= 4096, "session readiness too large");
      const eol = pending.indexOf("\n");
      if (eol >= 0) return JSON.parse(pending.slice(0, eol));
    }
  } finally { reader.releaseLock(); }
}
async function diagnostics(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder();
  try {
    let tail = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) return tail + decoder.decode();
      tail = (tail + decoder.decode(next.value, { stream: true })).slice(-16384);
    }
  } finally { reader.releaseLock(); }
}
type Frame = { type: string; seq?: number; id?: string; text?: string; isError?: boolean;
  data?: { event?: string; reason?: string; status?: string; stateLost?: boolean };
  saved?: boolean; error?: unknown; warning?: string; message?: string; received?: number };
type Message = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown[] };
const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
const call = (id: string, code: string) => ({
  type: "function", id, function: { name: "python_repl", arguments: JSON.stringify({ code }) },
});
function toolText(messages: Message[], wanted: ReturnType<typeof call>) {
  const metadata = messages.filter(row => row.role === "assistant" &&
    row.tool_calls?.some(candidate => (candidate as { id?: string })?.id === wanted.id));
  assert.equal(metadata.length, 1, "missing or duplicate assistant call");
  assert.deepEqual(metadata[0].tool_calls, [wanted]);
  const result = messages.filter(row => row.role === "tool" && row.tool_call_id === wanted.id);
  assert.equal(result.length, 1, "missing or duplicate tool result");
  assert(typeof result[0].content === "string");
  return result[0].content.trim();
}
const chunk = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
function sse(reply: string | ReturnType<typeof call>) {
  const delta = typeof reply === "string" ? { content: reply } : { tool_calls: [{ ...reply, index: 0 }] };
  return new Response(chunk({ id: "variables32", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
const suspiciousCheckpoint = (message: string) =>
  /checkpoint|snapshot|variable state|restore/i.test(message) &&
  /corrupt|invalid|truncat|unreadable|checksum|damag|discard|lost|fail|ignore|could not|reset/i.test(message);

async function trial(index: number, crash: boolean, revoke = false) {
  const dir = join(root, "trial-" + index), cwd = join(dir, "project"), state = join(dir, "state");
  const home = join(dir, "home"), folder = join(state, "sessions");
  for (const path of [dir, cwd, state, home, folder]) mkdirSync(path, { mode: 0o700 });
  const configure = (trustedDill?: boolean) => writeFileSync(join(state, "settings.json"),
    JSON.stringify({ cell: { python, library, trustedDill } }), { mode: 0o600 });
  configure((dill || missing) ? true : undefined);
  const id = randomUUID(), journal = join(folder, id + ".jsonl"), timestamp = "2026-01-01T00:00:00.000Z";
  const prior = [
    { type: "session", version: 3, id, cwd, timestamp },
    { type: "message", id: "initial-user", parentId: null, timestamp, message: { role: "user", content: savedPrompt } },
    { type: "message", id: "initial-assistant", parentId: "initial-user", timestamp, message: {
      role: "assistant", content: [{ type: "text", text: savedAnswer }], stopReason: "stop",
      api: "openai-completions", provider: "fixture", model,
    } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  writeFileSync(journal, prior);
  const countFile = join(cwd, "seed-count");
  type Phase = "quiet" | "seed" | "restore" | "corrupt";
  let phase: Phase = "quiet", step = 0, posts = 0, fault: unknown;
  let notes: string[] = [], held: ReturnType<typeof setTimeout> | undefined;
  let child: Bun.Subprocess | undefined, socket: Socket | undefined, terminating = false;
  let observed: Proc | undefined, signalMs: number | undefined, abortedContinuation = false;
  const frames: Frame[] = [];
  function begin(next: Phase) { phase = next; step = 0; notes = []; }
  async function wait<T>(label: string, check: () => T | undefined, ms = 12000): Promise<T> {
    const end = performance.now() + ms;
    for (;;) {
      if (fault) throw fault;
      const result = check();
      if (result !== undefined) return result;
      assert(performance.now() < end, label + " timed out");
      await Bun.sleep(4);
    }
  }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    try {
      posts++;
      assert(phase !== "quiet", "provider called without an explicit prompt");
      const active = phase;
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      // Killing immediately after a saved toolResult may cut the body of
      // the seed continuation. Only this exact request may be interrupted.
      const ordinal = posts;
      let body: { model: string; messages: Message[]; tools?: { function: { name: string } }[] };
      try { body = await request.json(); }
      catch (error) {
        if (!crash || active !== "seed" || ordinal !== 2 || step !== 1 || signalMs === undefined ||
            !(error instanceof DOMException && error.name === "AbortError")) throw error;
        abortedContinuation = true;
        return new Response(null, { status: 400 });
      }
      assert(active === phase && body.model === model);
      assert(body.messages.some(row => row.role === "assistant" && text(row.content) === savedAnswer));
      if (active !== "seed" && !crash) {
        assert(body.messages.some(row => row.role === "assistant" && text(row.content) === seedAnswer));
      }
      const prompt = active === "seed" ? seedPrompt : active === "corrupt" ? corruptPrompt : checkPrompt;
      const wanted = call(active + "-variables", active === "seed" ? seedCode : checkCode(revoke));
      const marker = body.messages.findLastIndex(row => row.role === "user" && text(row.content) === prompt);
      assert(marker >= 0, "missing explicit prompt on provider wire");
      switch (++step) {
        case 1:
          assert.equal(marker, body.messages.length - 1, "unexpected active provider prompt");
          assert(body.tools?.some(tool => tool.function.name === "python_repl"), "missing Python tool");
          return sse(wanted);
        case 2: {
          const observation = toolText(body.messages, wanted);
          notes = body.messages.slice(marker + 1).filter(row => row.role === "user").map(row => text(row.content));
          if (active === "seed") {
            assert(/^SET VARIABLES [1-9][0-9]*$/.test(observation), "seed result missing");
            if (!crash) return sse(seedAnswer);
            const stream = new ReadableStream<Uint8Array>({
              start(controller) { held = setTimeout(() => controller.close(), 14000); },
              cancel() { if (held) clearTimeout(held); },
            });
            return new Response(stream, { headers: { "content-type": "text/event-stream" } });
          }
          assert(/^(?:KEPT 4100 TYPED|EMPTY NAMESPACE) [1-9][0-9]*$/.test(observation), "check result missing");
          return sse(active === "corrupt" ? corruptAnswer : checkAnswer);
        }
        default: throw new Error("unexpected additional provider call");
      }
    } catch (error) { fault ??= error; return new Response("fixture rejected request", { status: 400 }); }
  } });
  function send(message: object) {
    assert(socket?.writable, "missing private session socket");
    socket.write(JSON.stringify(message) + "\n");
  }
  async function start() {
    terminating = false;
    frames.length = 0;
    const running = Bun.spawn([binary, "session", "serve", "--offline", "--base-url",
      "http://127.0.0.1:" + provider.port + "/v1", "--model", model, "--resume", journal], {
      cwd, env: { HOME: home, CODEDIVE_HOME: state, TMPDIR: dir, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    child = running;
    const stderr = diagnostics(running.stderr).catch(() => "");
    // The child may have forked without completing exec when spawn returns.
    // Validate the executable at its first protocol boundary, before connecting.
    const ready = await bound(readyLine(running.stdout), "session readiness");
    const owner = proc(running.pid);
    assert(owner?.parent === process.pid && image("/proc/" + running.pid + "/exe") === clientImage, "wrong session owner");
    assert(ready.pid === owner.pid && ready.id === id && ready.activeSessionId === id &&
      isAbsolute(ready.socket) && (dirname(ready.socket) === state ||
        (dirname(ready.socket).startsWith("/proc/" + owner.pid + "/fd/") &&
         /^[0-9]+$/.test(basename(dirname(ready.socket))) && realpathSync(dirname(ready.socket)) === state)) &&
      /^chat-[0-9a-f]{64}\.sock$/.test(basename(ready.socket)) && lstatSync(ready.socket).isSocket(), "wrong private endpoint");
    const connected = createConnection({ path: ready.socket });
    socket = connected;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "", seq = -1;
    connected.on("error", error => { if (socket === connected && !terminating) fault ??= error; });
    connected.on("data", data => {
      if (socket !== connected) return;
      try {
        const lines = (pending + decoder.decode(data, { stream: true })).split("\n");
        pending = lines.pop()!;
        assert(pending.length <= 262144 && frames.length + lines.length < 2048, "fixture frame cap");
        for (const line of lines) {
          const row = JSON.parse(line) as Frame;
          if (row.seq !== undefined) {
            assert(Number.isSafeInteger(row.seq) && (row.type === "snapshot" ? row.seq >= seq : row.seq > seq));
            seq = row.seq;
          }
          if (row.type === "toolResult") row.received = performance.now();
          frames.push(row);
        }
      } catch (error) { fault ??= error; connected.destroy(); }
    });
    await wait("initial snapshot", () => frames.find(row => row.type === "snapshot"));
    return { owner, running, stderr };
  }
  async function reaped() {
    if (!observed) return;
    const deadline = performance.now() + 10000;
    while (proc(observed.pid)?.birth === observed.birth) {
      assert(performance.now() < deadline, "owned interpreter was not reaped");
      await Bun.sleep(4);
    }
    observed = undefined;
  }
  async function stop(run: Awaited<ReturnType<typeof start>>, resultReceived?: number) {
    terminating = true;
    if (resultReceived !== undefined) {
      assert(run.running === child && proc(run.owner.pid)?.birth === run.owner.birth &&
        proc(run.owner.pid)?.parent === process.pid && image("/proc/" + run.owner.pid + "/exe") === clientImage,
        "owner changed before signal");
      signalMs = performance.now() - resultReceived;
      assert(signalMs <= 500, "fixture missed the immediate crash window");
      run.running.kill("SIGKILL");
    } else send({ type: "shutdown" });
    const code = await bound(run.running.exited, "session stop");
    if (resultReceived !== undefined) assert.equal(run.running.signalCode, "SIGKILL");
    else assert.equal(code, 0);
    socket?.destroy();
    socket = undefined;
    await reaped();
    child = undefined;
  }
  async function observe(run: Awaited<ReturnType<typeof start>>, expected: Phase) {
    const result = await wait("durable " + expected + " tool result", () => frames.find(row =>
      row.type === "toolResult" && row.id === expected + "-variables"));
    assert(result.isError === false && typeof result.text === "string" && result.received !== undefined,
      expected + " failed in the synthetic cell: " + String(result.text).slice(-480));
    const state = kernel(result.text, run.owner, cwd);
    observed = state.child;
    return { marker: state.marker, received: result.received };
  }
  async function finishAndStop(run: Awaited<ReturnType<typeof start>>, expected: string) {
    const done = await wait("committed final answer", () => frames.find(row => row.type === "done"));
    assert.equal(done.saved, true);
    assert.equal(done.error, null);
    await stop(run);
    const journalBytes = readFileSync(journal, "utf8");
    assert(journalBytes.startsWith(prior) && journalBytes.endsWith("\n"));
    const rows = journalBytes.trimEnd().split("\n").map(row => JSON.parse(row));
    assert.equal(rows.filter(row => row.type === "message" && row.message.role === "assistant" &&
      row.message.stopReason === "stop" && text(row.message.content) === expected).length, 1);
  }
  function checkpoint() {
    const directory = join(state, "checkpoints");
    const matches = (present(() => readdirSync(directory)) ?? []).filter(name => /^[0-9a-f]{64}$/.test(name))
      .map(name => join(directory, name, "variables.bin")).filter(path => present(() => lstatSync(path)));
    assert(matches.length <= 1, "unexpected checkpoint identity");
    const path = matches[0];
    if (!path) return;
    const info = lstatSync(path);
    assert(info.isFile() && info.nlink === 1 && info.size > 8 && info.size < 256 * 1024 &&
      realpathSync(path) === path, "checkpoint escaped the fixture or kept oversize data");
    return path;
  }
  async function rawCell(code: string) {
    const at = frames.length;
    send({ type: "cell", action: "execute", code });
    const accepted = await wait("cell admission", () => frames.slice(at).find(row => row.type === "cellAccepted"));
    assert(accepted.id);
    const done = await wait("cell completion", () => frames.slice(at).find(row =>
      row.type === "cell" && row.id === accepted.id && row.data?.event === "done"));
    return done.data!;
  }
  async function reopen(expected: "restore" | "corrupt") {
    begin("quiet");
    const count = posts, run = await start();
    await Bun.sleep(500);
    if (fault) throw fault;
    assert.equal(posts, count, "reopen repeated provider work");
    if (expected === "restore" && !crash && !option) {
      // A failed startup has never run user code. The same session must
      // retry the intact snapshot instead of clearing it on the next call.
      const file = checkpoint()!;
      const lock = join(dirname(file), "writer"), original = readFileSync(file);
      assert(lstatSync(lock).isFile());
      chmodSync(lock, 0o640);
      try {
        const failed = await rawCell("raise AssertionError('unreachable')");
        assert.equal(failed.status, "error");
        assert.equal(failed.stateLost, false);
        assert.match(failed.reason ?? "", /retry variable recovery/);
      } finally { chmodSync(lock, 0o600); }
      assert.deepEqual(readFileSync(file), original);
    }
    begin(expected);
    send({ type: "prompt", text: expected === "corrupt" ? corruptPrompt : checkPrompt });
    const outcome = await observe(run, expected);
    await finishAndStop(run, expected === "corrupt" ? corruptAnswer : checkAnswer);
    assert.equal(posts - count, 2);
    const warnings = [...notes, ...frames.flatMap(row =>
      row.type === "warning" ? [row.message ?? ""] : row.type === "snapshot" ? [row.warning ?? ""] : [])];
    warnings.push(...(await bound(run.stderr, "diagnostic close")).split("\n"));
    return { outcome: outcome.marker, warnings, notes: [...notes] };
  }
  try {
    const run = await start();
    begin("seed");
    send({ type: "prompt", text: seedPrompt });
    const seed = await observe(run, "seed");
    assert.equal(seed.marker, "SET VARIABLES");
    if (crash) await stop(run, seed.received);
    else await finishAndStop(run, seedAnswer);
    assert(posts >= 1 && posts <= 2 && (crash || posts === 2), "seed request count");
    assert.equal(readFileSync(countFile, "utf8"), "once\n");
    const saved = checkpoint();
    if (!crash) assert(saved, "missing committed variables.bin after immediate idle shutdown");
    if (revoke) configure(false);
    const restored = await reopen("restore");
    if (missing) assert(restored.notes.some(note => /dill.*unavailable/.test(note)));
    if (dill) {
      assert.equal(readFileSync(join(cwd, "reopen-check"), "utf8"), "retained");
      assert(restored.notes.some(note => note.includes("files25")));
      if (revoke) assert(restored.notes.some(note => note.includes("plus25 (dill-disabled)")));
      assert.equal(present(() => readFileSync(join(cwd, "loaded-marker"), "utf8")), revoke ? undefined : "x");
    }
    assert.equal(readFileSync(countFile, "utf8"), "once\n", "Python code was replayed");
    if (restored.outcome === typed) {
      assert(saved, "typed state reappeared without a checkpoint");
      assert(restored.notes.some(note => /\bsock25\b/.test(note)) && restored.notes.some(note => /\boversize25\b/.test(note)),
        "restoration did not tell the model both omitted names");
    } else assert(crash && restored.outcome === empty, "normal typed checkpoint did not restore");
    if (revoke) {
      // While disabled, the executable records stayed inert on disk. Only
      // another explicit opt-in can load them into a new interpreter.
      begin("quiet");
      configure(true);
      const before = posts, next = await start();
      assert.equal((await rawCell("assert plus25(1) == 4101 and closure25(2) == 42 and custom25.n == 12")).status, "ok");
      await stop(next);
      assert.equal(posts, before);
      assert.equal(readFileSync(join(cwd, "loaded-marker"), "utf8"), "x");
    }
    if (!crash) {
      const file = checkpoint();
      assert(file && file === saved);
      const damaged = readFileSync(file);
      damaged[damaged.length - 1] ^= 1;
      writeFileSync(file, damaged);
      const corrupt = await reopen("corrupt");
      assert.equal(corrupt.outcome, empty, "corrupt checkpoint installed partial state");
      assert(corrupt.warnings.some(suspiciousCheckpoint), "missing explicit checkpoint damage warning");
      if (dill) assert.equal(present(() => readFileSync(join(cwd, "loaded-marker"), "utf8")), "x",
        "an invalid checkpoint ran a reducer");
      assert.equal(readFileSync(countFile, "utf8"), "once\n");
    }
    if (fault) throw fault;
    return { recovered: restored.outcome === typed, signalMs, abortedContinuation };
  } finally {
    terminating = true;
    socket?.destroy();
    try {
      if (child && child.exitCode === null && !child.signalCode) {
        child.kill("SIGKILL");
        await bound(child.exited, "owned session cleanup");
      }
      await reaped();
    } finally {
      if (held) clearTimeout(held);
      provider.stop(true);
    }
  }
}

try {
  assert((await trial(0, false)).recovered);
  let recovered = 0, maxSignalMs = 0, abortedBodies = 0;
  if (dill) assert((await trial(1, false, true)).recovered);
  if (option === "--extended") {
    for (let n = 1; n <= 8; n++) {
      const run = await trial(n, true);
      assert(run.signalMs !== undefined);
      maxSignalMs = Math.max(maxSignalMs, run.signalMs);
      if (run.recovered) recovered++;
      if (run.abortedContinuation) abortedBodies++;
    }
    assert(recovered >= 7, "immediate owner kills recovered " + recovered + " of 8");
  }
  console.log(JSON.stringify({ normal_restored: true, omissions_visible: true, corrupt_empty: true,
    seed_replayed: false, startup_retry: !option, trusted_dill_and_revocation: dill, missing_dill: missing,
    crash_trials: option === "--extended" ? 8 : 0, crash_recovered: recovered,
    interrupted_continuation_bodies: abortedBodies,
    max_signal_after_result_ms: option === "--extended" ? Math.ceil(maxSignalMs) : null }));
} finally { rmSync(root, { recursive: true, force: true }); }
