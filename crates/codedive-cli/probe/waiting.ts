// A waiting prompt survives the death of its owner. The in-flight
// prompt does not run a second time when that session is opened.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const binary = Bun.argv[2];
assert(binary && isAbsolute(binary) && process.platform === "linux");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-wait-"));
const home = join(root, "home"), cwd = join(root, "project");
mkdirSync(home);
mkdirSync(cwd);
const env = { HOME: root, CODEDIVE_HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin" };
const posts: string[][] = [];
let failure: unknown;
const held = Promise.withResolvers<void>();
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  try {
    const body = await req.json();
    posts.push(body.messages.slice(1).map(m => m.content));
    const count = posts.length;
    if (count === 1) await held.promise;
    return Response.json({choices:[{message:{content:"reply " + count},finish_reason:"stop"}]});
  } catch (e) { failure = e; return new Response(null, { status: 400 }); }
} });
const project = ["--offline", "--base-url", provider.url.origin + "/v1"];
const start = (...args: string[]) => Bun.spawn([binary, ...args],
  {cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 35000});
const owned = new Set<ReturnType<typeof start>>();
const peers = new Set<ReturnType<typeof createConnection>>();
async function until(label: string, read: () => any) {
  const end = performance.now() + 10000;
  for (;;) {
    if (failure) throw failure;
    const item = read();
    if (item) return item;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(5);
  }
}
async function serve(id?: string) {
  const proc = start("session", "serve", ...project, "--model", "a", ...(id ? ["--resume", id] : []));
  owned.add(proc);
  let text = "";
  const reader = proc.stdout.getReader();
  while (!text.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) throw Error("session failed to start " + await new Response(proc.stderr).text());
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const info = JSON.parse(text);
  if (id) assert.equal(info.id, id);
  const frames: any[] = [];
  const peer = createConnection({ path: info.socket }).setEncoding("utf8");
  peers.add(peer);
  peer.on("error", e => { failure = e; });
  let rest = "";
  peer.on("data", chunk => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) frames.push(JSON.parse(line));
  });
  await until("snapshot", () => frames.find(row => row.type === "snapshot"));
  const send = async (frame: object, type: string) => {
    const at = frames.length;
    peer.write(JSON.stringify(frame) + "\n");
    return until(type, () => frames.slice(at).find(row => row.type === type));
  };
  return {id: info.id, proc, peer, send};
}
async function refuse(...args: string[]) {
  const child = start(...args);
  owned.add(child);
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(code, 1);
  assert.equal(out, "");
  assert.match(err, /waiting prompts/);
  assert.equal(posts.length, 1);
}
try {
  const first = await serve();
  const ask = (text: string, kind: string) => first.send({ type: "prompt", text }, kind);
  const journal = join(home, "sessions", first.id + ".jsonl");
  await ask("started", "accepted");
  await until("active request", () => posts.length);
  const queued = await ask("same", "queued");
  const folder = join(home, readdirSync(home).find(name => name.startsWith("waiting-"))!);
  const files = () => readdirSync(folder).map(name => join(folder, name));
  assert.equal(files().length, 1, "acknowledged a prompt without a ticket");
  const [ticket] = files();
  const raw = readFileSync(ticket, "utf8");
  assert.equal(statSync(ticket).mode & 0o777, 0o600);
  assert.equal(JSON.parse(raw).turn, queued.turn);
  assert.equal(JSON.parse(raw).text, "same");
  const dropped = await ask("discard", "queued");
  await ask("same", "queued");
  await first.send({ type: "cancel", turn: dropped.turn }, "cancelling");
  assert.equal(files().length, 2);
  assert(!readFileSync(journal, "utf8").includes("same"), "queued work entered model history prematurely");
  first.peer.destroy();
  first.proc.kill("SIGKILL");
  await first.proc.exited;
  assert.equal(first.proc.signalCode, "SIGKILL");
  held.resolve();
  await refuse("session", "serve", ...project, "--model", "b", "--resume", first.id);
  await refuse("-p", ...project, "--model", "a", "--resume", first.id, "jump the queue");
  const resumed = await serve(first.id);
  const rows = () => readFileSync(journal, "utf8").trimEnd().split("\n").slice(1).map(s => JSON.parse(s));
  await until("queued final answer", () => rows().length === 5);
  assert.deepEqual(posts, [["started"], ["started", "same"], ["started", "same", "reply 2", "same"]]);
  assert.equal(rows()[1].id, JSON.parse(raw).ticket);
  assert.equal(files().length, 0);
  await resumed.send({type: "shutdown"}, "closing");
  assert.equal(await resumed.proc.exited, 0);
  // Model a power loss between user row sync and ticket deletion.
  writeFileSync(ticket, raw, { mode: 0o600, flag: "wx" });
  const last = await serve(first.id);
  assert(!existsSync(ticket));
  await last.send({type: "prompt", text: "finish"}, "accepted");
  await until("final prompt", () => rows().length === 7);
  assert.deepEqual(posts.slice(3), [["started", "same", "reply 2", "same", "reply 3", "finish"]]);
  await last.send({type: "shutdown"}, "closing");
  assert.equal(await last.proc.exited, 0);
  console.log("PASS private durable queue, cancellation, SIGKILL, route check, no overtaking, exactly two equal turns, stale ticket cleanup");
} finally {
  held.resolve();
  for (const peer of peers) peer.destroy();
  for (const child of owned) {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await child.exited;
  }
  await provider.stop(true);
  rmSync(root, {force:true, recursive:true});
}
