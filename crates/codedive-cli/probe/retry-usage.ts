// Linux only, loopback HTTP peer, real session commands and journal replay.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const [bin, ...rest] = Bun.argv.slice(2);
assert(process.platform === "linux" && bin && isAbsolute(bin) && !rest.length);
const home = mkdtempSync("/tmp/codedive-retry-usage-");
const env = { HOME: home, CODEDIVE_HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin", PI_OFFLINE: "1" };
writeFileSync(join(home, "settings.json"), JSON.stringify({
  retry: { maxRetries: 2, baseDelayMs: 10 }, tools: { maxRequests: 2 }, compaction: { enabled: false },
}));
// Each Chat failure below follows one billed rejection. The last request
// cannot be retried. Its final bill belongs to the assistant error row.
type Bill = { name: string; usage: object; final: number | null; split: boolean;
  http?: boolean; json?: boolean; trailer?: boolean; labelled?: boolean; provisional?: boolean };
const full = { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 };
const failures: Bill[] = [
  { name: "chat-error", usage: full, final: 14, split: true },
  { name: "chat-labelled", labelled: true, usage: full, final: 14, split: true },
  { name: "chat-revised", provisional: true, usage: full, final: 14, split: true },
  { name: "chat-labelled-revised", labelled: true, provisional: true, usage: full, final: 14, split: true },
  { name: "chat-trailer", trailer: true, usage: full, final: 14, split: true },
  { name: "chat-labelled-trailer", trailer: true, labelled: true, usage: full, final: 14, split: true },
  { name: "chat-json", json: true, usage: full, final: 14, split: true },
  { name: "capped-full", http: true, usage: full, final: 14, split: true },
  { name: "capped-total", http: true, usage: { total_tokens: 14 }, final: 14, split: false },
  { name: "capped-split", http: true, usage: { prompt_tokens: 12, completion_tokens: 2 }, final: 14, split: true },
  { name: "capped-zero", http: true, usage: { total_tokens: 0 }, final: 0, split: false },
  { name: "capped-partial", http: true, usage: { total_tokens: 14, prompt_tokens: 14 }, final: 14, split: false },
  { name: "capped-bad", http: true, usage: { total_tokens: -1 }, final: null, split: false },
];
const plans = [
  { name: "cut", first: 11, total: "18" },
  { name: "framing", first: 13, total: "20" },
  { name: "missing", first: null, total: "7 reported, 1 missing" },
  { name: "exhausted", first: 11, total: "18" },
  { name: "throttle", first: null, total: "7 reported, 1 missing" },
  { name: "responses", first: 6, total: "20" },
  { name: "responses-joined", first: 6, total: "20" },
  { name: "responses-split", first: 6, total: "20" },
  ...failures.map(item => ({ name: item.name, first: 6,
    total: item.final === null ? "6 reported, 1 missing" : String(6 + item.final) })),
];
let plan = plans[0], problem: unknown;
const requests: Buffer[] = [];
const usage = (n: number) => ({ prompt_tokens: n - 1, completion_tokens: 1, total_tokens: n, ignored: "not-a-usage-field" });
const event = (value: object) => "data: " + JSON.stringify(value) + "\n\n";
const server = createServer(socket => {
  let bytes = Buffer.alloc(0);
  socket.on("error", err => { problem ??= err; });
  socket.on("data", chunk => {
    try {
      bytes = Buffer.concat([bytes, chunk]);
      assert(bytes.length < 512 * 1024);
      const end = bytes.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers = bytes.subarray(0,end).toString();
      const native = plan.name.startsWith("responses");
      if (native) {
        assert(/^POST \/v1\/responses HTTP\/1.1/.test(headers) && /authorization: Bearer fixture-native\r?$/im.test(headers));
      } else assert(/^POST \/v1\/chat\/completions HTTP\/1.1/.test(headers) && !/authorization:/i.test(headers));
      const length = Number(/^content-length:\s*(\d+)/im.exec(headers)?.[1]);
      const raw = bytes.subarray(end + 4);
      if (raw.length < length) return;
      assert.equal(raw.length, length);
      const body = JSON.parse(raw.toString());
      if (native) assert.equal(body.model, "usage");
      else assert.equal(body.messages.at(-1).content, plan.name);
      assert(!raw.includes("discard-me"));
      requests.push(raw);
      const first = requests.length === 1;
      assert(requests.length <= 2);
      const bill = failures.find(item => item.name === plan.name);
      const limited = bill ? first || bill.http : first && (native || plan.name === "throttle");
      const cut = first || plan.name === "exhausted";
      const n = first ? plan.first : 7;
      const stream = event({ choices: [{ index: 0, delta: { content: cut ? "discard-me" : "complete" },
        finish_reason: cut ? null : "stop" }] }) +
        (n ? event({ choices: [], usage: usage(2) }) + event({ choices: [], usage: usage(n) }) : "") +
        (cut ? "" : "data: [DONE]\n\n");
      let result = limited ? '{"error":{"message":"busy"}}' : stream;
      if (native) {
        result = first ? JSON.stringify({ error: { message: "busy" }, usage: { input_tokens: 4, output_tokens: 2 } })
          : "event: response.failed\n" + event({ type: "response.failed", response: { id: "resp", status: "failed",
              error: { code: "server_error" }, usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 } } });
      }
      if (bill) {
        const error = { message: "busy" };
        const usage = first ? { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } : bill.usage;
        const earlier = event({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 2, total_tokens: 2 } });
        if (bill.trailer && !first) {
          const failure = (bill.labelled ? "event: error\n" : "") + event({ error });
          const end = event({ choices: [], usage }) + "data: [DONE]\n\n";
          const chunk = (data: string) => Buffer.byteLength(data).toString(16) + "\r\n" + data + "\r\n";
          // Hold the connection open past the end marker. The event, not
          // an eventual HTTP EOF, must settle the error and its final bill.
          socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n\r\n" +
            chunk(earlier + failure) + chunk(end));
          return;
        }
        result = limited || bill.json ? JSON.stringify({ error, usage }) :
          (bill.provisional ? earlier : "") + (bill.labelled ? "event: error\n" : "") + event({ error, usage });
      }
      if (!first && plan.name.startsWith("responses-")) {
        const failure = "event: error\n" + event({ type: "error", code: "server_error", message: "transient" });
        const frame = (payload: string) => Buffer.byteLength(payload).toString(16) + "\r\n" + payload + "\r\n";
        const payload = plan.name === "responses-split" ? frame(failure) + frame(result) : frame(failure + result);
        socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\n" +
          "Transfer-Encoding: chunked\r\n\r\n" + payload + "0\r\n\r\n");
        return;
      }
      const size = Buffer.byteLength(result) + (first && plan.name === "framing" ? 64 : 0);
      socket.end("HTTP/1.1 " + (limited ? "429 Busy" : "200 OK") + "\r\nConnection: close\r\nContent-Type: " +
        (limited || bill?.json ? "application/json" : "text/event-stream") + "\r\nContent-Length: " + size + "\r\n\r\n" + result);
    } catch (err) { problem ??= err; socket.destroy(); }
  });
});

async function check(base: string, id?: string, imported?: 0 | null) {
  const native = plan.name.startsWith("responses");
  const route = native ? ["--provider", "local"] : ["--base-url", base];
  const child = Bun.spawn([bin, "session", "serve", "--offline", ...route, "--model", "usage",
    ...(id ? ["--resume",id] : [])], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 12000 });
  let peer: ReturnType<typeof createConnection> | undefined;
  try {
    const reader = child.stdout.getReader();
    let ready = "";
    while (!ready.includes("\n")) {
      const piece = await reader.read();
      assert(!piece.done, "session closed before readiness");
      ready += Buffer.from(piece.value).toString();
      assert(ready.length < 4096);
    }
    reader.releaseLock();
    const room = JSON.parse(ready.split("\n")[0]);
    assert.equal(room.pid, child.pid);
    if (id) assert.equal(room.id, id);
    const wire = peer = createConnection(room.socket);
    const lines = createInterface({ input: wire })[Symbol.asyncIterator]();
    const send = (obj: object) => wire.write(JSON.stringify(obj) + "\n");
    const receive = async (type: string) => {
      for (;;) {
        const line = await lines.next();
        assert(!line.done, "missing " + type);
        const row = JSON.parse(line.value);
        assert.notEqual(row.type, "error", row.message);
        if (row.type === type) return row;
      }
    };
    await receive("snapshot");
    const bill = failures.find(item => item.name === plan.name);
    if (!id) {
      send({ type: "prompt", text: plan.name });
      const done = await receive("done");
      assert(done.saved);
      assert.equal(Boolean(done.error), !!bill || native || plan.name === "exhausted");
      if (bill) assert.equal(done.tokens, bill.final, bill.name + " live tokens");
    }
    send({ type: "info", command: "context", argument: "" });
    const info = await receive("info");
    send({type:"shutdown"});
    assert.equal(await child.exited, 0);
    assert(!problem, String(problem));
    assert.equal(requests.length, 2);
    assert(requests[0].equals(requests[1]));
    assert(info.body.includes("Total tokens  " + (imported === undefined ? plan.total : imported === 0 ? "7" : "7 reported, 1 missing") + "\n"), info.body);
    const raw = readFileSync(join(home, "sessions", room.id + ".jsonl"), "utf8");
    assert(!raw.includes("not-a-usage-field"));
    const rows = raw.trimEnd().split("\n").map(line => JSON.parse(line));
    const charges = rows.filter(row => row.customType === "model_usage" && row.data.source === "retry_attempt");
    assert.equal(charges.length, 1);
    assert.equal(charges[0].data.usageKnown, plan.first !== null);
    assert.equal(charges[0].data.usage.totalTokens, imported === undefined ? plan.first : imported);
    const answers = rows.filter(row => row.message?.role === "assistant");
    assert.equal(answers.length, 1);
    if (bill) {
      const answer = answers[0].message;
      assert.equal(answer.stopReason, "error");
      assert.equal(answer.usageKnown, bill.final !== null);
      assert.equal(answer.usage.totalTokens, bill.final ?? 0);
      if (bill.split) assert.deepEqual([answer.usage.input, answer.usage.output], [12, 2]);
      else if (bill.final !== null) assert.equal(answer.usageSplitKnown, false);
    } else assert.equal(answers[0].message.usage.totalTokens, native ? 14 : 7);
    if (native) {
      const receipt = charges[0].data, answer = answers[0].message;
      assert.deepEqual([receipt.provider, receipt.modelId, receipt.usage.input, receipt.usage.output], ["local", "usage", 4, 2]);
      assert.deepEqual([answer.stopReason, answer.usageKnown, answer.usage.input, answer.usage.output], ["error", true, 12, 2]);
    }
    if (plan.name !== "exhausted") assert(!raw.includes("discard-me"));
    return room.id as string;
  } finally {
    peer?.destroy();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await child.exited;
  }
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as {port: number}).port + "/v1";
  writeFileSync(join(home, "models.json"), JSON.stringify({ providers: { local: {
    api: "openai-responses", baseUrl: base, apiKey: "fixture-native", models: [{ id: "usage", input: ["text"] }],
  } } }));
  for (plan of plans) {
    requests.length = 0;
    const id = await check(base);
    const savedPath = join(home, "sessions", id + ".jsonl");
    const original = readFileSync(savedPath);
    await check(base, id);
    assert(readFileSync(savedPath).equals(original), plan.name + " reopen changed the journal");
    if (plan.name === "cut") {
      // Simulate a migrated receipt that kept the flag but lost its value.
      // Rewrite only this fixture's closed journal, then reopen without a POST.
      const path = join(home, "sessions", id + ".jsonl");
      const saved = readFileSync(path, "utf8");
      for (const total of [0, null] as const) {
        const lines = saved.trimEnd().split("\n").map(line => JSON.parse(line));
        const charge = lines.find(row => row.data?.source === "retry_attempt").data;
        charge.usage = { totalTokens: total };
        charge.usageKnown = true;
        const changed = lines.map(row => JSON.stringify(row)).join("\n") + "\n";
        writeFileSync(path, changed);
        await check(base, id, total);
        assert.equal(readFileSync(path, "utf8"), changed);
        console.log(JSON.stringify({ imported: total, requests: requests.length, reopened: true }));
      }
    }
    console.log(JSON.stringify({ name: plan.name, sends: requests.length, tokens: plan.total, reopened: true }));
  }
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
