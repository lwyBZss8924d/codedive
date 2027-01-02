import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

const [, , path, ...extra] = Bun.argv;
assert(path && isAbsolute(path) && !extra.length && process.platform === "linux" && process.ppid === 1,
  "usage under a disposable Linux init: bun side.ts /abs/codedive");
assert(/^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()));
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires loopback only");
process.umask(0o077);
const bin = realpathSync(path), root = realpathSync(mkdtempSync("/tmp/cd-side29-"));
const home = join(root, "home"), state = join(root, "state"), cwd = join(root, "project");
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
const model = "mock", main = "ordinary-main-question", prefix = "public-main-prefix", suffix = " and main completed";
const fresh = "ordinary-fresh-question", freshAnswer = "Public fresh reply.";
const one = "private-question-one", oneAnswer = "Private answer one.";
const two = "private-question-two", twoAnswer = "Private answer after refusal.";
const cancel = "private-question-to-cancel", partial = "private-cancelled-prefix", late = "private-late-tail";
const reset = "private-question-after-close", resetAnswer = "Fresh private answer.";
const canary = "private-echo-canary";
const echo = { id: "side-denied-echo", type: "function", function: { name: "echo",
  arguments: JSON.stringify({ text: canary }) } };
const markers = [one, oneAnswer, two, twoAnswer, cancel, partial, late, reset, resetAnswer, echo.id, canary];
type Message = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown[] };
type Frame = { type: string; seq?: number; text?: string; saved?: boolean; error?: unknown; body?: string; message?: string };
const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
function sideQuestion(value: unknown) {
  const body = text(value);
  assert(body.startsWith("<side_question>\n") && body.endsWith("\n</side_question>"), "unwrapped side content");
  const question = body.split("\n").at(-2);
  assert(question && [one, two, cancel, reset].includes(question), "unexpected side question");
  if (question === one || question === reset) assert(body.includes("Tools, ") && body.includes("switched off"));
  else assert.equal(body, "<side_question>\n" + question + "\n</side_question>");
  return question;
}
const privateType = /^side(?:Started|Result|Closed)$/;
const faults: unknown[] = [];
const links = new Set<Peer>();
let owned: Bun.Subprocess | undefined, posts = 0, echoRefused = false, closing = false;
const holds = new Map<string, () => void>();
const counts = new Map<string, number>();

function clean(payload: unknown, surface: string, needles = markers) {
  const encoded = typeof payload === "string" ? payload : JSON.stringify(payload);
  assert(!needles.some(needle => encoded.includes(needle)), "side content escaped to " + surface);
}
async function bound<T>(task: Promise<T>, label: string, ms = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function until<T>(label: string, find: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const found = find();
    if (found !== undefined) return found;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(4);
  }
}
class Peer {
  readonly socket: ReturnType<typeof createConnection>;
  readonly rows: Frame[] = [];
  constructor(address: string, observer = false) {
    this.socket = createConnection({ path: address });
    links.add(this);
    let pending = "", seq = -1;
    this.socket.setEncoding("utf8");
    this.socket.on("error", error => { if (!closing && links.has(this)) faults.push(error); });
    this.socket.on("data", (data: string) => {
      try {
        const lines = (pending + data).split("\n");
        pending = lines.pop()!;
        assert(pending.length < 262144 && this.rows.length + lines.length < 1024, "socket fixture cap");
        for (const line of lines) {
          const row = JSON.parse(line) as Frame;
          if (!this.rows.length) assert.equal(row.type, "snapshot");
          if (privateType.test(row.type)) assert(row.seq === undefined && !observer, "visible side event");
          if (observer) clean(line, "observer");
          if (row.seq !== undefined) {
            assert(Number.isSafeInteger(row.seq) && (row.type === "snapshot" ? row.seq >= seq : row.seq > seq));
            seq = row.seq;
            clean(line, "sequenced event");
          }
          this.rows.push(row);
        }
      } catch (error) { faults.push(error); this.socket.destroy(); }
    });
  }
  send(record: object) { assert(this.socket.writable); this.socket.write(JSON.stringify(record) + "\n"); }
  get(type: string, from = 0, ms = 8000) {
    return until(type, () => this.rows.slice(from).find(row => row.type === type), ms);
  }
  chat(from = 0) { return this.rows.slice(from).filter(row => row.type === "delta").map(row => row.text).join(""); }
  close() { this.socket.destroy(); links.delete(this); }
}
const data = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
const chunk = (delta: object, finish_reason: string | null = null) =>
  data({ id: "side-fixture", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason }] });
const end = (reason = "stop") => chunk({}, reason) +
  data({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) + "data: [DONE]\n\n";
const headers = { "content-type": "text/event-stream" };
function hold(key: string, start: string, finish: string) {
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setTimeout>;
  return new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(enc.encode(chunk({ content: start })));
      const release = () => {
        if (!holds.delete(key)) return;
        clearTimeout(timer);
        stream.enqueue(enc.encode(chunk({ content: finish }) + end()));
        stream.close();
      };
      holds.set(key, release);
      timer = setTimeout(() => {
        faults.push(new Error("mock stream outlived its hold"));
        release();
      }, 24000);
    },
    cancel() { holds.delete(key); clearTimeout(timer); },
  }), { headers });
}
const speak = (answer: string) => new Response(chunk({ content: answer }) + end(), { headers });

async function mainTest() {
  for (const dir of [home, state, cwd]) mkdirSync(dir, { mode: 0o700 });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json() as { model: string; messages: Message[]; tools?: unknown[] };
      assert.equal(body.model, model);
      const messages = body.messages, postsFor = (key: string, expected: number) => {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        assert.equal(count, expected, "wrong request count at " + key);
      };
      const question = messages.findLast(row => row.role === "user");
      assert(question);
      const prompt = !body.tools?.length && text(question.content).startsWith("<side_question>")
        ? sideQuestion(question.content) : text(question.content);
      posts++;
      if (prompt === main || prompt === fresh) {
        postsFor(prompt, 1);
        clean(body, "normal provider request");
        if (prompt === main) return hold(main, prefix, suffix);
        assert(messages.some(row => row.role === "assistant" && text(row.content) === prefix + suffix));
        return speak(freshAnswer);
      }
      // Some servers want the field after earlier calls. OpenAI refuses an empty list without them.
      assert.deepEqual(body.tools, messages.some(row => row.role === "tool") ? [] : undefined, "side tools advertised");
      assert.equal(prompt, sideQuestion(question.content));
      assert.equal(messages.filter(m => m.role === "user" && text(m.content) === main).length, 1);
      if (prompt === one) { postsFor(one, 1); return speak(oneAnswer); }
      if (prompt === cancel) { postsFor(cancel, 1); return hold(cancel, partial, late); }
      if (prompt === reset) {
        postsFor(reset, 1);
        clean(body, "new side history", markers.filter(marker => marker !== reset && marker !== resetAnswer));
        return speak(resetAnswer);
      }
      assert.equal(prompt, two, "unknown or replayed provider request");
      const first = messages.findIndex(row => row.role === "user" && text(row.content) !== main && sideQuestion(row.content) === one);
      const answer = messages.findIndex(row => row.role === "assistant" && text(row.content) === oneAnswer);
      assert(first >= 0 && first < answer && answer < messages.lastIndexOf(question), "side history order");
      const observation = messages.find(row => row.role === "tool" && row.tool_call_id === echo.id);
      if (!observation) { postsFor(two, 1); return new Response(chunk({ tool_calls: [{ index: 0, ...echo }] }) + end("tool_calls"), { headers }); }
      postsFor(two, 2);
      const call = messages.find(row => row.role === "assistant" &&
        row.tool_calls?.some(tool => (tool as { id?: string }).id === echo.id));
      assert.deepEqual(call?.tool_calls, [echo], "refused call changed");
      assert.equal(messages.filter(row => row.role === "tool" && row.tool_call_id === echo.id).length, 1);
      const result = text(observation.content);
      const structured = result.trimStart().startsWith("{") ? JSON.parse(result) : undefined;
      const refusal = structured?.error?.message ?? structured?.error ?? structured?.message ?? structured?.reason ?? result;
      assert(typeof refusal === "string" &&
        /refus|denied|disabled|switched off|forbidden|not allowed|not permitted|unavailable|not available|cannot use|no tools/i.test(refusal),
        "side tool continuation lacked a refusal");
      assert(!refusal.includes(canary) && [structured?.text, structured?.result, structured?.output].every(value => value == null),
        "side echo executed");
      echoRefused = true;
      return speak(twoAnswer);
    } catch (error) { faults.push(error); return new Response("fixture rejected request", { status: 400 }); }
  } });
  async function launch(resume?: string) {
    const child = Bun.spawn([bin, "session", "serve", "--offline", "--base-url", server.url.origin + "/v1",
      "--model", model, ...(resume ? ["--resume", resume] : [])], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    owned = child;
    const reader = child.stdout.getReader();
    try {
      return await bound((async () => {
        let bytes = "";
        while (!bytes.includes("\n")) {
          const part = await reader.read();
          assert(!part.done, "owner closed before readiness");
          bytes += Buffer.from(part.value).toString();
          assert(bytes.length < 4096, "ready record exceeded cap");
        }
        const ready = JSON.parse(bytes.split("\n")[0]);
        assert.equal(ready.pid, child.pid);
        assert(ready.id === ready.activeSessionId && /^[A-Za-z0-9_-]+$/.test(ready.id) &&
          dirname(ready.socket) === state && lstatSync(ready.socket).isSocket(), "wrong fixture endpoint");
        return ready as { socket: string; id: string; pid: number };
      })(), "session readiness");
    } finally { reader.releaseLock(); }
  }
  async function answer(peer: Peer, question: string, expected: string) {
    const from = peer.rows.length;
    peer.send({ type: "btw", text: question });
    const start = await peer.get("sideStarted", from);
    const result = await peer.get("sideResult", peer.rows.indexOf(start) + 1);
    assert.equal(result.error, null);
    assert.equal(result.text, expected);
  }
  async function stop(peer: Peer) {
    assert(owned);
    closing = true;
    peer.send({ type: "shutdown" });
    assert.equal(await bound(owned.exited, "idle shutdown"), 0);
    for (const link of links) link.close();
    owned = undefined;
    closing = false;
  }
  try {
    const ready = await launch(), owner = new Peer(ready.socket), other = new Peer(ready.socket, true);
    await Promise.all([owner.get("snapshot"), other.get("snapshot")]);
    owner.send({ type: "prompt", text: main });
    await until("shared main prefix", () => owner.chat() === prefix && other.chat() === prefix ? true : undefined);
    await answer(owner, one, oneAnswer);
    await answer(owner, two, twoAnswer);
    assert(echoRefused);
    const cancelAt = owner.rows.length;
    owner.send({ type: "btw", text: cancel });
    await owner.get("sideStarted", cancelAt);
    await until("held side stream", () => holds.get(cancel));
    owner.send({ type: "btw", text: "overlap" });
    assert.match((await owner.get("error", cancelAt)).message!, /running/);
    owner.send({ type: "btw_cancel" });
    const rejected = await owner.get("sideResult", cancelAt, 3000);
    assert.equal(rejected.text, "");
    assert.equal(rejected.error, "cancelled");
    holds.get(cancel)?.();
    const closeAt = owner.rows.length;
    owner.send({ type: "btw_close" });
    await owner.get("sideClosed", closeAt);
    await answer(owner, reset, resetAnswer);
    assert(other.socket.readable && other.socket.writable, "observer disconnected during side work");
    other.close();
    const again = new Peer(ready.socket, true), snapshot = await again.get("snapshot");
    assert.equal(snapshot.text, prefix, "reopened client could not see the public main prefix");
    assert(!owner.rows.some(row => row.type === "done") && holds.has(main), "main reply did not remain held");
    holds.get(main)!();
    const settled = await Promise.all([owner.get("done"), again.get("done")]);
    assert(settled.every(row => row.saved === true && row.error === null));
    assert.equal(owner.chat(), prefix + suffix);
    assert.equal(again.chat(), suffix);
    const from = owner.rows.length;
    owner.send({ type: "prompt", text: fresh });
    const done = await owner.get("done", from);
    assert(done.saved === true && done.error === null);
    assert.equal(owner.chat(from), freshAnswer);
    assert.deepEqual(owner.rows.filter(row => privateType.test(row.type)).map(row => row.type),
      ["sideStarted", "sideResult", "sideStarted", "sideResult", "sideStarted", "sideResult", "sideClosed", "sideStarted", "sideResult"]);
    const contextAt = owner.rows.length;
    owner.send({ type: "info", command: "context", argument: "" });
    const info = (await owner.get("info", contextAt)).body!;
    assert.match(info, /Last response  10 tokens\nTotal tokens  20\n/);
    assert.match(info, /Side requests this run  5\nSide tokens reported  40\nSide requests without usage  1\n/);
    const journal = join(state, "sessions", ready.id + ".jsonl"), saved = readFileSync(journal, "utf8");
    clean(saved, "saved journal");
    const rows = saved.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(rows.filter(row => row.type === "message").map(row => [row.message.role, text(row.message.content)]),
      [["user", main], ["assistant", prefix + suffix], ["user", fresh], ["assistant", freshAnswer]]);
    const usageRows = rows.filter(row => row.customType === "model_usage");
    assert.equal(usageRows.length, 1);
    assert.deepEqual(usageRows[0].data, { source: "side_question", provider: "custom", modelId: model, costKnown: false,
      usage: { input: 28, output: 12, totalTokens: 40 } });
    await stop(owner);
    const reopened = await launch(journal);
    assert.equal(reopened.id, ready.id);
    const freshPeer = new Peer(reopened.socket, true);
    await freshPeer.get("snapshot");
    freshPeer.send({ type: "info", command: "context", argument: "" });
    const restored = (await freshPeer.get("info")).body!;
    assert.match(restored, /Saved side tokens  40/);
    assert.match(restored, /Total tokens  20/);
    assert(!restored.includes("Side requests this run"));
    await Bun.sleep(300);
    assert.equal(posts, 7);
    assert.equal(faults.length, 0);
    await stop(freshPeer);
    console.log("posts=7 side_answers=3 echo_refused=true cancelled=true closed_reset=true private=true reported_tokens=40 unmetered=1");
  } finally {
    closing = true;
    for (const peer of links) peer.close();
    try {
      if (owned && owned.exitCode === null && !owned.signalCode) {
        owned.kill("SIGKILL");
        await bound(owned.exited, "owned session cleanup");
      }
    } finally { server.stop(true); }
  }
}
try { await mainTest(); }
finally { rmSync(root, { recursive: true, force: true }); }
