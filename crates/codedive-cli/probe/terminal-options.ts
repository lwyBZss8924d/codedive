// Synthetic providers bind loopback only. The manager and all clients use a private state directory.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";

const [, , bin, only, ...extra] = Bun.argv;
assert(process.platform === "linux" && bin && isAbsolute(bin) && !extra.length &&
  (!only || ["route", "draft", "margin", "fallback"].includes(only)), "usage: bun terminal-options.ts /absolute/codedive [route|draft|margin|fallback]");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-options-"));
const home = join(root, "home"), state = join(home, ".codedive"), socket = join(state, "door.sock");
const env: Record<string, string> = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", TERM: "xterm-256color" };
const args = (...words: string[]) => [bin, "--socket", socket, ...words];
const posts: string[] = [], faults: unknown[] = [];
const live = (p: Bun.Subprocess) => p.exitCode === null && p.signalCode === null;
const screens: ReturnType<typeof open>[] = [];
let manager: Bun.Subprocess | undefined, conflicts = 0;
async function wait(label: string, ready: () => boolean) {
  const end = performance.now() + 6000;
  while (!ready()) {
    if (faults.length) throw faults[0];
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(8);
  }
}
function server(name: string) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(req) {
    try {
      const body = await req.json(), last = body.messages.at(-1);
      assert.equal(req.method, "POST");
      assert(!req.headers.has("authorization"));
      assert.equal(last.role, "user");
      posts.push(JSON.stringify([name, body.model, last.content]));
      const event = { choices: [{ index: 0, delta: { content: "reply-" + posts.length }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response(null, { status: 400 }); }
  } });
}
async function control(...words: string[]) {
  const child = Bun.spawn(args(...words), { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => { if (live(child)) child.kill("SIGKILL"); }, 8000);
  try {
    const output = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0);
    return JSON.parse(output);
  } finally { clearTimeout(timer); }
}
function open(options: string[]) {
  let text = "", size = 0;
  const screen = new TerminalScreen(frame => { text = frame; });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    try {
      size += bytes.length;
      assert(size < 512 * 1024);
      screen.write(bytes, reply => term.write(reply));
    } catch (e) { faults.push(e); }
  } });
  const child = Bun.spawn(args("ui", state, "--sync", ...options), { cwd: root, env, terminal });
  return {
    child, terminal, frame: () => text,
    send(keys: string) { screen.input(); terminal.write(keys); },
    seen: (label: string, test: (view: string) => boolean) => wait(label, () => {
      assert(live(child), label + " exited early");
      return test(text);
    }),
    async close() {
      terminal.write("\x01\x0b\x04");
      await wait("normal detach", () => child.exitCode === 0);
    },
  };
}
const first = server("first"), second = server("second");
const initial = ["--model", "first", "--local", String(first.port)];
const start = async (options: string[]) => {
  manager = Bun.spawn(args("serve", state, ...options), { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  await wait("manager startup", () => live(manager!) && existsSync(socket));
  assert.equal((await control("list", "--json")).pid, manager.pid);
};
const stop = async () => {
  await control("shutdown", "--force");
  await wait("manager exit", () => manager!.exitCode === 0);
};
const one = async (options: string[]) => {
  const screen = open(options);
  screens.push(screen);
  await screen.seen("initial frame", f => /^(opening|ready|offline)>/m.test(f));
  return screen;
};
async function refuse(options: string[]) {
  const before = posts.length;
  const ui = await one(options);
  ui.send("do not route\r");
  await ui.seen("profile refusal", frame => (frame.includes("offline>") && frame.includes("do not route")) || posts.length > before);
  assert(ui.frame().includes("settings conflict"), "missing conflict " + options[0] + " " + ui.frame().slice(-370));
  assert.equal(posts.length, before, "a conflicting terminal sent a provider request");
  assert(!ui.frame().includes("ready>"));
  await ui.close();
  conflicts++;
}
async function fallback() {
  env.HOME = home;
  delete env.CODEDIVE_HOME;
  const profile = join(home, ".prime/agent"), settings = join(profile, "settings.json");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const original = { defaultProvider: "fixture", defaultModel: "first", unrelated: 17 };
  writeFileSync(settings, JSON.stringify(original));
  writeFileSync(join(profile, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-completions", baseUrl: first.url.origin + "/v1", models: [{ id: "first" }, { id: "second" }],
  } } }));
  const before = posts.length;
  await start(["--offline"]);
  const ui = await one(["--offline"]);
  await ui.seen("fallback startup", f => f.includes("ready>"));
  ui.send("/settings\r");
  await ui.seen("initial setting", f => /Quiet startup\s+false/.test(f));
  ui.send("\r");
  await ui.seen("toggled setting", f => /Quiet startup\s+true/.test(f));
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { ...original, quietStartup: true });
  assert(!existsSync(join(state, "settings.json")), "partial user settings would shadow the fallback");
  ui.send("\x1b");
  await ui.seen("closed settings", f => f.includes("ready>") && !f.includes("Quiet startup"));
  await ui.close();
  await stop();

  // A new manager and terminal must resolve the same catalog without any model flags.
  await start(["--offline"]);
  const fresh = await one(["--offline"]);
  await fresh.seen("restart with saved profile", f => f.includes("ready>"));
  fresh.send("/model\r");
  await fresh.seen("fallback catalog", f => f.includes("fixture/first") && f.includes("fixture/second"));
  fresh.send("second\r");
  await fresh.seen("worker accepted fallback model", f => f.includes("Saved preferences for second"));
  const saved = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(saved.defaultModel, "second");
  assert.equal(saved.quietStartup, true);
  assert(!existsSync(join(state, "settings.json")) && !existsSync(join(profile, "sessions")));
  assert.equal(posts.length, before);
  assert(existsSync(join(state, "sessions")));
  await fresh.close();
  await stop();
}
async function terminalOptions() {
  await start(initial);
  if (!only || only === "route") {
    await refuse(["--model", "second"]);
    await refuse(["--local", String(second.port), "--model", "first"]);
    assert.deepEqual((await control("list", "--json")).sessions, []);
  }
  const ui = await one(["--local", String(first.port), "--model", "first"]);
  await ui.seen("compatible options", f => f.includes("ready>"));
  if (!only || only === "margin") {
    const digits = "7".repeat(113);
    ui.send("\x1b[200~" + digits + "\nX\x1b[201~");
    await ui.seen("full line", f => f.includes("ready> " + digits + "\nX"));
    ui.send("\x1b[D\x1b[D");
    await Bun.sleep(95);
    assert(live(ui.child), "newline at the margin closed the screen");
    ui.send("A");
    await ui.seen("cursor before newline", f => f.includes(digits + "\nA\nX"));
    ui.send("\x1b[1;5F\x15\x7f\x15");
    await ui.seen("clear multiline draft", f => /^ready>$/m.test(f) && !f.includes(digits));
  }
  if (!only || only === "draft") {
    ui.send("hello\\\r");
    await ui.seen("first answer", f => f.includes("reply-1") && /^idle/m.test(f));
    ui.send("B\r");
    await ui.seen("second answer", f => f.includes("reply-2") && /^idle/m.test(f));
    assert.deepEqual(posts, ["hello\\", "B"].map(s => JSON.stringify(["first", "first", s])));
  }
  await ui.close();
  if (!only || only === "route") {
    const list = (await control("list", "--json")).sessions;
    assert.equal(list.length, 1);
    const id = list[0].activeSessionId;
    // No provider, thinking or system option is pinned on the manager.
    // The live worker must independently validate the requested values.
    for (const pair of [["--provider", "other"], ["--system-prompt", "other"], ["--thinking", "high"]]) {
      await refuse(["--resume", id, ...pair]);
    }
    assert.equal((await control("list", "--json")).sessions.length, 1);
    await stop();
    await start(["--model", "first", "--base-url", "http://127.0.0.1:" + first.port + "/v1"]);
    await refuse(["--offline"]);
    assert.deepEqual((await control("list", "--json")).sessions, []);
  }
  await stop();
}
try {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (only !== "fallback") await terminalOptions();
  if (!only || only === "fallback") await fallback();
  assert.deepEqual(faults, []);
  console.log(JSON.stringify({ conflicts, providerPosts: posts.length, checked: only || "all" }));
} finally {
  for (const screen of screens) {
    if (live(screen.child)) screen.child.kill("SIGKILL");
    await screen.child.exited;
    screen.terminal.close();
  }
  if (manager && live(manager)) {
    await control("shutdown", "--force").catch(() => {});
    if (live(manager)) manager.kill("SIGKILL");
    await manager.exited;
  }
  first.stop(true);
  second.stop(true);
  rmSync(root, { recursive: true, force: true });
}
