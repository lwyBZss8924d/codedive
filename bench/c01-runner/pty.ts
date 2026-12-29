import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { env } from "node:process";
import { join } from "node:path";
import { dlopen } from "bun:ffi";
import protocol from "../c01-scorer/protocol.json";
import type { scenarios } from "../c01-scorer/score";

export type Scenario = (typeof scenarios)[number];
export type Client = {
  command: string[];
  daemon_args?: string[];
  client_args?: Partial<Record<Scenario, string[]>>;
  paint?: string;
  ready?: string;
  prompt?: string;
  roster?: string;
  clear?: string;
  path?: string;
  jobCommand?: string;
  jobProcess?: string;
};

const [cols, rows] = protocol.reference.pty;
const now = () => Bun.nanoseconds();
class TrialError extends Error {}

function signal(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

type Task = {
  pid: number; parent: number; group: number; birth: string; name: string; cpu: number; rss: number;
};

const mac = process.platform === "darwin" ? dlopen("libSystem.B.dylib", {
  proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
  proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
  proc_pidfdinfo: { args: ["i32", "i32", "i32", "ptr", "i32"], returns: "i32" },
  mach_timebase_info: { args: ["ptr"], returns: "i32" },
}).symbols : undefined;
const scale = new Uint32Array(2);
if (mac && (mac.mach_timebase_info(scale) || !scale[1])) throw new TrialError("missing CPU timebase");
const task = Buffer.alloc(232); // Darwin PROC_PIDTASKALLINFO: proc_bsdinfo followed by proc_taskinfo.
const ids = new Uint32Array(16384);

function taskInfo(pid: number): Task | undefined {
  if (pid <= 1 || pid === process.pid) return;
  if (mac) {
    const bytes = mac.proc_pidinfo(pid, 2, 0, task, task.length);
    if (!bytes || task.readUInt32LE(4) === 5) return; // SZOMB
    if (bytes !== task.length || task.readUInt32LE(12) !== pid) throw new TrialError("invalid task identity");
    const ticks = task.readBigUInt64LE(152) + task.readBigUInt64LE(160);
    return { pid, parent: task.readUInt32LE(16), group: task.readUInt32LE(100),
      birth: task.readBigUInt64LE(120) + "." + task.readBigUInt64LE(128),
      name: task.toString("utf8", 48, 64).split("\0")[0], rss: Number(task.readBigUInt64LE(144)),
      cpu: Math.round(Number(ticks) * scale[0] / scale[1]) };
  }
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const end = stat.lastIndexOf(")");
    const f = stat.slice(end + 2).split(" ");
    if (f[0] === "Z" || f[0] === "X") return;
    return { pid, name: stat.slice(stat.indexOf("(") + 1, end), parent: +f[1], group: +f[2], birth: f[19],
      rss: +f[21] * 4096, cpu: (+f[11] + +f[12] + +f[13] + +f[14]) * 10_000_000 };
  } catch (error) {
    // The entry can disappear between listing, opening and reading its stat file.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ESRCH") throw error;
  }
}

function macPids(selector: number, pid: number) {
  const bytes = mac!.proc_listpids(selector, pid, ids, ids.byteLength);
  if (bytes < 0 || bytes >= ids.byteLength) throw new TrialError("incomplete process list");
  return ids.slice(0, bytes / 4);
}

function inTrial(pid: number, root: string) {
  let cwd;
  if (mac) {
    const paths = Buffer.alloc(2352); // PROC_PIDVNODEPATHINFO, pvi_cdir.vip_path
    if (mac.proc_pidinfo(pid, 9, 0, paths, paths.length) !== paths.length) return false;
    cwd = paths.toString("utf8", 152, 1176).split("\0")[0];
  } else {
    try { cwd = readlinkSync("/proc/" + pid + "/cwd"); } catch { return false; }
  }
  return cwd === root || cwd.startsWith(root + "/");
}

// Check the existing attachment without connecting a second client to the measured daemon.
function connectedDaemon(socket: string, client: number, workers: Task[]) {
  if (mac) {
    const fds = new Int32Array(8192);
    const info = Buffer.alloc(792); // PROC_PIDFDSOCKETINFO, socket_fdinfo
    const peers = new Set<bigint>();
    for (const pid of [client, ...workers.map(p => p.pid)]) {
      const bytes = mac.proc_pidinfo(pid, 1, 0, fds, fds.byteLength);
      for (let i = 0; i < bytes / 4; i += 2) {
        if (fds[i + 1] !== 2 || mac.proc_pidfdinfo(pid, fds[i], 3, info, info.length) !== info.length) continue;
        if (info.readInt32LE(184) !== 1 || !(info.readUInt16LE(192) & 2)) continue;
        if (pid === client) {
          if (info.toString("utf8", 537, 641).split("\0")[0] === socket) peers.add(info.readBigUInt64LE(264));
        } else if (peers.has(info.readBigUInt64LE(160))) return pid;
      }
    }
    return;
  }
  const connected = new Map<string, string>();
  for (const line of readFileSync("/proc/net/unix", "utf8").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[4] === "0001" && fields[5] === "03") connected.set("socket:[" + fields[6] + "]", fields.slice(7).join(" "));
  }
  const attached = (pid: number, path: string) => {
    const dir = "/proc/" + pid + "/fd";
    try {
      return readdirSync(dir).some(fd => {
        try { return connected.get(readlinkSync(join(dir, fd))) === path; } catch { return false; }
      });
    } catch { return false; }
  };
  if (attached(client, "")) return workers.find(p => attached(p.pid, socket))?.pid;
}

class Processes {
  children: Bun.Subprocess[] = [];
  private owned = new Map<number, Task>();
  private groups = new Set<number>();
  private peak = 0;
  private samples = 0;
  private incomplete = false;
  constructor(private root: string) {}

  sample(findOrphans = false): Task[] {
    const live = new Map<number, Task>();
    const roots = new Set(this.children.map(p => p.pid));
    const adopt = (p?: Task) => {
      if (!p) return;
      live.set(p.pid, p);
      this.owned.set(p.pid, p);
      if (p.pid === p.group) this.groups.add(p.group);
    };
    for (const child of this.children) {
      this.groups.add(child.pid);
      if (child.exitCode === null && !child.signalCode) adopt(taskInfo(child.pid));
    }
    for (const old of this.owned.values()) {
      if (live.has(old.pid)) continue;
      const p = taskInfo(old.pid);
      if (p?.birth === old.birth) adopt(p);
      else if (p) this.groups.delete(p.pid);
    }
    if (mac) {
      for (const group of this.groups) {
        for (const pid of macPids(2, group)) if (!live.has(pid)) adopt(taskInfo(pid));
      }
      if (findOrphans) {
        for (const pid of macPids(6, 1)) if (inTrial(pid, this.root)) adopt(taskInfo(pid));
      }
      for (const p of live.values()) {
        for (const pid of macPids(6, p.pid)) if (!live.has(pid)) adopt(taskInfo(pid));
      }
    } else {
      const table = [];
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name) || live.has(+name)) continue;
        const p = taskInfo(+name);
        if (!p) continue;
        if (this.groups.has(p.group) || (findOrphans && inTrial(p.pid, this.root))) adopt(p);
        else table.push(p);
      }
      let size;
      do {
        size = live.size;
        for (const p of table) if (live.has(p.parent) || this.groups.has(p.group)) adopt(p);
      } while (size !== live.size);
    }
    const tasks = [...live.values()];
    this.peak = Math.max(this.peak, tasks.reduce((sum, p) => sum + p.rss, 0));
    if (tasks.length) this.samples++;
    return tasks.filter(p => !roots.has(p.pid));
  }

  observe() {
    try { this.sample(); } catch { this.incomplete = true; }
  }

  async stop(failed: boolean) {
    let live: Task[];
    try { live = this.sample(failed); }
    catch {
      this.incomplete = true;
      live = [...this.owned.values()];
    }
    const count = live.length;
    const end = now() + 1e9;
    for (const child of this.children) {
      if (child.exitCode === null && !child.signalCode) signal(child.pid);
      child.terminal?.close();
    }
    const killWorkers = () => {
      for (const p of live) if (taskInfo(p.pid)?.birth === p.birth) signal(p.pid);
    };
    killWorkers();
    await Promise.all(this.children.map(p => p.exited));
    while ((live = this.sample(failed)).length) {
      if (now() > end) throw new TrialError("process cleanup failed");
      killWorkers();
      await Bun.sleep(2);
    }
    let cpu = 0;
    for (const child of this.children) {
      this.owned.delete(child.pid);
      const usage = child.resourceUsage();
      if (!usage) throw new TrialError("missing resource usage");
      cpu += Number(usage.cpuTime.total) * 1000;
      this.peak = Math.max(this.peak, usage.maxRSS * (process.platform === "linux" ? 1024 : 1));
    }
    for (const worker of this.owned.values()) cpu += worker.cpu;
    if (this.incomplete || !Number.isSafeInteger(cpu) || cpu < 0 || !Number.isSafeInteger(this.peak) || this.peak <= 0)
      throw new TrialError("invalid resource usage");
    return { cpu_ns: cpu, peak_rss_bytes: this.peak, tree_samples: this.samples, live_descendants: count,
      tracked_descendants: this.owned.size, surviving_processes: 0 };
  }
}

class Grid {
  lines = Array<string[] | undefined>(rows).fill(undefined);
  x = 0;
  y = 0;
  wrap = false;

  move(x: number, y: number) {
    this.x = Math.min(cols - 1, Math.max(0, x));
    this.y = Math.min(rows - 1, Math.max(0, y));
    this.wrap = false;
  }

  private down() {
    if (this.y === rows - 1) {
      this.lines.shift();
      this.lines.push(undefined);
    } else this.y++;
    this.wrap = false;
  }

  private clear(from: number, to: number) {
    const line = this.lines[this.y];
    if (!line) return;
    // A wide glyph owns both its leading cell and its empty continuation.
    line.fill(" ", line[from] === "" ? from - 1 : from, line[to] === "" ? to + 1 : to);
  }

  erase(display: boolean, mode: number) {
    if (mode > 2) return; // ED 3 erases scrollback, which is outside the visible grid.
    if (mode === 2) this.lines[this.y] = undefined;
    else this.clear(mode === 0 ? this.x : 0, mode === 1 ? this.x + 1 : cols);
    if (display) {
      if (mode !== 0) this.lines.fill(undefined, 0, this.y);
      if (mode !== 1) this.lines.fill(undefined, this.y + 1);
    }
  }

  edit(op: string, count: number) {
    this.wrap = false;
    if (op === "L" || op === "M") {
      const n = Math.min(count, rows - this.y);
      this.lines.splice(op === "L" ? rows - n : this.y, n);
      this.lines.splice(op === "L" ? this.y : rows - n, 0, ...Array(n).fill(undefined));
      return;
    }
    const n = Math.min(count, cols - this.x);
    const line = this.lines[this.y];
    if (!line) return;
    if (op === "X") return this.clear(this.x, this.x + n);
    if (line[this.x] === "") this.clear(this.x, this.x + 1);
    if (op === "@") {
      if (line[cols - n] === "") this.clear(cols - n, cols);
      line.copyWithin(this.x + n, this.x);
      line.fill(" ", this.x, this.x + n);
    } else {
      this.clear(this.x, this.x + n);
      line.copyWithin(this.x, this.x + n);
      line.fill(" ", cols - n);
    }
  }

  put(ch: string, autowrap: boolean) {
    if (ch === "\r") return this.move(0, this.y);
    if (ch === "\n") return this.down();
    if (ch === "\b") return this.move(this.x - 1, this.y);
    if (ch === "\t") return this.move(this.x + 8 - this.x % 8, this.y);
    if (ch < " " || ch === "\x7f") return;

    let width = 1;
    if (ch > "\x7f") {
      width = Bun.stringWidth(ch);
      const line = this.lines[this.y];
      let prev = this.wrap ? this.x : this.x - 1;
      if (line?.[prev] === "") prev--;
      if (line && prev >= 0 && (!width || line[prev].endsWith("\u200d") || /\p{Emoji_Modifier}/u.test(ch))) {
        const combined = line[prev] + ch;
        const cells = Bun.stringWidth(combined);
        if (cells <= 2) {
          ch = combined;
          width = cells;
          this.move(prev, this.y);
        }
      }
      if (!width) return;
    }
    if (this.wrap || this.x + width > cols) {
      if (!autowrap) return;
      this.x = 0;
      this.down();
    }
    this.clear(this.x, this.x + width);
    const line = this.lines[this.y] ??= Array<string>(cols).fill(" ");
    line[this.x] = ch;
    if (width === 2) line[this.x + 1] = "";
    this.wrap = autowrap && this.x + width === cols;
    this.x = Math.min(this.x + width, cols - 1);
  }
}

// One decoder and grid per PTY. Neither a read nor a synchronized paint resets the screen.
export class TerminalScreen {
  private decoder = new TextDecoder();
  private grid = new Grid();
  private main?: Grid;
  private state: "text" | "escape" | "csi" | "osc" | "oscEscape" = "text";
  private params = "";
  private sync = false;
  private autowrap = true;
  private dirty = false;
  private skip = false;
  private answered = false;
  private pending = 0;
  private idle?: ReturnType<typeof setTimeout>;

  constructor(private emit: (frame: string) => void) {}

  text() {
    return this.grid.lines.map(line => line?.join("").trim()).join("\n");
  }

  input() {
    clearTimeout(this.idle);
    this.dirty = false;
    // A paint already in progress belongs to the previous action.
    this.skip = this.sync || this.state === "csi" || this.state === "escape";
  }

  flush() {
    clearTimeout(this.idle);
    if (this.sync || this.state !== "text") return;
    if (this.dirty && !this.skip) this.emit(this.text());
    this.dirty = this.skip = false;
    this.pending = 0;
  }

  write(chunk: Uint8Array, reply?: (answer: string) => void) {
    clearTimeout(this.idle);
    for (const ch of this.decoder.decode(chunk, { stream: true })) {
      if (++this.pending > 2 ** 20) throw new TrialError("oversize PTY frame");
      if (this.state === "osc" || this.state === "oscEscape") {
        if (ch === "\x07" || (this.state === "oscEscape" && ch === "\\")) this.state = "text";
        else this.state = ch === "\x1b" ? "oscEscape" : "osc";
      } else if (ch === "\x1b") {
        if (!this.sync) this.skip = false;
        this.state = "escape";
      } else if (this.state === "escape") {
        this.state = ch === "[" ? "csi" : ch === "]" ? "osc" : "text";
        this.params = "";
      } else if (this.state === "csi") {
        if (ch >= "@" && ch <= "~") {
          this.state = "text";
          this.csi(ch, reply);
          if (!this.sync) this.skip = false;
        } else if (this.params.length < 256) this.params += ch;
        else throw new TrialError("oversize CSI");
      } else {
        this.grid.put(ch, this.autowrap);
        if (ch >= " " || ch === "\n") this.dirty = true;
      }
    }
    if (!this.sync && this.state === "text" && this.dirty) this.idle = setTimeout(() => this.flush(), 2);
  }

  private csi(final: string, reply?: (answer: string) => void) {
    if (this.params === "?" && final === "u" && !this.answered) {
      this.answered = true;
      reply?.("\x1b[?7u\x1b[?62;c");
    }
    if (this.params.startsWith("?") && (final === "h" || final === "l")) {
      const on = final === "h";
      for (const mode of this.params.slice(1).split(";")) {
        if (mode === "2026" && on !== this.sync) {
          this.sync = on;
          if (!on) this.flush();
        } else if (mode === "1049" && on !== !!this.main) {
          if (on) {
            this.main = this.grid;
            this.grid = new Grid();
          } else {
            this.grid = this.main!;
            this.main = undefined;
          }
          this.dirty = true;
        } else if (mode === "7") {
          this.autowrap = on;
          this.grid.wrap = false;
        }
      }
      return;
    }
    if (!/^[\d;]*$/.test(this.params) || final === "m") return;
    const [a, b] = this.params.split(";").map(Number);
    const n = a || 1;
    const g = this.grid;
    switch (final) {
      case "H": case "f": g.move((b || 1) - 1, n - 1); break;
      case "G": g.move(n - 1, g.y); break;
      case "d": g.move(g.x, n - 1); break;
      case "A": g.move(g.x, g.y - n); break;
      case "B": g.move(g.x, g.y + n); break;
      case "C": g.move(g.x + n, g.y); break;
      case "D": g.move(g.x - n, g.y); break;
      case "E": g.move(0, g.y + n); break;
      case "F": g.move(0, g.y - n); break;
      case "X": case "@": case "P": case "L": case "M":
        g.edit(final, n);
        this.dirty = true;
        break;
      case "S": case "T": case "b": case "r":
        throw new TrialError("unsupported screen mutation");
      case "J": case "K":
        g.erase(final === "J", a);
        if (a <= 2) this.dirty = true;
        break;
    }
  }
}

class Screen {
  private frames: string[] = [];
  private wake?: () => void;
  private failure?: Error;
  private terminal = new TerminalScreen(frame => {
    if (this.frames.length >= 512) this.failure = new TrialError("too many PTY frames");
    else this.frames.push(frame);
    this.wake?.();
  });
  readonly child: Bun.Subprocess;

  constructor(command: string[], cwd: string, env: Record<string, string>, private abort: AbortSignal) {
    // A fresh explicit PTY avoids Bun's expensive inline terminal setup under load.
    const terminal = new Bun.Terminal({
      cols, rows,
      data: (term, chunk) => {
        if (abort.aborted || this.failure) return;
        try {
          this.terminal.write(chunk, answer => term.write(answer));
        } catch (error) {
          this.failure = error instanceof TrialError ? error : new TrialError("invalid PTY output");
          this.wake?.();
        }
      },
    });
    try {
      this.child = Bun.spawn(command, { cwd, env, detached: true, terminal });
    } catch (error) {
      terminal.close();
      throw error;
    }
    this.child.exited.then(() => {
      this.terminal.flush();
      this.wake?.();
    });
    abort.addEventListener("abort", () => {
      this.terminal.input();
      this.wake?.();
    }, { once: true });
  }

  text() {
    return this.terminal.text();
  }

  checkPending() {
    this.terminal.flush();
    if (this.failure) throw this.failure;
    if (this.frames.some(frame => /\[(session|tail):/.test(frame))) throw new TrialError("unexpected extra tail");
  }

  send(keys: string) {
    this.abort.throwIfAborted();
    this.checkPending();
    this.frames.length = 0;
    this.terminal.input();
    this.child.terminal!.write(keys);
  }

  async wait(match: string | ((frame: string) => boolean), picking = false) {
    for (;;) {
      this.abort.throwIfAborted();
      if (this.failure) throw this.failure;
      const frame = this.frames.shift();
      if (frame !== undefined) {
        if (picking && /\[tail:/.test(frame)) throw new TrialError("unexpected extra tail");
        if (typeof match === "string" ? frame.includes(match) : match(frame)) return frame;
      } else {
        if (this.child.exitCode !== null || this.child.signalCode) throw new TrialError("early PTY exit");
        await new Promise<void>(resolve => { this.wake = resolve; });
      }
    }
  }
}

function single(frame: string, marker: string) {
  if (frame.split(marker).length !== 2) throw new TrialError("missing or duplicate marker");
}

function verifyTail(frame: string, key: string) {
  if (frame.match(/\[(?:session|tail):/g)?.length !== 2 ||
      !frame.includes("[session:" + key + "]") || !frame.includes("[tail:" + key + "]"))
    throw new TrialError("wrong session or tail");
}

function continuity(frame: string, launched: boolean) {
  const events = [...frame.matchAll(/\[event:([^\]]+)\]/g)].map(m => m[1]);
  const jobs = [...frame.matchAll(/\[job:([^\]]+):running\]/g)];
  if (!events.length || new Set(events).size !== events.length || jobs.length > 1 || (!launched && jobs.length !== 1))
    throw new TrialError("lost job or duplicate event");
  verifyTail(frame, "reconnect");
  return { job: jobs[0]?.[1], events };
}

function descendants(tasks: Task[], daemon: number) {
  const family = new Set([daemon]);
  for (const pid of family) for (const p of tasks) if (p.parent === pid) family.add(p.pid);
  return tasks.filter(p => family.has(p.pid));
}

function completions(frame: string) {
  return frame.split("\n").filter(row => /^[>›]\s*src\/$/.test(row) ||
    (row === "src/" && /^›\s+\S/m.test(frame)));
}

export async function drive(
  client: Client, root: string, scenario: Scenario, seed: number,
  origin: number, timeoutMs: number,
) {
  const state = join(root, "agent"), cwd = join(root, "project"), socket = join(root, "d");
  const variables = {
    PATH: client.path ?? env.PATH ?? "",
    HOME: root, TMPDIR: root, TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", LANG: "C.UTF-8",
    PI_OFFLINE: "1", DO_NOT_TRACK: "1", PRIME_AGENT_CODING_AGENT_DIR: state,
    C01_STATE: state, C01_SOCKET: socket, C01_SCENARIO: scenario,
  };
  const args = (extra: string[]) => [...client.command, ...extra.map(arg =>
    arg.replaceAll("{socket}", socket).replaceAll("{state}", state))];
  const processes = new Processes(realpathSync(root));
  const cancel = new AbortController();
  const deadline = now() + timeoutMs * 1e6;
  const timer = setTimeout(() => cancel.abort(new Error("timeout")), timeoutMs);
  const sampler = setInterval(() => processes.observe(), 100);
  const attach = (index = 0) => {
    cancel.signal.throwIfAborted();
    const command = args(client.client_args?.[scenario] ?? ["--daemon-socket", "{socket}"]);
    const screen = new Screen(command, cwd, { ...variables, C01_CLIENT: String(index) }, cancel.signal);
    processes.children.push(screen.child);
    return screen;
  };
  const ready = client.ready ?? "0 (0%)";
  const pick = async (screen: Screen, query: string, row: string) => {
    screen.send("\x1b[D");
    await screen.wait(client.roster ?? "Inactive (", true);
    screen.send((client.clear ?? "") + query);
    single(await screen.wait(row, true), row);
  };
  let started = now();
  const details: Record<string, unknown> = {};
  const issues: string[] = [];
  let elapsed: number | undefined;
  try {
    let daemon: Bun.Subprocess | undefined;
    const live = () => {
      if (daemon && (daemon.exitCode !== null || daemon.signalCode)) throw new TrialError("daemon exited");
      return lstatSync(socket, { throwIfNoEntry: false });
    };
    if (scenario !== "cold") {
      daemon = Bun.spawn(args(client.daemon_args ?? ["--mode", "daemon", "--daemon-socket", "{socket}"]), {
        cwd, env: variables, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      processes.children.push(daemon);
      while (!live()?.isSocket()) {
        cancel.signal.throwIfAborted();
        await Bun.sleep(1);
      }
    }
    const inode = live()?.ino;
    if (scenario === "throughput") {
      const counts = [0, 0, 0, 0];
      details.verified_completions_per_client = counts;
      details.wrong_session_checks_passed = false;
      const clients = counts.map((_, i) => attach(i));
      await Promise.all(clients.map(screen => screen.wait(ready)));
      started = now();
      await Promise.all(clients.map(async (screen, i) => {
        for (let j = 0; j < 25; j++) {
          const key = "c01-" + String(i * 25 + j).padStart(3, "0");
          await pick(screen, key, "session " + key);
          screen.send("\r");
          await screen.wait(frame => {
            if (!/\[(session|tail):/.test(frame)) return false;
            verifyTail(frame, key);
            return true;
          });
          counts[i]++;
        }
      }));
      elapsed = now() - started;
      // Drain PTY callbacks already queued at the last client's endpoint.
      await Bun.sleep(1);
      for (const screen of clients) screen.checkPending();
      details.wrong_session_checks_passed = true;
    } else {
      if (scenario === "cold") started = now();
      const screen = attach();
      if (scenario === "cold") {
        await screen.wait(frame => {
          if (frame.includes(client.paint ?? "▗▄▄█▀")) details.first_paint_ns ??= now() - started;
          return frame.includes(ready);
        });
        elapsed = now() - started;
        if (!details.first_paint_ns) throw new TrialError("missing first paint");
        const peer = connectedDaemon(socket, screen.child.pid, processes.sample());
        if (!peer || !taskInfo(peer) || screen.child.exitCode !== null || screen.child.signalCode)
          throw new TrialError("missing live daemon attachment");
        details.daemon_attached = true;
      } else if (scenario === "tui") {
        await screen.wait(ready);
        const existing = new Set(completions(screen.text()));
        started = now();
        screen.send("@");
        await screen.wait(frame => completions(frame).some(row => !existing.has(row)));
      } else if (scenario === "switch") {
        const marker = "corpus switch marker ";
        const tail = (letter: string) => new RegExp(marker + letter + " " + seed.toString(16) + "\\b");
        await screen.wait(frame => tail("a").test(frame));
        await pick(screen, "target zqmark", "switch target zqmark");
        started = now();
        screen.send("\r");
        await screen.wait(frame => {
          if (!frame.includes(marker)) return false;
          single(frame, marker);
          if (!tail("b").test(frame)) throw new TrialError("wrong switch tail");
          return true;
        });
      } else {
        details.session_integrity_passed = false;
        const snapshot = async (s: Screen) => continuity(await s.wait(frame =>
          frame.includes("[tail:") && frame.includes(client.prompt ?? "ready>")), !!client.jobCommand);
        const before = await snapshot(screen);
        const workers = () => descendants(processes.sample(), daemon!.pid);
        const initial = workers();
        let job = initial.find(p => String(p.pid) === before.job);
        if (client.jobCommand) {
          screen.send(client.jobCommand + "\r");
          do {
            cancel.signal.throwIfAborted();
            await Bun.sleep(10);
            const matches = workers().filter(p => p.name === client.jobProcess &&
              !initial.some(old => old.pid === p.pid && old.birth === p.birth));
            if (matches.length > 1) throw new TrialError("ambiguous job process");
            job = matches[0];
          } while (!job);
        }
        if (!job) throw new TrialError("no live job under daemon");
        const sameJob = () => workers().some(p => p.pid === job.pid && p.birth === job.birth);
        details.job_pid = job.pid;
        details.job_start = job.birth;
        screen.send("\x04");
        while (screen.child.exitCode === null && !screen.child.signalCode) {
          cancel.signal.throwIfAborted();
          await Bun.sleep(1);
        }
        if (screen.child.exitCode !== 0 || live()?.ino !== inode || !sameJob()) throw new TrialError("detach failed");
        started = now();
        const after = await snapshot(attach(1));
        elapsed = now() - started;
        if (!sameJob() || before.job !== after.job || !before.events.every((event, i) => event === after.events[i]))
          throw new TrialError("reconnect discontinuity");
        details.session_integrity_passed = true;
      }
    }
    elapsed ??= now() - started;
    const final = live();
    if (!final?.isSocket() || (daemon && final.ino !== inode)) throw new TrialError("daemon changed");
    if (started + elapsed > deadline || elapsed <= 0) throw new TrialError("timeout");
  } catch (error) {
    elapsed ??= now() - started;
    issues.push(now() >= deadline || cancel.signal.aborted ? "timeout" :
      error instanceof TrialError ? error.message : "process failure");
  } finally {
    clearInterval(sampler);
    clearTimeout(timer);
    cancel.abort();
    try {
      const usage = await processes.stop(issues.length > 0);
      Object.assign(details, usage);
      if (!usage.tree_samples) issues.push("missing process tree sample");
    } catch (error) {
      issues.push("process cleanup failed");
      if (error instanceof TrialError && error.message !== issues[0]) issues.push(error.message);
    }
  }
  return { started_ns: started - origin, elapsed_ns: elapsed, ...details, issues };
}
