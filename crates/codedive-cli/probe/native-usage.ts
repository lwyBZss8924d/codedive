// Linux fixture for terminal provider usage. Run in a disposable --init --network=none guest:
//   bun native-usage.ts /absolute/path/to/codedive
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const [binary, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && binary && isAbsolute(binary) && extra.length === 0,
  "usage: bun native-usage.ts /absolute/path/to/codedive");
process.umask(0o077);

const apiKey = "native-usage-fixture-key";
const awsKey = "native-usage-fixture-aws-id";
const account = "native-usage-fixture-account";
const accountClaim = Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: account },
})).toString("base64url");
const codexKey = "fixture." + accountClaim + ".fixture";
const model = "unit";

const routes = [
  { api: "openai-completions", family: "chat", base: "/v1", path: "/v1/chat/completions", body: "messages" },
  { api: "anthropic-messages", family: "anthropic", base: "", path: "/v1/messages", body: "messages" },
  { api: "openai-responses", family: "responses", base: "/v1", path: "/v1/responses", body: "input" },
  { api: "azure-openai-responses", family: "responses", base: "/openai/v1", path: "/openai/v1/responses", body: "input" },
  { api: "openai-codex-responses", family: "responses", base: "/backend-api", path: "/backend-api/codex/responses", body: "input" },
  { api: "google-generative-ai", family: "google", base: "/v1beta", path: "/v1beta/models/unit:streamGenerateContent", body: "contents" },
  { api: "google-vertex", family: "google", base: "/v1", path: "/v1/models/unit:streamGenerateContent", body: "contents" },
  { api: "mistral-conversations", family: "mistral", base: "", path: "/v1/chat/completions", body: "messages" },
  { api: "bedrock-converse-stream", family: "bedrock", base: "", path: "/model/unit/converse-stream", body: "messages" },
] as const;
type Route = typeof routes[number];
type Variant = "before" | "inside" | "after" | "unlabelled" | "short-http" | "sse-eof" | "ambiguous";
type Scenario = { route: Route; retry: boolean; variant: Variant };
const pair = (route: Route, variant: Variant): Scenario[] => [
  { route, variant, retry: false }, { route, variant, retry: true },
];
const cases = [
  ...routes.flatMap(route => (["before", "inside", "after"] as const).flatMap(at => pair(route, at))),
  ...pair(routes[0], "unlabelled"),
  ...routes.filter(route => route.family === "responses").flatMap(route =>
    [...pair(route, "short-http"), ...pair(route, "sse-eof"), ...pair(route, "ambiguous")]),
];

function sse(body: object | "[DONE]", label?: string): Buffer {
  const data = body === "[DONE]" ? body : JSON.stringify(body);
  return Buffer.from((label ? "event: " + label + "\n" : "") + "data: " + data + "\n\n");
}

function event(type: string, body: object = {}): Buffer {
  return sse({ ...body, type }, type);
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function awsFrame(name: string, body: object, exception = false): Buffer {
  const headers = Buffer.concat([
    [":message-type", exception ? "exception" : "event"],
    [exception ? ":exception-type" : ":event-type", name],
    [":content-type", "application/json"],
  ].map(([key, value]) => {
    const k = Buffer.from(key), v = Buffer.from(value);
    return Buffer.concat([Buffer.from([k.length]), k, Buffer.from([7, v.length >> 8, v.length & 255]), v]);
  }));
  const data = Buffer.from(JSON.stringify(body));
  const prelude = Buffer.concat([uint32(16 + headers.length + data.length), uint32(headers.length)]);
  const frame = Buffer.concat([prelude, uint32(Bun.hash.crc32(prelude)), headers, data]);
  return Buffer.concat([frame, uint32(Bun.hash.crc32(frame))]);
}

function usage(family: Route["family"], billed429: boolean): object {
  const input = billed429 ? 4 : 12;
  const output = 2;
  const total = input + output;
  switch (family) {
    case "anthropic":
      return billed429 ? { input_tokens: input, output_tokens: output }
        : { input_tokens: 9, output_tokens: output, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 };
    case "bedrock":
      return billed429 ? { inputTokens: input, outputTokens: output, totalTokens: total }
        : { inputTokens: 9, outputTokens: output, totalTokens: total, cacheReadInputTokens: 2, cacheWriteInputTokens: 1 };
    case "google":
      return { promptTokenCount: input, candidatesTokenCount: output, totalTokenCount: total,
        cachedContentTokenCount: billed429 ? 0 : 3 };
    case "responses":
      return { input_tokens: input, output_tokens: output, total_tokens: total,
        input_tokens_details: { cached_tokens: billed429 ? 0 : 3 } };
    case "mistral":
      return { prompt_tokens: input, completion_tokens: output, total_tokens: total,
        prompt_tokens_details: { cached_tokens: billed429 ? 0 : 3 } };
    case "chat":
      return { prompt_tokens: input, completion_tokens: output, total_tokens: total };
  }
}

function throttle(scenario: Scenario): object {
  const bill = usage(scenario.route.family, true);
  const message = "fixture throttled attempt";
  switch (scenario.route.family) {
    case "anthropic":
      return { type: "error", error: { type: "rate_limit_error", message }, usage: bill };
    case "google":
      return { error: { code: 429, status: "RESOURCE_EXHAUSTED", message }, usageMetadata: bill };
    case "bedrock":
      return { __type: "ThrottlingException", message, usage: bill };
    default:
      return { error: { code: "rate_limit_exceeded", message }, usage: bill };
  }
}

function failures(scenario: Scenario, message: string): Buffer[] {
  const { route, variant } = scenario;
  const bill = usage(route.family, false);
  const inside = variant === "inside" || variant === "unlabelled";
  const extra = inside ? { usage: bill } : {};
  function around(fault: Buffer, report: Buffer) {
    return inside ? [fault] : variant === "before" ? [report, fault] : [fault, report];
  }
  switch (route.family) {
    case "chat":
      return around(sse({ error: { message }, ...extra }, variant === "unlabelled" ? undefined : "error"),
        sse({ choices: [], usage: bill }));
    case "anthropic": {
      const start = event("message_start", { message: { id: "fixture-msg", type: "message", role: "assistant",
        model, content: [], usage: { ...bill, output_tokens: 0 } } });
      const fault = event("error", { error: { type: "api_error", message }, ...extra });
      const last = event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
      return [start, ...around(fault, last), event("message_stop")];
    }
    case "responses": {
      const error = event("error", { code: "server_error", message });
      const progress = event("response.in_progress", {
        response: { id: "fixture-response", status: "in_progress", usage: bill },
      });
      if (variant === "before") return [progress, error, sse("[DONE]")];
      // Stop in HTTP framing after a complete bill, before a terminal event.
      if (variant === "short-http") return [progress];
      if (variant === "ambiguous") {
        // Neither duplicate is allowed to replace the last unambiguous report.
        const bad = '{"usage":{"total_tokens":701},"usage":{"total_tokens":702}}';
        const frame = 'data: {"type":"response.in_progress","response":' + bad + '}\n\n';
        return [progress, Buffer.from(frame), error, sse("[DONE]")];
      }
      const failed = event("response.failed", { response: { id: "fixture-response", status: "failed",
        error: { code: "server_error", message }, usage: bill } });
      // HTTP is complete here, but the final SSE line has no newline.
      if (variant === "sse-eof") return [error, failed.subarray(0, -2)];
      return inside ? [failed] : [error, failed];
    }
    case "google":
      return around(sse({ error: { code: 500, status: "INTERNAL", message }, ...(inside ? {usageMetadata: bill} : {}) }),
        sse({ usageMetadata: bill }));
    case "mistral":
      return [...around(sse({ error: { code: 500, type: "server_error", message }, ...extra }),
        sse({ choices: [], usage: bill })), sse("[DONE]")];
    case "bedrock": {
      const start = awsFrame("messageStart", { role: "assistant" });
      const fault = awsFrame("modelStreamErrorException", { originalStatusCode: 500, originalMessage: message, ...extra }, true);
      return [start, ...around(fault, awsFrame("metadata", { usage: bill }))];
    }
  }
}

function validateRequest(headers: string, body: Buffer, route: Route, prompt: string): void {
  const [line, ...fields] = headers.split("\r\n");
  const word = /^POST (\/\S+) HTTP\/1\.1$/.exec(line ?? "");
  assert(word, "expected a local HTTP/1.1 POST");
  const url = new URL(word[1]!, "http://127.0.0.1");
  assert.equal(url.pathname, route.path, "request path");
  const header = (key: string) => fields.find(field => field.toLowerCase().startsWith(key + ":"))
    ?.slice(key.length + 1).trim();
  switch (route.api) {
    case "anthropic-messages":
      assert(header("x-api-key") === apiKey, "Anthropic fixture auth");
      break;
    case "azure-openai-responses":
      assert(header("api-key") === apiKey, "Azure fixture auth");
      assert.equal(url.searchParams.get("api-version"), "v1");
      break;
    case "openai-codex-responses":
      assert(header("authorization") === "Bearer " + codexKey && header("chatgpt-account-id") === account,
        "Codex fixture auth and account");
      break;
    case "google-generative-ai":
    case "google-vertex":
      assert(header("x-goog-api-key") === apiKey, "Google fixture auth");
      assert.equal(url.searchParams.get("alt"), "sse");
      break;
    case "bedrock-converse-stream":
      assert(header("authorization")?.startsWith("AWS4-HMAC-SHA256 Credential=" + awsKey + "/"),
        "Bedrock SigV4 fixture auth");
      assert(header("x-amz-date") && header("x-amz-content-sha256"), "Bedrock signed request headers");
      break;
    default:
      assert(header("authorization") === "Bearer " + apiKey, "fixture bearer auth");
  }
  const parsed = JSON.parse(body.toString("utf8"));
  const payload = parsed[route.body];
  assert(Array.isArray(payload) && JSON.stringify(payload).includes(prompt), "outbound user prompt");
  if (route.family !== "google" && route.family !== "bedrock") assert.equal(parsed.model, model, "outbound model");
}

function loopback(scenario: Scenario, prompt: string, message: string) {
  const requests: Buffer[] = [];
  const problems: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", error => problems.push("fixture socket: " + error.message));
    let bytes = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      try {
        assert.equal(socket.remoteAddress, "127.0.0.1");
        bytes = Buffer.concat([bytes, chunk]);
        assert(bytes.length < 512 * 1024, "request exceeds fixture bound");
        const marker = bytes.indexOf("\r\n\r\n");
        if (marker < 0) return;
        const headers = bytes.subarray(0, marker).toString("utf8");
        const length = Number(/^content-length:\s*(\d+)\r?$/im.exec(headers)?.[1]);
        assert(Number.isSafeInteger(length) && length > 0 && length < 512 * 1024, "bounded Content-Length required");
        const body = bytes.subarray(marker + 4);
        if (body.length < length) return;
        socket.off("data", receive);
        assert.equal(body.length, length, "one request per connection");
        requests.push(body);
        validateRequest(headers, body, scenario.route, prompt);
        assert(requests.length <= (scenario.retry ? 2 : 1), "unexpected POST");
        if (scenario.retry && requests.length === 1) {
          const payload = JSON.stringify(throttle(scenario));
          const exception = scenario.route.family === "bedrock" ? "x-amzn-errortype: ThrottlingException\r\n" : "";
          socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: 0\r\n" + exception +
            "Content-Type: application/json\r\nContent-Length: " + Buffer.byteLength(payload) + "\r\n\r\n" + payload);
          return;
        }
        const parts = failures(scenario, message);
        const stream = Buffer.concat(parts);
        const media = scenario.route.family === "bedrock" ? "application/vnd.amazon.eventstream" : "text/event-stream";
        // Each pair exercises one coalesced and one split transport. Single-event
        // controls split inside the event while other cases split between events.
        const split = scenario.retry;
        const pivot = Math.floor(stream.length / 2);
        const slices = !split ? [stream] : parts.length > 1 ? parts : [stream.subarray(0, pivot), stream.subarray(pivot)];
        const chunks = slices.flatMap(part => [Buffer.from(part.length.toString(16) + "\r\n"), part, Buffer.from("\r\n")]);
        socket.end(Buffer.concat([
          Buffer.from("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: " + media +
            "\r\nTransfer-Encoding: chunked\r\n\r\n"),
          ...chunks, Buffer.from(scenario.variant === "short-http" ? "" : "0\r\n\r\n"),
        ]));
      } catch (error) {
        problems.push(String(error));
        socket.destroy();
      }
    };
    socket.on("data", receive);
  });
  return { server, requests, problems, close() {
    for (const socket of sockets) socket.destroy();
    server.close();
  } };
}

async function within<T>(operation: PromiseLike<T>, deadline: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), Math.max(0, deadline - performance.now()));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

type Transcript = { id: string; raw: string };
async function serve(scenario: Scenario, home: string, prompt: string, fault: string, deadline: number,
    saved?: Transcript): Promise<Transcript> {
  const env = { HOME: home, CODEDIVE_HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: home,
    PATH: "/usr/bin:/bin", LC_ALL: "C", PI_OFFLINE: "1",
    ...(scenario.route.family === "bedrock"
      ? { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: awsKey, AWS_SECRET_ACCESS_KEY: "native-usage-fixture-aws-secret" }
      : {}) };
  const worker = Bun.spawn([binary!, "session", "serve", "--offline", "--provider", "fixture", "--model", model,
    ...(saved ? ["--resume", saved.id] : [])],
  { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5200, killSignal: "SIGKILL" });
  let socket: Socket | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  try {
    const reader = worker.stdout.getReader();
    let readiness = "";
    try {
      while (!readiness.includes("\n")) {
        const part = await within(reader.read(), deadline, "worker ready");
        assert(!part.done, "worker closed before ready");
        readiness += Buffer.from(part.value).toString("utf8");
        assert(readiness.length < 4096, "worker readiness bound");
      }
    } finally {
      reader.releaseLock();
    }
    const room = JSON.parse(readiness.split("\n")[0]!);
    assert.equal(room.pid, worker.pid, "worker identity");
    assert(typeof room.id === "string" && /^[a-zA-Z0-9_-]+$/.test(room.id), "session ID");
    if (saved) assert.equal(room.id, saved.id, "reopened session ID");
    assert(typeof room.socket === "string" && dirname(room.socket) === home, "isolated worker socket");
    const wire = socket = createConnection(room.socket);
    lines = createInterface({ input: wire, crlfDelay: Infinity });
    const incoming = lines[Symbol.asyncIterator]();
    const send = (command: object) => wire.write(JSON.stringify(command) + "\n");
    const receive = async (type: string) => {
      for (let i = 0; i < 128; i++) {
        const line = await within(incoming.next(), deadline, "worker " + type);
        assert(!line.done, "worker closed before " + type);
        const row = JSON.parse(line.value);
        assert.notEqual(row.type, "error", row.message ?? "worker protocol error");
        if (row.type === type) return row;
      }
      throw new Error("worker event bound exceeded waiting for " + type);
    };
    await receive("snapshot");
    let error: string | undefined;
    if (!saved) {
      send({ type: "prompt", text: prompt });
      const accepted = await receive("accepted");
      const done = await receive("done");
      assert(Number.isSafeInteger(accepted.turn), "worker accepted turn");
      assert.deepEqual([done.turn, done.saved, done.tokens], [accepted.turn, true, 14], "failed turn billing");
      assert(typeof done.error === "string" && done.error.includes(fault), "worker should preserve the terminal error");
      error = done.error;
    }
    send({ type: "info", command: "context", argument: "" });
    const context = (await receive("info")).body.split("\n");
    assert(context.includes("Last response  14 tokens"), "context lost the final bill");
    assert(context.includes("Total tokens  " + (scenario.retry ? "20" : "14")), "context branch total is missing or duplicated");
    send({ type: "shutdown" });
    assert.equal(await within(worker.exited, deadline, "worker shutdown"), 0);
    const raw = readFileSync(join(home, "sessions", room.id + ".jsonl"), "utf8");
    if (saved) assert.equal(raw, saved.raw, "fresh reopen rewrote the journal");
    const rows = raw.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual([rows[0]?.type, rows[0]?.version, rows[0]?.id], ["session", 3, room.id], "journal header");
    const users = rows.filter(row => row.message?.role === "user");
    assert.equal(users.length, 1, "one user turn");
    assert.equal(users[0].message.content, prompt, "journal user prompt");
    const assistants = rows.filter(row => row.message?.role === "assistant");
    assert.equal(assistants.length, 1, "only the terminal error is persisted");
    const assistant = assistants[0].message;
    assert.deepEqual([assistant.stopReason, assistant.usageKnown, assistant.usage.input, assistant.usage.output,
      assistant.usage.totalTokens], ["error", true, 12, 2, 14], "assistant terminal usage");
    assert(typeof assistant.errorMessage === "string" && assistant.errorMessage.includes(fault), "persisted terminal error");
    if (error) assert.equal(assistant.errorMessage, error, "journal and worker error disagree");
    const receipts = rows.filter(row => row.customType === "model_usage" && row.data?.source === "retry_attempt");
    const dispatches = rows.filter(row => row.customType === "retry_dispatch");
    assert.deepEqual([receipts.length, dispatches.length], scenario.retry ? [1, 1] : [0, 0], "retry receipt and dispatch count");
    if (scenario.retry) {
      const receipt = receipts[0], bill = receipt.data;
      assert.deepEqual([bill.provider, bill.modelId, bill.usageKnown, bill.retryPending,
        bill.usage.input, bill.usage.output, bill.usage.totalTokens],
      ["fixture", model, true, true, 4, 2, 6], "first attempt billing");
      const dispatch = dispatches[0];
      assert.deepEqual([dispatch.data.receiptId, dispatch.parentId, assistants[0].parentId],
        [receipt.id, receipt.id, dispatch.id], "retry and assistant on the charged branch");
    } else {
      assert.equal(assistants[0].parentId, users[0].id, "assistant on the original branch");
    }
    return { id: room.id, raw };
  } finally {
    lines?.close();
    socket?.destroy();
    if (worker.exitCode === null && !worker.signalCode) worker.kill("SIGKILL");
    await worker.exited;
  }
}

const root = realpathSync(mkdtempSync("/tmp/cd-usage-"));
const overall = performance.now() + 140_000;
let failed = 0;
try {
  for (const [index, scenario] of cases.entries()) {
    const { route, retry, variant } = scenario;
    const name = [route.api, variant, retry ? "billed-429" : "fresh"].join("/");
    const home = join(root, "s" + index);
    const prompt = "native usage check " + name;
    const error = variant === "short-http" ? "incomplete HTTP response" : "fixture terminal failure " + index;
    const deadline = Math.min(overall, performance.now() + 5_100);
    const peer = loopback(scenario, prompt, error);
    const sendCount = retry ? 2 : 1;
    try {
      assert(performance.now() < overall, "overall time bound reached");
      mkdirSync(home);
      const listening = once(peer.server, "listening");
      peer.server.listen(0, "127.0.0.1");
      await within(listening, deadline, "loopback listen");
      const bound = peer.server.address();
      assert(bound && typeof bound === "object" && bound.address === "127.0.0.1");
      const baseUrl = "http://127.0.0.1:" + bound.port + route.base;
      const secret = route.family === "bedrock" ? "test" : route.api === "openai-codex-responses" ? codexKey : apiKey;
      writeFileSync(join(home, "models.json"), JSON.stringify({ providers: { fixture: {
        api: route.api, baseUrl, apiKey: secret, models: [{ id: model, input: ["text"], maxTokens: 9000 }],
      } } }));
      writeFileSync(join(home, "settings.json"), JSON.stringify({
        retry: { enabled: retry, maxRetries: 1, baseDelayMs: 10 },
        tools: { maxRequests: 2 }, compaction: { enabled: false },
      }));
      const saved = await serve(scenario, home, prompt, error, deadline);
      assert.equal(peer.requests.length, sendCount, "initial POST count");
      if (retry && route.family === "chat") assert(peer.requests[0]!.equals(peer.requests[1]!), "chat retry POST changed");
      await serve(scenario, home, prompt, error, deadline, saved);
      assert.equal(peer.requests.length, sendCount, "fresh reopen issued a POST");
      assert.deepEqual(peer.problems, [], "loopback provider validation");
      console.log(JSON.stringify({ name, result: "PASS", sends: sendCount, finalTokens: 14, totalTokens: retry ? 20 : 14 }));
    } catch (error) {
      failed++;
      console.error(JSON.stringify({ name, result: "FAIL", sends: peer.requests.length, error: String(error), provider: peer.problems }));
    } finally {
      peer.close();
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify({ cases: cases.length, passed: cases.length - failed, failed }));
if (failed) process.exitCode = 1;
