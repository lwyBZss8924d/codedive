import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveEvidence, seatDigest } from "./dogfood";
import { Provider, Trial } from "./runtime";
import { added, bug, fix, marker, output, regression, source, summary, tests } from "./fixtures";
import { tasks } from "./tasks";
import { knownDefects, seal, sha256, taskPassed } from "./verify-receipt";

// Exercise the real ancestry and file checks in an isolated repository, including in source archives.
const repo = mkdtempSync(join(tmpdir(), "dogfood-git-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const dir = join(repo, "bench/dogfood");
mkdirSync(dir, { recursive: true });
for (const name of ["dogfood.ts", "fixtures.ts", "verify-receipt.ts"])
  copyFileSync(join(import.meta.dir, name), join(dir, name));
const { verifyDogfoodPair: verifyPair }: typeof import("./verify-receipt") = await import(join(dir, "verify-receipt.ts"));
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


const binary = join(repo, "fixture.bin");
writeFileSync(binary, "fixture");
const pins = { candidate_sha: candidate, binary_sha256: digest,
  builder: join(repo, "builder"), verifier: join(repo, "verifier") };
for (const root of [pins.builder, pins.verifier]) mkdirSync(root);
const flags = ["--candidate-sha", candidate, "--codedive-bin", binary,
  "--builder-evidence", pins.builder, "--verifier-evidence", pins.verifier];
const verifyDogfoodPair = (a: unknown, b: unknown) => verifyPair(a, b, pins);

// Private test repository only. Every positive case passes the same archive checks as the CLI.
function archive(r: Data, row: Data, inventory?: Data[]) {
  const e = row.evidence, id = r.role, root = r.scratch + "/" + row.id;
  const room = { activeSessionId: id, pid: 8, socket: root + "/state/chat.sock" };
  const command = (args: string[], stdout = "") => ({ args, output: { code: 0, drained: true, stdout, stderr: "" } });
  const roster = (pid: number) => command(["list", "--json"], JSON.stringify({ pid: 7, sessions: [{ ...room, pid }] }));
  const commands = [command(["serve"], JSON.stringify({ ready: true, pid: 7 })), command(["open", "--json"], JSON.stringify(room))];
  const displays: Data[] = [], rows: Data[] = [{ type: "session", id, version: 3, cwd: root + "/repo" }];
  const display = (input: string[], frames: string[]) =>
    displays.push({ args: ["attach", id, "--sync"], input: [...input, "\x04"], frames, exit: 0 });
  const client = (pid: number): Data => ({ sent: [], frames: [{ type: "snapshot", id, pid }] });
  const main = client(8), clients = [main];
  const requests: Data[] = [];
  const post = (...messages: Data[]) =>
    requests.push({ path: "/v1/chat/completions", body: JSON.stringify({ messages }) });
  const append = (entry: Data) => rows.push({ id: String(rows.length), parentId: rows.length === 1 ? null : rows.at(-1)!.id, ...entry });
  const message = (role: string, content: any, fields = {}) => append({ type: "message", message: { role, content, ...fields } });
  const prompt = (text: string, c = main) => {
    c.sent.push({ type: "prompt", text });
    message("user", text);
    post({ role: "user", content: text });
  };
  const answer = (content: string) => message("assistant", content, { stopReason: "stop" });
  const done = (turn: number) => ({ type: "done", turn, saved: true, error: null, truncated: false });
  const result = (tool: Data) => {
    const { name, text, id, isError } = tool;
    message("assistant", [{ type: "toolCall", id, name }], { stopReason: "toolUse" });
    message("toolResult", [{ type: "text", text }], { toolCallId: id, toolName: name, isError });
    post({ role: "tool", content: text, tool_call_id: id });
  };
  if (row.id <= 2) {
    const shell = (exit_code: number, output: string) => JSON.stringify({ exit_code, running: false, output });
    const turns = row.id === 1 ? [
      ["Reproduce the failing invoice test.", "The test failed.", shell(1, 'FAIL: test_three\ntest_invoice.py", line 6\nAssertionError: 7 != 12')],
      ["Inspect both sources and locate the cause.", e.diagnosis, bug + "\ntotal(4, 3)"],
    ] : [
      ["Add an empty-order regression and run it before the fix.", "Empty orders also fail.", regression,
        shell(1, "FAIL: test_empty\nAssertionError: 4 != 0")],
      ["Fix the calculation and rerun the whole suite.", "Both tests pass.", fix,
        shell(0, "test_empty ... ok\ntest_three ... ok\nRan 2 tests\nOK")],
    ];
    turns.forEach(([question, reply, ...outputs], i) => {
      prompt(question);
      for (const text of outputs) {
        const tool = { type: "toolResult", turn: i + 1, id: "tool-" + requests.length, text,
          isError: false, name: text.startsWith("{") ? "bash" : "python_repl" };
        main.frames.push(tool);
        result(tool);
      }
      answer(reply);
      main.frames.push(done(i + 1));
    });
  }
  if (row.id === 3) {
    const content = "half written and finished";
    prompt("Identify this run.");
    answer("Reconnect trial");
    message("user", "Stream a result.");
    post({ role: "user", content: "Stream a result." });
    answer(content);
    main.frames.push(done(1), done(2));
    commands.push(roster(8), command(["resume", "--state-dir", root + "/state", "--task", id, "--verify"],
      JSON.stringify({ result: content, sha256: sha256(content) }) + "\n"));
    display(["Stream a result.\r"], ["half written"]);
    display([], ["half written", content]);
  }
  if (row.id === 4) {
    const tail = marker(100) + " 0 below", middle = marker(50), top = marker(1) + " 0 above";
    display(["\x1b[5~", "\x1b[5~", "\x1b[6~", "/compact\r"], [tail, middle, top, tail]);
    e.frames = { tail: sha256(tail), middle: sha256(middle), top: sha256(top), return: sha256(tail) };
    e.transcript_bytes = 0;
    for (let i = 1; i <= 100; i++) {
      prompt("Request " + i);
      answer(output(i));
      e.transcript_bytes += Buffer.byteLength(output(i));
      main.frames.push(done(i));
    }
    post({ role: "user", content: marker(1) });
    post({ role: "user", content: "beginning of one turn" });
    append({ type: "compaction", summary });
    main.frames.push({ type: "compacted", turn: 101, manual: true }, done(102));
    prompt("What was archived?");
    requests.pop();
    post({ role: "user", content: summary }, { role: "assistant", content: marker(100) },
      { role: "user", content: "What was archived?" });
    answer("The early requests.");
  }
  if (row.id === 5) {
    const replacement = client(24);
    clients.push(replacement);
    prompt("Prepare an interruptible job.");
    answer("Ready.");
    prompt("Start the long job.");
    main.sent.push({ type: "cancel", turn: 2 });
    main.frames.push(done(1), { type: "accepted", turn: 2 }, { type: "cancelling", turn: 2 },
      { ...done(2), error: "cancelled" }, { type: "delta", turn: 3, text: "uncommitted worker output" });
    message("assistant", [], { stopReason: "aborted", errorMessage: "cancelled" });
    prompt("Begin an interruptible response.");
    message("assistant", "[interrupted]", { stopReason: "error" });
    commands.push(roster(24));
    prompt("Confirm recovery.", replacement);
    replacement.frames.push(done(1));
    answer("Recovered once.");
  }
  if (row.id === 6) {
    const events = inventory ?? ["mcp.list_tools", "bash", "bash", "echo"].flatMap((name, i) => [
      { type: "toolResult", turn: i + 1, seq: 2 * i + 1, name, id: "tool-" + (2 * i + 1), isError: i !== 3,
        text: i === 0 ? local : i === 3 ? '{"text":"healthy"}' : JSON.stringify({ error: "invalid tool arguments",
          raw: i === 1 ? '{"command":' : JSON.stringify({ INVALID_JSON: '{"command":' }) }) },
      { ...done(i + 1), seq: 2 * i + 2 },
    ]);
    const hash = sha256(JSON.stringify(events));
    e.clients = [hash, hash];
    clients.push(client(8));
    for (const c of clients) c.frames.push(...events);
    events.filter(t => t.type === "toolResult").forEach((tool, i) => {
      prompt(["List tools on the failing fixture server.", "Try the malformed tool call.",
        "Retry with the invalid argument envelope.", "Recover using echo."][i]);
      result(tool);
      answer(["The inventory failed.", "Invalid arguments.", "Refused.", "Both clients recovered."][i]);
    });
    requests.splice(1, 0, ...["initialize", "notifications/initialized", "tools/list"]
      .map((method, i) => ({ path: "/mcp", body: JSON.stringify({ jsonrpc: "2.0", method,
        id: [1, undefined, 2][i], params: i === 0 ? { protocolVersion: "2025-06-18" } : {} }) })));
  }
  commands.push(roster(row.id === 5 ? 24 : 8), command(["shutdown", "--force"]));
  row.pipe_ms = commands.map((_, i) => i === 0 ? 100 : 0);
  const files = { "invoice.py": row.id === 2 ? source.replace(bug, fix) : source,
    "test_invoice.py": row.id === 2 ? tests + added : tests };
  saveArchive(r, row, { clients, commands, requests, displays, files }, rows);
}

function saveArchive(r: Data, row: Data, archive: Data, rows: Data[]) {
  const e = row.evidence;
  const journal = Buffer.from(rows.map(s => JSON.stringify(s)).join("\n") + "\n");
  e.journal_sha256 = sha256(journal);
  if (row.id === 3) e.before_sha256 = e.journal_sha256;
  const { passed, ...observations } = row;
  delete e.archive_sha256;
  const bytes = JSON.stringify({ ...archive, run_id: r.run_id, task: row.id, observations, journal_base64: journal.toString("base64") });
  writeFileSync(join(r.role === "builder" ? pins.builder : pins.verifier, "task-" + row.id + ".json"), bytes);
  e.archive_sha256 = sha256(bytes);
}

function receipt(role: "builder" | "verifier") {
  const date = role === "builder" ? "2000-01-01" : "2000-01-02";
  const evidence = [
    { diagnosis: "invoice.py:2 adds price and count instead of multiplying. test_invoice.py:6 expected 12, got 7.",
      failing_test: "test_three" },
    { regression: "test_empty", tests_passed: 2, red: true, green: true },
    { detached: true, same_worker: true, journal_intact: true, verified: true, verify_exit: 0,
      active_id_sha256: sha256(role), before_sha256: sha256(role + 2), verify_sha256: sha256("half written and finished") },
    { cols: 120, rows: 36, turns: 100, transcript_bytes: 150001,
      frames: { top: digest, middle: other, tail: third, return: third },
      manual_compact: true, summary_reused: true, summary_posts: 2 },
    { tree: [20, 21, 22], surviving_pids: [], killed_worker: 8, replacement: 24, recovered: true },
    { clients: [digest, digest], invalid_json: true, inventory_requests: 1, mcp_errors: 1,
      mcp_rpc_error: true, mcp_code: -32603, mcp_remote_text: false, recovered: true },
  ];
  const body = {
    schema: "dogfood.v2", run_id: crypto.randomUUID(), role, platform: "linux-x64",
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
      evidence: { ...e, candidate_sha: candidate, binary_sha256: digest }, passed: true, failures: [], daemon_panics: 0,
      leaked_pids: [], duplicate_posts: 0, pipe_ms: [0, 1, 100], max_pipe_ms: 100,
    })),
  };
  for (const row of body.tasks) archive(body, row);
  return seal(body);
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
  expect(verifyPair(a, b).dogfood_passed).toBe(false);
  expect(verifyPair(a, b, { ...pins, candidate_sha: "1".repeat(40) }).dogfood_passed).toBe(false);
  expect(verifyPair(a, b, { ...pins, binary_sha256: other }).dogfood_passed).toBe(false);
  for (const pair of [[a], [a, a], [b, a], [null, b], [a, {}], [undefined, b]])
    expect(verifyDogfoodPair(pair[0], pair[1]).dogfood_passed).toBe(false);
  b.tasks[0].pipe_ms[0] = 1;
  expect(verifyDogfoodPair(a, b).dogfood_passed).toBe(false);
});

test("reject missing or substituted archives, including a resealed wrong live ID", () => {
  const a = receipt("builder"), b = receipt("verifier");
  const file = join(pins.verifier, "task-3.json");
  const original = readFileSync(file);
  rmSync(file);
  expect(verifyDogfoodPair(a, b).dogfood_passed).toBe(false);
  copyFileSync(join(pins.builder, "task-3.json"), file);
  expect(verifyDogfoodPair(a, b).dogfood_passed).toBe(false);
  const changed = JSON.parse(original.toString());
  changed.commands[3].args[4] = "init03-smoke";
  const bytes = JSON.stringify(changed);
  writeFileSync(file, bytes);
  b.tasks[2].evidence.archive_sha256 = sha256(bytes);
  expect(verifyDogfoodPair(a, seal(b)).dogfood_passed).toBe(false);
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
  const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files, ...flags]);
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
const remote = "fixture inventory unavailable";
const local = JSON.stringify({ error: "MCP RPC error", raw: '{"server":"fixture"}' });

async function exerciseInventory({ text = local, isError = true, saved = text, model = text,
  lists = [1], event, statusOn, lateNotification }: {
  text?: string; isError?: unknown; saved?: string; model?: string; lists?: readonly number[];
  event?: Data; statusOn?: "client" | "peer"; lateNotification?: boolean;
}) {
  const provider = new Provider();
  try {
    const bad = '{"command":';
    const invalid = (raw: string) => ({ isError: true, text: JSON.stringify({ error: "invalid tool arguments", raw }) });
    const replies = [{ text, isError }, invalid(bad), invalid(JSON.stringify({ INVALID_JSON: bad })), { text: JSON.stringify({text:"healthy"}), isError: false }];
    const log = replies.map(tool => ({ message: { role: "toolResult", ...tool } }));
    Object.assign(log[0].message, { isError: true, toolName: "mcp.list_tools", toolCallId: "tool-1", content: saved });
    const frames: Data[] = [], peer: Data[] = [];
    if (statusOn) (statusOn === "client" ? frames : peer).push({ type: "status", detail: { error: remote } });
    const emit = (row: Data) => { frames.push(row); peer.push({ ...row }); };
    const rpc = (method: string, id?: number) => provider.server.fetch(new Request(new URL("/mcp", provider.server.url), {
      method: "POST", headers: { "x-inventory": provider.inventoryMarker }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: method === "initialize" ? { protocolVersion: "2025-06-18" } : {} }),
    }));
    let seq = 0;
    const client = { frames, send() {}, async until() {
      const turn = trial.completed + 1;
      for (const at of lists) {
        if (at !== turn) continue;
        if (!provider.inventoryRequests) {
          await rpc("initialize", 1);
          await rpc("notifications/initialized");
        }
        const response = await rpc("tools/list", turn + 1);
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
    row.evidence = { candidate_sha: candidate, binary_sha256: digest, journal_sha256, archive_sha256, ...trial.evidence };
    row.completed_turns = trial.completed;
    row.posts = provider.posts.length;
    archive(verifier, row, frames.filter(r => r.seq !== undefined));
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
    const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files, ...flags]);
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
  "mixed task build": b => b.tasks[4].evidence.binary_sha256 = other,
  "mixed task revision": b => b.tasks[2].evidence.candidate_sha = "1".repeat(40),
  "synthetic result": b => b.synthetic = true,
  "skipped task": b => b.tasks[2].skipped = true,
  "waived task": b => b.tasks[5].evidence.waived = true,
  "waived defect": b => b.defects[1].waiver = "manual",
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
  "wrong live answer": b => b.tasks[2].evidence.verify_sha256 = other,
  "journal changed": b => b.tasks[2].evidence.before_sha256 = other,
  "different RPC code": b => b.tasks[5].evidence.mcp_code = -32602,
  "failed verify": b => b.tasks[2].evidence.verify_exit = 1,
  "99 turns": b => Object.assign(b.tasks[3].evidence, { turns: 99 }),
  "150000 bytes": b => b.tasks[3].evidence.transcript_bytes = 150000,
  "string bytes": b => b.tasks[3].evidence.transcript_bytes = "999999",
  "repeated frame": b => b.tasks[3].evidence.frames.middle = b.tasks[3].evidence.frames.top,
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
      const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files, ...flags]);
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

test("managed-session-verify requires the exact live answer and digest", async () => {
  const id = crypto.randomUUID(), answer = "half written and finished";
  const run = async (stdout: string, code = 0) => {
    const trial = {
      room: { pid: 41, activeSessionId: id, socket: "test" }, completed: 0,
      home: "/trial/state", evidence: { journal_sha256: digest },
      provider: { posts: [{}, {}], hold: () => () => {} },
      client: { frames: [], until: async () => ({ saved: true }) },
      turn: async () => {}, attach: async () => ({ send() {}, see: async () => {}, detach: async () => {} }),
      roster: async () => trial.room,
      journal: () => ["Identify this run.", "Reconnect trial", "Stream a result.", answer]
        .map(content => ({ type: "message", message: { content } })),
      cli: async (args: string[]) => {
        expect(args).toEqual(["resume", "--state-dir", trial.home, "--task", id, "--verify"]);
        return { code, stdout, stderr: "" };
      },
    };
    await tasks[2](trial as unknown as Trial);
    return trial.evidence;
  };
  const ok = JSON.stringify({ result: answer, sha256: sha256(answer) });
  for (const text of [answer, JSON.stringify({ result: answer, sha256: other }), ok + "junk",
    JSON.stringify({ result: "wrong " + answer, sha256: sha256("wrong " + answer) })])
    await expect(run(text)).rejects.toThrow();
  await expect(run(ok, 1)).rejects.toThrow();
  expect(await run(ok + "\n")).toMatchObject({ verified: true, active_id_sha256: sha256(id), verify_sha256: sha256(answer) });
});

test("managed-mcp-inventory rejects unrelated errors containing the expected diagnostic", async () => {
  for (const text of ["unrelated MCP RPC error", JSON.stringify({ error: "not MCP RPC error", raw: "{}" })]) {
    const row = (await exerciseInventory({ text })).tasks[5];
    expect(row.passed).toBe(false);
  }
});

// Reseal every dependent digest so integrity checks cannot mask a semantic false pass.
type Mutation = (a: Data, rows: Data[]) => void;
function shellOutput(index: number, exit_code: number, output: string): Mutation {
  return (a, rows) => {
    const text = JSON.stringify({ running: false, exit_code, output });
    a.clients[0].frames.filter((f: Data) => f.type === "toolResult")[index].text = text;
    rows.filter(r => r.message?.role === "toolResult")[index].message.content[0].text = text;
    const post = a.requests.filter((q: Data) => JSON.parse(q.body).messages.at(-1).role === "tool")[index];
    const body = JSON.parse(post.body);
    body.messages.at(-1).content = text;
    post.body = JSON.stringify(body);
  };
}
const controls: [number, string, Mutation][] = [
  [1, "consistent but green baseline", shellOutput(0, 0, "OK")],
  [2, "consistent but failed regression", shellOutput(3, 1, "FAIL: test_empty")],
  [2, "consistent but missing test", shellOutput(3, 0, "test_three ... ok\nRan 1 test\nOK")],
  [1, "green baseline", a => a.clients[0].frames[1].text = '{"exit_code":0,"running":false,"output":"OK"}'],
  [1, "wrong failing line", a => a.clients[0].frames[1].text = a.clients[0].frames[1].text.replace("line 6", "line 9")],
  [1, "missing inspection", a => a.clients[0].frames[3].text = ""],
  [1, "wrong source", a => a.files["invoice.py"] += "# changed"],
  [2, "failed final shell", a => Object.assign(a.clients[0].frames.at(-2),
    { isError: true, text: '{"exit_code":1,"running":false,"output":"FAIL: test_empty"}' })],
  [2, "no red output", a => a.clients[0].frames[2].text = '{"exit_code":1,"running":false,"output":""}'],
  [2, "missing assertion", a => a.files["test_invoice.py"] = "test_empty"],
  [3, "different roster worker", a => a.commands[2].output.stdout = JSON.stringify({
    sessions: [{ activeSessionId: "other", pid: 32, socket: "elsewhere" }] })],
  [3, "changed socket", a => a.commands[2].output.stdout = a.commands[2].output.stdout.replace("chat.sock", "new.sock")],
  [3, "no PTY input", a => a.displays.forEach((d: Data) => d.input = [])],
  [3, "no detach", a => a.displays[0].input.pop()],
  [3, "finished only", a => a.displays.forEach((d: Data) => d.frames = ["half written and finished"])],
  [3, "reversed partial replay", a => a.displays[1].frames.reverse()],
  [3, "user as final author", (_, rows) => rows.at(-1)!.message.role = "user"],
  [3, "failed final answer", (_, rows) => rows.at(-1)!.message.stopReason = "error"],
  [4, "no input", a => a.displays[0].input = []],
  [4, "no manual compact", a => a.displays[0].input.splice(-2, 1)],
  [4, "reordered screens", a => a.displays[0].frames.reverse()],
  [4, "automatic checkpoint", a => a.clients[0].frames.at(-2).manual = false],
  [4, "summary never reused", a => a.requests.at(-1).body = '{"messages":[]}'],
  [4, "empty checkpoint", (_, rows) => rows.find(r => r.type === "compaction")!.summary = ""],
  [5, "no cancellation", a => a.clients[0].sent.splice(2, 1)],
  [5, "cancel wrong turn", a => a.clients[0].sent[2].turn = 1],
  [5, "missing crash", a => a.clients[0].frames.pop()],
  [5, "failed recovery", (_, rows) => rows.at(-1)!.message.stopReason = "error"],
  [6, "malformed list", a => a.requests[3].body = '{"jsonrpc":"1.0","method":"tools/list","id":null}'],
  [6, "notification with ID", a => a.requests[2].body = '{"jsonrpc":"2.0","method":"notifications/initialized","id":1}'],
  [6, "user instead of tool", a => a.requests[4].body = a.requests[4].body.replace('"role":"tool"', '"role":"user"')],
  [6, "unsaved recovery", (_, rows) => rows.at(-1)!.message.content = "Recovery failed."],
  [6, "both clients skipped", a => a.clients.forEach((c: Data) => c.skipped = true)],
  [6, "nested waiver", a => a.clients[1].frames[0].detail = [{ audit: { waiver: "manual" } }]],
  [6, "synthetic request", a => a.requests[0].flags = { synthetic: true }],
  [6, "journal exclusion", (_, rows) => rows.at(-1)!.metadata = { waived: true }],
];
for (const [task, label, mutate] of controls) {
  test("resealed D" + task + " refuses " + label, () => {
    const a = receipt("builder"), b = receipt("verifier");
    const archive = JSON.parse(readFileSync(join(pins.verifier, "task-" + task + ".json"), "utf8"));
    const rows = Buffer.from(archive.journal_base64, "base64").toString().trim().split("\n").map(s => JSON.parse(s));
    mutate(archive, rows);
    saveArchive(b, b.tasks[task - 1], archive, rows);
    const files = [a, seal(b)].map(r => {
      const file = join(repo, r.role + ".json");
      writeFileSync(file, JSON.stringify(r));
      return file;
    });
    const run = Bun.spawnSync([process.execPath, join(dir, "dogfood.ts"), "--verify-pair", ...files, ...flags]);
    expect(JSON.parse(run.stdout.toString())).toMatchObject({ dogfood_passed: false, reason: "invalid verifier archive for D" + task });
    expect(run.exitCode).toBe(1);
  });
}

test("resealed matching regression ledgers cannot waive a failure", () => {
  const a = receipt("builder"), b = receipt("verifier");
  for (const r of [a, b]) Object.assign(r.defects[0].regression, { waiver: "manual", synthetic: true });
  expect(verifyDogfoodPair(seal(a), seal(b)).dogfood_passed).toBe(false);
});
