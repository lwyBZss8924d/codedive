import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkWire, digest, safety } from "./conformance";
import { alive, delivery, descriptors, monitor, Peer, pids, until } from "./observe";
import { frameLimit, pin, protocol, schemaRevision } from "./prime";
import { object, readCommand, readEvent, stringify, type ObjectValue } from "./wire";

function provider() {
  const posts: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let invalid = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      try {
        const body = await req.json();
        const prompt = body.messages.at(-1).content;
        posts.push(prompt);
        assert(req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions");
        assert(body.stream && body.model === "wire" && typeof prompt === "string");
        const stream = new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      } catch {
        invalid++;
        return new Response("invalid", { status: 400 });
      }
    },
  });
  return {
    server, posts, streams, invalid: () => invalid,
    send(i: number, text: string, end = false) {
      const choices = [{ index: 0, delta: { content: text }, finish_reason: end ? "stop" : null }];
      streams[i].enqueue(Buffer.from("data: " + stringify({ choices }) + "\n\n" + (end ? "data: [DONE]\n\n" : "")));
      if (end) streams[i].close();
    },
  };
}

const envelope = (command: ObjectValue) => ({ type: "command", protocol, id: "request", clientId: "reader", command });

async function framing(attach: () => Promise<Peer>) {
  const split = await attach();
  const line = '{"type":"get_queue"}';
  const exact = Buffer.from(line.padEnd(frameLimit - 1) + "\n");
  for (const part of [exact.subarray(0, 4), exact.subarray(4, -1)]) {
    split.socket.write(part);
    await Bun.sleep(12);
    assert.equal(split.rows.length, 1);
  }
  split.socket.write(exact.subarray(-1));
  await split.row(r => r.type === "queue");
  split.socket.end();
  await split.eof();

  const oversized = await attach();
  oversized.socket.write(Buffer.alloc(frameLimit + 1, 32));
  await oversized.eof();
  assert.equal(oversized.rows.length, 1);

  const partial = await attach();
  partial.socket.end(line);
  await partial.eof();
  // Unlike Prime, the native session socket requires LF even at EOF.
  return partial.rows.slice(1).some(r => r.type === "queue");
}

export function matchesProbeReply({ id, command }: { id: string; command: ObjectValue }, reply: ObjectValue) {
  const response = { type: "response", id, command: command.type };
  if (command.type === "list")
    return object(reply.data) && Array.isArray(reply.data.sessions) &&
      isDeepStrictEqual(reply, { ...response, success: true, data: reply.data });

  // Prime v0.10.10 passes None for error_info on these two refusal paths.
  if (command.type === "factory_activity" && command.action === "overview")
    return isDeepStrictEqual(reply, { ...response, success: false, error: "the factory is disabled; run /factory on to enable it" });
  if (command.type === "worker_idle_passivation" && command.workerToken === "")
    return isDeepStrictEqual(reply, { ...response, success: false, error: "Worker authentication failed" });
  return false;
}

async function probe(bin: string) {
  const differences = new Set<string>();
  const observations: ObjectValue = {};
  const faults = new Set<string>();
  const check = (ok: boolean, name: string) => { if (!ok) faults.add(name); };
  const baseline = new Set(pids());
  const cwd = mkdtempSync(join(tmpdir(), "wire-"));
  const door = join(cwd, "door.sock");
  const peers: Peer[] = [];
  const mock = provider();
  let daemon: ReturnType<typeof monitor> | undefined;
  let phase = "start";
  let worker = 0;
  const connect = (path: string) => {
    const peer = new Peer(path);
    peers.push(peer);
    return peer;
  };
  async function manager(value: ObjectValue) {
    const peer = connect(door);
    try { return await peer.request(value); }
    finally { peer.socket.destroy(); }
  }
  try {
    daemon = monitor(bin, cwd, mock.server.port!);
    const pid = daemon.pid;
    await until(() => existsSync(door), "manager readiness");
    assert.equal((await manager({ op: "list" })).pid, pid);
    const room = await manager({ op: "open", cwd });
    const { socket, activeSessionId } = room;
    assert(typeof socket === "string" && typeof activeSessionId === "string" && typeof room.pid === "number");
    worker = room.pid;
    assert(worker !== pid && alive(worker));
    async function attach() {
      const peer = connect(socket as string);
      const snapshot = await peer.row(() => true);
      assert(snapshot.type === "snapshot" && snapshot.pid === worker && snapshot.id === activeSessionId);
      return peer;
    }
    async function sameRoom() {
      const { sessions, pid: live } = await manager({ op: "list" });
      return live === pid && Array.isArray(sessions) && sessions.length === 1 &&
        sessions[0].pid === worker && sessions[0].socket === socket && sessions[0].activeSessionId === activeSessionId;
    }

    phase = "frames";
    const clients = await Promise.all(Array.from({ length: 4 }, attach));
    const fds = descriptors(worker);
    const managerFds = descriptors(pid);
    const acceptsEOF = await framing(attach);
    if (!acceptsEOF) differences.add("unterminated_eof_command_discarded");
    await until(() => descriptors(worker) === fds, "frame descriptors");
    observations.frames = { split: true, inclusive_limit: true, oversize_closed: true, accepts_eof_command: acceptsEOF };

    phase = "invalid_input";
    const control = clients[0];
    const n = control.rows.length;
    control.socket.write('{\n{"type":"nonexistent"}\n{"type":"prompt","text":3}\n');
    await until(() => control.rows.length >= n + 3, "error replies");
    const invalid = control.rows.slice(n, n + 3);
    for (const row of invalid) {
      if (row.type === "error") {
        assert(typeof row.message === "string" && row.message.length);
        differences.add("native_error_without_prime_response_envelope");
      } else {
        assert(readEvent(stringify(row)).variant === "Response" && row.success === false && row.error);
      }
    }
    assert.match(String(invalid[0].message ?? invalid[0].error), /json/i);
    assert.equal((await control.request({ type: "get_queue" })).type, "queue");
    observations.invalid_replies = invalid.length;

    phase = "prime_commands";
    const outcomes: Record<string, string> = {};
    for (const command of [{ type: "list" }, { type: "factory_activity", activeSessionId, action: "overview" },
      { type: "worker_idle_passivation", workerToken: "", idleMinutes: 1 }]) {
      const frame = envelope(command);
      readCommand(stringify(frame));
      const reply = await manager(frame);
      const recognized = matchesProbeReply(frame, reply);
      if (recognized) assert.equal(readEvent(stringify(reply)).variant, "Response");
      outcomes[command.type] = recognized ? "response" : reply.type === "error" ? "native_error" : "unexpected";
      if (!recognized) differences.add("v7_" + command.type + "_envelope");
    }
    observations.prime_commands = outcomes;

    phase = "cursor_fencing";
    const stale = await manager({ op: "attach", cwd, id: activeSessionId, selection: "obsolete" });
    const staleRejected = stale.type === "error" && stale.message === "selected project or chat changed";
    check(staleRejected, "stale_native_selection");
    observations.stale_selection_rejected = staleRejected;
    const cursors = [
      ["current", { sequence: 0 }],
      ["ahead", { sequence: 1 }],
      ["stale_generation", { generation: "retired", sequence: 1 }],
    ] as const;
    const reasons = ["complete", "resume_cursor_ahead_of_session", "event_generation_changed"];
    const cursorResults: Record<string, string> = {};
    for (const [i, [key, resumeCursor]] of cursors.entries()) {
      const command = { type: "attach", activeSessionId, capabilities: ["event_sequence"], resumeCursor };
      const frame = envelope(command);
      readCommand(stringify(frame));
      const reply = await manager(frame);
      const replay = reply.replay;
      const verdict = reply.type === "session_attached" && object(replay)
        ? String(replay.reason ?? replay.status) : "unsupported";
      cursorResults[key] = verdict;
      if (verdict !== reasons[i]) differences.add("v7_attach_" + key);
    }
    const epoch = await control.request({ type: "get_queue", supervisorGeneration: "retired", workerInstanceId: "retired" });
    cursorResults.epoch = epoch.type === "error" && /unknown.*field/i.test(String(epoch.message)) ? "unsupported" :
      epoch.type === "error" && /stale|generation|epoch/i.test(String(epoch.message)) ? "fenced" : "unfenced";
    if (cursorResults.epoch !== "fenced") differences.add("native_epoch_fencing_unverified");
    observations.cursors = cursorResults;
    assert(await sameRoom());

    phase = "lost_reply";
    const writer = await attach();
    // Drop the entire response path after flushing one prompt. Never resubmit on reconnect.
    writer.socket.removeAllListeners("data");
    writer.socket.end('{"type":"prompt","text":"first"}\n');
    writer.socket.resume();
    await until(() => mock.streams.length === 1, "first POST");
    writer.socket.destroy();
    await writer.eof();
    const all = (type: string, turn: number) => Promise.all(clients.map(p => p.row(r => r.type === type && r.turn === turn)));
    await all("start", 1);
    mock.send(0, "alpha");
    await all("delta", 1);
    const rejoined = await attach();
    const snap = rejoined.rows[0];
    const recovered = await sameRoom() && snap.turn === 1 && snap.prompt === "first" && snap.text === "alpha" &&
      snap.state === "running" && snap.seq === clients[0].rows.at(-1)?.seq;
    check(recovered, "lost_reply_recovery");
    observations.reconnected_same_processes = recovered;

    phase = "stream";
    mock.send(0, "omega", true);
    const first = await all("done", 1);
    assert(first.every(r => r.saved === true && r.error === null));
    await rejoined.row(r => r.type === "done" && r.turn === 1);

    phase = "cancel";
    const accepted = await clients[1].request({ type: "prompt", text: "second" });
    assert(accepted.type === "accepted" && accepted.turn === 2);
    await until(() => mock.streams.length === 2, "second POST");
    mock.send(1, "partial");
    await all("delta", 2);
    const replies = await Promise.all([clients[2], clients[3]].map(p => p.request({ type: "cancel", turn: 2 })));
    const cancelled = await all("done", 2);
    const race = replies.some(r => r.type === "cancelling" && r.turn === 2) &&
      replies.every(r => r.type === "cancelling" || r.type === "error") &&
      cancelled.every(r => r.saved === true && r.error === "cancelled");
    check(race, "cancellation_race");
    observations.cancelled_once = race;

    phase = "durability";
    const final = (await attach()).rows[0];
    assert(final.state === "idle" && final.seq === final.completedSeq && typeof final.seq === "number");
    assert(await sameRoom());
    await rejoined.row(r => r.seq === final.seq);
    const stats = delivery(clients.map(c => c.rows), final.seq);
    observations.delivery = stats;
    check(!stats.dropped_durable_events && !stats.duplicate_durable_events && !stats.divergent_clients &&
      !stats.noncontiguous_events, "durable_delivery");
    const events = clients[0].rows.slice(1).filter(r => r.seq !== undefined);
    assert.deepEqual(rejoined.rows.slice(1), events.filter(r => Number(r.seq) > Number(snap.seq)));
    for (const turn of [1, 2]) {
      const rows = events.filter(r => r.turn === turn);
      assert.equal(rows.filter(r => r.type === "start").length, 1);
      assert.equal(rows.filter(r => r.type === "done").length, 1);
      assert.equal(rows.filter(r => r.type === "delta").map(r => r.text).join(""), turn === 1 ? "alphaomega" : "partial");
    }
    check(clients.every(c => !c.closed && !c.fault), "attached_clients");
    phase = "descriptors";
    for (const p of peers) if (!clients.includes(p)) p.socket.destroy();
    await until(() => descriptors(worker) <= fds && descriptors(pid) <= managerFds, "descriptor leak");
    observations.descriptor_growth = { manager: descriptors(pid) - managerFds, worker: descriptors(worker) - fds };
  } catch (error) {
    faults.add(phase);
    console.error(JSON.stringify({ phase, error: error instanceof Error ? error.name : "unknown",
      frame: error instanceof Error ? error.stack?.match(/[\w-]+\.ts:\d+:\d+/)?.[0] : undefined }));
  } finally {
    for (const peer of peers) peer.socket.destroy();
    if (daemon) {
      try { assert.equal((await manager({ op: "shutdown" })).shutdown, true); }
      catch { faults.add("shutdown"); }
      try {
        const exit = await daemon.finish();
        observations.process = exit;
        check(exit.exit === 0 && !exit.forced && !exit.daemon_panics && !exit.post_exit_pipe_holds_over_100ms &&
          exit.manager_ready && exit.stderr_empty, "process_exit");
      } catch { faults.add("process_observation"); }
    }
    mock.server.stop(true);
    const duplicate = mock.posts.length - new Set(mock.posts).size;
    observations.provider_posts = mock.posts.length;
    observations.duplicate_provider_posts = duplicate;
    check(!mock.invalid() && !duplicate && mock.posts.length === 2 && mock.posts[0] === "first" && mock.posts[1] === "second", "provider_requests");
    const remaining = () => pids().filter(pid => !baseline.has(pid));
    try { await until(() => remaining().length === 0, "child cleanup", 1500); } catch { faults.add("leaked_children"); }
    const leaks = remaining().length;
    observations.leaked_child_pids = leaks;
    check(!leaks, "leaked_children");
    const memory = "/sys/fs/cgroup/memory.events";
    const oom = existsSync(memory) && readFileSync(memory, "utf8").match(/^oom_kill (\d+)$/m);
    observations.oom_kill = oom ? Number(oom[1]) : null;
    check(observations.oom_kill === 0, "oom_kill");
    if (worker && alive(worker)) faults.add("worker_still_running");
    if (!remaining().length) rmSync(cwd, { recursive: true, force: true });
  }
  return { observations, failures: [...faults].sort(), unclassified_differences: [...differences].sort() };
}

export function seal(binary: string, coverage: ReturnType<typeof checkWire>, result: Awaited<ReturnType<typeof probe>>) {
  const passed = !result.failures.length && !result.unclassified_differences.length;
  const receipt = {
    schema: "protocol-conformance.v1", prime_commit: pin, protocol, schema_revision: schemaRevision,
    binary_sha256: binary, wire_coverage: coverage, documented_safety_fixes: safety,
    ...result, protocol_parity_passed: passed,
  };
  return { ...receipt, receipt_sha256: digest(receipt) };
}

if (import.meta.main) {
  const [option, path, extra] = Bun.argv.slice(2);
  assert(option === "--codedive-bin" && path && !extra, "usage: live-daemon-probe.ts --codedive-bin PATH");
  assert(process.platform === "linux" && process.arch === "x64", "run inside a dedicated Linux x86-64 PID namespace");
  const bin = realpathSync(path);
  const binary = new Bun.CryptoHasher("sha256").update(readFileSync(bin)).digest("hex");
  const coverage = checkWire();
  const result = await probe(bin).catch(() => ({
    observations: {}, failures: ["probe_exception"], unclassified_differences: [],
  }));
  const receipt = seal(binary, coverage, result);
  console.log(JSON.stringify(receipt));
  process.exitCode = receipt.protocol_parity_passed ? 0 : 1;
}
