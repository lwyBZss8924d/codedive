// Raw loopback responses with exact HTTP chunk boundaries and completion times.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { once } from "node:events";

const [binary, option] = Bun.argv.slice(2);
assert(binary && isAbsolute(binary) && (!option || option === "--extended"));
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-wire-"));
const env = { HOME: root, CODEDIVE_HOME: root, PATH: "/usr/bin:/bin", TMPDIR: root, LC_ALL: "C" };
const marker = "mock-" + crypto.randomUUID();
const headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
const chunk = (text: string) => Buffer.byteLength(text).toString(16) + "\r\n" + text + "\r\n";
const event = (delta: object) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n";
const done = chunk("data: [DONE]\n");
const ok = chunk(event({ content: "answer" }));
const sockets = new Set<Socket>();
type Response = (s: Socket, body: any) => Promise<void> | void;
let handler: Response | undefined, contacts = 0, failure: unknown;
let following = false;
let clock = 0;

const server = createServer(socket => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => {}); // A rejected response can close in the middle of a write.
  let data = Buffer.alloc(0);
  socket.on("data", async piece => {
    try {
      data = Buffer.concat([data, piece]);
      const offset = data.indexOf("\r\n\r\n");
      if (offset < 0) return;
      const head = data.subarray(0, offset).toString("ascii");
      const size = Number(head.match(/Content-Length: (\d+)/i)?.[1]);
      assert(Number.isSafeInteger(size));
      if (data.length < offset + 4 + size) return;
      assert.equal(data.length, offset + 4 + size);
      assert(head.startsWith("POST /v1/chat/completions HTTP/1.1\r\n"));
      assert(!head.toLowerCase().includes("authorization:"), "base URL override inherited a key");
      assert.deepEqual(head.split("\r\n").filter(h => /^user-agent:/i.test(h)), ["User-Agent: codedive/0.1.0-dev"]);
      const request = JSON.parse(data.subarray(offset + 4).toString());
      assert.equal(request.messages.at(-1).role, following ? "tool" : "user");
      assert(handler);
      ++contacts;
      await handler(socket, request);
    } catch (e) { failure = e; socket.destroy(); }
  });
});

async function run(send: Response, words = ["-p", "probe"], piped = "", posts = 1) {
  following = false;
  handler = send;
  clock = 0;
  const before = contacts;
  const address = server.address();
  assert(address && typeof address !== "string");
  const child = Bun.spawn([binary, "--no-session", "--offline", "--base-url", "http://127.0.0.1:" + address.port + "/v1/",
    "--model", "unit", ...words], {
    cwd: root, env, stdin: piped ? Buffer.from(piped) : "ignore", stdout: "pipe", stderr: "pipe", timeout: 36000,
  });
  try {
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    const elapsed = clock ? performance.now() - clock : 0;
    if (failure) throw failure;
    assert(!child.signalCode);
    assert.equal(contacts, before + posts);
    assert(!out.includes(marker) && !err.includes(marker));
    return { code, out, err, elapsed };
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill("SIGKILL"); await child.exited; }
    handler = undefined;
    for (const socket of sockets) socket.destroy();
  }
}

function answer(result: Awaited<ReturnType<typeof run>>, text = "answer") {
  assert.equal(result.code, 0, result.err);
  assert(result.out === text || result.out === text + "\n");
  assert.equal(result.err, "");
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(join(root, "models.json"), JSON.stringify({
    providers: { parity: { apiKey: marker, baseUrl: "http://127.0.0.1:1" } },
  }));
  writeFileSync(join(root, "settings.json"), '{"defaultProvider":"parity","defaultModel":"other","retry":{"enabled":false}}');
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  writeFileSync(join(root, "img.png"), Buffer.from(png, "base64"));
  answer(await run((s, body) => {
    assert.equal(body.messages[0].role, "system");
    assert(body.messages[0].content.startsWith("system\n\nCurrent date: "));
    assert.equal(body.reasoning_effort, "high");
    const parts = body.messages.at(-1).content;
    assert(parts[0].text.includes("image prompt"));
    assert.equal(parts[1].image_url.url, "data:image/png;base64," + png);
    const response = JSON.stringify({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }] });
    s.end("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + response.length + "\r\n\r\n" + response);
  }, ["--thinking", "high", "--system-prompt", "system", "--print", "image prompt", "@img.png"]));
  answer(await run((s, body) => {
    assert.equal(body.messages.at(-1).content, "@not-an-attachment");
    s.end(headers + ok + done);
  }, [], "@not-an-attachment"));
  for (const bad of [
    "HTTP/1.1 200 OK\r\nContent-Length: +5\r\n\r\nhello",
    "HTTP/1.1 200 OK\r\nContent-Length: 67108865\r\n\r\n",
    "HTTP/1.1 200 OK\r\nX: \0\r\n\r\n",
    "HTTP/1.1 200 OK\r\nX: \x1b\r\n\r\n",
    "HTTP/1.1 200 OK\r\nX: " + "a".repeat(32768) + "\r\n\r\n",
    headers + ok.slice(0, -2) + "\n\n" + done,
    headers + ok,
    headers + "4000001\r\n",
  ]) {
    const result = await run(s => { s.end(bad); });
    assert(result.code !== 0 && !result.out && result.err);
  }
  // A call with no implementation returns an inert observation, even if
  // the gateway forgot its type. The only printable text is the final reply.
  async function recover(response: string, name: string, id: string) {
    const reply = await run((s, body) => {
      if (!following) {
        following = true;
        s.end(response);
        return;
      }
      const result = body.messages.at(-1);
      assert.equal(result.tool_call_id, id);
      assert.deepEqual(JSON.parse(result.content), {error: "Tool " + name + " not found", raw: "{}"});
      assert.equal(body.messages.at(-2).tool_calls[0].function.name, name);
      assert(!body.tools.some((t: any) => t.function.name === name));
      s.end(headers + ok + done);
    }, undefined, "", 2);
    answer(reply);
  }
  const call = { index: 0, id: "event", function: { name: "nonstandard_tool", arguments: "{}" } };
  await recover(headers + chunk(event({ tool_calls: [call] })) + done, call.function.name, call.id);
  const refused: string[] = [];
  const prefix = event({ content: "partial answer" });
  const finish = (finish_reason: unknown) => "data: " + JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason }],
  }) + "\n\n";
  const body = (type: string, raw: string) => "HTTP/1.1 200 OK\r\nContent-Type: " + type +
    "\r\nContent-Length: " + Buffer.byteLength(raw) + "\r\n\r\n" + raw;
  async function reject(name: string, response: string, pattern: RegExp) {
    const reply = await run(s => { s.end(response); });
    if (reply.code !== 1 || reply.out !== "" || !pattern.test(reply.err)) refused.push(name);
  }
  for (const reason of ["incomplete", "truncated", "unknown", "max_tokens"]) {
    const choice = { message: { content: "partial answer" }, finish_reason: reason };
    const failed = prefix + finish(reason);
    const pattern = /incomplete|truncated|provider|tool/i;
    await reject(reason + "-json", body("application/json", JSON.stringify({ choices: [choice] })), pattern);
    await reject(reason + "-fixed", body("text/event-stream", failed + "data: [DONE]\n"), pattern);
    await reject(reason + "-eof", "HTTP/1.0 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + failed, pattern);
    await reject(reason + "-chunked", headers + chunk(failed) + done, pattern);
    await reject(reason + "-then-stop", headers + chunk(failed) + chunk(finish("stop")) + done, pattern);
  }
  const mixed = { content: "do not print", tool_calls: [{ id: "call", function: { name: "probe", arguments: "{}" } }] };
  for (const reason of ["stop", "length", "tool_calls"]) {
    await recover(headers + chunk(event(mixed)) + chunk(finish(reason)) + done, "probe", "call");
    await recover(body("application/json",
      JSON.stringify({ choices: [{ message: mixed, finish_reason: reason }] })), "probe", "call");
  }
  // Complete calls from gateways that omit type, index or id still work.
  // A repeated ID makes every member of that group inert.
  let generated: string[] | undefined;
  for (const reason of ["stop", "tool_calls", "duplicate"]) {
    const fn = (text: string) => ({ name: "echo", arguments: JSON.stringify({text}) });
    const pair = [{function: fn("first")}, {function: fn("second")}]
      .map(call => reason === "duplicate" ? {...call, id: "same"} : call);
    answer(await run((s, request) => {
      if (!following) {
        following = true;
        s.end(headers + chunk(event({tool_calls: pair})) +
          chunk(finish(reason === "duplicate" ? "tool_calls" : reason)) + done);
        return;
      }
      const [assistant, left, right] = request.messages.slice(-3);
      assert.equal(assistant.role, "assistant");
      assert.equal(assistant.tool_calls.length, 2);
      assert.notEqual(left.tool_call_id, right.tool_call_id);
      if (reason !== "duplicate") {
        const ids = [left.tool_call_id, right.tool_call_id];
        if (generated) assert.deepEqual(ids, generated, "same input produced unstable call references");
        else generated = ids;
      }
      for (const [i, result] of [left, right].entries()) {
        const wire = assistant.tool_calls[i];
        assert(wire.id && wire.id === result.tool_call_id && result.role === "tool");
        assert.deepEqual(wire.function, pair[i].function);
        const value = JSON.parse(result.content);
        if (reason === "duplicate") {
          assert.match(value.error, /duplicate tool call identity/);
          assert.equal(value.raw, pair[i].function.arguments);
        } else assert.deepEqual(value, JSON.parse(pair[i].function.arguments));
      }
      s.end(headers + ok + done);
    }, undefined, "", 2));
  }
  for (const delta of [{tool_calls:[{id:"c"}]}, {tool_calls:{name:"probe"}}]) {
    const finishAs = Array.isArray(delta.tool_calls) ? "stop" : "tool_calls";
    answer(await run(s => { s.end(headers + ok + chunk(event(delta)) + chunk(finish(finishAs)) + done); }));
  }
  const label = finish("tool_calls");
  for (const wire of [
    body("application/json", JSON.stringify({choices:[{message:{content:"partial answer"},finish_reason:"tool_calls"}]})),
    body("text/event-stream", prefix + label + "data: [DONE]\n"),
    "HTTP/1.0 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + prefix + label,
    headers + chunk(prefix + label) + done, headers + chunk(prefix + label) + chunk(finish("stop")) + done,
  ]) answer(await run(s => { s.end(wire); }), "partial answer");
  // Legacy function calls can arrive after a visible prefix. No text
  // commits until every call field in the selected choice has been checked.
  const legacy = { name: "legacy", arguments: "{}" };
  const jsonResponse = (message: object, finish_reason: string | null) =>
    body("application/json", JSON.stringify({ choices: [{ message, finish_reason }] }));
  for (const reason of ["stop", "length", "end", "function_call"]) {
    await reject("legacy-json-" + reason,
      jsonResponse({ content: "partial answer", function_call: legacy }, reason), /tool/i);
  }
  const fragments = event({ function_call: { name:"lega", arguments:"{" } }) +
    event({ function_call: { name:"cy", arguments:"}" } });
  for (const reason of ["stop", "length", "end", null]) {
    const last = reason === null ? "" : finish(reason);
    const split = fragments.indexOf("function_call") + 5;
    await reject("legacy-stream-" + reason, headers + chunk(prefix) + chunk(fragments.slice(0, split)) +
      chunk(fragments.slice(split)) + chunk(event({ function_call:null })) + chunk(last + "data: [DONE]\n"), /tool/i);
  }
  for (const value of [{}, false, "", []]) {
    await reject("legacy-field-" + JSON.stringify(value),
      jsonResponse({content:"partial answer", function_call:value}, "stop"), /tool/i);
  }
  answer(await run(s => { s.end(jsonResponse({content:"answer", function_call:null}, "stop")); }));
  answer(await run(s => { s.end(headers + ok + chunk(event({function_call:null})) + done); }));
  // The frame carrying the stop may contain both envelopes, even if
  // the initial text arrived in an earlier SSE event.
  const payload = JSON.stringify(mixed.tool_calls);
  const secondary = [
    '{"message":{"tool_calls":' + payload + '},"delta":{"content":"partial"}}',
    '{"delta":{"content":"partial"},"message":{"tool_calls":' + payload + '}}',
    '{"delta":{"content":"partial","tool_calls":null},"message":{"tool_calls":' + payload + '}}',
    '{"message":{"tool_calls":' + payload + '},"message":{"content":"partial"}}',
    '{"delta":{"tool_calls":' + payload + '},"delta":{"content":"partial"}}',
    '{"delta":{"content":"partial","tool_calls":' + payload + ',"tool_calls":[]}}',
    '{"message":{"content":"partial","tool\\u005fcalls":' + payload + ',"tool_calls":null}}',
    '{"message":{"content":"partial"},"delta":{"tool_calls":' + payload + '}}',
  ];
  for (const [i, raw] of secondary.entries()) {
    const choice = '{"choices":[{"index":0,"finish_reason":"stop",' + raw.slice(1) + ']}';
    await reject("modern-both-json-" + i, body("application/json", choice), /tool/i);
    await reject("modern-both-sse-" + i, headers + chunk(prefix + "data: " + choice + "\n\n") + done, /tool/i);
  }
  const last = { index: 0, message: { role: "assistant", tool_calls: mixed.tool_calls }, finish_reason: "stop", delta: {} };
  const wire = "data: " + JSON.stringify({ choices: [last] }) + "\n\n";
  await reject("modern-empty-delta", headers + chunk(prefix) + chunk(wire) + done, /tool/i);
  for (const harmless of [null, []]) {
    const row = { delta: { content: "answer" }, message: { tool_calls: harmless }, finish_reason: "stop" };
    const raw = JSON.stringify({choices:[row, {index:1, message:mixed}]});
    answer(await run(s => { s.end(body("application/json", raw)); }));
    answer(await run(s => { s.end(headers + chunk("data: " + raw + "\n\n") + done); }));
  }
  console.log("unexpected successes or outputs", refused.length, "across malformed and ambiguous responses");
  assert.deepEqual(refused, []);
  const normalEnd = event({ content: "answer" }) + finish("end");
  const normal = [
    body("application/json", JSON.stringify({ choices: [{ message: { content: "answer" }, finish_reason: "end" }] })),
    body("text/event-stream", normalEnd + "data: [DONE]\n"),
    "HTTP/1.0 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + normalEnd,
    headers + chunk(normalEnd) + done,
    headers + chunk(normalEnd) + chunk(finish("stop")) + done,
    headers + ok + chunk(finish(null)) + done,
    // An empty keepalive field is not a terminal event. DONE is.
    headers + ok + chunk(finish("")) + done,
  ];
  for (const reply of normal) answer(await run(s => { s.end(reply); }));
  console.log("end alias and harmless fields before DONE", normal.length);
  answer(await run(s => { s.end(headers + ok + chunk(finish("stop")) + done); }));
  const largeID = chunk("id: " + "x".repeat(1048000) + "\n" + "\n".repeat(400000));
  const many = chunk(event({ reasoning_text: "." })).repeat(100000);
  for (const [name, bytes] of [["large id", largeID], ["100000 chunks", many]]) {
    const result = await run(s => {
      clock = performance.now();
      s.write(headers + bytes + ok + done);
    });
    answer(result);
    if (name === "large id") assert(result.elapsed < 1000);
    console.log(name, "ms", result.elapsed.toFixed(1));
  }
  for (const end of [false, true]) {
    const words = option === "--extended" ? 240 : 3;
    const result = await run(async s => {
      s.write(headers);
      for (let i = 0; i < words; ++i) {
        s.write(chunk(event({ content: "word " })));
        if (option) await Bun.sleep(1000 / 12);
      }
      clock = performance.now();
      if (end) s.end(done);
      else s.write(done);
    });
    answer(result, "word ".repeat(words));
    assert(result.elapsed < 1000, "client waited after [DONE]");
    console.log("words", words, "closed", end, "after DONE ms", result.elapsed.toFixed(1));
  }
  console.log("PASS image, stdin, framing failures, inert tool errors, gateway compatibility and stream completion");
} finally {
  for (const socket of sockets) socket.destroy();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
