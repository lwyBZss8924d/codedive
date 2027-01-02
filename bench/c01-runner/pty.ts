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
  switchReady?: string;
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
      rss: +f[21] * 4096, cpu: (+f[11] + +f[12]) * 10_000_000 };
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

const paths = Buffer.alloc(2352); // Darwin PROC_PIDVNODEPATHINFO, pvi_cdir.vip_path
function inTrial(pid: number, root: string) {
  let cwd;
  if (mac) {
    if (mac.proc_pidinfo(pid, 9, 0, paths, paths.length) !== paths.length) return false;
    cwd = paths.toString("utf8", 152, paths.indexOf(0, 152));
  } else {
    try { cwd = readlinkSync("/proc/" + pid + "/cwd"); } catch { return false; }
  }
  return cwd === root || cwd.startsWith(root + "/");
}

const linux = process.platform === "linux" ? dlopen("libc.so.6", {
  socket: { args: ["i32", "i32", "i32"], returns: "i32" },
  sendto: { args: ["i32", "ptr", "usize", "i32", "ptr", "u32"], returns: "i32" },
  poll: { args: ["ptr", "usize", "i32"], returns: "i32" },
  recvfrom: { args: ["i32", "ptr", "usize", "i32", "ptr", "ptr"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
}).symbols : undefined;

function socketInodes(pid: number) {
  const dir = "/proc/" + pid + "/fd";
  const inodes = new Set<number>();
  let fds;
  try { fds = readdirSync(dir); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return inodes;
    throw error;
  }
  for (const fd of fds) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(dir, fd)));
      if (match) inodes.add(Number(match[1]));
    } catch { /* closed between listing and readlink */ }
  }
  return inodes;
}

// /proc/net/unix omits the peer. Ask NETLINK_SOCK_DIAG about one owned inode, without a dump.
function unixPeer(fd: number, inode: number) {
  const kernel = new Uint32Array([16, 0, 0]); // sockaddr_nl, AF_NETLINK
  // SOCK_DIAG_BY_FAMILY | NLM_F_REQUEST, unix_diag_req with UDIAG_SHOW_NAME | UDIAG_SHOW_PEER.
  const req = new Uint32Array([40, 20 | (1 << 16), inode, 0, 1, 0xffffffff, inode, 5, 0xffffffff, 0xffffffff]);
  if (linux!.sendto(fd, req, req.byteLength, 0, kernel, kernel.byteLength) !== req.byteLength ||
      linux!.poll(new Int32Array([fd, 1]), 1, 100) !== 1) throw new TrialError("socket diagnostic unavailable");
  const buf = Buffer.alloc(4096);
  const n = linux!.recvfrom(fd, buf, buf.length, 64, kernel, new Uint32Array([kernel.byteLength]));
  const end = buf.readUInt32LE(0);
  if (kernel[1] || end > n || end < 32 || buf.readUInt16LE(4) !== 20 || buf.readUInt32LE(8) !== inode ||
      buf[16] !== 1 || buf[17] !== 1 || buf[18] !== 1 || buf.readUInt32LE(20) !== inode) return;
  let path, peer, shutdown;
  for (let pos = 32; pos < end;) {
    const size = buf.readUInt16LE(pos);
    if (size < 4 || pos + size > end) return;
    const type = buf.readUInt16LE(pos + 2);
    if (type === 0) path = buf.toString("utf8", pos + 4, pos + size).split("\0")[0];
    if (type === 2 && size === 8) peer = buf.readUInt32LE(pos + 4);
    if (type === 6 && size === 5) shutdown = buf[pos + 4]; // UNIX_DIAG_SHUTDOWN
    pos += (size + 3) & ~3;
  }
  if (peer && shutdown === 0) return { peer, path };
}

type Connection = { pid: number; client: string; server: string; pair: string };

function macPeers(pid: number, path?: string) {
  const fds = new Int32Array(8192);
  const info = Buffer.alloc(792); // PROC_PIDFDSOCKETINFO, socket_fdinfo
  const peers = new Map<string, string>();
  const bytes = mac!.proc_pidinfo(pid, 1, 0, fds, fds.byteLength);
  for (let i = 0; i < bytes / 4; i += 2) {
    if (fds[i + 1] !== 2 || mac!.proc_pidfdinfo(pid, fds[i], 3, info, info.length) !== info.length) continue;
    // SS_ISCONNECTED can remain set alongside SS_CANTSENDMORE or SS_CANTRCVMORE.
    const state = info.readUInt16LE(192);
    if (info.readInt32LE(184) !== 1 || !(state & 2) || (state & 0x30)) continue;
    if (path && info.toString("utf8", 537, 641).split("\0")[0] !== path) continue;
    const handle = info.readBigUInt64LE(160), peer = info.readBigUInt64LE(264);
    if (handle && peer) peers.set(handle.toString(16), peer.toString(16));
  }
  return peers;
}

// A persistent daemon connection can coexist with a changing chat connection.
function connectedDaemon(socket: string, client: number, workers: Task[]) {
  const matches: Connection[] = [];
  const record = (pid: number, client: string, server: string) =>
    matches.push({ pid, client, server, pair: client + ":" + server + ":" + pid });
  if (mac) {
    const peers = macPeers(client, socket);
    for (const { pid } of workers) {
      for (const [handle, peer] of macPeers(pid)) if (peers.get(peer) === handle) record(pid, peer, handle);
    }
    return matches;
  }
  const fd = linux!.socket(16, 3 | 0x80000, 4); // AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_SOCK_DIAG
  if (fd < 0) throw new TrialError("socket diagnostic unavailable");
  try {
    for (const inode of socketInodes(client)) {
      const remote = unixPeer(fd, inode)?.peer;
      if (!remote) continue;
      const server = unixPeer(fd, remote);
      if (server?.path !== socket || server.peer !== inode) continue;
      const owner = workers.find(p => socketInodes(p.pid).has(remote));
      if (owner) record(owner.pid, String(inode), String(remote));
    }
    return matches;
  } finally {
    linux!.close(fd);
  }
}

class Processes {
  children: Bun.Subprocess[] = [];
  private owned = new Map<number, Task>();
  private groups = new Set<number>();
  private sampledCpu = 0;
  private peak = 0;
  private samples = 0;
  private incomplete = false;
  constructor(private root: string) {}

  sample(findOrphans = false): Task[] {
    const live = new Map<number, Task>();
    const roots = new Set(this.children.map(p => p.pid));
    const adopt = (p?: Task) => {
      if (!p) return;
      const previous = this.owned.get(p.pid);
      this.sampledCpu += p.cpu - (previous?.birth === p.birth ? previous.cpu : 0);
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

  async stop() {
    let live: Task[];
    try { live = this.sample(true); }
    catch {
      this.incomplete = true;
      live = [...this.owned.values()];
    }
    const count = live.length;
    const end = now() + 5_000_000_000;
    for (const child of this.children) {
      if (child.exitCode === null && !child.signalCode) signal(child.pid);
      child.terminal?.close();
    }
    await Promise.all(this.children.map(p => p.exited));
    // Only workers that outlive the roots are provably absent from their inclusive wait4 usage.
    const survivors = new Map<string, number>();
    do {
      for (const p of live) {
        const current = taskInfo(p.pid);
        if (current?.birth !== p.birth) continue;
        survivors.set(p.pid + ":" + p.birth, current.cpu);
        signal(p.pid);
      }
      if (now() > end) throw new TrialError("process cleanup failed");
      if (live.length) await Bun.sleep(2);
    } while ((live = this.sample(true)).length);
    let cpu = 0;
    for (const child of this.children) {
      this.owned.delete(child.pid);
      const usage = child.resourceUsage();
      if (!usage) throw new TrialError("missing resource usage");
      cpu += Number(usage.cpuTime.total) * 1000;
      this.peak = Math.max(this.peak, usage.maxRSS * (process.platform === "linux" ? 1024 : 1));
    }
    for (const time of survivors.values()) cpu += time;
    // Each self-time delta is disjoint. Never add this estimate to inclusive CPU.
    cpu = Math.max(cpu, this.sampledCpu);
    if (this.incomplete || !Number.isSafeInteger(cpu) || cpu < 0 || !Number.isSafeInteger(this.peak) || this.peak <= 0)
      throw new TrialError("invalid resource usage");
    return { cpu_ns: cpu, peak_rss_bytes: this.peak, tree_samples: this.samples, live_descendants: count,
      tracked_descendants: this.owned.size, surviving_processes: 0 };
  }
}

type MarkerSpan = { value: string; from: number; to: number };

class Grid {
  lines = Array<string[] | undefined>(rows).fill(undefined);
  x = 0;
  y = 0;
  wrap = false;
  private runFrom = -1;
  private runTo = 0;

  // Both screens share this paint. 0 = inherited, 1 = erased or moved, 2 = written.
  constructor(private writes: Uint8Array, private erased: string[]) {}

  markers(from = 0, to = rows * cols) {
    const spans: MarkerSpan[] = [];
    for (let y = Math.floor(from / cols); y * cols < to; y++) {
      const line = this.lines[y];
      if (!line?.includes("[")) continue;
      const row = line.join("");
      for (const match of row.matchAll(/\[(?:session|tail):[^\s[\]]*\]?/g)) {
        const start = y * cols + Bun.stringWidth(row.slice(0, match.index));
        spans.push({ value: match[0], from: start, to: start + Bun.stringWidth(match[0]) });
      }
    }
    return spans;
  }

  // A contiguous key replacement (009 to 010) is one write, not an emission of 019.
  finishRun() {
    if (this.runFrom < 0) return;
    this.writes.fill(2, this.runFrom, this.runTo);
    this.runFrom = -1;
  }

  overwrite(from: number, to: number, written = false) {
    if (!written || from !== this.runTo) this.finishRun();
    // The overwritten cell may be inherited even when the rest of its marker changed.
    const affectedRows = this.writes.subarray(Math.floor(from / cols) * cols, Math.ceil(to / cols) * cols);
    if (affectedRows.includes(2)) {
      for (const span of this.markers(from, to)) {
        if (span.from < to && from < span.to && this.writes.subarray(span.from, span.to).includes(2)) {
          this.erased.push(span.value);
          this.writes.fill(1, span.from, span.to);
        }
      }
    }
    if (written) {
      if (this.runFrom < 0) this.runFrom = from;
      this.runTo = to;
    } else this.writes.fill(1, from, to);
  }

  private shift(from: number, to: number, by: number) {
    const n = Math.abs(by);
    // At an insertion boundary only a marker straddling the cursor gets split.
    if (by > 0) this.overwrite(from, from);
    this.overwrite(by > 0 ? to - n : from, by > 0 ? to : from + n);
    if (by > 0) {
      this.writes.copyWithin(from + n, from, to - n);
      this.writes.fill(1, from, from + n);
    } else {
      this.writes.copyWithin(from, from + n, to);
      this.writes.fill(1, to - n, to);
    }
    for (let i = from; i < to; i++) if (!this.writes[i]) this.writes[i] = 1;
  }

  move(x: number, y: number) {
    this.x = Math.min(cols - 1, Math.max(0, x));
    this.y = Math.min(rows - 1, Math.max(0, y));
    this.wrap = false;
  }

  private down() {
    if (this.y === rows - 1) {
      this.shift(0, rows * cols, -cols);
      this.lines.shift();
      this.lines.push(undefined);
    } else this.y++;
    this.wrap = false;
  }

  private clear(from: number, to: number, written = false) {
    const line = this.lines[this.y];
    // A wide glyph owns both its leading cell and its empty continuation.
    if (line?.[from] === "") from--;
    if (line?.[to] === "") to++;
    this.overwrite(this.y * cols + from, this.y * cols + to, written);
    line?.fill(" ", from, to);
  }

  erase(display: boolean, mode: number) {
    if (mode > 2) return; // ED 3 erases scrollback, which is outside the visible grid.
    if (mode === 2) {
      this.overwrite(this.y * cols, (this.y + 1) * cols);
      this.lines[this.y] = undefined;
    } else this.clear(mode === 0 ? this.x : 0, mode === 1 ? this.x + 1 : cols);
    if (display) {
      if (mode !== 0) {
        this.overwrite(0, this.y * cols);
        this.lines.fill(undefined, 0, this.y);
      }
      if (mode !== 1) {
        this.overwrite((this.y + 1) * cols, rows * cols);
        this.lines.fill(undefined, this.y + 1);
      }
    }
  }

  edit(op: string, count: number) {
    this.wrap = false;
    if (op === "L" || op === "M") {
      const n = Math.min(count, rows - this.y);
      this.shift(this.y * cols, rows * cols, (op === "L" ? n : -n) * cols);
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
      this.shift(this.y * cols + this.x, (this.y + 1) * cols, n);
      line.copyWithin(this.x + n, this.x);
      line.fill(" ", this.x, this.x + n);
    } else {
      this.clear(this.x, this.x + n);
      this.shift(this.y * cols + this.x, (this.y + 1) * cols, -n);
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
    const line = this.lines[this.y] ??= Array<string>(cols).fill(" ");
    if (ch !== "]" && (line[this.x] === "]" || line[this.x + width - 1] === "]")) this.finishRun();
    this.clear(this.x, this.x + width, ch !== " ");
    line[this.x] = ch;
    if (width === 2) line[this.x + 1] = "";
    this.wrap = autowrap && this.x + width === cols;
    this.x = Math.min(this.x + width, cols - 1);
  }
}

const tailMarker = /\[(?:session|tail):/;

// One decoder and grid per PTY. Neither a read nor a synchronized paint resets the screen.
export class TerminalScreen {
  private decoder = new TextDecoder();
  private writes = new Uint8Array(rows * cols);
  private erased: string[] = [];
  private committed: MarkerSpan[] = [];
  private grid = new Grid(this.writes, this.erased);
  private main?: Grid;
  private state: "text" | "escape" | "csi" | "osc" | "oscEscape" = "text";
  private params = "";
  private sync = false;
  private autowrap = true;
  private dirty = false;
  private printed = "";
  private skip = false;
  private answered = false;
  private pending = 0;
  private idle?: ReturnType<typeof setTimeout>;

  constructor(private emit: (frame: string, touchedMarkers: string[]) => void,
              private inspectPrior?: (frame: Frame) => void) {}

  text() {
    return this.grid.lines.map(line => line?.join("").trim()).join("\n");
  }

  get incomplete() {
    return this.sync || this.state !== "text";
  }

  input() {
    clearTimeout(this.idle);
    this.dirty = false;
    this.printed = "";
    // A paint already in progress belongs to the previous action.
    this.skip = this.sync || this.state === "csi" || this.state === "escape";
  }

  flush(checkPending = false) {
    clearTimeout(this.idle);
    this.grid.finishRun();
    const touched = (span: MarkerSpan) => this.writes.subarray(span.from, span.to).some(Boolean);
    if (this.incomplete) {
      if (checkPending && (this.erased.length || tailMarker.test(this.printed) ||
          this.committed.some(touched) || this.grid.markers().some(touched)))
        throw new TrialError("unexpected extra tail");
      return;
    }
    if (this.dirty) {
      this.committed = this.grid.markers();
      const touchedMarkers = this.committed.filter(touched).map(span => span.value).concat(this.erased);
      if (this.skip) this.inspectPrior?.({ text: this.text(), touchedMarkers });
      else this.emit(this.text(), touchedMarkers);
    }
    this.writes.fill(0);
    this.erased.length = 0;
    this.printed = "";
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
        // Keep marker writes separate from text inherited from earlier frames.
        if (ch === "[" || this.printed) this.printed += ch;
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
          this.grid.overwrite(0, rows * cols);
          if (this.printed) this.printed += "\n";
          if (on) {
            this.main = this.grid;
            this.grid = new Grid(this.writes, this.erased);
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
    const { x, y } = g;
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
    // Readdressing the next cell leaves a contiguous marker write intact.
    if (this.printed && (g.x !== x || g.y !== y || "X@PLMJK".includes(final))) this.printed += "\n";
  }
}

type Frame = { text: string; touchedMarkers: string[] };

function hasTail(text: string, key: string) {
  return text.includes("[session:" + key + "]") && text.includes("[tail:" + key + "]");
}

function extraMarker(text: string, key: string) {
  // Remove at most one of each. A second copy or a foreign key remains visible.
  return tailMarker.test(text.replace("[session:" + key + "]", "").replace("[tail:" + key + "]", ""));
}

class Screen {
  private mode: "view" | "initial" | "strict";
  private shown?: string;
  private reconnectEvents?: string[];
  private shownText?: string;
  private frames: Frame[] = [];
  private wake?: () => void;
  private failure?: Error;
  private terminal = new TerminalScreen((text, touchedMarkers) => {
    if (this.frames.length >= 512) this.failure = new TrialError("too many PTY frames");
    else this.frames.push({ text, touchedMarkers });
    this.wake?.();
  }, frame => this.validate(frame));
  readonly child: Bun.Subprocess;

  constructor(command: string[], cwd: string, env: Record<string, string>, private abort: AbortSignal, scenario: Scenario) {
    this.mode = scenario === "reconnect" ? "strict" : scenario === "throughput" ? "initial" : "view";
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

  private validate({ text, touchedMarkers }: Frame, expected?: string) {
    // Ctrl-D can restore an empty primary screen as the original client exits.
    if (this.reconnectEvents && (text.trim() || this.child.exitCode !== 0))
      verifyEvents(this.reconnectEvents, eventIds(text));
    const written = touchedMarkers.join("");
    if (!written && !tailMarker.test(text)) return;
    if (this.mode !== "strict") {
      const key = text.match(/\[session:([^\s[\]]+)\]/)?.[1];
      if (!key || !hasTail(text, key) || extraMarker(text, key) || extraMarker(written, key) ||
          (this.mode === "initial" && /^c01-\d{3}$/.test(key))) throw new TrialError("unexpected extra tail");
      this.shown = key;
      this.shownText = text;
      return;
    }
    // Prime can repaint the same pair with a new header before the next key.
    if (this.shown && !extraMarker(text, this.shown) && !extraMarker(written, this.shown)) {
      if (written && (text === this.shownText || !hasTail(text, this.shown)))
        throw new TrialError("unexpected extra tail");
      if (hasTail(text, this.shown)) this.shownText = text;
      return;
    }
    if (!expected || this.shown === expected) throw new TrialError("unexpected extra tail");
    if (extraMarker(text, expected) || extraMarker(written, expected)) throw new TrialError("wrong session or tail");
    if (hasTail(text, expected)) {
      this.shown = expected;
      this.shownText = text;
    }
  }

  startThroughput() {
    this.checkPending();
    this.mode = "strict";
  }

  async snapshot(prompt: string, launched: boolean) {
    const view = continuity(await this.wait(prompt, "reconnect"), launched);
    this.reconnectEvents = view.events;
    return view;
  }

  async settle() {
    // A second synchronized paint can straddle reads, including at the final tail.
    // Wake on frame completion, but still reject a stalled writer's unfinished markers.
    if (!this.terminal.incomplete || this.failure || this.abort.aborted) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 100);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
    this.wake = undefined;
  }

  checkPending() {
    this.terminal.flush(true);
    if (this.failure) throw this.failure;
    for (const frame of this.frames) this.validate(frame);
    this.frames.length = 0;
  }

  async send(keys: string) {
    if (this.terminal.incomplete) await this.settle();
    this.abort.throwIfAborted();
    this.checkPending();
    this.terminal.input();
    this.child.terminal!.write(keys);
  }

  async wait(match: string | ((frame: string) => boolean), expected?: string) {
    for (;;) {
      this.abort.throwIfAborted();
      if (this.failure) throw this.failure;
      const frame = this.frames.shift();
      if (frame !== undefined) {
        this.validate(frame, expected);
        if (expected && this.shown !== expected) continue;
        if (typeof match === "string" ? frame.text.includes(match) : match(frame.text)) {
          if (expected && !hasTail(frame.text, expected)) throw new TrialError("wrong session or tail");
          return frame.text;
        }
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

// A picker can move the prompt and reuse its row. Compare the text on either side
// of the insertion, including terminals that paint a cursor over or after the @.
function promptEcho(item: string, prompts: Set<string>) {
  if (prompts.has(item)) return true;
  for (const edit of item.matchAll(/@(?:[ \t]?[_▮\u2580-\u259f])?|[_▮\u2580-\u259f]/g)) {
    const left = item.slice(0, edit.index);
    const right = item.slice(edit.index + edit[0].length);
    if (prompts.has((left + right).trim())) return true;
    // The character after @ might already have been part of the prompt.
    if (edit[0].length > 1 && prompts.has((left + item.slice(edit.index + 1)).trim())) return true;
  }
  return false;
}

function eventIds(frame: string) {
  const events = [...frame.matchAll(/\[event:([^\]]+)\]/g)].map(m => m[1]);
  if (!events.length || new Set(events).size !== events.length) throw new TrialError("lost job or duplicate event");
  return events;
}

function verifyEvents(before: string[], after: string[]) {
  if (before.length !== after.length || !before.every((event, i) => event === after[i]))
    throw new TrialError("reconnect discontinuity");
}

function continuity(frame: string, launched: boolean) {
  const jobs = [...frame.matchAll(/\[job:([^\]]+):running\]/g)];
  if (jobs.length > 1 || (!launched && jobs.length !== 1)) throw new TrialError("lost job or duplicate event");
  return { job: jobs[0]?.[1], events: eventIds(frame) };
}

function descendants(tasks: Task[], daemon: number) {
  const family = new Set([daemon]);
  for (const pid of family) for (const p of tasks) if (p.parent === pid) family.add(p.pid);
  return tasks.filter(p => family.has(p.pid));
}

export async function drive(
  client: Client, root: string, scenario: Scenario, seed: number,
  origin: number, timeoutMs: number, socket = join(root, "d"),
) {
  const state = join(root, "agent"), cwd = join(root, "project");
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
    const screen = new Screen(command, cwd, { ...variables, C01_CLIENT: String(index) }, cancel.signal, scenario);
    processes.children.push(screen.child);
    return screen;
  };
  const ready = client.ready ?? "0 (0%)";
  const pick = async (screen: Screen, query: string, row: string) => {
    await screen.send("\x1b[D");
    await screen.wait(client.roster ?? "Inactive (");
    await screen.send((client.clear ?? "") + query);
    single(await screen.wait(row), row);
  };
  let started = now();
  const details: Record<string, unknown> = {};
  let lastPeerCount: number | undefined;
  const issues: string[] = [];
  let elapsed: number | undefined;
  try {
    const paths = scenario === "tui" ? readdirSync(cwd, { withFileTypes: true })
      .map(entry => entry.name + (entry.isDirectory() ? "/" : "")) : [];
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
    const verifyAttachments = (screens: Screen[], expected?: Connection[][]): Connection[][] => {
      const workers = processes.sample(!daemon);
      const owner = daemon && taskInfo(daemon.pid);
      if (daemon && !owner) throw new TrialError("daemon exited");
      const servers = owner ? [owner, ...descendants(workers, owner.pid)] : workers;
      const clientsSeen = new Set<string>(), serversSeen = new Set<string>();
      return screens.map(({ child }, i) => {
        if (child.exitCode !== null || child.signalCode || !taskInfo(child.pid)) throw new TrialError("early PTY exit");
        const matches = connectedDaemon(socket, child.pid, servers).filter(conn => taskInfo(conn.pid));
        lastPeerCount = matches.length;
        if (matches.some(conn => clientsSeen.has(conn.client) || serversSeen.has(conn.server)))
          throw new TrialError("missing live daemon attachment");
        for (const conn of matches) {
          clientsSeen.add(conn.client);
          serversSeen.add(conn.server);
        }
        // Descriptor order can change. Only pairs present at every check remain eligible.
        const surviving = expected ? matches.filter(conn => expected[i].some(prev => prev.pair === conn.pair)) : matches;
        if (!surviving.length) throw new TrialError("missing live daemon attachment");
        return surviving;
      });
    };
    if (scenario === "throughput") {
      const counts = [0, 0, 0, 0];
      details.verified_completions_per_client = counts;
      details.wrong_session_checks_passed = false;
      const clients = counts.map((_, i) => attach(i));
      await Promise.all(clients.map(screen => screen.wait(ready)));
      verifyAttachments(clients);
      const attachedPairs: Connection[][] = clients.map(() => []);
      const checkClient = (i: number) => {
        attachedPairs[i] = verifyAttachments([clients[i]], [attachedPairs[i]])[0];
      };
      for (const screen of clients) screen.startThroughput();
      started = now();
      const exits = clients.map(screen => screen.child.exited.then(() => { throw new TrialError("early PTY exit"); }));
      const work = clients.map(async (screen, i) => {
        for (let j = 0; j < 25; j++) {
          const key = "c01-" + String(i * 25 + j).padStart(3, "0");
          await pick(screen, key, "session " + key);
          // The first Left can replace the startup chat socket with a persistent roster socket.
          if (j === 0) attachedPairs[i] = verifyAttachments([screen])[0];
          await screen.send("\r");
          await screen.wait("[tail:" + key + "]", key);
          counts[i]++;
          if (counts[i] === 1 || counts[i] === 13) checkClient(i);
        }
        const finished = now();
        checkClient(i);
        return finished;
      });
      const finishes = await Promise.race([Promise.all(work), ...exits]);
      elapsed = Math.max(...finishes) - started;
      // Drain PTY callbacks already queued at the last client's endpoint.
      await Bun.sleep(1);
      await Promise.all(clients.map(screen => screen.settle()));
      for (const screen of clients) screen.checkPending();
      verifyAttachments(clients, attachedPairs);
      details.wrong_session_checks_passed = true;
    } else {
      if (scenario === "cold") started = now();
      const screen = attach();
      let attached: Connection[][] | undefined;
      if (scenario === "cold") {
        await screen.wait(frame => {
          if (frame.includes(client.paint ?? "▗▄▄█▀")) details.first_paint_ns ??= now() - started;
          return frame.includes(ready);
        });
        elapsed = now() - started;
        if (!details.first_paint_ns) throw new TrialError("missing first paint");
        verifyAttachments([screen]);
        details.daemon_attached = true;
      } else if (scenario === "tui") {
        await screen.wait(ready);
        attached = verifyAttachments([screen]);
        const selected = /^[>›][ \t]*src\/$/m;
        const before = screen.text();
        const prompts = new Set([...before.matchAll(/^[>›][ \t]*(.*)$/gm)].map(match => match[1]));
        const candidates = new Set(paths.filter(path => !promptEcho(path, prompts)));
        const alreadySelected = prompts.has("src/");
        const alreadyListed = /^src\/$/m.test(before);
        started = now();
        await screen.send("@");
        await screen.wait(frame => {
          if (alreadySelected) return false;
          if (selected.test(frame)) return true;
          if (alreadyListed) return false;
          let listed = false, highlighted = false;
          for (const row of frame.split("\n")) {
            if (!row) listed = highlighted = false;
            if (row === "src/") listed = true;
            const item = /^[>›][ \t]+(?!@)(\S.*)$/.exec(row)?.[1];
            if (item && candidates.has(item)) highlighted = true;
            if (listed && highlighted) return true;
          }
          return false;
        });
      } else if (scenario === "switch") {
        const marker = "corpus switch marker ";
        const tail = (letter: string) => new RegExp(marker + letter + " " + seed.toString(16) + "\\b");
        // A client may paint the saved transcript before its worker has
        // attached. Require that client's live prompt on the same frame
        // before opening the roster. The timed action still begins at Enter.
        await screen.wait(frame => tail("a").test(frame) &&
          (client.switchReady === undefined || frame.includes(client.switchReady)));
        verifyAttachments([screen]);
        await pick(screen, "target zqmark", "switch target zqmark");
        attached = verifyAttachments([screen]);
        started = now();
        await screen.send("\r");
        await screen.wait(frame => {
          if (!frame.includes(marker)) return false;
          single(frame, marker);
          if (!tail("b").test(frame)) throw new TrialError("wrong switch tail");
          return true;
        });
      } else {
        details.session_integrity_passed = false;
        const prompt = client.prompt ?? "ready>", launched = !!client.jobCommand;
        const before = await screen.snapshot(prompt, launched);
        const workers = () => descendants(processes.sample(), daemon!.pid);
        const initial = workers();
        let job = initial.find(p => String(p.pid) === before.job);
        if (client.jobCommand) {
          await screen.send(client.jobCommand + "\r");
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
        const [original] = verifyAttachments([screen]);
        await screen.send("\x04");
        while (screen.child.exitCode === null && !screen.child.signalCode) {
          cancel.signal.throwIfAborted();
          await Bun.sleep(1);
        }
        screen.checkPending();
        if (screen.child.exitCode !== 0 || live()?.ino !== inode || !sameJob()) throw new TrialError("detach failed");
        // Darwin may recycle both socket handles. Check for their release before the new client exists.
        const unreleased = original.filter(conn => !mac || macPeers(conn.pid).get(conn.server) === conn.client);
        started = now();
        const reattached = attach(1);
        const after = await reattached.snapshot(prompt, launched);
        elapsed = now() - started;
        await Bun.sleep(1);
        reattached.checkPending();
        const [fresh] = verifyAttachments([reattached]);
        if (fresh.some(conn => unreleased.some(prev => prev.pair === conn.pair)))
          throw new TrialError("missing live daemon attachment");
        const finalText = reattached.text();
        const finalAfter = continuity(finalText, launched);
        verifyEvents(before.events, after.events);
        verifyEvents(before.events, finalAfter.events);
        if (!sameJob() || !hasTail(finalText, "reconnect") || !finalText.includes(prompt) ||
            before.job !== after.job || before.job !== finalAfter.job)
          throw new TrialError("reconnect discontinuity");
        details.session_integrity_passed = true;
      }
      if (attached) {
        elapsed = now() - started;
        screen.checkPending();
        verifyAttachments([screen], attached);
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
    details.failure_context = {
      socket_bytes: Buffer.byteLength(socket), last_owned_peers: lastPeerCount ?? null,
      children: processes.children.map(p => ({ pty: !!p.terminal, exit: p.exitCode, signal: p.signalCode })),
    };
  } finally {
    clearInterval(sampler);
    clearTimeout(timer);
    cancel.abort();
    try {
      const usage = await processes.stop();
      Object.assign(details, usage);
      if (!usage.tree_samples) issues.push("missing process tree sample");
    } catch (error) {
      issues.push("process cleanup failed");
      if (error instanceof TrialError && !issues.includes(error.message)) issues.push(error.message);
    }
  }
  return { started_ns: started - origin, elapsed_ns: elapsed, ...details, issues };
}
