// Run in a disposable Linux guest with loopback only.
// bun retry-cancel.ts /absolute/path/to/codedive
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";

const [candidate, ...extra] = Bun.argv.slice(2);
assert(candidate && isAbsolute(candidate) && extra.length === 0,
  "usage: bun retry-cancel.ts /absolute/path/to/codedive");
assert.equal(process.platform, "linux");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires loopback-only isolation");

const binary = realpathSync(candidate);
const model = "retry-cancel-fixture";
const firstPrompt = "Start the turn to discard while waiting for retry.";
const nextPrompt = "Answer after reopening the cancelled turn.";
const activePrompt = "Start a separate turn to cancel while streaming.";
const checkPrompt = "Answer after the active-stream cancellation.";
const discarded = "DISCARDED_RETRY_PREVIEW_b2af3718";
const visible = "LIVE_CANCELLATION_PREVIEW_64ae5810";
const finalAnswer = "Fixture answer.";

type Frame = {
  type?: string; id?: string; pid?: number; seq?: number; turn?: number; state?: string; text?: string;
  saved?: boolean; error?: unknown; message?: string; command?: string; body?: string;
  retry?: unknown; providerDraft?: boolean; interrupted?: string | null; queued?: number;
  attempt?: number; delayMs?: number;
};
type Message = {
  role: string; content?: string | { text?: string }[]; stopReason?: string; errorMessage?: string;
  usageKnown?: boolean; usage?: { input?: number; output?: number; totalTokens?: number };
};
type Row = {
  type: string; id?: string; parentId?: string; version?: number; cwd?: string; customType?: string;
  data?: { source?: string; retryPending?: boolean; usageKnown?: boolean; usage?: { totalTokens?: number } };
  message?: Message;
};
type Ready = { id: string; activeSessionId: string; pid: number; socket: string };
type Attempt = { wire: Buffer; messages: Message[] };

const event = (data: object) => "data: " + JSON.stringify(data) + "\n\n";
const part = (content: string, finish_reason: string | null = null) =>
  event({ model, choices: [{ index: 0, delta: { content }, finish_reason }] });
const report = (total: number) => event({ choices: [], usage: {
  prompt_tokens: total - 1, completion_tokens: 1, total_tokens: total,
} });
const response = (body: BodyInit) => new Response(body, {
  headers: { "content-type": "text/event-stream" },
});

process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cdrc-"));
const cwd = join(root, "work"), state = join(root, "state"), home = join(root, "home");
const env = {
  HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C",
};
const sockets = new Set<Socket>();
const children = new Set<Bun.Subprocess>();
const allowed: string[] = [];
const attempts: Attempt[] = [];
let providerFailure: unknown;
let posts = 0;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;

async function bounded<T>(work: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function until<T>(label: string, read: () => T | undefined, ms = 8_000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (providerFailure) throw providerFailure;
    const value = read();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, label + " timed out after " + posts + " POSTs");
    await Bun.sleep(10);
  }
}

function connect(path: string) {
  const socket = createConnection({ path }).setEncoding("utf8");
  const frames: Frame[] = [];
  let rest = "", failure: unknown, closed = false;
  sockets.add(socket);
  socket.once("error", error => { failure = error; });
  socket.once("close", () => { closed = true; sockets.delete(socket); });
  socket.on("data", (chunk: string) => {
    try {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      assert(rest.length <= 65536 && frames.length + lines.length <= 120, "fixture socket limit");
      for (const line of lines) {
        assert(line.length <= 65536, "fixture line limit");
        frames.push(JSON.parse(line) as Frame);
      }
    } catch (error) { failure = error; socket.destroy(); }
  });
  return {
    send: (body: object) => socket.write(JSON.stringify(body) + "\n"),
    mark: () => frames.length,
    close: () => socket.destroy(),
    wait(label: string, predicate: (frame: Frame) => boolean, mark = 0) {
      return until(label, () => {
        if (failure) throw failure;
        const recent = frames.slice(mark);
        const rejected = recent.find(frame => frame.type === "error" || frame.type === "warning");
        assert(!rejected, rejected?.message ?? "fixture command failed");
        const match = recent.find(predicate);
        if (!match && closed) throw new Error(label + " lost the session socket");
        return match;
      });
    },
  };
}
type Peer = ReturnType<typeof connect>;

async function open(resume?: string) {
  assert(server);
  const args = ["session", "serve", "--offline", "--base-url",
    "http://127.0.0.1:" + server.port + "/v1", "--model", model];
  if (resume) args.push("--resume", resume);
  const child = Bun.spawn([binary, ...args], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  children.add(child);
  const reader = child.stdout.getReader();
  let announcement = "";
  try {
    const decoder = new TextDecoder();
    while (!announcement.includes("\n")) {
      const next = await bounded(reader.read(), "session readiness");
      assert(!next.done, "session exited before announcing a socket");
      announcement += decoder.decode(next.value, { stream: true });
      assert(announcement.length <= 4096, "fixture readiness line limit");
    }
  } finally { reader.releaseLock(); }
  const ready = JSON.parse(announcement.slice(0, announcement.indexOf("\n"))) as Ready;
  assert(/^[a-z0-9-]{5,96}$/.test(ready.id) && ready.id === ready.activeSessionId && ready.pid === child.pid);
  assert(ready.socket.startsWith(state + "/") && /^chat-[0-9a-f]{64}\.sock$/.test(ready.socket.slice(state.length + 1))
    && lstatSync(ready.socket).isSocket(), "expected a socket owned by the fixture");
  const peer = connect(ready.socket);
  const snap = await peer.wait("idle session snapshot", frame => frame.type === "snapshot");
  assert(snap.id === ready.id && snap.pid === ready.pid && snap.state === "idle" &&
    snap.queued === 0 && snap.retry === null && snap.providerDraft === false && snap.interrupted === null);
  return { child, peer, ready };
}

async function close({ child, peer }: Awaited<ReturnType<typeof open>>) {
  peer.send({ type: "shutdown" });
  assert.equal(await bounded(child.exited, "session shutdown"), 0);
  children.delete(child);
  peer.close();
}

async function start(peer: Peer, text: string) {
  const mark = peer.mark();
  allowed.push(text);
  peer.send({ type: "prompt", text });
  const reply = await peer.wait("accepted prompt", frame => frame.type === "accepted" && frame.seq === undefined, mark);
  assert(Number.isSafeInteger(reply.turn));
  const turn = reply.turn;
  const wait = (label: string, type: string) => peer.wait(label, frame => frame.type === type && frame.turn === turn, mark);
  return { turn, wait };
}

function ledger(file: string, id: string) {
  const bytes = readFileSync(file);
  assert(bytes.length <= 65536 && bytes.at(-1) === 10, "incomplete fixture journal");
  const [header, ...rows] = bytes.toString("utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line) as Row);
  assert(header.type === "session" && header.version === 3 && header.id === id && header.cwd === cwd);
  const receipts = rows.filter(row => row.customType === "model_usage" && row.data?.source === "retry_attempt");
  assert.deepEqual(receipts.map(row => [row.data?.retryPending, row.data?.usageKnown, row.data?.usage?.totalTokens]),
    [[true, true, 11]], "expected exactly one settled 11-token retry-attempt receipt");
  assert(!rows.some(row => row.customType === "retry_dispatch"), "cancelled retry acquired a dispatch marker");
  return { bytes, rows, receipt: receipts[0] };
}

function content(message?: Message): string {
  if (!message) return "";
  return typeof message.content === "string" ? message.content : (message.content ?? []).map(block => block.text ?? "").join("");
}

try {
  for (const dir of [cwd, state, home]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    retry: { maxRetries: 1, baseDelayMs: 4000 }, tools: { maxRequests: 2 }, compaction: { enabled: false },
  }), { flag: "wx", mode: 0o600 });
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 30, maxRequestBodySize: 64 * 1024,
    async fetch(request) {
      const ordinal = posts++;
      try {
        assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
          !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
        const wire = Buffer.from(await request.arrayBuffer());
        const body = JSON.parse(wire.toString("utf8")) as { model: string; stream: boolean; messages: Message[] };
        assert(body.model === model && body.stream && ordinal < allowed.length, "unintended provider request");
        const users = body.messages.filter(message => message.role === "user").map(content);
        assert.deepEqual(users, allowed.slice(0, ordinal + 1), "wrong provider turn or request replay");
        attempts.push({ wire, messages: body.messages });
        if (users.at(-1) === firstPrompt) return response(part(discarded) + report(11));
        if (users.at(-1) === activePrompt) return response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(new TextEncoder().encode(part(visible)));
          },
          cancel() { stream = undefined; },
        }));
        return response(part(finalAnswer, "stop") + report(7) + "data: [DONE]\n\n");
      } catch (error) {
        providerFailure ??= error;
        return new Response("fixture rejected request", { status: 400 });
      }
    },
  });

  const first = await open();
  const file = join(state, "sessions", first.ready.id + ".jsonl");
  const waiting = await start(first.peer, firstPrompt);
  const partial = await waiting.wait("discardable partial delta", "delta");
  assert.equal(partial.text, discarded);
  const retry = await waiting.wait("durable retry backoff", "retry");
  assert(retry.attempt === 1 && retry.delayMs && retry.delayMs >= 3000 && retry.delayMs <= 6000);
  const quietUntil = performance.now() + retry.delayMs + 150;
  const before = ledger(file, first.ready.id);
  assert.deepEqual(before.rows.map(row => row.id), [before.receipt.parentId, before.receipt.id]);
  assert(!before.bytes.includes(discarded) && posts === 1);

  first.peer.send({ type: "cancel", turn: waiting.turn });
  const cancelled = await waiting.wait("saved backoff cancellation", "done");
  assert(cancelled.saved && cancelled.error === "cancelled");
  const reset = await waiting.wait("discard abandoned backoff preview", "retry_reset");
  assert(reset.seq && cancelled.seq && reset.seq < cancelled.seq);
  const closed = ledger(file, first.ready.id);
  assert(closed.bytes.subarray(0, before.bytes.length).equals(before.bytes), "cancellation rewrote the journal prefix");
  assert.equal(closed.rows.length, before.rows.length + 1);
  const terminal = closed.rows.at(-1);
  assert(terminal?.type === "message" && terminal.parentId === closed.receipt.id &&
    terminal.message?.role === "assistant" && terminal.message.stopReason === "aborted" &&
    terminal.message.errorMessage === "cancelled" && terminal.message.usageKnown === true);
  assert.deepEqual([terminal.message.usage?.input, terminal.message.usage?.output, terminal.message.usage?.totalTokens],
    [0, 0, 0], "closing an unsent retry must consume zero additional tokens");

  await close(first);
  const reopened = await open(file);
  assert(reopened.ready.id === first.ready.id && reopened.ready.socket === first.ready.socket);
  const infoMark = reopened.peer.mark();
  reopened.peer.send({ type: "info", command: "context", argument: "" });
  const info = await reopened.peer.wait("reopened usage", frame => frame.type === "info" && frame.command === "context", infoMark);
  assert.match(info.body ?? "", /^Total tokens  11$/m);
  await until("quiet through the original retry deadline", () => {
    assert.equal(posts, 1, "cancel or reopen sent another request");
    return performance.now() >= quietUntil ? true : undefined;
  });
  assert(ledger(file, first.ready.id).bytes.equals(closed.bytes), "reopen changed the settled journal");

  const next = await start(reopened.peer, nextPrompt);
  const answered = await next.wait("answer after reopen", "done");
  assert(answered.saved && answered.error === null && posts === 2);
  const discardedInJournal = closed.bytes.includes(discarded);
  const discardedInNextPost = attempts[1].wire.includes(discarded);

  // A still-active stream has a different interruption contract.
  const active = await start(reopened.peer, activePrompt);
  assert.equal((await active.wait("visible live partial delta", "delta")).text, visible);
  reopened.peer.send({ type: "cancel", turn: active.turn });
  const interrupted = await active.wait("saved live interruption", "done");
  assert(interrupted.saved && interrupted.error === "cancelled" && posts === 3);
  const activeTerminal = ledger(file, first.ready.id).rows.at(-1)?.message;
  assert.equal(activeTerminal?.stopReason, "aborted");
  assert.equal(content(activeTerminal), visible, "cancelling a live stream lost its visible text");
  const check = await start(reopened.peer, checkPrompt);
  const checked = await check.wait("answer after active cancellation", "done");
  assert(checked.saved && checked.error === null && posts === 4);
  const visibleInNextPost = attempts[3].messages.some(message => message.role === "assistant" && content(message) === visible);
  assert(visibleInNextPost, "live partial text was lost from subsequent model context");
  await close(reopened);
  assert.equal(posts, 4);

  const passed = !discardedInJournal && !discardedInNextPost;
  console.log(JSON.stringify({
    passed, posts, cancelledTurnPosts: 1, retryReceiptTokens: 11, terminalTokens: 0,
    discardedInJournal, discardedInNextPost, visibleInNextPost,
  }));
  assert(passed, "an abandoned retry preview entered the saved journal or the next provider request");
} finally {
  for (const socket of sockets) socket.destroy();
  try { stream?.close(); } catch { /* the client already closed its response */ }
  try {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await Promise.all([bounded(Promise.all([...children].map(child => child.exited)), "process reaping"),
      bounded(Promise.resolve(server?.stop(true)), "provider teardown")]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
