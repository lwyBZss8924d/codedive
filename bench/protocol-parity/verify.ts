// Optional read-only audit against the exact upstream Git objects. CI can
// check the frozen manifest and both Rattle tables without a second checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "./manifest.json";

const pin = "f607828c5d60fb5d49470f638a214855f30857ff";
const commands = manifest.commands.map(x => x.type);
const events = manifest.events.map(x => x.type);
const errors = manifest.errors.map(x => x.code);
const snake = (s: string) => s.replace(/[A-Z]/g, c => "_" + c.toLowerCase()).slice(1);

export function checkTables() {
  assert.equal(manifest.commit, pin);
  assert.equal(manifest.version, "0.10.10");
  // Freeze spelling and ordering from the audited upstream extraction. Without
  // this anchor coordinated edits to the model and both tables could agree.
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify([commands, events, errors]));
  assert.equal(digest.digest("hex"), "3d54475aa72951c09f03ef97b7fdc4ba9d40407376184d5e6723e0c3490f2e19");
  const crate = join(import.meta.dir, "../../crates/codedive-wire-spec");
  const rt = readFileSync(join(crate, "src/lib.rt"), "utf8");
  const spec = readFileSync(join(crate, "specs/Lib.antt"), "utf8");
  for (const [field, tags, count] of [
    ["commands", commands, 128], ["events", events, 20], ["errors", errors, 11],
  ] as const) {
    assert.equal(tags.length, count);
    assert.equal(new Set(tags).size, count);
    const table = rt.split("pub const " + field.toUpperCase() + ":")[1].split("\n];")[0];
    const model = spec.split("\n" + field + " = [")[1].split(" ]")[0];
    for (const text of [table, model]) {
      assert.deepEqual([...text.matchAll(/"([^"]+)"/g)].map(m => m[1]), tags);
    }
  }
  for (const [i, row] of manifest.commands.entries()) {
    assert.equal(row.plane, i < 78 ? "session" : "control");
    assert.equal(row.access, i < 47 || i >= 95 ? "write" : i < 53 ? "drain" : i >= 77 && i < 80 ? "attach" : "read");
    assert.equal(row.malformed, i < 126 ? "invalid" : "unknown");
  }
  assert.deepEqual(commands.slice(126), ["factory_activity", "worker_idle_passivation"]);
  assert.deepEqual(manifest.events.map(e => e.family), [
    "response", "listing", "listing", "daemon", "daemon", "daemon", "daemon", "daemon",
    "stream", "stream", "binding", "binding", "binding", "snapshot", "snapshot", "snapshot",
    "snapshot", "binding", "binding", "binding",
  ]);
  assert.deepEqual(manifest.errors.map(e => snake(e.variant)), errors);
  assert.equal(errors[10], "unknown");
  assert.deepEqual([manifest.protocol, manifest.protocolVersion, manifest.schemaRevision],
    ["prime-agent.daemon", 7, 31]);
  assert.equal(manifest.frameLimit, 128 * 1024);
  assert.equal(manifest.framePolicy, "documented_safety_fix");
  assert.equal(manifest.referenceFrameLimit, 32 * 1024 * 1024);
}

function upstream(repo: string) {
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], { encoding: "utf8" });
  assert.equal(git("rev-parse", "v0.10.10^{commit}").trim(), pin);
  const source = (path: string) => git("show", pin + ":crates/" + path + ".rs");
  const types = (name: string) => source("pa-types/src/daemon/" + name);
  function variants(src: string, name: string) {
    const body = src.split("pub enum " + name + " {")[1].split("\n}")[0];
    return [...body.matchAll(/^    ([A-Z]\w+)(?: \{|,|\()/gm)].map(m => snake(m[1]));
  }
  const names = (s: string) => [...s.matchAll(/"([a-z_0-9]+)"/g)].map(m => m[1]);
  const protocol = source("pa-daemon/src/protocol");
  const plane = types("plane");
  const gate = source("pa-daemon/src/update_prepare");
  const session = names(plane.split("pub fn command_plane")[1].split("\n}")[0]);
  const reads = names(plane.split("const READ_ONLY_DAEMON_COMMANDS")[1].split("];")[0]);
  const drain = names(plane.split("pub fn is_update_drain_command")[1].split("\n}")[0]);
  const attach = names(gate.split("fn update_gate_refuses")[1].split("\n}")[0]);
  const known = names(protocol.split("pub const KNOWN_COMMAND_TYPES")[1].split("];")[0]);
  const same = (a: string[], b: string[]) => assert.deepEqual([...a].sort(), [...b].sort());
  same(commands, variants(types("command"), "DaemonCommand"));
  same(commands, names(protocol.split("pub fn command_type_name")[1].split("\n}")[0]));
  assert.deepEqual(events, variants(types("outbound"), "DaemonOutbound"));
  assert.deepEqual(errors, variants(types("outbound"), "DaemonErrorInfo"));
  const select = (pred: (r: typeof manifest.commands[number]) => boolean) => manifest.commands.filter(pred).map(r => r.type);
  same(session, select(r => r.plane === "session"));
  same(reads, select(r => ["read", "attach"].includes(r.access)));
  same(drain, select(r => r.access === "drain"));
  same(attach, select(r => r.access === "attach"));
  same(known, select(r => r.malformed === "invalid"));
  assert.match(source("pa-daemon/src/supervisor/clients"), /MAX_CLIENT_LINE_BYTES: usize = 32 \* 1024 \* 1024;/);
}

if (import.meta.main) {
  checkTables();
  if (Bun.argv[2]) upstream(Bun.argv[2]);
  console.log("128 commands, 20 events, 10 typed errors + Unknown", Bun.argv[2] ? "checked against " + pin : "checked offline");
}
