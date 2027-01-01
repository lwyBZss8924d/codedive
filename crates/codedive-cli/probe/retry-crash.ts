// Managed recovery regression. Run under disposable Linux init with --network=none.
// bun crates/codedive-cli/probe/retry-crash.ts /absolute/path/to/codedive
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [source, ...extra] = Bun.argv.slice(2);
assert(source && isAbsolute(source) && !extra.length, "usage: bun retry-crash.ts /abs/codedive");
function isolated() {
  assert(process.platform === "linux" && process.pid > 1 && process.ppid === 1 &&
    /^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) &&
    readlinkSync("/proc/self/ns/pid") === readlinkSync("/proc/1/ns/pid"), "expected disposable Linux init");
  assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "expected loopback-only networking");
}
isolated();
const libc = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
});
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/rc-")), binary = join(root, "client");
const model = "retry-crash-fixture", prompt = "Run the fixture turn.", preview = "Discard this preview.";
const answer = "Explicit retry completed.";
const baseDelayMs = 4_000;
const usage = (total: number) => ({ prompt_tokens: total - 1, completion_tokens: 1, total_tokens: total });
const event = (data: object) => "data: " + JSON.stringify(data) + "\n\n";
const part = (text: string, finish: string | null = null) => event({ model,
  choices: [{ index: 0, delta: { content: text }, finish_reason: finish }] });
const report = (total: number) => event({ choices: [], usage: usage(total) });
const stream = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

type Frame = {
  type?: string; prompt?: string; id?: string; activeSessionId?: string; socket?: string; pid?: number;
  seq?: number; turn?: number; state?: string; saved?: boolean; error?: unknown; message?: string;
  delayMs?: number; attempt?: number; retry?: unknown; providerDraft?: boolean; queued?: number;
  text?: string; interrupted?: string | null; command?: string; body?: string; shutdown?: boolean;
};
type Room = { activeSessionId: string; pid: number; socket: string };
type Identity = { pid: number; parent: number; start: string; state: string };
type Message = { role: string; content?: string | { text?: string }[]; stopReason?: string;
  usageKnown?: boolean; usage?: { totalTokens?: number } };
type JournalRow = { type: string; typed?: string; id?: string; cwd?: string; version?: number; customType?: string;
  data?: { source?: string; usageKnown?: boolean; usage?: { totalTokens?: number } }; message?: Message };
type Tokens = { reported: number; missing: number };

function missing<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
function proc(pid: number): Identity | undefined {
  const raw = missing(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(raw.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]), "invalid process birth");
  return { pid, parent: Number(fields[1]), start: fields[19], state: fields[0] };
}
function image(path: string) {
  const meta = statSync(path, { bigint: true });
  return meta.dev + ":" + meta.ino;
}
const gone = (target: Identity) => proc(target.pid)?.start !== target.start;
function imageOwner(pid: number, parent: number, expected: string) {
  const current = proc(pid), path = "/proc/" + pid;
  assert(current && current.parent === parent && !/^[ZXx]$/.test(current.state) &&
    image(path + "/exe") === expected && statSync(path).uid === process.geteuid?.(),
    "process is outside the fixture");
  return current;
}
async function bounded<T>(task: Promise<T>, label: string, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function connect(path: string, active: Set<ReturnType<typeof createConnection>>) {
  const socket = createConnection({ path }).setEncoding("utf8");
  const rows: Frame[] = [];
  let pending = "", failure: unknown, closed = false;
  active.add(socket);
  socket.once("error", fault => { failure = fault; });
  socket.once("close", () => { closed = true; active.delete(socket); });
  socket.on("data", (text: string) => {
    try {
      const lines = (pending + text).split("\n");
      pending = lines.pop()!;
      assert(pending.length <= 65536 && lines.length + rows.length <= 128, "fixture protocol limit");
      for (const line of lines) {
        assert(line.length <= 65536);
        rows.push(JSON.parse(line));
      }
    } catch (error) { failure = error; socket.destroy(); }
  });
  return {
    send: (body: object) => socket.write(JSON.stringify(body) + "\n"),
    close: () => socket.destroy(),
    mark: () => rows.length,
    read(test: (row: Frame) => boolean, after = 0) {
      if (failure) throw failure;
      const frames = rows.slice(after);
      const refusal = frames.find(row => row.type === "error" || row.type === "warning");
      assert(!refusal, refusal?.message ?? "fixture request refused");
      const match = frames.find(test);
      if (!match && closed) throw new Error("fixture socket closed before the expected frame");
      return match;
    },
  };
}
type Peer = ReturnType<typeof connect>;

function ledger(path: string, active: Room, cwd: string) {
  const bytes = readFileSync(path);
  assert(bytes.length <= 65536 && bytes.at(-1) === 10, "incomplete fixture journal");
  const [header, ...rows] = bytes.toString("utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line) as JournalRow);
  assert(header.type === "session" && header.version === 3 && header.id === active.activeSessionId && header.cwd === cwd);
  const receipts = rows.filter(row => row.customType === "model_usage" && row.data?.source === "retry_attempt");
  assert.deepEqual(receipts.map(row => [row.data?.usageKnown, row.data?.usage?.totalTokens]), [[true, 11]],
    "one settled 11-token retry receipt must survive");
  const messages = rows.flatMap(row => row.message ? [row.message] : []);
  assert(!bytes.includes(preview), "discarded provider text entered the journal");
  return { bytes, messages, typed: rows.filter(row => row.message?.role === "user").map(row => row.typed) };
}

type Plan = { name: string; inFlight: boolean; explicit: boolean };
async function scenario(plan: Plan) {
  const base = join(root, plan.name[0]), cwd = join(base, "work"), state = join(base, "state"), home = join(base, "home");
  const door = join(state, "door.sock"), sockets = new Set<ReturnType<typeof createConnection>>();
  const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: base, XDG_RUNTIME_DIR: base,
    PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C" };
  const requests: Buffer[] = [], workers: Identity[] = [], reopened: Tokens[] = [];
  const held = Promise.withResolvers<Response>();
  const typed = plan.explicit ? "/run fixture" : prompt;
  const template = join(state, "prompts", "run.md");
  const imageId = image(binary);
  let allowExplicit = false, posts = 0, problem: unknown;
  let server: ReturnType<typeof Bun.serve> | undefined, child: Bun.Subprocess | undefined, manager: Identity | undefined;
  let failure: unknown, cleanup: unknown;
  const preRetryPosts = plan.inFlight ? 2 : 1;

  async function wait<T>(label: string, read: () => T | undefined, ms = 9000, ignoreFailure = false): Promise<T> {
    const end = performance.now() + ms;
    for (;;) {
      if (!ignoreFailure && problem) throw problem;
      const result = read();
      if (result !== undefined) return result;
      assert(performance.now() < end, label + " timed out after " + posts + " POSTs");
      await Bun.sleep(12);
    }
  }
  const receive = (peer: Peer, label: string, select: (row: Frame) => boolean, after = 0) =>
    wait(label, () => peer.read(select, after));
  const room = (frame: Frame): Room => {
    assert(typeof frame.activeSessionId === "string" && /^[a-z0-9-]{5,96}$/.test(frame.activeSessionId) &&
      Number.isSafeInteger(frame.pid) && frame.pid! > 1 && typeof frame.socket === "string" &&
      /^chat-[0-9a-f]{64}\.sock$/.test(frame.socket.slice(state.length + 1)) &&
      frame.socket.startsWith(state + "/") && lstatSync(frame.socket).isSocket(), "expected owned room " + JSON.stringify([frame.activeSessionId, frame.pid, frame.socket, state]));
    return { activeSessionId: frame.activeSessionId, pid: frame.pid!, socket: frame.socket };
  };
  function verifyManager(owner: Identity) {
    const now = imageOwner(owner.pid, process.pid, imageId);
    assert.equal(now.start, owner.start, "manager birth changed");
    assert.deepEqual(readFileSync("/proc/" + owner.pid + "/cmdline", "utf8").split("\0").slice(1, 5),
      ["--socket", door, "serve", state]);
  }
  function worker(target: Room, owner: Identity, log: string, recovering: boolean) {
    verifyManager(owner);
    const current = imageOwner(target.pid, owner.pid, imageId), dir = "/proc/" + target.pid;
    assert.equal(readlinkSync(dir + "/cwd"), cwd);
    const args = readFileSync(dir + "/cmdline", "utf8").split("\0"), managed = args.indexOf("--managed-by");
    assert(args[1] === "worker" && managed > 1 && args[managed + 1] === door && args[managed + 2] === "");
    if (recovering) {
      const key = [image(cwd), image(log), target.activeSessionId].join(":");
      assert.deepEqual(args.slice(2, 4), ["--reopen-bind", key]);
      assert(args.includes("--resume") && args[args.indexOf("--resume") + 1] === log, "wrong recovery file");
    } else assert(!args.includes("--reopen-bind"));
    assert.equal(proc(target.pid)?.start, current.start, "worker birth changed");
    return current;
  }
  function killWorker(target: Room, known: Identity, owner: Identity, log: string, recovering: boolean) {
    isolated();
    assert.equal(worker(target, owner, log, recovering).start, known.start);
    const fd = libc.symbols.pidfd_open(known.pid, 0);
    assert(fd >= 0, "could not open owned worker pidfd");
    try {
      assert.equal(worker(target, owner, log, recovering).start, known.start);
      assert.equal(libc.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "could not kill fixture worker");
    } finally { libc.symbols.close(fd); }
  }
  async function context(peer: Peer, target: Room): Promise<Tokens> {
    const mark = peer.mark();
    peer.send({ type: "info", command: "context", argument: "" });
    const packet = await receive(peer, "context", row => row.type === "info" && row.command === "context", mark);
    assert(packet.body?.startsWith("Current session  " + target.activeSessionId + "\n"));
    const counts = /^Total tokens  (?:(\d+) reported, (\d+) missing|(\d+))$/m.exec(packet.body);
    assert(counts, "unrecognized total-token report");
    return { reported: Number(counts[1] ?? counts[3]), missing: Number(counts[2] ?? 0) };
  }

  try {
    for (const path of [base, cwd, state, home]) mkdirSync(path, { mode: 0o700 });
    if (plan.explicit) {
      mkdirSync(join(state, "prompts"), { mode: 0o700 });
      writeFileSync(template, "Run the $1 turn.");
    }
    writeFileSync(join(state, "settings.json"), JSON.stringify({
      retry: { maxRetries: 1, baseDelayMs }, tools: { maxRequests: 2 }, compaction: { enabled: false },
    }), { flag: "wx", mode: 0o600 });
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, maxRequestBodySize: 128 * 1024,
      async fetch(request) {
        const ordinal = ++posts;
        try {
          assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
            !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
          const wire = Buffer.from(await request.arrayBuffer());
          const body = JSON.parse(wire.toString("utf8")) as { model: string; stream: boolean; messages: Message[] };
          requests.push(wire);
          assert(body.model === model && body.stream && !wire.includes(preview));
          const users = body.messages.filter(row => row.role === "user").map(row => row.content);
          if (ordinal === 1) {
            assert.deepEqual(users, [prompt]);
            return stream(part(preview) + report(2) + report(11));
          }
          if (ordinal === 2 && plan.inFlight) {
            assert.deepEqual(users, [prompt]);
            assert(requests[0].equals(wire), "the second physical send should replay only the original POST");
            return held.promise;
          }
          assert(ordinal === 2 && plan.explicit && allowExplicit, "an automatic POST escaped recovery");
          assert.deepEqual(users, [prompt, prompt]);
          assert(!requests[0].equals(wire), "explicit retry must be a fresh turn");
          return stream(part(answer, "stop") + report(7) + "data: [DONE]\n\n");
        } catch (error) {
          problem ??= error;
          return new Response("fixture rejected", { status: 400 });
        }
      },
    });
    child = Bun.spawn([binary, "--socket", door, "serve", state, "--local", String(server.port), "--model", model],
      { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    await wait("Door listener", () => missing(() => lstatSync(door))?.isSocket() ? true : undefined);
    manager = imageOwner(child.pid, process.pid, imageId);
    verifyManager(manager);
    const observer = connect(door, sockets);
    observer.send({ op: "attach", cwd });
    const original = room(await receive(observer, "initial managed worker", row => typeof row.activeSessionId === "string"));
    const log = join(state, "sessions", original.activeSessionId + ".jsonl");
    const actual = worker(original, manager, log, false);
    workers.push(actual);
    const first = connect(original.socket, sockets);
    await receive(first, "ready worker", row => row.type === "snapshot" && row.pid === actual.pid && row.state === "idle");
    first.send({ type: "prompt", text: typed });
    const accepted = await receive(first, "initial prompt acceptance", row => row.type === "accepted" && row.seq === undefined);
    assert(Number.isSafeInteger(accepted.turn));
    const retry = await receive(first, "committed retry and backoff", row => row.type === "retry" && row.turn === accepted.turn);
    assert(retry.attempt === 1 && retry.delayMs! >= 3000 && retry.delayMs! <= 6000 && posts === 1);
    const before = ledger(log, original, cwd);
    if (plan.explicit) {
      assert.deepEqual(before.typed, [typed]);
      // Reopening reads the new catalog. An explicit retry must use the original expansion.
      writeFileSync(template, "Updated template for $1.");
    }
    assert.deepEqual(before.messages.map(message => [message.role, message.content]), [["user", prompt]]);
    if (plan.inFlight) {
      await wait("second POST held without a report", () => requests.length === 2 ? true : undefined);
      assert.equal(posts, 2);
      assert(ledger(log, original, cwd).bytes.subarray(0, before.bytes.length).equals(before.bytes));
    } else {
      assert.equal(posts, 1, "retry had already left the worker");
    }

    async function reopen(previous: Room, old: Identity, recovering: boolean) {
      const mark = observer.mark();
      killWorker(previous, old, manager!, log, recovering);
      const fresh = room(await receive(observer, "managed --reopen-bind worker",
        row => typeof row.activeSessionId === "string" && row.pid !== old.pid, mark));
      assert(fresh.activeSessionId === original.activeSessionId && fresh.socket === original.socket);
      const identity = worker(fresh, manager!, log, true);
      workers.push(identity);
      await wait("old worker reaped", () => gone(old) ? true : undefined);
      const peer = connect(fresh.socket, sockets);
      const snap = await receive(peer, "recovered worker snapshot", row => row.type === "snapshot");
      assert(snap.id === fresh.activeSessionId && snap.pid === fresh.pid && snap.state === "idle" &&
        snap.queued === 0 && snap.retry === null && snap.providerDraft === false, "recovery armed automatic work");
      return { fresh, identity, peer, snap };
    }

    const firstReopen = await reopen(original, actual, false);
    first.close();
    held.resolve(new Response(null, { status: 503 }));
    assert.equal(posts, preRetryPosts, "initial crash caused a new POST");
    reopened.push(await context(firstReopen.peer, firstReopen.fresh));
    const repaired = ledger(log, original, cwd);
    assert(repaired.bytes.subarray(0, before.bytes.length).equals(before.bytes), "recovery rewrote the committed receipt");
    assert.deepEqual(repaired.messages.filter(row => row.role === "user").map(row => row.content), [prompt]);

    if (plan.explicit) {
      // The interruption token belongs to the first recovery process.
      const id = firstReopen.snap.interrupted;
      assert(typeof id === "string" && id.length > 0, "missing explicit recovery token");
      allowExplicit = true;
      const mark = firstReopen.peer.mark();
      firstReopen.peer.send({ type: "retry", id });
      const ticket = await receive(firstReopen.peer, "explicit retry accepted", row => row.type === "accepted" && row.seq === undefined, mark);
      const done = await receive(firstReopen.peer, "explicit retry done", row => row.type === "done" && row.turn === ticket.turn, mark);
      assert(done.saved && done.error === null && posts === 2);
      reopened.push(await context(firstReopen.peer, firstReopen.fresh));
      const start = await receive(firstReopen.peer, "retry display", row => row.type === "start" && row.turn === ticket.turn, mark);
      assert.equal(start.prompt, typed);
      const { messages, typed: labels } = ledger(log, original, cwd);
      assert.deepEqual(labels, [typed, typed]);
      assert.deepEqual(messages.filter(row => row.role === "user").map(row => row.content), [prompt, prompt]);
      const saved = messages.at(-1);
      assert(saved?.role === "assistant" && saved.stopReason === "stop" && saved.usageKnown === true &&
        saved.usage?.totalTokens === 7 && Array.isArray(saved.content) &&
        saved.content.map(block => block.text).join("") === answer, "explicit retry result was not saved");
    }

    const secondReopen = await reopen(firstReopen.fresh, firstReopen.identity, true);
    firstReopen.peer.close();
    reopened.push(await context(secondReopen.peer, secondReopen.fresh));
    const beforeQuiet = ledger(log, original, cwd).bytes;
    assert(beforeQuiet.subarray(0, repaired.bytes.length).equals(repaired.bytes));

    // Observe a full retry interval after opening the last worker.
    const quietUntil = performance.now() + retry.delayMs! + 200;
    await wait("no automatic POST through the retry interval", () => {
      assert.equal(posts, plan.explicit ? 2 : preRetryPosts, "unexpected POST after restart");
      return performance.now() >= quietUntil ? true : undefined;
    });
    assert(ledger(log, original, cwd).bytes.equals(beforeQuiet), "passive observation appended a journal row");
    assert.deepEqual(reopened, plan.explicit
      ? [{ reported: 11, missing: 0 }, { reported: 18, missing: 0 }, { reported: 18, missing: 0 }]
      : [{ reported: 11, missing: Number(plan.inFlight) }, { reported: 11, missing: Number(plan.inFlight) }],
    "recovered token totals");
  } catch (error) { failure = error; }
  finally {
    held.resolve(new Response(null, { status: 503 }));
    try {
      if (child && child.exitCode === null && !child.signalCode) {
        const shutdown = connect(door, sockets);
        shutdown.send({ op: "shutdown", cwd });
        await wait("private Door shutdown", () => shutdown.read(row => row.shutdown === true), 2500, true);
        assert.equal(await bounded(child.exited, "Door exit", 3000), 0);
        await wait("fixture workers reaped", () => workers.every(gone) ? true : undefined, 3000, true);
      }
    } catch (error) {
      cleanup = error;
      if (child?.exitCode === null && !child.signalCode) {
        child.kill("SIGKILL");
        await bounded(child.exited, "Door forced cleanup", 2000).catch(() => {});
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      server?.stop(true);
    }
  }
  return { name: plan.name, passed: !failure && !cleanup, posts, reopened,
    ...(failure ? { failure: String(failure) } : {}), ...(cleanup ? { cleanup: String(cleanup) } : {}) };
}

try {
  copyFileSync(realpathSync(source), binary, constants.COPYFILE_EXCL);
  chmodSync(binary, 0o700);
  const plans = [
    { name: "waiting", inFlight: false, explicit: false },
    { name: "in-flight", inFlight: true, explicit: false },
    { name: "explicit-retry", inFlight: false, explicit: true },
  ];
  const results = await Promise.allSettled(plans.map(scenario));
  const cases = results.map((result, index) => result.status === "fulfilled" ? result.value :
    { name: plans[index].name, passed: false, failure: String(result.reason) });
  console.log(JSON.stringify({ cases }, null, 2));
  if (cases.some(trial => !trial.passed)) process.exitCode = 1;
} finally {
  libc.close();
  rmSync(root, { recursive: true, force: true });
}
