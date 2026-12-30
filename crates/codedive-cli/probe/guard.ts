// Standalone Linux x86-64 PTY fixture for the Codedive screen guard.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

const [, , binary, option, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.arch === "x64" && binary && isAbsolute(binary) &&
  (!option || option === "--extended") && !extra.length, "usage: bun guard.ts /absolute/client [--extended]");
const c = dlopen("libc.so.6", {
  pidfd_open: { args: ["i32", "u32"], returns: "i32" },
  pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
});
const root = realpathSync(mkdtempSync("/tmp/cd-guard-")), state = join(root, "state");
const home = join(root, "home"), socket = join(state, "door.sock"), flag = join(root, "FLAG");
const wrapper = join(root, "run-ui.sh");
const shellPrompt = "fixture-shell> ", model = "mock", heldPrompt = "fixture held response";
const release = Promise.withResolvers<void>(), encoder = new TextEncoder(), faults: unknown[] = [];
const env = { HOME: home, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root, PI_OFFLINE: "1",
  PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color", PS1: shellPrompt, PS2: "fixture-cont> ",
  HISTFILE: "/dev/null", ENV: "/dev/null", INPUTRC: join(root, "inputrc") };

function present<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function proc(pid: number) {
  const stat = present(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (stat === undefined) return;
  const end = stat.lastIndexOf(") "), fields = stat.slice(end + 2).trim().split(/\s+/);
  assert(stat.startsWith(pid + " (") && end > 0 && /^\d+$/.test(fields[19]), "invalid proc stat");
  return { pid, state: fields[0], parent: +fields[1], group: +fields[2], session: +fields[3],
    tty: +fields[4], foreground: +fields[5], start: fields[19] };
}
type Identity = NonNullable<ReturnType<typeof proc>>;
const live = (row: Identity | undefined) => !!row && !["Z", "X", "x"].includes(row.state);
function image(path: string) {
  const row = statSync(path, { bigint: true });
  return row.dev + ":" + row.ino;
}
const productImage = image(binary);
const productArgs = ["--socket", socket, "ui", state, "--local"];
const same = (known: Identity) => proc(known.pid)?.start === known.start;

function signal(target: Identity, number: number) {
  assert(target.pid > 1 && target.pid !== process.pid && target.tty !== 0);
  const fd = c.symbols.pidfd_open(target.pid, 0);
  assert(fd >= 0, "could not open the owned process pidfd");
  try {
    assert(same(target) && present(() => image("/proc/" + target.pid + "/exe")) === productImage,
      "screen or guard identity changed before signal");
    assert.equal(c.symbols.pidfd_send_signal(fd, number, null, 0), 0, "owned signal failed");
  } finally { c.symbols.close(fd); }
}

function discover(owner: Identity, args: string[]) {
  const members = readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).map(name => proc(+name))
    .filter((row): row is Identity => !!row && live(row) && row.session === owner.session && row.tty === owner.tty);
  const product = members.flatMap(row => {
    if (present(() => image("/proc/" + row.pid + "/exe")) !== productImage) return [];
    const argv = present(() => readFileSync("/proc/" + row.pid + "/cmdline", "utf8"))?.split("\0").slice(1, -1);
    return argv && same(row) ? [{ row, argv }] : [];
  });
  const guards = product.filter(entry => entry.argv.length === args.length && entry.argv.every((arg, i) => arg === args[i]));
  if (!guards.length) return;
  assert.equal(guards.length, 1);
  const guard = guards[0].row;
  const screens = product.filter(entry => entry.row.parent === guard.pid && entry.argv[0] === "__screen");
  if (!screens.length) return;
  assert.equal(screens.length, 1);
  return { guard, screen: screens[0].row };
}

async function wait<T>(label: string, check: () => T | undefined, ms = 7000): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    if (faults.length) throw faults[0];
    const result = check();
    if (result !== undefined) return result;
    assert(performance.now() < until, label + " timed out");
    await Bun.sleep(6);
  }
}

async function bounded<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function modes(output: string) {
  const result = new Map<number, boolean>();
  for (const match of output.matchAll(/\x1b\[\?([0-9;]+)([hl])/g)) {
    for (const code of match[1].split(";")) result.set(+code, match[2] === "h");
  }
  return result;
}

function flags(shell: number) {
  return [0, 1, 2].map(fd => {
    const info = readFileSync("/proc/" + shell + "/fdinfo/" + fd, "utf8");
    const word = /^flags:\s*([0-7]+)$/m.exec(info)?.[1];
    assert(word, "missing terminal descriptor flags");
    return word;
  });
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const nonblockingRunner = [
  'const argv = JSON.parse(Bun.argv.at(-1));',
  'const {dlopen} = await import("bun:ffi");',
  'const c = dlopen("libc.so.6", {fcntl:{args:["i32","i32","i32"],returns:"i32"}});',
  'const fd = c.symbols.fcntl, previous = fd(0,3,0), requested = previous | 2048;',
  'if (previous < 0 || fd(0,4,requested) !== 0) process.exit(74);',
  'let status;',
  'try {',
  '  const child = Bun.spawn(argv,{stdin:"inherit",stdout:"inherit",stderr:"inherit"});',
  '  status = await child.exited;',
  '  if (fd(0,3,0) !== requested) status = 75;',
  '} finally { if (fd(0,4,previous) !== 0) status = 76; c.close(); }',
  'process.exit(status);',
].join("\n");
type Profile = { path: string; wrapped?: boolean };
let worker: { activeSessionId: string; pid: number } | undefined;

// An exited terminal intentionally leaves the worker live. Reattach to
// this same worker for every signal case and verify its identity.
async function assertSession() {
  const list = Bun.spawn([binary, "--socket", socket, "list", "--json"],
    { env, cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 4500 });
  const [code, body, err] = await Promise.all([list.exited, new Response(list.stdout).text(),
    new Response(list.stderr).text()]);
  assert.equal(code, 0, err);
  const { sessions } = JSON.parse(body);
  assert.equal(sessions.length, 1);
  const { activeSessionId, pid } = sessions[0];
  assert(activeSessionId && pid > 1);
  if (worker) assert.deepEqual({ activeSessionId, pid }, worker);
  else worker = { activeSessionId, pid };
}
type Action = { kind: "quit" | "suspend" | "paste" | "nonblocking" } | { kind: "signal"; side: "guard" | "screen"; number: number };

async function exercise(profile: Profile, action: Action, port: number) {
  let output = "";
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({
    rows: 24, cols: 96,
    data(_, bytes) {
      output += decoder.decode(bytes, { stream: true });
      if (output.length > 4 * 1024 * 1024) {
        faults.push(new Error("excess fixture terminal output"));
        output = output.slice(-65536);
      }
    },
  });
  const args = [...productArgs, String(port), "--model", model];
  if (worker) args.push("--resume", worker.activeSessionId);
  const command = action.kind === "nonblocking" ?
    [process.execPath, "-e", nonblockingRunner, JSON.stringify([binary, ...args])] :
    profile.wrapped ? [wrapper, binary, ...args] : [binary, ...args];
  // Bun supplies the PTY, setsid gives this fresh shell job control.
  const shell = Bun.spawn(["/usr/bin/setsid", "--ctty", profile.path,
    ...(basename(profile.path) === "bash" ? ["--noprofile", "--norc"] : []), "-i"],
    { env, cwd: root, terminal });
  let targets: ReturnType<typeof discover>;

  async function write(input: string) {
    terminal.write(encoder.encode(input));
    await Bun.sleep(1);
  }

  async function proof(label: string) {
    const from = output.length;
    await write("rc=$?; printf '\\nCD_GUARD_%s %s\\n' " + label +
      ' "$rc"; stty -g; stty -a; printf \'\\nCD_GUARD_%s_END\\n\' ' + label + "\n");
    return await wait("shell restored and stty proof", () => {
      const text = output.slice(from).replace(/\r/g, ""), prefix = "\nCD_GUARD_" + label + " ";
      const start = text.indexOf(prefix), end = text.indexOf("\nCD_GUARD_" + label + "_END\n");
      if (start < 0 || end < 0 || !text.slice(end).includes(shellPrompt)) return;
      const [status, exact, ...readable] = text.slice(start + prefix.length, end).trimEnd().split("\n");
      const description = readable.join("\n");
      assert(/^\d+$/.test(status) && /^[\da-f:]+$/i.test(exact) &&
        /(?:^|[\s;])icanon(?=$|[\s;])/.test(description) && /(?:^|[\s;])echo(?=$|[\s;])/.test(description),
        "invalid shell terminal proof");
      return { status: +status, exact, readable: description, flags: flags(shell.pid) };
    });
  }

  async function screen(from: number) {
    await wait("alternate screen, bracketed paste and input prompt", () => {
      const sample = output.slice(from), state = modes(sample);
      return state.get(1049) && state.get(2004) && sample.includes("ready>") ? true : undefined;
    });
  }

  async function restored(from: number) {
    await wait("shell prompt after screen interruption", () => output.indexOf(shellPrompt, from) >= 0 ? true : undefined);
    const state = modes(output.slice(from));
    assert(state.get(1049) === false && state.get(2004) === false && state.get(25) === true, "screen restore sequences missing");
  }

  function equalModes(before: Awaited<ReturnType<typeof proof>>, after: Awaited<ReturnType<typeof proof>>) {
    assert.deepEqual({ ...after, status: 0 }, { ...before, status: 0 }, "shell termios or descriptor flags changed");
  }

  try {
    await wait("interactive shell prompt", () => output.includes(shellPrompt) ? true : undefined);
    const owner = proc(shell.pid);
    assert(owner && owner.tty !== 0 && owner.session === owner.pid && owner.foreground === owner.group,
      "fixture requires native controlling terminal job control");
    await write("ulimit -c 0; stty icanon echo\n");
    const before = await proof("BEFORE");
    const entering = output.length;
    await write(command.map(quote).join(" ") + "\n");
    await screen(entering);
    targets = await wait("owned guard and private __screen process", () => discover(owner, args));
    const fg = proc(shell.pid)?.foreground;
    assert(fg === targets.guard.group || fg === targets.screen.group);
    let expected = 0, from = output.length;

    if (action.kind === "suspend") {
      await write("\x1a");
      await restored(from);
      equalModes(before, await proof("STOPPED"));
      const resuming = output.length;
      await write("fg\n");
      await screen(resuming);
      assert(same(targets.guard) && same(targets.screen), "fg replaced a process instead of resuming it");
      from = output.length;
      await write("\x04");
    } else if (action.kind === "quit" || action.kind === "nonblocking") {
      await write("\x04");
    } else if (action.kind === "signal") {
      signal(targets[action.side], action.number);
      expected = 128 + action.number;
    } else {
      await write(heldPrompt + "\r");
      await wait("held synthetic provider request", () => posts === 1 ? true : undefined);
      const tail = "\n/usr/bin/touch " + quote(flag) + "\n";
      await write("\x1b[200~" + "x".repeat(12000 - encoder.encode(tail).length));
      signal(targets.screen, 19);
      await wait("only screen stopped before unread paste tail", () => proc(targets!.screen.pid)?.state === "T" ? true : undefined);
      assert(proc(targets.guard.pid)?.state !== "T" && output.indexOf(shellPrompt, from) < 0 &&
        modes(output.slice(entering)).get(2004),
        "paste-reader stop already returned control to the shell");
      await write(tail + "\x1b[201~");
      from = output.length;
      signal(targets.screen, 9);
      expected = 137;
    }

    await restored(from);
    const after = await proof("AFTER");
    assert.equal(after.status, expected, basename(profile.path) + " restored shell status");
    equalModes(before, after);
    if (action.kind === "paste") assert(!existsSync(flag), "unread paste escaped into the shell");
    await wait("guard and screen reaped", () => !same(targets!.guard) && !same(targets!.screen) ? true : undefined);
    await write("exit 0\n");
    assert.equal(await bounded(shell.exited, 2500, "normal shell exit"), 0);
    await assertSession();
  } finally {
    try {
      for (const target of [targets?.screen, targets?.guard]) {
        if (target && same(target) && live(proc(target.pid))) signal(target, 9);
      }
    } finally {
      terminal.close();
      if (shell.exitCode === null && !shell.signalCode) shell.kill("SIGKILL");
      try { await bounded(shell.exited, 2500, "owned shell closeout"); } finally { shell.unref(); }
    }
  }
}

let posts = 0, server: ReturnType<typeof Bun.serve> | undefined, passed = false, cases = 0;
const profiles: Profile[] = ["/bin/bash", "/bin/dash"].filter(existsSync).map(path => ({ path }));
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const frame = (text: string, finish_reason: string | null) =>
  data({ id: "fixture-guard", model, choices: [{ index: 0, delta: { content: text }, finish_reason }] });
try {
  assert(profiles.length && existsSync("/usr/bin/touch"), "fixture needs bash or dash and touch");
  for (const dir of [state, home]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(env.INPUTRC, "set enable-bracketed-paste off\nset bell-style none\n");
  if (option === "--extended") writeFileSync(wrapper, '#!/bin/sh\n"$@"\nrc=$?\nexit "$rc"\n', { mode: 0o700 });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(request) {
    try {
      assert(request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions" &&
        !request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json(), last = body.messages.at(-1);
      const prompt = Array.isArray(last.content) ? last.content.map(part => part?.text ?? "").join("") : last.content;
      assert(body.model === model && body.stream === true && last.role === "user" &&
        prompt === heldPrompt && posts === 0, "unexpected fixture model request");
      posts++;
      let partial = true;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (partial) { partial = false; controller.enqueue(encoder.encode(frame("held", null))); return; }
          await release.promise;
          controller.enqueue(encoder.encode(frame(" complete", null) + frame("", "stop") + "data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });

  if (option === "--extended") profiles.push({ path: profiles[0].path, wrapped: true });
  for (const profile of profiles) {
    console.log("run", profile.wrapped ? "script" : profile.path, "prior cases", cases);
    await exercise(profile, { kind: "quit" }, server.port); cases++;
    await exercise(profile, { kind: "signal", side: "screen", number: 9 }, server.port); cases++;
    for (const number of [1, 2, 3, 15]) for (const side of ["guard", "screen"] as const) {
      await exercise(profile, { kind: "signal", side, number }, server.port); cases++;
    }
    if (!profile.wrapped) { await exercise(profile, { kind: "suspend" }, server.port); cases++; }
  }
  if (option === "--extended") { await exercise(profiles[0], { kind: "nonblocking" }, server.port); cases++; }
  await exercise(profiles[0], { kind: "paste" }, server.port); cases++;
  assert.equal(posts, 1);
  assert(!existsSync(flag));
  passed = true;
} finally {
  release.resolve();
  let shut = !server;
  try {
    if (server) {
      const child = Bun.spawn([binary, "--socket", socket, "shutdown", "--force"],
        { env, cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try { shut = await bounded(child.exited, 5000, "door shutdown") === 0 && !child.signalCode; }
      finally {
        if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
        try { await bounded(child.exited, 2500, "owned shutdown closeout"); } finally { child.unref(); }
      }
    }
  } finally {
    try { if (server) await bounded(Promise.resolve(server.stop(true)), 2000, "loopback closeout"); }
    finally {
      c.close();
      if (shut) rmSync(root, { recursive: true, force: true });
      else if (passed) assert.fail("door shutdown unconfirmed; retained private fixture state");
    }
  }
}
if (faults.length) throw faults[0];
console.log(JSON.stringify({ cases, shells: profiles.filter(row => !row.wrapped).map(row => basename(row.path)),
  via_script: option === "--extended", inherited_nonblocking: option === "--extended",
  held_posts: posts, unread_paste_flag: false }));
