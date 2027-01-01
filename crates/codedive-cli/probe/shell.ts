// Direct Step 15 shell tool controls. Commands and credentials are synthetic.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && supplied && isAbsolute(supplied) && (!option || option === "--extended") &&
  !extra.length, "usage: bun shell.ts /absolute/client [--extended]");
process.umask(0o077);
const binary = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-shell-"));
const home = join(root, "state"), cwd = join(root, "project"), termFile = join(cwd, "term-observed");
const model = "fake", marker = "synthetic-shell-provider-fixture", faults: unknown[] = [];
const env = { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
  PI_OFFLINE: "1", OPENAI_API_KEY: marker, TERM: "xterm", VIRTUAL_ENV: "/venv-check",
  SSH_AUTH_SOCK: "/hidden", CARGO_HOME: "/must-hide-" + marker, HTTPS_PROXY: "http://must-hide.invalid:1" };
type Frame = { type: string; seq?: number; turn?: number; id?: string; pid?: number; name?: string; text?: string;
  isError?: boolean; error?: string | null; saved?: boolean; state?: string; completedSeq?: number; lastError?: string | null };

async function until<T>(label: string, check: () => T | undefined, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  do {
    if (faults.length) throw faults[0];
    const value = check();
    if (value !== undefined) return value;
    await Bun.sleep(5);
  } while (performance.now() < end);
  throw Error(label + " timed out");
}
async function bounded<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, "session closed before readiness");
      buffer += decoder.decode(value, { stream: true });
      const newline = buffer.indexOf("\n");
      if (newline >= 0) return JSON.parse(buffer.slice(0, newline));
      assert(buffer.length < 4096, "oversized readiness record");
    }
  } finally { reader.releaseLock(); }
}
function connect(path: string) {
  const socket = createConnection({ path }).setEncoding("utf8"), frames: Frame[] = [];
  let pending = "", sequence = -1;
  socket.on("error", error => faults.push(error));
  socket.on("data", (data: string) => {
    try {
      const lines = (pending + data).split("\n");
      pending = lines.pop()!;
      assert(pending.length <= 4 * 1024 * 1024, "oversized fixture frame");
      for (const line of lines) {
        const frame: Frame = JSON.parse(line);
        if (frame.seq !== undefined) {
          assert(Number.isSafeInteger(frame.seq) && (frame.type === "snapshot" ? frame.seq >= sequence : frame.seq > sequence));
          sequence = frame.seq;
        }
        frames.push(frame);
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  return { socket, frames, send: (value: object) => socket.write(JSON.stringify(value) + "\n") };
}
type Job = { handle: string; pid: number; running: boolean; exit_code: number | null; output: string; duration: number };
function job(value: unknown): Job {
  const row = value as Job;
  assert(row && /^job-[1-9]\d*$/.test(row.handle) && Number.isSafeInteger(row.pid) && row.pid > 1 &&
    typeof row.running === "boolean" && (row.exit_code === null || Number.isInteger(row.exit_code)) &&
    typeof row.output === "string" && Number.isFinite(row.duration) && row.duration >= 0, "invalid bash job receipt");
  return row;
}

function proc(pid: number) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8"), end = stat.lastIndexOf(") ");
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    assert(stat.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]), "invalid proc identity");
    return { pid, state: fields[0], parent: +fields[1], group: +fields[2], birth: fields[19] };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
type Identity = NonNullable<ReturnType<typeof proc>>;
function live(identity: Identity) {
  const now = proc(identity.pid);
  return now?.birth === identity.birth && !["Z", "X", "x"].includes(now.state);
}
function disposition(pid: number, field: "SigCgt" | "SigIgn") {
  const value = new RegExp("^" + field + ":\\s*([a-f0-9]+)$", "im").exec(readFileSync("/proc/" + pid + "/status", "utf8"))?.[1];
  return value !== undefined && (BigInt("0x" + value) & (1n << 14n)) !== 0n;
}

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
function replay(call: Call): Call {
  // Request history always has a JSON object. The raw invalid text is
  // checked separately in the model-visible error and in the journal.
  try { JSON.parse(call.function.arguments); return call; }
  catch { return {...call, function:{...call.function, arguments:"{}"}}; }
}
type Message = { role: string; content: string | null; tool_calls?: Call[]; tool_call_id?: string };
type Exchange = { prompt: string; call: Call; answer: string; contacts: number; result?: string };
const history: Message[] = [];
const log: { id: string; text: string; error: boolean }[] = [];
let active: Exchange | undefined, total = 0, peer: ReturnType<typeof connect> | undefined;
const data = (row: object) => "data: " + JSON.stringify(row) + "\n\n";
function stream(delta: object, finish_reason: string) {
  return new Response(data({ choices: [{ index: 0, delta, finish_reason: null }] }) +
    data({ choices: [{ index: 0, delta: {}, finish_reason }] }) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}
async function tool(label: string, name: string, args: object | string, ms = 8000, large = false) {
  assert(peer && !active);
  const raw = typeof args === "string" ? args : JSON.stringify(args);
  const step: Exchange = { prompt: "Shell fixture " + label, answer: "Tool round complete " + label,
    call: { id: "shell:" + (log.length + 1), type: "function", function: { name, arguments: raw } }, contacts: 0 };
  active = step;
  const from = peer.frames.length;
  peer.send({ type: "prompt", text: step.prompt });
  const accepted = await until(label + " accepted", () => peer!.frames.slice(from).find(row => row.type === "accepted"));
  const done = await until(label + " completed", () => peer!.frames.slice(from).find(row => row.turn === accepted.turn &&
    (row.type === "done" || (large && row.type === "snapshot" && row.state === "idle" && row.completedSeq))), ms);
  assert((done.type === "done" ? done.saved === true && done.error === null : done.lastError === null) &&
    step.contacts === 2 && typeof step.result === "string", "tool turn failed to complete " + label);
  const results = peer.frames.slice(from).filter(row => row.type === "toolResult");
  const result = results[0];
  if (large && results.length === 0) {
    assert(peer.frames.slice(from).some(row => row.type === "snapshot" && row.turn === accepted.turn),
      "large result produced neither a tool event nor a recovery snapshot");
  } else assert(results.length === 1 && result.turn === accepted.turn && result.id === step.call.id && result.name === name &&
    typeof result.isError === "boolean" && result.text === step.result, "provider and socket tool observations differ " + label);
  const error = result?.isError ?? false;
  log.push({ id: step.call.id, text: step.result, error });
  history.push({ role: "user", content: step.prompt }, { role: "assistant", content: null, tool_calls: [replay(step.call)] },
    { role: "tool", tool_call_id: step.call.id, content: step.result }, { role: "assistant", content: step.answer });
  active = undefined;
  return { value: JSON.parse(step.result), error };
}
async function invoke(label: string, name: string, args: object, ms?: number, large = false) {
  const result = await tool(label, name, args, ms, large);
  assert(!result.error, label + " tool returned an error");
  return job(result.value);
}
function launch(port: number) {
  return Bun.spawn([binary, "session", "serve", "--offline", "--model", model, "--api-key-env", "OPENAI_API_KEY",
    "--base-url", "http://127.0.0.1:" + port + "/v1"], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}
let mock: ReturnType<typeof Bun.serve> | undefined, host: ReturnType<typeof launch> | undefined, clean = false;
try {
  for (const dir of [home, cwd]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ tools: { allowShell: true } }), { mode: 0o600 });
  writeFileSync(join(cwd, "payload.txt"), "中".repeat(1000000) + "\n");
  mock = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(active && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const run = active, index = run.contacts++, body = await request.json();
      total++;
      const names = body.tools.map((item: { function: { name: string } }) => item.function.name);
      assert(body.model === model && body.stream === true && ["bash", "bash_poll", "bash_kill"].every(name => names.includes(name)));
      const current: Message[] = [...history, { role: "user", content: run.prompt }];
      const actual = body.messages.slice(1);
      assert(actual.length === current.length + index * 2, "previous provider dialogue length changed");
      for (const [i, expected] of current.entries()) {
        const message: Message = actual[i];
        assert(message.role === expected.role && message.content === expected.content &&
          message.tool_call_id === expected.tool_call_id, "previous provider dialogue changed");
        assert.deepEqual(message.tool_calls, expected.tool_calls);
      }
      if (index === 0) return stream({ tool_calls: [{ index: 0, ...run.call }] }, "tool_calls");
      const [call, outcome] = actual.slice(-2);
      assert(index === 1 && call.role === "assistant" && call.content === null &&
        outcome.role === "tool" && outcome.tool_call_id === run.call.id && typeof outcome.content === "string");
      assert.deepEqual(call.tool_calls, [replay(run.call)]);
      for (const saved of call.tool_calls) assert.equal(typeof JSON.parse(saved.function.arguments), "object");
      run.result = outcome.content;
      return stream({ content: run.answer }, "stop");
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
  host = launch(mock.port);
  const ready = await bounded(firstLine(host.stdout), "session readiness");
  assert(typeof ready.socket === "string" && ready.socket.length && ready.pid === host.pid &&
    typeof ready.id === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(ready.id));
  peer = connect(ready.socket);
  const snapshot = await until("initial snapshot", () => peer!.frames[0]);
  assert(snapshot.type === "snapshot" && snapshot.id === ready.id && snapshot.pid === ready.pid);

  const failed = await invoke("merged exit 3", "bash", { persistent: false,
    command: "export FIXTURE_LOCAL=live; cd /; printf 'out-one\\n'; printf 'err-two\\n' >&2; printf 'out-three\\n'; exit 3" });
  assert(failed.handle === "job-1" && !failed.running && failed.exit_code === 3 && failed.output === "out-one\nerr-two\nout-three\n");
  const fresh = await invoke("fresh cwd and environment", "bash", {
    command: 'pwd -P; printf "previous=%s\\napi=%s\\n" "${FIXTURE_LOCAL+x}" "${OPENAI_API_KEY+x}"',
  });
  assert(fresh.handle !== failed.handle && !fresh.running && fresh.exit_code === 0 && fresh.output === cwd + "\nprevious=\napi=\n");
  const guards = await invoke("noninteractive isolated session", "bash", {
    command: 'read -r _ _ _ _ grp sid _ < /proc/$$/stat; test "$grp" = "$$" && test "$sid" = "$$" || exit 44; ' +
      'printf "%s|%s|%s|%s|%s|%s|%s" "$TERM" "$GIT_TERMINAL_PROMPT" "$SSH_ASKPASS_REQUIRE" ' +
      '"$NO_COLOR" "$VIRTUAL_ENV" "${CARGO_HOME+x}" "${SSH_AUTH_SOCK+x}${HTTPS_PROXY+x}"',
  });
  assert.equal(guards.exit_code, 0);
  assert.equal(guards.output, "dumb|0|never|1|/venv-check||");
  const ipc = await invoke("local sockets", "bash", {
    command: "/usr/bin/python3 -I -B -c '" + [
      "import socket",
      "def exchange(family, endpoint):",
      "    with socket.socket(family) as server, socket.socket(family) as client:",
      "        server.bind(endpoint)",
      "        server.listen(1)",
      "        client.connect(server.getsockname())",
      "        link, _ = server.accept()",
      "        with link:",
      "            link.sendall(b\"ok\")",
      "            assert client.recv(2)==b\"ok\"",
      "exchange(socket.AF_UNIX, \"ipc.sock\")",
      "try:",
      "    exchange(socket.AF_INET, (\"127.0.0.1\", 0))",
      "    print(\"unix and loopback\")",
      "except PermissionError:",
      "    print(\"unix only\")",
    ].join("\n") + "'",
  });
  assert(ipc.exit_code === 0 && ["unix and loopback\n","unix only\n"].includes(ipc.output), "local IPC failed");
  const net = readFileSync("/proc/self/net/dev","utf8").trimEnd().split("\n").slice(2);
  if (net.length === 1 && net[0].trimStart().startsWith("lo:") &&
      /^CapPrm:\s+0+$/m.test(readFileSync("/proc/self/status","utf8"))) {
    assert.equal(ipc.output, "unix and loopback\n");
  }
  const invalid = '{"command":"printf leaked > refused.txt"';
  const refusal = await tool("malformed raw arguments", "bash", invalid);
  assert(refusal.error && refusal.value.raw === invalid && /invalid|arguments|json/i.test(refusal.value.error));
  const persistent = JSON.stringify({ command: "printf leaked > refused.txt", persistent: true });
  const persistentRefusal = await tool("unsupported persistent mode", "bash", persistent);
  assert(persistentRefusal.error && persistentRefusal.value.raw === persistent &&
    /invalid|persistent|argument|unsupported/i.test(persistentRefusal.value.error));
  assert(!existsSync(join(cwd, "refused.txt")), "refused shell call executed");

  const launchAt = performance.now();
  const started = await invoke("stubborn background", "bash", { background: true,
    command: "trap 'printf \"TERM\\n\" > term-observed; wait \"$kid\"' TERM; " +
      "(trap '' TERM; printf 'child-ready\\n'; exec /bin/sleep 20) & kid=$!; printf 'child=%s\\n' \"$kid\"; wait \"$kid\"" });
  assert(started.running && started.exit_code === null && performance.now() - launchAt < 3500, "background waited for the process");
  let childPid: number | undefined;
  for (let i = 0; i < 8 && !childPid; i++) {
    const polled = await invoke("poll running " + i, "bash_poll", { handle: started.handle });
    assert(polled.handle === started.handle && polled.pid === started.pid && polled.running && polled.exit_code === null);
    const match = /(?:^|\n)child=([1-9]\d*)\n/.exec(polled.output);
    if (match && polled.output.includes("child-ready\n")) childPid = +match[1];
    else await Bun.sleep(30);
  }
  assert(childPid, "poll did not return combined live output");
  const leader = proc(started.pid), child = proc(childPid);
  assert(leader && child && leader.group === leader.pid && child.group === leader.group && child.parent === leader.pid &&
    live(leader) && live(child) && disposition(leader.pid, "SigCgt") && disposition(child.pid, "SigIgn"), "wrong live process group");
  const stopped = invoke("terminate stubborn group", "bash_kill", { handle: started.handle }, 12000);
  const [terminal, termAt] = await Promise.all([stopped, until("SIGTERM delivered while both jobs live", () =>
    existsSync(termFile) && readFileSync(termFile, "utf8") === "TERM\n" && live(leader) && live(child) ? performance.now() : undefined, 3500)]);
  const grace = performance.now() - termAt;
  assert(grace >= 4600 && grace < 6000 && terminal.handle === started.handle && terminal.pid === leader.pid &&
    !terminal.running && terminal.exit_code === 137 && !live(leader) && !live(child), "expected group-wide KILL after TERM grace");

  let handoff: number | undefined;
  if (option === "--extended") {
    const start = performance.now();
    const late = await invoke("foreground detaches at 30 seconds", "bash",
      { command: "printf 'foreground-wait\\n'; exec /bin/sleep 48" }, 42000);
    const elapsed = performance.now() - start, process = proc(late.pid);
    handoff = Math.round(elapsed);
    assert(elapsed >= 29000 && elapsed < 42000 && late.duration >= 29 && late.running && late.exit_code === null &&
      late.output === "foreground-wait\n" && process && process.group === process.pid && live(process));
    const killed = await invoke("kill foreground handle", "bash_kill", { handle: late.handle });
    assert(killed.handle === late.handle && killed.pid === late.pid && !killed.running && killed.exit_code === 143 && !live(process));
  }

  const large = await invoke("UTF-8 head and tail", "bash", { command: "cat payload.txt" }, 15000, true);
  // Compare the exact expected runs in linear time, without a greedy
  // suffix expression that backtracks over every byte in the head.
  const head = "中".repeat(49152), tail = "中".repeat(16383) + "\n";
  assert(!large.running && large.exit_code === 0 && large.output.startsWith(head) && large.output.endsWith(tail),
    "UTF-8 truncation split characters or kept the wrong head/tail");
  const middle = large.output.slice(head.length, -tail.length);
  assert(/\b2803395\b/.test(middle) && /omit|drop|truncat/i.test(middle) &&
    !/中|\uFFFD|<binary>|nul/i.test(middle), "wrong middle truncation marker");
  const again = await invoke("poll large output", "bash_poll", { handle: large.handle }, 15000, true);
  assert.equal(again.output, large.output, "poll bypassed the model output limit");
  const journal = readFileSync(join(home, "sessions", ready.id + ".jsonl"), "utf8");
  assert(journal.endsWith("\n") && !journal.includes(marker));
  const entries = journal.trimEnd().split("\n").map(line => JSON.parse(line));
  assert(entries.some(row => row.message?.content?.[0]?.rawArguments === invalid),
    "lost the raw rejected command in the journal");
  const rows = journal.trimEnd().split("\n").map(line => JSON.parse(line))
    .filter(row => row.type === "message" && row.message.role === "toolResult");
  assert(rows.length === log.length && rows.every(({ message }, i) => message.toolCallId === log[i].id &&
    message.isError === log[i].error && message.content[0]?.text === log[i].text), "durable shell results differ");
  assert.equal(total, log.length * 2);
  peer.send({ type: "shutdown" });
  assert.equal(await bounded(host.exited, "session shutdown"), 0);
  assert(!host.signalCode);
  if (faults.length) throw faults[0];
  clean = true;
  console.log(JSON.stringify({ provider_posts: total, tools: log.length, model_dropped_bytes: 2803395, grace_ms: Math.round(grace), handoff_ms: handoff, local_ipc: ipc.output.trim() }));
} finally {
  try {
    if (!clean && host?.exitCode === null && !host.signalCode && peer) {
      peer.send({ type: "shutdown" });
      await bounded(host.exited, "diagnostic shutdown", 2500).catch(() => {});
    }
  } finally {
    peer?.socket.destroy();
    host?.unref();
    try { if (mock) await bounded(Promise.resolve(mock.stop(true)), "loopback closeout", 2000); }
    finally {
      if (clean) rmSync(root, { recursive: true, force: true });
      else console.error("Retained private shell fixture at " + root);
    }
  }
}
