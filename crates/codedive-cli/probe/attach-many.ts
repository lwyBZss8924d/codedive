// Run directly in disposable Linux Docker with --init --network none.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , candidate, helper, ...extra] = Bun.argv;
assert(process.platform === "linux" && candidate && helper && isAbsolute(candidate) && isAbsolute(helper) && !extra.length,
  "usage: bun attach-many.ts /abs/codedive /abs/bench/c01-runner/pty.ts");
assert(process.ppid === 1 && /^(docker-init|tini|catatonit|dumb-init|podman-init)$/
  .test(readFileSync("/proc/1/comm", "utf8").trim()), "run directly under a private container init");
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "expected a loopback-only network namespace");
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const binary = realpathSync(candidate), root = realpathSync(mkdtempSync("/tmp/cd-attach-many-"));
const state = join(root, "agent"), home = join(root, "home"), cwd = join(root, "project");
const socket = join(state, "door.sock"), sessions = join(state, "sessions"), model = "mock";
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const prompt = "Start one streaming reply", draft = "Private unsent fixture draft";
const rounds = 25, seed = 0x22a771c5, label = "attach tally ";
const lines = Array.from({ length: rounds + 2 }, (_, i) =>
  `${label}${String(i + 1).padStart(2, "0")}  Ω  a bounded fragment with beginning and ending words`);
const answer = lines.join("\n"), encoder = new TextEncoder(), faults: unknown[] = [];
let random = seed, posts = 0, calls = 0, released = 0, stopping = false;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
const scenarioDeadline = performance.now() + 180000;
const command = (...args: string[]) => [binary, "--socket", socket, ...args];
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function randomBelow(limit: number) {
  random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
  return random % limit;
}

async function wait<T>(label: string, read: () => T | undefined, ms = 9000, checkFaults = true): Promise<T> {
  const deadline = checkFaults ? Math.min(performance.now() + ms, scenarioDeadline) : performance.now() + ms;
  for (;;) {
    if (checkFaults && faults.length) throw faults[0];
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, `${label} timed out after ${calls} attaches and ${posts} POSTs`);
    await Bun.sleep(5);
  }
}

async function bounded<T>(event: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([event, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
  })]); }
  finally { clearTimeout(timer); }
}

async function together<T>(operations: Promise<T>[]) {
  const results = await Promise.allSettled(operations);
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

type Child = ReturnType<typeof Bun.spawn>;
const alive = (child: Child) => child.exitCode === null && !child.signalCode;
let manager: Child | undefined, monitor: ReturnType<typeof setInterval> | undefined;
async function control(...args: string[]) {
  const child = Bun.spawn(command(...args), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  try {
    const [code, out] = await bounded(Promise.all([child.exited, new Response(child.stdout).text()]), args[0]);
    assert(code === 0 && !child.signalCode && out.length < 16384, `${args[0]} failed`);
    return JSON.parse(out);
  } finally {
    if (alive(child)) child.kill("SIGKILL");
    await bounded(child.exited, "control child reaped", 1500);
  }
}

function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function proc(pid: number) {
  const raw = present(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(end >= 0 && raw.startsWith(`${pid} (`) && /^\d+$/.test(fields[19]));
  return { state: fields[0], parent: Number(fields[1]), birth: fields[19] };
}

async function room() {
  const reply = await control("list", "--json");
  assert(manager && reply.pid === manager.pid && Array.isArray(reply.sessions) && reply.sessions.length === 1);
  const { activeSessionId: id, pid, socket: path } = reply.sessions[0];
  assert(typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) && Number.isSafeInteger(pid) && pid > 1 &&
    typeof path === "string" && path.startsWith(state + "/") && exists(path)?.isSocket());
  const worker = proc(pid);
  assert(worker?.parent === manager.pid && !/[ZXx]/.test(worker.state), "worker is not a live manager child");
  return { id: id as string, pid: pid as number, path: path as string, birth: worker.birth };
}
type Room = Awaited<ReturnType<typeof room>>;
let initial: Room | undefined;
function sameWorker(known: Room) {
  assert(manager && alive(manager), "owned manager exited during attachment");
  const pids = readFileSync(`/proc/${manager.pid}/task/${manager.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
  const workers = pids.map(Number).filter(pid => {
    const info = proc(pid);
    return info?.parent === manager!.pid && !/[ZXx]/.test(info.state) &&
      present(() => readFileSync(`/proc/${pid}/cmdline`, "utf8"))?.split("\0")[1] === "worker";
  });
  assert.deepEqual(workers, [known.pid], "attach changed the owned worker set");
  assert.equal(proc(known.pid)?.birth, known.birth, "worker birth changed");
}

const displays = new Set<ReturnType<typeof display>>();
function display(args: string[]) {
  let grid = "", bytesSeen = 0, closed = false;
  const parser = new TerminalScreen((text: string) => { grid = text; });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    if (bytesSeen > 128 * 1024) return;
    bytesSeen += bytes.length;
    if (bytesSeen > 128 * 1024) { faults.push(new Error("display output limit exceeded")); return; }
    try { parser.write(bytes, (reply: string) => { term.write(reply); }); }
    catch (error) { faults.push(error); }
  } });
  let child: Child;
  try { child = Bun.spawn(args, { cwd, env, terminal }); }
  catch (error) { terminal.close(); throw error; }
  const shown = {
    grid: () => grid,
    draw(label: string, accept: (frame: string) => boolean) {
      return wait(label, () => {
        assert(alive(child), `display exited before ${label}`);
        return accept(grid) ? true : undefined;
      });
    },
    send(keys: string) {
      assert(alive(child), "display exited before input");
      parser.input();
      terminal.write(keys);
    },
    async close(gracefully: boolean) {
      if (gracefully && !closed) {
        this.send("\x04");
        assert.equal(await bounded(child.exited, "display detach"), 0);
        assert(!child.signalCode);
      }
      if (!closed) { terminal.close(); closed = true; }
      try { await bounded(child.exited, "display exit", 1200); }
      catch {
        if (alive(child)) child.kill("SIGKILL");
        await bounded(child.exited, "owned display reaped", 1500);
      }
      displays.delete(shown);
    },
  };
  displays.add(shown);
  return shown;
}

function matches(frame: string, count: number, editor: string, busy = true) {
  const rows = frame.split("\n"), observed = rows.filter(row => row.startsWith(label));
  return rows.includes(editor ? `ready> ${editor}` : "ready>") && frame.split(prompt).length === 2 &&
    (busy ? /^running\b/im : /^idle\b/im).test(frame) && (!editor ? !frame.includes(draft) : frame.split(draft).length === 2) &&
    observed.length === count && observed.every((value, i) => value === lines[i]);
}

function data(delta: object, finish_reason: string | null = null) {
  return "data: " + JSON.stringify({ id: "attach-many", model,
    choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
}
function publish(final = false) {
  assert(stream && released < lines.length);
  const content = (released ? "\n" : "") + lines[released++];
  stream.enqueue(encoder.encode(data({ content }) + (final ? data({}, "stop") + "data: [DONE]\n\n" : "")));
  if (final) { stream.close(); stream = undefined; }
}

function verifyTranscript(id: string) {
  const files = readdirSync(sessions).filter(name => name.endsWith(".jsonl"));
  assert.equal(files.length, 1, "attach created additional transcripts");
  const raw = readFileSync(join(sessions, files[0]), "utf8");
  assert(raw.endsWith("\n") && !raw.includes(draft));
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.id === id);
  const messages = rows.filter(row => row.type === "message").map(({ message }) => [message.role,
    typeof message.content === "string" ? message.content : message.content.map((part: { text?: string }) => part.text ?? "").join("")]);
  assert.deepEqual(messages, [["user", prompt], ["assistant", answer]]);
}

let failure: unknown;
try {
  for (const dir of [state, home, cwd]) mkdirSync(dir, { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 65536,
    async fetch(request) {
      try {
        assert(++posts === 1 && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"), "unexpected provider request");
        const body = await request.json();
        assert(body.model === model && body.stream === true && body.messages[0]?.role === "system");
        assert.deepEqual(body.messages.slice(1), [{ role: "user", content: prompt }]);
        return new Response(new ReadableStream<Uint8Array>({ start(channel) { stream = channel; publish(); },
          cancel() { if (!stopping && stream) faults.push(new Error("original response disconnected while held")); } }),
          { headers: { "content-type": "text/event-stream" } });
      } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
    },
  });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model }), { mode: 0o600 });
  writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions",
    models: [{ id: model, name: model, contextWindow: 20000, maxTokens: 5000 }],
  } } }), { mode: 0o600 });
  const local = ["--local", String(server.port), "--model", model];
  manager = Bun.spawn(command("serve", state, ...local), { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await wait("foreground manager", () => exists(socket)?.isSocket() ? true : undefined);
  const original = display(command("ui", state, ...local, "--sync"));
  await original.draw("original ready", frame => frame.split("\n").includes("ready>"));
  original.send(prompt + "\r");
  await original.draw("first held fragment", frame => matches(frame, 1, ""));
  original.send(draft);
  await original.draw("private original draft", frame => matches(frame, 1, draft));
  const baseline = initial = await room();
  monitor = setInterval(() => {
    if (faults.length) return;
    try { sameWorker(baseline); } catch (error) { faults.push(error); }
  }, 20);

  for (let round = 1; round <= rounds; round++) {
    const first = randomBelow(40), second = first + 10 + randomBelow(40);
    const pair = await together([first, second].map(async (delay, index) => {
      await Bun.sleep(delay);
      calls++;
      return display(index ? [binary, "attach", baseline.id] : command("attach", baseline.id));
    }));
    assert.equal(released, round);
    await together(pair.map(guest => guest.draw(`round ${round} held snapshot`, frame => matches(frame, round, ""))));
    assert.deepEqual(await room(), baseline, "roster changed during public attach");
    assert.equal(posts, 1);
    publish();
    await together([original.draw(`round ${round} original delta`, frame => matches(frame, round + 1, draft)),
      ...pair.map(guest => guest.draw(`round ${round} guest delta`, frame => matches(frame, round + 1, "")))]);
    const originalGrid = original.grid();
    await together(pair.map(guest => guest.close(true)));
    assert.equal(original.grid(), originalGrid, "guest detach changed original grid or draft");
  }
  assert.equal(calls, 50);
  assert.equal(displays.size, 1);
  publish(true);
  await original.draw("original completes with untouched draft", frame => matches(frame, lines.length, draft, false));
  assert.deepEqual(await room(), baseline);
  assert.equal(posts, 1);
  verifyTranscript(baseline.id);
  clearInterval(monitor);
  monitor = undefined;
  original.send("\x01\x0b");
  await original.draw("empty original editor", frame => matches(frame, lines.length, "", false));
  await original.close(true);
} catch (error) {
  failure = error;
  throw error;
} finally {
  stopping = true;
  clearInterval(monitor);
  const steps = await Promise.allSettled([...displays].map(screen => screen.close(false)));
  let shut = !manager;
  try {
    if (manager && alive(manager) && exists(socket)?.isSocket()) {
      await control("shutdown", "--force");
      shut = await bounded(manager.exited, "foreground manager exit") === 0 && !manager.signalCode;
    }
    assert(shut, "orderly manager shutdown unconfirmed");
    await wait("original worker reaped", () => !initial || proc(initial.pid)?.birth !== initial.birth ? true : undefined,
      3000, false);
    assert(steps.every(step => step.status === "fulfilled"), "display cleanup unconfirmed");
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    if (failure) throw new AggregateError([failure, error], "attachment check and closeout failed");
    throw error;
  } finally {
    try {
      if (manager && alive(manager)) manager.kill("SIGKILL");
      if (manager) await bounded(manager.exited, "owned manager reaped", 1500);
    } finally {
      if (server) await bounded(Promise.resolve(server.stop(true)), "provider closeout", 1500);
    }
  }
}
if (faults.length) throw faults[0];
console.log(JSON.stringify({ attaches: calls, simultaneous_guests: 2, seed, provider_posts: posts, fragments: lines.length }));
