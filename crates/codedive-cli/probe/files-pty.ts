// Run directly under disposable Linux container init with --network=none.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , candidate, helper, flag, ...extra] = Bun.argv;
assert(process.platform === "linux" && process.ppid === 1 && candidate && helper && isAbsolute(candidate) &&
  isAbsolute(helper) && (!flag || flag === "--extended") && !extra.length,
  "usage under container init: bun files-pty.ts /abs/codedive /abs/bench/c01-runner/pty.ts [--extended]");
assert(/^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()));
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "fixture needs loopback-only isolation");
const { TerminalScreen } = await import(pathToFileURL(realpathSync(helper)).href);
const binary = realpathSync(candidate), root = realpathSync(mkdtempSync("/tmp/cd-s28-"));
const state = join(root, "agent"), home = join(root, "home"), a = join(root, "project-a"), b = join(root, "project-b");
const sessions = join(state, "sessions"), socket = join(state, "door.sock"), blocked = join(a, "blocked-branch");
const xdg = join(root, "config"), globalIgnore = join(xdg, "git", "ignore");
const env = { HOME: home, XDG_CONFIG_HOME: xdg, CODEDIVE_HOME: state, TMPDIR: root, XDG_RUNTIME_DIR: root,
  SCREEN_UNRELATED: "opaque marker",
  PI_OFFLINE: "1", PATH: "/usr/bin:/bin", LC_ALL: "C", TERM: "xterm-256color" };
const id = "11111111-1111-4111-8111-111111111111", target = "src/example.rt", title = "Atlas file fixture";
const tail = "Atlas original tail", reply = "File fixture answered";
const input = "Fixture source A\n\ttext with λ and trailing spaces  \n";
const decoy = "Fixture source from the launcher B", ignored = "Fixture bytes in the ignored subtree";
const head = "Inspect the fixture", suffix = " before replying", question = head + suffix;
const CLEAR = "\x01\x0b", LEFT = "\x1b[D", DOWN = "\x1b[B", UP = "\x1b[A", ENTER = "\r", ESC = "\x1b";
const model = "file-menu-fixture", faults: unknown[] = [];
let grid = "", frame = 0, ptyBytes = 0, posts = 0, allow = false, closing = false, denied = false;
let daemon: ReturnType<typeof Bun.spawn> | undefined, ui: ReturnType<typeof Bun.spawn> | undefined;
let terminal: Bun.Terminal | undefined, server: ReturnType<typeof Bun.serve> | undefined;

const alive = (child: NonNullable<typeof ui>) => child.exitCode === null && !child.signalCode;
const command = (...args: string[]) => [binary, "--socket", socket, ...args];
const lines = () => grid.split("\n");
const menu = () => lines().some(row => /^Files\b/.test(row));
const offered = (path: string) => menu() && lines().some(row => row.replace(/^> /, "") === path);
const selected = (path: string) => menu() && lines().includes("> " + path);
const draft = (text: string) => lines().some(row => /^(?:resume|ready)>/.test(row) &&
  row.replace(/^(?:resume|ready)>\s*/, "").replace(/ +/g, " ") === text);
async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const until = performance.now() + 8000;
  for (;;) {
    if (!closing && faults.length) throw faults[0];
    const item = await read();
    if (item !== undefined) return item;
    assert(performance.now() < until, label + " timed out\n" + grid.slice(-500));
    await Bun.sleep(8);
  }
}
function send(keys: string) {
  assert(ui && alive(ui) && terminal, "display exited before input");
  screen.input();
  const before = frame;
  terminal.write(keys);
  return before;
}
const paint = (label: string, check: () => boolean, after = -1) =>
  wait(label, () => {
    assert(ui && alive(ui), "display exited before " + label);
    return frame > after && check() ? true : undefined;
  });
async function query(text: string, path: string) {
  await paint("query " + text, () => offered(path) && !grid.includes("Files · searching") &&
    draft("@" + text), send(CLEAR + "@" + text));
}
async function insert(path: string, expected: string) {
  assert(selected(path), "wrong marked file before acceptance");
  await paint("Enter completes the draft", () => !menu() && draft(expected), send(ENTER));
  assert.equal(posts, 0, "completion Enter submitted a turn");
}
function freshnessFixture(view: "preview" | "live") {
  const prefix = "fresh-" + view;
  return { view, prefix, old: prefix + "-old.rt", first: prefix + "-first.rt", second: prefix + "-second.rt",
    left: prefix + "-rule-left.rt", right: prefix + "-rule-right.rt" };
}
type FreshnessFixture = ReturnType<typeof freshnessFixture>;
const previewFiles = freshnessFixture("preview"), liveFiles = freshnessFixture("live");

function setGlobalIgnore(flipped?: FreshnessFixture) {
  const rules = [previewFiles, liveFiles].map(fixture => fixture === flipped ? fixture.right : fixture.left);
  const staged = globalIgnore + ".new";
  writeFileSync(staged, ["global-skip.rt", ...rules, ""].join("\n"), { flag: "wx", mode: 0o600 });
  renameSync(staged, globalIgnore);
}
async function mutateBeforeFirstMenu(fixture: FreshnessFixture) {
  assert(!menu() && draft(""));
  // Give eager implementations time to start indexing after the view is painted.
  await Bun.sleep(flag ? 750 : 200);
  unlinkSync(join(a, fixture.old));
  writeFileSync(join(a, fixture.first), "", { flag: "wx", mode: 0o600 });
  setGlobalIgnore(fixture);
}
async function checkFreshQuery(fixture: FreshnessFixture, stage: "first" | "second", expected: string[], postCount: number) {
  const query = fixture.prefix + (stage === "first" ? "" : "-");
  const initialPreview = stage === "first" && fixture.view === "preview";
  if (initialPreview) assert(menu() && draft("@"), "initial preview menu was lost");
  const after = send(initialPreview ? query : CLEAR + "@" + query);
  const found = await wait(fixture.view + " " + stage + " completed freshness query", () => {
    assert(ui && alive(ui));
    if (frame <= after || !draft("@" + query)) return;
    const rows = lines();
    if (!rows.some(row => /^Files(?: · (?:partial|no matches))?$/.test(row))) return;
    // Snapshot one finished paint, including any stale candidates.
    return rows.map(row => row.replace(/^> /, "")).filter(row => row.startsWith(fixture.prefix + "-")).sort();
  });
  assert.deepEqual(found, expected.sort(), fixture.view + " " + stage + " returned stale or incomplete names");
  assert.equal(posts, postCount, "file search submitted a provider request");
  await paint("Escape dismisses this freshness query", () => !menu() && draft("@" + query), send(ESC));
}
async function checkMenuFreshness(fixture: FreshnessFixture, postCount: number) {
  await checkFreshQuery(fixture, "first", [fixture.first, fixture.left], postCount);
  unlinkSync(join(a, fixture.first));
  writeFileSync(join(a, fixture.second), "", { flag: "wx", mode: 0o600 });
  setGlobalIgnore();
  await checkFreshQuery(fixture, "second", [fixture.second, fixture.right], postCount);
  await paint("clear the dismissed file query", () => !menu() && draft(""), send(CLEAR));
  assert.equal(posts, postCount, "menu dismissal submitted a provider request");
}

type Roster = { pid: number; sessions: { activeSessionId: string; pid: number }[]; shutdown?: boolean };
function door(op: string): Promise<Roster | undefined> {
  return new Promise((resolve, reject) => {
    const peer = createConnection({ path: socket }).setEncoding("utf8");
    let data = "";
    peer.once("connect", () => peer.write(JSON.stringify({ op, cwd: b }) + "\n"));
    peer.on("data", (part: string) => {
      try {
        data += part;
        assert(data.length <= 16384, "oversized manager reply");
        const end = data.indexOf("\n");
        if (end < 0) return;
        resolve(JSON.parse(data.slice(0, end)));
      } catch (e) { reject(e); }
      peer.destroy();
    });
    peer.once("error", error => {
      if (["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) resolve(undefined);
      else reject(error);
    });
    peer.once("close", () => resolve(undefined));
    peer.setTimeout(2500, () => peer.destroy());
  });
}
function seed(session: string, cwd: string, name: string, marker: string) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  writeFileSync(join(sessions, session + ".jsonl"), [
    { type: "session", version: 3, id: session, cwd, timestamp },
    { type: "session_info", id: "00000001", parentId: null, timestamp, name },
    { type: "message", id: "00000002", parentId: "00000001", timestamp,
      message: { role: "user", content: "Synthetic seed prompt" } },
    { type: "message", id: "00000003", parentId: "00000002", timestamp, message: {
      role: "assistant", stopReason: "stop", api: "openai-completions", provider: "fixture", model,
      content: [{ type: "text", text: marker }],
    } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
}

const screen = new TerminalScreen((value: string) => { grid = value; frame++; });
let failure: unknown, firstRowsMs = 0;
try {
  for (const dir of [state, sessions, home, a, b, join(a, "src"), join(b, "src"), join(a, ".github"), blocked,
    join(a, "ignored-branch"), join(a, "vanishing-branch")]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), '{"tools":{}}', { mode: 0o600 });
  seed(id, a, title, tail);
  seed("22222222-2222-4222-8222-222222222222", b, "Boreal launcher fixture", "Boreal original tail");
  const write = (name: string, text = "") => writeFileSync(join(a, name), text, { mode: 0o600 });
  write(target, input);
  writeFileSync(join(b, target), decoy);
  write("folder-witness-atlas.rt");
  write("space keeper.rt");
  write("price=value.rt");
  writeFileSync(join(root, "parent-lookup.rt"), decoy);
  writeFileSync(join(home, "home-lookup.rt"), decoy);
  mkdirSync(join(xdg, "git"), {recursive: true, mode: 0o700});
  for (const fixture of [previewFiles, liveFiles]) {
    for (const name of [fixture.old, fixture.left, fixture.right]) write(name);
  }
  setGlobalIgnore();
  write("global-skip.rt");
  write("global-skip-visible.rt");
  writeFileSync(join(root, ".gitignore"), "/project-a/not-indexed.rt\n");
  mkdirSync(join(root, ".git"), {mode: 0o700});
  write("not-indexed.rt");
  write("not-indexed-visible.rt");
  writeFileSync(join(b, "folder-witness-boreal.rt"), decoy);
  write(".eslintrc", "{}\n");
  write(".github/fixture.yml", "name: Fixture\n");
  write(".gitignore", "/ignored-branch/\n");
  write("ignored-branch/ignored-branch-secret.rt", ignored);
  write("ignored-branch-visible.rt");
  write("vanishing-branch/vanishing-fixture.rt");
  write("blocked-branch/blocked-branch-secret.rt");
  write("blocked-branch-visible.rt");
  chmodSync(blocked, 0o000);
  try { readdirSync(blocked); }
  catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); denied = true; }
  symlinkSync(target, join(a, "link-fixture-file.rt"));
  symlinkSync("src", join(a, "link-fixture-directory"));
  symlinkSync("absent-target", join(a, "link-fixture-broken"));
  symlinkSync(b, join(a, "link-outside"));
  symlinkSync("..", join(a, "src/link-fixture-parent"));
  write("link-fixture-visible.rt");
  const nav = (i: number) => "nav-" + String(i).padStart(2, "0") + ".rt";
  for (let i = 0; i < 30; i++) write(nav(i));
  if (flag) {
    mkdirSync(join(a, "bulk"), { mode: 0o700 });
    for (let i = 0; i < 50000; i++) write("bulk/item-" + String(i).padStart(5, "0") + ".rt");
  }

  server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 65536, async fetch(req) {
    try {
      assert(++posts === 1 && allow && req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions" &&
        !req.headers.has("authorization") && !req.headers.has("proxy-authorization"), "unexpected provider POST");
      const body = await req.json(), last = body.messages.at(-1);
      assert(body.model === model && last?.role === "user");
      const text = typeof last.content === "string" ? last.content : last.content.map((part: { type: string; text: string }) => {
        assert.equal(part.type, "text"); return part.text;
      }).join("");
      // Interactive completion preserves the reference spelling. Only the
      // explicit startup argument path includes file data.
      assert.equal(text, head + " @" + target + suffix);
      const wire = JSON.stringify(body);
      assert(!wire.includes("Fixture source A") && !wire.includes(ignored) && !wire.includes(decoy));
      const event = { choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (e) { faults.push(e); return new Response(null, { status: 400 }); }
  } });
  const local = ["--local", String(server.port), "--model", model];
  daemon = Bun.spawn(command("serve", state, ...local), { cwd: b, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  assert.equal((await wait("private manager", () => door("list"))).pid, daemon.pid);
  terminal = new Bun.Terminal({ cols: 120, rows: 36, data(term, bytes) {
    try {
      ptyBytes += bytes.length;
      assert(ptyBytes <= 1024 * 1024, "PTY output cap");
      screen.write(bytes, (text: string) => term.write(text));
    } catch (e) { faults.push(e); }
  } });
  ui = Bun.spawn(command("--resume", ...local, "--sync"), { cwd: b, env, terminal });
  await paint("session picker", () => grid.includes("Sessions") && grid.includes(title));
  const children = readFileSync(`/proc/${ui.pid}/task/${ui.pid}/children`, "utf8").trim().split(/\s+/);
  const screens = children.filter(pid => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[1] === "__screen");
  assert.equal(screens.length, 1, "expected one screen process");
  const screenEnv = readFileSync(`/proc/${screens[0]}/environ`, "utf8").split("\0").filter(Boolean);
  assert(screenEnv.length === 2 && screenEnv.includes("HOME=" + home) &&
    screenEnv.includes("XDG_CONFIG_HOME=" + xdg), "unexpected screen environment");
  await paint("choose chat from project A", () => lines().includes("search> " + title), send(title));
  await paint("read-only chat A in launcher B", () => grid.includes(tail) && draft(""), send(ENTER));
  await mutateBeforeFirstMenu(previewFiles);

  const started = performance.now();
  await paint("first visible file row at initial @", () => menu() && /^> .+/m.test(grid), send("@"));
  firstRowsMs = performance.now() - started;
  await paint("project directory offered", () => offered("src/"));
  await checkMenuFreshness(previewFiles, 0);
  await query("src", "src/");
  await paint("directory completion stays open", () => draft("@src/") && selected(target), send("\t"));
  await paint("Escape keeps the reference in the draft", () => !menu() && draft("@src/"), send(ESC));
  await query("folder-witness", "folder-witness-atlas.rt");
  assert(!offered("folder-witness-boreal.rt"));
  await query("ignored-branch", "ignored-branch-visible.rt");
  assert(!offered("ignored-branch") && !offered("ignored-branch/") && !offered("ignored-branch/ignored-branch-secret.rt"));
  if (denied) {
    await query("blocked-branch", "blocked-branch-visible.rt");
    assert(!offered("blocked-branch/blocked-branch-secret.rt"));
  }
  await query("not-indexed", "not-indexed-visible.rt");
  assert(!offered("not-indexed.rt"));
  await query("global-skip", "global-skip-visible.rt");
  assert(!offered("global-skip.rt"));
  // Only explicit directory lookups may fall back to skipped locations.
  await query("ignored-branch/", "ignored-branch/ignored-branch-secret.rt");
  await query("../parent-lookup", "../parent-lookup.rt");
  await query("~/home-lookup", "~/home-lookup.rt");
  await query("link-fixture-file", "link-fixture-file.rt");
  await query("link-fixture-directory", "link-fixture-directory/");
  await query("link-fixture-directory/ex", "link-fixture-directory/example.rt");
  await query("link-outside/folder-witness", "link-outside/folder-witness-boreal.rt");
  await query("link-fixture", "link-fixture-visible.rt");
  for (const name of ["link-fixture-broken", "src/link-fixture-parent"]) {
    assert(!offered(name) && !offered(name + "/"), "a broken or cyclic link was offered: " + name);
  }
  await query("space", "space keeper.rt");
  await insert("space keeper.rt", '@"space keeper.rt"');
  await paint("parameter delimiter", () => selected("price=value.rt"), send(CLEAR + "path=@price"));
  await insert("price=value.rt", 'path=@"price=value.rt"');
  await query("vanishing-fixture", "vanishing-branch/vanishing-fixture.rt");
  renameSync(join(a, "vanishing-branch"), join(root, "vanished"));
  await query("eslintrc", ".eslintrc");
  await query("github", ".github/fixture.yml");
  if (flag) await query("item-49999", "bulk/item-49999.rt");
  await query("nav-", nav(0));
  await paint("initial navigation mark", () => selected(nav(0)));
  for (let i = 1; i < 30; i++) await paint("Down to " + nav(i), () => selected(nav(i)), send(DOWN));
  await paint("Up preserves visible mark", () => selected(nav(28)), send(UP));
  await insert(nav(28), "@" + nav(28));
  for (const q of ["example", "example.rt", target]) await query(q, target);
  await paint("best matching file", () => selected(target));
  await insert(target, "@" + target);

  await paint("unsubmitted text on both sides", () => !menu() && draft(question), send(CLEAR + question));
  await paint("mid-line file offer", () => offered(target) && !grid.includes("Files · searching"),
    send(LEFT.repeat(suffix.length) + " @example"));
  // An equal-depth symlink alias sorts ahead of src/example.rt.
  assert(selected("link-fixture-directory/example.rt"));
  await paint("choose the original over its alias", () => selected(target), send(DOWN));
  await insert(target, head + " @" + target + suffix);
  assert.deepEqual((await door("list"))?.sessions, [], "completion opened a worker");
  allow = true;
  await paint("one actual turn", () => !menu() && grid.includes(reply) && /^idle\b/im.test(grid), send(ENTER));
  const roster = await door("list"), room = roster?.sessions?.[0];
  assert(roster?.pid === daemon.pid && roster.sessions.length === 1 && room?.activeSessionId === id &&
    Number.isSafeInteger(room.pid) && room.pid > 1 && realpathSync("/proc/" + room.pid + "/cwd") === a);
  assert.equal(readFileSync(join(a, target), "utf8"), input);
  await paint("fresh prompt after submit", () => draft(""));
  await mutateBeforeFirstMenu(liveFiles);
  await checkMenuFreshness(liveFiles, 1);
  // Once the saved chat has a live worker, search still follows the
  // original workspace. Completion never adds a second request.
  await query("folder-witness", "folder-witness-atlas.rt");
  assert(!offered("folder-witness-boreal.rt"));
  await paint("live completion accepts Tab", () => !menu() && draft("@folder-witness-atlas.rt"), send("\t"));
  await paint("clear live draft", () => draft(""), send(CLEAR));
  send("\x04");
  await wait("UI detach", () => ui!.exitCode === 0 ? true : undefined);
} catch (e) { failure = e; throw e; }
finally {
  closing = true;
  terminal?.close();
  try {
    if (ui) await wait("display closeout", () => !alive(ui!) ? true : undefined);
    if (daemon) {
      assert((await door("list"))?.pid === daemon.pid && (await door("shutdown"))?.shutdown === true);
      await wait("manager closeout", () => daemon!.exitCode === 0 ? true : undefined);
    }
    chmodSync(blocked, 0o700);
    rmSync(root, { recursive: true, force: true });
  } catch (e) {
    if (!failure) throw e;
    console.error("Fixture cleanup unconfirmed. Remove the disposable container.");
  } finally { if (server) await server.stop(true); }
}
assert(!faults.length && posts === 1);
console.log(JSON.stringify({ providerPosts: posts, navigationNames: 30, firstRowsMs: Math.round(firstRowsMs * 10) / 10,
  permissionProbe: denied ? "checked" : "euid-can-read", bulkEntries: flag ? 50000 : 0,
  freshSavedPreview: true, freshLive: true }));
