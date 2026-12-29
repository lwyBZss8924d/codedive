import { lstatSync, readFileSync, readdirSync } from "node:fs";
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

// macOS ps scans every process even when the trial only owns two.
function macSampler() {
  const { symbols } = dlopen("libSystem.B.dylib", {
    proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    mach_timebase_info: { args: ["ptr"], returns: "i32" },
  });
  const scale = new Uint32Array(2);
  if (symbols.mach_timebase_info(scale) !== 0 || !scale[1]) return;
  const ids = new Uint32Array(1024);
  const task = new BigUint64Array(12); // PROC_PIDTASKINFO, struct proc_taskinfo
  return (roots: Set<number>) => {
    const live = [];
    const tree = new Set(roots);
    for (const pid of tree) {
      // PROC_PGRP_ONLY for each isolated group, PROC_PPID_ONLY for descendants in other sessions.
      for (const selector of roots.has(pid) ? [2, 6] : [6]) {
        const bytes = symbols.proc_listpids(selector, pid, ids, ids.byteLength);
        if (bytes < 0 || bytes >= ids.byteLength) return;
        for (const id of ids.subarray(0, bytes / 4)) if (id > 1) tree.add(id);
      }
      if (symbols.proc_pidinfo(pid, 4, 0, task, task.byteLength) !== task.byteLength) return;
      const cpu = Math.round(Number(task[2] + task[3]) * scale[0] / scale[1]);
      live.push({ pid, rss: Number(task[1]), cpu });
    }
    return live;
  };
}

let sampleMac: ReturnType<typeof macSampler>;
if (process.platform === "darwin") {
  try { sampleMac = macSampler(); } catch { /* Fall back to ps without libproc access. */ }
}

function processTable() {
  if (process.platform === "linux") {
    // Linux x86-64 stat fields 14–17 use 100 ticks/s, field 24 uses 4 KiB pages.
    const table = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync("/proc/" + name + "/stat", "utf8");
        const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ticks = +f[11] + +f[12] + +f[13] + +f[14];
        table.push({ pid: +name, parent: +f[1], group: +f[2], rss: +f[21] * 4096, cpu: ticks * 10_000_000 });
      } catch {
        // A process can exit between listing and reading.
      }
    }
    return table;
  }
  const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid=,rss=,time="]);
  if (ps.exitCode !== 0) return [];
  return ps.stdout.toString().trim().split("\n").map(line => {
    const [pid, parent, group, rss, time] = line.trim().split(/\s+/);
    const seconds = time.split(":").reduce((total, n) => total * 60 + Number(n), 0);
    return { pid: +pid, parent: +parent, group: +group, rss: +rss * 1024, cpu: Math.round(seconds * 1e9) };
  });
}

// wait4 accounts for children reaped by their parents. Sample the live tree
// too, including workers still running when the measured frame arrives.
class Processes {
  children: Bun.Subprocess[] = [];
  peak = 0;
  samples = 0;

  sample() {
    const roots = new Set(this.children.filter(p => p.exitCode === null && !p.signalCode).map(p => p.pid));
    if (!roots.size) return [];
    let live;
    try {
      live = sampleMac?.(roots);
      if (!live) {
        const table = processTable();
        const tree = new Set(roots);
        let size;
        do {
          size = tree.size;
          for (const p of table) if (tree.has(p.parent) || roots.has(p.group)) tree.add(p.pid);
        } while (tree.size > size);
        live = table.filter(p => tree.has(p.pid));
      }
    } catch {
      // Preserve direct child accounting and cleanup if the platform probe fails.
      return [];
    }
    this.peak = Math.max(this.peak, live.reduce((rss, p) => rss + p.rss, 0));
    if (live.length) this.samples++;
    return live.filter(p => !roots.has(p.pid));
  }

  async stop() {
    const workers = this.sample();
    for (const child of this.children) {
      if (child.exitCode === null && !child.signalCode) signal(-child.pid);
      child.terminal?.close();
    }
    // Prime starts its supervisor in another session on a cold launch.
    for (const worker of workers) signal(worker.pid);
    await Promise.all(this.children.map(p => p.exited));
    let cpu = 0;
    for (const child of this.children) {
      const usage = child.resourceUsage();
      if (!usage) throw new Error("missing resource usage");
      cpu += Number(usage.cpuTime.total) * 1000;
      const bytes = usage.maxRSS * (process.platform === "linux" ? 1024 : 1);
      this.peak = Math.max(this.peak, bytes);
    }
    for (const worker of workers) cpu += worker.cpu;
    if (!Number.isSafeInteger(cpu) || cpu < 0 || !Number.isSafeInteger(this.peak) || this.peak <= 0)
      throw new TrialError("invalid resource usage");
    return { cpu_ns: cpu, peak_rss_bytes: this.peak, tree_samples: this.samples, live_descendants: workers.length };
  }
}

const blankRow = () => Array<string>(cols).fill(" ");

class Grid {
  lines = Array.from({ length: rows }, blankRow);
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
      this.lines.push(blankRow());
    } else this.y++;
    this.wrap = false;
  }

  private clear(from: number, to: number) {
    const line = this.lines[this.y];
    // A wide glyph owns both its leading cell and its empty continuation.
    line.fill(" ", line[from] === "" ? from - 1 : from, line[to] === "" ? to + 1 : to);
  }

  erase(display: boolean, mode: number) {
    if (mode > 2) return; // ED 3 erases scrollback, which is outside the visible grid.
    this.clear(mode === 0 ? this.x : 0, mode === 1 ? this.x + 1 : cols);
    if (display) {
      if (mode !== 0) for (let y = 0; y < this.y; y++) this.lines[y].fill(" ");
      if (mode !== 1) for (let y = this.y + 1; y < rows; y++) this.lines[y].fill(" ");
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
      if (line[prev] === "") prev--;
      if (prev >= 0 && (!width || line[prev].endsWith("\u200d") || /\p{Emoji_Modifier}/u.test(ch))) {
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
    const line = this.lines[this.y];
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

  input() {
    clearTimeout(this.idle);
    this.dirty = false;
    // A paint already in progress belongs to the previous action.
    this.skip = this.sync || this.state === "csi" || this.state === "escape";
  }

  flush() {
    clearTimeout(this.idle);
    if (this.sync || this.state !== "text") return;
    if (this.dirty && !this.skip) this.emit(this.grid.lines.map(line => line.join("").trim()).join("\n"));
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

  send(keys: string) {
    this.abort.throwIfAborted();
    if (this.frames.some(frame => frame.includes("[tail:"))) throw new TrialError("unexpected extra tail");
    this.frames.length = 0;
    this.terminal.input();
    this.child.terminal!.write(keys);
  }

  async wait(match: string | ((frame: string) => boolean)) {
    for (;;) {
      this.abort.throwIfAborted();
      if (this.failure) throw this.failure;
      const frame = this.frames.shift();
      if (frame !== undefined) {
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

function continuity(frame: string) {
  const events = [...frame.matchAll(/\[event:([^\]]+)\]/g)].map(m => m[1]);
  const jobs = [...frame.matchAll(/\[job:([^\]]+):running\]/g)];
  if (!events.length || new Set(events).size !== events.length || jobs.length !== 1)
    throw new TrialError("lost job or duplicate event");
  verifyTail(frame, "reconnect");
  return { job: jobs[0][1], events };
}

export async function drive(
  client: Client, root: string, scenario: Scenario, seed: number,
  origin: number, timeoutMs: number,
) {
  const state = join(root, "agent"), cwd = join(root, "project"), socket = join(root, "d");
  const variables = {
    HOME: root, TMPDIR: root, TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", LANG: "C.UTF-8",
    PI_OFFLINE: "1", DO_NOT_TRACK: "1", PRIME_AGENT_CODING_AGENT_DIR: state,
    C01_STATE: state, C01_SOCKET: socket, C01_SCENARIO: scenario,
  };
  const args = (extra: string[]) => [...client.command, ...extra.map(arg =>
    arg.replaceAll("{socket}", socket).replaceAll("{state}", state))];
  const processes = new Processes();
  const cancel = new AbortController();
  const deadline = now() + timeoutMs * 1e6;
  const timer = setTimeout(() => cancel.abort(new Error("timeout")), timeoutMs);
  const sampler = setInterval(() => processes.sample(), 250);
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
    await screen.wait(client.roster ?? "Inactive (");
    screen.send(query);
    single(await screen.wait(row), row);
  };
  let started = now();
  const details: Record<string, unknown> = {};
  const issues: string[] = [];
  let elapsed: number;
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
      details.wrong_session_checks_passed = true;
    } else {
      if (scenario === "cold") started = now();
      const screen = attach();
      if (scenario === "cold") {
        await screen.wait(frame => {
          if (frame.includes(client.paint ?? "▗▄▄█▀")) details.first_paint_ns ??= now() - started;
          return frame.includes(ready);
        });
        if (!details.first_paint_ns) throw new TrialError("missing first paint");
      } else if (scenario === "tui") {
        await screen.wait(ready);
        started = now();
        screen.send("@");
        await screen.wait(frame => /(?:^|\s|[>›])src\/(?:\s|$)/m.test(frame));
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
          frame.includes("[tail:") && frame.includes(client.prompt ?? "ready>")));
        const before = await snapshot(screen);
        screen.send("\x04");
        while (screen.child.exitCode === null && !screen.child.signalCode) {
          cancel.signal.throwIfAborted();
          await Bun.sleep(1);
        }
        if (screen.child.exitCode !== 0 || live()?.ino !== inode) throw new TrialError("detach failed");
        started = now();
        const after = await snapshot(attach(1));
        if (before.job !== after.job || !before.events.every((event, i) => event === after.events[i]))
          throw new TrialError("reconnect discontinuity");
        details.session_integrity_passed = true;
      }
    }
    elapsed = now() - started;
    const final = live();
    if (!final?.isSocket() || (daemon && final.ino !== inode)) throw new TrialError("daemon changed");
    if (started + elapsed > deadline || elapsed <= 0) throw new TrialError("timeout");
  } catch (error) {
    elapsed = now() - started;
    issues.push(now() >= deadline || cancel.signal.aborted ? "timeout" :
      error instanceof TrialError ? error.message : "process failure");
  } finally {
    clearInterval(sampler);
    clearTimeout(timer);
    cancel.abort();
    try {
      const usage = await processes.stop();
      Object.assign(details, usage);
      if (!usage.tree_samples) issues.push("missing process tree sample");
    } catch {
      issues.push("resource accounting or cleanup failed");
    }
  }
  return { started_ns: started - origin, elapsed_ns: elapsed, ...details, issues };
}
