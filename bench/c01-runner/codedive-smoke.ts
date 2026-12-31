// Keep beside bench/c01-runner/runner.ts. Run under disposable Linux init.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import protocol from "../c01-scorer/protocol.json";
import { scenarios } from "../c01-scorer/score";
import { freezeCatalog, runTrial } from "./runner";
import type { Client } from "./pty";

const [, , supplied, bundleFile, sha, ...extra] = Bun.argv;
assert(supplied && bundleFile && isAbsolute(supplied) && isAbsolute(bundleFile) &&
  /^[0-9a-f]{40}$/.test(sha ?? "") && !extra.length,
  "usage: bun bench/c01-runner/codedive-smoke.ts /absolute/codedive /absolute/models.bundled.json SOURCE_TREE");
assert(process.platform === "linux" && process.arch === "x64" && process.ppid === 1 &&
  /^(docker-init|tini|catatonit|dumb-init|podman-init)$/.test(readFileSync("/proc/1/comm", "utf8").trim()),
  "use a private Linux x86-64 PID namespace with init");
assert.deepEqual(readdirSync("/sys/class/net").sort(), ["lo"], "use an isolated network namespace");

const binary = realpathSync(supplied), bundle = realpathSync(bundleFile);
const snapshot = freezeCatalog(bundle);
assert(snapshot, "the bundle does not match the frozen Prime release catalog");
const provider = "openai", model = "gpt-4.1";
const { payload } = JSON.parse(snapshot.bytes.toString("utf8"));
const matches = payload.models.filter((row: { provider: string; id: string }) => row.provider === provider && row.id === model);
assert(matches.length === 1 && Number.isSafeInteger(matches[0].contextWindow) && matches[0].contextWindow > 0,
  "the expected offline model is missing from the pinned catalog");

process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/c01-smoke-")), fixtures = join(root, "fixtures");
const trialParent = join(root, "runs"), trialPath = join(trialParent, "trial");
const project = join(fixtures, "project"), state = join(fixtures, "codedive"), sessions = join(state, "sessions");
const cwd = join(trialPath, "project"), seed = 42, hex = seed.toString(16);
const files = new Map<string, Buffer>();
const base = ["--socket", "{socket}"];
const options = ["--offline", "--thinking", protocol.reference.profile];
const ui = [...base, "ui", "{state}", "--sync", "--catalog", ...options];
const client: Client = {
  command: [binary], path: "/usr/bin:/bin", ready: "0 (0%)", paint: "Codedive",
  prompt: "ready>", switchReady: "ready>", roster: "Sessions", clear: "\x15", jobCommand: "!sleep 777", jobProcess: "sleep",
  daemon_args: [...base, "serve", "{state}", ...options],
  client_args: { cold: ui, tui: ui, throughput: ui },
};
const config = { fixtures, bundle, seed, trial_parent: trialParent };
const executable = new Bun.CryptoHasher("sha256").update(readFileSync(binary)).digest("hex");

function write(path: string, data: string) {
  const bytes = Buffer.from(data);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  files.set(path, bytes);
}
function session(index: number, title: string, tail: string, prompt = "Summarize the saved result.") {
  const id = "019b76da-a800-7000-8000-" + index.toString(16).padStart(12, "0");
  const ms = Date.UTC(2026, 0, 1) + index * 1000;
  const stamp = (offset: number) => new Date(ms + offset).toISOString();
  const rows = [
    { type: "session", version: 3, id, timestamp: stamp(0), cwd },
    { type: "session_info", id: "00000001", parentId: null, timestamp: stamp(1), name: title },
    { type: "message", id: "00000002", parentId: "00000001", timestamp: stamp(2),
      message: { role: "user", content: prompt, timestamp: ms + 2 } },
    { type: "message", id: "00000003", parentId: "00000002", timestamp: stamp(3),
      message: { role: "assistant", content: [{ type: "text", text: tail }],
        provider, model, api: "openai-completions", stopReason: "stop", timestamp: ms + 3 } },
  ];
  write(join(sessions, id + ".jsonl"), rows.map(row => JSON.stringify(row) + "\n").join(""));
  return [...ui, "--resume", `{state}/sessions/${id}.jsonl`];
}

let cleanupFailed = false;
try {
  for (const folder of [trialParent, fixtures, project, join(project, "src"), state, sessions]) {
    mkdirSync(folder, { mode: 0o700 });
  }
  write(join(project, "src", "example.rt"), "// Synthetic source fixture.\n");
  write(join(state, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: model,
    tools: { allowShell: true } }));
  write(join(state, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions",
  } } }));

  client.client_args!.switch = session(100, "switch source", `corpus switch marker a ${hex}`);
  session(101, "switch target zqmark", `corpus switch marker b ${hex}`);
  client.client_args!.reconnect = session(102, "reconnect", "[event:second] [tail:reconnect]", "[session:reconnect] [event:first]");
  for (let i = 0; i < 100; i++) {
    const key = "c01-" + String(i).padStart(3, "0");
    session(i, `session ${key}`, `[session:${key}] [tail:${key}]`);
  }

  const origin = Bun.nanoseconds(), timeout = protocol.protocol.deadline_per_scenario_seconds * 1000;
  let age = 0, passed = 0;
  for (const scenario of scenarios) {
    const row = await runTrial(config, "codedive", client, scenario, origin, timeout, snapshot, age);
    console.log(JSON.stringify({ kind: "c01-unscored-smoke", source_tree: sha, binary_sha256: executable, ...row }));
    if (row.status === "pass") {
      assert(row.catalog_cache_hit && !row.catalog_refresh_or_fallback);
      assert.equal(row.snapshot_sha256, snapshot.expected);
      assert.equal(row.snapshot_end_sha256, snapshot.expected);
      assert.equal(row.surviving_processes, 0);
      if (scenario === "cold") assert(row.daemon_attached && Number(row.first_paint_ns) > 0);
      if (scenario === "reconnect") assert(row.session_integrity_passed && Number(row.job_pid) > 1);
      if (scenario === "throughput") {
        assert.deepEqual(row.verified_completions_per_client, [25, 25, 25, 25]);
        assert(row.wrong_session_checks_passed);
      }
      passed++;
    }
    age = Math.max(age, row.catalog_age_ms_at_end ?? 0);
    cleanupFailed = row.issues.includes("process cleanup failed") ||
      row.issues.includes("temporary directory cleanup failed") || !!lstatSync(trialPath, { throwIfNoEntry: false });
    for (const [path, bytes] of files) assert(readFileSync(path).equals(bytes), "frozen fixture bytes changed");
    if (cleanupFailed || row.issues.includes("temporary directory allocation failed")) break;
  }
  assert.equal(passed, scenarios.length, "all five unscored smoke trials must pass");
} finally {
  if (!cleanupFailed) rmSync(root, { recursive: true, force: true });
  else console.error("Trial cleanup could not be confirmed. State kept at " + root);
}
