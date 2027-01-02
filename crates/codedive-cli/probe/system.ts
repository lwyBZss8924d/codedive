// The system message of a session: project files, skills, and the flags and commands that show or change it.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , binary, ...extra] = Bun.argv;
assert(process.platform === "linux" && binary && isAbsolute(binary) && !extra.length, "usage: bun system.ts /absolute/client");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-system-"));
const home = join(root, "home"), cwd = join(root, "parent", "project");
const env = { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C",
  TERM: "xterm-256color" };
for (const dir of [cwd, join(home, "prompts"), join(home, "skills", "good"), join(home, "skills", "bad")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(cwd, "..", "AGENTS.md"), "parent rule\n");
writeFileSync(join(cwd, "AGENTS.md"), "project rule\n");
writeFileSync(join(home, "skills", "good", "SKILL.md"), "---\nname: good\ndescription: finds lost keys\n---\nLook under the mat.\n");
writeFileSync(join(home, "skills", "bad", "SKILL.md"), "---\nname: [bad\n---\nbody\n");
writeFileSync(join(home, "prompts", "summary.md"), "Summarize $1");
writeFileSync(join(home, "prompts", "again.md"), "/summary $1");

type Body = { messages: { role: string; content: string }[] };
const posts: Body[] = [], gates: Promise<void>[] = [];
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, async fetch(request) {
  posts.push(await request.json() as Body);
  const answer = "answer " + posts.length;
  await gates.shift();
  return Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }] });
} });
writeFileSync(join(home, "settings.json"), '{"defaultProvider":"local","defaultModel":"unit","tools":{}}');
writeFileSync(join(home, "models.json"), JSON.stringify({ providers: { local: { baseUrl: provider.url.origin + "/v1",
  api: "openai-completions", apiKey: "fixture-key", models: [{ id: "unit" }] } } }));

const spawn = (...args: string[]) => Bun.spawn([binary!, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20000 });
async function client(...args: string[]) {
  const child = spawn(...args);
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}
async function wait<T>(label: string, read: () => T | undefined | false): Promise<T> {
  for (const end = performance.now() + 8000; ; await Bun.sleep(5)) {
    const found = read();
    if (found) return found;
    assert(performance.now() < end, label + " timed out");
  }
}
const system = (post: Body) => { assert.equal(post.messages[0]!.role, "system"); return post.messages[0]!.content; };
const asked = (post: Body) => post.messages.at(-1)!.content;

async function serve(...args: string[]) {
  const child = spawn("session", "serve", ...args);
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { done, value } = await reader.read();
    assert(!done, "session failed to start: " + (done && await new Response(child.stderr).text()));
    text += new TextDecoder().decode(value);
  }
  const { id, socket } = JSON.parse(text), frames: any[] = [], peer = createConnection({ path: socket }).setEncoding("utf8");
  let rest = "";
  peer.on("error", () => {}).on("data", chunk => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    frames.push(...lines.map(line => JSON.parse(line)));
  });
  const see = (type: string, at = 0) => wait(type, () => frames.slice(at).find(row => row.type === type));
  const send = (frame: object, type: string) => { const at = frames.length; peer.write(JSON.stringify(frame) + "\n"); return see(type, at); };
  return { child, id, peer, frames, see, send, snapshot: await see("snapshot") };
}

let worker: Awaited<ReturnType<typeof serve>> | undefined, ui: Bun.Subprocess | undefined, terminal: Bun.Terminal | undefined;
try {
  // The commands show the message. They save nothing and ask nobody.
  const before = readdirSync(home).sort();
  const shown = JSON.parse((await client("prompt", "--json")).out);
  assert.deepEqual(shown.segments.filter((s: any) => s.name === "context-file").map((s: any) => s.source),
    [join(cwd, "..", "AGENTS.md"), join(cwd, "AGENTS.md")]);
  assert(shown.prompt.includes("parent rule") && shown.prompt.includes("project rule") && shown.prompt.includes(cwd));
  assert(!JSON.parse((await client("prompt", "--json", "-nc")).out).prompt.includes("rule"));
  assert((await client("prompt", "--cwd", root)).out.includes("Working directory: " + root + "\n"));
  const listed = JSON.parse((await client("skills", "--json")).out).skills;
  assert.deepEqual(listed.map((skill: any) => skill.name).sort(), ["bad", "good"]);
  assert((await client("prompt", "--model")).code);
  assert.deepEqual(readdirSync(home).sort(), before);
  assert.equal(posts.length, 0);

  // Skills in ~/.codedive count, also when the provider settings are in Prime's folder. Saved sessions alone do not.
  const other = join(root, "other"), prime = join(other, ".prime", "agent");
  const skill = (folder: string, name: string) => {
    mkdirSync(join(folder, "skills", name), { recursive: true });
    writeFileSync(join(folder, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\nbody\n`);
  };
  const found = async (more = {}) => {
    const child = Bun.spawn([binary, "skills", "--json"], { cwd, env: { HOME: other, PATH: env.PATH, ...more }, stdout: "pipe" });
    return JSON.parse(await new Response(child.stdout).text()).skills.map((found: any) => found.name);
  };
  mkdirSync(join(other, ".codedive", "sessions"), { recursive: true });
  skill(prime, "theirs");
  writeFileSync(join(prime, "settings.json"), "{}");
  assert.deepEqual(await found(), ["theirs"]);
  skill(join(other, ".codedive"), "mine");
  assert.deepEqual(await found(), ["mine"]);
  assert.deepEqual(await found({ PRIME_AGENT_CODING_AGENT_DIR: prime }), ["mine"]);

  // Print mode sends the same message, and the skill that the prompt names.
  const print = await client("--no-session", "-p", "/skill:good", "at", "home");
  assert.equal(print.out, "answer 1\n");
  assert(print.err.startsWith("codedive: not loaded: ") && print.err.includes("bad/SKILL.md"), print.err);
  // Without Python or a shell a model cannot open the file of a skill, so the message does not name one.
  assert(system(posts[0]!).includes("project rule") && !system(posts[0]!).includes("finds lost keys"));
  assert(asked(posts[0]!).includes("Look under the mat.") && asked(posts[0]!).endsWith("at home"));
  writeFileSync(join(root, "more.txt"), "rule from a file");
  const flags = ["--no-context-files", "--append-system-prompt", "typed rule", "--append-system-prompt", join(root, "more.txt")];
  assert.equal((await client("--no-session", ...flags, "-p", "plain")).code, 0);
  assert(!system(posts[1]!).includes("project rule") && system(posts[1]!).endsWith("typed rule\n\nrule from a file"), system(posts[1]!));
  assert.equal(asked(posts[1]!), "plain");
  assert.equal((await client("--no-session", "-nc", "--system-prompt", "only this", "-p", "plain")).code, 0);
  assert(system(posts[2]!).startsWith("only this"));

  // A chat shows what the user typed, and keeps waiting prompts when a project file changes.
  worker = await serve();
  assert(worker.snapshot.note.includes("bad/SKILL.md") && worker.snapshot.warning === null);
  const held = Promise.withResolvers<void>();
  gates.push(held.promise);
  await worker.send({ type: "prompt", text: "/again now" }, "accepted");
  assert.equal((await worker.see("start")).prompt, "/again now");
  await wait("chat request", () => posts.length === 4);
  assert.equal(asked(posts[3]!), "/summary now");
  const waiting = async () => (await worker!.send({ type: "get_queue" }, "queue")).data.followUp.map((item: any) => item.text);
  for (const message of ["/summary apples", "/summary pears"]) await worker.send({ type: "follow_up", message }, "queued");
  assert.deepEqual(await waiting(), ["/summary apples", "/summary pears"]);
  const edit = { type: "mutate_queued_message", lane: "followUp", index: 0 }, both = "/skill:good compare /skill:good";
  for (const [expectedText, text] of [["/summary apples", both], [both, both + "s"], [both + "s", both]]) {
    const edited = await worker.send({ ...edit, expectedText, mutation: { type: "replace", text } }, "mutation");
    assert.equal(edited.data.status, "applied", JSON.stringify(edited));
  }
  assert.deepEqual(await waiting(), [both, "/summary pears"]);
  worker.child.kill("SIGKILL");
  await worker.child.exited;
  held.resolve();
  writeFileSync(join(cwd, "AGENTS.md"), "changed rule\n");
  const next = Promise.withResolvers<void>();
  gates.push(next.promise);
  worker = await serve("--resume", worker.id);
  await wait("waiting prompt", () => posts.length === 5);
  assert(system(posts[4]!).includes("changed rule") && !system(posts[4]!).includes("project rule"));
  assert(asked(posts[4]!).includes("Look under the mat.") && asked(posts[4]!).endsWith("compare /skill:good"));
  await wait("the prompt on show", () => [worker!.snapshot, ...worker!.frames].some(frame => frame.prompt === both));
  assert.deepEqual(await waiting(), ["/summary pears"]);
  next.resolve();
  await wait("second waiting prompt", () => worker!.frames.filter(frame => frame.type === "done").length === 2);
  assert.equal(asked(posts[5]!), "Summarize pears");
  const { id } = worker;
  worker.child.kill();
  await worker.child.exited;

  // The terminal names the file that was left out and accepts a skill.
  let screen = "";
  terminal = new Bun.Terminal({ cols: 200, rows: 30, data(_, bytes) { screen += Buffer.from(bytes).toString(); } });
  ui = Bun.spawn([binary, "--append-system-prompt", "typed rule"], { cwd, env, terminal });
  await wait("notice", () => screen.includes("ready>") && screen.includes("not loaded: ") && screen.includes("invalid YAML"));
  terminal.write("/skill:good upstairs\r");
  await wait("terminal answer", () => screen.includes("answer 7"));
  assert(screen.includes("› /skill:good upstairs") && !screen.includes("mat."));
  assert(asked(posts[6]!).endsWith("upstairs") && system(posts[6]!).endsWith("typed rule"));
  screen = "";
  terminal.resize(190, 30);
  await wait("lasting notice", () => screen.includes("not loaded: ") && screen.includes("answer 7"));

  // After a crash a prompt goes out again as it was. Its template is not read a second time.
  const lost = Promise.withResolvers<void>();
  gates.push(lost.promise);
  terminal.write("/again later\r");
  await wait("held request", () => posts.length === 8);
  const owned = (pid: string) => {
    try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[1] === "worker" && readFileSync(`/proc/${pid}/environ`, "utf8").includes(root); }
    catch { return false; }
  };
  const workers = readdirSync("/proc").filter(name => /^\d+$/.test(name) && owned(name));
  assert.equal(workers.length, 1);
  process.kill(Number(workers[0]), "SIGKILL");
  await wait("offer to send again", () => screen.includes("Ctrl+R"));
  lost.resolve();
  screen = "";
  terminal.write("\x12");
  await wait("answer after the crash", () => screen.includes("answer 9"));
  assert.deepEqual(posts.slice(7).map(asked), ["/summary later", "/summary later"]);
  assert(screen.includes("› /again later") && !screen.includes("/summary"), screen);

  // A saved chat comes back with what the user typed, also one from print mode.
  assert.equal((await client("-p", "/again", "home")).out, "answer 10\n");
  assert.equal(asked(posts[9]!), "/summary home");
  const titles = (await client("sessions", "--json")).out;
  for (const title of ["/again now", "/skill:good upstairs", "/again home"]) assert(titles.includes(title), titles);
  ui.kill();
  await ui.exited;
  screen = "";
  ui = Bun.spawn([binary, "--resume", id], { cwd, env, terminal });
  await wait("saved chat", () => screen.includes("answer 6"));
  for (const text of ["/again now", both, "/summary pears"]) assert(screen.includes("› " + text), screen);
  assert(!/mat\.|Summarize|\/summary now/.test(screen), screen);

  // The value of an option can look like another option. The command and a chat read it alike.
  for (const flags of [["--system-prompt", "--json"], ["--append-system-prompt", "--cwd"]]) {
    const { prompt } = JSON.parse((await client("prompt", ...flags, "--json")).out);
    assert.equal((await client("--no-session", ...flags, "-p", "plain")).code, 0);
    assert(flags[0] === "--system-prompt" ? prompt.startsWith("--json\n") : prompt.endsWith("\n--cwd"), prompt);
    assert.equal(system(posts.at(-1)!), prompt);
  }
  console.log(JSON.stringify({ requests: posts.length }));
} finally {
  worker?.child.kill();
  ui?.kill();
  await ui?.exited;
  terminal?.close();
  await client("shutdown", "--force");
  provider.stop(true);
  rmSync(root, { recursive: true, force: true });
}
