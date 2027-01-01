import assert from "node:assert/strict";
import { closeSync, constants, existsSync, openSync, writeSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

const [, , path, ...extra] = Bun.argv;
assert(path && isAbsolute(path) && !extra.length && process.platform === "linux" && process.ppid === 1,
  "usage under a disposable Linux init: bun notices.ts /abs/codedive");
assert(/^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()));
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires loopback only");
process.umask(0o077);
const binary = realpathSync(path), root = realpathSync(mkdtempSync("/tmp/cd-notice30-"));
const model = "mock", heading = "Background shell jobs finished.";
const creator = "Start the gated background jobs.", creatorDone = "The background jobs were started.";
const pollPrompt = "Read the finished job now.", pollDone = "The finished job was read.", noticeDone = "The shell jobs completed.";
const marker = (index: number) => "notice-canary-" + (index + 1);
const headers = { "content-type": "text/event-stream" };
type Mode = "batch" | "poll" | "disabled";
type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message = { role: string; content?: unknown; tool_calls?: Call[]; tool_call_id?: string; stopReason?: string };
type Frame = { type: string; seq?: number; id?: string; saved?: boolean; error?: unknown };
type Receipt = { handle: string; pid: number; running: boolean; exit_code: number | null; output: string };
type Round = { prompt: string; answer: string; calls: Call[]; receipts: Receipt[]; posted: number };

function text(value: unknown): string {
  return typeof value === "string" ? value : Array.isArray(value)
    ? value.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
}
function call(id: string, name: string, args: object): Call {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}
function receipt(raw: unknown): Receipt {
  assert(typeof raw === "string");
  const value: Receipt = JSON.parse(raw);
  assert(/^job-[1-9]\d*$/.test(value.handle) && Number.isSafeInteger(value.pid) && value.pid > 1 &&
    typeof value.running === "boolean" && (value.exit_code === null || Number.isInteger(value.exit_code)) &&
    typeof value.output === "string", "invalid shell tool result");
  return value;
}
function proc(pid: number) {
  try {
    const raw = readFileSync("/proc/" + pid + "/stat", "utf8"), end = raw.lastIndexOf(") ");
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]), "invalid process identity");
    return { birth: fields[19], state: fields[0] };
  } catch (error) {
    if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
async function bound<T>(task: Promise<T>, label: string, ms = 9000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
const line = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
function reply(answer: string | Call[]) {
  const frame = { id: "ordinary-notice", object: "chat.completion.chunk", model };
  const delta = typeof answer === "string" ? { content: answer }
    : { tool_calls: answer.map((call, index) => ({ index, ...call })) };
  return new Response(line({ ...frame, choices: [{ index: 0, delta, finish_reason: null }] }) +
    line({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n", { headers });
}
function command(index: number, exit: number) {
  // Sleep-free gates let the test choose completion order without starting
  // a stream of short-lived processes on a single-core runner.
  return "mkfifo -m 600 release-" + index + " && exec 8<>release-" + index + " || exit 90; " +
    "printf 'ready\\n' > started-" + index + "; IFS= read -r -t 14 word <&8 && [ \"$word\" = go ] || exit 91; " +
    "printf '%s\\n' " + marker(index) + "; printf 'done\\n' > ended-" + index + "; exit " + exit;
}

function release(cwd: string, index: number) {
  // A failed worker must never block the test runner opening its pipe.
  const fd = openSync(join(cwd, "release-" + index), constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try { assert.equal(writeSync(fd, "go\n"), 3); } finally { closeSync(fd); }
}
async function scenario(mode: Mode, restart = false) {
  const dir = join(root, restart ? "restart" : mode), home = join(dir, "home"), state = join(dir, "state"), cwd = join(dir, "project");
  for (const path of [dir, home, state, cwd]) mkdirSync(path, { mode: 0o700 });
  const holdMs = mode === "poll" ? 2200 : 1000;
  const settings = mode === "disabled" ? { enabled: false } : mode === "poll" ? { successHoldMs: holdMs } : undefined;
  writeFileSync(join(state, "settings.json"), JSON.stringify({ tools: { allowShell: true }, agentInbox: settings }), { mode: 0o600 });
  const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: dir, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
  const exits = mode === "batch" ? [0, 7, 0] : [0], order = mode === "batch" ? [2, 0, 1] : [0];
  const births: string[] = [], jobs: Receipt[] = [], released: number[] = [], ended: number[] = [], faults: unknown[] = [];
  let active: Round | undefined, owned: Bun.Subprocess | undefined, path: string | undefined;
  let posts = 0, noticeCount = 0, noticeAt = 0, notice = "", detached = false, closing = false;
  const peers = new Set<ReturnType<typeof connect>>();

  async function wait<T>(label: string, poll: () => T | undefined, ms = 8000): Promise<T> {
    const end = performance.now() + ms;
    for (;;) {
      if (faults.length) throw faults[0];
      const value = poll();
      if (value !== undefined) return value;
      assert(performance.now() < end, label + " timed out");
      await Bun.sleep(4);
    }
  }
  function connect(address: string) {
    const socket = createConnection({ path: address }).setEncoding("utf8"), frames: Frame[] = [];
    let pending = "", seq = -1;
    socket.on("error", error => { if (!closing) faults.push(error); });
    socket.on("data", (data: string) => {
      try {
        const lines = (pending + data).split("\n");
        pending = lines.pop()!;
        assert(pending.length < 262144 && frames.length + lines.length < 1024, "fixture socket cap");
        for (const line of lines) {
          const row = JSON.parse(line) as Frame;
          if (!frames.length) assert.equal(row.type, "snapshot");
          if (row.seq !== undefined) {
            assert(Number.isSafeInteger(row.seq) && (row.type === "snapshot" ? row.seq >= seq : row.seq > seq));
            seq = row.seq;
          }
          frames.push(row);
        }
      } catch (error) { faults.push(error); socket.destroy(); }
    });
    const closed = new Promise<void>(resolve => socket.once("close", resolve));
    const peer = { socket, frames, closed, send(value: object) { socket.write(JSON.stringify(value) + "\n"); } };
    peers.add(peer);
    return peer;
  }
  function messages(): Message[] {
    if (!path || !existsSync(path)) return [];
    const bytes = readFileSync(path);
    if (bytes.at(-1) !== 10) return [];
    assert(bytes.length < 512 * 1024, "fixture journal cap");
    const rows = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    return rows.filter(row => row.type === "message").map(row => row.message);
  }
  function saved(answer: string) {
    return messages().some(row => row.role === "assistant" && row.stopReason === "stop" && text(row.content) === answer);
  }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, maxRequestBodySize: 512 * 1024,
    async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      posts++;
      const body = await request.json() as { model: string; messages: Message[]; tools?: { function: { name: string } }[] };
      assert.equal(body.model, model);
      const user = body.messages.findLast(row => row.role === "user"), utterance = text(user?.content);
      if (!active) {
        assert(mode === "batch" && detached && ++noticeCount === 1 && saved(creatorDone), "unexpected follow-up");
        noticeAt = performance.now();
        assert(user && user === body.messages.at(-1) && utterance.startsWith(heading + "\n"));
        const userRows = body.messages.filter(row => row.role === "user").map(row => text(row.content));
        assert.deepEqual(userRows, [creator, utterance], "creator prompt was replayed");
        assert(body.messages.some(row => row.role === "assistant" && text(row.content) === creatorDone),
          "follow-up did not preserve the creating turn");
        const lines = utterance.split("\n").slice(1);
        assert.equal(lines.length, order.length);
        for (const [i, index] of order.entries()) {
          assert(lines[i].startsWith(jobs[index].handle + " (exit " + exits[index] + "): ") &&
            lines[i].includes(marker(index)), "notice lost a command, exit status or completion order");
        }
        notice = utterance;
        return reply(noticeDone);
      }
      const round = active;
      assert.equal(utterance, round.prompt, "unexpected provider turn");
      assert(body.tools?.some(tool => tool.function.name === round.calls[0].function.name), "shell tool not advertised");
      if (++round.posted === 1) {
        assert.equal(user, body.messages.at(-1));
        return reply(round.calls);
      }
      assert.equal(round.posted, 2, "tool turn repeated");
      const continuation = body.messages.slice(body.messages.lastIndexOf(user!) + 1);
      assert.deepEqual(continuation[0].tool_calls, round.calls);
      assert.deepEqual(continuation.slice(1).map(row => [row.role, row.tool_call_id]),
        round.calls.map(call => ["tool", call.id]));
      round.receipts = continuation.slice(1).map(row => receipt(row.content));
      // The notice window measures job completions after the creator
      // finishes. Let all three jobs reach their release gates first.
      if (mode === "batch" && round.prompt === creator) {
        await wait("batch jobs at release gates", () =>
          exits.every((_, i) => existsSync(join(cwd, "started-" + i))) ? true : undefined);
      }
      return reply(round.answer);
    } catch (error) { faults.push(error); return new Response("fixture rejected request", { status: 400 }); }
  } });
  async function turn(peer: ReturnType<typeof connect>, prompt: string, answer: string, calls: Call[]) {
    assert(!active);
    const round: Round = { prompt, answer, calls, receipts: [], posted: 0 };
    active = round;
    const from = peer.frames.length;
    peer.send({ type: "prompt", text: prompt });
    const done = await wait(prompt, () => peer.frames.slice(from).find(row => row.type === "done"));
    assert(done.saved === true && done.error === null && round.posted === 2 && saved(answer), "ordinary tool turn failed");
    active = undefined;
    return round.receipts;
  }
  async function launch(resume?: string) {
    const child = Bun.spawn([binary, "session", "serve", "--offline", "--base-url", provider.url.origin + "/v1",
      "--model", model, ...(resume ? ["--resume", resume] : [])], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    owned = child;
    const reader = child.stdout.getReader();
    try {
      return await bound((async () => {
        let buffer = "";
        while (!buffer.includes("\n")) {
          const next = await reader.read();
          assert(!next.done, "session closed before readiness");
          buffer += Buffer.from(next.value).toString();
          assert(buffer.length < 4096, "readiness cap");
        }
        const ready = JSON.parse(buffer.split("\n")[0]);
        assert(ready.pid === child.pid && ready.id === ready.activeSessionId &&
          /^[A-Za-z0-9_-]{1,128}$/.test(ready.id) && realpathSync(dirname(ready.socket)) === state &&
          lstatSync(ready.socket).isSocket(), "unexpected private socket");
        path = join(state, "sessions", ready.id + ".jsonl");
        if (resume) assert.equal(path, resume);
        return ready.socket as string;
      })(), "readiness");
    } finally { reader.releaseLock(); }
  }
  async function quiet(until: number, expected: number) {
    await Bun.sleep(Math.max(0, until - performance.now()));
    if (faults.length) throw faults[0];
    assert.equal(posts, expected, "unexpected engine request during quiet window");
  }
  try {
    let address = await launch();
    let peer = connect(address);
    await wait("initial snapshot", () => peer.frames[0]);
    jobs.push(...await turn(peer, creator, creatorDone,
      exits.map((code, index) => call("start-" + index, "bash", { command: command(index, code), background: true }))));
    const creatorAt = performance.now();
    assert.equal(jobs.length, exits.length);
    assert.equal(new Set(jobs.map(job => job.handle)).size, jobs.length);
    assert.equal(new Set(jobs.map(job => job.pid)).size, jobs.length);
    for (const [i, job] of jobs.entries()) {
      assert(job.running && job.exit_code === null && realpathSync("/proc/" + job.pid + "/cwd") === cwd,
        "background tool did not return an owned running job");
      const identity = proc(job.pid);
      assert(identity && identity.state !== "Z");
      births.push(identity.birth);
      await wait("concurrent job start", () => existsSync(join(cwd, "started-" + i)) ? true : undefined);
    }
    if (mode === "batch" || mode === "disabled") {
      peer.socket.end();
      await bound(peer.closed, "requester detach", 1500);
      peers.delete(peer);
      detached = true;
    }
    for (const [at, i] of order.entries()) {
      if (at > 0) await Bun.sleep(100);
      released.push(performance.now());
      release(cwd, i);
      await wait("owned shell terminal", () => {
        const current = proc(jobs[i].pid);
        if (!existsSync(join(cwd, "ended-" + i))) return;
        if (current?.birth === births[i] && current.state !== "Z") return;
        return true;
      }, 650);
      ended.push(performance.now());
    }

    let replay: { path: string; bytes: string } | undefined;
    let readReplay: { path: string; bytes: string } | undefined;
    if (restart) {
      // Interrupt this owner only, after all three terminal receipts but
      // before publication. Preserve the pre-admission snapshot as well.
      const name = readdirSync(state).find(file => /^job-notices-[0-9a-f]+\.v1$/.test(file));
      assert(name);
      const index = join(state, name);
      const earlier = await wait("all completions durable", () => {
        const bytes = readFileSync(index, "utf8"), row = JSON.parse(bytes);
        return row[5].length === 3 && row[5].every((item: any[]) => item[2] !== null) ? bytes : undefined;
      }, 600);
      assert(!noticeCount && posts === 2 && path);
      owned!.kill("SIGKILL");
      await bound(owned!.exited, "kill before notice");
      assert.equal(owned!.signalCode, "SIGKILL");
      replay = { path: index, bytes: earlier };
      address = await launch(path);
    }
    let delay = 0;
    if (mode === "batch") {
      const span = Math.round(ended.at(-1)! - creatorAt);
      assert(ended.at(-1)! - creatorAt < 1000 && ended.at(-1)! - ended[0] < 1000,
        "batch fixture missed its window (" + span + " ms after creator)");
      await wait("saved detached follow-up", () => saved(noticeDone) ? true : undefined, 5500);
      assert.equal(noticeCount, 1);
      delay = Math.round(noticeAt - ended[0]);
      assert(delay >= 750 && delay <= 5000, "notice did not respect the one-second hold");
      await quiet(performance.now() + 1300, 3);
      assert.deepEqual(messages().filter(row => row.role === "user").map(row => text(row.content)), [creator, notice]);
    } else if (mode === "poll") {
      await Bun.sleep(100);
      const noticeFile = readdirSync(state).find(name => /^job-notices-[0-9a-f]+\.v1$/.test(name));
      assert(noticeFile);
      const index = join(state, noticeFile);
      readReplay = { path: index, bytes: readFileSync(index, "utf8") };
      assert.equal(JSON.parse(readReplay.bytes)[5].length, 1);
      const [outcome] = await turn(peer, pollPrompt, pollDone, [call("observe", "bash_poll", { handle: jobs[0].handle })]);
      assert(outcome && !outcome.running && outcome.exit_code === 0 && outcome.handle === jobs[0].handle &&
        outcome.output.trim() === marker(0), "poll did not deliver the terminal result");
      assert(performance.now() - released[0] < holdMs, "fixture did not poll within the hold");
      await quiet(ended[0] + holdMs + 600, 4);
      assert.deepEqual(messages().filter(row => row.role === "user").map(row => text(row.content)), [creator, pollPrompt]);
    } else {
      await quiet(ended[0] + holdMs + 650, 2);
      assert.deepEqual(messages().filter(row => row.role === "user").map(row => text(row.content)), [creator]);
    }
    if (detached) {
      peer = connect(address);
      await wait("private reattach", () => peer.frames[0]);
    }
    closing = true;
    peer.send({ type: "shutdown" });
    assert.equal(await bound(owned!.exited, "idle shutdown"), 0);
    if (readReplay) {
      // The tool result reached the journal just before the worker lost its
      // completion-read receipt. Reconcile that result before waking a model.
      assert(path);
      const before = readFileSync(path);
      writeFileSync(readReplay.path, readReplay.bytes);
      closing = false;
      peer = connect(await launch(path));
      await wait("reopen after poll", () => peer.frames[0]);
      await quiet(performance.now() + 650, 4);
      assert.deepEqual(readFileSync(path), before);
      assert.deepEqual(JSON.parse(readFileSync(readReplay.path, "utf8"))[5], []);
      closing = true;
      peer.send({ type: "shutdown" });
      assert.equal(await bound(owned!.exited, "polled result recovery"), 0);
    }
    if (replay) {
      // Simulate loss of the final producer ack. The durable user row
      // still exists and must consume the same stable ticket on reopen.
      assert(path);
      const before = readFileSync(path);
      writeFileSync(replay.path, replay.bytes);
      closing = false;
      peer = connect(await launch(path));
      await wait("reopen stale notice", () => peer.frames[0]);
      await wait("ticket reconciled", () => {
        const row = JSON.parse(readFileSync(replay!.path, "utf8"));
        return row[3] && !row[4].length && !row[5].length ? true : undefined;
      });
      await quiet(performance.now() + 1200, 3);
      assert.deepEqual(readFileSync(path), before);
      closing = true;
      peer.send({ type: "shutdown" });
      assert.equal(await bound(owned!.exited, "reconciled shutdown"), 0);
    }
    assert.equal(messages().filter(row => row.role === "user" && text(row.content).startsWith(heading)).length,
      mode === "batch" ? 1 : 0);
    assert.equal(faults.length, 0);
    return { posts, noticeCount, delay, spread: Math.round(ended.at(-1)! - ended[0]) };
  } finally {
    closing = true;
    for (const peer of peers) peer.socket.destroy();
    try {
      if (owned && owned.exitCode === null && !owned.signalCode) {
        for (const i of order) {
          if (!existsSync(join(cwd, "started-" + i)) || existsSync(join(cwd, "ended-" + i))) continue;
          try { release(cwd, i); } catch { /* The monitor handles owner loss below. */ }
        }
        owned.kill("SIGKILL");
        await bound(owned.exited, "owned session cleanup");
      }
      const deadline = performance.now() + 2500;
      while (jobs.some((job, i) => births[i] && proc(job.pid)?.birth === births[i])) {
        assert(performance.now() < deadline, "known shell was not reaped");
        await Bun.sleep(5);
      }
    } finally { provider.stop(true); }
  }
}

try {
  const batch = await scenario("batch"), poll = await scenario("poll"), disabled = await scenario("disabled");
  const restart = await scenario("batch", true);
  console.log(JSON.stringify({ batch, poll, disabled, restart }));
} finally { rmSync(root, { recursive: true, force: true }); }
