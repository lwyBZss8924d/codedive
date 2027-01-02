// Linux PTY probe. Run directly under a disposable container's init with --network none.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , candidate, helper, ...extra] = Bun.argv;
assert(candidate && helper && isAbsolute(candidate) && isAbsolute(helper) && !extra.length,
  "usage: bun worker-retry.ts /abs/codedive /abs/bench/c01-runner/pty.ts");
function isolated() {
  assert(process.platform === "linux" && process.pid > 1 && process.ppid === 1 &&
    /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "requires a private Linux PID namespace with init");
  assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "expected an isolated loopback-only network namespace");
}
isolated();
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const libc = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
});
const root = realpathSync(mkdtempSync("/tmp/cd-worker-retry-")), binary = join(root, "client"), model = "mock";
const ask = "Run the first fixture turn", queued = "Run the queued follow-up", next = "Run a further ordinary prompt";
const partial = "visible held reply", queueHead = "queued result", queueTail = " completed once";
const retryAnswer = "explicit retry result", nextAnswer = "ordinary next result", draft = "private unsent recovery draft";
const editor = "ready> " + draft, emptyEditor = "ready>", queueRow = "Follow-up 1: " + queued;
const active = (grid: string) => /^running\b/im.test(grid);
const idle = (grid: string) => /^idle\b/im.test(grid);
const line = (grid: string, value: string) => grid.split("\n").includes(value);
const once = (grid: string, value: string) => grid.split(value).length === 2;
const image = (path: string) => { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; };
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
function present<T>(read: () => T): T | undefined {
  try { return read(); } catch (error) { if (!["ENOENT", "ESRCH"].includes(errorCode(error) ?? "")) throw error; }
}
type Identity = { pid: number; birth: string; parent: number; state: string };
function proc(pid: number): Identity | undefined {
  const raw = present(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(raw.startsWith(`${pid} (`) && end > 0 && /^\d+$/.test(fields[19]), "invalid /proc worker identity");
  return { pid, birth: fields[19], parent: Number(fields[1]), state: fields[0] };
}
const gone = (p: Identity) => proc(p.pid)?.birth !== p.birth;
function worker(pid: number, manager: Identity, directory: string) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== manager.pid);
  const info = proc(pid), entry = `/proc/${pid}`;
  assert(info?.parent === manager.pid && !/[ZXx]/.test(info.state) && !gone(manager) &&
    statSync(entry).uid === process.geteuid?.() && image(entry + "/exe") === image(binary), "worker is outside the fixture");
  assert.equal(readFileSync(entry + "/cmdline", "utf8").split("\0")[1], "worker");
  assert.equal(readlinkSync(entry + "/cwd"), directory);
  assert.equal(proc(pid)?.birth, info.birth, "worker identity changed");
  return info;
}
function killWorker(known: Identity, manager: Identity, directory: string) {
  isolated();
  assert.equal(worker(known.pid, manager, directory).birth, known.birth);
  const fd = libc.symbols.pidfd_open(known.pid, 0);
  assert(fd >= 0, "owned worker pidfd unavailable");
  try {
    assert.equal(worker(known.pid, manager, directory).birth, known.birth);
    assert.equal(libc.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "owned worker signal failed");
  } finally { libc.symbols.close(fd); }
}

function exchange(path: string, request?: object) {
  return new Promise<any>((resolve, reject) => {
    const socket = createConnection({ path }).setEncoding("utf8");
    let text = "";
    socket.setTimeout(1200, () => { resolve(undefined); socket.destroy(); });
    if (request) socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (part: string) => {
      try {
        text += part;
        assert(text.length <= 16384, "oversized fixture control reply");
        for (;;) {
          const end = text.indexOf("\n");
          if (end < 0) return;
          const row = JSON.parse(text.slice(0, end));
          text = text.slice(end + 1);
          if (request && "type" in request && request.type === "retry" && row.seq !== undefined) continue;
          resolve(row);
          break;
        }
      } catch (error) { reject(error); }
      socket.destroy();
    });
    socket.once("error", error => {
      if (["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(errorCode(error) ?? "")) resolve(undefined);
      else reject(error);
    });
    socket.once("close", () => resolve(undefined));
  });
}

async function bounded<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  })]); }
  finally { clearTimeout(timer); }
}

const encoder = new TextEncoder();
function data(text: string, finish_reason: string | null = null, selected = model) {
  return "data: " + JSON.stringify({ id: "worker-retry", model: selected, choices: [{ index: 0,
    delta: { content: text }, finish_reason }] }) + "\n\n";
}
const done = (text: string, selected = model) => data(text, "stop", selected) + "data: [DONE]\n\n";
const sse = (body: string | ReadableStream<Uint8Array>) => new Response(body, { headers: { "content-type": "text/event-stream" } });
type Child = ReturnType<typeof Bun.spawn>;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;

const pins = {
  none: [], model: ["--model", "before"], thinking: ["--thinking", "low"],
  both: ["--model", "before", "--thinking", "low"],
};
type Mode = "retry" | "missing" | "unchanged" | "effort" | "model" | "both";
async function scenario(source: "local" | "named" | "fallback", startup: keyof typeof pins, mode: Mode = "retry") {
  const withhold = mode === "missing", switching = mode !== "retry" && !withhold;
  const conflict = switching && startup === "none", freshPrompt = "fresh draft";
  const base = join(root, [source, startup, mode].join("-")), cwd = join(base, "project");
  const moved = join(base, "temporarily-away"), home = join(base, "home");
  const state = source === "fallback" ? join(home, ".codedive") : join(base, "agent");
  const profile = source === "fallback" ? join(home, ".prime/agent") : state, socket = join(state, "door.sock");
  for (const dir of [home, state, cwd, profile]) mkdirSync(dir, { mode: 0o700, recursive: true });
  const env: Record<string, string> = { HOME: home, TMPDIR: base, XDG_RUNTIME_DIR: base,
    PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
  if (source !== "fallback") env.CODEDIVE_HOME = state;
  const cmd = (...args: string[]) => [binary, "--socket", socket, ...args];
  const expected = switching ? (conflict ? [] : [freshPrompt]) : withhold ? [ask, queued, ask] : [ask, queued, ask, next];
  const posts: string[] = [], faults: unknown[] = [], known: Identity[] = [];
  let allowed = switching ? 0 : 1, attempts = 0, closing = false, hiddenAt = 0, missingMs = 0;
  let server: ReturnType<typeof Bun.serve> | undefined, terminal: Bun.Terminal | undefined;
  let door: Child | undefined, ui: Child | undefined, manager: Identity | undefined;
  let cut: Identity | undefined, queueStream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let grid = "", mark = 0, bytesSeen = 0, interruptAt = 0, hintAt = 0, diagnosticAt = 0;
  const screen = new TerminalScreen((value: string) => {
    grid = value;
    mark++;
    if (/\binterrupted\b/i.test(value)) interruptAt = mark;
    if (/Ctrl[+ -]+R\b/i.test(value)) hintAt = mark;
    if (/No such file or directory|os error\s+2\b|ENOENT|(?:project|working directory|cwd).{0,45}(?:missing|unavailable|not found)/i.test(value)) {
      diagnosticAt = mark;
    }
  });

  async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 9000): Promise<T> {
    const end = performance.now() + ms;
    for (;;) {
      if (!closing && faults.length) throw faults[0];
      const value = await read();
      if (value !== undefined) return value;
      assert(performance.now() < end, `${label} timed out after ${posts.length} POSTs\n${grid.slice(-440)}`);
      await Bun.sleep(12);
    }
  }
  function draw(label: string, check: (value: string) => boolean) {
    return wait(label, () => {
      assert(ui && alive(ui), `display exited before ${label}`);
      return check(grid) ? true : undefined;
    });
  }
  function send(value: string) {
    assert(ui && terminal && alive(ui));
    screen.input();
    terminal.write(value);
  }
  async function roster(previous?: string) {
    const value = await exchange(socket, { op: "list", cwd });
    if (!value) return;
    assert(door && value.pid === door.pid && Array.isArray(value.sessions) &&
      value.sessions.length <= (previous ? 2 : 1), "wrong manager or extra worker");
    const room = value.sessions.find((entry: { activeSessionId: string }) => entry.activeSessionId !== previous);
    if (!room) return;
    assert(typeof room.activeSessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(room.activeSessionId) &&
      typeof room.socket === "string" && isAbsolute(room.socket) && Number.isSafeInteger(room.pid) &&
      (room.socket === join(state, basename(room.socket)) || room.socket.startsWith("/proc/" + room.pid + "/fd/")) &&
      realpathSync(room.socket) === join(state, basename(room.socket)) &&
      /^chat-[0-9a-f]{64}\.sock$/.test(basename(room.socket)), "invalid room returned by private manager");
    return room as { activeSessionId: string; socket: string; pid: number };
  }
  const directoryInode = image(cwd);
  function restoreDirectory() {
    if (!hiddenAt) return;
    assert(!lstatSync(cwd, { throwIfNoEntry: false }) && image(moved) === directoryInode, "disposable directory changed while away");
    renameSync(moved, cwd);
    missingMs = performance.now() - hiddenAt;
    hiddenAt = 0;
  }

  let failure: unknown;
  try {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 65536,
      async fetch(request) {
        const index = attempts++;
        try {
          assert(index < allowed && index < expected.length && request.method === "POST" &&
            new URL(request.url).pathname === "/v1/chat/completions" && !request.headers.has("authorization") &&
            !request.headers.has("proxy-authorization"), "unexpected, early, or duplicate provider request");
          const body = await request.json(), user = body.messages.at(-1);
          if (switching) {
            assert.equal(body.model, "before");
            assert.equal(body.reasoning_effort, "low");
            assert.equal(body.stream, true);
            const [instructions, ...chat] = body.messages;
            // Only models.json can say that the model thinks.
            assert.equal(instructions.role, source === "local" ? "system" : "developer");
            assert.deepEqual(chat, [{ role: "user", content: freshPrompt }]);
            posts.push(user.content);
            return sse(done(nextAnswer, "before"));
          }
          assert(body.model === model && body.stream === true && user.role === "user" && user.content === expected[index] &&
            !JSON.stringify(body).includes(draft), `wrong prompt or leaked draft at POST ${index + 1}`);
          if (!withhold) assert.equal(body.reasoning_effort, "high", "worker lost the accepted effort");
          if (index === 1) {
            assert(cut && !hiddenAt, "queue ran before crash recovery");
            const old = proc(cut.pid);
            assert(old?.birth !== cut.birth || /[ZXx]/.test(old.state), "queue ran on the original worker");
          }
          posts.push(user.content);
          if (index === 0) return sse(new ReadableStream<Uint8Array>({ start(channel) {
            channel.enqueue(encoder.encode(data(partial)));
          } }));
          if (index === 1) return sse(new ReadableStream<Uint8Array>({ start(channel) {
            queueStream = channel;
            channel.enqueue(encoder.encode(data(queueHead)));
          } }));
          return sse(done(index === 2 ? retryAnswer : nextAnswer));
        } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
      },
    });
    const settings = join(profile, "settings.json");
    const defaults = withhold ? { defaultModel: model } : { defaultModel: "before", defaultThinkingLevel: "low" };
    writeFileSync(settings, JSON.stringify({ defaultProvider: "fixture", ...defaults }), { mode: 0o600 });
    writeFileSync(join(profile, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
      models: ["before", model].map(id => ({ id, reasoning: true, contextWindow: 20000, maxTokens: 1000 })),
    } } }), { mode: 0o600 });
    const route = source === "local" ? ["--local", String(server.port)] :
      source === "named" ? ["--provider", "fixture"] : ["--offline"];
    const initial = withhold ? ["--model", model] : pins[startup];
    // Retain the unpinned manager with a pinned display. In every other
    // case serve gets exactly the options it would inherit on UI launch.
    const display = startup === "none" ? pins.both : initial;
    door = Bun.spawn(cmd("serve", state, ...route, ...initial), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await wait("private manager socket", () => {
      assert(door && alive(door), "foreground manager exited before binding");
      return lstatSync(socket, { throwIfNoEntry: false })?.isSocket() ? true : undefined;
    });
    manager = proc(door.pid);
    assert(manager?.parent === process.pid && image(`/proc/${door.pid}/exe`) === image(binary));
    terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
      if (bytesSeen > 256 * 1024) return;
      bytesSeen += bytes.length;
      if (bytesSeen > 256 * 1024) { faults.push(new Error("display output limit exceeded")); return; }
      try { screen.write(bytes, (reply: string) => { term.write(reply); }); }
      catch (error) { faults.push(error); }
    } });
    ui = Bun.spawn(cmd("ui", state, ...route, ...display, "--sync"), { cwd, env, terminal });
    await draw("ready editor", value => line(value, emptyEditor));
    const original = switching ? await wait("initial room", roster) : undefined;
    const initialSnapshot = original && await exchange(original.socket);
    const effortEdit = mode === "retry" || mode === "effort" || mode === "both";
    const modelEdit = mode === "retry" || mode === "model" || mode === "both";
    if (effortEdit) {
      send("/effort high\r");
      await draw("accepted effort", value => value.includes("Saved preferences for before"));
    }
    if (modelEdit) {
      send("/model next\r");
      await draw("accepted model", value => value.includes("Saved preferences for " + model));
    }
    if (!withhold) {
      const saved = JSON.parse(readFileSync(settings, "utf8"));
      assert.deepEqual([saved.defaultModel, saved.defaultThinkingLevel], [modelEdit ? model : "before", effortEdit ? "high" : "low"]);
      if (source === "fallback") assert(!lstatSync(join(state, "settings.json"), { throwIfNoEntry: false }));
      assert.equal(attempts, 0);
    }
    if (switching) {
      assert(original && initialSnapshot?.id === original.activeSessionId && initialSnapshot.model === "before");
      known.push(worker(original.pid, manager, cwd));
      const edited = await exchange(original.socket);
      const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
      assert.equal(edited.model, modelEdit ? model : "before");
      assert.deepEqual(edited.route, { ...initialSnapshot.route, model: hash(edited.model), thinking: hash(effortEdit ? "high" : "low") });
      const at = mark;
      send(conflict ? "/new -- " + freshPrompt + "\r" : "/new\r");
      const room = await wait("second live room", () => roster(original.activeSessionId));
      assert.notEqual(room.pid, original.pid);
      assert.notEqual(basename(room.socket), basename(original.socket));
      known.push(worker(room.pid, manager, cwd));
      const fresh = await exchange(room.socket);
      assert.equal(fresh.id, room.activeSessionId);
      assert.equal(fresh.model, conflict ? model : "before");
      assert.deepEqual(fresh.route, conflict ? edited.route : initialSnapshot.route);
      assert.equal(attempts, 0);
      if (conflict) {
        // An unpinned manager picked up the saved defaults. The terminal's
        // original requirements must still block even an inline prompt.
        await draw("real conflict", value => value.includes("settings conflict") && line(value, "offline> " + freshPrompt));
        send("\x01\x0b");
        await draw("cleared blocked prompt", value => line(value, "offline>"));
      } else {
        // With no edits, /new can leave the entire ready screen unchanged.
        await draw("new chat ready", value => (mode === "unchanged" || mark > at) && line(value, emptyEditor) &&
          !value.includes("starting a new session") && !value.includes("Saved preferences"));
        const beforeTyping = mark;
        send(freshPrompt);
        await draw("same display ready after /new", value => mark > beforeTyping && line(value, "ready> " + freshPrompt));
        allowed = 1;
        send("\r");
        await draw("first answer on the original route", value => idle(value) && once(value, nextAnswer) && line(value, emptyEditor));
      }
      const prior = await exchange(original.socket);
      assert.deepEqual(prior.route, edited.route);
      assert.equal(prior.turn, 0);
      assert.equal((await exchange(room.socket)).turn, expected.length);
      send("\x04");
      assert.equal(await bounded(ui.exited, "same display detach"), 0);
      assert(!ui.signalCode);
      assert.deepEqual(posts, expected);
      assert.equal(attempts, expected.length);
      return { source, startup, mode, posts: posts.length, conflict };
    }
    send(ask + "\r");
    await draw("streaming prefix", value => active(value) && once(value, partial));
    send(queued + "\x1b\r");
    await draw("waiting follow-up admitted", value => active(value) && line(value, queueRow) && line(value, emptyEditor));
    send(draft);
    await draw("draft before crash", value => line(value, editor) && line(value, queueRow));
    assert.deepEqual(posts, [ask]);
    const before = await wait("live session roster", roster);
    const old = worker(before.pid, manager, cwd);
    known.push(old);
    const dir = join(state, "sessions"), [file, ...extraFiles] = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
    assert(file && extraFiles.length === 0);
    const journal = join(dir, file), originalBytes = readFileSync(journal), originalInode = image(journal);
    assert(!originalBytes.toString().split("\n").some(row => row && JSON.parse(row).message?.role === "assistant"));
    const acknowledged = await exchange(before.socket);
    assert.equal(acknowledged.model, model);
    if (source === "named" && startup === "both") {
      // Simulate another chat changing both user defaults after our ack.
      writeFileSync(settings, JSON.stringify({ defaultProvider: "fixture", ...defaults }));
    }
    if (withhold) { renameSync(cwd, moved); hiddenAt = performance.now(); }
    const beforeCut = mark;
    killWorker(old, manager, withhold ? moved : cwd);
    cut = old;
    allowed = 2;
    if (withhold) {
      await Bun.sleep(Math.max(0, 1150 - (performance.now() - hiddenAt)));
      restoreDirectory();
      assert(missingMs >= 950 && missingMs <= 2200, `project unavailable for ${Math.round(missingMs)} ms`);
    }
    await wait("old worker reaped", () => gone(old) ? true : undefined);
    const replacement = await wait("replacement worker without another attach", async () => {
      const room = await roster();
      return room && (room.pid !== old.pid || proc(room.pid)?.birth !== old.birth) ? room : undefined;
    }, 18000);
    assert.equal(replacement.activeSessionId, before.activeSessionId);
    assert.equal(basename(replacement.socket), basename(before.socket));
    assert.equal(realpathSync(replacement.socket), join(state, basename(before.socket)));
    const resumed = worker(replacement.pid, manager, cwd);
    assert(resumed.pid !== old.pid || resumed.birth !== old.birth);
    known.push(resumed);
    await wait("interrupted status on existing display", () => interruptAt > beforeCut ? true : undefined);
    if (withhold) await wait("visible missing-project launch cause", () => diagnosticAt > beforeCut ? true : undefined);
    await draw("automatic queued progress with original draft", value => active(value) && once(value, queueHead) &&
      line(value, editor) && !line(value, queueRow));
    assert.deepEqual(posts, [ask, queued]);
    assert(queueStream);
    queueStream.enqueue(encoder.encode(done(queueTail)));
    queueStream.close();
    await draw("queue drained and draft preserved", value => idle(value) && once(value, queueHead + queueTail) &&
      line(value, editor) && !line(value, queueRow));
    assert.deepEqual(posts, [ask, queued]);
    await wait("Ctrl+R hint after interruption", () => hintAt > beforeCut ? true : undefined);
    const snapshot = await exchange(replacement.socket);
    assert(snapshot?.id === before.activeSessionId && typeof snapshot.interrupted === "string");
    assert.deepEqual(snapshot.route, acknowledged.route);
    const retry = { type: "retry", id: snapshot.interrupted };
    allowed = 3;
    if (withhold) {
      const replies = await Promise.all([exchange(replacement.socket, retry), exchange(replacement.socket, retry)]);
      assert.deepEqual(replies.map(row => row?.type).sort(), ["accepted", "error"]);
      assert.match(replies.find(row => row.type === "error").message, /no matching interrupted prompt/);
    } else {
      send("\x12");
    }
    await draw("single explicit retry with unchanged draft", value =>
      idle(value) && once(value, retryAnswer) && line(value, editor));
    assert.deepEqual(posts, [ask, queued, ask]);
    assert.equal((await exchange(replacement.socket))?.interrupted, null);
    assert.equal((await exchange(replacement.socket, retry))?.type, "error");
    send("\x01\x0b");
    await draw("editor cleared without sending draft", value => line(value, emptyEditor) && !value.includes(draft));
    if (!withhold) {
      allowed = 4;
      send(next + "\r");
      await draw("ordinary next reply", value => idle(value) && once(value, nextAnswer));
    }
    const saved = readFileSync(journal);
    assert(image(journal) === originalInode && saved.subarray(0, originalBytes.length).equals(originalBytes) && !saved.includes(draft));
    assert.deepEqual(posts, expected);
    assert.equal(attempts, expected.length);
    send("\x04");
    assert.equal(await bounded(ui.exited, "display detach"), 0);
    assert(!ui.signalCode);
    if (startup === "both") {
      const other = await exchange(socket, { op: "open", cwd });
      assert(other?.activeSessionId && other.activeSessionId !== before.activeSessionId);
      known.push(worker(other.pid, manager, cwd));
      const fresh = await exchange(other.socket);
      assert.equal(fresh.model, "before");
      assert.notEqual(fresh.route.thinking, snapshot.route.thinking);
    }
    return { source, startup, posts: posts.length, missingMs: Math.round(missingMs) };
  } catch (error) { failure = error; throw error; }
  finally {
    closing = true;
    const failures: unknown[] = [];
    try { restoreDirectory(); } catch (error) { failures.push(error); }
    try { terminal?.close(); if (ui) await bounded(ui.exited, "display closeout", 2500); } catch (error) { failures.push(error); }
    try {
      if (door && alive(door)) {
        assert(manager && !gone(manager) && lstatSync(socket).isSocket(), "manager identity unconfirmed at closeout");
        const result = await exchange(socket, { op: "shutdown", cwd });
        assert(result?.shutdown === true, "managed shutdown was not acknowledged");
      }
      if (door) await bounded(door.exited, "manager closeout");
      await wait("known workers reaped", () => known.every(gone) ? true : undefined, 4000);
    } catch (error) { failures.push(error); }
    try { if (server) await bounded(Promise.resolve(server.stop(true)), "mock closeout", 1500); } catch (error) { failures.push(error); }
    if (faults.length && !failure) failures.push(faults[0]);
    if (failures.length) throw new AggregateError(failure ? [failure, ...failures] : failures, "fixture closeout unconfirmed");
  }
}

try {
  copyFileSync(realpathSync(candidate), binary, constants.COPYFILE_EXCL);
  chmodSync(binary, 0o700);
  const digest = (file: string) => new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  const binarySha256 = digest(binary);
  assert.equal(binarySha256, digest(candidate));
  const matrix = [];
  for (const source of ["local", "named", "fallback"] as const) {
    for (const startup of ["none", "model", "thinking", "both"] as const) {
      matrix.push(await scenario(source, startup));
    }
  }
  const missing = await scenario("local", "model", "missing");
  assert(matrix.every(row => row.posts === 4) && missing.posts === 3);
  const runs = matrix.length + 1, recoveryPosts = matrix.reduce((n, row) => n + row.posts, missing.posts);
  const fresh = [];
  for (const source of ["local", "named", "fallback"] as const) {
    for (const edit of ["unchanged", "effort", "model", "both"] as const) {
      fresh.push(await scenario(source, "both", edit));
    }
  }
  const refused = await scenario("named", "none", "both");
  assert(fresh.every(row => row.posts === 1) && refused.posts === 0);
  const providerPosts = recoveryPosts + fresh.length;
  rmSync(root, { recursive: true, force: true });
  console.log(JSON.stringify({ binarySha256, matrix, fresh, refused, recoveryPosts, providerPosts, updatedPinsRecovered: true,
    explicitRetries: runs, racingClients: 2, staleRefusals: runs, automaticQueuedRuns: runs, missingProjectMs: missing.missingMs }));
} finally { libc.close(); }
