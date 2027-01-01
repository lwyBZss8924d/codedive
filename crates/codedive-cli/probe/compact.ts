import assert from "node:assert/strict";
import { linkSync, unlinkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

const [, , path, ...extra] = Bun.argv;
assert(path && isAbsolute(path) && (extra.length === 0 || (extra.length === 1 && extra[0] === "--extended")) && process.platform === "linux" && process.ppid === 1,
  "usage under a disposable Linux init: bun compact.ts /abs/codedive [--extended]");
assert(/^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()));
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires loopback only");
process.umask(0o077);
const binary = realpathSync(path), root = realpathSync(mkdtempSync("/tmp/cd-compact29-"));
const home = join(root, "home"), state = join(root, "state"), cwd = join(root, "project");
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
const model = "mock", focus = "focus", reserve = 2048;
const old = Array.from({ length: 5 }, (_, i) =>
  [("retire-user-" + i + " " + "old request ".repeat(70)).trimEnd(),
    ("retire-assistant-" + i + " " + "old answer ".repeat(70)).trimEnd()] as const);
const tail = (label: string) => [(label + " question " + "recent request ".repeat(15)).trimEnd(),
  (label + " answer " + "recent reply ".repeat(8)).trimEnd()] as const;
const kept = tail("retained-pair"), live = tail("same-process"), resumed = tail("resumed"), afterFailure = tail("after-failure");
const seed = [...old, kept];
const oldMarkers = old.flatMap(pair => pair.map(value => value.split(" ", 1)[0]));
const marker = "checkpoint-goal-evidence";
const summary = [
  "## Goal", marker, "## Constraints & Preferences", "- Keep the current task.",
  "## Progress", "### Done", "- [x] Recorded the earlier context.", "### In Progress", "- [ ] Retain the latest pair.",
  "### Blocked", "- (none)", "## Outstanding Work", "- (none)", "## Key Decisions", "- Keep the tail in full.",
  "## Next Steps", "1. Continue the user task.", "## Critical Context", "- The current pair is authoritative.",
].join("\n");

type Frame = { type: string; seq?: number; turn?: number; id?: string; message?: string; saved?: boolean; error?: unknown };
type Message = { role: string; content?: unknown };
type Row = { type: string; id?: string; parentId?: string | null; timestamp?: string; message?: Message;
  firstKeptEntryId?: string; tokensBefore?: number; summary?: string; details?: unknown;
  fromHook?: boolean; customInstructions?: string };
type Pair = readonly [string, string];
type Mode = "good" | "blank" | "malformed";
type Plan = { request: "turn"; pair: Pair; earlier: Pair[]; summarized: boolean } | { request: "summary"; mode: Mode };
const text = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
  ? content.filter(block => block?.type === "text").map(block => block.text).join("\n") : "";
const messagesFor = (pairs: Pair[]) => pairs.flatMap(([user, answer]) => [["user", user], ["assistant", answer]]);
const faults: unknown[] = [], peers = new Set<Peer>();
let pending: Plan | undefined, owned: Bun.Subprocess | undefined, closing = false, turns = 0, summaries = 0;

async function bound<T>(task: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), 10000);
    })]);
  } finally { clearTimeout(timer); }
}
class Peer {
  readonly socket: ReturnType<typeof createConnection>;
  readonly frames: Frame[] = [];
  constructor(address: string, watcher = false) {
    this.socket = createConnection({ path: address });
    this.socket.setEncoding("utf8");
    peers.add(this);
    let pending = "", seq = -1;
    this.socket.on("error", error => { if (!closing && peers.has(this)) faults.push(error); });
    this.socket.on("data", (data: string) => {
      try {
        const lines = (pending + data).split("\n");
        pending = lines.pop()!;
        assert(pending.length < 512 * 1024 && this.frames.length + lines.length < 4096, "fixture frame cap");
        for (const line of lines) {
          const row = JSON.parse(line) as Frame;
          if (!this.frames.length) assert.equal(row.type, "snapshot");
          if (row.type === "compactStarted") assert(!watcher && row.seq === undefined, "visible admission");
          if (row.seq !== undefined) {
            assert(Number.isSafeInteger(row.seq) && (row.type === "snapshot" ? row.seq >= seq : row.seq > seq));
            seq = row.seq;
          }
          this.frames.push(row);
        }
      } catch (error) { faults.push(error); this.socket.destroy(); }
    });
  }
  send(record: object) { assert(this.socket.writable); this.socket.write(JSON.stringify(record) + "\n"); }
  async get(types: string[], from = 0) {
    const deadline = performance.now() + 10000;
    for (;;) {
      if (faults.length) throw faults[0];
      const match = this.frames.slice(from).find(row => types.includes(row.type));
      if (match) return match;
      assert(performance.now() < deadline, types.join(" or ") + " timed out");
      await Bun.sleep(4);
    }
  }
  close() { this.socket.destroy(); peers.delete(this); }
}

const event = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
const headers = { "content-type": "text/event-stream" };
function reply(content: string, tokens = 0) {
  const frame = { id: "compaction-fixture", object: "chat.completion.chunk", model };
  return new Response(event({ ...frame, choices: [{ index: 0, delta: { content }, finish_reason: null }] }) +
    event({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    (tokens ? event({ choices: [], usage: { prompt_tokens: tokens - 2, completion_tokens: 2, total_tokens: tokens } }) : "") +
    "data: [DONE]\n\n", { headers });
}
function absent(value: string, markers: string[]) {
  assert(markers.every(marker => !value.includes(marker)), "retired raw context entered the provider request");
}
function journal(path: string) {
  const bytes = readFileSync(path);
  assert(bytes.length < 512 * 1024 && bytes.at(-1) === 10, "unexpected journal boundary");
  const rows = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Row);
  assert.equal(rows[0]?.type, "session");
  return { bytes, rows, chat: rows.flatMap(row => row.type === "message" && row.message
    ? [[row.message.role, text(row.message.content)]] : []), checkpoints: rows.filter(row => row.type === "compaction") };
}
function prefix(before: Buffer, after: Buffer) {
  assert(after.subarray(0, before.length).equals(before), "journal was rewritten");
}

async function main() {
  for (const dir of [home, state, cwd]) mkdirSync(dir, { mode: 0o700 });
  let exercise: ((body: any) => Response) | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, maxRequestBodySize: 512 * 1024,
    async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      if (exercise) return exercise(await request.json());
      const plan = pending;
      assert(plan, "unexpected or replayed provider request");
      pending = undefined;
      const body = await request.json() as { model: string; messages: Message[]; tools?: unknown[]; max_completion_tokens?: number };
      assert.equal(body.model, model);
      assert.equal(body.messages[0]?.role, "system");
      if (plan.request === "turn") {
        turns++;
        const actual = body.messages.slice(1).map(row => [row.role, text(row.content)]);
        if (plan.summarized) {
          const checkpoint = actual.shift();
          assert(checkpoint?.[0] === "user" && checkpoint[1].includes("[compaction-summary]") &&
            checkpoint[1].includes("<summary>\n" + summary + "\n</summary>"), "missing or altered summary projection");
          absent(JSON.stringify(body), oldMarkers);
        }
        assert.deepEqual(actual, [...messagesFor(plan.earlier), ["user", plan.pair[0]]]);
        return reply(plan.pair[1]);
      }
      summaries++;
      assert.deepEqual(body.messages.map(row => row.role), ["system", "user"]);
      assert(text(body.messages[0].content).includes("You write summaries."), "summary inherited the normal system prompt");
      assert.equal(body.tools, undefined);
      const cap = body.max_completion_tokens!;
      assert(Number.isSafeInteger(cap) && cap > 0 && cap <= Math.floor(reserve * 4 / 5),
        "summary output cap");
      const input = text(body.messages[1].content);
      const conversation = /<conversation>\n([\s\S]*?)\n<\/conversation>/.exec(input)?.[1];
      assert(conversation && input.includes("\n" + focus + "\n</user-instructions>"), "missing focus or conversation");
      if (plan.mode === "good") {
        assert(oldMarkers.every(marker => conversation.includes(marker)), "summary omitted a retired turn");
        assert(!conversation.includes(kept[0]) && !conversation.includes(kept[1]) &&
          input.includes("<recent-state-anchor>") && input.includes(kept[1]), "retained tail entered the retired conversation");
        return reply(summary);
      }
      assert(input.includes("<previous-summary>\n" + summary + "\n</previous-summary>"), "failure attempt lost the prior summary");
      absent(input, oldMarkers);
      return plan.mode === "blank" ? reply(" \t\n") : new Response("data: {broken\n\ndata: [DONE]\n\n", { headers });
    } catch (error) { faults.push(error); return new Response("fixture rejected request", { status: 400 }); }
  } });
  const baseUrl = server.url.origin + "/v1";
  async function launch(resume?: string) {
    const child = Bun.spawn([binary, "session", "serve", "--offline", ...(extra.length ? [] : ["--base-url", baseUrl, "--model", model]),
      ...(resume ? ["--resume", resume] : [])], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    owned = child;
    const reader = child.stdout.getReader();
    try {
      return await bound((async () => {
        let bytes = "";
        while (!bytes.includes("\n")) {
          const part = await reader.read();
          assert(!part.done, "session closed before ready");
          bytes += Buffer.from(part.value).toString();
          assert(bytes.length < 4096, "oversized readiness");
        }
        const ready = JSON.parse(bytes.split("\n")[0]);
        assert(ready.pid === child.pid && ready.id === ready.activeSessionId && /^[A-Za-z0-9_-]{1,128}$/.test(ready.id) &&
          dirname(ready.socket) === state && lstatSync(ready.socket).isSocket(), "invalid fixture endpoint");
        return ready as { id: string; socket: string };
      })(), "ready record");
    } finally { reader.releaseLock(); }
  }
  async function ask(peer: Peer, pair: Pair, earlier: Pair[], summarized = false) {
    assert(!pending);
    pending = { request: "turn", pair, earlier, summarized };
    const from = peer.frames.length;
    peer.send({ type: "prompt", text: pair[0] });
    const done = await peer.get(["done"], from);
    assert(done.saved === true && done.error === null && !pending, "turn did not settle");
  }
  async function compact(peer: Peer, watcher: Peer, mode: Mode) {
    assert(!pending);
    pending = { request: "summary", mode };
    const from = peer.frames.length, observed = watcher.frames.length;
    peer.send({ type: "compact", instructions: focus });
    const started = await peer.get(["compactStarted"], from);
    const active = await peer.get(["compacting"], from);
    const last = Math.max(0, ...peer.frames.slice(0, from).map(frame => frame.turn ?? 0));
    assert(Number.isSafeInteger(active.turn) && active.turn! > last, "manual summary reused a cancellation target");
    assert.deepEqual(active, await watcher.get(["compacting"], observed));
    const result = await peer.get(["compacted", "compactFailed"], peer.frames.indexOf(started) + 1);
    assert.equal(result.turn, active.turn);
    const broadcast = await watcher.get(["compacted", "compactFailed"], observed);
    assert.equal(result.type, mode === "good" ? "compacted" : "compactFailed");
    assert.deepEqual(result, broadcast);
    assert.equal(peer.frames.slice(from).filter(row => row.type === "compactStarted").length, 1);
    assert(Number.isSafeInteger(result.seq) && typeof result.message === "string" && result.message.trim() && !pending);
  }
  async function stop(peer: Peer) {
    assert(owned);
    closing = true;
    peer.send({ type: "shutdown" });
    assert.equal(await bound(owned.exited, "idle shutdown"), 0);
    for (const open of peers) open.close();
    owned = undefined;
    closing = false;
  }
  async function controls() {
    const observations: Record<string, string[]> = {};
    const q = "pending main marker", grouped = "second grouped prompt", digest = "short summary target";
    for (const name of ["noRoom", "threshold", "overflow", "413", "413-body", "400-body",
                        "repeat", "blank", "option", "429", "disabled", "budget",
                        "shorter", "tooLong", "cancel", "sync", "group"]) {
      const trace: string[] = observations[name] = [];
      const window = name === "noRoom" ? 8192 : 16384, max = 512;
      writeFileSync(join(state, "settings.json"), JSON.stringify({
        defaultProvider: "fixture", defaultModel: model, tools: { maxRequests: name === "budget" ? 2 : 6 },
        compaction: { enabled: name !== "disabled", reserveTokens: 1024, keepRecentTokens: name === "threshold" ? 32 : 2 },
      }), { mode: 0o600 });
      writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
        baseUrl, api: "openai-completions", models: [{ id: model, name: model, contextWindow: window, maxTokens: max }],
      } } }), { mode: 0o600 });
      const ready = await launch(), peer = new Peer(ready.socket);
      await peer.get(["snapshot"]);
      const file = join(state, "sessions", ready.id + ".jsonl"), link = join(root, "simulated-lock");
      let release: (() => void) | undefined;
      const hold = (content: string) => new Response(new ReadableStream({ start(ctrl) {
        const emit = (text: string) => ctrl.enqueue(new TextEncoder().encode(text));
        emit(event({ choices: [{ index: 0, delta: { content } }] }));
        release = () => {
          emit(event({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
          ctrl.close();
        };
      } }), { headers });
      const rejected = (status: number, message: string) =>
        new Response(message ? JSON.stringify({ error: { message } }) : "", { status });
      const ask = async (text: string) => {
        const at = peer.frames.length;
        peer.send({ type: "prompt", text });
        const end = await peer.get(["done", "error"], at);
        assert(end.type === "done" && end.saved === true, "not saved in " + name);
        return end;
      };
      exercise = (body: any) => {
        assert.equal(body.model, model);
        assert.equal(body.max_completion_tokens, max);
        const rows = body.messages.map((m: Message) => text(m.content));
        const last = rows.at(-1);
        if (rows[0].includes("You write summaries.")) {
          trace.push("summary");
          assert.equal(rows.length, 2);
          assert.equal(body.tools, undefined);
          if (name === "threshold" && trace.length === 2) {
            assert(last.includes("recent42") && !last.includes("retired42"));
            return reply("start of the retained turn", 20);
          }
          assert(last.includes("retired42"), "unexpected split summary in " + name);
          const numbered = trace.filter(x => x === "summary").length;
          if (name === "cancel") return hold("partial summary never committed");
          if (name === "sync") linkSync(file, link);
          if (name === "tooLong" || (name === "shorter" && numbered === 1)) {
            return new Response(event({ choices: [{ index: 0, delta: { content: "cut" }, finish_reason: "length" }] }) +
              event({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } }) +
              "data: [DONE]\n\n", { headers });
          }
          return reply(digest, 20);
        }
        if (last === "retired42") return reply("earlier answer ".repeat(48).trimEnd());
        if (last === "recent42") return reply("recent answer ".repeat(10).trimEnd(), name === "noRoom" ? 5000 : name === "threshold" ? 12500 : 0);
        if (last === "hold42") return hold("release42");
        assert.equal(last, name === "group" ? grouped : q);
        assert.equal(rows.filter((s: string) => s === q).length, 1);
        if (name === "group") assert.deepEqual(rows.slice(-2), [q, grouped]);
        if (rows.some((s: string) => s.includes(digest))) {
          trace.push("retry");
          assert(!rows.includes("retired42"));
          assert.equal(journal(file).checkpoints.length, 1, "visible request raced unsaved checkpoint");
          if (name === "repeat") return rejected(400, "maximum context length exceeded");
          return reply("settled42");
        }
        trace.push("reject");
        if (name === "option") return rejected(400, "unknown option");
        if (name === "blank") return rejected(400, "");
        if (name === "429") return rejected(429, "maximum context length exceeded");
        if (name === "413") return rejected(413, "");
        if (name === "413-body" || name === "400-body") {
          return rejected(name === "413-body" ? 413 : 400, "Synthetic provider refusal");
        }
        return rejected(400, "maximum context length exceeded");
      };
      for (const text of ["retired42", "recent42"]) assert.equal((await ask(text)).error, null);
      const before = journal(file);
      const at = peer.frames.length;
      let done: Frame;
      if (name === "group") {
        peer.send({ type: "prompt", text: "hold42" });
        await peer.get(["delta"], at);
        for (const text of [q, grouped]) {
          const n = peer.frames.length;
          peer.send({ type: "steer", text });
          await peer.get(["queued"], n);
        }
        assert(release);
        release();
        let offset = at;
        for (let i = 0; i < 3; i++) {
          const end = await peer.get(["done"], offset);
          assert.equal(end.error, null);
          offset = peer.frames.indexOf(end) + 1;
          done = end;
        }
      } else if (name === "cancel" || name === "sync") {
        peer.send({ type: "prompt", text: q });
        if (name === "cancel") {
          const started = await peer.get(["compacting"], at);
          assert.equal(started.turn, (await peer.get(["start"], at)).turn, "automatic summary left the user turn");
          await bound((async () => { while (!release) await Bun.sleep(5); })(), "summary hold");
          peer.send({ type: "cancel", turn: started.turn });
        } else {
          await peer.get(["warning"], at);
          await Bun.sleep(340);
          assert(!peer.frames.slice(at).some(x => ["done", "compacted"].includes(x.type)));
          assert.deepEqual(trace, ["reject", "summary"]);
          unlinkSync(link);
        }
        done = await peer.get(["done"], at);
      } else done = await ask(q);
      if (name === "noRoom") assert.match(String(done!.error), /need about .* limit is /);
      const expected = name === "noRoom" ? [] : ["option", "blank", "400-body", "429", "disabled", "budget"].includes(name) ? ["reject"]
        : name === "threshold" ? ["summary", "summary", "retry"] : name === "cancel" ? ["reject", "summary"]
        : name === "shorter" ? ["reject", "summary", "summary", "retry"]
        : name === "tooLong" ? ["reject", "summary", "summary"] : ["reject", "summary", "retry"];
      if (JSON.stringify(trace) !== JSON.stringify(expected)) {
        console.error(JSON.stringify({ name, trace, done, frames: peer.frames.slice(at).map(r => [r.type, r.message, r.error]).slice(-10) }));
      }
      assert.deepEqual(trace, expected, name);
      const after = journal(file);
      prefix(before.bytes, after.bytes);
      assert.equal(after.chat.filter(([role, text]) => role === "user" && text === q).length, 1);
      const saved = expected.includes("retry");
      assert.equal(after.checkpoints.length, Number(saved));
      if (saved) {
        const mark = after.checkpoints[0] as any;
        if (name === "threshold") {
          assert(mark.summary.startsWith(digest) && mark.summary.endsWith("start of the retained turn"));
        } else assert.equal(mark.summary, digest);
        assert.equal(mark.usage.totalTokens, name === "threshold" ? 40 : name === "shorter" ? 43 : 20);
      }
      if (name === "tooLong") {
        const costs = after.rows.filter((r: any) => r.customType === "model_usage");
        assert.equal(costs.length, 1);
        assert.equal((costs[0] as any).data.usage.totalTokens, 46);
      }
      assert.equal(done!.error === null, saved && name !== "repeat");
      if (name === "cancel") assert.equal(done!.error, "cancelled");
      await stop(peer);
      exercise = undefined;
    }
    assert(!faults.length);
    console.log(JSON.stringify(observations));
  }
  try {
    if (extra.length) return await controls();
    writeFileSync(join(state, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: model,
      compaction: { enabled: false, reserveTokens: reserve, keepRecentTokens: 64 } }), { mode: 0o600 });
    writeFileSync(join(state, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl, api: "openai-completions", models: [{ id: model, name: model, contextWindow: 32768, maxTokens: 4096 }],
    } } }), { mode: 0o600 });
    const ready = await launch();
    const first = new Peer(ready.socket), watcher = new Peer(ready.socket, true);
    await Promise.all([first.get(["snapshot"]), watcher.get(["snapshot"])]);
    for (const [index, pair] of seed.entries()) await ask(first, pair, seed.slice(0, index));
    const path = join(state, "sessions", ready.id + ".jsonl"), before = journal(path);
    assert.deepEqual(before.chat, messagesFor(seed));
    assert.equal(before.checkpoints.length, 0);
    await compact(first, watcher, "good");
    const after = journal(path), [checkpoint] = after.checkpoints;
    prefix(before.bytes, after.bytes);
    assert.equal(after.checkpoints.length, 1);
    assert.deepEqual(after.chat, before.chat);
    const leaf = before.rows.findLast(row => row.id), keptRow = before.rows.find(row => text(row.message?.content) === kept[0]);
    assert(leaf?.id && keptRow?.id && checkpoint.id && !before.rows.some(row => row.id === checkpoint.id));
    assert.equal(checkpoint.firstKeptEntryId, keptRow.id);
    let at = after.rows.indexOf(checkpoint);
    assert.equal(checkpoint.parentId, after.rows.slice(0, at).findLast(row => row.id)?.id);
    const ancestry = new Set<string>();
    for (let id = checkpoint.parentId; id;) {
      at = after.rows.slice(0, at).findLastIndex(row => row.id === id);
      assert(at >= 0 && !ancestry.has(id), "invalid checkpoint branch");
      ancestry.add(id);
      id = after.rows[at].parentId;
    }
    assert(ancestry.has(leaf.id) && ancestry.has(keptRow.id));
    assert(checkpoint.timestamp && Number.isFinite(Date.parse(checkpoint.timestamp)));
    assert(Number.isSafeInteger(checkpoint.tokensBefore) && checkpoint.tokensBefore! > 64);
    assert.equal(checkpoint.customInstructions, focus);
    assert.equal(checkpoint.fromHook, false);
    assert.equal(checkpoint.summary, summary);
    assert.deepEqual(checkpoint.details, { readFiles: [], modifiedFiles: [] });

    await ask(first, live, [kept], true);
    const closed = journal(path);
    await stop(first);
    const reopened = await launch(path);
    assert.equal(reopened.id, ready.id);
    const peer = new Peer(reopened.socket), observer = new Peer(reopened.socket, true);
    await Promise.all([peer.get(["snapshot"]), observer.get(["snapshot"])]);
    await Bun.sleep(350);
    assert.equal(faults.length, 0);
    assert.equal(turns, seed.length + 1);
    assert.equal(summaries, 1);
    prefix(closed.bytes, journal(path).bytes);
    assert.deepEqual(journal(path).chat, closed.chat);
    await ask(peer, resumed, [kept, live], true);

    let last = journal(path);
    for (const mode of ["blank", "malformed"] as const) {
      await compact(peer, observer, mode);
      const failed = journal(path);
      prefix(last.bytes, failed.bytes);
      assert.deepEqual(failed.chat, last.chat);
      assert.deepEqual(failed.checkpoints, [checkpoint], "bad summary gained a checkpoint");
      last = failed;
    }
    await ask(peer, afterFailure, [kept, live, resumed], true);
    await stop(peer);
    const end = journal(path);
    prefix(last.bytes, end.bytes);
    assert.deepEqual(end.chat, messagesFor([...seed, live, resumed, afterFailure]));
    assert.deepEqual(end.checkpoints, [checkpoint]);
    assert.equal(turns, seed.length + 3);
    assert.equal(summaries, 3);
    assert.equal(faults.length, 0);
    console.log(JSON.stringify({ turns, summaries, checkpoints: 1, failures: 2, replayed: 0, source_preserved: true }));
  } finally {
    closing = true;
    for (const peer of peers) peer.close();
    try {
      if (owned && owned.exitCode === null && !owned.signalCode) {
        owned.kill("SIGKILL");
        await bound(owned.exited, "owned session cleanup");
      }
    } finally { server.stop(true); }
  }
}
try { await main(); }
finally { rmSync(root, { recursive: true, force: true }); }
