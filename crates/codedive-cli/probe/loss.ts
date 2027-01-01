import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dlopen } from "bun:ffi";
import { closeSync, existsSync, fstatSync, openSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

const [, , executable, ...extra] = Bun.argv;
assert(executable && isAbsolute(executable) && !extra.length && process.platform === "linux" && process.arch === "x64" &&
  process.ppid === 1 && /^(docker-init|tini(?:-static)?|catatonit|dumb-init|podman-init)$/.test(
    readFileSync("/proc/1/comm", "utf8").trim()), "usage under disposable Linux init: bun loss.ts /abs/codedive");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"], "requires loopback only");
process.umask(0o077);
const bin = realpathSync(executable), root = realpathSync(mkdtempSync("/tmp/cd-shell-loss-")), model = "mock";
function image(path: string) {
  const fd = openSync(path, "r");
  try { const stat = fstatSync(fd, { bigint: true }); return stat.dev + ":" + stat.ino; }
  finally { closeSync(fd); }
}
const binaryImage = image(bin);
function proc(pid: number) {
  try {
    const raw = readFileSync("/proc/" + pid + "/stat", "utf8"), end = raw.lastIndexOf(") ");
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    assert(end > 0 && raw.startsWith(pid + " (") && /^\d+$/.test(fields[19]), "invalid process birth");
    return { pid, state: fields[0], parent: +fields[1], group: +fields[2], sid: +fields[3], birth: fields[19] };
  } catch (error) {
    if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
type Proc = NonNullable<ReturnType<typeof proc>>;
const same = (old: Proc) => proc(old.pid)?.birth === old.birth;
const argv = (who: Proc) => readFileSync("/proc/" + who.pid + "/cmdline", "utf8").split("\0");
function group(leader: Proc) {
  return readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).flatMap(name => {
    const member = proc(Number(name));
    return member?.group === leader.group && member.sid === leader.sid ? [member] : [];
  });
}
function inject(worker: Proc, handle: string) {
  const lib = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  try {
    const verify = () => {
      const args = argv(worker);
      assert(worker.pid > 1 && same(worker) && image("/proc/" + worker.pid + "/exe") === binaryImage &&
        args[1] === "__persistent" && args[4] === handle, "persistent worker identity changed");
    };
    verify();
    const fd = lib.symbols.pidfd_open(worker.pid, 0);
    assert(fd >= 0, "fixture needs a working Linux pidfd");
    try {
      verify();
      assert.equal(lib.symbols.pidfd_send_signal(fd, 9, null, 0), 0, "worker fault signal failed");
    } finally { lib.symbols.close(fd); }
  } finally { lib.close(); }
}
async function bound<T>(task: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), 10000);
    })]);
  } finally { clearTimeout(timer); }
}

type Row = [number, string, string, boolean, number, number, number, number, boolean | null, [number, number, boolean] | null];
function metadata(state: string, canary: string, handle: string) {
  const rows: Row[] = [];
  const queue = [state];
  let files = 0;
  for (const dir of queue) {
    for (const name of readdirSync(dir)) {
      assert(++files <= 128, "unexpected fixture metadata tree");
      const file = join(dir, name), stat = lstatSync(file);
      if (stat.isDirectory()) { queue.push(file); continue; }
      if (!stat.isFile() || /(?:\.(?:jsonl|out|log|stdout|stderr)$|^(?:stdout|stderr)$)/.test(name)) continue;
      assert(stat.size <= 512 * 1024);
      const contents = readFileSync(file, "utf8");
      assert(!contents.includes(canary), "command marker entered job metadata");
      if (name !== "jobs.v1") continue;
      const [head, ...body] = contents.trimEnd().split("\n");
      assert.equal(head, "jobs.v1 " + body.length);
      rows.push(...body.map(line => JSON.parse(line) as Row));
    }
  }
  assert.equal(rows.length, 1, "persistent job was missing or relaunched");
  const [row] = rows;
  assert(row[1] === handle && row[3] === true);
  return row;
}
type Frame = { type: string; seq?: number; id?: string; text?: string; isError?: boolean; saved?: boolean; error?: unknown };
type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message = { role: string; content?: string; tool_calls?: Call[]; tool_call_id?: string };
type Job = { handle: string; pid: number; running: boolean; exit_code: number | null; output: string };
type Round = { prompt: string; call: Call; posted: number; result?: string; hold: boolean };
function job(frame: Frame): Job {
  assert(frame.isError === false && typeof frame.text === "string", "persistent shell tool failed");
  const value: Job = JSON.parse(frame.text);
  assert(/^ps-[0-9a-f]{32}$/.test(value.handle) && Number.isSafeInteger(value.pid) && value.pid > 1 &&
    typeof value.running === "boolean" && typeof value.output === "string");
  return value;
}
function ticks(output: string) {
  const observed = output.split("\n").filter(line => /^tick \d{3}$/.test(line));
  assert(observed.every((line, index) => Number(line.slice(5)) === index), "lost or repeated shell ticks");
  return observed.length;
}
function sse(answer: string | Call) {
  const delta = typeof answer === "string" ? { content: answer } : { tool_calls: [{ index: 0, ...answer }] };
  const event = (fields: object) => "data: " + JSON.stringify(fields) + "\n\n";
  return new Response(event({ id: "persistent-test", model, choices: [{ index: 0, delta, finish_reason: null }] }) +
    event({ choices: [{ index: 0, delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" }] }) +
    "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

async function scenario(fault: "owner" | "worker") {
  const dir = join(root, fault), state = join(dir, "state"), cwd = join(dir, "project"), home = join(dir, "home");
  for (const folder of [dir, state, cwd, home]) mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ tools: { allowShell: true }, agentInbox: { enabled: false } }));
  const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: dir, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" };
  const canary = "command-canary-" + randomUUID(), witness = join(cwd, "ticks"), launches = join(cwd, "launches");
  const command = [
    "printf '%s\\n' " + canary + " >> launches",
    "(for ((i=0; i<450; i++)); do [ ! -f finish-fixture ] || exit 0; sleep 0.06; done) &",
    "printf '%s %s\\n' \"$$\" \"$!\" > identities",
    "for ((i=0; i<450; i++)); do",
    "  [ ! -f finish-fixture ] || break",
    "  printf 'tick %03d\\n' \"$i\"",
    "  printf 'tick %03d\\n' \"$i\" >> ticks",
    "  sleep 0.06",
    "done",
    "wait",
  ].join("\n");
  let active: Round | undefined, owned: Bun.Subprocess | undefined, closing = false, posts = 0;
  let holdTimer: ReturnType<typeof setTimeout> | undefined, knownGroup: Proc | undefined;
  const sockets = new Set<ReturnType<typeof createConnection>>(), faults: unknown[] = [];
  async function wait<T>(label: string, find: () => T | undefined, ms = 8500): Promise<T> {
    const end = performance.now() + ms;
    for (;;) {
      if (faults.length) throw faults[0];
      const value = find();
      if (value !== undefined) return value;
      assert(performance.now() < end, label + " timed out");
      await Bun.sleep(5);
    }
  }
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      const round = active;
      posts++;
      assert(round && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"), "unexpected provider request");
      const body = await request.json() as { model: string; messages: Message[] };
      assert.equal(body.model, model);
      const user = body.messages.findLast(row => row.role === "user");
      assert.equal(user?.content, round.prompt, "provider replayed an earlier prompt");
      if (++round.posted === 1) {
        assert.equal(user, body.messages.at(-1));
        return sse(round.call);
      }
      assert.equal(round.posted, 2, "provider request repeated");
      const [assistant, result] = body.messages.slice(-2);
      assert(assistant.role === "assistant" && result.role === "tool" && result.tool_call_id === round.call.id &&
        typeof result.content === "string");
      assert.deepEqual(assistant.tool_calls, [round.call]);
      round.result = result.content;
      if (!round.hold) return sse("Tool turn checked.");
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { holdTimer = setTimeout(() => controller.close(), 15000); },
        cancel() { if (holdTimer) clearTimeout(holdTimer); },
      }), { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response("fixture rejected request", { status: 400 }); }
  } });
  async function start(resume?: string) {
    const child = Bun.spawn([bin, "session", "serve", "--offline", "--base-url", provider.url.origin + "/v1",
      "--model", model, ...(resume ? ["--resume", resume] : [])], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    owned = child;
    const identity = proc(child.pid);
    assert(identity?.parent === process.pid);
    const reader = child.stdout.getReader();
    const ready = await bound((async () => {
      try {
        let data = "";
        while (!data.includes("\n")) {
          const part = await reader.read();
          assert(!part.done, "session closed before readiness");
          data += Buffer.from(part.value).toString();
          assert(data.length < 4096, "readiness cap");
        }
        return JSON.parse(data.split("\n")[0]);
      } finally { reader.releaseLock(); }
    })(), "readiness");
    assert(same(identity) && image("/proc/" + child.pid + "/exe") === binaryImage);
    assert(ready.pid === child.pid && ready.id === ready.activeSessionId &&
      /^[A-Za-z0-9_-]{1,128}$/.test(ready.id) && realpathSync(dirname(ready.socket)) === state && lstatSync(ready.socket).isSocket());
    const socket = createConnection({ path: ready.socket }).setEncoding("utf8"), frames: Frame[] = [];
    sockets.add(socket);
    let pending = "";
    socket.on("error", error => { if (!closing && sockets.has(socket)) faults.push(error); });
    socket.on("data", (data: string) => {
      try {
        const lines = (pending + data).split("\n");
        pending = lines.pop()!;
        assert(pending.length < 262144 && frames.length + lines.length < 2048, "fixture frame cap");
        for (const line of lines) frames.push(JSON.parse(line) as Frame);
      } catch (error) { faults.push(error); socket.destroy(); }
    });
    assert.equal((await wait("snapshot", () => frames[0])).type, "snapshot");
    return { child, identity, id: ready.id as string, socket, frames,
      send(value: object) { socket.write(JSON.stringify(value) + "\n"); } };
  }
  async function tool(session: Awaited<ReturnType<typeof start>>, prompt: string, name: string, args: object, hold = false) {
    assert(!active);
    const call: Call = { id: "tool-" + posts, type: "function", function: { name, arguments: JSON.stringify(args) } };
    const round = { prompt, call, posted: 0, hold } as Round, from = session.frames.length;
    active = round;
    session.send({ type: "prompt", text: prompt });
    const outcome = await wait("durable " + name + " result", () =>
      session.frames.slice(from).find(row => row.type === "toolResult" && row.id === call.id));
    const wire = await wait("correlated continuation", () => round.result);
    assert.equal(outcome.text, wire);
    if (!hold) {
      const done = await wait("tool turn done", () => session.frames.slice(from).find(row => row.type === "done"));
      assert(done.saved === true && done.error === null);
      active = undefined;
    }
    return outcome;
  }
  async function stopped(leader: Proc, chain: Proc[]) {
    await wait("owned group and monitor reaped", () => !group(leader).length && chain.every(who => !same(who)) ? true : undefined);
  }
  try {
    let session = await start();
    const log = join(state, "sessions", session.id + ".jsonl");
    const initial = job(await tool(session, "Start a fixture shell.", "bash", { command, background: true, persistent: true }, fault === "owner"));
    assert(initial.running && initial.exit_code === null);
    const row = metadata(state, canary, initial.handle);
    const leader = proc(row[4]), worker = proc(row[6]);
    assert(row[4] === initial.pid && leader && leader.birth === String(row[5]) && leader.group === leader.pid);
    knownGroup = leader;
    assert(worker && worker.birth === String(row[7]) && worker.pid !== session.identity.pid &&
      worker.group !== session.identity.group && image("/proc/" + worker.pid + "/exe") === binaryImage);
    const workerArgs = argv(worker);
    assert(workerArgs[1] === "__persistent" && workerArgs[4] === initial.handle);
    const defaults = ["NO_COLOR=1", "CLICOLOR=0", "FORCE_COLOR=0", "GIT_TERMINAL_PROMPT=0",
      "GIT_TERMINAL_PROMPTS=0", "GIT_ASKPASS=false", "SSH_ASKPASS_REQUIRE=never", "EDITOR=true",
      "VISUAL=true", "GIT_EDITOR=true", "GIT_SEQUENCE_EDITOR=true", "PAGER=cat", "GIT_PAGER=cat",
      "DEBIAN_FRONTEND=noninteractive"];
    const vars = readFileSync("/proc/" + worker.pid + "/environ", "utf8").split("\0");
    for (const pair of defaults) assert(vars.includes(pair), "persistent worker lost " + pair);
    const monitor = proc(leader.parent);
    assert(monitor && monitor.parent === worker.pid && image("/proc/" + monitor.pid + "/exe") === binaryImage &&
      argv(monitor)[1] === "--codedive-process-monitor" &&
      realpathSync("/proc/" + leader.pid + "/cwd") === cwd, "shell monitor is not fixture-owned");
    for (const role of [session.identity, worker, monitor]) assert(!argv(role).join("\0").includes(canary), "marker in supervisor argv");
    const [reported, descendant] = await wait("shell identities", () => {
      const path = join(cwd, "identities");
      if (existsSync(path)) {
        const values = /^(\d+) (\d+)\n$/.exec(readFileSync(path, "utf8"));
        if (values) return [Number(values[1]), proc(Number(values[2]))] as const;
      }
    });
    assert(reported === leader.pid && descendant && descendant.parent === leader.pid && descendant.group === leader.group &&
      descendant.sid === leader.sid, "missing owned child in the shell group");
    const before = await wait("initial ticks", () => {
      const count = existsSync(witness) ? ticks(readFileSync(witness, "utf8")) : 0;
      if (count >= 2) return count;
    });
    if (fault === "owner") {
      assert(session.child === owned && same(session.identity) && !session.frames.some(frame => frame.type === "done"));
      closing = true;
      session.child.kill("SIGKILL");
      await bound(session.child.exited, "owned session exit");
      assert.equal(session.child.signalCode, "SIGKILL");
      sockets.delete(session.socket);
      session.socket.destroy();
      active = undefined;
      closing = false;
      await wait("ticks with no owner", () => ticks(readFileSync(witness, "utf8")) >= before + 2 ? true : undefined);
      assert(same(leader) && same(worker) && same(descendant));
      const id = session.id;
      session = await start(log);
      assert.equal(session.id, id);
      await Bun.sleep(300);
      assert.equal(posts, 2);
      const polled = job(await tool(session, "Read continued ticks.", "bash_poll", { handle: initial.handle }));
      assert(polled.handle === initial.handle && polled.pid === leader.pid && polled.running && ticks(polled.output) >= before + 2);
      assert(same(leader) && same(worker));
      const killed = job(await tool(session, "Explicitly stop the fixture shell.", "bash_kill", { handle: initial.handle }));
      assert(killed.handle === initial.handle && killed.pid === leader.pid && !killed.running && Number.isInteger(killed.exit_code));
      await stopped(leader, [worker, monitor, descendant]);
    } else {
      const members = group(leader);
      assert(members.some(who => who.pid === descendant.pid && who.birth === descendant.birth));
      assert.deepEqual(metadata(state, canary, initial.handle).slice(4, 8), row.slice(4, 8));
      inject(worker, initial.handle);
      await stopped(leader, [worker, monitor, ...members]);
      const result = await tool(session, "Read the unowned shell outcome.", "bash_poll", { handle: initial.handle });
      assert(result.isError === true && typeof result.text === "string");
      const { error } = JSON.parse(result.text);
      assert(typeof error === "string" && /unknown|lost/i.test(error) && /supervis|monitor|completion|outcome/i.test(error),
        "poll did not report supervision loss");
      assert.equal(metadata(state, canary, initial.handle)[9]?.[1], -256);
    }
    assert.equal(readFileSync(launches, "utf8"), canary + "\n", "fixture command relaunched");
    assert.deepEqual(metadata(state, canary, initial.handle).slice(4, 8), row.slice(4, 8));
    closing = true;
    session.send({ type: "shutdown" });
    assert.equal(await bound(session.child.exited, "session shutdown"), 0);
    assert.equal(posts, fault === "owner" ? 6 : 4);
    assert.equal(faults.length, 0);
    return { posts, reaped: true, launches: 1 };
  } finally {
    closing = true;
    for (const socket of sockets) socket.destroy();
    try {
      writeFileSync(join(cwd, "finish-fixture"), "");
      if (owned && owned.exitCode === null && !owned.signalCode) {
        owned.kill("SIGKILL");
        await bound(owned.exited, "owned session cleanup");
      }
      const deadline = performance.now() + 3500;
      while (knownGroup && group(knownGroup).length) {
        assert(performance.now() < deadline, "fixture left an owned group");
        await Bun.sleep(10);
      }
    } finally {
      if (holdTimer) clearTimeout(holdTimer);
      provider.stop(true);
    }
  }
}
try { console.log(JSON.stringify({ owner: await scenario("owner"), worker: await scenario("worker") })); }
finally { rmSync(root, { recursive: true, force: true }); }
