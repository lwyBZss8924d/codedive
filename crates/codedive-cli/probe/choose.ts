import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { TerminalScreen } from "../../../bench/c01-runner/pty";
const [, , supplied, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.ppid === 1 && supplied && isAbsolute(supplied) && !extra.length,
  "usage in disposable Linux --init: bun choose.ts /absolute/client");
assert(/^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "use a private Linux init");
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"]);
process.umask(0o077);
const bin = realpathSync(supplied), root = realpathSync(mkdtempSync("/tmp/cd-select-"));
const state = join(root, "agent"), home = join(root, "home"), a = join(root, "project-a"), b = join(root, "project-b");
const sessions = join(state, "sessions"), socket = join(state, "choose.sock");
const env = { HOME: home, CODEDIVE_HOME: state, PI_OFFLINE: "1", TMPDIR: root, XDG_RUNTIME_DIR: root,
  PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const options = { cwd: b, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" } as const;
const cmd = (...args: string[]) => [bin, "--socket", socket, ...args];
const read = (path: string) => readFileSync(path, "utf8");
const model = "mock", question = "Continue the selected synthetic chat.", answer = "Saved in project A.";
const faults: unknown[] = [];
let posts = 0, allowed = false, door: Bun.Subprocess | undefined, server: ReturnType<typeof Bun.serve> | undefined;
const screens: ReturnType<typeof openUI>[] = [];
async function bound<T>(operation: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), 7000);
    })]);
  } finally { clearTimeout(timer); }
}
async function cli(...args: string[]) {
  const child = Bun.spawn(cmd(...args), options);
  try {
    const [code, output] = await bound(Promise.all([child.exited, new Response(child.stdout).text()]), args[0]);
    assert.equal(code, 0, args[0] + " exit");
    return output;
  } finally { await reap(child); }
}
async function reap(child: Bun.Subprocess) {
  if (child.exitCode === null && !child.signalCode) {
    child.kill("SIGKILL");
    await bound(child.exited, "cleanup owned subprocess");
  }
  child.unref();
}
function seed(id: string, cwd: string, name: string, tail: string) {
  const path = join(sessions, id + ".jsonl"), prompt = "Seed for " + name;
  const timestamp = "2026-01-01T00:00:00.000Z";
  const bytes = [
    { type: "session", version: 3, id, cwd, timestamp },
    { type: "session_info", id: "n", parentId: null, timestamp, name },
    { type: "message", id: "u", parentId: "n", timestamp, message: { role: "user", content: prompt } },
    { type: "message", id: "a", parentId: "u", timestamp, message: { role: "assistant", stopReason: "stop",
      api: "openai-completions", provider: "fixture", model, content: [{ type: "text", text: tail }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  writeFileSync(path, bytes);
  return { id, cwd, name, path, tail, bytes, prompt };
}
type Content = string | { type: string; text?: string }[];
function messageText(message: { content: Content }) {
  return typeof message.content === "string" ? message.content : message.content.map(block => {
    assert.equal(block.type, "text");
    return block.text;
  }).join("");
}
function openUI(port: number) {
  let frame = "", serial = 0, size = 0;
  const screen = new TerminalScreen(paint => { frame = paint; serial++; });
  const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(_, chunk) {
    try {
      size += chunk.byteLength;
      assert(size < 512 * 1024, "PTY output cap");
      screen.write(chunk, reply => terminal.write(reply));
    } catch (error) { faults.push(error); }
  } });
  const child = Bun.spawn(cmd("--resume", "--local", String(port), "--model", model, "--sync"), { cwd: b, env, terminal });
  const ui = { child, close: () => terminal.close(),
    send(text: string) { screen.input(); terminal.write(text); },
    async draw(label: string, expected: string[], excluded?: string, after = 0) {
      const end = performance.now() + 7000;
      while (serial <= after || !expected.every(text => frame.includes(text)) || (excluded && frame.includes(excluded))) {
        if (faults.length) throw faults[0];
        assert(child.exitCode === null && !child.signalCode && performance.now() < end, "missing frame: " + label);
        await Bun.sleep(10);
      }
      return serial;
    },
  };
  screens.push(ui);
  return ui;
}
async function choose(ui: ReturnType<typeof openUI>, name: string, decoy: string) {
  const picker = await ui.draw("automatic picker", ["Sessions", "search>", name, decoy]);
  ui.send(name);
  const filtered = await ui.draw("name search", ["search> " + name, name], decoy, picker);
  ui.send("\r");
  return filtered;
}
async function legacy() {
  const reply = JSON.parse(await cli("list", "--json"));
  assert.equal(reply.pid, door?.pid, "legacy list manager PID");
  assert(Array.isArray(reply.sessions), "legacy live roster");
  return reply.sessions as { activeSessionId: string; socket: string; pid: number }[];
}
function worker(room: { activeSessionId: string; socket: string; pid: number }, id: string) {
  assert(room?.activeSessionId === id && isAbsolute(room.socket) && Number.isSafeInteger(room.pid) && room.pid > 1);
  const proc = "/proc/" + room.pid, stat = read(proc + "/stat"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  assert.equal(Number(fields[1]), door?.pid, "selected worker parent");
  assert.equal(realpathSync(proc + "/exe"), bin, "selected worker executable");
  assert.equal(realpathSync(proc + "/cwd"), a, "selected worker project");
  return [room.pid, fields[19]];
}
try {
  for (const dir of [state, sessions, home, a, b]) mkdirSync(dir, { mode: 0o700 });
  const selected = seed("11111111-1111-4111-8111-111111111111", a, "Atlas A", "Original Atlas tail.");
  const decoy = seed("22222222-2222-4222-8222-222222222222", b, "Boreal B", "Original Boreal tail.");
  const before = statSync(selected.path, { bigint: true });
  const previewUnchanged = () => {
    const after = statSync(selected.path, { bigint: true });
    assert.equal(read(selected.path), selected.bytes);
    assert.deepEqual([after.ino, after.mtimeNs, after.ctimeNs], [before.ino, before.mtimeNs, before.ctimeNs]);
  };
  for (const project of [a, b]) writeFileSync(join(project, "witness.txt"), project === a ? "alpha\n" : "beta\n");
  const initialNames = readdirSync(sessions).sort(), untouched = () => {
    assert.deepEqual(readdirSync(sessions).filter(name => name.endsWith(".jsonl")).sort(), initialNames);
    assert.equal(read(decoy.path), decoy.bytes);
    for (const project of [a, b]) {
      assert.deepEqual(readdirSync(project), ["witness.txt"]);
      assert.equal(read(join(project, "witness.txt")), project === a ? "alpha\n" : "beta\n");
    }
  };
  const table = await cli("agents");
  assert(table.includes(selected.name) && table.includes(decoy.name), "saved roster contents");
  for (const alias of ["sessions", "list", "--resume"]) assert.equal(await cli(alias), table, alias);
  const listing = JSON.parse(await cli("sessions", "--json"));
  assert.deepEqual(listing.sessions.sort((x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id)),
    [selected, decoy].map(({ id, cwd, name, path }) => ({ id, cwd, name, path, state: "saved", pid: null })));
  assert.deepEqual(readdirSync(state), ["sessions"]);
  assert(!existsSync(socket), "aliases opened a listener");
  previewUnchanged();
  untouched();

  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 15, async fetch(request) {
    posts++;
    try {
      assert(allowed && posts === 1 && request.method === "POST" && new URL(request.url).pathname === "/v1/chat/completions");
      assert(!request.headers.has("authorization") && !request.headers.has("proxy-authorization"));
      const body = await request.json() as { model: string; messages: { role: string; content: Content }[] };
      assert.equal(body.model, model);
      assert.deepEqual(body.messages.filter(row => row.role !== "system").map(row => [row.role, messageText(row)]),
        [["user", selected.prompt], ["assistant", selected.tail], ["user", question]]);
      const chunk = { id: "step27", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (error) { faults.push(error); return new Response("fixture rejected request", { status: 400 }); }
  } });
  const port = server.port!;
  writeFileSync(join(state, "settings.json"), '{"tools":{}}', { mode: 0o600 });
  door = Bun.spawn(cmd("serve", state, "--local", String(port), "--model", model), { ...options, stdout: "ignore" });
  for (let end = performance.now() + 7000; !existsSync(socket);) {
    assert(door.exitCode === null && !door.signalCode && performance.now() < end, "manager socket unavailable");
    await Bun.sleep(10);
  }
  const ui = openUI(port), preview = await choose(ui, selected.name, decoy.name);
  const savedFrame = await ui.draw("read-only saved preview", ["resume>", selected.tail], decoy.tail, preview);
  assert.deepEqual(await legacy(), []);
  assert.equal(read("/proc/" + door.pid + "/task/" + door.pid + "/children").trim(), "");
  previewUnchanged();
  assert.equal(posts, 0);
  untouched();

  // A swapped file can have identical bytes and still be a different
  // conversation. Refuse the stale choice and keep its input editable.
  const stale = openUI(port);
  await stale.draw("directory search start", ["Sessions", selected.name, decoy.name]);
  stale.send("project-b");
  await stale.draw("directory search", ["search> project-b", decoy.name], selected.name);
  stale.send("\r");
  await stale.draw("decoy preview", ["resume>", decoy.tail], selected.tail);
  const old = join(root, "old-log");
  renameSync(decoy.path, old);
  writeFileSync(decoy.path, decoy.bytes, { flag: "wx", mode: 0o600 });
  stale.send("must stay local\r");
  await stale.draw("stale file refusal", ["session or project changed", "resume> must stay local"]);
  assert.equal(posts, 0);
  assert.deepEqual(await legacy(), []);
  assert.equal(read(decoy.path), decoy.bytes);
  stale.send("\x01\x0b\x04");
  assert.equal(await bound(stale.child.exited, "stale preview detach"), 0);
  unlinkSync(decoy.path);
  renameSync(old, decoy.path);
  previewUnchanged();
  untouched();

  allowed = true;
  ui.send(question + "\r");
  await ui.draw("committed answer", ["ready>", "idle", selected.tail, answer], decoy.tail, savedFrame);
  const active = await legacy();
  assert.equal(active.length, 1);
  const identity = worker(active[0], selected.id);
  const all = JSON.parse(await cli("sessions", "--json")).sessions;
  assert.equal(all.length, 2);
  assert.equal(all[0].id, selected.id);
  assert.equal(all[0].state, "idle");
  assert.equal(all[0].pid, active[0].pid);
  assert.equal(all[1].state, "saved");
  const committed = read(selected.path);
  assert(committed.startsWith(selected.bytes), "prior rows were changed");
  const added = committed.slice(selected.bytes.length).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(added.map(row => [row.type, row.message.role, messageText(row.message)]),
    [["message", "user", question], ["message", "assistant", answer]]);
  ui.send("\x04");
  assert.equal(await bound(ui.child.exited, "detach after answer"), 0);

  const again = openUI(port), reselect = await choose(again, selected.name, decoy.name);
  await again.draw("join the already live chat", ["ready>", answer], decoy.tail, reselect);
  const joined = await legacy();
  assert.equal(joined.length, 1);
  assert.deepEqual(worker(joined[0], selected.id), identity);
  assert.equal(read(selected.path), committed);
  assert.equal(posts, 1);
  assert.equal(faults.length, 0);
  untouched();
  again.send("\x04");
  assert.equal(await bound(again.child.exited, "detach after join"), 0);
  await cli("shutdown", "--force");
  assert.equal(await bound(door.exited, "manager exit"), 0);
  console.log("aliases=4 preview_posts=0 selected_posts=1 workers=1 same_worker_rejoin=true directory_match=true stale_refused=true");
} finally {
  for (const ui of screens) { await reap(ui.child); ui.close(); }
  if (door) {
    if (door.exitCode === null && !door.signalCode) await cli("shutdown", "--force").catch(() => {});
    await reap(door);
  }
  server?.stop(true);
  rmSync(root, { recursive: true, force: true });
}
