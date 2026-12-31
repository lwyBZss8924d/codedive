// Functional replay of the existing reconnect driver. A single offline
// trial is not a paired benchmark or an acceptance score.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { drive } from "../../../bench/c01-runner/pty";

const [, , bin, ...extra] = Bun.argv;
assert(bin && isAbsolute(bin) && !extra.length, "usage: bun reconnect.ts /absolute/codedive");
assert(process.platform === "linux" && process.ppid === 1 &&
  /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm","utf8").trim()),
  "use a private PID namespace with init");
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"]);
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-reattach-"));
try {
  const cwd = join(root, "project"), state = join(root, "agent");
  for (const dir of [cwd, state, join(state, "sessions")]) mkdirSync(dir, { mode: 0o700 });
  const fixture = join(state, "sessions", "reconnect.jsonl");
  const id = "a9d6aea9-37f9-4a06-a506-0f90d40176c8", stamp = 1700000000000;
  const header = { type: "session", version: 3, id, cwd, timestamp: new Date(stamp).toISOString() };
  const turns = ["[session:reconnect] [event:first]", "[event:second] [tail:reconnect]"];
  const rows = [header, ...turns.map((content, i) => ({
    type: "message", id: "p" + i, parentId: i === 0 ? null : "p0",
    timestamp: new Date(stamp + 1 + i).toISOString(), message: { role: "user", content, timestamp: stamp + 1 + i },
  }))];
  writeFileSync(fixture, rows.map(row => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ tools: { allowShell: true } }), { mode: 0o600 });
  const result = await drive({
    command: [realpathSync(bin)], jobCommand: "!sleep 777", jobProcess: "sleep",
    path: "/usr/bin:/bin", prompt: "ready>",
    daemon_args: ["--socket", "{socket}", "serve", "{state}", "--local", "1", "--model", "offline"],
    client_args: { reconnect: ["--socket", "{socket}", "ui", "{state}", "--sync", "--resume",
      "{state}/sessions/reconnect.jsonl", "--local", "1", "--model", "offline"] },
  }, root, "reconnect", 26, Bun.nanoseconds(), 30000);
  console.log(JSON.stringify(result));
  assert.deepEqual(result.issues, []);
  assert("session_integrity_passed" in result && result.session_integrity_passed === true);
} finally {
  rmSync(root, { recursive: true, force: true });
}
