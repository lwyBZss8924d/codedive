// Native CPython 3.11 execution over the real v3 session socket. No model requests.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";

const [, , supplied, interpreter, pluginDir, option, ...extra] = Bun.argv;
const shell = option === "--shell";
const extended = option === "--extended";
assert(process.platform === "linux" && process.arch === "x64" && supplied && interpreter && pluginDir &&
  [supplied, interpreter, pluginDir].every(isAbsolute) && (extended || shell || !option) && !extra.length,
  "usage: bun kernel.ts /absolute/codedive /absolute/python3.11 /absolute/plugin-dir [--extended | --shell]");
process.umask(0o077);
const binary = realpathSync(supplied), python = realpathSync(interpreter), library = realpathSync(pluginDir);
const extension = "sitecustomize.cpython-311-x86_64-linux-gnu.so", plugin = join(library, extension);
const childFolder = join(library, "child"), childName = "rlm.cpython-311-x86_64-linux-gnu.so";
assert.deepEqual(readdirSync(library).sort(), ["child", extension]);
assert.deepEqual(readdirSync(childFolder), [childName]);
assert(lstatSync(join(childFolder, childName)).isFile());
assert.equal(statSync(plugin).dev, statSync(join(childFolder, childName)).dev);
assert.equal(statSync(plugin).ino, statSync(join(childFolder, childName)).ino);
assert(lstatSync(plugin).isFile(), "native plugin must be a regular file");
const root = realpathSync(mkdtempSync("/tmp/cd-kernel-")), home = join(root, "state"), cwd = join(root, "project");
const foreign = join(root, "foreign"), faults: unknown[] = [];
const markerKeys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEDIVE_TEST_PROVIDER_MARKER"];

type Data = { event: string; text?: string; pid?: number; ename?: string; evalue?: string;
  status?: string; reason?: string; names?: string[]; traceback?: string[] };
type Frame = { type: string; text?: string; id?: string; pid?: number; turn?: number; seq?: number; data?: Data };

async function bound<T>(task: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function wait<T>(label: string, ready: () => T | undefined, ms = 6000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const result = ready();
    if (result !== undefined) return result;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}

function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function processInfo(pid: number) {
  const raw = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!raw) return;
  const end = raw.lastIndexOf(") "), fields = raw.slice(end + 2).trim().split(/\s+/);
  assert(raw.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]));
  return { pid, parent: +fields[1], birth: fields[19], state: fields[0] };
}
type Identity = NonNullable<ReturnType<typeof processInfo>>;
function image(path: string) {
  const row = statSync(path, { bigint: true });
  return row.dev + ":" + row.ino;
}
const pythonImage = image(python), clientImage = image(binary);
const live = (row: Identity | undefined) => row && !["Z", "X", "x"].includes(row.state);
const same = (row: Identity) => processInfo(row.pid)?.birth === row.birth;
function descendants(pid: number) {
  const family = new Set([pid]);
  const rows = readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).map(name => processInfo(+name))
    .filter((row): row is Identity => Boolean(live(row)));
  for (;;) {
    const count = family.size;
    for (const row of rows) if (family.has(row.parent)) family.add(row.pid);
    if (family.size === count) return rows.filter(row => row.pid !== pid && family.has(row.pid));
  }
}
function ownedKernel(pid: number, owner: number) {
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== owner);
  const kernel = processInfo(pid);
  assert(kernel && live(kernel) && image("/proc/" + pid + "/exe") === pythonImage, "started PID is not the chosen CPython");
  const monitor = processInfo(kernel.parent);
  assert(monitor && live(monitor) && monitor.parent === owner &&
    image("/proc/" + monitor.pid + "/exe") === clientImage && same(kernel), "kernel is not controlled by the owned session");
  return { kernel, monitor };
}

async function firstLine(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      assert(!done, "session exited before readiness");
      pending += decoder.decode(value, { stream: true });
      const end = pending.indexOf("\n");
      if (end >= 0) return JSON.parse(pending.slice(0, end));
      assert(pending.length < 4096, "oversized ready record");
    }
  } finally { reader.releaseLock(); }
}

function connect(path: string) {
  const socket = createConnection({ path }), decoder = new TextDecoder("utf-8", { fatal: true });
  const frames: Frame[] = [];
  let pending = "", sequence = -1;
  socket.on("error", error => faults.push(error));
  socket.on("data", (chunk: Uint8Array) => {
    try {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop()!;
      assert(pending.length < 262144, "excessive cell frame");
      for (const line of lines) {
        const row: Frame = JSON.parse(line);
        if (row.seq !== undefined) {
          assert(Number.isSafeInteger(row.seq) && (row.type === "snapshot" ? row.seq >= sequence : row.seq > sequence));
          sequence = row.seq;
        }
        if (row.type === "cell") assert(row.turn === 0 && Number.isSafeInteger(row.seq) && row.id && row.data?.event);
        frames.push(row);
      }
    } catch (error) { faults.push(error); socket.destroy(); }
  });
  const send = (fields: object) => socket.write(JSON.stringify({ type: "cell", ...fields }) + "\n");
  async function request(action: "execute" | "list_names", code?: string) {
    const from = frames.length;
    send({ action, ...(code === undefined ? {} : { code }) });
    const accepted = await wait("accepted " + action, () => frames.slice(from).find(row => row.seq === undefined));
    assert(accepted.type === "cellAccepted" && typeof accepted.id === "string" && accepted.id.length > 0);
    return accepted.id;
  }
  async function settle(id: string, status = "ok", timeout = 6000) {
    const row = await wait("settled " + id, () => frames.find(frame =>
      frame.type === "cell" && frame.id === id && frame.data?.event === "done"), timeout);
    assert.equal(row.data!.status, status, "unexpected kernel completion");
    const events = frames.filter(frame => frame.type === "cell" && frame.id === id).map(frame => frame.data!);
    assert.equal(events.filter(event => event.event === "done").length, 1);
    return { events, done: row.data! };
  }
  return { socket, frames, send, request, settle, starts: () => frames.filter(row => row.data?.event === "started") };
}
function result(events: Data[]) {
  const values = events.filter(row => row.event === "result").map(row => row.text);
  assert(values.length === 1 && typeof values[0] === "string", "expected one expression repr");
  return values[0];
}

function launch() {
  return Bun.spawn([binary, "session", "serve", "--offline", "--base-url", "http://127.0.0.1:1/v1", "--model", "fake",
    "--api-key-env", "CODEDIVE_TEST_PROVIDER_MARKER"],
    { cwd, env: { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8",
      PI_OFFLINE: "1", PYTHONPATH: foreign, ...Object.fromEntries(markerKeys.map(key => [key, "synthetic-key-presence"])) },
      stdin: "ignore", stdout: "pipe", stderr: "ignore" });
}
let host: ReturnType<typeof launch> | undefined, peer: ReturnType<typeof connect> | undefined;
let complete = false;
try {
  for (const dir of [home, cwd, foreign]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ tools: { allowShell: shell, allowEdit: extended }, cell: { python, library, deny: ["list_files"] } }), { mode: 0o600 });
  writeFileSync(join(foreign, "codedive_fixture_foreign.py"), "# synthetic module outside the project\n");
  host = launch();
  const ready = await bound(firstLine(host.stdout), "owned session readiness");
  assert(typeof ready.socket === "string" && ready.socket.length && typeof ready.id === "string" && ready.pid === host.pid);
  peer = connect(ready.socket);
  const snapshot = await wait("initial session snapshot", () => peer!.frames[0]);
  assert(snapshot.type === "snapshot" && snapshot.id === ready.id && snapshot.pid === ready.pid);
  await Bun.sleep(100);
  assert.equal(peer.starts().length, 0);
  assert(descendants(host.pid).every(row => present(() => image("/proc/" + row.pid + "/exe")) !== pythonImage),
    "Python started before the first cell");

  const first = await peer.request("execute", "fixture_counter = 41\nfixture_counter + 1");
  assert.equal(result((await peer.settle(first)).events), "42");
  assert(peer.starts().length === 1 && peer.starts()[0].id === first);
  const previous = ownedKernel(peer.starts()[0].data!.pid!, host.pid);
  const run = async (code: string, status = "ok") => {
    const id = await peer!.request("execute", code);
    return { id, ...await peer!.settle(id, status) };
  };
  const listed = await peer.settle(await peer.request("list_names"));
  assert(listed.done.names?.includes("fixture_counter"));
  const listedText = listed.events.find(row => row.event === "result")?.text;
  if (listedText !== undefined) assert.deepEqual(JSON.parse(listedText), listed.done.names);

  const output = await run('import sys\nfixture_counter += 1\nprint("out 文")\nprint("err Ω", file=sys.stderr)\nfixture_counter');
  assert.equal(output.events.filter(row => row.event === "stdout").map(row => row.text).join(""), "out 文\n");
  assert.equal(output.events.filter(row => row.event === "stderr").map(row => row.text).join(""), "err Ω\n");
  assert.equal(result(output.events), "42");
  assert.equal(result((await run('"quoted fixture 文"')).events), "'quoted fixture 文'");
  assert.equal(result((await run("import asyncio\nawait asyncio.sleep(0.02, result=fixture_counter)")).events), "42");
  const failure = await run('line_one = 1\nraise ValueError("synthetic trace location")', "error");
  const error = failure.events.find(row => row.event === "error");
  assert(error?.ename === "ValueError" && error.evalue?.includes("synthetic trace location") &&
    Array.isArray(error.traceback) && /<cell-\d+>/.test(error.traceback.join("")) &&
    /\bline 2\b/.test(error.traceback.join("")) && error.traceback.join("").includes('raise ValueError("synthetic trace location")'),
    "missing cell source traceback");
  assert.equal(result((await run("__codedive_cell_result__ = 40\n7")).events), "7");
  assert(!(await run("None")).events.some(row => row.event === "result"));
  assert.equal(result((await run("(__codedive_cell_result__, _)")).events), "(40, 7)");
  const invalid = await run("fixture_counter = 999\ndef broken(:\n    pass", "error");
  const problem = invalid.events.find(event => event.ename === "SyntaxError");
  assert(problem?.traceback?.join("").includes("def broken(") && !problem.traceback.join("").includes("ast.py"));
  assert.equal(result((await run("fixture_counter")).events), "42");
  assert.equal(result((await run("import rlm\n(await rlm.host_request('echo', {'text':'a界', 'type':'list_files'}))['text']")).events), "'a界'");
  const blocked = await run("await rlm.host_request('list_files')", "error");
  assert(blocked.events.some(row => row.ename === "RuntimeError" && row.evalue?.includes("deny:list_files")));
  writeFileSync(join(cwd, "synthetic.txt"), "unrelated text synthetic-key-presence");
  const protectedReply = await run("await rlm.host_request('read_file', {'path':'synthetic.txt'})", "error");
  assert(protectedReply.events.some(row => row.ename === "RuntimeError" && row.evalue?.includes("credential in host reply")));
  assert(!JSON.stringify(protectedReply.events).includes("synthetic-key-presence"));
  if (shell) {
    const checks = await peer.request("execute", "import copy, pickle\n" +
      "successes = 0\nfor k in range(200):\n" +
      "    received = await bash('printf command-' + str(k))\n" +
      "    check = pickle.loads(pickle.dumps(copy.deepcopy(received)))\n" +
      "    if check.output == 'command-' + str(k) and check.exit_code == 0 and not check.running:\n" +
      "        successes += 1\nsuccesses");
    assert.equal(result((await peer.settle(checks, "ok", 85000)).events), "200");
    const active = await run("import asyncio, rlm\n" +
      "handle = rlm.bash('echo CHILD; sleep 20')\nwhile 'CHILD' not in handle.output(): await asyncio.sleep(.01)\n" +
      "(handle.running, handle.poll(), handle.pid > 0)");
    assert.equal(result(active.events), "(True, None, True)");
    const ended = await peer.request("execute", "handle.kill()\n(handle.running, handle.poll().output)");
    assert.equal(result((await peer.settle(ended, "ok", 8000)).events), "(False, 'CHILD\\n')");
    console.log(JSON.stringify({ shell_commands: 200, copied_and_pickled: 200, killed: 1 }));
  } else {
    assert.equal(result((await run("'bash' in globals() or hasattr(rlm,'bash')")).events), "False");
    const disabled = await run("await rlm.host_request('bash', {'command':'echo no'})", "error");
    assert(disabled.events.some(row => row.ename === "RuntimeError" && row.evalue?.includes("disabled")));
  }
  const marker = await run("from rlm.repl import emit\nemit({'text/plain': 'visible'})");
  assert.deepEqual(marker.events.map(event => event.event), ["display", "done"]);
  assert.equal(result((await run("import threading\n" +
    "def deep(n):\n    if n:\n        return deep(n-1)\n    print('thread-owned')\n" +
    "workers = [threading.Thread(target=deep, args=(128,)) for _ in range(2)]\n" +
    "for t in workers:\n    t.start()\nfor t in workers:\n    t.join()\n" +
    "all(not t.is_alive() for t in workers)")).events), "True");

  const late = await run("async def report_late():\n    await asyncio.sleep(.05)\n    print('earlier output')\n" +
    "    emit({'text/plain':'earlier display'})\nprior = asyncio.create_task(report_late())");
  assert.equal(late.done.status, "ok");
  const seen = await run("await asyncio.sleep(.15)\nprint('later output')");
  assert.equal(seen.events.filter(row => row.event === "stdout").map(row => row.text).join(""), "later output\n");
  assert(!JSON.stringify(seen).includes("earlier"));
  if (extended) {
    writeFileSync(join(cwd, "sample.txt"), "first\nsecond\n");
    const mark = peer.frames.length;
    await run("with open('sample.txt', encoding='utf-8') as file:\n    assert file.read().endswith('second\\n')\n" +
      "edited = await edit('sample.txt', 'second', 'changed')");
    const notice = await wait("numbered edit preview", () => peer!.frames.slice(mark).find(r => r.type === "fileDiff"));
    assert(notice.text?.includes("-2 second\n+2 changed"));
    assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "first\nchanged\n");
    await run("await edit('sample.txt', 'absent', 'no change')", "error");
    assert.equal(peer.frames.slice(mark).filter(r => r.type === "fileDiff").length, 1);
    console.log("PASS numbered file preview, no replay or preview on refusal");
    // Every child immediately execs a separate program. A multithreaded
    // fork child must not reenter the extension before exec.
    const spawn = await peer.request("execute", "import os\ncompleted = 0\nfor attempt in range(1000):\n" +
      "    worker = os.posix_spawn('/bin/true', ['true'], {})\n" +
      "    if os.waitpid(worker, 0) == (worker, 0):\n        completed += 1\ncompleted");
    assert.equal(result((await peer.settle(spawn, "ok", 90000)).events), "1000");
    assert.equal(result((await run("fixture_counter")).events), "42");
  }

  const environment = await run("import os, sys, importlib.util\n" +
    "(sys.version_info[:2] == (3, 11), os.getcwd() == " + JSON.stringify(cwd) + ", " + JSON.stringify(foreign) + " in sys.path" +
    ', importlib.util.find_spec("codedive_fixture_foreign") is not None, any(k in os.environ for k in ' +
    JSON.stringify(markerKeys) + "), os.environ.get('PYTHONPATH') == " + JSON.stringify(childFolder) + ")");
  assert.equal(result(environment.events), "(True, True, False, False, False, True)");
  const childScript = [
    "import copy, os, pickle, rlm, sys",
    "assert os.path.samefile(rlm.__file__, " + JSON.stringify(join(childFolder, childName)) + ")",
    "assert 'sitecustomize' not in sys.modules",
    "assert not os.path.exists('/proc/self/fd/3')",
    "value = pickle.loads(sys.stdin.buffer.read())",
    "assert type(value) is rlm.BashResult and value == copy.deepcopy(value)",
    "assert value.exit_code == 3 and value.output == 'child-value' and not value.running",
    "try: rlm.host_request_sync('echo', {'text':'outside'})",
    "except RuntimeError as e: assert 'no active' in str(e)",
    "else: raise AssertionError('child obtained session access')",
    "print('OK')",
  ].join("\n");
  const childImport = await run("import subprocess, pickle, shutil, rlm\n" +
    (shell ? "value = await bash('printf child-value; exit 3')\n" : "value = rlm.BashResult(3, 'child-value', 0.1)\n") +
    "exe = shutil.which('python') or sys.executable\n" +
    "assert os.path.samefile(exe, sys.executable)\n" +
    "child = subprocess.run([exe, '-c', " + JSON.stringify(childScript) +
    "], input=pickle.dumps(value), capture_output=True, timeout=5)\n" +
    "assert child.returncode == 0, child.stderr\nchild.stdout.decode().strip()");
  assert.equal(result(childImport.events), "'OK'");
  assert.equal(result((await run("os.getpid()")).events), String(previous.kernel.pid));

  await run("import signal\nsignal.signal(signal.SIGINT, signal.SIG_IGN)");
  for (const [i, kind] of ["sleep", "loop", "sleep", "loop", "await"].entries()) {
    const file = "interrupt-" + i + ".ready", witness = join(cwd, file);
    const blocking = kind === "await" ? "await asyncio.sleep(12)" : kind === "sleep" ? "time.sleep(12)" : "end = time.monotonic() + 12\nwhile time.monotonic() < end:\n    pass";
    const id = await peer.request("execute", "import time\nwith open(" + JSON.stringify(file) +
      ', "w", encoding="utf-8") as witness:\n    witness.write("armed\\n")\n' + blocking + "\nfixture_counter = 999");
    await wait("active Python " + kind, () =>
      existsSync(witness) && readFileSync(witness, "utf8") === "armed\n" ? true : undefined);
    await Bun.sleep(30);
    assert(!peer.frames.some(row => row.id === id && row.data?.event === "done"), "cell ended before interruption");
    const at = peer.frames.length;
    peer.send({ action: "interrupt", id });
    const ack = await wait("interrupt acknowledgement", () => peer!.frames.slice(at).find(row => row.seq === undefined));
    assert(ack.type === "cellInterrupt" && ack.id === id);
    const stopped = await peer.settle(id, "error");
    assert(stopped.events.some(row => row.event === "error" && row.ename === "KeyboardInterrupt") &&
      same(previous.kernel) && peer.starts().length === 1, "interrupt discarded the original kernel");
    assert.equal(result((await run("fixture_counter")).events), "42");
  }

  for (let i = 0; i < 130; i++) {
    const values = await run("v" + i + "a, v" + i + "b, v" + i + "c, v" + i + "d = 1,2,3,4\n" + i);
    assert.equal(result(values.events), String(i));
  }
  const stored = (await peer.settle(await peer.request("list_names"))).done;
  assert.equal(stored.names?.filter(name => /^v\d+[abcd]$/.test(name)).length, 520);
  assert.equal(result((await run("v0a + v129d + 37")).events), "42");
  assert(same(previous.kernel) && live(processInfo(previous.kernel.pid)));
  // A descendant retaining fd 3 defeats EOF-only death detection. Wait
  // until the actual child is present before letting the interpreter die.
  let leased: Identity | undefined;
  if (shell) {
    const output = await run("busy = bash('sleep 25')\nbusy.pid");
    leased = processInfo(Number(result(output.events)));
    assert(leased && live(leased) && descendants(host.pid).some(child => child.pid === leased?.pid &&
      child.birth === leased.birth), "missing supervised command before crash");
  }
  const doomed = await peer.request("execute", "import subprocess, time, os\n" +
    "helper = subprocess.Popen(['/bin/sleep', '12'], pass_fds=(3,))\n" +
    "with open('live.pid', 'w') as report:\n    report.write(str(helper.pid) + '\\n')\n" +
    "while not os.path.exists('crash-now'):\n    time.sleep(0.005)\n" +
    "with open('attempts', 'a') as report:\n    report.write('once\\n')\nos._exit(73)");
  const descendant = await wait("fixture descendant holds cell channel", () => {
    const pid = Number(present(() => readFileSync(join(cwd, "live.pid"), "utf8")));
    if (!Number.isSafeInteger(pid) || pid <= 1) return;
    const child = processInfo(pid);
    if (!child || !live(child) || child.parent !== previous.kernel.pid) return;
    if (image("/proc/" + pid + "/fd/3") === image("/proc/" + previous.kernel.pid + "/fd/3")) return child;
  });
  const trigger = performance.now();
  writeFileSync(join(cwd, "crash-now"), "go");
  const lost = await peer.settle(doomed, "error");
  assert(lost.done.reason?.includes("new interpreter without the previous variables"));
  const detected = Math.round(performance.now() - trigger);
  assert(detected < 1000, "worker missed direct interpreter exit with an inherited stream");
  await wait("descendant reaped", () => !same(descendant) ? true : undefined);
  if (leased) {
    const job = leased;
    await wait("shell job of crashed interpreter was reaped", () => !same(job) || undefined, 7000);
  }
  await wait("crashed original Python process reaped", () => !same(previous.kernel) ? true : undefined);
  assert.equal(peer.starts().length, 1, "kernel restarted without a fresh request");
  const fresh = await peer.request("list_names"), reset = await peer.settle(fresh);
  assert(Array.isArray(reset.done.names) && !reset.done.names.includes("fixture_counter"));
  assert(peer.starts().length === 2 && peer.starts()[1].id === fresh);
  const replacement = ownedKernel(peer.starts()[1].data!.pid!, host.pid);
  assert.notEqual(replacement.kernel.pid, previous.kernel.pid, "kernel PID did not change after crash");
  assert.equal(result((await run("replacement_value = 7\nreplacement_value * 6")).events), "42");
  assert.equal(peer.starts().length, 2);
  assert.equal(readFileSync(join(cwd, "attempts"), "utf8"), "once\n", "crashed cell was replayed");
  const owned = [previous.kernel, previous.monitor, replacement.kernel, replacement.monitor];
  if (extended) {
    const stuck = await peer.request("execute", "import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\n" +
      "with open('ignoring', 'w') as report:\n    report.write('ready')\ntime.sleep(15)");
    await wait("cell ignoring SIGINT", () => present(() => readFileSync(join(cwd, "ignoring"), "utf8")) === "ready" || undefined);
    const started = performance.now();
    peer.send({ action: "interrupt", id: stuck });
    await peer.settle(stuck, "error");
    const delay = Math.round(performance.now() - started);
    assert(delay >= 700 && delay < 3000, "uncooperative cell must lose its controller after the grace period");
    await wait("stuck interpreter reaped", () => !same(replacement.kernel) || undefined);
    assert.equal(peer.starts().length, 2, "forced retirement cannot replay a command");
    assert.equal(result((await run("6*7")).events), "42");
    assert.equal(peer.starts().length, 3);
    const after = ownedKernel(peer.starts()[2].data!.pid!, host.pid);
    owned.push(after.kernel, after.monitor);
    console.log(JSON.stringify({ spawned_and_reaped: 1000, retirement_ms: delay }));
  }
  peer.socket.write('{"type":"shutdown"}\n');
  assert.equal(await bound(host.exited, "normal session shutdown"), 0);
  assert(!host.signalCode);
  await wait("owned interpreter generations and monitors reaped", () =>
    owned.every(row => !same(row)) ? true : undefined);
  if (faults.length) throw faults[0];
  complete = true;
  console.log(JSON.stringify({ generations: peer.starts().length, repeated_interrupts: 5, retained_value: 42, retained_variables: 520, retired_shell: !!leased, inherited_fd_exit_ms: detected }));
} finally {
  try {
    if (!complete && host?.exitCode === null && !host.signalCode) {
      if (peer?.socket.writable) peer.socket.write('{"type":"shutdown"}\n');
      await bound(host.exited, "graceful fixture closeout", 1500).catch(() => {});
      if (host.exitCode === null && !host.signalCode) host.kill("SIGTERM");
      try { await bound(host.exited, "owned session closeout", 2500); }
      catch {
        if (host.exitCode === null && !host.signalCode) host.kill("SIGKILL");
        await bound(host.exited, "owned session reaping", 2500);
      }
    }
  } finally {
    peer?.socket.destroy();
    host?.unref();
    if (complete) rmSync(root, { recursive: true, force: true });
  }
}
