// The first interactive start asks once what the model may do. Every case has its own home directory.
// bun first-start.ts /abs/codedive [/abs/python3.11 /abs/cells-311]
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const [binary, interpreter, extension, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && isAbsolute(binary) && !interpreter === !extension && !extra.length);
process.umask(0o022);
const root = mkdtempSync("/tmp/codedive-first-");
const posts: any[] = [];
let code = "";
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const body = await request.json();
  posts.push(body);
  const call = code && body.messages.at(-1).role === "user";
  const message = call
    ? { content: null, tool_calls: [{ id: "one", type: "function", function: { name: "python_repl", arguments: JSON.stringify({ code }) } }] }
    : { content: "answer " + posts.length };
  return Response.json({ choices: [{ message, finish_reason: call ? "tool_calls" : "stop" }] });
} });
const models = JSON.stringify({ providers: { demo: { baseUrl: provider.url.origin + "/v1", api: "openai-completions" } } });
const chosen = { defaultProvider: "demo", defaultModel: "unit" };

// A release has the extension next to the program.
function install(name: string, extensionFiles: boolean) {
  const dir = join(root, name);
  mkdirSync(dir);
  cpSync(binary, join(dir, "codedive"));
  if (extension && extensionFiles) assert.equal(Bun.spawnSync(["cp", "-a", extension, join(dir, "cells-311")]).exitCode, 0);
  else if (extensionFiles) {
    mkdirSync(join(dir, "cells-311"));
    writeFileSync(join(dir, "cells-311", "sitecustomize.cpython-311-x86_64-linux-gnu.so"), "");
  }
  return join(dir, "codedive");
}
const complete = install("complete", true), plain = install("plain", false);
function interpreterIn(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "python3.11"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, "python3.11"), 0o755);
  return dir;
}
const python = interpreter ? dirname(interpreter) : interpreterIn(join(root, "python"));

function home(name: string, files: Record<string, string>) {
  const dir = join(root, "home-" + name);
  for (const path of ["", ".codedive", "project"]) mkdirSync(join(dir, path), { mode: 0o700 });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, path), text);
  }
  return { dir, project: join(dir, "project"), settings: join(dir, ".codedive/settings.json") };
}
type Home = ReturnType<typeof home>;
const variables = (at: Home, path = python) => ({ HOME: at.dir, TMPDIR: at.dir, PATH: path + ":/usr/bin:/bin", TERM: "xterm", PI_OFFLINE: "1" });
const question = "Allow this? [y/N] ", ready = "ready>";

type Chat = { screen: () => string; exit: () => number | null; type: (keys: string) => void; wait: (label: string, done: () => boolean) => Promise<void> };
async function terminal<T>(program: string, at: Home, env: Record<string, string>, cwd: string, use: (chat: Chat) => Promise<T>) {
  let screen = "";
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({ cols: 100, rows: 30, data(_, bytes) { screen += decoder.decode(bytes, { stream: true }); } });
  const child = Bun.spawn([program], { cwd, env, terminal });
  const wait = async (label: string, done: () => boolean) => {
    for (const end = performance.now() + 9000; !done(); await Bun.sleep(10)) assert(performance.now() < end, label + "\n" + screen);
  };
  try {
    return await use({ screen: () => screen, exit: () => child.exitCode, type: keys => { terminal.write(keys); }, wait });
  } finally {
    if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
    terminal.close();
    Bun.spawnSync([program, "shutdown", "--force"], { cwd: at.project, env, timeout: 9000 });
  }
}
// Type each answer after its question, then send one prompt and leave.
function start(program: string, at: Home, answers: string[], env = variables(at), cwd = at.project) {
  return terminal(program, at, env, cwd, async ({ screen, exit, type, wait }) => {
    for (const [index, line] of answers.entries()) {
      await wait("question " + index, () => screen().split(question).length === index + 2);
      type(line);
    }
    if (answers.at(-1) === "\x04") { await wait("end without an answer", () => exit() !== null); return { screen: screen(), exit: exit(), tools: [] }; }
    const before = posts.length;
    await wait("chat", () => screen().includes(ready));
    type("hello\r");
    await wait("answer", () => /answer \d/.test(screen()));
    const result = code && posts.at(-1).messages.at(-1).content;
    type("\x04");
    await wait("end", () => exit() !== null);
    return { screen: screen(), exit: exit(), result, tools: (posts[before].tools ?? []).map((tool: any) => tool.function.name) as string[] };
  });
}
// Something else happens between the question and the answer. Returns whether this answer was saved.
function late(at: Home, meanwhile: () => unknown, answer: string, path = python) {
  return terminal(complete, at, variables(at, path), at.project, async ({ screen, exit, type, wait }) => {
    await wait("question", () => screen().includes(question));
    await meanwhile();
    type(answer);
    await wait("result", () => screen().includes("Saved in") || exit() !== null);
    if (exit() === null) return true;
    assert(exit() !== 0 && screen().includes("this answer was not saved") && !screen().includes("Saved in"), screen());
    return false;
  });
}
// A run that ends by itself, with a terminal for its messages.
async function alone(at: Home, args: string[], text: RegExp) {
  let screen = "";
  const terminal = new Bun.Terminal({ cols: 200, rows: 30, data(_, bytes) { screen += Buffer.from(bytes).toString(); } });
  const exit = await Bun.spawn([complete, ...args], { cwd: at.project, env: variables(at), terminal, timeout: 9000 }).exited;
  for (const end = performance.now() + 2000; !text.test(screen); await Bun.sleep(10)) assert(performance.now() < end, exit + "\n" + screen);
  terminal.close();
  return { screen, exit };
}
async function printed(at: Home) {
  const { screen, exit } = await alone(at, ["-p", "hello"], /answer \d/);
  assert.equal(exit, 0, screen);
  return screen;
}
const saved = (at: Home) => JSON.parse(readFileSync(at.settings, "utf8"));
const mode = (path: string) => statSync(path).mode & 0o777;
const reading = ["echo", "list_files", "read_file"];
const refused = { allowShell: false, allowEdit: false, allowSubagents: false };

try {
  // Yes, with Python. The next start does not ask again.
  const yes = home("yes", { ".codedive/models.json": models });
  rmSync(yes.settings, { force: true });
  writeFileSync(yes.settings, "// mine\n" + JSON.stringify(chosen).replace("{", "{\n  ") + "\n");
  assert.equal(mode(yes.settings), 0o644);
  if (interpreter) code = "open('made.txt', 'w').write('by the model'); print(6 * 7)";
  let run = await start(complete, yes, ["maybe\r", "y\r"]);
  assert(run.screen.includes("run Python and shell commands, edit files and start subagents") && run.screen.includes("without a sandbox"));
  for (const tool of ["python_repl", "bash", ...reading]) assert(run.tools.includes(tool), tool + " missing in " + run.tools);
  const text = readFileSync(yes.settings, "utf8"), settings = JSON.parse(text.replace("// mine\n", ""));
  assert(text.startsWith("// mine\n"));
  assert.deepEqual(settings, { ...chosen, tools: { allowShell: true, allowEdit: true, allowSubagents: true },
    cell: { python: join(python, "python3.11"), library: join(dirname(complete), "cells-311") } });
  assert.equal(mode(yes.settings), 0o600);
  assert(run.screen.includes("Saved in " + yes.settings));
  if (interpreter) {
    assert.match(run.result, /42/);
    assert.equal(readFileSync(join(yes.project, "made.txt"), "utf8"), "by the model");
  }
  code = "";
  run = await start(complete, yes, []);
  assert(!run.screen.includes("[y/N]") && run.tools.includes("python_repl"));

  // Enter refuses, and that is remembered too. The provider can still come from Prime's directory.
  const no = home("no", { ".prime/agent/models.json": models, ".prime/agent/settings.json": JSON.stringify(chosen) });
  rmSync(join(no.dir, ".codedive"), { recursive: true });
  for (const answers of [["\r"], []]) {
    run = await start(complete, no, answers);
    assert.deepEqual(run.tools.toSorted(), reading);
    assert.deepEqual(saved(no), { tools: refused });
  }
  assert.deepEqual([mode(join(no.dir, ".codedive")), mode(no.settings)], [0o700, 0o600]);
  const hint = "the model can only read files";
  assert(!(await printed(no)).includes(hint));

  // Without Python the question says so and grants the rest.
  const files = { ".codedive/models.json": models, ".codedive/settings.json": JSON.stringify(chosen) };
  const partial = { allowShell: true, allowEdit: true, allowSubagents: false };
  const bare = home("bare", files);
  run = await start(plain, bare, ["YES\r"]);
  assert(run.screen.replace(/\s+/g, " ").includes("Python and subagents stay off: " + join(dirname(plain), "cells-311") + " is missing"));
  assert(run.tools.includes("bash") && !run.tools.includes("python_repl"), String(run.tools));
  assert.deepEqual(saved(bare), { ...chosen, tools: partial });
  const broken = install("broken", false), unusable = home("unusable", files);
  mkdirSync(join(dirname(broken), "cells-311"));
  run = await start(broken, unusable, ["y\r"]);
  assert(run.screen.replace(/\s+/g, " ").includes("cells-311 cannot be used"), run.screen);
  assert.deepEqual(saved(unusable), { ...chosen, tools: partial });

  // A project cannot bring the interpreter for all later sessions, also not through a link that leads out again.
  // Neither that nor something that cannot run hides the next one.
  const planted = home("planted", files);
  const own = interpreterIn(join(planted.project, "bin")), other = interpreterIn(join(planted.dir, "other"));
  symlinkSync(other, join(planted.project, "way"));
  const wrong = [own, "bin", "."];
  for (const [name, target] of [["folder", own], ["way", join(planted.project, "way")]] as const) {
    symlinkSync(target, join(planted.dir, name));
    wrong.push(join(planted.dir, name));
  }
  for (const [name, make] of Object.entries({
    file: (path: string) => symlinkSync(join(own, "python3.11"), path),
    through: (path: string) => symlinkSync("../project/way/python3.11", path),
    text: (path: string) => writeFileSync(path, "no program"),
    gone: (path: string) => symlinkSync("nowhere", path),
    directory: (path: string) => mkdirSync(path),
  })) {
    mkdirSync(join(planted.dir, name));
    make(join(planted.dir, name, "python3.11"));
    wrong.push(join(planted.dir, name));
  }
  run = await start(complete, planted, ["y\r"], variables(planted, wrong.join(":")));
  assert(run.screen.includes("python3.11 is not on your PATH"), run.screen);
  assert.deepEqual(saved(planted), { ...chosen, tools: partial });
  for (const path of wrong) {
    writeFileSync(planted.settings, JSON.stringify(chosen));
    assert(await late(planted, () => {}, "y\r", path + ":" + other));
    assert.equal(saved(planted).cell.python, join(other, "python3.11"), path);
  }

  // But a program in the home directory is fine when the chat starts there.
  const local = home("local", files);
  const bin = interpreterIn(join(local.dir, ".local/bin"));
  await start(complete, local, ["y\r"], variables(local, bin), local.dir);
  assert.equal(saved(local).cell.python, join(bin, "python3.11"));

  // Permissions do not count in a linked file, so there is no question and no hint, and the other file stays as it is.
  for (const [name, dir] of [["linked", ".codedive"], ["dangling", ".prime/agent"]]) {
    const other = home(name, { [dir + "/models.json"]: models, [dir + "/settings.json"]: JSON.stringify(chosen) });
    const target = join(other.dir, "elsewhere.json"), linked = name === "linked";
    if (linked) renameSync(other.settings, target);
    symlinkSync(target, other.settings);
    run = await start(complete, other, []);
    assert(!run.screen.includes("[y/N]") && !run.tools.includes("bash"), run.screen);
    assert(!(await printed(other)).includes(hint));
    assert(linked ? mode(target) === 0o644 && readFileSync(target, "utf8") === JSON.stringify(chosen) : !existsSync(target));
  }

  // The first answer counts. A later one is not saved and its chat does not open.
  const full = { allowShell: true, allowEdit: true, allowSubagents: true };
  for (const [first, second] of [["y\r", "\r"], ["\r", "y\r"]] as const) {
    const twice = home("twice" + first.length, files);
    assert(!await late(twice, () => start(complete, twice, [first]), second));
    run = await start(complete, twice, []);
    assert(!run.screen.includes("[y/N]"));
    for (const tool of ["bash", "python_repl"]) assert.equal(run.tools.includes(tool), first === "y\r", tool);
  }
  for (let round = 0; round < 5; round++) {
    const both = home("both" + round, files);
    let waiting = 0;
    const meet = async () => { for (waiting++; waiting < 2;) await Bun.sleep(1); };
    const [yes, no] = await Promise.all([late(both, meet, "y\r"), late(both, meet, "\r")]);
    assert.notEqual(yes, no);
    assert.deepEqual([saved(both).tools, "cell" in saved(both)], yes ? [full, true] : [refused, false]);
  }

  // Other changes that come before the answer stay. Permissions among them count as the answer.
  const changed = home("changed", files), more = { ...chosen, defaultThinkingLevel: "low" };
  assert(await late(changed, () => writeFileSync(changed.settings, JSON.stringify(more)), "y\r"));
  const { cell, ...rest } = saved(changed);
  assert.deepEqual([rest, mode(changed.settings)], [{ ...more, tools: full }, 0o600]);
  assert.equal(cell.python, join(python, "python3.11"));
  const edited = home("edited", files), byHand = { ...chosen, tools: { allowEdit: true } };
  assert(!await late(edited, () => writeFileSync(edited.settings, JSON.stringify(byHand)), "y\r"));
  assert.deepEqual(saved(edited), byHand);
  const moved = home("moved", files), elsewhere = join(moved.dir, "elsewhere.json");
  assert(!await late(moved, () => { renameSync(moved.settings, elsewhere); symlinkSync(elsewhere, moved.settings); }, "y\r"));
  assert(mode(elsewhere) === 0o644 && readFileSync(elsewhere, "utf8") === JSON.stringify(chosen));

  // An empty list of permissions is an answer too.
  const nothing = home("nothing", { ...files, ".codedive/settings.json": JSON.stringify({ ...chosen, tools: {} }) });
  run = await start(complete, nothing, []);
  assert(!run.screen.includes("[y/N]"));
  assert.deepEqual(run.tools.toSorted(), reading);

  // A folder that others can read cannot hold permissions. The error comes before the question.
  const shared = home("shared", files);
  rmSync(shared.settings);
  chmodSync(join(shared.dir, ".codedive"), 0o755);
  const failed = await alone(shared, [], /private directory/);
  assert(failed.exit !== 0 && !failed.screen.includes("[y/N]"), failed.screen);

  // No answer changes nothing. A prompt without a screen never asks and never gets more.
  const silent = home("silent", files);
  run = await start(complete, silent, ["\x04"]);
  assert(run.exit !== 0 && run.screen.includes("nothing was saved"));
  const print = Bun.spawn([complete, "-p", "hello"], { cwd: silent.project, env: variables(silent), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 9000 });
  const [out, err] = await Promise.all([new Response(print.stdout).text(), new Response(print.stderr).text()]);
  assert(await print.exited === 0 && /^answer \d+\n$/.test(out) && !err, out + err);
  assert.deepEqual(posts.at(-1).tools.map((tool: any) => tool.function.name).toSorted(), reading);
  assert((await printed(silent)).includes(hint));
  assert.deepEqual(saved(silent), chosen);
  assert(!existsSync(join(silent.project, "made.txt")));
  console.log("PASS yes, no, without Python, planted interpreters, home directory, linked settings, two terminals, changed settings, shared folder, no answer and print mode" + (interpreter ? ", with a real cell" : ""));
} finally {
  provider.stop(true);
  rmSync(root, { recursive: true, force: true });
}
