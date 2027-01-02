// Linux CLI acceptance probe for row 54. No keys, live models or external fixtures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [binary, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && binary && isAbsolute(binary) && extra.length === 0,
  "usage on Linux: bun retry.ts /absolute/path/to/codedive");

const scratch = realpathSync(mkdtempSync("/tmp/codedive-retry-"));
const project = join(scratch, "project");
const marker = {
  short: "row54 retry one second", long: "row54 retry five seconds",
  bad: "row54 terminal bad request", foreground: "row54 foreground refusal",
  printRetry: "recover print", printCut: "replace incomplete print", printBudget: "limited print",
  cut: "row54 disconnected preview",
  effect: "row54 preserve committed tool", budget: "row54 outbound budget",
  race: "row54 simultaneous cancel", cancel: "row54 cancel pending retry", next: "row54 use after cancellation",
};
const answer = {
  short: "Recovered after one second.", long: "Recovered after five seconds.",
  cut: "Full replacement after the disconnect.", next: "The worker is responsive again.",
};
const discarded = "Lost preview must stay out of model history.";
const retained = "Shared visible prefix 雪\n";
const complete = retained + "The rest of the final answer.";
const effectFile = join(project, "retry-effect.txt");
const toolId = "row54-bash-once";

type Message = { role: string; content: unknown; tool_call_id?: string };
type Attempt = { received: number; wire: Uint8Array; messages: Message[]; status?: number; sent?: number };
type WorkerFrame = {
  type: string; pid?: number; id?: string; turn?: number; state?: string;
  providerDraft?: boolean; retry?: { attempt: number; delayMs: number };
  saved?: boolean; text?: string; name?: string; error?: string; attempt?: number; delayMs?: number;
};
type Room = { pid: number; activeSessionId: string; socket: string };
const seen = new Map<string, Attempt[]>();
const faults: string[] = [];
const encoder = new TextEncoder();
const releaseCut = new Map([marker.cut, marker.effect].map(prompt => [prompt, Promise.withResolvers<void>()]));
const attempts = (prompt: string) => seen.get(prompt) ?? [];

function frame(delta: object, finish: string | null = null) {
  return "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
}

function stream(text: string) {
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function success(text: string) {
  return stream(frame({ content: text }) + frame({}, "stop") + "data: [DONE]\n\n");
}

function cut(prompt: string, text: string) {
  let disconnected = false;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frame({ content: text })));
      // Deliver the original partial delta before ending the stream without [DONE].
      void releaseCut.get(prompt)!.promise.then(() => {
        if (!disconnected) controller.close();
      });
    },
    cancel() { disconnected = true; },
  }), { headers: { "content-type": "text/event-stream" } });
}

function rejected(attempt: Attempt, status: number, retryAfter: number, floorMs?: number) {
  const headers = new Headers({ "retry-after": String(retryAfter) });
  if (floorMs !== undefined) headers.set("retry-after-ms", String(floorMs));
  const response = Response.json({ error: { message: "fixture HTTP " + status } }, {
    status, headers,
  });
  attempt.status = status;
  attempt.sent = performance.now();
  return response;
}

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 25,
  async fetch(request) {
    const received = performance.now();
    try {
      assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), null, "unexpected credential");
      const wire = new Uint8Array(await request.arrayBuffer());
      const body = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(wire)) as { messages: Message[] };
      const prompt = body.messages.findLast(message => message.role === "user")?.content;
      assert(typeof prompt === "string");
      const attempt = { received, wire, messages: body.messages };
      const log = attempts(prompt);
      log.push(attempt);
      seen.set(prompt, log);
      const n = log.length;
      switch (prompt) {
        case marker.short:
          if (n === 1) return rejected(attempt, 429, 1);
          if (n === 2) return success(answer.short);
          break;
        case marker.long:
          if (n === 1) return rejected(attempt, 429, 5);
          if (n === 2) return success(answer.long);
          break;
        case marker.bad:
          if (n === 1) return rejected(attempt, 400, 1);
          break;
        case marker.cut:
          if (n === 1) return cut(prompt, discarded);
          if (n === 2) return success(answer.cut);
          break;
        case marker.effect:
          if (n === 1) {
            const call = { index: 0, id: toolId, type: "function", function: {
              name: "bash", arguments: JSON.stringify({ command: "printf '%s\\n' applied >> retry-effect.txt" }),
            } };
            return stream(frame({ tool_calls: [call] }) + frame({}, "tool_calls") + "data: [DONE]\n\n");
          }
          if (n === 2 || n === 3) {
            const last = body.messages.at(-1);
            assert(last?.role === "tool" && last.tool_call_id === toolId);
            assert.equal(readFileSync(effectFile, "utf8"), "applied\n");
            return n === 2 ? cut(prompt, retained) : success(complete);
          }
          break;
        case marker.printCut:
          if (n === 1) return stream(frame({ content: discarded }));
          if (n === 2) return success(answer.cut);
          break;
        case marker.printRetry:
          if (n === 1) return rejected(attempt, 429, 1, 1500);
          if (n === 2) return success(answer.short);
          break;
        case marker.printBudget:
        case marker.foreground:
          if (n === 1) return rejected(attempt, 429, 1);
          break;
        case marker.budget:
          if (n <= 2) {
            const call = { index: 0, id: "budget-echo-" + n, type: "function", function: {
              name: "echo", arguments: JSON.stringify({ text: "budget check " + n }),
            } };
            return stream(frame({ tool_calls: [call] }) + frame({}, "tool_calls") + "data: [DONE]\n\n");
          }
          if (n === 3) return rejected(attempt, 429, 1);
          break;
        case marker.race:
          if (n === 1) return rejected(attempt, 429, 1);
          break;
        case marker.cancel:
          if (n === 1) return rejected(attempt, 429, 5);
          break;
        case marker.next:
          if (n === 1) return success(answer.next);
          break;
      }
      throw new Error("unexpected provider attempt " + n + " for " + prompt);
    } catch (error) {
      faults.push(String(error));
      return Response.json({ error: { message: "fixture assertion failed" } }, { status: 400 });
    }
  },
});

function settings(name: string, maxRequests: number, allowShell = false) {
  const state = join(scratch, name);
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    tools: { maxRequests, allowShell }, compaction: { enabled: false },
  }), { mode: 0o600 });
  return state;
}

async function until<T>(label: string, get: () => T | undefined, ms = 15_000): Promise<T> {
  const deadline = performance.now() + ms;
  do {
    const ready = get();
    if (ready !== undefined) return ready;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error("timed out: " + label + (faults.length ? " (" + faults[0] + ")" : ""));
}

const children = new Set<Bun.Subprocess>();
function launch(state: string, args: string[]) {
  const child = Bun.spawn([binary, ...args], {
    cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { HOME: scratch, CODEDIVE_HOME: state, XDG_RUNTIME_DIR: scratch,
      PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: scratch, LC_ALL: "C.UTF-8", PI_OFFLINE: "1" },
  });
  children.add(child);
  const output = { stdout: "", stderr: "", code: null as number | null };
  const pipes = Promise.all((["stdout", "stderr"] as const).map(async key => {
    const decoder = new TextDecoder();
    for await (const bytes of child[key]) output[key] += decoder.decode(bytes, { stream: true });
    output[key] += decoder.decode();
  }));
  void child.exited.then(async code => {
    children.delete(child);
    await pipes;
    output.code = code;
  }).catch(error => { faults.push(String(error)); });
  return { child, output };
}

async function invoke(state: string, args: string[], label: string) {
  const task = launch(state, args);
  await until(label, () => task.output.code ?? undefined);
  return task.output;
}

function print(state: string, prompt: string) {
  return invoke(state, ["-p", "--no-session", "--offline", "--base-url",
    "http://127.0.0.1:" + server.port + "/v1", "--model", "mock", prompt], prompt);
}

function retryGap(prompt: string) {
  const log = attempts(prompt);
  assert.equal(log.length, 2);
  const [first, retry] = log;
  assert.equal(first.status, 429);
  assert.equal(typeof first.sent, "number");
  assert.deepEqual(retry.wire, first.wire, "429 changed the retried request body");
  return retry.received - first.sent!;
}

class Peer {
  readonly frames: WorkerFrame[] = [];
  readonly socket: ReturnType<typeof createConnection>;
  private fault = "";

  constructor(path: string) {
    this.socket = createConnection(path);
    this.socket.setEncoding("utf8");
    let pending = "";
    this.socket.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      try {
        for (const line of lines) this.frames.push(JSON.parse(line));
      } catch { this.fault = "malformed worker frame"; }
    });
    this.socket.once("error", (error: Error) => { this.fault = error.message; });
    this.socket.once("close", () => { this.fault ||= "worker connection closed"; });
  }

  send(body: object) { this.socket.write(JSON.stringify(body) + "\n"); }

  wait(type: string, after = 0, ms?: number) {
    return until(type, () => {
      const frames = this.frames.slice(after);
      assert(!faults.length, faults[0]);
      assert(!frames.some(frame => frame.type === "error"), "worker rejected the command");
      const found = frames.find(frame => frame.type === type);
      if (!found) assert(!this.fault, this.fault);
      return found;
    }, ms);
  }
}

const peers: Peer[] = [];
let manager: ReturnType<typeof launch> | undefined;
let managedState: string | undefined;
let room: Room | undefined;
let report: object | undefined;
try {
  mkdirSync(project, { mode: 0o700 });
  const foreground = settings("foreground", 3);
  writeFileSync(join(foreground, "settings.json"), JSON.stringify({ retry: { enabled: false }, tools: { maxRequests: 3 } }));
  const printFailure = await print(foreground, marker.foreground);
  assert(printFailure.code !== 0 && printFailure.stdout === "");
  assert.match(printFailure.stderr, /HTTP 429/i);
  assert.equal(attempts(marker.foreground).length, 1, "disabled foreground retry");
  const limited = await print(settings("limited", 1), marker.printBudget);
  assert(limited.code !== 0 && limited.stdout === "");
  assert.match(limited.stderr, /HTTP 429/i);
  assert.equal(attempts(marker.printBudget).length, 1, "exceeded print request budget");
  // Default backoff exceeds both header values. Shorten it so that
  // ignoring the stronger millisecond floor is observable.
  const retrying = settings("retrying", 2);
  writeFileSync(join(retrying, "settings.json"), JSON.stringify({
    tools: { maxRequests: 2 }, retry: { baseDelayMs: 100 }, compaction: { enabled: false },
  }));
  const recovered = await print(retrying, marker.printRetry);
  assert.equal(recovered.code, 0);
  assert.equal(recovered.stdout, answer.short + "\n");
  const printDelay = retryGap(marker.printRetry);
  assert(printDelay >= 1500, "foreground retry ignored the stronger Retry-After-Ms deadline");

  const replaced = await print(settings("incomplete", 2), marker.printCut);
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.equal(replaced.stdout, answer.cut + "\n");
  const printCut = attempts(marker.printCut);
  assert.equal(printCut.length, 2);
  assert.deepEqual(printCut[1].wire, printCut[0].wire, "cut print request changed during replay");

  managedState = settings("managed", 3, true);
  manager = launch(managedState, ["serve", "--local", String(server.port), "--model", "mock"]);
  const ready = await until("manager readiness", () =>
    manager!.output.stdout.includes("\n") ? JSON.parse(manager!.output.stdout.trim()) : undefined);
  assert(ready.ready && ready.pid === manager.child.pid);
  const open = await invoke(managedState, ["open", "--json"], "open managed worker");
  assert.equal(open.code, 0, open.stderr);
  room = JSON.parse(open.stdout) as Room;
  assert(Number.isInteger(room.pid) && room.pid > 1 && isAbsolute(room.socket));
  const first = new Peer(room.socket);
  peers.push(first);
  const snap = await first.wait("snapshot");
  assert(snap.pid === room.pid && snap.id === room.activeSessionId);

  async function turn(prompt: string, preview?: string) {
    const offset = first.frames.length;
    first.send({ type: "prompt", text: prompt });
    const accepted = await first.wait("accepted", offset);
    if (preview !== undefined) {
      const beforeCut = await first.wait("delta", offset);
      assert.equal(beforeCut.text, preview, "the cut must follow a visible partial delta");
      releaseCut.get(prompt)!.resolve();
    }
    const done = await first.wait("done", offset);
    assert(done.saved && done.turn === accepted.turn, "turn did not settle durably");
    const events = first.frames.slice(offset).filter(row => row.turn === done.turn);
    let text = "";
    for (const event of events) {
      if (event.type === "retry_reset") text = "";
      if (event.type === "delta") text += event.text ?? "";
    }
    return { done, events, text };
  }

  async function finalText(expected: string, turnId: number | undefined) {
    const check = new Peer(room!.socket);
    peers.push(check);
    const final = await check.wait("snapshot");
    assert(final.pid === room!.pid && final.id === room!.activeSessionId && final.turn === turnId);
    assert.equal(final.text, expected);
    check.socket.destroy();
  }

  for (const [prompt, text, minimum] of [
    [marker.short, answer.short, 1000], [marker.long, answer.long, 5000],
  ] as const) {
    const completed = await turn(prompt);
    assert(!completed.done.error, completed.done.error);
    assert.equal(completed.text, text);
    const retries = completed.events.filter(row => row.type === "retry");
    assert.equal(retries.length, 1);
    assert((retries[0].delayMs ?? 0) >= minimum);
  }
  const oneSecond = retryGap(marker.short);
  const fiveSeconds = retryGap(marker.long);
  assert(oneSecond >= 1000, "Retry-After: 1 sent another request early");
  assert(fiveSeconds >= 5000 && fiveSeconds < 8000, "Retry-After: 5 is outside [5000, 8000) ms");

  const bad = await turn(marker.bad);
  assert.match(bad.done.error ?? "", /HTTP 400/i);
  assert.equal(attempts(marker.bad).length, 1);

  const cutTurn = await turn(marker.cut, discarded);
  assert(!cutTurn.done.error, cutTurn.done.error);
  assert.equal(cutTurn.events.filter(row => row.type === "retry_reset").length, 1);
  assert.equal(cutTurn.text, answer.cut);
  assert.equal(attempts(marker.cut).length, 2);
  assert(!JSON.stringify(attempts(marker.cut)[1].messages).includes(discarded),
    "uncommitted preview entered the next provider request");
  await finalText(answer.cut, cutTurn.done.turn);

  const effectTurn = await turn(marker.effect, retained);
  assert(!effectTurn.done.error, effectTurn.done.error);
  assert.equal(effectTurn.events.filter(row => row.type === "retry_reset").length, 1);
  assert.equal(effectTurn.text, complete);
  await finalText(complete, effectTurn.done.turn);
  assert.equal(attempts(marker.effect).length, 3, "one tool request, one cut and one retry expected");
  const [, interrupted, resumed] = attempts(marker.effect);
  assert.deepEqual(resumed.wire, interrupted.wire, "retried provider round changed request body");
  assert.equal(resumed.messages.filter(message => message.role === "tool" && message.tool_call_id === toolId).length, 1);
  assert.equal(readFileSync(effectFile, "utf8"), "applied\n", "committed tool effect repeated");
  const journal = readFileSync(join(managedState, "sessions", room.activeSessionId + ".jsonl"), "utf8");
  assert(journal.endsWith("\n"));
  const rows = journal.slice(0, -1).split("\n").map(row => JSON.parse(row));
  const savedTool = rows.filter(row => row.message?.role === "toolResult");
  assert.equal(savedTool.length, 1);
  assert.equal(savedTool[0].message.toolCallId, toolId);
  const savedAnswer = rows.at(-1).message;
  assert(savedAnswer.role === "assistant" && savedAnswer.stopReason === "stop");
  assert(savedAnswer.content.filter((block: { type: string }) => block.type === "text")
    .map((block: { text: string }) => block.text).join("") === complete, "saved answer differs");

  const budget = await turn(marker.budget);
  assert.match(budget.done.error ?? "", /budget|HTTP 429/i);
  assert.equal(budget.events.filter(row => row.type === "toolResult" && row.name === "echo").length, 2);
  assert.equal(attempts(marker.budget).length, 3, "retry exceeded the physical request limit");
  assert(!budget.events.some(row => row.type === "retry"), "budget-exhausted request scheduled a retry");

  const start = first.frames.length;
  first.send({ type: "prompt", text: marker.cancel });
  const accepted = await first.wait("accepted", start);
  const throttled = await until("429 sent", () => attempts(marker.cancel)[0]?.sent);
  const waiting = await first.wait("retry", start);
  assert(waiting.turn === accepted.turn && (waiting.attempt ?? 0) > 0 && (waiting.delayMs ?? 0) >= 5000);
  assert(!first.frames.slice(start).some(row => row.type === "retry_reset"));
  const second = new Peer(room.socket);
  peers.push(second);
  const live = await second.wait("snapshot", 0, 1800);
  assert(live.pid === room.pid && live.id === room.activeSessionId && live.turn === accepted.turn);
  assert(live.state === "running" && live.providerDraft === true);
  assert(live.retry?.attempt === waiting.attempt && live.retry!.delayMs > 0 && live.retry!.delayMs <= waiting.delayMs!);
  assert(!first.frames.slice(start).some(frame => frame.type === "done"));
  const abortAt = performance.now();
  second.send({ type: "cancel", turn: accepted.turn });
  const terminal = await first.wait("done", start, 1800);
  const cancelledMs = performance.now() - abortAt;
  assert(terminal.saved && terminal.turn === accepted.turn && terminal.error === "cancelled");
  assert(performance.now() - throttled < 5000, "cancellation waited for the retry deadline");

  // Hold only this disposable worker across the deadline. The cancellation
  // frame is already on its connected socket when polling resumes.
  const raceStart = first.frames.length;
  first.send({ type: "prompt", text: marker.race });
  const race = await first.wait("retry", raceStart);
  assert(race.turn && race.delayMs && race.delayMs < 4000);
  const status = "/proc/" + room.pid + "/status";
  assert.equal(realpathSync("/proc/" + room.pid + "/exe"), realpathSync(binary));
  assert(readFileSync(status, "utf8").includes("PPid:\t" + manager.child.pid + "\n"));
  process.kill(room.pid, "SIGSTOP");
  try {
    await until("stopped retry worker", () => /^State:\s+T/m.test(readFileSync(status, "utf8")) || undefined);
    second.send({ type: "cancel", turn: race.turn });
    await Bun.sleep(race.delayMs + 100);
  } finally {
    process.kill(room.pid, "SIGCONT");
  }
  const cancelled = await first.wait("done", raceStart, 1800);
  assert(cancelled.saved && cancelled.turn === race.turn && cancelled.error === "cancelled");
  assert(!first.frames.slice(raceStart).some(row => row.type === "retry_reset"), "timer beat queued cancellation");
  assert.equal(attempts(marker.race).length, 1);

  const after = first.frames.length;
  first.send({ type: "prompt", text: marker.next });
  const next = await first.wait("done", after);
  assert(next.saved && !next.error);
  assert.equal(first.frames.slice(after).filter(frame => frame.type === "delta").map(frame => frame.text).join(""), answer.next);
  const waitPastRetry = throttled + 8000 - performance.now();
  if (waitPastRetry > 0) await Bun.sleep(waitPastRetry);
  assert.equal(attempts(marker.cancel).length, 1, "cancelled retry eventually sent a request");
  assert.equal(attempts(marker.next).length, 1);
  assert.deepEqual(faults, []);
  assert.equal(manager.child.exitCode, null, "manager exited before shutdown");

  report = {
    retryAfter1Ms: oneSecond, retryAfter5Ms: fiveSeconds, terminal400Posts: attempts(marker.bad).length,
    cutPosts: attempts(marker.cut).length, committedToolEffects: 1, effectPosts: attempts(marker.effect).length,
    budgetPosts: attempts(marker.budget).length, disabledPrintPosts: attempts(marker.foreground).length,
    printCutPosts: printCut.length, printRetryPosts: attempts(marker.printRetry).length,
    limitedPrintPosts: attempts(marker.printBudget).length, printDelay,
    cancelPosts: attempts(marker.cancel).length, simultaneousCancelPosts: attempts(marker.race).length, cancelledMs,
    sameWorkerPeerDuringWait: true, nextTurnPosts: attempts(marker.next).length,
  };
} finally {
  for (const deferred of releaseCut.values()) deferred.resolve();
  for (const peer of peers) peer.socket.destroy();
  let cleanupError: unknown;
  if (manager && managedState && manager.child.exitCode === null) {
    try {
      const stop = await invoke(managedState, ["shutdown", "--force"], "stop fixture manager");
      assert.equal(stop.code, 0, stop.stderr);
      await until("manager exit", () => manager!.output.code ?? undefined, 4500);
      assert.equal(manager.output.code, 0);
      if (room) await until("worker exit", () => existsSync("/proc/" + room!.pid) ? undefined : true, 4500);
    } catch (error) { cleanupError = error; }
  }
  const pending = [...children];
  for (const child of pending) if (child.exitCode === null) child.kill();
  await server.stop(true);
  if (pending.length) {
    const reap = await Promise.race([Promise.all(pending.map(child => child.exited)), Bun.sleep(2000)]);
    if (!reap) cleanupError ||= new Error("fixture CLI process did not exit");
  }
  rmSync(scratch, { recursive: true, force: true });
  if (cleanupError && report) throw cleanupError;
  if (cleanupError) console.error("fixture cleanup: " + cleanupError);
}
console.log(JSON.stringify(report));
