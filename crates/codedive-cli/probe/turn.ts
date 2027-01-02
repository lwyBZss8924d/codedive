// Exercise ordinary words, redaction across event boundaries and a late
// failure, all through a live local session. All credentials are synthetic.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { appendFileSync, truncateSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const binary = Bun.argv[2];
assert(isAbsolute(binary));
process.umask(0o077);
const root = mkdtempSync("/tmp/codedive-turn-");
// The final "ok" answer is a possible credential prefix until completion.
const marker = "ok-" + crypto.randomUUID().slice(0, 12);
let pending = "", savedBytes = 0;
let posts = 0, fault: unknown;
const data = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const fragment = (content: string) => data({ choices: [{ delta: { content } }] });
const end = "data: [DONE]\n\n";
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  try {
    const token = posts++ === 0 ? "test" : marker;
    assert(request.headers.get("authorization") === "Bearer " + token);
    const body = await request.text();
    assert(!body.includes(marker));
    const messages = JSON.parse(body).messages, prompt = messages.at(-1).content;
    let frames: string[];
    if (prompt === "run the test suite") frames = [fragment("test"), fragment(" passed")];
    else if (prompt === "first") frames = [fragment("reply Ω " + marker.slice(0, 6)), fragment(marker.slice(6))];
    else if (prompt === "second") frames = [fragment("uncommitted"), "event: error\n" + data({ message: "busy " + marker })];
    else {
      assert.equal(prompt, "again");
      const history = messages.slice(1).map((m: any) => m.content);
      assert.deepEqual(history, ["first", "reply Ω [redacted]", "second", "again"]);
      // A conflicting tail forces the journal's normal retry path.
      savedBytes = readFileSync(pending).length;
      appendFileSync(pending, "!");
      frames = [fragment("ok")];
    }
    return new Response(new ReadableStream({ async start(out) {
      for (const frame of [...frames, end]) {
        out.enqueue(new TextEncoder().encode(frame));
        if (frame !== end && !(token === "test" && frame === frames.at(-1))) await Bun.sleep(35);
      }
      out.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } catch (e) { fault = e; return new Response(null, { status: 400 }); }
} });

async function check(local: boolean) {
  const home = join(root, local ? "placeholder" : "named");
  mkdirSync(home, { mode: 0o700 });
  const config = { providers: { demo: { baseUrl: provider.url.origin + "/v1", apiKey: local ? "test" : "PRETEND_KEY" } } };
  writeFileSync(join(home, "models.json"), JSON.stringify(config));
  const proc = Bun.spawn([binary, "session", "serve", "--provider", "demo", "--model", "mock", "--offline"],
    { cwd: root, env: { CODEDIVE_HOME: home, HOME: root, PRETEND_KEY: marker, PATH: "/usr/bin:/bin" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20000 });
  let client: ReturnType<typeof createConnection> | undefined;
  try {
    const start = proc.stdout.getReader();
    let info = "";
    while (!info.includes("\n")) {
      const { value, done } = await start.read();
      assert(!done);
      info += new TextDecoder().decode(value);
    }
    const { socket, id } = JSON.parse(info);
    start.releaseLock();
    pending = join(home, "sessions", id + ".jsonl");
    const rows: any[] = [];
    let buffer = "";
    client = createConnection({ path: socket }).setEncoding("utf8");
    client.on("error", e => { fault = e; });
    client.on("data", chunk => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const row = JSON.parse(line);
        // Both a burst ending with DONE and a redacted tail arrive with their journal row.
        if (row.type === "delta" && (row.text === "ok" || row.text.endsWith(" passed"))) {
          const journal = readFileSync(join(home, "sessions", id + ".jsonl"), "utf8");
          const last = JSON.parse(journal.trimEnd().split("\n").at(-1)!).message;
          assert.equal(last.role, "assistant");
          assert.equal(last.content[0].text, local ? "test passed" : "ok");
        }
        rows.push(row);
      }
    });
    async function until(kind: string, after: number) {
      const stop = Date.now() + 4000;
      while (Date.now() < stop) {
        if (fault) throw fault;
        const reply = rows.slice(after).find(r => r.type === kind);
        if (reply) return reply;
        await Bun.sleep(4);
      }
      throw Error("missing " + kind);
    }
    await until("snapshot", 0);
    if (!local) {
      client.write(JSON.stringify({ type: "prompt", text: marker }) + "\n");
      assert(/credential/.test((await until("error", 0)).message));
      assert.equal(posts, 1);
    }
    for (const prompt of local ? ["run the test suite"] : ["first", "second", "again"]) {
      const at = rows.length;
      client.write(JSON.stringify({ type: "prompt", text: prompt }) + "\n");
      if (prompt === "again") {
        const warning = await until("warning", at);
        assert.match(warning.message, /unexpected concurrent write/);
        assert.equal(readFileSync(pending).length, savedBytes + 1);
        assert(!rows.slice(at).some(row => row.type === "delta" || row.type === "done"));
        truncateSync(pending, savedBytes);
      }
      const done = await until("done", at);
      if (prompt === "again") {
        assert.deepEqual(rows.slice(at).filter(row => row.type === "delta").map(row => row.text), ["ok"]);
        assert.equal(readFileSync(pending, "utf8").trimEnd().split("\n")
          .filter(line => JSON.parse(line).message?.content?.[0]?.text === "ok").length, 1);
      }
      assert(done.saved);
      const text = rows.slice(at).filter(row => row.type === "delta").map(row => row.text).join("");
      assert(!text.includes(marker) && !JSON.stringify(rows).includes(marker));
      if (prompt === "second") assert.match(done.error, /busy \[redacted\]/);
      else {
        assert.equal(done.error, null);
        assert.equal(text, local ? "test passed" : prompt === "first" ? "reply Ω [redacted]" : "ok");
      }
      assert(!readFileSync(join(home, "sessions", id + ".jsonl"), "utf8").includes(marker));
    }
    client.write('{"type":"shutdown"}\n');
    assert.equal(await proc.exited, 0);
    assert(!(await new Response(proc.stderr).text()).includes(marker));
  } finally {
    client?.destroy();
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    await proc.exited;
  }
}

try {
  await check(true);
  await check(false);
  assert.equal(posts, 4);
  if (fault) throw fault;
  console.log("PASS placeholder, split credential, refusal, late failure and next context");
} finally {
  provider.stop(true);
  rmSync(root, { recursive: true, force: true });
}
