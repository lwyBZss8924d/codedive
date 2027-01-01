import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

export const pin = "f607828c5d60fb5d49470f638a214855f30857ff";
export const protocol = { name: "prime-agent.daemon", version: 7 };
export const schemaRevision = 31;
export const frameLimit = 128 * 1024;
export const primeLimit = 32 * 1024 * 1024;
export const tag = (variant: string) => variant.replace(/[A-Z]/g, c => "_" + c.toLowerCase()).slice(1);

export type Shape = Record<string, string>;
export type Union = Record<string, Shape>;

// Read the fixed declarations at the release object, never the working tree.
// This small extractor is intentionally specific to the layout at this pin.
export function reference(repo: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], { encoding: "utf8" });
  assert.equal(git("rev-parse", "v0.10.10^{commit}").trim(), pin);
  const source = (path: string) => git("show", pin + ":crates/" + path + ".rs");
  const types = (name: string) => source("pa-types/src/daemon/" + name);
  const daemon = types("mod");
  assert(daemon.includes(`DAEMON_PROTOCOL_NAME: &str = "${protocol.name}";`));
  assert(daemon.includes(`DAEMON_PROTOCOL_VERSION: u64 = ${protocol.version};`));
  assert(daemon.includes(`DAEMON_SCHEMA_REVISION: u64 = ${schemaRevision};`));
  const clients = source("pa-daemon/src/supervisor/clients");
  assert.match(clients, /MAX_CLIENT_LINE_BYTES: usize = 32 \* 1024 \* 1024;/);
  const server = source("pa-daemon/src/protocol");
  const plane = types("plane");
  const update = source("pa-daemon/src/update_prepare");
  const commands = types("command");
  const outbound = types("outbound");
  const body = (src: string, start: string, end = "\n}") => src.split(start)[1].split(end)[0];
  const names = (s: string) => [...s.matchAll(/"([a-z_0-9]+)"/g)].map(m => m[1]).sort();

  function fields(text: string) {
    const shape: Shape = {};
    for (const [, def, key, type] of text.matchAll(/(?:#\[serde\((default)\)\]\s+)?(?:pub )?(\w+): (.+),$/gm)) {
      if (type === "JsonMap") continue;
      if (type === "PromptInput" || type === "DaemonResponse") {
        Object.assign(shape, fields(body(type === "PromptInput" ? commands : outbound, "pub struct " + type + " {")));
      } else {
        const camel = key.replace(/_(\w)/g, (_, c) => c.toUpperCase());
        shape[camel] = (def ? "default:" : "") + type.replace(/(?:\w+::)+/g, "");
      }
    }
    return shape;
  }
  function variants(src: string, name: string): Union {
    const text = body(src, "pub enum " + name + " {").replace(/^ *\/\/.*$/gm, "");
    return Object.fromEntries([...text.matchAll(/^    (\w+)(?: \{([\s\S]*?)^    \})?,/gm)]
      .map(([, variant, data]) => [variant, fields(data ?? "")]));
  }

  const inbound = variants(commands, "DaemonCommand");
  assert.deepEqual(Object.keys(inbound).map(tag).sort(), names(body(server, "pub fn command_type_name")));
  return {
    inbound, outbound: variants(outbound, "DaemonOutbound"), errors: variants(outbound, "DaemonErrorInfo"),
    known: names(body(server, "pub const KNOWN_COMMAND_TYPES", "];")),
    session: names(body(plane, "pub fn command_plane")),
    read: names(body(plane, "const READ_ONLY_DAEMON_COMMANDS", "];")),
    drain: names(body(plane, "pub fn is_update_drain_command")),
    attach: names(body(update, "fn update_gate_refuses")),
  };
}
