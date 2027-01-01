#!/usr/bin/env bun
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWire, digest } from "../protocol-conformance/conformance";
import fixtures from "../protocol-conformance/fixtures.json";
import { matchesProbeReply } from "../protocol-conformance/live-daemon-probe";
import { alive, delivery, monitor, Peer, pids, until } from "../protocol-conformance/observe";
import { frameLimit, pin, protocol, schemaRevision, tag } from "../protocol-conformance/prime";
import { readCommand, readEvent, stringify, type ObjectValue } from "../protocol-conformance/wire";
import manifest from "./manifest.json";
import { checkTables } from "./verify";

const commands = manifest.commands.map(c => c.type);
const events = manifest.events.map(e => e.type);
const errors = manifest.errors.map(e => e.code);

export function contract(repo?: string) {
  checkTables();
  assert.deepEqual([manifest.commit, manifest.protocol, manifest.protocolVersion, manifest.schemaRevision],
    [pin, protocol.name, protocol.version, schemaRevision]);
  assert.deepEqual(commands, fixtures.commands.map(c => c.type));
  assert.deepEqual(events, fixtures.events.map(e => e.type));
  assert.deepEqual(errors, fixtures.errors.map(e => e.errorInfo.code));
  return checkWire(repo);
}

type Request = { id: string; command: ObjectValue };
function count(names: string[], seen: Set<string>) {
  const missing = names.filter(name => !seen.has(name));
  return { covered: names.length - missing.length, total: names.length, MISSING: missing };
}

// Only frames received from a live socket enter these sets. A native error
// or a successful write tells us nothing about support for a v7 command.
export class Coverage {
  private inbound = new Set<string>();
  private outbound = new Set<string>();
  private refusals = new Set<string>();

  observe(row: ObjectValue, request?: Request) {
    if (row.type === "error" && typeof row.message === "string") return;
    const event = readEvent(stringify(row));
    if (event.variant === "DaemonHello") {
      assert.deepEqual(row.protocol, protocol);
      assert.equal(row.schemaRevision, schemaRevision);
    }
    if (event.variant === "Response") {
      assert(request && row.id === request.id && row.command === request.command.type, "uncorrelated reply");
      const name = String(row.command);
      assert(commands.includes(name), "unexpected command");
      if (row.success) {
        assert(row.error == null && row.errorInfo == null, "contradictory response");
      } else {
        assert(typeof row.error === "string" && row.error.length, "missing refusal");
        if (event.error) this.refusals.add(tag(event.error.variant));
      }
      // Only two fixtures have exact reference refusals. An arbitrary error
      // with a matching id cannot establish that the command is implemented.
      if (["list", "factory_activity", "worker_idle_passivation"].includes(name)
        ? matchesProbeReply(request, row) : row.success === true) this.inbound.add(name);
    }
    this.outbound.add(tag(event.variant));
  }

  report() {
    return { inbound: count(commands, this.inbound), outbound: count(events, this.outbound),
      errors: count(errors, this.refusals) };
  }
}

type Exchange = (frame: Request & ObjectValue, direct: boolean) => Promise<ObjectValue[]>;

export async function sweep(activeSessionId: string, exchange: Exchange, coverage: Coverage) {
  const stats = { manager: 0, direct: 0, manager_rejected: 0, direct_rejected: 0 };
  async function send(frame: Request & ObjectValue, direct: boolean) {
    const rows = await exchange(frame, direct);
    const terminals = rows.filter(row => row.type === "response" || row.type === "error");
    assert.equal(terminals.length, 1, "expected one terminal reply");
    for (const row of rows) coverage.observe(row, frame);
    return terminals[0];
  }
  for (const [i, example] of fixtures.commands.entries()) {
    const command = { ...example, ...("activeSessionId" in example && { activeSessionId }) };
    const request = { type: "command", protocol, clientId: "reader", id: "v7-" + i, command };
    readCommand(stringify(request));
    const reply = await send(request, false);
    stats.manager++;
    // Never retry a lost or uncertain mutation. Only the native manager's
    // explicit rejection permits trying a session command on the direct UDS.
    if (reply.type === "error" && reply.message === "unknown door command") {
      stats.manager_rejected++;
      if (manifest.commands[i].plane === "session") {
        const worker = await send(request, true);
        stats.direct++;
        if (worker.type === "error") stats.direct_rejected++;
      }
    }
  }
  return stats;
}

export async function request(peer: Peer, frame: ObjectValue) {
  const start = peer.rows.length;
  peer.send(frame);
  await peer.row(r => r.type === "response" || r.type === "error", start);
  return peer.rows.slice(start);
}

function sha256(path: string) {
  return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
}

async function probe(bin: string, binary: string) {
  const coverage = new Coverage();
  const failures: string[] = [];
  const observations: ObjectValue = {};
  const baseline = new Set(pids());
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wire-")));
  const door = join(root, "door.sock");
  const clients: Peer[] = [];
  let manager: ReturnType<typeof monitor> | undefined;
  let phase = "startup";
  let posts = 0, invalid = 0;
  const release = Promise.withResolvers<void>();
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method === "POST") posts++;
      try {
        assert(req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions");
        const body = await req.json();
        assert(body.model === "wire" && body.stream === true && body.messages.at(-1).content === "only once");
        await release.promise;
        const choices = [{ index: 0, delta: { content: "received" }, finish_reason: "stop" }];
        return new Response("data: " + stringify({ choices }) + "\n\ndata: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } });
      } catch {
        invalid++;
        return new Response("unexpected request", { status: 400 });
      }
    },
  });
  async function control(frame: ObjectValue) {
    const peer = new Peer(door);
    try { return await peer.request(frame); }
    finally { peer.socket.destroy(); }
  }
  try {
    manager = monitor(bin, root, provider.port!);
    const pid = manager.pid;
    await until(() => existsSync(door) || !alive(pid), "manager readiness");
    assert.equal((await control({ op: "list" })).pid, pid);
    assert.equal(sha256("/proc/" + pid + "/exe"), binary);
    const room = await control({ op: "open", cwd: root });
    const { activeSessionId, socket, pid: worker } = room;
    assert(typeof activeSessionId === "string" && activeSessionId.length);
    assert(typeof socket === "string" && realpathSync(socket).startsWith(root + "/"));
    assert(typeof worker === "number" && worker !== pid && alive(worker));
    assert.equal(sha256("/proc/" + worker + "/exe"), binary);
    async function attach() {
      const peer = new Peer(socket as string);
      clients.push(peer);
      const snapshot = await peer.row(() => true);
      assert(snapshot.type === "snapshot" && snapshot.pid === worker && snapshot.id === activeSessionId);
      return peer;
    }

    phase = "v7_sweep";
    const direct = await attach();
    observations.requests = await sweep(activeSessionId, async (frame, worker) => {
      if (worker) return request(direct, frame);
      const peer = new Peer(door);
      try { return await request(peer, frame); }
      finally { peer.socket.destroy(); }
    }, coverage);
    assert(!posts && !invalid, "unexpected provider traffic from wire sweep");

    phase = "native_stream";
    const readers = await Promise.all(Array.from({ length: 4 }, attach));
    const writer = await attach();
    // Drop the reply path, then reconnect while the provider holds its answer.
    const line = stringify({ type: "prompt", text: "only once" }).padEnd(frameLimit - 1);
    writer.socket.removeAllListeners("data");
    writer.socket.write(line.slice(0, 5));
    await Bun.sleep(15);
    assert.equal(posts, 0);
    writer.socket.end(line.slice(5) + "\n");
    writer.socket.resume();
    await until(() => posts > 0, "missing POST");
    writer.socket.destroy();
    await writer.eof();
    await Promise.all(readers.map(c => c.row(r => r.type === "start" && r.turn === 1)));
    const rejoined = await attach();
    const snap = rejoined.rows[0];
    assert(snap.state === "running" && snap.prompt === "only once" && snap.turn === 1);
    observations.reconnected_in_flight = true;
    release.resolve();
    for (const peer of [...readers, rejoined]) {
      const done = await peer.row(r => r.type === "done" && r.turn === 1);
      assert(done.saved === true && done.error === null);
    }
    const final = (await attach()).rows[0];
    assert(final.state === "idle" && final.completedSeq === final.seq && typeof final.seq === "number");
    const stream = readers[0].rows.slice(1);
    assert.equal(stream.filter(r => r.type === "delta").map(r => r.text).join(""), "received");
    assert.equal(stream.filter(r => r.type === "done").length, 1);
    assert.deepEqual(rejoined.rows.slice(1), stream.filter(r => Number(r.seq) > Number(snap.seq)));
    const stats = delivery(readers.map(c => c.rows), final.seq);
    observations.delivery = stats;
    assert(!stats.dropped_durable_events && !stats.duplicate_durable_events &&
      !stats.noncontiguous_events && !stats.divergent_clients);
    assert(readers.every(c => !c.closed && !c.fault));
    for (const client of clients) {
      for (const row of client.rows) {
        if (row.type !== "response" && events.includes(String(row.type))) coverage.observe(row);
      }
    }
    assert.equal((await control({ op: "list" })).pid, pid);
    assert(alive(worker));
  } catch (error) {
    failures.push(phase);
    console.error(JSON.stringify({ phase, error: error instanceof Error ? error.name : "unknown",
      site: error instanceof Error ? error.stack?.match(/[\w-]+\.ts:\d+:\d+/)?.[0] : undefined }));
  } finally {
    release.resolve();
    for (const peer of clients) peer.socket.destroy();
    if (manager) {
      try { assert.equal((await control({ op: "shutdown" })).shutdown, true); }
      catch { failures.push("shutdown"); }
      try {
        const result = await manager.finish();
        observations.process = result;
        assert(result.exit === 0 && !result.forced && result.manager_ready && result.stderr_empty &&
          !result.daemon_panics && !result.post_exit_pipe_holds_over_100ms);
      } catch { failures.push("process_exit"); }
    }
    await provider.stop(true);
    observations.provider_posts = posts;
    observations.duplicate_provider_posts = Math.max(0, posts - 1);
    if (invalid || posts !== 1) failures.push("provider_requests");
    const remaining = () => pids().filter(pid => !baseline.has(pid));
    try { await until(() => !remaining().length, "child cleanup", 1500); }
    catch { failures.push("leaked_children"); }
    observations.leaked_child_pids = remaining().length;
    if (!observations.leaked_child_pids) rmSync(root, { recursive: true, force: true });
    else failures.push("remaining_processes");
    const memory = readFileSync("/sys/fs/cgroup/memory.events", "utf8");
    observations.oom_kill = Number(memory.match(/^oom_kill (\d+)$/m)?.[1]);
    if (observations.oom_kill !== 0) failures.push("oom_kill");
    if (sha256(bin) !== binary) failures.push("binary_changed");
  }
  return { live: coverage.report(), observations, failures };
}

export function status(live: ReturnType<Coverage["report"]>, failures: string[]) {
  if (failures.length) return "FAILED";
  return Object.values(live).some(row => row.MISSING.length) ? "MISSING" : "PASS";
}

if (import.meta.main) {
  const [flag, path, ...extra] = Bun.argv.slice(2);
  let binary: string | null = null;
  try {
    assert(flag === "--codedive-bin" && path && !extra.length, "usage: live-daemon-probe.ts --codedive-bin PATH");
    const bin = realpathSync(path);
    binary = sha256(bin);
    assert(process.platform === "linux" && process.arch === "x64", "requires an isolated Linux x86-64 container");
    const offline = contract();
    const result = await probe(bin, binary);
    const outcome = status(result.live, result.failures);
    const receipt = { schema: "protocol-parity.v1", prime_commit: pin, protocol, schema_revision: schemaRevision,
      binary_sha256: binary, probe_sha256: sha256(import.meta.path), bun_sha256: sha256(process.execPath),
      offline, ...result, status: outcome, protocol_parity_passed: outcome === "PASS" };
    console.log(JSON.stringify({ ...receipt, receipt_sha256: digest(receipt) }));
    process.exitCode = outcome === "PASS" ? 0 : outcome === "MISSING" ? 1 : 2;
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : "probe setup or observation failed");
    console.log(JSON.stringify({ status: "FAILED", binary_sha256: binary, protocol_parity_passed: false }));
    process.exitCode = 2;
  }
}
