// Two subscribers to a real session. The fixture speaks the cell protocol on descriptor 3.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && (!option || option === "--extended") &&
  !extra.length, "usage: bun tests/cell/live-tools.ts /absolute/client [--extended]");
const binary = realpathSync(supplied), fixture = join(import.meta.dir, "fixture.py");
assert(lstatSync(fixture).isFile() && realpathSync(fixture) === fixture, "use the adjacent fixed test peer");
const extended = option === "--extended", count = extended ? 130 : 3, model = "fake";
const root = realpathSync(mkdtempSync("/tmp/cd-live-tools-")), home = join(root, "state"), cwd = join(root, "project");
const tracePath = join(home, "fixture-live.jsonl"), faults: unknown[] = [];
const sockets = new Set<ReturnType<typeof createConnection>>();

async function bounded<T>(work: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function wait<T>(label: string, check: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = check();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}
async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), utf8 = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      assert(!done, "session exited before readiness");
      pending += utf8.decode(value, { stream: true });
      const newline = pending.indexOf("\n");
      if (newline >= 0) return JSON.parse(pending.slice(0, newline));
      assert(pending.length < 4096, "oversized session ready record");
    }
  } finally { reader.releaseLock(); }
}

type Frame = { type: string; seq?: number; turn?: number; id?: string; pid?: number; name?: string;
  text?: string; isError?: boolean; saved?: boolean; error?: string | null; queued?: number; state?: string };
async function connect(path: string, identity: { id: string; pid: number }) {
  const socket = createConnection({ path }), utf8 = new TextDecoder("utf-8", { fatal: true });
  sockets.add(socket);
  let suffix = "", initial: Frame | undefined, sequence = -1;
  const events: Frame[] = [], replies: Frame[] = [];
  socket.on("data", (chunk: Uint8Array) => {
    try {
      const records = (suffix + utf8.decode(chunk, { stream: true })).split("\n");
      suffix = records.pop()!;
      assert(suffix.length < 262144, "oversized fixture event");
      for (const line of records) {
        const frame: Frame = JSON.parse(line);
        assert(frame && typeof frame.type === "string");
        if (frame.type === "snapshot") {
          assert(frame.id === identity.id && frame.pid === identity.pid &&
            Number.isSafeInteger(frame.seq) && frame.seq! >= Math.max(0, sequence), "wrong session snapshot");
          initial ??= frame;
          sequence = frame.seq!;
        } else {
          assert(initial, "first session event must be a snapshot");
          if (frame.seq === undefined) replies.push(frame);
          else {
            assert(Number.isSafeInteger(frame.seq) && frame.seq > sequence, "broadcast sequence did not increase");
            sequence = frame.seq;
            events.push(frame);
          }
        }
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  socket.on("error", error => faults.push(error));
  socket.on("close", () => sockets.delete(socket));
  const snapshot = await wait("initial snapshot", () => initial);
  return { snapshot, events, replies, send: (frame: object) => socket.write(JSON.stringify(frame) + "\n") };
}
type Peer = Awaited<ReturnType<typeof connect>>;

async function command(peer: Peer, frame: object, kind: string) {
  const offset = peer.replies.length;
  peer.send(frame);
  const reply = await wait(kind + " reply", () => peer.replies[offset]);
  assert.equal(reply.type, kind);
  assert(Number.isSafeInteger(reply.turn) && reply.turn! > 0);
  return reply.turn!;
}
const prompt = (peer: Peer, text: string, kind = "accepted") => command(peer, { type: "prompt", text }, kind);
async function done(peer: Peer, id: number, error: string | null, ms?: number) {
  const event = await wait("durable completion of turn " + id, () =>
    peer.events.find(row => row.type === "done" && row.turn === id), ms);
  assert(event.saved === true && event.error === error, "unexpected durable turn result");
  return event;
}

type Trace = { event: string; index?: number; id?: string };
function trace(): Trace[] {
  let text: string;
  try { text = readFileSync(tracePath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  return text.split("\n").slice(0, -1).map(line => JSON.parse(line));
}

type Call = {
  id: string; args: string; value?: object; error?: RegExp; raw?: boolean;
};
type WireCall = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, code: string, outcome: Omit<Call, "id" | "args"> = {}): Call =>
  ({ id, args: JSON.stringify({ code }), ...outcome });
const wire = (item: Call): WireCall =>
  ({ id: item.id, type: "function", function: { name: "python_repl", arguments: item.args } });
const names = (index: number) => Array.from({ length: 4 }, (_, i) => "fixture_" + String(index).padStart(3, "0") + "_" + i);
const inventory = Object.fromEntries(Array.from({ length: count }, (_, i) =>
  names(i).map((name, column) => [name, i * 4 + column])).flat());
const groups = Array.from({ length: count }, (_, i) =>
  call("store-" + i, "fixture_store_group(" + i + ")", { value: { stored: names(i) } }));
const tripwireCode = "fixture_store_group(130)";
const denied: Call = { id: "refused-cell", args: JSON.stringify({ code: tripwireCode, extra: true }),
  error: /invalid tool arguments/i, raw: true };
const lookup = call("recovered-inventory", "fixture_inventory()", { value: inventory });
const beforeWait = call("batch-before-wait", "fixture_inventory()", { value: inventory });
const held = call("batch-wait", "wait()", { error: /interrupt|cancel/i });
const skipped = call("batch-skipped", tripwireCode, { error: /cancel/i, raw: true });
const afterWait = call("queued-inventory", "fixture_inventory()", { value: inventory });
const bulkPrompt = "Store every synthetic group once", refusalPrompt = "Refuse the extra argument";
const recoverPrompt = "Inspect cells after the refused call", waitPrompt = "Start a cancellable fixed batch";
const followPrompt = "Inspect the same cells after the cancelled batch";

function verifyResult(item: Call, text: unknown) {
  assert(typeof text === "string", "tool result content was not a string");
  if (item.error) {
    if (item.raw) {
      const result = JSON.parse(text);
      assert(typeof result.error === "string" && item.error.test(result.error));
      assert.equal(result.raw, item.args, "original inert arguments changed");
    } else assert(item.error.test(text), "running cell did not report interruption");
  } else assert.deepEqual(JSON.parse(text), item.value, "fixture persisted values differ for " + item.id);
}

type WireMessage = { role: "user" | "assistant"; content: string | null; tool_calls?: WireCall[] };
type History = WireMessage | { role: "tool"; item: Call };
type Exchange = { history: History[]; calls?: Call[]; answer?: string; queued?: boolean };
const history: History[] = [], exchanges: Exchange[] = [], seen = new Map<string, string>();
function exchange(options: { prompt?: string; calls?: Call[]; answer?: string; queued?: boolean }) {
  const { prompt: input, calls, answer, queued } = options;
  if (input) history.push({ role: "user", content: input });
  exchanges.push({ history: history.slice(), calls, answer, queued });
  if (calls) {
    history.push({ role: "assistant", content: null, tool_calls: calls.map(wire) });
    for (const item of calls) history.push({ role: "tool", item });
  } else history.push({ role: "assistant", content: answer! });
}
for (let i = 0; i < groups.length; i++) exchange({ prompt: i === 0 ? bulkPrompt : undefined, calls: [groups[i]] });
exchange({ answer: "Stored every group." });
exchange({ prompt: refusalPrompt, calls: [denied] });
exchange({ answer: "The invalid call was refused." });
exchange({ prompt: recoverPrompt, calls: [lookup] });
exchange({ answer: "The stored names are intact." });
exchange({ prompt: waitPrompt, calls: [beforeWait, held, skipped] });
exchange({ prompt: followPrompt, calls: [afterWait], queued: true });
exchange({ answer: "The queued turn recovered." });
const expected = [...groups, denied, lookup, beforeWait, held, skipped, afterWait];

const usage = { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 };
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
function respond(item: Exchange) {
  const delta = item.calls ? { tool_calls: item.calls.map((step, index) => ({ index, ...wire(step) })) } :
    { content: item.answer };
  return new Response(data({ id: "fixture-live", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    data({ choices: [{ index: 0, delta: {}, finish_reason: item.calls ? "tool_calls" : "stop" }] }) +
    data({ choices: [], usage }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
function checkHistory(body: any, item: Exchange) {
  assert(body.model === model && body.stream === true && Array.isArray(body.tools) &&
    body.tools[0]?.function?.name === "python_repl" && body.messages[0]?.role === "system");
  const actual = body.messages.slice(1);
  assert.equal(actual.length, item.history.length, "provider lost or duplicated dialogue context");
  for (const [i, wanted] of item.history.entries()) {
    const row = actual[i];
    assert.equal(row.role, wanted.role);
    if (wanted.role === "tool") {
      assert.equal(row.tool_call_id, wanted.item.id, "previous call identity changed");
      verifyResult(wanted.item, row.content);
      if (seen.has(wanted.item.id)) assert.equal(row.content, seen.get(wanted.item.id), "tool observation was rewritten");
      else seen.set(wanted.item.id, row.content);
    } else {
      assert.equal(row.content, wanted.content);
      if (wanted.tool_calls) assert.deepEqual(row.tool_calls, wanted.tool_calls);
      else assert.equal(row.tool_calls, undefined);
    }
  }
}

function text(value: unknown) {
  return typeof value === "string" ? value : Array.isArray(value) ? value.map(part => part?.text ?? "").join("") : "";
}
function checkJournal(id: string, events: Frame[]) {
  const file = readFileSync(join(home, "sessions", id + ".jsonl"), "utf8");
  assert(file.endsWith("\n"), "journal contains an incomplete record");
  const [header, ...rows] = file.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3 && header.id === id && header.cwd === cwd);
  const messages = rows.filter(row => row.type === "message").map(row => row.message);
  const users = messages.filter(message => message.role === "user").map(message => text(message.content));
  assert.deepEqual(users, [bulkPrompt, refusalPrompt, recoverPrompt, waitPrompt, followPrompt]);
  const results = messages.filter(message => message.role === "toolResult").map(message =>
    [message.toolCallId, message.toolName, text(message.content), message.isError]);
  assert.deepEqual(results, events.map(event => [event.id, event.name, event.text, event.isError]));
  const failures = messages.filter(message => message.role === "assistant" && ["error", "aborted"].includes(message.stopReason));
  assert.equal(failures.length, 1, "only the cancelled turn should end with a durable interruption");
  assert.equal(failures[0].stopReason, "aborted");
  assert.equal(failures[0].errorMessage, "cancelled");
}

function launch(port: number) {
  return Bun.spawn([binary, "session", "serve", "--offline", "--model", model, "--base-url",
    "http://127.0.0.1:" + port + "/v1"], {
    cwd, env: { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", PI_OFFLINE: "1", LC_ALL: "C" },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
}

let server: ReturnType<typeof Bun.serve> | undefined, host: ReturnType<typeof launch> | undefined;
let posts = 0, cancelSent = false, complete = false;
try {
  for (const dir of [home, cwd]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ tools: { maxRequests: 256 }, cell: {
    program: "/usr/bin/python3", args: ["-I", "-B", fixture, "--state-root", home, "--live-log", tracePath],
  } }), { mode: 0o600 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const item = exchanges[posts++];
      assert(item, "extra provider request");
      if (item.queued) assert(cancelSent && trace().some(row => row.event === "interrupt"), "queued prompt started before cell interrupt");
      checkHistory(await request.json(), item);
      return respond(item);
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  host = launch(server.port);
  const identity = await bounded(firstLine(host.stdout), "session readiness");
  assert(typeof identity.socket === "string" && identity.socket.length && typeof identity.id === "string" &&
    /^[a-zA-Z0-9_-]{1,96}$/.test(identity.id) && identity.pid === host.pid, "invalid owned session readiness");
  const primary = await connect(identity.socket, identity), mirror = await connect(identity.socket, identity);

  const bulk = await prompt(primary, bulkPrompt);
  await done(primary, bulk, null, extended ? 90000 : 15000);
  await done(mirror, bulk, null);
  assert.equal(trace().filter(row => row.event === "store").length, count);
  const refusal = await prompt(mirror, refusalPrompt);
  await done(primary, refusal, null);
  const recovery = await prompt(primary, recoverPrompt);
  await done(primary, recovery, null);

  const waiting = await prompt(primary, waitPrompt);
  const startWait = await wait("fixture actually entered wait()", () => trace().find(row => row.event === "wait"));
  const heldPosts = posts, next = await prompt(mirror, followPrompt, "queued");
  assert(next > waiting && heldPosts === posts && !primary.events.some(event => event.type === "start" && event.turn === next),
    "queued work advanced while the tool was held");
  await wait("mirrored queue waiting event", () => primary.events.find(row => row.type === "waiting" && row.turn === next));
  cancelSent = true;
  assert.equal(await command(primary, { type: "cancel", turn: waiting }, "cancelling"), waiting);
  const cancelled = await done(primary, waiting, "cancelled");
  await done(primary, next, null);
  await done(mirror, next, null);
  const dequeued = primary.events.find(row => row.type === "start" && row.turn === next);
  assert(dequeued?.seq && dequeued.seq > cancelled.seq!, "dequeued prompt started before cancelled turn settled");
  assert.deepEqual(mirror.events, primary.events, "subscribers observed different ordered events");

  const results = primary.events.filter(row => row.type === "toolResult");
  assert.deepEqual(results.map(row => row.id), expected.map(item => item.id), "missing, reordered or duplicated tool effects");
  const turnIds = [...groups.map(() => bulk), refusal, recovery, waiting, waiting, waiting, next];
  for (const [i, item] of expected.entries()) {
    const result = results[i];
    assert(result.turn === turnIds[i] && result.name === "python_repl" && result.isError === Boolean(item.error));
    verifyResult(item, result.text);
    assert.equal(result.text, seen.get(item.id), "provider and subscribers received different tool observations");
  }
  const actual = trace();
  assert.deepEqual(actual.map(row => row.event === "store" ? "store:" + row.index : row.event),
    ["start", ...groups.map((_, i) => "store:" + i), "inventory", "inventory", "wait", "interrupt", "inventory"]);
  assert.equal(actual.find(row => row.event === "interrupt")?.id, startWait.id);
  const executed = actual.filter(row => !["start", "interrupt"].includes(row.event)).map(row => row.id);
  assert(executed.every(Boolean) && new Set(executed).size === executed.length, "fixture execution IDs were reused");
  assert.equal(posts, exchanges.length);
  assert.equal(seen.size, expected.length);
  checkJournal(identity.id, results);

  primary.send({ type: "shutdown" });
  assert.equal(await bounded(host.exited, "session shutdown"), 0);
  assert(!host.signalCode);
  if (faults.length) throw faults[0];
  complete = true;
  console.log(JSON.stringify({ stored_groups: count, distinct_names: count * 4, provider_posts: posts,
    tool_results: results.length, subscribers: 2, kernel_starts: 1, interrupted: 1 }));
} finally {
  for (const socket of sockets) socket.destroy();
  try {
    if (host && host.exitCode === null && !host.signalCode) host.kill("SIGKILL");
    if (host) await bounded(host.exited, "owned session reaping", 2500);
  } finally {
    host?.unref();
    try { if (server) await bounded(Promise.resolve(server.stop(true)), "mock closeout", 2000); }
    finally { if (complete) rmSync(root, { recursive: true, force: true }); }
  }
}
