// Offline Linux test. Only a new, empty, private 4 MiB tmpfs mounted at
// /budget may be filled. The answers and credential marker are synthetic.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, truncateSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const bin = Bun.argv[2];
assert(bin && isAbsolute(bin) && Bun.argv.length === 3 && process.platform === "linux");
process.umask(0o077);
const space = statfsSync("/budget");
assert(Number(space.type) === 0x01021994 && Number(space.bsize) * Number(space.blocks) === 4 * 1024 * 1024);
assert(readFileSync("/proc/self/mountinfo", "utf8").split("\n").some(row =>
  row.split(" ")[4] === "/budget" && row.includes(" - tmpfs ")));
assert.deepEqual(readdirSync("/budget"), []);

const home = mkdtempSync("/budget/session-"), ballast = join(home, "fill");
const env = { CODEDIVE_HOME: home, HOME: home, PATH: "/usr/bin:/bin", TMPDIR: "/tmp" };
function fill() {
  const fd = openSync(ballast, "wx", 0o600);
  try {
    const block = Buffer.alloc(65536);
    for (let n = 0; n < 66; n++) writeSync(fd, block);
    throw Error("expected a full test volume");
  } catch (e) { assert.equal((e as NodeJS.ErrnoException).code, "ENOSPC"); }
  finally { closeSync(fd); }
  assert.equal(Number(statfsSync(home).bfree), 0);
}
function release() { rmSync(ballast); }

const answer = "full Ω\n".repeat(10000);
const requests: string[][] = [];
let failure: unknown;
const unhold = Promise.withResolvers<void>();
const data = (text: string) => "data: " + JSON.stringify({ choices: [{ delta: { content: text } }] }) + "\n\n";
const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  try {
    const messages = (await request.json()).messages.slice(1).map((m: {content: string}) => m.content);
    requests.push(messages);
    if (messages.at(-1) === "fill") {
      const enc = new TextEncoder();
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(enc.encode(data(answer.slice(0, 5))));
          await unhold.promise;
          fill();
          controller.enqueue(enc.encode(data(answer.slice(5)) + "data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({ choices: [{ message: { content: "recovered" }, finish_reason: "stop" }] });
  } catch (e) { failure = e; return new Response(null, { status: 400 }); }
} });

async function wait(check: () => boolean, what: string) {
  const end = performance.now() + 8000;
  while (!check()) {
    if (failure) throw failure;
    assert(host.exitCode === null && !host.signalCode, "session exited during " + what);
    assert(performance.now() < end, what + " timed out");
    await Bun.sleep(5);
  }
}
const args = [bin, "session", "serve", "--offline", "--base-url", mock.url.origin + "/v1", "--model", "test"];
const full = openSync("/dev/full", "w");
const host = Bun.spawn(args, { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: full, timeout: 32000 });
closeSync(full);

let peer: ReturnType<typeof createConnection> | undefined;
try {
  const reader = host.stdout.getReader(), decoder = new TextDecoder();
  let start = "";
  while (!start.includes("\n")) {
    const { done, value } = await reader.read();
    assert(!done);
    start += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const { socket, id, pid } = JSON.parse(start);
  assert.equal(pid, host.pid);
  const second = Bun.spawn([...args, "--resume", id], { cwd: home, env, stdin: "ignore",
    stdout: "pipe", stderr: "pipe", timeout: 5000 });
  const [code, reason] = await Promise.all([second.exited, new Response(second.stderr).text()]);
  assert.notEqual(code, 0);
  assert(reason.includes("pid " + pid), "second writer must name the actual lease owner");
  const file = join(home, "sessions", id + ".jsonl");
  const before = readFileSync(file);
  const notices: string[] = [], refused: string[] = [];
  let saved = 0, accepted = 0, ready = false, text = "", tail = "";
  peer = createConnection({ path: socket }).setEncoding("utf8");
  peer.on("error", error => { failure = error; });
  peer.on("data", chunk => {
    try {
      const lines = (tail + chunk).split("\n");
      tail = lines.pop()!;
      for (const raw of lines) {
        const event = JSON.parse(raw);
        if (event.type === "snapshot") { ready = true; text = event.text; }
        if (event.type === "start") text = "";
        if (event.type === "accepted") accepted++;
        if (event.type === "delta") text += event.text;
        if (event.type === "error") refused.push(event.message);
        if (event.type === "warning") notices.push(event.message);
        if (event.type === "done") { assert(event.saved && !event.error); saved++; }
      }
    } catch (e) { failure = e; }
  });
  const ask = (text: string) => peer!.write(JSON.stringify({ type: "prompt", text }) + "\n");
  await wait(() => ready, "snapshot");

  fill();
  ask("tiny");
  await wait(() => refused.length === 1 || accepted !== 0, "small prompt on full volume");
  assert.equal(accepted, 0);
  assert.equal(requests.length, 0);
  assert(readFileSync(file).equals(before));
  // Leave one block, insufficient for the actual row. The initial space
  // check now passes and a partial append must be rolled back.
  truncateSync(ballast, statSync(ballast).size - Number(space.bsize));
  assert.equal(Number(statfsSync(home).bfree), 1);
  ask("refused".repeat(1800));
  await wait(() => refused.length === 2, "failed partial user append");
  assert.equal(accepted, 0);
  assert.equal(requests.length, 0);
  assert(readFileSync(file).equals(before), "prompt rollback did not restore the initial file");
  release();
  ask("fill");
  await wait(() => text === answer.slice(0, 5), "first delta");
  unhold.resolve();
  await wait(() => text === answer && notices.length > 0, "full answer and reason");
  assert.equal(saved, 0);
  assert.equal(accepted, 1);
  ask("refused while pending");
  await wait(() => refused.length === 3, "pending refusal");
  assert([...refused, ...notices].every(v => /no space left on device/i.test(v)));
  await Bun.sleep(600);
  assert.equal(saved, 0);
  assert.equal(requests.length, 1);
  release();
  await wait(() => saved === 1, "in-process sync retry");
  ask("next");
  await wait(() => saved === 2, "next answer");
  assert.equal(text, "recovered");
  assert.equal(accepted, 2);
  assert.deepEqual(requests, [["fill"], ["fill", answer, "next"]]);
  const rows = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 5);
  assert.equal(new Set(rows.map(row => row.id)).size, 5);
  assert.equal(rows[2].message.content[0].text, answer);
  assert.equal(rows[4].message.content[0].text, "recovered");
  peer.write('{"type":"shutdown"}\n');
  assert.equal(await host.exited, 0);
  if (failure) throw failure;
  console.log("PASS live lease, full stderr, three ENOSPC refusals, partial write rollback, retry without restart and two durable turns");
} finally {
  unhold.resolve();
  peer?.destroy();
  if (host.exitCode === null && !host.signalCode) host.kill("SIGKILL");
  await host.exited;
  mock.stop(true);
  rmSync(home, { recursive: true, force: true });
}
