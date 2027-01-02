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
const excluded = (v: RecordData) => ["skipped", "waived", "waiver", "synthetic"].some(key => key in v);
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
  if (!e || excluded(row) || excluded(e) || !empty(row.failures) || !empty(row.leaked_pids) || row.daemon_panics !== 0 ||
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
  if (header.type !== "session" || header.version !== 3 || header.cwd !== root + "/repo" ||
      !id || id === "init03-smoke" || !rows.length) return false;
  let parent = null;
  for (const item of rows) {
    if (!item.id || item.parentId !== parent) return false;
    parent = item.id;
  }
  const { commands, clients, requests, displays } = a;
  const room = JSON.parse(commands[1].output.stdout);
  if (commands[0].args[0] !== "serve" || commands[1].args[0] !== "open" ||
      commands.at(-1).args[0] !== "shutdown" || commands.length !== row.pipe_ms.length ||
      commands.some((c: RecordData) => c.output.code !== 0 || c.output.drained !== true) ||
      room.activeSessionId !== id || !pid(room.pid) || clients.length !== (row.id >= 5 ? 2 : 1) ||
      clients.some((c: RecordData) => c.frames[0].type !== "snapshot" || c.frames[0].id !== id) ||
      clients[0].frames[0].pid !== room.pid) return false;
  const done = (c: RecordData) => c.frames.filter((f: RecordData) => f.type === "done" && f.saved && !f.error).length;
  const posts = requests.filter((q: RecordData) => q.path === "/v1/chat/completions");
  if (posts.length !== row.posts || new Set(posts.map((p: RecordData) => p.body)).size !== row.posts ||
      done(clients[0]) + (row.id === 5 ? done(clients[1]) : 0) !== row.completed_turns) return false;

  const messages = rows.filter(r => r.type === "message").map(r => r.message);
  const text = (m: RecordData) => typeof m.content === "string" ? m.content :
    m.content.map((part: RecordData) => part.text).join("");
  if (row.id === 3) {
    if (!isDeepStrictEqual(messages.map(text), ["Identify this run.", "Reconnect trial", "Stream a result.",
      "half written and finished"])) return false;
    const verify = commands.filter((c: RecordData) => c.args[0] === "resume");
    return observed.active_id_sha256 === sha256(id) && verify.length === 1 &&
      isDeepStrictEqual(verify[0].args, ["resume", "--state-dir", root + "/state", "--task", id, "--verify"]) &&
      verifiedAnswer(verify[0].output) && displays.length === 2 &&
      displays.every((d: RecordData) => d.exit === 0 && isDeepStrictEqual(d.args, ["attach", id, "--sync"]) &&
        d.frames.some((s: string) => s.includes("half written"))) &&
      displays[1].frames.some((s: string) => s.includes("half written and finished"));
  }
  if (row.id === 4) {
    const answers = messages.filter(m => m.role === "assistant").map(text);
    if (answers.length !== observed.turns + 1 ||
        answers.slice(0, -1).reduce((n, s) => n + Buffer.byteLength(s), 0) !== observed.transcript_bytes) return false;
    const frames = new Set(displays[0].frames.map(sha256));
    return displays[0].exit === 0 && Object.values(observed.frames).every(h => frames.has(h)) &&
      rows.filter(r => r.type === "compaction").length === 1;
  }
  if (row.id === 5) return room.pid === observed.killed_worker && clients[1].frames[0].pid === observed.replacement &&
    clients[0].frames.some((f: RecordData) => f.type === "done" && f.saved && f.error === "cancelled") &&
    text(messages.at(-1)) === "Recovered once.";
  if (row.id === 6) {
    const methods = requests.filter((q: RecordData) => q.path === "/mcp").map((q: RecordData) => JSON.parse(q.body).method);
    const saved = messages.filter(m => m.role === "toolResult");
    if (!isDeepStrictEqual(methods, ["initialize", "notifications/initialized", "tools/list"]) ||
        requests[0] !== posts[0] || requests[4] !== posts[1] || saved.length !== 4 ||
        JSON.stringify([clients, posts, rows]).includes("fixture inventory unavailable")) return false;
    return clients.every((c: RecordData, index: number) => {
      const events = c.frames.filter((f: RecordData) => f.seq !== undefined);
      const tools = events.filter((f: RecordData) => f.type === "toolResult");
      const bad = '{"command":';
      if (!isDeepStrictEqual(tools.map((t: RecordData) => t.name), ["mcp.list_tools", "bash", "bash", "echo"]) ||
          !events.every((f: RecordData, i: number) => f.seq === events[0].seq + i) ||
          tools[3].isError || !tools[3].text.includes("healthy")) return false;
      for (const [i, raw] of [[1, bad], [2, JSON.stringify({ INVALID_JSON: bad })]] as const) {
        const refusal = JSON.parse(tools[i].text);
        if (!tools[i].isError || refusal.raw !== raw || !refusal.error.includes("invalid tool arguments")) return false;
      }
      return c.frames[0].pid === room.pid && done(c) === 4 && tools.length === 4 && inventoryReply(tools[0]) &&
        sha256(JSON.stringify(events)) === observed.clients[index] &&
        tools.every((t: RecordData, i: number) => {
          const reply = JSON.parse(posts[2 * i + 1].body).messages.at(-1);
          return reply.tool_call_id === t.id && reply.content === t.text && saved[i].toolCallId === t.id &&
            saved[i].toolName === t.name && saved[i].isError === t.isError && saved[i].content[0].text === t.text;
        });
    });
  }
  const names = clients[0].frames.filter((f: RecordData) => f.type === "toolResult").map((f: RecordData) => f.name);
  const expected = row.id === 1 ? ["bash", "python_repl"] : ["python_repl", "bash", "python_repl", "bash"];
  return isDeepStrictEqual(names, expected) && a.files["invoice.py"].includes(row.id === 1 ? "price + count" : "price * count") &&
    a.files["test_invoice.py"].includes("test_empty") === (row.id === 2);
}
