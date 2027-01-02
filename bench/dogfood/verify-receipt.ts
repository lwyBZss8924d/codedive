import { added, bug, fix, marker, output, regression, source, summary, tests } from "./fixtures";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

export function sha256(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

type RecordData = Record<string, any>;

const BARRED_FOUNDER_VERIFIER_SEAT_SHA256 = new Set([
  "2c89d7254ee813c683e834e05f40780b3d5671a4653d20bb3591b21b46d3be39",
  "0f04b5ac3fc9507fde289089370b16ea3a0216746fbd9263f69b55ca28390c7b",
  "9c32473f2ae3c12b4cf0aefd5e27c58c55163e033c6ea957aa51d2fc3c721a69",
]);

// A later clean run cannot silently drop an already observed defect.
export const knownDefects = [
  { id: "managed-session-verify", task: 3 },
  { id: "managed-mcp-inventory", task: 6 },
];
const hex = (s: unknown, n = 64) => typeof s === "string" &&
  s.length === n && /^[a-f0-9]+$/.test(s) && !/^0+$/.test(s);
const pid = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 1;
const empty = (v: unknown) => Array.isArray(v) && v.length === 0;
// Only traverse structured evidence. File contents, terminal text and tool output are opaque.
function excluded(v: unknown): boolean {
  return v !== null && typeof v === "object" && Object.entries(v).some(([key, child]) =>
    ["skipped", "waived", "waiver", "synthetic"].includes(key) || excluded(child));
}

export function inventoryRequest(body: RecordData, index: number) {
  const methods = ["initialize", "notifications/initialized", "tools/list"];
  return index < methods.length && body.jsonrpc === "2.0" && body.method === methods[index] &&
    (index === 1 ? body.id === undefined : Number.isSafeInteger(body.id)) &&
    !("result" in body || "error" in body) && !excluded(body) &&
    (index === 0 ? typeof body.params?.protocolVersion === "string" && body.params.protocolVersion.length > 0 :
      body.params === undefined || isDeepStrictEqual(body.params, {}));
}
const validSeat = (s: unknown) => hex(s) && s !== sha256("");

export function seal(body: RecordData): RecordData {
  const { receipt_sha256, ...data } = body;
  return { ...data, receipt_sha256: sha256(JSON.stringify(data)) };
}

export function verifiedAnswer(output: RecordData) {
  const result = "half written and finished";
  return output.code === 0 && output.stderr === "" &&
    output.stdout === JSON.stringify({ result, sha256: sha256(result) }) + "\n";
}

export function inventoryReply(tool: RecordData) {
  try {
    const body = JSON.parse(tool.text);
    return tool.name === "mcp.list_tools" && tool.isError === true &&
      body.error === "MCP RPC error" && body.raw === '{"server":"fixture"}';
  } catch { return false; }
}

export function inventoryPassed(e: RecordData) {
  return e.inventory_requests === 1 && e.mcp_errors === 1 && e.mcp_code === -32603 &&
    e.mcp_rpc_error === true && e.mcp_remote_text === false;
}

export function taskPassed(row: RecordData) {
  const { id, evidence: e, completed_turns: turns, posts, pipe_ms: pipes } = row;
  if (!e || excluded(row) || !empty(row.failures) || !empty(row.leaked_pids) || row.daemon_panics !== 0 ||
      row.duplicate_posts !== 0 || !Array.isArray(pipes) || pipes.length < 3 ||
      !pipes.every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 100) ||
      row.max_pipe_ms !== Math.max(...pipes) || !Number.isSafeInteger(turns) || turns < 2 ||
      !hex(e?.candidate_sha, 40) || !hex(e.binary_sha256) || !hex(e.journal_sha256) || !hex(e.archive_sha256)) return false;
  switch (id) {
    case 1:
      return posts === 4 && turns === 2 && e.failing_test === "test_three" &&
        e.diagnosis === "invoice.py:2 adds price and count instead of multiplying. test_invoice.py:6 expected 12, got 7.";
    case 2:
      return posts === 6 && turns === 2 && e.red === true && e.green === true &&
        e.regression === "test_empty" && e.tests_passed === 2;
    case 3:
      return posts === 2 && turns === 2 && e.detached === true && e.same_worker === true &&
        e.journal_intact === true && e.verify_exit === 0 && e.verified === true &&
        hex(e.active_id_sha256) && e.before_sha256 === e.journal_sha256 &&
        e.verify_sha256 === sha256("half written and finished");
    case 4: {
      const frames = ["top", "middle", "tail", "return"].map(key => e.frames?.[key]);
      return Number.isSafeInteger(e.turns) && e.turns >= 100 && turns === e.turns + 1 &&
        [1, 2].includes(e.summary_posts) && posts === turns + e.summary_posts &&
        Number.isSafeInteger(e.transcript_bytes) && e.transcript_bytes > 150000 &&
        e.cols === 120 && e.rows === 36 && frames.every(f => hex(f)) &&
        new Set(frames.slice(0, 3)).size === 3 && e.manual_compact === true && e.summary_reused === true;
    }
    case 5:
      return posts === 4 && turns === 2 && Array.isArray(e.tree) && e.tree.length === 3 &&
        e.tree.every(pid) && new Set(e.tree).size === 3 && empty(e.surviving_pids) && pid(e.killed_worker) &&
        pid(e.replacement) && e.killed_worker !== e.replacement && e.recovered === true;
    case 6:
      return posts === 8 && turns === 4 && inventoryPassed(e) && e.invalid_json === true &&
        Array.isArray(e.clients) && e.clients.length === 2 && hex(e.clients[0]) &&
        e.clients[0] === e.clients[1] && e.recovered === true;
    default: return false;
  }
}

function committed(defect: RecordData, candidate: string) {
  const { commit, path, test, red_sha256, green_sha256 } = defect.regression ?? {};
  if (excluded(defect) || defect.status !== "closed" || typeof defect.id !== "string" || !defect.id.trim() ||
      !hex(commit, 40) || !hex(candidate, 40) || typeof path !== "string" ||
      !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split("/").some(p => p === "." || p === "..") ||
      typeof test !== "string" || !test.trim() || test.length > 256 ||
      !hex(red_sha256) || !hex(green_sha256) || red_sha256 === green_sha256) return false;
  const git = (...args: string[]) => spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: resolve(import.meta.dir, "../.."), encoding: "utf8", timeout: 5000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  const changed = git("diff-tree", "--root", "--no-commit-id", "--name-only", "-r", commit, "--", path);
  if (changed.status !== 0 || changed.stdout.trim() !== path ||
      git("merge-base", "--is-ancestor", commit, candidate).status !== 0) return false;
  return [commit, candidate].every(rev => {
    const source = git("cat-file", "blob", rev + ":" + path);
    return source.status === 0 && source.stdout.includes(test);
  });
}

function validate(r: RecordData, role: string) {
  if (!r || excluded(r) || r.schema !== "dogfood.v2" || r.role !== role || r.receipt_sha256 !== seal(r).receipt_sha256 ||
      !hex(r.candidate_sha, 40) || !hex(r.binary_sha256) || !hex(r.cells_sha256) ||
      !hex(r.python_sha256) || !hex(r.harness_sha256) || r.platform !== "linux-x64" ||
      typeof r.run_id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(r.run_id) ||
      typeof r.evidence_dir !== "string" || !r.evidence_dir.startsWith("/") ||
      typeof r.scratch !== "string" || !/^\/tmp\/dogfood-[A-Za-z0-9]+$/.test(r.scratch) ||
      typeof r.started_at !== "string" || new Date(r.started_at).toISOString() !== r.started_at ||
      typeof r.finished_at !== "string" || new Date(r.finished_at).toISOString() !== r.finished_at ||
      r.started_at >= r.finished_at || r.dogfood_passed !== false) return false;
  if (r.daemon_panics !== 0 || !empty(r.leaked_pids) || r.pipe_holds_over_100ms !== 0 ||
      r.duplicate_posts !== 0 || r.passed !== 6 || !Array.isArray(r.tasks) || r.tasks.length !== 6 ||
      !r.tasks.every((t: RecordData, i: number) => t.id === i + 1 && t.passed === true && taskPassed(t) &&
        t.evidence.candidate_sha === r.candidate_sha && t.evidence.binary_sha256 === r.binary_sha256))
    return false;
  return r.open_defects === 0 && Array.isArray(r.defects) &&
    new Set(r.defects.map((d: RecordData) => d.id)).size === r.defects.length &&
    knownDefects.every(({ id, task }) => r.defects.some((d: RecordData) => d.id === id && d.task === task));
}

type PairInputs = { candidate_sha: string; binary_sha256: string; builder: string; verifier: string };

export function verifyDogfoodPair(builder?: unknown, verifier?: unknown, inputs?: PairInputs) {
  const no = (reason: string) => ({ schema: "dogfood.pair.v2", dogfood_passed: false, reason });
  try {
    const a = builder as RecordData, b = verifier as RecordData;
    if (!a || !b) return no("both receipts required");
    if (!validSeat(a.seat_sha256)) return no("invalid builder seat_sha256");
    if (!validSeat(b.seat_sha256)) return no("invalid verifier seat_sha256");
    if (a.seat_sha256 === b.seat_sha256) return no("builder and verifier must use distinct seats");
    if (BARRED_FOUNDER_VERIFIER_SEAT_SHA256.has(b.seat_sha256)) return no("founder seat cannot verify");
    if (!validate(a, "builder")) return no("invalid or incomplete builder receipt");
    if (!validate(b, "verifier")) return no("invalid or incomplete verifier receipt");
    for (const key of ["candidate_sha", "binary_sha256", "cells_sha256", "python_sha256", "harness_sha256"])
      if (a[key] !== b[key]) return no("mismatched " + key);
    if (a.run_id === b.run_id || a.scratch === b.scratch ||
        new Set([a.started_at, a.finished_at, b.started_at, b.finished_at]).size !== 4)
      return no("reused run identity");
    const journals = [...a.tasks, ...b.tasks].map(t => t.evidence.journal_sha256);
    if (new Set(journals).size !== 12) return no("reused journal");
    if (new Set([...a.tasks, ...b.tasks].map(t => t.evidence.archive_sha256)).size !== 12)
      return no("reused archive");
    if (JSON.stringify(a.defects) !== JSON.stringify(b.defects)) return no("defect ledgers differ");
    if (!a.defects.every((d: RecordData) => committed(d, a.candidate_sha)))
      return no("open defect or unverified regression");
    if (!inputs || inputs.candidate_sha !== a.candidate_sha || inputs.binary_sha256 !== a.binary_sha256)
      return no("pinned candidate and executable required");
    for (const receipt of [a, b]) {
      const directory = receipt === a ? inputs.builder : inputs.verifier;
      for (const row of receipt.tasks) {
        try {
          if (archiveMatches(receipt, row, directory)) continue;
        } catch { /* Unreadable and malformed archives both fail closed. */ }
        return no("invalid " + receipt.role + " archive for D" + row.id);
      }
    }
    return { schema: "dogfood.pair.v2", dogfood_passed: true, passed: 12, candidate_sha: a.candidate_sha,
      binary_sha256: a.binary_sha256, receipts: [a.receipt_sha256, b.receipt_sha256] };
  } catch { return no("malformed receipt"); }
}

// The operator supplies the roots. Never open a path from a receipt.
function archiveMatches(r: RecordData, row: RecordData, directory: string) {
  const file = resolve(directory, "task-" + row.id + ".json");
  if (!directory || !lstatSync(file).isFile()) return false;
  const bytes = readFileSync(file);
  const { passed, evidence, ...rest } = row;
  const { archive_sha256, ...observed } = evidence;
  if (sha256(bytes) !== archive_sha256) return false;
  const a = JSON.parse(bytes.toString("utf8"));
  if (excluded(a) || a.run_id !== r.run_id || a.task !== row.id ||
      !isDeepStrictEqual(a.observations, { ...rest, evidence: observed })) return false;
  const journal = Buffer.from(a.journal_base64, "base64");
  if (sha256(journal) !== observed.journal_sha256 || journal.toString("base64") !== a.journal_base64) return false;
  const [header, ...rows] = journal.toString("utf8").trimEnd().split("\n").map(s => JSON.parse(s));
  const root = r.scratch + "/" + row.id;
  const id = header.id;
  if (excluded(header) || excluded(rows) || header.type !== "session" || header.version !== 3 || header.cwd !== root + "/repo" ||
      !id || id === "init03-smoke" || !rows.length) return false;
  let parent = null;
  for (const item of rows) {
    if (!item.id || item.parentId !== parent) return false;
    parent = item.id;
  }
  const { commands, clients, requests, displays } = a;
  const stdout = (c: RecordData) => {
    const value = JSON.parse(c.output.stdout);
    if (excluded(value)) throw Error("excluded command");
    return value;
  };
  const manager = stdout(commands[0]), room = stdout(commands[1]);
  if (commands[0].args[0] !== "serve" || manager.ready !== true || !pid(manager.pid) ||
      !isDeepStrictEqual(commands[1].args, ["open", "--json"]) || !isDeepStrictEqual(commands.at(-1).args, ["shutdown", "--force"]) ||
      commands.length !== row.pipe_ms.length || commands.some((c: RecordData) => c.output.code !== 0 || c.output.drained !== true) ||
      room.activeSessionId !== id || !pid(room.pid) || typeof room.socket !== "string" || !room.socket ||
      !Array.isArray(clients) || clients.length !== (row.id >= 5 ? 2 : 1) ||
      clients.some((c: RecordData) => !Array.isArray(c.sent) || !Array.isArray(c.frames) ||
        c.frames[0].type !== "snapshot" || c.frames[0].id !== id) || clients[0].frames[0].pid !== room.pid) return false;
  const roster = (c: RecordData, worker: number) => {
    if (!isDeepStrictEqual(c.args, ["list", "--json"])) return false;
    const list = stdout(c);
    const [live] = list.sessions;
    return list.pid === manager.pid && list.sessions.length === 1 && live.activeSessionId === id &&
      live.pid === worker && live.socket === room.socket;
  };
  if (!roster(commands.at(-2), row.id === 5 ? observed.replacement : room.pid)) return false;

  const frames: RecordData[] = clients[0].frames;
  const done = (c: RecordData) => c.frames.filter((f: RecordData) => f.type === "done" &&
    f.saved === true && !f.error && !f.truncated).length;
  const posts = requests.filter((q: RecordData) => q.path === "/v1/chat/completions");
  if (posts.length !== row.posts || requests.length !== row.posts + (row.id === 6 ? 3 : 0) ||
      new Set(posts.map((p: RecordData) => p.body)).size !== row.posts ||
      done(clients[0]) + (row.id === 5 ? done(clients[1]) : 0) !== row.completed_turns) return false;
  const bodies = posts.map((p: RecordData) => JSON.parse(p.body));
  if (bodies.some(({ tools, ...meta }: RecordData) => excluded(meta) || !Array.isArray(meta.messages))) return false;
  const last = (index: number) => bodies[index].messages.at(-1);
  const messages = rows.filter(r => r.type === "message").map(r => r.message);
  const text = (m: RecordData) => typeof m.content === "string" ? m.content :
    m.content.map((part: RecordData) => part.text).join("");
  const user = (m: RecordData, expected: string) => m.role === "user" && text(m) === expected;
  const answer = (m: RecordData, expected: string) => m.role === "assistant" && m.stopReason === "stop" &&
    !m.errorMessage && (typeof m.content === "string" || m.content.every((p: RecordData) => p.type === "text")) &&
    text(m) === expected;
  const attached = (d: RecordData) => d.exit === 0 && isDeepStrictEqual(d.args, ["attach", id, "--sync"]);
  if (row.id === 3) {
    const result = "half written and finished";
    const [first, next] = displays;
    const partial = (s: string) => s.split("\n").includes("half written") && !s.includes(result);
    const finished = (s: string) => s.split("\n").includes(result);
    const verify = commands[3];
    return commands.length === 6 && roster(commands[2], room.pid) && observed.active_id_sha256 === sha256(id) &&
      isDeepStrictEqual(verify.args, ["resume", "--state-dir", root + "/state", "--task", id, "--verify"]) &&
      verifiedAnswer(verify.output) && messages.length === 4 && user(messages[0], "Identify this run.") &&
      isDeepStrictEqual(clients[0].sent, [{ type: "prompt", text: "Identify this run." }]) &&
      user(last(0), "Identify this run.") && answer(messages[1], "Reconnect trial") &&
      user(messages[2], "Stream a result.") && user(last(1), "Stream a result.") && answer(messages[3], result) &&
      displays.length === 2 && displays.every(attached) &&
      isDeepStrictEqual(first.input, ["Stream a result.\r", "\x04"]) && isDeepStrictEqual(next.input, ["\x04"]) &&
      first.frames.some(partial) && !first.frames.some(finished) && next.frames.some(finished) &&
      next.frames.slice(0, next.frames.findIndex(finished)).some(partial);
  }
  if (row.id === 4) {
    const [display] = displays;
    const turns = observed.turns;
    const keys = display.input;
    if (turns !== 100 || displays.length !== 1 || !attached(display) ||
        !Array.isArray(keys) || !isDeepStrictEqual(keys.slice(-2), ["/compact\r", "\x04"]) ||
        !/^u{2,}d+$/.test(keys.slice(0, -2).map(k => k === "\x1b[5~" ? "u" : k === "\x1b[6~" ? "d" : "?").join("")) ||
        messages.length !== 2 * (turns + 1) || !user(messages.at(-2), "What was archived?") ||
        !answer(messages.at(-1), "The early requests.")) return false;
    let bytes = 0;
    for (let n = 1; n <= turns; n++) {
      const expected = output(n);
      if (!user(messages[2 * n - 2], "Request " + n) || !user(last(n - 1), "Request " + n) ||
          !answer(messages[2 * n - 1], expected)) return false;
      bytes += Buffer.byteLength(expected);
    }
    if (bytes !== observed.transcript_bytes) return false;
    let at = -1;
    for (const [label, page, edge] of [["tail", 100, /\b0 below\b/], ["middle", 50, /./],
      ["top", 1, /\b0 above\b/], ["return", 100, /\b0 below\b/]] as const) {
      at = display.frames.findIndex((s: string, i: number) => i > at && s.includes(marker(page)) &&
        edge.test(s) && sha256(s) === observed.frames[label]);
      if (at < 0) return false;
    }
    const compacted = frames.filter(f => f.type === "compacted");
    const checkpoint = rows.filter(r => r.type === "compaction");
    const summaries = bodies.slice(turns, -1);
    const context = JSON.stringify(bodies.at(-1).messages);
    return compacted.length === 1 && compacted[0].manual === true && compacted[0].turn === turns + 1 &&
      checkpoint.length === 1 && checkpoint[0].summary.includes(summary) && rows.at(-3) === checkpoint[0] &&
      summaries.length === observed.summary_posts && summaries.every((q: RecordData) => !q.tools?.length) &&
      JSON.stringify(summaries[0].messages).includes(marker(1)) &&
      (summaries.length === 1 || last(turns + 1).content.includes("beginning of one turn")) &&
      user(last(posts.length - 1), "What was archived?") && context.includes(summary) &&
      context.includes(marker(100)) && !context.includes(marker(1));
  }
  if (row.id === 5) {
    const [original, replacement] = clients;
    const prompt = (text: string) => ({ type: "prompt", text });
    const cancelled = frames.filter(f => f.type === "done" && f.error === "cancelled");
    const turn = cancelled[0]?.turn;
    const accepted = frames.findIndex(f => f.type === "accepted" && f.turn === turn);
    const cancelling = frames.findIndex(f => f.type === "cancelling" && f.turn === turn);
    return room.pid === observed.killed_worker && replacement.frames[0].pid === observed.replacement &&
      commands.length >= 5 && roster(commands.at(-3), observed.replacement) && done(original) === 1 && done(replacement) === 1 &&
      cancelled.length === 1 && cancelled[0].saved === true && turn === 2 && accepted >= 0 &&
      accepted < cancelling && cancelling < frames.indexOf(cancelled[0]) &&
      frames.slice(frames.indexOf(cancelled[0]) + 1).some(f => f.turn === 3 && f.type === "delta" && f.text === "uncommitted worker output") &&
      isDeepStrictEqual(original.sent, [prompt("Prepare an interruptible job."), prompt("Start the long job."),
        { type: "cancel", turn }, prompt("Begin an interruptible response.")]) &&
      isDeepStrictEqual(replacement.sent, [prompt("Confirm recovery.")]) && answer(messages[1], "Ready.") &&
      messages.at(-5).role === "assistant" && messages.at(-5).stopReason === "aborted" && messages.at(-5).errorMessage === "cancelled" &&
      user(messages.at(-4), "Begin an interruptible response.") && messages.at(-3).role === "assistant" && messages.at(-3).stopReason === "error" &&
      user(messages.at(-2), "Confirm recovery.") && answer(messages.at(-1), "Recovered once.");
  }
  // An observed result must be durable and must feed the very next provider request.
  const tools = frames.filter(f => f.type === "toolResult");
  const names = row.id === 1 ? ["bash", "python_repl"] :
    row.id === 2 ? ["python_repl", "bash", "python_repl", "bash"] : ["mcp.list_tools", "bash", "bash", "echo"];
  if (!isDeepStrictEqual(tools.map(t => t.name), names) ||
      new Set(tools.map(t => t.id)).size !== tools.length) return false;
  const replies = row.id === 1 ? ["The test failed.", observed.diagnosis] :
    row.id === 2 ? ["Empty orders also fail.", "Both tests pass."] :
    ["The inventory failed.", "Invalid arguments.", "Refused.", "Both clients recovered."];
  let post = 0, message = 0, tool = 0;
  for (let turn = 1; turn <= row.completed_turns; turn++) {
    const question = messages[message++];
    if (question.role !== "user" || !user(last(post++), text(question)) ||
        clients[0].sent[turn - 1]?.type !== "prompt" || clients[0].sent[turn - 1].text !== text(question)) return false;
    for (let count = 0; count < (row.id === 2 ? 2 : 1); count++) {
      const t = tools[tool++], call = messages[message++], record = messages[message++], reply = last(post++);
      if (t.turn !== turn || !t.id || call.role !== "assistant" || call.stopReason !== "toolUse" ||
          call.content[0].type !== "toolCall" || call.content[0].id !== t.id || call.content[0].name !== t.name ||
          reply.role !== "tool" || reply.tool_call_id !== t.id || reply.content !== t.text ||
          record.role !== "toolResult" || record.toolCallId !== t.id || record.toolName !== t.name ||
          record.isError !== t.isError || record.content.length !== 1 || record.content[0].type !== "text" || text(record) !== t.text) return false;
    }
    if (!answer(messages[message++], replies[turn - 1])) return false;
  }
  if (message !== messages.length) return false;
  if (row.id === 6) {
    if (requests[0] !== posts[0] || requests[4] !== posts[1] ||
        !requests.slice(1, 4).every((q: RecordData, i: number) => q.path === "/mcp" && inventoryRequest(JSON.parse(q.body), i)) ||
        JSON.parse(requests[1].body).id === JSON.parse(requests[3].body).id ||
        JSON.stringify([clients, posts, rows]).includes("fixture inventory unavailable") ||
        !inventoryReply(tools[0]) || tools[3].isError !== false ||
        !isDeepStrictEqual(JSON.parse(tools[3].text), { text: "healthy" })) return false;
    const bad = '{"command":';
    for (const [i, raw] of [[1, bad], [2, JSON.stringify({ INVALID_JSON: bad })]] as const) {
      const refusal = JSON.parse(tools[i].text);
      if (tools[i].isError !== true || refusal.raw !== raw || !refusal.error.includes("invalid tool arguments")) return false;
    }
    return clients.every((c: RecordData, index: number) => {
      const events = c.frames.filter((f: RecordData) => f.seq !== undefined);
      return c.frames[0].pid === room.pid && done(c) === 4 &&
        isDeepStrictEqual(events.filter((f: RecordData) => f.type === "toolResult"), tools) &&
        events.every((f: RecordData, i: number) => f.seq === events[0].seq + i) &&
        sha256(JSON.stringify(events)) === observed.clients[index];
    });
  }
  if (tools.some(t => t.isError !== false) || a.files["invoice.py"] !== (row.id === 1 ? source : source.replace(bug, fix)) ||
      a.files["test_invoice.py"] !== (row.id === 1 ? tests : tests + added)) return false;
  const red = JSON.parse(tools[row.id === 1 ? 0 : 1].text);
  if (red.exit_code !== 1 || red.running !== false) return false;
  if (row.id === 1) return red.output.includes("FAIL: test_three") && red.output.includes('test_invoice.py", line 6') &&
    red.output.includes("AssertionError: 7 != 12") && tools[1].text.includes(bug) && tools[1].text.includes("total(4, 3)");
  const green = JSON.parse(tools[3].text);
  return tools[0].text.includes(regression) && red.output.includes("FAIL: test_empty") &&
    red.output.includes("AssertionError: 4 != 0") && tools[2].text.includes(fix) &&
    green.exit_code === 0 && green.running === false && green.output.includes("test_empty") &&
    green.output.includes("test_three") && green.output.includes("Ran 2 tests") && green.output.trimEnd().endsWith("OK");
}
