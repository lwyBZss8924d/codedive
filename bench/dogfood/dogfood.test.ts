import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveEvidence, seatDigest } from "./dogfood";
import { Provider, Trial } from "./runtime";
import { tasks } from "./tasks";
import { knownDefects, seal, sha256, taskPassed } from "./verify-receipt";

// Exercise the real ancestry and file checks in an isolated repository, including in source archives.
const repo = mkdtempSync(join(tmpdir(), "dogfood-git-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const dir = join(repo, "bench/dogfood");
mkdirSync(dir, { recursive: true });
for (const name of ["dogfood.ts", "verify-receipt.ts"])
  copyFileSync(join(import.meta.dir, name), join(dir, name));
const { verifyDogfoodPair }: typeof import("./verify-receipt") = await import(join(dir, "verify-receipt.ts"));
function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo, env: {
    PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: "1",
  } });
  if (result.exitCode !== 0) throw Error("fixture git " + args[0]);
  return result.stdout.toString().trim();
}
git("init", "-q");
writeFileSync(join(repo, "case.test.ts"), knownDefects.map(d => `test("${d.id}", () => {});`).join("\n"));
git("add", "case.test.ts");
git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "Regression fixture");
const candidate = git("rev-parse", "HEAD");
const digest = sha256("fixture");
const other = sha256("other");
const third = sha256("third");

function receipt(role: "builder" | "verifier") {
  const date = role === "builder" ? "2000-01-01" : "2000-01-02";
  const evidence = [
    { diagnosis: "invoice.py:2 adds price and count instead of multiplying. test_invoice.py:6 expected 12, got 7.",
      failing_test: "test_three" },
    { regression: "test_empty", tests_passed: 2, red: true, green: true },
    { detached: true, same_worker: true, journal_intact: true, verified: true, verify_exit: 0 },
    { cols: 120, rows: 36, turns: 100, transcript_bytes: 150001,
      frames: { top: digest, middle: other, tail: third, return: third },
      manual_compact: true, summary_reused: true, summary_posts: 2 },
    { tree: [20, 21, 22], surviving_pids: [], killed_worker: 8, replacement: 24, recovered: true },
    { clients: [digest, digest], invalid_json: true, inventory_requests: 1, mcp_errors: 1,
      mcp_rpc_error: true, mcp_remote_text: false, recovered: true },
  ];
  return seal({
    schema: "dogfood.v1", run_id: crypto.randomUUID(), role, platform: "linux-x64",
    seat_sha256: sha256(role + "-seat"),
    evidence_dir: "/tmp/dogfood-evidence-" + role,
    scratch: "/tmp/dogfood-" + role, started_at: date + "T00:00:00.000Z", finished_at: date + "T00:01:00.000Z",
    candidate_sha: candidate, binary_sha256: digest, cells_sha256: digest, python_sha256: digest,
    harness_sha256: digest, open_defects: 0, passed: 6, dogfood_passed: false,
    defects: knownDefects.map(d => ({ ...d, status: "closed", regression: {
      path: "case.test.ts", test: d.id, commit: candidate, red_sha256: digest, green_sha256: other,
    } })),
    leaked_pids: [], daemon_panics: 0, duplicate_posts: 0, pipe_holds_over_100ms: 0,
    tasks: evidence.map((e, i) => ({
      id: i + 1, completed_turns: [2, 2, 2, 101, 2, 4][i], posts: [4, 6, 2, 103, 4, 8][i],
      evidence: { ...e, journal_sha256: sha256(role + i), archive_sha256: sha256(role + "archive" + i) }, passed: true, failures: [], daemon_panics: 0,
      leaked_pids: [], duplicate_posts: 0, pipe_ms: [0, 1, 100], max_pipe_ms: 100,
    })),
  });
}

test("retain private, byte-verifiable failure evidence and refuse overwrites", () => {
  const example = { journal_base64: Buffer.from("saved\\n").toString("base64"), commands: [{ code: 1 }] };
  const hash = saveEvidence(repo, 1, example);
  const file = join(repo, "task-1.json");
  expect(() => saveEvidence(repo, 1, {})).toThrow();
  expect(statSync(file).mode & 0o077).toBe(0);
  expect(sha256(readFileSync(file))).toBe(hash);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(example);
});

test("only a matching clean pair can supply the manifest boolean", () => {
  const a = receipt("builder"), b = receipt("verifier");
  expect(verifyDogfoodPair(a, b)).toMatchObject({ dogfood_passed: true, passed: 12 });
  for (const pair of [[a], [a, a], [b, a], [null, b], [a, {}], [undefined, b]])
    expect(verifyDogfoodPair(pair[0], pair[1]).dogfood_passed).toBe(false);
  b.tasks[0].pipe_ms[0] = 1;
  expect(verifyDogfoodPair(a, b).dogfood_passed).toBe(false);
});

test("normalize the seat before hashing and reject missing or blank CLI identity", () => {
  expect(seatDigest("  Builder-SEAT-Alpha\n")).toBe(sha256("builder-seat-alpha"));
  for (const flags of [[], ["--seat", "  "]]) {
    const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--role", "builder",
      "--candidate-sha", candidate, "--codedive-bin", "/unused", ...flags]);
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout.toString())).toMatchObject({ dogfood_passed: false, reason: expect.stringContaining("--seat") });
  }
});

const founders = [
  "2c89d7254ee813c683e834e05f40780b3d5671a4653d20bb3591b21b46d3be39",
  "0f04b5ac3fc9507fde289089370b16ea3a0216746fbd9263f69b55ca28390c7b",
  "9c32473f2ae3c12b4cf0aefd5e27c58c55163e033c6ea957aa51d2fc3c721a69",
];

function checkSeats(builder: unknown, verifier: unknown, reason?: string) {
  const a = seal({ ...receipt("builder"), seat_sha256: builder });
  const b = seal({ ...receipt("verifier"), seat_sha256: verifier });
  const expected = reason ? { dogfood_passed: false, reason } : { dogfood_passed: true, passed: 12 };
  expect(verifyDogfoodPair(a, b)).toMatchObject(expected);
  const files = [a, b].map(r => {
    const path = join(repo, r.role + ".json");
    writeFileSync(path, JSON.stringify(r));
    return path;
  });
  const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files]);
  expect(run.exitCode).toBe(reason ? 1 : 0);
  expect(JSON.parse(run.stdout.toString())).toMatchObject(expected);
}

for (const [name, bad] of Object.entries({
  missing: undefined, null: null, blank: "", number: 123, emptyDigest: sha256(""),
  uppercase: digest.toUpperCase(), nonhex: "g".repeat(64), short: digest.slice(1), long: digest + "0",
})) {
  test("reject invalid seat on either role: " + name, () => {
    checkSeats(bad, other, "invalid builder seat_sha256");
    checkSeats(other, bad, "invalid verifier seat_sha256");
  });
}

test("require seat identity in the sealed data", () => {
  checkSeats(undefined, undefined, "invalid builder seat_sha256");
  const a = receipt("builder");
  a.seat_sha256 = other;
  expect(verifyDogfoodPair(a, receipt("verifier")).dogfood_passed).toBe(false);
});

test("reject a reused seat even on distinct runs", () => {
  checkSeats(digest, digest, "builder and verifier must use distinct seats");
});

for (const [i, founder] of founders.entries()) {
  test(`founder ${i + 1} may build but may not verify`, () => {
    checkSeats(digest, founder, "founder seat cannot verify");
    checkSeats(founder, other);
  });
}

type Data = Record<string, any>;
const remote = "fixture inventory unavailable", local = "MCP RPC error";

async function exerciseInventory({ text = local, isError = true, saved = text, model = text,
  lists = [1], event, statusOn, lateNotification }: {
  text?: string; isError?: unknown; saved?: string; model?: string; lists?: readonly number[];
  event?: Data; statusOn?: "client" | "peer"; lateNotification?: boolean;
}) {
  const provider = new Provider();
  try {
    const bad = '{"command":';
    const invalid = (raw: string) => ({ isError: true, text: JSON.stringify({ error: "invalid tool arguments", raw }) });
    const replies = [{ text, isError }, invalid(bad), invalid(JSON.stringify({ INVALID_JSON: bad })), { text: "healthy" }];
    const log = replies.map(tool => ({ message: { role: "toolResult", ...tool } }));
    log[0].message = { role: "toolResult", isError: true, text: saved };
    const frames: Data[] = [], peer: Data[] = [];
    if (statusOn) (statusOn === "client" ? frames : peer).push({ type: "status", detail: { error: remote } });
    const emit = (row: Data) => { frames.push(row); peer.push({ ...row }); };
    const rpc = (method: string, id?: number) => provider.server.fetch(new Request(new URL("/mcp", provider.server.url), {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method }),
    }));
    let seq = 0;
    const client = { frames, send() {}, async until() {
      const turn = trial.completed + 1;
      for (const at of lists) {
        if (at !== turn) continue;
        const response = await rpc("tools/list", turn);
        expect(await response.json()).toMatchObject({ error: { code: -32603, message: remote } });
      }
      if (lateNotification && turn === 2) expect((await rpc("notifications/initialized")).status).toBe(202);
      const [call, answer] = provider.steps.splice(0, 2) as [Data, string];
      const id = "tool-" + turn, tool = replies[turn - 1];
      provider.posts.push({ messages: [{ role: "user", content: String(turn) }] },
        { messages: [{ role: "tool", tool_call_id: id, content: turn === 1 ? model : tool.text }] });
      emit({ type: "accepted", turn });
      emit({ type: "start", turn, seq: ++seq });
      if (turn === 1 && event) emit({ ...event, turn, seq: ++seq });
      emit({ type: "toolResult", turn, seq: ++seq, id, name: call.name, ...tool });
      emit({ type: "delta", turn, seq: ++seq, text: answer });
      const done = { type: "done", turn, seq: ++seq, saved: true };
      emit(done);
      return done;
    } };
    const verifier = receipt("verifier"), row = verifier.tasks[5];
    const trial = {
      provider, client, connect: async () => ({ frames: peer }), evidence: {}, failures: row.failures,
      completed: 0, turn: Trial.prototype.turn,
      journal: () => [...log, { message: { content: "Both clients recovered." } }],
    };
    await tasks[5](trial as unknown as Trial);
    expect(trial.evidence).toMatchObject({ invalid_json: true, recovered: true });
    const { journal_sha256, archive_sha256 } = row.evidence;
    row.evidence = { journal_sha256, archive_sha256, ...trial.evidence };
    row.completed_turns = trial.completed;
    row.posts = provider.posts.length;
    row.passed = taskPassed(row);
    verifier.passed = verifier.tasks.filter((t: Data) => t.passed).length;
    return seal(verifier);
  } finally { await provider.server.stop(true); }
}

test("Task 6 requires a typed local error and one inventory RPC during the first turn", async () => {
  for (const options of [{ lists: [] }, { lists: [2] }, { lists: [1, 1] }, { isError: false }, { isError: 1 },
    { text: "Tool mcp.list_tools not found" }, { text: remote }, { text: local + " " + remote },
    { saved: remote }, { model: remote }, { lateNotification: true }]) {
    const row = (await exerciseInventory(options)).tasks[5];
    expect(row.failures.length).toBeGreaterThan(0);
    expect(row.passed).toBe(false);
  }
});

test("Task 6 detects unsequenced remote text on either subscriber alone", async () => {
  for (const statusOn of ["client", "peer"] as const) {
    const row = (await exerciseInventory({ statusOn })).tasks[5];
    expect(row.evidence.clients[0]).toBe(row.evidence.clients[1]);
    expect(row.evidence.mcp_remote_text).toBe(true);
    expect(row.passed).toBe(false);
  }
});

for (const [name, options, expected] of [
  ["accepts one clean inventory failure", {}, { lists: 1, leaked: false, pass: true }],
  ["rejects matching tool scrollback", { event: { type: "tool", text: remote } }, { lists: 1, leaked: true, pass: false }],
  ["rejects matching toolOutput previews", { event: { type: "toolOutput", handle: "job-1", text: remote } },
    { lists: 1, leaked: true, pass: false }],
  ["rejects a second tools/list on turn two", { lists: [1, 2] }, { lists: 2, leaked: false, pass: false }],
] as const) {
  test("Task 6 " + name, async () => {
    const { lists, leaked, pass } = expected;
    const builder = receipt("builder"), verifier = await exerciseInventory(options);
    const row = verifier.tasks[5];
    expect(row.evidence.clients[0]).toBe(row.evidence.clients[1]);
    const files = [builder, verifier].map(r => {
      const path = join(repo, r.role + ".json");
      writeFileSync(path, JSON.stringify(r));
      return path;
    });
    const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files]);
    expect({
      task: row.passed, clean: row.failures.length === 0, pair: verifyDogfoodPair(builder, verifier).dogfood_passed,
      cli: JSON.parse(run.stdout.toString()).dogfood_passed, exit: run.exitCode,
    }).toEqual({ task: pass, clean: pass, pair: pass, cli: pass, exit: pass ? 0 : 1 });
    expect(row).toMatchObject({ completed_turns: 4, posts: 8,
      evidence: { inventory_requests: lists, mcp_errors: lists, mcp_rpc_error: true, mcp_remote_text: leaked } });
  });
}

const mutations: Record<string, (b: Data, a: Data) => void> = {
  role: b => b.role = "builder",
  "same run": (b, a) => b.run_id = a.run_id,
  "missing archive": b => delete b.tasks[2].evidence.archive_sha256,
  "reused archive": (b, a) => b.tasks[2].evidence.archive_sha256 = a.tasks[2].evidence.archive_sha256,
  "same journal": (b, a) => b.tasks[0].evidence.journal_sha256 = a.tasks[0].evidence.journal_sha256,
  "same directory": (b, a) => b.scratch = a.scratch,
  "same timestamp": (b, a) => b.started_at = a.started_at,
  "invalid date": b => b.finished_at = "yesterday",
  candidate: b => b.candidate_sha = "2".repeat(40),
  binary: b => b.binary_sha256 = other,
  "invalid digest": b => b.binary_sha256 = "invalid",
  bridge: b => b.cells_sha256 = other,
  harness: b => b.harness_sha256 = other,
  "wrong count": b => b.passed = 5,
  "missing task": b => b.tasks.pop(),
  "repeated task": b => b.tasks[5] = b.tasks[4],
  "failed task": b => b.tasks[0].passed = false,
  "unreported failure": b => b.tasks[1].failures.push("bad edit"),
  "missing metric": b => delete b.tasks[0].daemon_panics,
  panic: b => b.tasks[0].daemon_panics++,
  "leaked child": b => b.tasks[2].leaked_pids.push(33),
  "held pipe": b => b.tasks[3].pipe_ms.push(101),
  "no pipe samples": b => b.tasks[1].pipe_ms = [],
  "duplicate POST": b => b.tasks[2].duplicate_posts++,
  "no diagnosis": b => delete b.tasks[0].evidence.diagnosis,
  "green without red": b => b.tasks[1].evidence.red = false,
  "different worker": b => b.tasks[2].evidence.same_worker = false,
  "failed verify": b => b.tasks[2].evidence.verify_exit = 1,
  "99 turns": b => Object.assign(b.tasks[3].evidence, { turns: 99 }),
  "150000 bytes": b => b.tasks[3].evidence.transcript_bytes = 150000,
  "string bytes": b => b.tasks[3].evidence.transcript_bytes = "999999",
  "repeated frame": b => b.tasks[3].evidence.frames.middle = digest,
  "automatic compaction": b => b.tasks[3].evidence.manual_compact = false,
  "lost summary": b => b.tasks[3].evidence.summary_reused = false,
  "surviving grandchild": b => b.tasks[4].evidence.surviving_pids.push(22),
  "no replacement": b => b.tasks[4].evidence.replacement = 8,
  "divergent clients": b => b.tasks[5].evidence.clients[1] = other,
  "one client": b => b.tasks[5].evidence.clients.pop(),
  "unwired MCP": b => b.tasks[5].evidence.mcp_errors = 0,
  "multiple MCP errors": b => b.tasks[5].evidence.mcp_errors = 2,
  "no inventory request": b => b.tasks[5].evidence.inventory_requests = 0,
  "missing typed RPC error": b => b.tasks[5].evidence.mcp_rpc_error = false,
  "remote error exposed": b => b.tasks[5].evidence.mcp_remote_text = true,
  "unverified remote text": b => delete b.tasks[5].evidence.mcp_remote_text,
  "missing INVALID_JSON": b => delete b.tasks[5].evidence.invalid_json,
  "open defect": b => b.open_defects = 1,
  "hidden open defect": b => b.defects.push({ id: "broken", status: "open" }),
  "no regression": b => b.defects.push({ id: "broken", status: "closed" }),
  "omitted known defect": b => b.defects.pop(),
  "uncommitted regression": b => b.defects[0].regression.commit = "3".repeat(40),
  "missing regression file": b => b.defects[0].regression.path = "missing.test.ts",
  "missing regression case": b => b.defects[1].regression.test = "nonexistent",
  "reused regression evidence": b => b.defects[0].regression.red_sha256 = other,
};

for (const [name, change] of Object.entries(mutations)) {
  test("reject even after recomputing the digest: " + name, () => {
    const a = receipt("builder"), b = receipt("verifier");
    change(b, a);
    if (name.includes("defect") || name.includes("regression")) a.defects = b.defects;
    expect(verifyDogfoodPair(seal(a), seal(b)).dogfood_passed).toBe(false);
  });
}

test("CLI prints one fail-closed JSON verdict and exits 1 for missing, corrupt or mismatched receipts", () => {
  const root = mkdtempSync(join(tmpdir(), "dogfood-test-"));
  try {
    const a = join(root, "a"), b = join(root, "b");
    writeFileSync(a, JSON.stringify(receipt("builder")));
    const invoke = (code: number, ...files: string[]) => {
      const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files]);
      expect(run.exitCode).toBe(code);
      expect(JSON.parse(run.stdout.toString()).dogfood_passed).toBe(code === 0);
    };
    invoke(1, a);
    invoke(1, a, b);
    writeFileSync(b, "{");
    invoke(1, a, b);
    writeFileSync(b, JSON.stringify(receipt("verifier")));
    invoke(0, a, b);
    invoke(1, a, a);
    invoke(1, a, b, b);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
