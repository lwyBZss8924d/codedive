import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { advance, digest } from "./conformance";
import { Lines, object, parse, stringify, type ObjectValue } from "./wire";

export async function until(ready: () => boolean, label: string, ms = 6000) {
  const end = performance.now() + ms;
  while (!ready()) {
    if (performance.now() >= end) throw Error(label);
    await Bun.sleep(2);
  }
}

export class Peer {
  readonly socket: Socket;
  readonly rows: ObjectValue[] = [];
  closed = false;
  fault = "";
  constructor(path: string) {
    const frames = new Lines();
    this.socket = createConnection(path);
    this.socket.on("data", bytes => {
      try {
        frames.push(bytes, text => {
          const value = parse(text);
          assert(object(value));
          this.rows.push(value);
        });
      } catch {
        this.fault = "invalid reply";
        this.socket.destroy();
      }
    });
    this.socket.on("error", (error: NodeJS.ErrnoException) => { this.fault = error.code ?? "socket error"; });
    this.socket.on("close", () => {
      try { frames.end(); } catch { this.fault = "truncated reply"; }
      this.closed = true;
    });
  }

  send(value: ObjectValue) {
    this.socket.write(stringify(value) + "\n");
  }

  async row(matches: (row: ObjectValue) => boolean, after = 0) {
    let found: ObjectValue | undefined;
    await until(() => {
      found = this.rows.find((row, i) => i >= after && matches(row));
      return !!found || this.closed;
    }, "reply timeout");
    assert(found && !this.fault, "peer disconnected");
    return found;
  }

  async request(value: ObjectValue) {
    const start = this.rows.length;
    this.send(value);
    return this.row(r => r.seq === undefined, start);
  }

  async eof() {
    await until(() => this.closed, "peer close timeout", 2500);
    assert(!this.fault || this.fault === "ECONNRESET" || this.fault === "EPIPE");
  }
}

export function delivery(rows: ObjectValue[][], last: number) {
  assert(rows.length >= 4);
  const first = rows[0][0];
  assert(first.type === "snapshot" && first.seq === 0 && Number.isSafeInteger(last));
  const streams = rows.map(records => records.slice(1).filter(r => r.seq !== undefined));
  const reference = streams[0];
  let dropped = 0, duplicates = 0, reordered = 0, divergent = 0;
  for (const [i, events] of streams.entries()) {
    assert.deepEqual(rows[i][0], first);
    const seen = new Set<number>();
    let cursor = 0n;
    for (const event of events) {
      const n = event.seq;
      assert(typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= last);
      if (seen.has(n)) duplicates++;
      seen.add(n);
      const next = advance(cursor, BigInt(n), true, true);
      if (next === cursor) reordered++;
      cursor = next;
    }
    dropped += last - seen.size;
    if (stringify(events) !== stringify(reference)) divergent++;
  }
  return {
    clients: streams.length, durable_events: last, stream_sha256: digest(reference),
    dropped_durable_events: dropped, duplicate_durable_events: duplicates,
    noncontiguous_events: reordered, divergent_clients: divergent,
  };
}

export function pids() {
  return readdirSync("/proc").filter(s => /^\d+$/.test(s)).map(Number);
}

export function descriptors(pid: number) {
  return readdirSync("/proc/" + pid + "/fd").length;
}

export function alive(pid: number) {
  const stat = "/proc/" + pid + "/stat";
  if (!existsSync(stat)) return false;
  try { return readFileSync(stat, "utf8").split(") ")[1][0] !== "Z"; }
  catch { return false; }
}

// Observe OS exit independently. Waiting only for buffered output can hide inherited pipes.
export function monitor(bin: string, cwd: string, port: number) {
  let exitTime = Infinity;
  const child = Bun.spawn([bin, "serve", "--local", String(port), "--model", "wire"], {
    cwd, env: { HOME: cwd, CODEDIVE_HOME: cwd, PATH: "/usr/bin:/bin" },
    detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    onExit() { exitTime = Math.min(exitTime, performance.now()); },
  });
  const readers = [child.stdout, child.stderr].map(stream => stream.getReader());
  const pipes = readers.map(async reader => {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: Buffer.concat(chunks).toString(), end: performance.now() };
      chunks.push(value);
    }
  });
  let drained = false;
  const output = Promise.all(pipes).then(data => { drained = true; return data; });
  return {
    pid: child.pid,
    async finish() {
      let forced = false;
      try { await until(() => !alive(child.pid), "shutdown timeout", 9000); }
      catch { forced = true; child.kill("SIGKILL"); }
      exitTime = Math.min(exitTime, performance.now());
      try { await until(() => drained, "pipe EOF timeout", 2000); }
      catch {
        forced = true;
        // The detached manager owns this group. Never signal unrelated container PIDs.
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        finally { await Promise.allSettled(readers.map(r => r.cancel())); }
      }
      const code = await child.exited;
      const [out, err] = await output;
      const holds = [out, err].filter(p => p.end - exitTime > 100).length;
      const panics = (err.text.match(/panic(?:ked)?\b/gi) ?? []).length;
      return {
        exit: code, forced, daemon_panics: panics, post_exit_pipe_holds_over_100ms: holds,
        manager_ready: out.text.trim() === stringify({ ready: true, pid: child.pid }),
        stderr_empty: err.text.length === 0,
      };
    },
  };
}
