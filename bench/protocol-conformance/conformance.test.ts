import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { admit, advance, checkErrorEnvelope, checkWire, current, digest, replay, safety } from "./conformance";
import { matchesProbeReply, seal } from "./live-daemon-probe";
import { delivery, monitor } from "./observe";
import { frameLimit, primeLimit, protocol, tag, type Union } from "./prime";
import { Lines, parse, readCommand, readEvent, stringify, writeCommand, writeEvent } from "./wire";
import fixtures from "./fixtures.json";
import shapes from "./shapes.json";

test("Prime serde fixtures round-trip as bare commands, envelopes, events and failures", () => {
  assert.deepEqual(checkWire(), { commands: 128, events: 20, errors: 11, diagnostic_names: 126 });
});

test("two typed variants omitted from malformed-command diagnostics", () => {
  for (const [variant, payload] of [
    ["FactoryActivity", { activeSessionId: "example", action: "overview" }],
    ["WorkerIdlePassivation", { workerToken: "", idleMinutes: 0 }],
  ] as const) {
    const type = tag(variant);
    assert(!shapes.known.includes(type));
    assert.equal(readCommand(stringify({ type, ...payload })).variant, variant);
    assert.throws(() => readCommand(stringify({ type })), /unknown command/);
    assert.throws(() => readCommand(stringify({ type, ...payload, id: false })), /unknown command/);
  }
  assert.throws(() => readCommand('{"type":"prompt"}'), /invalid command/);
  assert.throws(() => readCommand('{"type":"future"}'), /unknown command/);
});

test("command identity, compatibility fields and protocol version are distinct", () => {
  const command = { type: "prompt", message: "π", activeSessionId: "example", id: "inner", extra: [0] };
  const wrapped = { type: "command", id: "outer", protocol, command, clientId: "reader" };
  const frame = readCommand(stringify(wrapped));
  assert.equal(frame.id, "outer");
  assert.equal(frame.fields.id, "inner");
  assert.equal(readCommand(stringify(command)).id, "inner");
  assert.deepEqual(parse(writeCommand(frame)), wrapped);
  assert.equal(readCommand('{"type":"list"}').id, "");
  for (const change of [{ id: null }, { clientId: 0 }, { protocol: null }, { command: null },
    { protocol: { ...protocol, name: "other" } }, ...[6, 8, "7"].map(version => ({ protocol: { ...protocol, version } }))]) {
    assert.throws(() => readCommand(stringify({ ...wrapped, ...change })));
  }
  for (const text of ["{", "null", "[]", '{"type":1}', '{"type":"command"}']) assert.throws(() => readCommand(text));
});

test("typed payloads reject missing required fields, preserve extensions and apply serde defaults", () => {
  for (const [union, rows, read] of [
    [shapes.inbound, fixtures.commands, readCommand],
    [shapes.outbound, fixtures.events, readEvent],
  ] as const) {
    for (const row of rows) {
      const { variant } = read(stringify(row));
      const fields = (union as Union)[variant];
      for (const [key, type] of Object.entries(fields)) {
        if (/^(Option<|default:)/.test(type)) continue;
        const copy: Record<string, unknown> = { ...row };
        delete copy[key];
        assert.throws(() => read(stringify(copy)), Error, row.type + "." + key);
      }
    }
  }
  for (const event of fixtures.errors) {
    for (const key of Object.keys(event.errorInfo).filter(k => k !== "code")) {
      const info: Record<string, unknown> = { ...event.errorInfo };
      delete info[key];
      assert.throws(() => readEvent(stringify({ ...event, errorInfo: info })));
    }
  }
  const prompt = { type: "prompt", activeSessionId: "", message: "", extra: { value: 1 } };
  assert.deepEqual(readCommand(stringify(prompt)).fields.extra, prompt.extra);
  for (const bad of [{ streamingBehavior: "follow_up" }, { queueIfBusy: "no" }, { message: null }])
    assert.throws(() => readCommand(stringify({ ...prompt, ...bad })), /invalid command/);
  assert.equal(readCommand('{"type":"list_saved_sessions"}').fields.scope, null);
  assert.equal(readCommand('{"type":"list_agent_peers"}').fields.workerToken, "");
  const reset = readCommand('{"type":"set_service_tier","activeSessionId":"example"}');
  assert.equal(reset.fields.serviceTier, null);
  assert.deepEqual(parse(writeCommand(reset)), fixtures.commands.find(c => c.type === "set_service_tier"));
  assert.throws(() => readEvent('{"type":"future"}'));
  assert.throws(() => readEvent('{"type":"response","command":"list","success":"false"}'));
  assert.throws(() => readEvent('{"type":"daemon_hello","protocol":{}}'));
});

test("missing, known, malformed, and unrecognized errorInfo stay distinct", () => {
  const response = { type: "response", command: "list", success: false, error: "refused" };
  const read = (errorInfo: unknown) => readEvent(stringify({ ...response, errorInfo }));
  for (const missing of [undefined, null]) assert.deepEqual(parse(writeEvent(read(missing))), response);
  for (const bad of [1, {}, { code: 0 }, { code: "command_result_uncertain", clientId: "reader" }])
    assert.throws(() => read(bad));
  assert.equal(read({ code: "update_restarting" }).error?.variant, "UpdateRestarting");
  const future = read({ code: "unrecognized", extension: true });
  assert.equal(future.error?.variant, "Unknown");
  assert.deepEqual(parse(writeEvent(future)), { ...response, errorInfo: { code: "unknown" } });
});

test("structured Prime refusals still require their errorInfo code", () => {
  for (const expected of fixtures.errors) {
    const { errorInfo, ...plain } = expected;
    assert.throws(() => checkErrorEnvelope(stringify(plain), expected));
    const code = errorInfo.code === "worker_overloaded" ? "update_restarting" : "worker_overloaded";
    assert.throws(() => checkErrorEnvelope(stringify({ ...plain, errorInfo: { code } }), expected));
  }
});

for (const [command, error] of [
  [{ type: "factory_activity", activeSessionId: "example", action: "overview" }, "the factory is disabled; run /factory on to enable it"],
  [{ type: "worker_idle_passivation", workerToken: "", idleMinutes: 1 }, "Worker authentication failed"],
] as const) {
  const frame = { id: "request", command };
  const response = { type: "response", id: frame.id, command: command.type };
  test(command.type + " requires the correlated Prime refusal without errorInfo", () => {
    const refusal = { ...response, success: false, error };
    assert(matchesProbeReply(frame, refusal));
    assert(!matchesProbeReply({ ...frame, id: "other" }, refusal));
    for (const change of [{ id: undefined }, { id: "other" }, { command: "list" }, { type: "error" },
      { error: "refused" }, { error: undefined }, { errorInfo: { code: "worker_overloaded" } }, { data: {} }])
      assert(!matchesProbeReply(frame, { ...refusal, ...change }));
  });
  test(command.type + " rejects empty success on the refusal fixture", () => {
    assert(!matchesProbeReply(frame, { ...response, success: true, data: {} }));
  });
}

test("list requires a correlated success with a sessions array", () => {
  const frame = { id: "request", command: { type: "list" } };
  const reply = { type: "response", id: frame.id, command: "list", success: true, data: { sessions: [] } };
  assert(matchesProbeReply(frame, reply));
  for (const change of [{ data: {} }, { data: undefined }, { data: { sessions: {} } }, { id: "other" },
    { command: "other" }, { success: false }, { error: "refused" }])
    assert(!matchesProbeReply(frame, { ...reply, ...change }));
});

test("lossless integer limits, optional cursor fields and typed arrays", () => {
  const attach = (resumeCursor: unknown) => stringify({ type: "attach", activeSessionId: "example", resumeCursor });
  const max = (1n << 64n) - 1n;
  for (const sequence of [0, 1n << 53n, max]) {
    const input = attach({ sequence });
    assert.deepEqual(parse(writeCommand(readCommand(input))), parse(input));
  }
  for (const v of [-1, 1.5, "0", max + 1n]) assert.throws(() => readCommand(attach({ sequence: v })));
  assert.throws(() => readCommand(attach({ generation: [] })));
  assert.throws(() => readCommand('{"type":"create","env":{"X":1}}'));
  const page = { type: "get_session_messages", activeSessionId: "example", start: -(1n << 63n), limit: 1, roles: [] };
  readCommand(stringify(page));
  assert.throws(() => readCommand(stringify({ ...page, start: page.start - 1n })));
  assert.throws(() => readCommand(stringify({ ...page, roles: [true] })));
  assert.throws(() => readCommand('{"type":"tail_persistent_shell","shellId":"x","lines":4294967296}'));
});

test("arbitrary byte splits including UTF-8, CRLF, coalesced lines and retained tails", () => {
  const rows = [...fixtures.commands, ...fixtures.events, ...fixtures.errors];
  const bytes = Buffer.from(rows.map(r => stringify(r) + "\r\n").join(""));
  for (const seed of [0, 7, 23, 1027]) {
    const stream = new Lines();
    const got: unknown[] = [];
    let state = seed;
    for (let i = 0; i < bytes.length;) {
      state = (state * 16807) % 2147483647;
      const end = i + 1 + state % 531;
      stream.push(bytes.subarray(i, end), line => got.push(parse(line)));
      i = end;
    }
    assert.deepEqual(got, rows);
    assert.equal(stream.end(), undefined);
    assert.throws(() => stream.push(bytes, () => {}), /closed/);
  }
  assert.throws(() => new Lines().push(Uint8Array.of(0xff, 10), parse));
  const partial = Buffer.from('{"type":"list"}');
  for (const policy of ["codedive", "prime"] as const) {
    const stream = new Lines(policy);
    stream.push(partial, () => assert.fail("premature dispatch"));
    if (policy === "codedive") assert.throws(() => stream.end(), /incomplete/);
    else assert.equal(stream.end(), partial.toString());
  }
});

test("documented_safety_fix counts bytes including LF, contrasting the 32 MiB client bound", () => {
  assert.deepEqual(safety, [{ classification: "documented_safety_fix", policy: "jsonl_bytes_including_lf",
    codedive: 131072, prime: 33554432 }]);
  const prefix = Buffer.from('{"type":"list","note":"π"}');
  function line(length: number) {
    const b = Buffer.alloc(length, 32);
    b.set(prefix);
    b[length - 1] = 10;
    return b;
  }
  const lines = new Lines();
  let accepted = 0;
  for (const length of [frameLimit - 1, frameLimit]) {
    lines.push(line(length), text => {
      assert.equal(readCommand(text).variant, "List");
      accepted++;
    });
  }
  assert.equal(accepted, 2);
  for (const b of [line(frameLimit + 1), Buffer.alloc(frameLimit, 32), Buffer.alloc(frameLimit + 1, 32)]) {
    const stream = new Lines();
    stream.push(b.subarray(0, frameLimit - 1), parse);
    assert.throws(() => stream.push(b.subarray(frameLimit - 1), parse), /oversize/);
    assert.throws(() => stream.push(line(32), parse), /closed/);
  }
  const prime = new Lines("prime");
  const sizes: number[] = [];
  for (const length of [frameLimit + 1, primeLimit]) prime.push(line(length), s => sizes.push(Buffer.byteLength(s) + 1));
  assert.deepEqual(sizes, [131073, 33554432]);
  assert.throws(() => prime.push(line(primeLimit + 1), parse), /oversize/);
}, 15000);

test("all admission states, direct worker plane, shutdown and binding fences", () => {
  const commands = fixtures.commands.map(c => c.type);
  const allowed = (state: Parameters<typeof admit>[1]) => commands.filter(t => admit(t, state)).sort();
  const mutations = ["abort", "abort_bash", "abort_branch_summary", "abort_compaction", "abort_retry", "kill_kernel_bash"];
  const attach = ["attach", "get_direct_worker_transport", "reattach"];
  assert.deepEqual(allowed("ready"), [...commands].sort());
  assert.deepEqual(allowed("draining"), [...shapes.read, ...mutations].sort());
  assert.deepEqual(allowed("fenced"), shapes.read);
  assert.deepEqual(allowed("stopping"), shapes.read.filter(t => !attach.includes(t)));
  assert.equal(shapes.read.length, 42);
  assert(attach.every(t => admit(t, "draining") && !admit(t, "stopping")));
  assert.deepEqual(commands.filter(t => admit(t, "ready", true)).sort(), shapes.session);
  assert.equal(shapes.session.length, 78);
  assert(!admit("future", "ready"));
  assert(commands.every(t => !admit(t, "ready", false, true)));
  assert(current(2n, 2n, 4n, 4n));
  assert(!current(1n, 2n, 4n, 4n));
  assert(!current(2n, 2n, 3n, 4n));
});

test("resume_sequence prefers explicit zero and generation is checked before position", () => {
  assert.equal(replay(undefined, "now", 5n), "complete");
  assert.equal(replay({}, "now", 5n), "event_replay_not_available");
  assert.equal(replay({ sequence: 0n, eventSequence: 6n }, "now", 0n), "complete");
  assert.equal(replay({ eventSequence: 5n }, "now", 5n), "complete");
  assert.equal(replay({ generation: "now", sequence: 6n }, "now", 5n), "resume_cursor_ahead_of_session");
  for (const sequence of [0n, 5n, 6n])
    assert.equal(replay({ generation: "old", sequence }, "now", 5n), "event_generation_changed");
  assert.equal(advance(1n, 2n, true, true), 2n);
  for (const next of [0n, 1n, 3n]) assert.equal(advance(1n, next, true, true), 1n);
  assert.equal(advance(1n, 2n, false, true), 1n);
  assert.equal(advance(1n, 2n, true, false), 1n);
  const max = (1n << 64n) - 1n;
  assert.equal(advance(max, max + 1n, true, true), max);
});

test("live accounting detects a shared lost tail, one-client substitution, duplicate and reorder", () => {
  const start = { type: "snapshot", seq: 0 };
  const a = { type: "start", seq: 1 };
  const b = { type: "done", seq: 2 };
  const rows = Array.from({ length: 4 }, () => [start, a, b]);
  assert.equal(delivery(rows, 2).noncontiguous_events, 0);
  assert.equal(delivery(rows, 3).dropped_durable_events, 4);
  rows[1] = [start, a, { ...b, type: "delta" }];
  assert.equal(delivery(rows, 2).divergent_clients, 1);
  rows[2] = [start, a, a, b];
  assert.equal(delivery(rows, 2).duplicate_durable_events, 1);
  rows[3] = [start, b, a];
  assert.equal(delivery(rows, 2).noncontiguous_events, 2);
  assert.throws(() => delivery(rows.slice(1), 2));
});

test("wire coverage cannot override an unclassified difference or a failed live check", () => {
  const coverage = checkWire();
  for (const [failures, differences] of [[[], ["missing_attach"]], [["timeout"], []]]) {
    const result = { observations: {}, failures, unclassified_differences: differences };
    const { receipt_sha256, ...payload } = seal("fixture", coverage, result);
    assert.equal(payload.protocol_parity_passed, false);
    assert.equal(receipt_sha256, digest(payload));
    assert.equal(seal("fixture", coverage, result).receipt_sha256, receipt_sha256);
    assert.notEqual(digest({ ...payload, protocol_parity_passed: true }), receipt_sha256);
  }
});

test("manager exit with inherited pipes forces bounded cleanup and reports both holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pipe-control-"));
  try {
    const bin = join(dir, "manager");
    writeFileSync(bin, "#!/bin/sh\nsleep 10 &\nexit 0\n", { mode: 0o700 });
    const result = await monitor(bin, dir, 0).finish();
    assert.equal(result.exit, 0);
    assert.equal(result.forced, true);
    assert.equal(result.post_exit_pipe_holds_over_100ms, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 6000);
