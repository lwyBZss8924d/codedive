// Step 20 shell abort control using only an owned session and an IPv4 loopback mock.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && !extra.length,
  "usage: bun stop-shell.ts /absolute/client");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-stop-shell-"));
const home = join(root, "state"), cwd = join(root, "project"), late = join(cwd, "late-effect");
const model = "fake", faults: unknown[] = [];
const detachedPrompt = "Start a task detached from the next turn", activePrompt = "Wait for a separate shell group";
const queuedPrompt = "Confirm the detached job still runs", cleanupPrompt = "Stop the detached test job";
type Frame = { type: string; seq?: number; turn?: number; id?: string; pid?: number; handle?: string;
  text?: string; error?: string | null; saved?: boolean; isError?: boolean };
type Job = { handle: string; pid: number; running: boolean; exit_code: number | null; output: string };

async function bounded<T>(task: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function until<T>(label: string, ready: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  do {
    if (faults.length) throw faults[0];
    const value = ready();
    if (value !== undefined) return value;
    await Bun.sleep(5);
  } while (performance.now() < end);
  throw Error(label + " timed out");
}
async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "session exited before the ready record");
      pending += decoder.decode(value, { stream: true });
      const end = pending.indexOf("\n");
      if (end >= 0) return JSON.parse(pending.slice(0, end));
      assert(pending.length < 4096, "oversized session ready record");
    }
  } finally { reader.releaseLock(); }
}
function connect(path: string) {
  const socket = createConnection({ path }).setEncoding("utf8"), frames: Frame[] = [];
  let pending = "", sequence = -1;
  socket.on("error", error => faults.push(error));
  socket.on("data", (chunk: string) => {
    try {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      assert(pending.length < 262144, "oversized fixture frame");
      for (const line of lines) {
        const row: Frame = JSON.parse(line);
        if (row.seq !== undefined) {
          assert(Number.isSafeInteger(row.seq) && (row.type === "snapshot" ? row.seq >= sequence : row.seq > sequence));
          sequence = row.seq;
        }
        frames.push(row);
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  return { socket, frames, send: (frame: object) => socket.write(JSON.stringify(frame) + "\n") };
}
type Peer = ReturnType<typeof connect>;
async function send(peer: Peer, message: object, response: string) {
  const from = peer.frames.length;
  peer.send(message);
  const row = await until(response, () => peer.frames.slice(from).find(frame => frame.seq === undefined));
  assert.equal(row.type, response);
  assert(Number.isSafeInteger(row.turn) && row.turn! > 0);
  return row.turn!;
}
function done(peer: Peer, turn: number) {
  return until("durable turn " + turn, () => peer.frames.find(row => row.type === "done" && row.turn === turn));
}

function proc(pid: number) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8"), end = stat.lastIndexOf(") ");
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    assert(stat.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]), "invalid proc identity");
    return { pid, state: fields[0], parent: +fields[1], group: +fields[2], birth: fields[19] };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
type Identity = NonNullable<ReturnType<typeof proc>>;
const original = (id: Identity) => proc(id.pid)?.birth === id.birth;
function alive(id: Identity) {
  const now = proc(id.pid);
  return now?.birth === id.birth && !["Z", "X", "x"].includes(now.state);
}
function image(path: string) {
  const value = statSync(path, { bigint: true });
  return value.dev + ":" + value.ino;
}
function group(pid: number, owner: number) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== owner && pid !== process.pid);
  const leader = proc(pid);
  assert(leader && alive(leader) && leader.group === pid, "no live group leader");
  const monitor = proc(leader.parent);
  assert(monitor && monitor.parent === owner && image("/proc/" + monitor.pid + "/exe") === image(binary),
    "shell group was not started by this session's monitor");
  return leader;
}

type WireCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message = { role: string; content: string | null; tool_calls?: WireCall[]; tool_call_id?: string };
const history: Message[] = [];
const results: { id: string; text: string }[] = [];
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const stream = (delta: object, finish_reason: string) => new Response(data({ choices: [{ index: 0, delta, finish_reason: null }] }) +
  data({ choices: [{ index: 0, delta: {}, finish_reason }] }) + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
function tool(id: string, name: string, args: object) {
  const call: WireCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  history.push({ role: "assistant", content: null, tool_calls: [call] });
  return stream({ tool_calls: [{ index: 0, ...call }] }, "tool_calls");
}
function answer(text: string) {
  history.push({ role: "assistant", content: text });
  return stream({ content: text }, "stop");
}
function observation(messages: Message[], id: string) {
  const row = messages[history.length];
  assert(row?.role === "tool" && row.tool_call_id === id && typeof row.content === "string", "lost original shell call ID");
  const job: Job = JSON.parse(row.content);
  assert(/^job-[1-9]\d*$/.test(job.handle) && Number.isSafeInteger(job.pid) && job.pid > 1 &&
    typeof job.running === "boolean" && (job.exit_code === null || Number.isInteger(job.exit_code)) &&
    typeof job.output === "string", "invalid shell observation");
  history.push({ role: "tool", tool_call_id: id, content: row.content });
  results.push({ id, text: row.content });
  return job;
}

function launch(port: number) {
  return Bun.spawn([binary, "session", "serve", "--offline", "--model", model, "--base-url", "http://127.0.0.1:" + port + "/v1"],
    { cwd, env: { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C", PI_OFFLINE: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}

let mock: ReturnType<typeof Bun.serve> | undefined, host: ReturnType<typeof launch> | undefined, peer: Peer | undefined;
let detached: Job | undefined, detachedBirth: Identity | undefined, owned: Identity[] = [];
let posts = 0, abortAt: number | undefined, complete = false;
try {
  for (const dir of [home, cwd]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ tools: { allowShell: true } }), { mode: 0o600 });
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), step = posts++, messages: Message[] = body.messages.slice(1);
      assert(body.model === model && body.stream === true && body.messages[0].role === "system" &&
        body.tools.some((value: { function: { name: string } }) => value.function.name === "bash"));
      if (step === 0) history.push({ role: "user", content: detachedPrompt });
      if (step === 1) {
        detached = observation(messages, "detach");
        assert(detached.running && detached.exit_code === null && host);
        detachedBirth = group(detached.pid, host.pid);
      }
      if (step === 2) history.push({ role: "user", content: activePrompt });
      if (step === 3) {
        assert(abortAt !== undefined && owned.length === 3 && owned.every(id => !alive(id)) &&
          detachedBirth && alive(detachedBirth), "queued prompt started before owned shell cleanup or killed the detached job");
        const stopped = observation(messages, "awaited");
        assert(stopped.pid === owned[0].pid && !stopped.running && [143, 137].includes(stopped.exit_code!) &&
          stopped.output.includes("active-ready "), "next provider request lacked a settled abort result");
        history.push({ role: "user", content: queuedPrompt });
      }
      if (step === 4) {
        const polled = observation(messages, "poll-detached");
        assert(detached && detachedBirth && alive(detachedBirth) && polled.handle === detached.handle &&
          polled.pid === detached.pid && polled.running && polled.exit_code === null, "detached job did not survive abort");
      }
      if (step === 5) history.push({ role: "user", content: cleanupPrompt });
      if (step === 6) {
        const stopped = observation(messages, "clean-detached");
        assert(detachedBirth && !alive(detachedBirth) && detached && stopped.handle === detached.handle &&
          stopped.pid === detached.pid && !stopped.running && stopped.exit_code === 143);
      }
      assert.deepEqual(messages, history, "wrong shell turn history or unexpected provider continuation");
      switch (step) {
        case 0: return tool("detach", "bash", { command: "exec /bin/sleep 300", background: true });
        case 1: return answer("Detached test group started.");
        case 2: return tool("awaited", "bash", { command: "/bin/sleep 300 & a=$!; /bin/sleep 300 & b=$!; " +
          "printf 'active-ready %s %s %s\\n' \"$$\" \"$a\" \"$b\"; " +
          "wait \"$a\" && wait \"$b\" && printf 'unexpected\\n' > late-effect" });
        case 3: return tool("poll-detached", "bash_poll", { handle: detached!.handle });
        case 4: return answer("Queued prompt confirmed the previous job is still running.");
        case 5: return tool("clean-detached", "bash_kill", { handle: detached!.handle });
        case 6: return answer("Detached fixture job is stopped.");
        default: throw Error("extra provider POST");
      }
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  host = launch(mock.port);
  const ready = await bounded(firstLine(host.stdout), "session startup");
  assert(ready.pid === host.pid && typeof ready.socket === "string" && ready.socket.length &&
    typeof ready.id === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(ready.id));
  peer = connect(ready.socket);
  const snapshot = await until("initial snapshot", () => peer!.frames[0]);
  assert(snapshot.type === "snapshot" && snapshot.id === ready.id && snapshot.pid === host.pid);

  const background = await send(peer, { type: "prompt", text: detachedPrompt }, "accepted");
  const backgroundDone = await done(peer, background);
  assert(backgroundDone.saved === true && backgroundDone.error === null && detachedBirth && alive(detachedBirth));
  const active = await send(peer, { type: "prompt", text: activePrompt }, "accepted");
  const pids = await until("owned foreground shell and two sleep PIDs", () => {
    const text = peer!.frames.filter(row => row.type === "toolOutput" && row.turn === active).map(row => row.text).join("");
    return /active-ready ([1-9]\d*) ([1-9]\d*) ([1-9]\d*)\n/.exec(text)?.slice(1).map(Number);
  });
  const leader = group(pids[0], host.pid), children = pids.slice(1).map(proc);
  assert(children.length === 2 && children.every(id => id && alive(id) && id.parent === leader.pid && id.group === leader.group));
  owned = [leader, ...children as Identity[]];
  assert(new Set(owned.map(id => id.pid)).size === 3 && leader.group !== detachedBirth.group);
  const queued = await send(peer, { type: "prompt", text: queuedPrompt, streamingBehavior: "followUp" }, "queued");
  assert(posts === 3 && peer.frames.every(row => row.type !== "done" || row.turn !== active));
  abortAt = performance.now();
  const cancelled = send(peer, { type: "abort_and_send_queued", turn: active }, "cancelling");
  const stopped = until("all active group members reaped within six seconds", () =>
    owned.every(id => !original(id)) ? performance.now() : undefined, 6000);
  const [turn, death] = await Promise.all([cancelled, stopped]);
  assert(turn === active && death - abortAt <= 6000 && alive(detachedBirth) && !existsSync(late));
  const aborted = await done(peer, active), resumed = await done(peer, queued);
  assert(aborted.saved === true && resumed.saved === true && resumed.error === null && resumed.seq! > aborted.seq!);
  assert(alive(detachedBirth), "the previous turn's detached job did not survive");
  const cleanup = await send(peer, { type: "prompt", text: cleanupPrompt }, "accepted");
  assert((await done(peer, cleanup)).error === null);
  await until("detached fixture job reaped", () => !original(detachedBirth!) ? true : undefined);
  assert.equal(posts, 7, "unexpected provider replay or missing fixture request");
  assert(!existsSync(late));
  const observed = peer.frames.filter(row => row.type === "toolResult");
  assert.deepEqual(observed.map(row => [row.id, row.text]), results.map(row => [row.id, row.text]));
  const dequeued = peer.frames.find(row => row.type === "start" && row.turn === queued);
  assert(observed[1]?.turn === active && observed[1].isError === true && dequeued?.seq &&
    observed[1].seq! < dequeued.seq && !peer.frames.some(row =>
      row.type === "toolOutput" && row.turn === active && row.seq! > dequeued.seq!),
    "active tool result or output arrived late");
  const raw = readFileSync(join(home, "sessions", ready.id + ".jsonl"), "utf8");
  assert(raw.endsWith("\n"));
  const journal = raw.trimEnd().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "message");
  assert.deepEqual(journal.filter(row => row.message.role === "toolResult").map(row =>
    [row.message.toolCallId, row.message.content[0]?.text]), results.map(row => [row.id, row.text]));
  assert.equal(journal.filter(row => row.message.role === "assistant" && row.message.stopReason === "aborted").length, 1);
  peer.send({ type: "shutdown" });
  assert.equal(await bounded(host.exited, "session shutdown"), 0);
  assert(!host.signalCode);
  if (faults.length) throw faults[0];
  complete = true;
  console.log(JSON.stringify({ active_members_reaped: owned.length, abort_ms: Math.round(death - abortAt),
    detached_survived_until_cleanup: true, provider_posts: posts }));
} finally {
  try {
    if (!complete && host?.exitCode === null && !host.signalCode) {
      if (peer?.socket.writable) peer.send({ type: "shutdown" });
      await bounded(host.exited, "graceful fixture shutdown", 2500).catch(() => {});
      if (host.exitCode === null && !host.signalCode) host.kill("SIGTERM");
      try { await bounded(host.exited, "owned session shutdown", 2500); }
      catch {
        if (host.exitCode === null && !host.signalCode) host.kill("SIGKILL");
        await bounded(host.exited, "owned session reaping", 2500);
      }
    }
  } finally {
    peer?.socket.destroy();
    host?.unref();
    try { if (mock) await bounded(Promise.resolve(mock.stop(true)), "mock closeout", 2000); }
    finally { if (complete) rmSync(root, { recursive: true, force: true }); }
  }
}
