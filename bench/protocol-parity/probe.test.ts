import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import fixtures from "../protocol-conformance/fixtures.json";
import { Peer } from "../protocol-conformance/observe";
import { protocol } from "../protocol-conformance/prime";
import { readCommand, stringify, writeCommand } from "../protocol-conformance/wire";
import { contract, Coverage, request, status, sweep } from "./live-daemon-probe";
import manifest from "./manifest.json";

const list = { id: "test", command: { type: "list", all: true } };
const reply = { type: "response", command: "list", id: list.id, success: true, data: { sessions: [] } };
const unsupported = { type: "error", message: "unknown door command" };

test("the manifest, Rattle and AnTT tables agree with both directions of the pinned serde fixtures", () => {
  assert.deepEqual(contract(), { commands: 128, events: 20, errors: 11, diagnostic_names: 126 });
});

test("every command is sent with a unique id, only session commands can use the worker", async () => {
  const seen = new Set<string>(), ids = new Set<string>(), workers: string[] = [];
  const live = new Coverage();
  const stats = await sweep("room", async (frame, direct) => {
    const name = String(frame.command.type);
    assert.deepEqual(frame.protocol, protocol);
    assert.deepEqual(JSON.parse(writeCommand(readCommand(stringify(frame)))), frame);
    if ("activeSessionId" in frame.command) assert.equal(frame.command.activeSessionId, "room");
    if (direct) {
      assert(ids.has(frame.id));
      workers.push(name);
      return [{ type: "error", message: "unknown command field" }];
    }
    assert(!ids.has(frame.id));
    ids.add(frame.id);
    seen.add(name);
    return [unsupported];
  }, live);
  assert.deepEqual([...seen], manifest.commands.map(c => c.type));
  assert.deepEqual(workers, manifest.commands.filter(c => c.plane === "session").map(c => c.type));
  assert.deepEqual(stats, { manager: 128, direct: 78, manager_rejected: 128, direct_rejected: 78 });
  const report = live.report();
  assert.deepEqual(report.inbound.MISSING, [...seen]);
  assert.deepEqual(report.outbound.MISSING, manifest.events.map(e => e.type));
  assert.deepEqual(report.errors.MISSING, manifest.errors.map(e => e.code));
  for (const row of Object.values(report)) assert.equal(row.covered, 0);
  assert.equal(status(report, []), "MISSING");
  assert.equal(status(report, ["startup"]), "FAILED");
});

test("a lost reply ends the sweep without resending the mutation", async () => {
  let sends = 0;
  await assert.rejects(sweep("room", async () => {
    sends++;
    throw Error("disconnected");
  }, new Coverage()), /disconnected/);
  assert.equal(sends, 1);
});

test("a partial exchange, duplicate terminal or mismatched id fails closed", async () => {
  for (const rows of [[], [unsupported, unsupported], [reply]]) {
    let sends = 0;
    await assert.rejects(sweep("room", async () => { sends++; return rows; }, new Coverage()));
    assert.equal(sends, 1);
  }
});

test("the UDS reader keeps a split event and its coalesced reply separate", async () => {
  const root = mkdtempSync(join(tmpdir(), "wire-"));
  const path = join(root, "peer.sock");
  const hello = fixtures.events.find(row => row.type === "daemon_hello")!;
  const frame = { ...list, type: "command", protocol };
  const server = createServer();
  let client: Peer | undefined;
  try {
    server.listen(path);
    await once(server, "listening");
    const connection = once(server, "connection");
    client = new Peer(path);
    const [remote] = await connection;
    const received = once(remote, "data");
    const rows = request(client, frame);
    assert.equal((await received)[0].toString(), stringify(frame) + "\n");
    const body = stringify(hello);
    remote.write(body.slice(0, 6));
    await Bun.sleep(5);
    assert.equal(client.rows.length, 0);
    remote.end(body.slice(6) + "\n" + stringify(reply) + "\n");
    assert.deepEqual(await rows, [hello, reply]);
    await client.eof();
  } finally {
    client?.socket.destroy();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("wrong ids, malformed successes and native lookalikes cannot earn command coverage", () => {
  const live = new Coverage();
  for (const change of [{ command: "attach" }, { id: "other" }, { id: null }, { success: 1 }, { error: "unknown" }])
    assert.throws(() => live.observe({ ...reply, ...change }, list));
  assert.throws(() => live.observe({ type: "queue", data: {} }, list));
  assert.throws(() => live.observe({ type: "response", id: list.id, command: "list", success: false,
    error: "failed", errorInfo: { code: "session_recovering" } }, list));
  assert.equal(live.report().outbound.covered, 0);
  live.observe({ ...reply, data: {} }, list);
  live.observe({ type: "response", id: list.id, command: "list", success: false, error: "unknown command" }, list);
  assert.equal(live.report().inbound.covered, 0);
  live.observe(reply, list);
  live.observe(reply, list);
  assert.equal(live.report().inbound.covered, 1);
  assert.equal(live.report().outbound.covered, 1);
  assert.equal(live.report().errors.covered, 0);
});

test("the final two commands require their precise Prime refusals", () => {
  const live = new Coverage();
  const messages = ["the factory is disabled; run /factory on to enable it", "Worker authentication failed"];
  for (const [i, command] of fixtures.commands.slice(-2).entries()) {
    const request = { id: String(i), command };
    const response = { type: "response", id: String(i), command: command.type, success: false };
    live.observe({ ...response, error: "unknown command" }, request);
    assert(live.report().inbound.MISSING.includes(command.type));
    live.observe({ ...response, error: messages[i] }, request);
    assert(!live.report().inbound.MISSING.includes(command.type));
  }
  assert.equal(live.report().inbound.covered, 2);
  assert.equal(live.report().errors.covered, 0);
});

test("events and structured errors have independent denominators, future codes map to Unknown once", () => {
  const live = new Coverage();
  const hello = fixtures.events.find(r => r.type === "daemon_hello")!;
  assert.throws(() => live.observe({ ...hello, schemaRevision: 30 }));
  for (const event of fixtures.events) live.observe(event.type === "response" ? reply : event, list);
  assert.equal(live.report().outbound.covered, 20);
  assert.equal(live.report().errors.covered, 0);
  for (const row of fixtures.errors.slice(0, -1)) live.observe({ ...row, id: list.id }, list);
  assert.deepEqual(live.report().errors.MISSING, ["unknown"]);
  const refusal = { ...fixtures.errors.at(-1), id: list.id };
  live.observe({ ...refusal, errorInfo: { code: "future_code" } }, list);
  live.observe(refusal, list);
  assert.deepEqual(live.report().errors, { covered: 11, total: 11, MISSING: [] });
  assert.equal(live.report().inbound.covered, 1);
  assert.equal(status(live.report(), []), "MISSING");
});

test("a missing executable fails closed without an invented hash or live result", () => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "live-daemon-probe.ts"),
    "--codedive-bin", join(import.meta.dir, "nonexistent-binary")]);
  assert.equal(child.exitCode, 2);
  assert.deepEqual(JSON.parse(child.stdout.toString()),
    { status: "FAILED", binary_sha256: null, protocol_parity_passed: false });
});
