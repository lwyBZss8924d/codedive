// Step 12. Native PTY master reads are explicit and never delegated to Bun.Terminal.
import assert from "node:assert/strict";
import { dlopen, ptr, read as memory } from "bun:ffi";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , binary, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.arch === "x64" && binary && isAbsolute(binary) && !extra.length,
  "usage: bun slow.ts /absolute/client");
const c = dlopen("libc.so.6", {
  openpty: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
  ioctl: { args: ["i32", "u64", "ptr"], returns: "i32" },
  read: { args: ["i32", "ptr", "u64"], returns: "i64" },
  write: { args: ["i32", "ptr", "u64"], returns: "i64" },
  __errno_location: { args: [], returns: "ptr" },
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
}).symbols;
const root = realpathSync(mkdtempSync("/tmp/cd-slow-")), model = "mock";
const encoder = new TextEncoder(), faults: unknown[] = [], nonblock = 0x800;
const sendRate = 20, blackoutMs = 12000, draft = "typed while output paused";
const retryable = () => [4, 11].includes(memory.i32(c.__errno_location(), 0));

function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
function proc(pid: number) {
  const raw = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!raw) return;
  const fields = raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/);
  return { state: fields[0], parent: +fields[1], session: +fields[3], tty: +fields[4], birth: fields[19], pid };
}
function image(path: string) {
  const stat = statSync(path, { bigint: true });
  return stat.dev + ":" + stat.ino;
}
const binaryImage = image(binary);
function screenOf(pid: number) {
  const owner = proc(pid);
  assert(owner && owner.session === owner.pid && owner.tty !== 0, "owned UI lacks a controlling terminal");
  const path = "/proc/" + pid + "/task/" + pid + "/children";
  const children = present(() => readFileSync(path, "utf8"))?.trim().split(/\s+/) ?? [];
  return children.filter(id => /^[1-9]\d*$/.test(id)).map(id => proc(+id)).find(row =>
    row && row.parent === pid && row.session === owner.session && row.tty === owner.tty &&
    present(() => image("/proc/" + row.pid + "/exe")) === binaryImage &&
    present(() => readFileSync("/proc/" + row.pid + "/cmdline", "utf8"))?.split("\0")[1] === "__screen");
}

async function wait<T>(label: string, check: () => T | undefined, ms = 7000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const value = check();
    if (value !== undefined) return value;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}
async function bounded<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

class Picture {
  readonly cells = Array.from({ length: 64 }, () => Array<string>(180).fill(" "));
  readonly decoder = new TextDecoder("utf-8", { fatal: true });
  rows = 58; cols = 156; row = 0; col = 0;
  suffix = ""; alt = false; sync = false; frames = 0;
  resize(rows: number, cols: number) {
    this.rows = rows; this.cols = cols;
    this.row = Math.min(this.row, rows - 1); this.col = Math.min(this.col, cols - 1);
  }
  lines() { return this.cells.slice(0, this.rows).map(row => row.slice(0, this.cols).join("").trimEnd()); }
  feed(bytes: Uint8Array) {
    const content = this.suffix + this.decoder.decode(bytes, { stream: true });
    this.suffix = "";
    for (let pos = 0; pos < content.length;) {
      const ch = content[pos++];
      if (ch === "\x1b") {
        const tail = content.slice(pos - 1), sequence = /^\x1b\[([?0-9;]*)([@-~])/.exec(tail);
        const cancel = /^\x1b(?:\[[?0-9;]*)?\x18/.exec(tail);
        if (cancel) { pos += cancel[0].length - 1; continue; }
        if (!sequence) {
          assert(/^\x1b(?:\[[?0-9;]*)?$/.test(tail), "unexpected terminal escape");
          this.suffix = tail;
          return;
        }
        pos += sequence[0].length - 1;
        const [, args, code] = sequence;
        if (code === "H" || code === "f") {
          const [r, col] = args.split(";").map(Number);
          this.row = Math.min(this.rows - 1, (r || 1) - 1);
          this.col = Math.min(this.cols - 1, (col || 1) - 1);
        } else if (code === "J" && args === "2") this.cells.forEach(row => row.fill(" "));
        else if (code === "K" && args === "2") this.cells[this.row].fill(" ");
        else if ((code === "h" || code === "l") && args.startsWith("?")) {
          const modes = args.slice(1).split(";");
          if (modes.includes("1049")) this.alt = code === "h";
          if (modes.includes("2026")) { this.sync = code === "h"; if (!this.sync) this.frames++; }
        } else assert.equal(code, "m", "unexpected ANSI operation");
      } else if (ch === "\r") this.col = 0;
      else if (ch === "\n") this.row = Math.min(this.rows - 1, this.row + 1);
      else if (ch === "\x18" || ch === "\x07") continue;
      else {
        assert(ch >= " " && ch !== "\x7f", "unexpected terminal control byte");
        if (this.col === this.cols) { this.row = Math.min(this.rows - 1, this.row + 1); this.col = 0; }
        this.cells[this.row][this.col++] = ch;
      }
    }
  }
}

class Pty {
  readonly master: number;
  readonly slave: number;
  readonly picture = new Picture();
  readonly buffer = new Uint8Array(8192);
  reads = 0;
  constructor(blocking: boolean) {
    const pair = new Int32Array(2), size = new Uint16Array([58, 156, 0, 0]);
    assert.equal(c.openpty(ptr(pair), ptr(pair, 4), null, null, ptr(size)), 0, "openpty");
    [this.master, this.slave] = pair;
    for (const fd of pair) assert.equal(c.fcntl(fd, 2, 1), 0, "PTY close-on-exec");
    assert.equal(c.fcntl(this.master, 4, c.fcntl(this.master, 3, 0) | nonblock), 0);
    if (!blocking) assert.equal(c.fcntl(this.slave, 4, c.fcntl(this.slave, 3, 0) | nonblock), 0);
  }
  resize(rows: number, cols: number) {
    const size = new Uint16Array([rows, cols, 0, 0]);
    assert.equal(c.ioctl(this.master, 0x5414n, ptr(size)), 0, "TIOCSWINSZ");
    this.picture.resize(rows, cols);
  }
  queued(fd = this.master) {
    const count = new Int32Array(1);
    assert.equal(c.ioctl(fd, 0x541bn, ptr(count)), 0, "FIONREAD");
    return count[0];
  }
  pump(limit: number) {
    this.reads++;
    const n = Number(c.read(this.master, ptr(this.buffer), BigInt(limit)));
    if (n < 0) { assert(retryable(), "PTY master read failed"); return 0; }
    if (n > 0) this.picture.feed(this.buffer.subarray(0, n));
    return n;
  }
  async send(input: string) {
    const bytes = encoder.encode(input), end = performance.now() + 2000;
    let offset = 0;
    while (offset < bytes.length) {
      const n = Number(c.write(this.master, ptr(bytes, offset), BigInt(bytes.length - offset)));
      if (n > 0) offset += n;
      else { assert((n === 0 || retryable()) && performance.now() < end, "PTY master write stalled"); await Bun.sleep(5); }
    }
  }
  close() { c.close(this.master); c.close(this.slave); }
}

function plan(label: string) {
  const trailer = Array.from({ length: 8 }, (_, i) => "Pressure " + label + " tail " + (i + 1));
  trailer.push("STEP12-FINAL-" + label.toUpperCase());
  const body = Array.from({ length: 1600 }, (_, i) => String(i).padStart(4, "0") + " " + "abcdefghijklmnop".repeat(7));
  const answer = [...body, ...trailer].join("\n"), parts = answer.match(/.{1,4000}/gs)!;
  return { prompt: "Stream pending terminal " + label, answer, parts, trailer,
    resume: Promise.withResolvers<void>(), calls: 0, emitted: 0 };
}
const plans = [plan("blocking"), plan("nonblocking")];

function journal(state: string, prompt: string, answer: string) {
  const dir = join(state, "sessions"), files = present(() => readdirSync(dir))?.filter(name => name.endsWith(".jsonl"));
  if (!files?.length) return;
  assert.equal(files.length, 1, "duplicate session journals");
  const raw = readFileSync(join(dir, files[0]), "utf8");
  if (!raw.endsWith("\n")) return;
  const [header, ...rows] = raw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  assert(header.type === "session" && header.version === 3);
  const records = rows.filter(row => row.type === "message").map(row => row.message);
  if (records.length < 2) return;
  const text = (value: unknown) => typeof value === "string" ? value :
    Array.isArray(value) ? value.map(part => part?.text ?? "").join("") : "";
  assert.deepEqual(records.map(row => [row.role, text(row.content)]), [["user", prompt], ["assistant", answer]]);
  assert(records[1].stopReason !== "error", "provider answer was recorded as failed");
  return true;
}

async function scenario(blocking: boolean, item: ReturnType<typeof plan>, port: number) {
  const label = blocking ? "blocking" : "nonblocking", state = join(root, label), socket = join(state, "door.sock");
  mkdirSync(state, { mode: 0o700 });
  const env = { HOME: state, CODEDIVE_HOME: state, TMPDIR: state, PI_OFFLINE: "1", TERM: "xterm-256color",
    PATH: "/usr/bin:/bin", LC_ALL: "C" };
  const tty = new Pty(blocking), picture = tty.picture;
  const child = Bun.spawn(["/usr/bin/setsid", "--ctty", binary, "--socket", socket, "ui", state,
    "--local", String(port), "--model", model, "--sync"], { env, cwd: state, stdin: tty.slave, stdout: tty.slave, stderr: tty.slave });
  let pidfd = -1, timer: ReturnType<typeof setInterval> | undefined, pulses = 0, flexible = true;
  let slowBytes = 0, occupied = 0, completed = false;
  const alive = () => child.exitCode === null && !child.signalCode;
  async function paced(ms: number, ready?: () => boolean) {
    const end = performance.now() + ms;
    let next = performance.now();
    for (;;) {
      if (faults.length) throw faults[0];
      assert(alive(), "owned UI exited under terminal pressure");
      const now = performance.now();
      if (now >= next) {
        const n = tty.pump(512);
        slowBytes += n;
        next = performance.now() + Math.max(2, n / sendRate);
      }
      if (ready?.()) return true;
      if (performance.now() >= end) return false;
      await Bun.sleep(Math.max(1, Math.min(10, next - performance.now())));
    }
  }
  try {
    await wait("synchronized ready prompt", () => {
      assert(alive(), "UI exited before ready");
      tty.pump(8192);
      return picture.alt && !picture.sync && picture.lines().includes("ready>") ? true : undefined;
    });
    const screen = await wait("owned private screen child", () => screenOf(child.pid));
    pidfd = c.pidfd_open(screen.pid, 0);
    assert(pidfd >= 0 && proc(screen.pid)?.birth === screen.birth, "screen identity changed");
    for (const fd of [0, 1, 2]) {
      const info = readFileSync("/proc/" + screen.pid + "/fdinfo/" + fd, "utf8");
      const word = /^flags:\s*([0-7]+)$/m.exec(info)?.[1];
      assert(word && Boolean(parseInt(word, 8) & nonblock) === !blocking, "wrong inherited slave flags");
    }
    timer = setInterval(() => {
      try {
        if (flexible) pulses % 2 ? tty.resize(58, 156) : tty.resize(60, 168);
        assert.equal(c.pidfd_send_signal(pidfd, 28, null, 0), 0, "SIGWINCH to owned screen");
        pulses++;
      } catch (error) { faults.push(error); }
    }, 100);
    await tty.send(item.prompt + "\r");
    await paced(2500);
    assert(item.calls === 1 && item.emitted >= 5 && slowBytes > 0, "no stream on the paced terminal");
    const reads = tty.reads, start = performance.now(), startPulses = pulses;
    let saved = false, typed = false, nextJournal = start;
    item.resume.resolve();
    while (performance.now() - start < blackoutMs) {
      if (faults.length) throw faults[0];
      const current = proc(screen.pid);
      assert(alive() && current?.birth === screen.birth && current.state !== "Z", "screen died with output paused");
      occupied = Math.max(occupied, tty.queued());
      const now = performance.now();
      if (!saved && now >= nextJournal) { saved = journal(state, item.prompt, item.answer) === true; nextJournal = now + 125; }
      if (!typed && now - start >= 4000) { await tty.send(draft); typed = true; }
      if (flexible && now - start >= blackoutMs - 400) { flexible = false; tty.resize(28, 96); }
      await Bun.sleep(12);
    }
    const elapsed = performance.now() - start;
    assert(tty.reads === reads && elapsed >= blackoutMs && occupied >= 4095, "blackout did not fill the unread PTY queue");
    assert(saved && typed && tty.queued(tty.slave) === 0 && pulses - startPulses >= 100,
      "work, input or resize signals stalled while output was paused");

    const final = () => {
      const lines = picture.lines(), at = lines.indexOf(item.trailer[0]), input = "ready> " + draft;
      return picture.alt && picture.frames > 1 && !picture.sync && picture.suffix === "" && at >= 0 &&
        !lines.some(line => /^(?:running|incomplete:|interrupted:|offline>)/.test(line)) &&
        item.trailer.every((line, i) => lines[at + i] === line) && lines[picture.row] === input &&
        picture.col === input.length && lines.filter(line => line === item.trailer.at(-1)).length === 1;
    };
    assert(await paced(15000, final), "final synchronized picture did not recover");
    await paced(350);
    assert(final() && journal(state, item.prompt, item.answer), "late output corrupted the recovered picture");
    clearInterval(timer);
    await tty.send("\x15\x04");
    assert.equal(await bounded(child.exited, "normal UI quit"), 0);
    assert(!child.signalCode && Boolean(c.fcntl(tty.slave, 3, 0) & nonblock) === !blocking);
    completed = true;
    return { mode: label, drained_at_20k_limit: slowBytes, blackout_ms: Math.round(elapsed), unread_peak: occupied, winch: pulses };
  } finally {
    clearInterval(timer);
    item.resume.resolve();
    try {
      if (alive()) child.kill("SIGTERM");
      try { await bounded(child.exited, "owned UI closeout", 2000); }
      catch (error) {
        if (pidfd >= 0) c.pidfd_send_signal(pidfd, 9, null, 0);
        if (alive()) child.kill("SIGKILL");
        await bounded(child.exited, "owned UI reap", 2000);
        throw error;
      }
    } finally {
      if (pidfd >= 0) c.close(pidfd);
      child.unref();
      tty.close();
      const stop = Bun.spawn([binary, "--socket", socket, "shutdown", "--force"],
        { env, cwd: state, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try { const code = await bounded(stop.exited, "door shutdown"); if (completed) assert.equal(code, 0); }
      finally { if (stop.exitCode === null && !stop.signalCode) stop.kill("SIGKILL"); await bounded(stop.exited, "shutdown reap", 2000); }
    }
  }
}

const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
let mock: ReturnType<typeof Bun.serve> | undefined, ok = false;
try {
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 25, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), last = body.messages.at(-1);
      const prompt = Array.isArray(last.content) ? last.content.map(part => part?.text ?? "").join("") : last.content;
      const item = plans.find(value => value.prompt === prompt);
      assert(item && item.calls === 0 && body.model === model && body.stream === true && last.role === "user");
      item.calls++;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (item.emitted === 20) await item.resume.promise;
          if (item.emitted === item.parts.length) {
            controller.enqueue(encoder.encode(data({ id: "fixture-slow", model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n"));
            controller.close();
          } else {
            await Bun.sleep(65);
            controller.enqueue(encoder.encode(data({ id: "fixture-slow", model, choices: [
              { index: 0, delta: { content: item.parts[item.emitted++] }, finish_reason: null },
            ] })));
          }
        },
      }), { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  const results = [await scenario(true, plans[0], mock.port), await scenario(false, plans[1], mock.port)];
  ok = true;
  console.log(JSON.stringify(results));
} finally {
  for (const item of plans) item.resume.resolve();
  try { if (mock) await bounded(Promise.resolve(mock.stop(true)), "mock closeout"); }
  finally { if (ok) rmSync(root, { recursive: true, force: true }); }
}
