#!/usr/bin/env bun
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

type Request = { id: string; clientId?: string; command: ObjectValue };

// Attach events carry a session identity but need not carry a request id.
// Each exchange has one outstanding command on its own connection.
function completion(frame: Request, row: ObjectValue) {
  const { type, activeSessionId, targetActiveSessionId } = frame.command;
  if (row.id !== undefined && row.id !== frame.id) return false;
  if (row.type === "session_attached" && (type === "attach" || type === "reattach"))
    return row.activeSessionId === (type === "attach" ? activeSessionId : targetActiveSessionId);
  if (row.type === "session_detached" && type === "detach") return row.activeSessionId === activeSessionId;
  if (row.type === "session_closed" && type === "kill")
    return row.activeSessionId === activeSessionId && row.reason === "killed";
  return row.type === "daemon_closing" && type === "shutdown" && row.reason === "shutdown";
}

const terminal = (frame: Request, row: ObjectValue) =>
  row.type === "response" || row.type === "error" || completion(frame, row);

function terminalReply(frame: Request, rows: ObjectValue[]) {
  const replies = rows.filter(row => terminal(frame, row));
  assert.equal(replies.length, 1, "expected one terminal reply");
  return replies[0];
}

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

  observe(row: ObjectValue, request?: Request, expectedError?: string) {
    if (row.type === "error" && typeof row.message === "string") return;
    const event = readEvent(stringify(row));
    if (event.variant === "DaemonHello") {
      assert.deepEqual(row.protocol, protocol);
      assert.equal(row.schemaRevision, schemaRevision);
    }
    if (!expectedError && request && completion(request, row)) this.inbound.add(String(request.command.type));
    if (event.variant === "Response") {
      assert(request && row.id === request.id && row.command === request.command.type, "uncorrelated reply");
      const name = String(row.command);
      assert(commands.includes(name), "unexpected command");
      if (row.success) {
        assert(row.error == null && row.errorInfo == null, "contradictory response");
      } else {
        assert(typeof row.error === "string" && row.error.length, "missing refusal");
        if (event.error && tag(event.error.variant) === expectedError) {
          if (expectedError === "command_result_uncertain") {
            assert(event.error.fields.commandId === request.id && event.error.fields.clientId === request.clientId,
              "uncorrelated uncertainty");
          }
          this.refusals.add(expectedError);
        }
      }
      // Only two fixtures have exact reference refusals. An arbitrary error
      // with a matching id cannot establish that the command is implemented.
      if (!expectedError && (["list", "factory_activity", "worker_idle_passivation"].includes(name)
        ? matchesProbeReply(request, row) : row.success === true)) this.inbound.add(name);
    }
    this.outbound.add(tag(event.variant));
  }

  report() {
    return { inbound: count(commands, this.inbound), outbound: count(events, this.outbound),
      errors: count(errors, this.refusals) };
  }
}

type Exchange = (frame: Request & ObjectValue, direct: boolean) => Promise<ObjectValue[]>;
type Exercise = (session: string, exchange: Exchange, root?: string) => Promise<void>;

// Expectations stay on the observer side. Only ordinary v7 commands go on the socket.
const negative: Record<string, ObjectValue> = {
  missing_session_cwd: { type: "import_jsonl", activeSessionId: "", inputPath: "gone.jsonl" },
  session_import_file_not_found: { type: "import_jsonl", activeSessionId: "", inputPath: "absent.jsonl" },
  session_already_active: { type: "create", sessionPath: "held.jsonl" },
  session_recovering: { type: "get_state", activeSessionId: "" },
  update_restarting: { type: "rename", activeSessionId: "", name: "during update" },
  supervisor_shutting_down: { type: "list", all: true },
  command_result_uncertain: { type: "wait_for_idle", activeSessionId: "", timeoutMs: 500 },
  update_prepare_refused: { type: "prepare_update_restart", updateId: "second" },
  model_provider_unauthenticated: { type: "set_model", activeSessionId: "", provider: "openai", modelId: "gpt-4o" },
  worker_overloaded: { type: "prompt", activeSessionId: "", message: "while busy", queueIfBusy: false },
  unknown: { type: "set_steering_mode", activeSessionId: "", mode: "invalid" },
};

export async function sweep(run: (name: string, exercise: Exercise, expectedError?: string) => Promise<void>, coverage: Coverage) {
  const stats = { manager: 0, direct: 0, manager_rejected: 0, direct_rejected: 0 };
  assert.deepEqual(Object.keys(negative), errors);
  const cases: [ObjectValue, string?][] = fixtures.commands.map(c => [c]);
  for (const code of errors) cases.push([negative[code], code]);
  for (const [i, [example, expectedError]] of cases.entries()) {
    const name = String(example.type);
    await run(name, async (activeSessionId, exchange, root = ".") => {
      const command: ObjectValue = { ...example };
      if ("activeSessionId" in command || example.type === "detach") command.activeSessionId = activeSessionId;
      if (expectedError) {
        for (const key of ["sessionPath", "inputPath"]) {
          if (typeof command[key] === "string") command[key] = join(root, command[key]);
        }
      }
      if (example.type === "execute_bash" || example.type === "execute_bash_and_wait") command.command = "true";
      const frame = { type: "command", protocol, clientId: "reader", id: "v7-" + i, command };
      readCommand(stringify(frame));
      async function send(direct: boolean) {
        const rows = await exchange(frame, direct);
        const reply = terminalReply(frame, rows);
        for (const row of rows) coverage.observe(row, frame, expectedError);
        return reply;
      }
      const reply = await send(false);
      stats.manager++;
      // Never retry a lost or uncertain mutation.
      if (reply.type === "error" && reply.message === "unknown door command") {
        stats.manager_rejected++;
        if (manifest.commands.some(c => c.type === name && c.plane === "session")) {
          const worker = await send(true);
          stats.direct++;
          if (worker.type === "error") stats.direct_rejected++;
        }
      }
    }, expectedError);
  }
  return stats;
}

export async function request(peer: Peer, frame: Request & ObjectValue) {
  const start = peer.rows.length;
  peer.send(frame);
  await peer.row(r => terminal(frame, r), start);
  return peer.rows.slice(start);
}

function sha256(path: string) {
  return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
}

async function nativeStream(attach: () => Promise<Peer>, release: () => void,
                            postCount: () => number) {
  const readers = await Promise.all(Array.from({ length: 4 }, attach));
  const writer = await attach();
  // Drop the reply path, then reconnect while the provider holds its answer.
  const line = stringify({ type: "prompt", text: "only once" }).padEnd(frameLimit - 1);
  writer.socket.removeAllListeners("data");
  writer.socket.write(line.slice(0, 5));
  await Bun.sleep(15);
  assert.equal(postCount(), 0);
  writer.socket.end(line.slice(5) + "\n");
  writer.socket.resume();
  await until(() => postCount() > 0, "missing POST");
  writer.socket.destroy();
  await writer.eof();
  await Promise.all(readers.map(c => c.row(r => r.type === "start" && r.turn === 1)));
  const rejoined = await attach();
  const snap = rejoined.rows[0];
  assert(snap.state === "running" && snap.prompt === "only once" && snap.turn === 1);
  release();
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
  assert(!stats.dropped_durable_events && !stats.duplicate_durable_events &&
    !stats.noncontiguous_events && !stats.divergent_clients);
  assert(readers.every(c => !c.closed && !c.fault));
  return stats;
}

async function probe(bin: string, binary: string) {
  const coverage = new Coverage();
  const failures: string[] = [];
  const observations = { isolated_runs: 0, provider_posts: 0, duplicate_provider_posts: 0, daemon_panics: 0,
    leaked_child_pids: 0, post_exit_pipe_holds_over_100ms: 0, reconnected_in_flight: false,
    delivery: undefined as ReturnType<typeof delivery> | undefined,
    requests: undefined as Awaited<ReturnType<typeof sweep>> | undefined };

  // No state, sockets, pending work or provider traffic survive into the next case.
  async function run(name: string, exercise?: Exercise, expectedError?: string) {
    const baseline = new Set(pids());
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wire-")));
    const door = join(root, "door.sock");
    const clients: Peer[] = [];
    let manager: ReturnType<typeof monitor> | undefined;
    let phase = "startup", closing = false;
    let posts = 0, invalid = 0;
    const busy = expectedError === "worker_overloaded" || expectedError === "command_result_uncertain";
    const release = Promise.withResolvers<void>();
    const provider = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        if (req.method === "POST") posts++;
        try {
          assert(req.method === "POST" && new URL(req.url).pathname === "/v1/chat/completions");
          const body = await req.json();
          assert(body.model === "wire" && body.stream === true);
          if (!exercise || busy) {
            assert.equal(body.messages.at(-1).content, "only once");
            await release.promise;
          }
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
        const snapshot = await peer.row(r => r.type === "snapshot");
        assert(snapshot.type === "snapshot" && snapshot.pid === worker && snapshot.id === activeSessionId);
        return peer;
      }

      observations.isolated_runs++;
      if (!exercise) {
        phase = "native_stream";
        observations.delivery = await nativeStream(attach, release.resolve, () => posts);
        observations.reconnected_in_flight = true;
        assert.equal((await control({ op: "list" })).pid, pid);
        assert(alive(worker));
      } else {
        phase = "v7";
        if (expectedError === "missing_session_cwd" || expectedError === "session_already_active") {
          const gone = expectedError === "missing_session_cwd";
          const header = { type: "session", version: 3, id: "saved", timestamp: "2026-09-24T00:00:00Z",
            cwd: gone ? join(root, "gone") : root };
          writeFileSync(join(root, gone ? "gone.jsonl" : "held.jsonl"), stringify(header) + "\n", { flag: "wx" });
        }
        if (busy) {
          (await attach()).send({ type: "prompt", text: "only once" });
          await until(() => posts === 1, "busy worker");
        }
        // Setup uses its own connection and cannot contribute to the measured sets.
        async function prepare(frame: Request & ObjectValue) {
          readCommand(stringify(frame));
          const peer = new Peer(door);
          try {
            const row = terminalReply(frame, await request(peer, frame));
            new Coverage().observe(row, frame);
            if (frame.command.type === "shutdown") closing = completion(frame, row) || row.success === true;
          } finally { peer.socket.destroy(); }
        }
        await exercise(activeSessionId, async (frame, direct) => {
          const peer = direct ? await attach() : new Peer(door);
          try {
            if (!direct && expectedError) {
              const setup = (command: ObjectValue) => prepare({ ...frame, id: "setup-" + frame.id, command });
              if (expectedError === "session_already_active") await setup(frame.command);
              if (expectedError === "update_restarting" || expectedError === "update_prepare_refused")
                await setup({ type: "prepare_update_restart", updateId: "first" });
              // Overlap a read with a transition or an identical pending read, never a repeated mutation.
              let pending: Promise<void> | undefined;
              if (expectedError === "command_result_uncertain") pending = prepare(frame);
              if (expectedError === "session_recovering") pending = setup({ type: "retry_worker", activeSessionId });
              if (expectedError === "supervisor_shutting_down") pending = setup({ type: "shutdown" });
              if (pending) {
                const [, rows] = await Promise.all([pending, request(peer, frame)]);
                return rows;
              }
            }
            const rows = await request(peer, frame);
            closing = ["shutdown", "restart", "commit_update_restart"].includes(name) &&
              rows.some(r => completion(frame, r) || (r.type === "response" && r.id === frame.id && r.success === true));
            return rows;
          } finally { peer.socket.destroy(); }
        }, root);
        for (const client of clients) {
          for (const row of client.rows) {
            if (row.type !== "response" && events.includes(String(row.type))) coverage.observe(row);
          }
        }
      }
    } catch (error) {
      failures.push(name + "/" + phase);
      console.error(JSON.stringify({ name, phase, error: error instanceof Error ? error.name : "unknown",
        site: error instanceof Error ? error.stack?.match(/[\w-]+\.ts:\d+:\d+/)?.[0] : undefined }));
    } finally {
      release.resolve();
      for (const peer of clients) peer.socket.destroy();
      if (manager) {
        if (!closing) {
          try { assert.equal((await control({ op: "shutdown" })).shutdown, true); }
          catch { failures.push(name + "/shutdown"); }
        }
        try {
          const result = await manager.finish();
          observations.daemon_panics += result.daemon_panics;
          observations.post_exit_pipe_holds_over_100ms += result.post_exit_pipe_holds_over_100ms;
          assert(result.exit === 0 && !result.forced && result.manager_ready && result.stderr_empty &&
            !result.daemon_panics && !result.post_exit_pipe_holds_over_100ms);
        } catch { failures.push(name + "/process_exit"); }
      }
      await provider.stop(true);
      observations.provider_posts += posts;
      observations.duplicate_provider_posts += Math.max(0, posts - 1);
      if (invalid || posts > 1 || (!exercise && posts !== 1)) failures.push(name + "/provider_requests");
      const remaining = () => pids().filter(pid => !baseline.has(pid));
      try { await until(() => !remaining().length, "child cleanup", 1500); }
      catch { failures.push(name + "/leaked_children"); }
      observations.leaked_child_pids += remaining().length;
      if (!observations.leaked_child_pids) rmSync(root, { recursive: true, force: true });
      else failures.push(name + "/remaining_processes");
    }
  }

  await run("native");
  if (!failures.length) {
    observations.requests = await sweep(async (name, exercise, expectedError) => {
      if (!failures.length) await run(expectedError ?? name, exercise, expectedError);
    }, coverage);
  }
  const memory = readFileSync("/sys/fs/cgroup/memory.events", "utf8");
  const oom_kill = Number(memory.match(/^oom_kill (\d+)$/m)?.[1]);
  if (oom_kill !== 0) failures.push("oom_kill");
  if (sha256(bin) !== binary) failures.push("binary_changed");
  return { live: coverage.report(), observations: { ...observations, oom_kill }, failures };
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
