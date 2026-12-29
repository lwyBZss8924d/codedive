import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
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
const begin = "\x1b[?2026h", end = "\x1b[?2026l";
const kitty = "\x1b[?u";
const now = () => Bun.nanoseconds();
class TrialError extends Error {}

function signal(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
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
    let table;
    try {
      table = processTable();
    } catch {
      // Preserve direct child accounting and cleanup if the platform probe fails.
      return [];
    }
    const tree = new Set(roots);
    let size;
    do {
      size = tree.size;
      for (const p of table) if (tree.has(p.parent) || roots.has(p.group)) tree.add(p.pid);
    } while (tree.size > size);
    const live = table.filter(p => tree.has(p.pid));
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

// Preserve read boundaries only for decoding. A match inside an unfinished
// synchronized update, or in echoed input outside one, cannot complete a wait.
class Screen {
  private decoder = new TextDecoder();
  private buffer = "";
  private frames: string[] = [];
  private boundary = 0;
  private wake?: () => void;
  private failure?: Error;
  private answered = false;
  readonly child: Bun.Subprocess;

  constructor(command: string[], cwd: string, env: Record<string, string>, private abort: AbortSignal) {
    this.child = Bun.spawn(command, {
      cwd, env, detached: true,
      terminal: {
        cols, rows,
        data: (term, chunk) => {
          this.buffer += this.decoder.decode(chunk, { stream: true });
          if (!this.answered && this.buffer.includes(kitty)) {
            this.answered = true;
            term.write("\x1b[?7u\x1b[?62;c");
          }
          let stop;
          while ((stop = this.buffer.indexOf(end)) >= 0) {
            const start = this.buffer.indexOf(begin);
            if (start < 0 || start > stop || this.buffer.lastIndexOf(begin, stop) !== start || this.frames.length >= 512) {
              this.failure = new TrialError("invalid PTY framing");
              break;
            }
            const frame = this.buffer.slice(start + begin.length, stop);
            if (start >= this.boundary)
              this.frames.push(frame.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replaceAll("\r", ""));
            this.buffer = this.buffer.slice(stop + end.length);
            this.boundary = 0;
          }
          if (this.buffer.length > 2 ** 20) this.failure = new TrialError("oversize PTY frame");
          if (this.frames.length || this.failure) this.wake?.();
        },
      },
    });
    this.child.exited.then(() => this.wake?.());
    abort.addEventListener("abort", () => this.wake?.(), { once: true });
  }

  send(keys: string) {
    this.abort.throwIfAborted();
    if (this.frames.some(frame => frame.includes("[tail:"))) throw new TrialError("unexpected extra tail");
    this.frames.length = 0;
    this.boundary = this.buffer.length;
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
