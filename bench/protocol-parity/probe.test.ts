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
  const stats = await sweep((command, exercise, expected) => exercise("room", async (frame, direct) => {
    const name = String(frame.command.type);
    assert.equal(name, command);
    assert.deepEqual(frame.protocol, protocol);
    assert.deepEqual(JSON.parse(writeCommand(readCommand(stringify(frame)))), frame);
    if ("activeSessionId" in frame.command) assert.equal(frame.command.activeSessionId, "room");
    if (direct) {
      assert(ids.has(frame.id));
      assert(manifest.commands.some(c => c.type === name && c.plane === "session"));
      if (!expected) workers.push(name);
      return [{ type: "error", message: "unknown command field" }];
    }
    assert(!ids.has(frame.id));
    ids.add(frame.id);
    seen.add(name);
    return [unsupported];
  }), live);
  assert.deepEqual([...seen], manifest.commands.map(c => c.type));
  assert.deepEqual(workers, manifest.commands.filter(c => c.plane === "session").map(c => c.type));
  assert.equal(ids.size, 139);
  assert.deepEqual(stats, { manager: 139, direct: 85, manager_rejected: 139, direct_rejected: 85 });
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
  await assert.rejects(sweep((_, exercise) => exercise("room", async () => {
    sends++;
    throw Error("disconnected");
  }), new Coverage()), /disconnected/);
  assert.equal(sends, 1);
});

test("a partial exchange, duplicate terminal or mismatched id fails closed", async () => {
  for (const rows of [[], [unsupported, unsupported], [reply]]) {
    let sends = 0;
    await assert.rejects(sweep((_, exercise) => exercise("room", async () => { sends++; return rows; }), new Coverage()));
    assert.equal(sends, 1);
  }
});

test("prompt, kill, restart and shutdown receive separate fixtures and cannot consume later cases", async () => {
  let opened = 0, active = 0;
  const live = new Coverage();
  const stats = await sweep(async (name, exercise) => {
    assert.equal(active++, 0);
    const activeSessionId = "room-" + ++opened;
    await exercise(activeSessionId, async ({ id, command }) => {
      if ("activeSessionId" in command) assert.equal(command.activeSessionId, activeSessionId);
      switch (name) {
        case "prompt": case "prompt_and_wait": case "prepare_update_restart": case "restart":
          return [{ type: "response", id, command: name, success: true }];
        case "kill": return [{ type: "session_closed", activeSessionId, reason: "killed" }];
        case "shutdown": return [{ type: "daemon_closing", reason: "shutdown" }];
        default: return [unsupported];
      }
    });
    active--;
  }, live);
  assert.equal(opened, 139);
  assert.equal(stats.manager, 139);
  assert.equal(live.report().inbound.covered, 6);
});

test("session_attached can complete attach without a generic reply, only for the bound session", async () => {
  const root = mkdtempSync(join(tmpdir(), "wire-"));
  const path = join(root, "attach.sock");
  const live = new Coverage();
  const attached = { type: "session_attached", activeSessionId: "room", state: {}, messages: [] };
  const server = createServer(socket => socket.once("data", () => socket.end(stringify(attached) + "\n")));
  try {
    server.listen(path);
    await once(server, "listening");
    await sweep(async (name, exercise) => exercise("room", async frame => {
      if (name !== "attach") return [unsupported];
      const peer = new Peer(path);
      try { return await request(peer, frame); }
      finally { peer.socket.destroy(); }
    }), live);
    assert.equal(live.report().outbound.covered, 1);
    assert.equal(live.report().inbound.covered, 1);
    assert(!live.report().inbound.MISSING.includes("attach"));
    for (const change of [{ activeSessionId: "wrong" }, { id: "old" }, { messages: 1 }]) {
      const other = new Coverage();
      await assert.rejects(sweep((name, exercise) => exercise("room", async () =>
        name === "attach" ? [{ ...attached, ...change }] : [unsupported]), other));
      assert(other.report().inbound.MISSING.includes("attach"));
    }
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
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
  const request = { ...list, id: "request", clientId: "reader" };
  for (const row of fixtures.errors.slice(0, -1)) live.observe({ ...row, id: request.id }, request, row.errorInfo.code);
  assert.deepEqual(live.report().errors.MISSING, ["unknown"]);
  const refusal = { ...fixtures.errors.at(-1), id: list.id };
  live.observe({ ...refusal, errorInfo: { code: "future_code" } }, list, "unknown");
  live.observe(refusal, list, "unknown");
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

test("the full sweep can earn every command, event and refusal without reusing a terminal", async () => {
  async function exerciseAll(omit?: string, stale = false) {
    const live = new Coverage();
    const ids = new Set<string>();
    const stats = await sweep((name, exercise, expected) => exercise("room", async (frame, direct) => {
      assert(!direct && !ids.has(frame.id));
      ids.add(frame.id);
      assert.equal(frame.command.type, name);
      const response = { type: "response", id: frame.id, command: name };
      if (expected) {
        if (expected === omit) return [{ ...response, success: false, error: "wrong code", errorInfo: { code: "unknown" } }];
        const fixture = fixtures.errors.find(e => e.errorInfo.code === expected)!;
        const errorInfo = expected === "command_result_uncertain"
          ? { ...fixture.errorInfo, clientId: frame.clientId, commandId: frame.id } : fixture.errorInfo;
        return [{ ...fixture, ...response, errorInfo, id: stale ? "stale" : frame.id }];
      }
      if (name === "factory_activity" || name === "worker_idle_passivation")
        return [{ ...response, success: false, error: name === "factory_activity"
          ? "the factory is disabled; run /factory on to enable it" : "Worker authentication failed" }];
      const events = ids.size === 1 ? fixtures.events.filter(e => e.type !== "response") : [];
      return [...events, { ...response, success: true, data: { sessions: [] } }];
    }), live);
    const report = live.report();
    assert.equal(report.inbound.covered, 128);
    assert.equal(report.outbound.covered, 20);
    assert.equal(report.errors.covered, omit ? 10 : 11);
    assert.equal(ids.size, 139);
    assert.equal(stats.manager, 139);
    return report;
  }
  const all = await exerciseAll();
  assert.equal(status(all, []), "PASS");
  assert.equal(status(all, ["process_exit"]), "FAILED");
  const partial = await exerciseAll("session_recovering");
  assert.deepEqual(partial.errors.MISSING, ["session_recovering"]);
  assert.equal(status(partial, []), "MISSING");
  await assert.rejects(exerciseAll(undefined, true), /uncorrelated reply/);
});

test("negative cases cannot supply missing successes or accept stale inner correlation", () => {
  const live = new Coverage();
  live.observe(reply, list, "supervisor_shutting_down");
  assert.equal(live.report().inbound.covered, 0);
  for (const [clientId, commandId] of [["reader", "stale"], ["other", list.id]]) {
    const errorInfo = { code: "command_result_uncertain", clientId, commandId };
    assert.throws(() => live.observe({ ...reply, success: false, error: "pending", errorInfo },
      { ...list, clientId: "reader" }, errorInfo.code), /uncorrelated uncertainty/);
  }
  assert.equal(live.report().errors.covered, 0);
});
