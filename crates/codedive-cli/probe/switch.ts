// Single functional trials, not matched performance samples. Use a private Linux container with init.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { drive, type Client } from "../../../bench/c01-runner/pty";

const [, , candidate, ...extra] = Bun.argv;
assert(candidate && isAbsolute(candidate) && !extra.length, "usage: bun switch.ts /absolute/codedive");
assert(process.platform === "linux" && process.ppid === 1 &&
  /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "use a private Linux PID namespace with init");
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "use an isolated network namespace");
process.umask(0o077);

const binary = realpathSync(candidate), seed = 42, model = "offline";
const launch = ["--socket", "{socket}"], local = ["--local", "1", "--model", model];
const interactive = [...launch, "ui", "{state}", "--sync", ...local];
type Scenario = "switch" | "throughput";

async function run(scenario: Scenario) {
  const root = realpathSync(mkdtempSync("/tmp/cd-switch-"));
  const cwd = join(root, "project"), state = join(root, "agent"), sessions = join(state, "sessions");
  const corpus = new Map<string, string>();
  let clean = true;

  function fixture(index: number, name: string, answer: string) {
    const id = "a9d6aea9-37f9-4a06-a506-" + index.toString(16).padStart(12, "0");
    const ms = 1700000000000 + index * 1000;
    const stamp = (offset: number) => new Date(ms + offset).toISOString();
    const file = `${stamp(0).replace(/[:.]/g, "-")}_${id}.jsonl`;
    const rows = [
      { type: "session", version: 3, id, timestamp: stamp(0), cwd },
      { type: "session_info", id: "00000001", parentId: null, timestamp: stamp(1), name },
      { type: "message", id: "00000002", parentId: "00000001", timestamp: stamp(2),
        message: { role: "user", content: "Summarize the saved result.", timestamp: ms + 2 } },
      { type: "message", id: "00000003", parentId: "00000002", timestamp: stamp(3),
        message: { role: "assistant", content: [{ type: "text", text: answer }],
          stopReason: "stop", api: "openai-completions", provider: "fixture", model, timestamp: ms + 3 } },
    ];
    const path = join(sessions, file), bytes = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    corpus.set(path, bytes);
    return file;
  }

  try {
    for (const dir of [cwd, state, sessions]) mkdirSync(dir, { mode: 0o700 });
    const args = [...interactive];
    if (scenario === "switch") {
      const hex = seed.toString(16);
      const first = fixture(101, "switch source", `corpus switch marker a ${hex}`);
      fixture(102, "switch target zqmark", `corpus switch marker b ${hex}`);
      args.push("--resume", `{state}/sessions/${first}`);
    } else {
      for (let i = 0; i < 100; i++) {
        const key = "c01-" + String(i).padStart(3, "0");
        fixture(i, `session ${key}`, `[session:${key}] [tail:${key}]`);
      }
    }
    const client: Client = {
      command: [binary], path: "/usr/bin:/bin", ready: "ready>", roster: "Sessions", clear: "",
      daemon_args: [...launch, "serve", "{state}", ...local], client_args: { [scenario]: args },
    };
    clean = false;
    const result = await drive(client, root, scenario, seed, Bun.nanoseconds(), scenario === "switch" ? 30000 : 120000);
    clean = "surviving_processes" in result && result.surviving_processes === 0;
    console.log(JSON.stringify({ scenario, ...result }));
    assert.deepEqual(result.issues, [], scenario);
    assert(clean, "driver did not verify fixture process cleanup");
    for (const [path, bytes] of corpus) assert.equal(readFileSync(path, "utf8"), bytes, "saved fixture changed");
    if (scenario === "throughput") {
      assert("verified_completions_per_client" in result && "wrong_session_checks_passed" in result);
      assert.deepEqual(result.verified_completions_per_client, [25, 25, 25, 25]);
      assert.equal(result.wrong_session_checks_passed, true);

    }
  } finally {
    if (clean) rmSync(root, { recursive: true, force: true });
    else console.error("Fixture cleanup could not be confirmed. State kept at " + root);
  }
}

await run("switch");
await run("throughput");
