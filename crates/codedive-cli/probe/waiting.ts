// A waiting prompt survives the death of its owner. The in-flight
// prompt does not run a second time when that session is opened.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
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
let holding: Promise<void> | undefined;
const held = Promise.withResolvers<void>(), park = Promise.withResolvers<void>();
const boundary = Promise.withResolvers<void>();
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  try {
    const body = await req.json();
    posts.push(body.messages.slice(1).map(m => m.content));
    const count = posts.length;
    if (holding) { const hold = holding; holding = undefined; await hold; }
    if (count === 1) await held.promise;
    if (count === 5) await park.promise;
    if (count === 8) {
      await boundary.promise;
      return Response.json({choices:[{message:{content:"before boundary", tool_calls:[{
        id:"echo-boundary", type:"function", function:{name:"echo", arguments:'{"text":"done"}'},
      }]},finish_reason:"tool_calls"}]});
    }
    if (count === 9) {
      assert.deepEqual(body.messages.slice(-4), [
        {role:"user",content:"boundary task"},
        {role:"assistant",content:"before boundary",tool_calls:[{
          id:"echo-boundary",type:"function",function:{name:"echo",arguments:'{"text":"done"}'},
        }]},
        {role:"tool",tool_call_id:"echo-boundary",content:'{"text":"done"}'},
        {role:"user",content:"new direction"},
      ], "steering must enter the next POST immediately after the last tool result");
    }
    return Response.json({choices:[{message:{content:"reply " + count},finish_reason:"stop"}]});
  } catch (e) { failure = e; return new Response(null, { status: 400 }); }
} });
const project = ["--offline", "--base-url", provider.url.origin + "/v1"];
let keys: Record<string, string> = {};
const start = (...args: string[]) => Bun.spawn([binary, ...args],
  {cwd, env: { ...env, ...keys }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 35000});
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
async function serve(id?: string, args = project) {
  const proc = start("session", "serve", ...args, "--model", "a", ...(id ? ["--resume", id] : []));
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
  return { id: info.id, proc, socket: info.socket, ...await attach(info.socket) };
}
async function attach(path: string) {
  const frames: any[] = [];
  const peer = createConnection({ path }).setEncoding("utf8");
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
  return {peer, send, frames};
}
async function refuse(...args: string[]) {
  const before = posts.length, child = start(...args);
  owned.add(child);
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(code, 1);
  assert.equal(out, "");
  assert.match(err, /waiting prompts/);
  assert.equal(posts.length, before);
}
// An ordinary submission cannot release work parked by another client,
// even after a new worker takes over the lease. Compare the full transcript
// before resuming as well as the actual prompts received by the provider.
async function parkedAdmission(restart: boolean) {
  const path = restart ? "reopened prompt" : "live follow-up";
  const begin = posts.length;
  let owner = await serve();
  const journal = join(home, "sessions", owner.id + ".jsonl");
  const read = () => readFileSync(journal, "utf8");
  const release = Promise.withResolvers<void>();
  holding = release.promise;
  const first = await owner.send({ type: "prompt", text: "hold the owner" }, "accepted");
  await until("hold already running", () => posts.length === begin + 1);
  const old = await owner.send({ type: "follow_up", message: "parked by operator" }, "queued");
  await owner.send({ type: "abort", turn: first.turn }, "cancelling");
  await until("abort saved", () => owner.frames.some(f => f.type === "done" && f.turn === first.turn && f.saved));
  release.resolve();
  assert((await owner.send({ type: "get_queue" }, "queue")).data.parked);
  const before = read();
  if (restart) {
    owner.peer.destroy();
    owner.proc.kill("SIGKILL");
    await owner.proc.exited;
    assert.equal(owner.proc.signalCode, "SIGKILL");
    owner = await serve(owner.id);
  }
  const writer = restart ? owner : await attach(owner.socket);
  assert(writer.frames[0].queue.parked);
  const offset = owner.frames.length;
  const added = await writer.send(restart ? { type: "prompt", text: path } :
    { type: "follow_up", message: path }, "queued");
  assert(added.queued && added.turn !== old.turn);
  const state = (await owner.send({ type: "get_queue" }, "queue")).data;
  await Bun.sleep(200);
  const starts = () => owner.frames.slice(offset).filter(f => f.type === "start").map(f => f.turn);
  const sent = () => posts.slice(begin + 1).map(row => row.at(-1));
  const check = { path, parked: state.parked, started: starts(), posted: sent(), unchanged: read() === before };
  console.log(JSON.stringify(check));
  if (state.parked && !starts().length && !sent().length && read() === before) {
    assert.deepEqual(state, { parked: true, steering: [], followUp: [
      { turn: old.turn, text: "parked by operator" }, { turn: added.turn, text: path },
    ] });
    await owner.send({ type: "resume_queue" }, "resumed");
    await until("two saved completions", () => owner.frames.some(f => f.type === "done" && f.turn === added.turn && f.saved));
    assert.deepEqual(starts(), [old.turn, added.turn]);
    assert.deepEqual(sent(), ["parked by operator", path]);
    const users = read().trimEnd().split("\n").map(line => JSON.parse(line).message)
      .filter(m => m?.role === "user").map(m => m.content);
    assert.deepEqual(users, ["hold the owner", "parked by operator", path]);
    assert.deepEqual((await owner.send({ type: "get_queue" }, "queue")).data,
      { parked: false, steering: [], followUp: [] });
    console.log(JSON.stringify({ path, explicitResume: true, starts: starts(), sent: sent() }));
  }
  if (writer !== owner) writer.peer.destroy();
  await owner.send({type: "shutdown"}, "closing");
  assert.equal(await owner.proc.exited, 0);
  return check.parked && check.unchanged && !check.started.length && !check.posted.length;
}
// Waiting work runs only with the web search that Python had: the same service, and a key only if there was one.
// No cell runs here, so the interpreter and its extension just have to exist.
async function sameSearch() {
  const online = project.slice(1), settings = join(home, "settings.json");
  const python = join(root, "python3.11"), library = join(root, "cells"), image = ".cpython-311-x86_64-linux-gnu.so";
  mkdirSync(join(library, "child"), { recursive: true });
  for (const path of [python, join(library, "sitecustomize" + image)]) writeFileSync(path, "", { mode: 0o700 });
  linkSync(join(library, "sitecustomize" + image), join(library, "child/rlm" + image));
  const cell = { cell: { python, library } }, yes = { bundledSkills: { websearch: true } }, no = { bundledSkills: { websearch: false } };
  const serper = { SERPER_API_KEY: "fixture-serper" }, both = { ...serper, YOU_API_KEY: "fixture-eco" };
  type State = [settings: object, keys: Record<string, string>, project?: object];
  // The state in which a prompt waits, those that refuse it, and one that runs it.
  const cases: [State, State[], State][] = [
    [[cell, both], [[{ ...cell, webSearchProvider: "eco" }, both], [cell, {}], [{ ...cell, enableBuiltinSkills: false }, both], [{ ...cell, skills: ["!{other,websearch}"] }, both]],
      [cell, { ...both, SERPER_API_KEY: "a newer key" }]],
    [[cell, {}], [[cell, serper], [{ ...cell, ...yes }, {}]], [{ ...cell, ...no }, serper]],
    [[{ ...cell, ...yes }, {}], [[{ ...cell, ...yes }, serper]], [{ ...cell, ...yes }, {}]],
    [[cell, both, no], [[cell, both]], [cell, both, no]],
    // Without Python nothing can search.
    [[{}, {}], [], [yes, both]],
  ];
  const own = join(cwd, ".codedive");
  const apply = ([rules, next, local]: State) => {
    writeFileSync(settings, JSON.stringify(rules));
    keys = next;
    rmSync(own, { recursive: true, force: true });
    if (local) { mkdirSync(own); writeFileSync(join(own, "settings.json"), JSON.stringify(local)); }
  };
  for (const [saved, changed, same] of cases) {
    apply(saved);
    const owner = await serve(undefined, online), begin = posts.length, release = Promise.withResolvers<void>();
    holding = release.promise;
    await owner.send({ type: "prompt", text: "hold" }, "accepted");
    await until("held request", () => posts.length === begin + 1);
    await owner.send({ type: "follow_up", message: "search later" }, "queued");
    owner.peer.destroy();
    owner.proc.kill("SIGKILL");
    await owner.proc.exited;
    release.resolve();
    for (const state of changed) {
      apply(state);
      await refuse("session", "serve", ...online, "--model", "a", "--resume", owner.id);
    }
    apply(same);
    const next = await serve(owner.id, online);
    await until("waiting prompt", () => next.frames.find(row => row.type === "done" && row.saved && !row.error));
    assert.deepEqual(posts.slice(begin + 1).map(row => row.at(-1)), ["search later"]);
    await next.send({ type: "shutdown" }, "closing");
    assert.equal(await next.proc.exited, 0);
  }
  rmSync(settings);
  keys = {};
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
  // What an offline session left waiting never runs with fewer limits.
  await refuse("session", "serve", ...project.slice(1), "--model", "a", "--resume", first.id);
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
  // A parked queue must stay parked across SIGKILL. Editing and swapping
  // are separate commits, both of which must be visible on a fresh socket.
  const frozen = await serve(first.id);
  const active = await frozen.send({ type: "prompt", text: "another task" }, "accepted");
  await until("held parking turn", () => posts.length === 5);
  const later = await frozen.send({ type: "follow_up", message: "later" }, "queued");
  const ahead = await frozen.send({ type: "steer", message: "old" }, "queued");
  const urgent = await frozen.send({ type: "steer", message: "now" }, "queued");
  const edit = async (index: number, turn: number, expectedText: string, mutation: object) => {
    const result = await frozen.send({ type: "mutate_queued_message", lane: "steering",
      index, turn, expectedText, mutation }, "mutation");
    return result.data.status;
  };
  assert.equal(await edit(0, ahead.turn, "old", {type: "replace", text: "edited"}), "applied");
  assert.equal(await edit(1, urgent.turn, "now", {type: "move", direction: -1}), "applied");
  assert.equal(await edit(0, ahead.turn, "edited", {type: "delete"}), "rejected");
  await frozen.send({ type: "abort", turn: active.turn }, "cancelling");
  await until("aborted before kill", () => frozen.frames.find(row => row.type === "done" && row.turn === active.turn));
  park.resolve();
  const expectedQueue = {
    steering: [{turn: urgent.turn, text: "now"}, {turn: ahead.turn, text: "edited"}],
    followUp: [{turn: later.turn, text: "later"}], parked: true,
  };
  assert.deepEqual((await frozen.send({type: "get_queue"}, "queue")).data, expectedQueue);
  frozen.peer.destroy();
  frozen.proc.kill("SIGKILL");
  await frozen.proc.exited;
  assert.equal(frozen.proc.signalCode, "SIGKILL");
  const restored = await serve(first.id);
  assert.deepEqual(restored.frames[0].queue, expectedQueue);
  const idle = await restored.send({ type: "steer", message: "do not run", requireBusy: true }, "queued");
  assert.equal(idle.queued, false);
  assert.deepEqual((await restored.send({type: "get_queue"}, "queue")).data, expectedQueue);
  assert.equal(posts.length, 5);
  await restored.send({ type: "resume_queue" }, "resumed");
  await until("restored queue drained", () => restored.frames.find(row => row.type === "done" && row.turn === later.turn));
  assert.deepEqual(posts.slice(5).map(row => row.slice(posts[4].length)), [
    ["now", "edited"], ["now", "edited", "reply 6", "later"],
  ]);
  assert.deepEqual(restored.frames.filter(row => row.type === "done").map(row => row.turn),
    [urgent.turn, ahead.turn, later.turn]);
  assert.deepEqual((await restored.send({type: "get_queue"}, "queue")).data,
    {steering: [], followUp: [], parked: false});
  await restored.send({type:"prompt",text:"boundary task"}, "accepted");
  await until("held before tool boundary", () => posts.length === 8);
  const followAfter = await restored.send({ type:"follow_up",message:"wait until next" }, "queued");
  await restored.send({ type:"steer",message:"new direction",requireBusy:true }, "queued");
  boundary.resolve();
  await until("post-boundary answer", () => restored.frames.some(row => row.type === "done" &&
    row.turn === followAfter.turn && row.saved && !row.error));
  assert.equal(posts.length, 10);
  assert.deepEqual(posts[9].slice(-3), ["new direction", "reply 9", "wait until next"]);
  await restored.send({type: "shutdown"}, "closing");
  assert.equal(await restored.proc.exited, 0);
  const restarted = await parkedAdmission(true);
  const live = await parkedAdmission(false);
  assert(restarted && live, "ordinary input released parked work");
  await sameSearch();
  console.log("PASS private durable queue, cancellation, route and search check, equal prompts, stale ticket cleanup, edit, swap, park, SIGKILL, resume and a tool boundary");
} finally {
  held.resolve();
  park.resolve();
  boundary.resolve();
  for (const peer of peers) peer.destroy();
  for (const child of owned) {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await child.exited;
  }
  await provider.stop(true);
  rmSync(root, {force:true, recursive:true});
}
