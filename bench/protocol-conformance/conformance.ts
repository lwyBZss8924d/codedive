import assert from "node:assert/strict";
import fixtures from "./fixtures.json";
import shapes from "./shapes.json";
import { frameLimit, primeLimit, protocol, reference, tag } from "./prime";
import { parse, readCommand, readEvent, stringify, writeCommand, writeEvent } from "./wire";

export function digest(value: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

export const safety = [{
  classification: "documented_safety_fix", policy: "jsonl_bytes_including_lf",
  codedive: frameLimit, prime: primeLimit,
}];

export function admit(name: string, state: "ready" | "draining" | "fenced" | "stopping",
                      peer = false, shutdown = false) {
  if (shutdown || !Object.keys(shapes.inbound).some(k => tag(k) === name)) return false;
  if (peer && !shapes.session.includes(name)) return false;
  if (state === "ready" || (state === "draining" && shapes.drain.includes(name))) return true;
  return shapes.read.includes(name) && !(state === "stopping" && shapes.attach.includes(name));
}

export function current(epoch: bigint, live: bigint, worker: bigint, bound: bigint) {
  return epoch === live && worker === bound;
}

type Cursor = { generation?: string; sequence?: bigint; eventSequence?: bigint };
export function replay(cursor: Cursor | undefined, generation: string, last: bigint) {
  if (!cursor) return "complete";
  if (cursor.generation !== undefined && cursor.generation !== generation) return "event_generation_changed";
  const from = cursor.sequence ?? cursor.eventSequence ?? 0n;
  if (from > last) return "resume_cursor_ahead_of_session";
  return from === last ? "complete" : "event_replay_not_available";
}

export function advance(cursor: bigint, next: bigint, bound: boolean, durable: boolean) {
  return bound && durable && next <= 0xffffffffffffffffn && next === cursor + 1n ? next : cursor;
}

function variant(union: object, name: string) {
  const found = Object.keys(union).find(key => tag(key) === name);
  assert(found);
  return found;
}

export function checkErrorEnvelope(text: string, expected: typeof fixtures.errors[number]) {
  const { type, errorInfo, ...fields } = expected;
  const { code, ...detail } = errorInfo;
  const error = { variant: variant(shapes.errors, code), fields: detail };
  const model = { variant: variant(shapes.outbound, type), fields, error };
  assert.deepEqual(readEvent(text), model);
  assert.deepEqual(parse(writeEvent(model)), expected);
}

export function checkWire(primeRepo?: string) {
  if (primeRepo) assert.deepEqual(reference(primeRepo), shapes);
  // Ordered Phase 1 manifest projection and independently frozen Prime serde outputs.
  const names = [fixtures.commands.map(x => x.type), fixtures.events.map(x => x.type), fixtures.errors.map(x => x.errorInfo.code)];
  assert.equal(digest(names), "3d54475aa72951c09f03ef97b7fdc4ba9d40407376184d5e6723e0c3490f2e19");
  assert.equal(digest(fixtures), "85585656e2507f665dd46ea307c006977b0eb04771a0e077ba6bfd236bf4c4d4");
  assert.equal(digest(shapes), "870afe65676b5a174dc870f6239f71fe94c71e4d05b71af8be660c4d4e0b0e25");
  const counts = [shapes.inbound, shapes.outbound, shapes.errors].map((union, i) => {
    assert.deepEqual(Object.keys(union).map(tag).sort(), [...names[i]].sort());
    return new Set(names[i]).size;
  });
  assert.deepEqual(counts, [128, 20, 11]);
  assert.equal(shapes.known.length, 126);
  for (const command of fixtures.commands) {
    const envelope = { type: "command", id: "request", clientId: "reader", protocol, command };
    const { type, ...fields } = command;
    const bare = { variant: variant(shapes.inbound, type), fields, wrapped: false, id: "" };
    const wrapped = { ...bare, wrapped: true, id: envelope.id, clientId: envelope.clientId };
    for (const [input, model] of [[command, bare], [envelope, wrapped]] as const) {
      assert.deepEqual(readCommand(JSON.stringify(input)), model);
      assert.deepEqual(parse(writeCommand(model)), input);
    }
    const malformed = { ...command, id: 0 };
    const special = ["factory_activity", "worker_idle_passivation"].includes(command.type);
    assert.equal(shapes.known.includes(command.type), !special);
    assert.throws(() => readCommand(stringify(malformed)), special ? /unknown command/ : /invalid command/);
  }
  for (const event of fixtures.events) {
    const { type, ...fields } = event;
    const model = { variant: variant(shapes.outbound, type), fields };
    assert.deepEqual(readEvent(JSON.stringify(event)), model);
    assert.deepEqual(parse(writeEvent(model)), event);
  }
  for (const response of fixtures.errors) checkErrorEnvelope(JSON.stringify(response), response);
  const fallback = readEvent(stringify({ ...fixtures.errors.at(-1), errorInfo: { code: "future_code", extra: true } }));
  assert.equal(fallback.error?.variant, "Unknown");
  assert.deepEqual(parse(writeEvent(fallback)), fixtures.errors.at(-1));
  return { commands: counts[0], events: counts[1], errors: counts[2], diagnostic_names: shapes.known.length };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  assert(!args.length || (args.length === 2 && args[0] === "--prime-repo" && args[1]), "usage: conformance.ts [--prime-repo PATH]");
  console.log(JSON.stringify({ wire_coverage: checkWire(args[1]), reference_checked: !!args.length, documented_safety_fixes: safety }));
}
