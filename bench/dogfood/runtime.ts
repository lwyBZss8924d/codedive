import { createConnection } from "node:net";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { dlopen } from "bun:ffi";
import { TerminalScreen } from "../c01-runner/pty";
import { sha256 } from "./verify-receipt";

export type Options = { binary: string; python: string; library: string };
export type Row = Record<string, any>;

export function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error(label);
}

export async function wait(label: string, ready: () => unknown, ms = 15000) {
  const deadline = performance.now() + ms;
  while (!ready()) {
    check(performance.now() < deadline, "timeout: " + label);
    await Bun.sleep(5);
  }
}

const proc = (pid: number) => "/proc/" + pid;
export const exists = (pid: number) => existsSync(proc(pid));
export const pids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);

export function owned(pid: number, parent: number, cwd: string) {
  const info = readFileSync(proc(pid) + "/stat", "utf8");
  return Number(info.slice(info.lastIndexOf(")") + 2).split(" ")[1]) === parent &&
    readlinkSync(proc(pid) + "/cwd") === cwd;
}

// Open before checking ownership so a recycled number can never redirect a signal.
export function crashWorker(pid: number, parent: number, cwd: string) {
  const api = dlopen("libc.so.6", {
    pidfd_open: { args: ["int", "uint32_t"], returns: "int" },
    pidfd_send_signal: { args: ["int", "int", "ptr", "uint32_t"], returns: "int" },
    close: { args: ["int"], returns: "int" },
  });
  const fd = api.symbols.pidfd_open(pid, 0);
  try {
    check(fd >= 0 && owned(pid, parent, cwd), "unverified worker");
    check(api.symbols.pidfd_send_signal(fd, 9, null, 0) === 0, "worker kill");
  } finally {
    if (fd >= 0) api.symbols.close(fd);
    api.close();
  }
}

export class Client {
  frames: Row[] = [];
  sent: Row[] = [];
  private error = "";
  private socket: ReturnType<typeof createConnection>;

  constructor(room: Row) {
    const socket = this.socket = createConnection(room.socket);
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        try { this.frames.push(JSON.parse(line)); }
        catch { this.error = "bad session frame"; }
      }
    });
    socket.on("error", () => { this.error = "socket error"; });
    socket.on("close", () => { this.error ||= "session closed"; });
  }

  close() { this.socket.destroy(); }
  send(cmd: Row) { this.sent.push(cmd); this.socket.write(JSON.stringify(cmd) + "\n"); }

  async until(type: string, offset = 0) {
    let result: Row | undefined;
    await wait(type, () => {
      while (offset < this.frames.length) {
        const row = this.frames[offset++];
        check(!["error", "warning", "compactFailed"].includes(row.type), "session " + row.type);
        if (row.type === type) { result = row; return true; }
      }
      check(!this.error, this.error);
    }, 30000);
    return result!;
  }
}

function frame(delta: Row, finish_reason: string | null = null) {
  return "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
}
const end = "data: [DONE]\n\n";
export const answer = (text: string) => frame({ content: text }) + frame({}, "stop") + end;
export const call = (name: string, args: Row | string) => ({ name, args });
type Step = ReturnType<typeof call> | string | ReadableStream;

const inventoryError = "fixture inventory unavailable";

export class Provider {
  posts: Row[] = [];
  requests: { path: string; body: string }[] = [];
  steps: Step[] = [];
  duplicates = 0;
  unexpected = 0;
  readonly inventoryMarker = crypto.randomUUID();
  inventoryRequests = 0;
  inventoryCode?: number;
  mcpErrors = 0;
  mcpClosed = false;
  summaries: string[] = [];
  private seen = new Set<string>();
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60,
    fetch: async req => {
      const path = new URL(req.url).pathname;
      if (path === "/mcp") {
        if (this.mcpClosed || req.headers.get("x-inventory") !== this.inventoryMarker) this.unexpected++;
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = await req.text();
        this.requests.push({ path, body });
        const { jsonrpc, method, id, params } = JSON.parse(body);
        const methods = ["initialize", "notifications/initialized", "tools/list"];
        const index = this.requests.filter(r => r.path === "/mcp").length - 1;
        if (jsonrpc !== "2.0" || method !== methods[index] ||
            (index === 1 ? id !== undefined : !Number.isSafeInteger(id))) this.unexpected++;
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        } });
        const error = { code: -32603, message: inventoryError };
        if (method === "tools/list") {
          this.inventoryRequests++;
          this.inventoryCode = error.code;
        }
        this.mcpErrors++;
        return Response.json({ jsonrpc: "2.0", id, error });
      }
      if (path !== "/v1/chat/completions" || req.method !== "POST") {
        this.unexpected++;
        return new Response(null, { status: 404 });
      }
      const bytes = await req.text();
      this.requests.push({ path, body: bytes });
      const hash = sha256(bytes);
      if (this.seen.has(hash)) this.duplicates++;
      this.seen.add(hash);
      const body = JSON.parse(bytes);
      this.posts.push(body);
      let step = !body.tools?.length && this.summaries.length
        ? this.summaries.shift() : this.steps.shift();
      if (step === undefined) {
        this.unexpected++;
        return new Response(null, { status: 400 });
      }
      if (typeof step === "string") step = answer(step);
      else if (!(step instanceof ReadableStream)) {
        const fn = { name: step.name, arguments: typeof step.args === "string" ?
          step.args : JSON.stringify(step.args) };
        step = frame({ tool_calls: [{ index: 0, id: "tool-" + this.posts.length,
          type: "function", function: fn }] }) + frame({}, "tool_calls") + end;
      }
      return new Response(step, { headers: { "content-type": "text/event-stream" } });
    },
  });

  recordInventory(evidence: Row, ...outputs: unknown[]) {
    evidence.inventory_requests = this.inventoryRequests;
    evidence.mcp_errors = this.mcpErrors;
    evidence.mcp_remote_text ||= JSON.stringify([this.posts, ...outputs]).includes(inventoryError);
  }

  hold(prefix: string) {
    let writer: ReadableStreamDefaultController;
    this.steps.push(new ReadableStream({
      start(controller) {
        writer = controller;
        controller.enqueue(Buffer.from(frame({ content: prefix })));
      },
    }));
    return (suffix: string) => { writer.enqueue(Buffer.from(answer(suffix))); writer.close(); };
  }
}

class Display {
  text = "";
  error = "";
  child: Bun.Subprocess;
  frames: string[] = [];
  input: string[] = [];
  constructor(readonly cmd: string[], cwd: string, env: Record<string, string>) {
    const screen = new TerminalScreen(value => { this.text = value; this.frames.push(value); });
    this.child = Bun.spawn(cmd, {
      cwd, env, terminal: {
        cols: 120, rows: 36,
        data: (term, bytes) => {
          try { screen.write(bytes, reply => term.write(reply)); }
          catch { this.error = "invalid terminal frame"; }
        },
      },
    });
  }
  send(text: string) { this.input.push(text); this.child.terminal!.write(text); }
  async see(label: string, match: (s: string) => boolean) {
    await wait("PTY " + label, () => {
      check(!this.error && this.child.exitCode === null, this.error || "early PTY exit");
      return match(this.text);
    });
  }
  async detach() {
    this.send("\x04");
    await wait("PTY detach", () => this.child.exitCode !== null);
    check(this.child.exitCode === 0 && !this.error, "unclean detach");
    this.child.terminal?.close();
  }
}

export class Trial {
  provider = new Provider();
  clients: Client[] = [];
  displays: Display[] = [];
  repo: string;
  home: string;
  env: Record<string, string>;
  manager?: ReturnType<Trial["launch"]>;
  room!: Row;
  client!: Client;
  failures: string[] = [];
  evidence: Row = {};
  completed = 0;
  pipeMs: number[] = [];
  panics = 0;
  private before = new Set(pids());
  private commands: Row[] = [];
  private journalBytes?: Buffer;
  private children = new Set<Bun.Subprocess>();

  constructor(readonly options: Options, root: string) {
    this.repo = root + "/repo";
    this.home = root + "/state";
    this.env = { HOME: root, CODEDIVE_HOME: this.home, TMPDIR: root, XDG_RUNTIME_DIR: root,
      INVENTORY_MARKER: this.provider.inventoryMarker,
      PATH: "/usr/local/bin:/usr/bin:/bin", TERM: "xterm-256color", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
    mkdirSync(this.home, { mode: 0o700 });
    writeFileSync(this.home + "/settings.json", JSON.stringify({
      tools: { allowShell: true, allowEdit: true, maxRequests: 8 },
      cell: { python: options.python, library: options.library },
      compaction: { enabled: false, keepRecentTokens: 1024, reserveTokens: 1024 },
      mcpServers: { fixture: { type: "http", headers: { "x-inventory": { env: "INVENTORY_MARKER" } },
        url: `http://127.0.0.1:${this.provider.server.port}/mcp` } },
    }), { mode: 0o600 });
  }

  launch(args: string[]) {
    const child = Bun.spawn([this.options.binary, ...args], {
      cwd: this.repo, env: this.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    this.children.add(child);
    const output = { stdout: "", stderr: "", code: null as number | null, drained: false };
    this.commands.push({ args, output });
    const read = async (key: "stdout" | "stderr") => {
      for await (const chunk of child[key]) output[key] += Buffer.from(chunk).toString();
    };
    const pipes = Promise.all([read("stdout"), read("stderr")]).then(() => {
      output.drained = true;
      if (/panick?ed|panic:|fatal runtime error/i.test(output.stderr)) this.panics++;
      return performance.now();
    });
    const done = child.exited.then(async code => {
      const exit = performance.now();
      this.children.delete(child);
      await wait("pipe EOF", () => output.drained, 1000).catch(() => {});
      this.pipeMs.push(output.drained ? Math.max(0, Math.ceil((await pipes) - exit)) : 1001);
      output.code = code;
    });
    return { child, output, done };
  }

  async cli(args: string[], allowFailure = false) {
    const { output } = this.launch(args);
    await wait(args[0], () => output.code !== null);
    check(output.code === 0 || allowFailure, `${args[0]} exit ${output.code}: ${output.stderr.slice(0, 160)}`);
    return output;
  }

  async start(expected: string) {
    const manager = this.manager = this.launch(["serve", "--local", String(this.provider.server.port),
      "--model", "mock"]);
    await wait("serve", () => manager.output.stdout.includes("\n") || manager.output.code !== null);
    check(manager.output.code === null, "manager startup: " + manager.output.stderr.slice(0, 140));
    const ready = JSON.parse(manager.output.stdout);
    check(ready.ready && ready.pid === manager.child.pid, "unverified manager");
    this.room = JSON.parse((await this.cli(["open", "--json"])).stdout);
    const binary = sha256(readFileSync(proc(manager.child.pid) + "/exe"));
    check(binary === expected && sha256(readFileSync(proc(this.room.pid) + "/exe")) === binary,
      "manager or worker binary changed");
    this.evidence.binary_sha256 = binary;
    this.client = await this.connect();
  }

  async roster() {
    const list = JSON.parse((await this.cli(["list", "--json"])).stdout);
    check(list.pid === this.manager?.child.pid && list.sessions.length <= 1, "manager identity");
    return list.sessions[0];
  }

  async connect() {
    const client = new Client(this.room);
    this.clients.push(client);
    const snap = await client.until("snapshot");
    check(snap.pid === this.room.pid && snap.id === this.room.activeSessionId, "snapshot identity");
    return client;
  }

  async attach() {
    const display = new Display([this.options.binary, "attach", this.room.activeSessionId, "--sync"],
      this.repo, this.env);
    this.displays.push(display);
    await display.see("attach", s => s.includes("ready>"));
    return display;
  }

  async turn(prompt: string, ...steps: Step[]) {
    const start = this.client.frames.length;
    const posts = this.provider.posts.length;
    this.provider.steps.push(...steps);
    this.client.send({ type: "prompt", text: prompt });
    const done = await this.client.until("done", start);
    check(done.saved && !done.error && !done.truncated, "turn failed: " + (done.error || "unsaved"));
    const rows = this.client.frames.slice(start);
    const text = rows.filter(r => r.type === "delta").map(r => r.text).join("");
    check(text === steps.at(-1) && this.provider.posts.length === posts + steps.length &&
      rows.some(r => r.type === "accepted" && r.turn === done.turn), "turn or POST mismatch");
    this.completed++;
    const tools = rows.filter(r => r.type === "toolResult");
    check(tools.length === steps.length - 1, "tool count");
    for (const [i, tool] of tools.entries()) {
      const reply = this.provider.posts[posts + i + 1].messages.at(-1);
      check(tool.turn === done.turn && tool.name === (steps[i] as Row).name &&
        reply.role === "tool" && reply.tool_call_id === tool.id, "tool correlation");
    }
    return tools;
  }

  journal(): Row[] {
    const path = `${this.home}/sessions/${this.room.activeSessionId}.jsonl`;
    const bytes = this.journalBytes = readFileSync(path);
    this.evidence.journal_sha256 = sha256(bytes);
    const [header, ...rows] = bytes.toString().trimEnd().split("\n").map(line => JSON.parse(line));
    check(header.type === "session" && header.version === 3 && header.cwd === this.repo &&
      header.id === this.room.activeSessionId, "journal identity");
    let parent = null;
    for (const row of rows) {
      check(row.id && row.parentId === parent, "journal chain");
      parent = row.id;
    }
    return rows;
  }

  // Only the two synthetic project files and observed trial data belong in the archive.
  archive() {
    const files = Object.fromEntries(["invoice.py", "test_invoice.py"].map(name => {
      const path = this.repo + "/" + name;
      return [name, existsSync(path) ? readFileSync(path, "utf8") : null];
    }));
    return {
      files, journal_base64: this.journalBytes?.toString("base64") ?? null,
      commands: this.commands, requests: this.provider.requests,
      clients: this.clients.map(({ sent, frames }) => ({ sent, frames })),
      displays: this.displays.map(({ cmd, input, frames, child }) =>
        ({ args: cmd.slice(1), input, frames, exit: child.exitCode })),
    };
  }

  async finish(id: number) {
    if (this.room && this.manager?.output.code === null) {
      try {
        const row = await this.roster();
        check(row?.pid === this.room.pid && row?.activeSessionId === this.room.activeSessionId,
          "unexpected worker replacement");
      } catch (error) { this.failures.push(String(error)); }
    }
    for (const c of this.clients) c.close();
    for (const d of this.displays) {
      if (d.child.exitCode === null) await d.detach().catch(() => {
        this.failures.push("display shutdown");
        d.child.kill();
      });
      d.child.terminal?.close();
    }
    if (this.manager) {
      try {
        check(this.manager.output.code === null, "manager died");
        await this.cli(["shutdown", "--force"]);
        await wait("manager shutdown", () => this.manager!.output.code !== null);
        check(this.manager.output.code === 0, "abnormal manager exit");
      } catch (e) { this.failures.push(String(e)); }
    }
    for (const child of this.children) child.kill();
    await this.provider.server.stop(true);
    const leaked = () => pids().filter(pid => !this.before.has(pid));
    await wait("descendants", () => !leaked().length, 2000).catch(() => {});
    // Capture late requests and frames before sealing the trial.
    if (id === 6) this.provider.recordInventory(this.evidence,
      this.clients.map(c => c.frames), this.journalBytes?.toString());
    const { posts, unexpected, duplicates, steps } = this.provider;
    if (this.children.size) this.failures.push("unfinished CLI subprocess");
    if (unexpected || steps.length) this.failures.push("provider script mismatch");
    return { id, completed_turns: this.completed, posts: posts.length, evidence: this.evidence,
      failures: this.failures, duplicate_posts: duplicates, daemon_panics: this.panics,
      leaked_pids: leaked(), pipe_ms: this.pipeMs, max_pipe_ms: Math.max(...this.pipeMs, 0) };
  }
}
