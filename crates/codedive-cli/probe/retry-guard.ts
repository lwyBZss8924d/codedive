// Offline Linux CLI regression probe. The scripted peer binds IPv4 loopback.
// bun crates/codedive-cli/probe/retry-guard.ts /absolute/path/to/codedive
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";

const [executable, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && executable && isAbsolute(executable) && !extra.length,
  "usage on Linux: bun retry-guard.ts /absolute/path/to/codedive");
const binary = realpathSync(executable);
const model = "retry-guard-fixture", filename = "effect.txt";
const preview = "Discarded provider preview";
const final = "Fixture complete.";
const refused = "Fixture observed the repeated edit refusal.";
const repeatDiagnostic = /repeat|reissu|replay|duplicate|retried|retry|already (?:ran|applied|executed|completed)/i;

function call(index: number, id: string, name: string, args: object) {
  return { index, id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}
const read = call(0, "fixture-read", "read", { path: filename });
const edit = call(1, "fixture-edit", "edit", { path: filename, old_str: "once", new_str: "once+" });
const original = [read, edit];
const changed = [
  call(0, "fixture-reread", "read", { path: filename }),
  call(1, edit.id, "edit", { path: filename, old_str: "once+", new_str: "twice" }),
];

function event(choices: object[]) {
  return "data: " + JSON.stringify({ choices }) + "\n\n";
}
function delta(piece: object, index = 0) {
  return { index, delta: piece, finish_reason: null };
}
function http(status: number, type: string, body: string, missing = 0) {
  return "HTTP/1.1 " + status + " Fixture\r\nContent-Type: " + type +
    "\r\nConnection: close\r\nContent-Length: " + (Buffer.byteLength(body) + missing) + "\r\n\r\n" + body;
}
const textOnly = event([delta({ content: preview })]);
const hidden = event([delta({ content: preview }), delta({ tool_calls: original }, 1)]);
function sse(body: string, missing = 0) {
  return http(200, "text/event-stream", body, missing);
}
function done(piece: object, reason: "stop" | "tool_calls") {
  return sse(event([delta(piece)]) + event([{ index: 0, delta: {}, finish_reason: reason }]) + "data: [DONE]\n\n");
}
const success = (text = final) => done({ content: text }, "stop");
const tools = (calls: typeof original) => done({ tool_calls: calls }, "tool_calls");
function error(status: number, message: string, code?: string) {
  return http(status, "application/json", JSON.stringify({ error: { message, code } }));
}

type Message = { role: string; content?: string; tool_call_id?: string; tool_calls?: object[] };
type Body = { model: string; stream: boolean; messages: Message[]; tools: { function: { name: string } }[] };
type Attempt = { bytes: Buffer; body: Body };
type Peer = (round: number, body: Body, file: string) => string;
type Outcome = { attempts: Attempt[]; code: number; stdout: string; stderr: string; file: string };
type Case = { name: string; reply: Peer; verify(result: Outcome): void };
type Active = { probe: Case; attempts: Attempt[]; file: string; fault?: unknown };

const sockets = new Set<Socket>();
const reports: { name: string; passed: boolean; [field: string]: unknown }[] = [];
let active: Active | undefined;
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-retry-guard-"));
const server = createServer(socket => {
  const fixture = active;
  if (!fixture) { socket.destroy(); return; }
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => {}); // Old or fixed CLI may close upon an error frame.
  let data = Buffer.alloc(0), replied = false;
  socket.on("data", (piece: Buffer) => {
    try {
      assert(!replied, "unexpected data after request");
      data = Buffer.concat([data, piece]);
      assert(data.length <= 128 * 1024, "fixture request limit");
      const end = data.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = data.subarray(0, end).toString("ascii");
      assert.match(head, /^POST \/v1\/chat\/completions HTTP\/1\.1\r\n/);
      assert(!/\r\n(?:authorization|proxy-authorization):/i.test(head), "fixture received credentials");
      const size = Number(head.match(/\r\nContent-Length: (\d+)/i)?.[1]);
      assert(Number.isSafeInteger(size) && size > 0, "missing request length");
      if (data.length < end + 4 + size) return;
      assert.equal(data.length, end + 4 + size);
      replied = true;
      const bytes = data.subarray(end + 4);
      const body = JSON.parse(bytes.toString("utf8")) as Body;
      fixture.attempts.push({ bytes, body });
      assert(fixture.attempts.length <= 6 && body.model === model && body.stream);
      assert.deepEqual(body.messages.slice(0, 2).map(row => row.role), ["system", "user"]);
      assert.equal(body.messages[1].content, "Run fixture case " + fixture.probe.name);
      const names = body.tools.map(tool => tool.function.name);
      assert(names.includes("read") && names.includes("edit"), "fixture must enable real file tools");
      socket.end(fixture.probe.reply(fixture.attempts.length, body, fixture.file));
    } catch (failure) {
      fixture.fault ??= failure;
      if (!socket.destroyed) socket.end(error(400, "Fixture assertion failed"));
    }
  });
});

function unchecked(result: Outcome, posts: number) {
  assert.equal(result.attempts.length, posts, "unexpected physical POST count");
  assert.equal(result.file, "once", "unexpected edit");
}
function terminal(result: Outcome, diagnostic: RegExp) {
  assert.notEqual(result.code, 0, "expected an unsuccessful command");
  assert.equal(result.stdout, "", "discarded provider output reached stdout");
  assert.match(result.stderr, diagnostic);
}
function clean(result: Outcome, text = final) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, text + "\n");
  assert(!result.stdout.includes(preview));
}
function identical(attempts: Attempt[], first: number, second: number) {
  const original = attempts[first], retry = attempts[second];
  assert(original && retry && original.bytes.equals(retry.bytes), "missing or different retry request bytes");
}
function completeCalls(batch: typeof original) {
  return batch.map(({ id, type, function: fn }) => ({ id, type, function: fn }));
}
const toolResults = (body: Body) => body.messages.filter(row => row.role === "tool");
function verifyInitialEffects(body: Body) {
  const results = toolResults(body);
  assert.deepEqual(results.map(row => row.tool_call_id), [read.id, edit.id]);
  assert.deepEqual(body.messages.at(-3)?.tool_calls, completeCalls(original));
  assert(results.every(row => typeof row.content === "string" && row.content.length > 0));
}
function hiddenReply(first: string): Peer {
  // This fallback discriminates the old real mutation from a false proxy
  // failure if a hidden choice mistakenly re-arms the original request.
  return round => round === 1 ? first : round === 2 ? tools(original) : success();
}

const malformed = [
  ["nonselected-sse-eof", sse(hidden)],
  ["nonselected-http-eof", sse(hidden, 64)],
  ["nonselected-ambiguous-envelope", sse(event([delta({ content: preview }),
    { index: 1, delta: { tool_calls: [] }, message: { tool_calls: original } }]))],
  ["nonselected-legacy-call", sse(event([delta({ content: preview }),
    delta({ function_call: edit.function }, 1)]))],
  ["partial-tool-event", sse(textOnly + 'data: {"choices":[{"index":1,"delta":{"tool_calls":[', 64)],
] as const;

const probes: Case[] = malformed.map(([name, response]) => ({
  name, reply: hiddenReply(response),
  verify(result) {
    unchecked(result, 1);
    terminal(result, /incomplete|unexpected|invalid|EOF|tool|legacy|ambiguous/i);
  },
}));

probes.push({
  name: "choice-zero-cut",
  reply(round) { return round === 1 ? sse(event([delta({ tool_calls: original })]), 64) : success(); },
  verify(result) {
    assert.equal(result.file, "once");
    if (result.attempts.length === 1) {
      terminal(result, /incomplete|unexpected|invalid|EOF|tool/i);
      return;
    }
    assert.equal(result.attempts.length, 2);
    assert(!result.attempts[0].bytes.equals(result.attempts[1].bytes), "tool-bearing request was replayed");
    const results = toolResults(result.attempts[1].body);
    assert.deepEqual(results.map(row => row.tool_call_id), [read.id, edit.id]);
    assert(results.every(row => /incomplete|truncated|invalid|refus/i.test(row.content ?? "")),
      "selected tools must be refused on the error-result follow-up");
    clean(result);
  },
}, {
  name: "choice-zero-complete",
  reply(round) { return round === 1 ? tools(original) : success(); },
  verify(result) {
    clean(result);
    assert.equal(result.attempts.length, 2);
    verifyInitialEffects(result.attempts[1].body);
    assert.equal(result.file, "once+");
  },
});

for (const [name, first] of [
  ["text-sse-eof", sse(textOnly)],
  ["text-http-eof", sse(textOnly, 64)],
  ["empty-tools", sse(event([delta({ content: preview, tool_calls: [] }), delta({ tool_calls: null }, 1)]))],
  ["ordinary-429", error(429, "Rate limit. Please retry.")],
] as const) {
  probes.push({
    name, reply(round) { return round === 1 ? first : success(); },
    verify(result) {
      unchecked(result, 2);
      identical(result.attempts, 0, 1);
      assert(!result.attempts[1].bytes.includes(preview), "discarded preview entered the retry");
      clean(result);
    },
  });
}

for (const [name, status, message, code] of [
  ["overflow-hyphen", 429, "Model refused.", "context-length-exceeded"],
  ["overflow-underscore", 429, "Model refused.", "context_length_exceeded"],
  ["overflow-long-message", 429, "The input is too long. This request exceeds the maximum context window of 8192 tokens."],
  ["overflow-short-message", 429, "Input is too long."],
  ["overflow-400", 400, "Input is too long.", "context_length_exceeded"],
] as const) {
  probes.push({
    name, reply(round) { return round === 1 ? error(status, message, code) : success(); },
    verify(result) {
      unchecked(result, 1);
      terminal(result, new RegExp("HTTP " + status + "|too long|context|model refused", "i"));
    },
  });
}

for (const mode of ["repeat-after-retry", "repeat-uninterrupted", "same-id-changed-args"] as const) {
  const cut = mode !== "repeat-uninterrupted";
  const batch = mode === "same-id-changed-args" ? changed : original;
  const reissue = cut ? 3 : 2;
  probes.push({
    name: mode,
    reply(round, body, file) {
      if (round === 1) return tools(original);
      if (round <= reissue) {
        assert.equal(readFileSync(file, "utf8"), "once+", "the first edit did not settle exactly once");
        verifyInitialEffects(body);
        if (round < reissue) return sse(textOnly);
        return tools(batch);
      }
      const latest = toolResults(body).at(-1);
      return success(repeatDiagnostic.test(latest?.content ?? "") ? refused : final);
    },
    verify(result) {
      if (cut) {
        identical(result.attempts, 1, 2);
        assert(!result.attempts[2].bytes.includes(preview), "discarded preview entered the retry");
      }
      if (mode === "repeat-after-retry") {
        assert.equal(result.file, "once+", "retry caused a second identical edit");
        if (result.attempts.length === reissue) {
          terminal(result, repeatDiagnostic);
          return;
        }
        assert.equal(result.attempts.length, reissue + 1);
        const latest = toolResults(result.attempts.at(-1)!.body).slice(2).find(row => row.tool_call_id === edit.id);
        assert.match(latest?.content ?? "", repeatDiagnostic, "missing explicit refusal for the repeated edit");
        clean(result, refused);
        return;
      }
      clean(result);
      assert.equal(result.attempts.length, reissue + 1);
      assert.equal(result.file, mode === "same-id-changed-args" ? "twice" : "once++");
      const delivered = result.attempts.at(-1)!.body;
      assert.deepEqual(toolResults(delivered).map(row => row.tool_call_id),
        [read.id, edit.id, batch[0].id, edit.id]);
      assert.deepEqual(delivered.messages.at(-3)?.tool_calls, completeCalls(batch));
    },
  });
}

async function run(probe: Case, url: string) {
  const home = join(root, probe.name), state = join(home, "state"), project = join(home, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(project, { mode: 0o700 });
  const file = join(project, filename);
  writeFileSync(file, "once", { flag: "wx", mode: 0o600 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    compaction: { enabled: false }, retry: { maxRetries: 2, baseDelayMs: 10 },
    tools: { allowEdit: true, maxRequests: 6 },
  }), { flag: "wx", mode: 0o600 });
  const fixture: Active = { probe, attempts: [], file };
  active = fixture;
  const child = Bun.spawn([binary, "--no-session", "--offline", "--base-url", url, "--model", model,
    "-p", "Run fixture case " + probe.name], {
    cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12_000, killSignal: "SIGKILL",
    env: { HOME: home, CODEDIVE_HOME: state, TMPDIR: home, XDG_RUNTIME_DIR: home,
      PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", PI_OFFLINE: "1" },
  });
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    const attempts = fixture.attempts;
    const result = { attempts, code, stdout, stderr, file: readFileSync(file, "utf8") };
    const observations = { posts: attempts.length, exit: code, file: result.file,
      byteIdenticalAdjacentPosts: attempts.slice(1).map((post, i) => post.bytes.equals(attempts[i].bytes)) };
    try {
      if (fixture.fault) throw fixture.fault;
      assert(!child.signalCode, "CLI timed out or was signaled");
      probe.verify(result);
      return { name: probe.name, passed: true, ...observations };
    } catch (failure) {
      return { name: probe.name, passed: false, ...observations, failure: String(failure),
        stdout: stdout.slice(0, 240), stderr: stderr.slice(0, 240) };
    }
  } finally {
    active = undefined;
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGKILL");
      await child.exited;
    }
    for (const socket of sockets) socket.destroy();
  }
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/v1/";
  for (const probe of probes) {
    try { reports.push(await run(probe, url)); }
    catch (failure) { reports.push({ name: probe.name, passed: false, failure: String(failure) }); }
  }
} finally {
  for (const socket of sockets) socket.destroy();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
const failed = reports.filter(report => !report.passed).length;
console.log(JSON.stringify({ passed: reports.length - failed, failed, cases: reports }, null, 2));
if (failed) process.exitCode = 1;
