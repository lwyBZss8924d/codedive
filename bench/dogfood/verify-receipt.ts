import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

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
const validSeat = (s: unknown) => hex(s) && s !== sha256("");

export function seal(body: RecordData): RecordData {
  const { receipt_sha256, ...data } = body;
  return { ...data, receipt_sha256: sha256(JSON.stringify(data)) };
}

export function inventoryPassed(e: RecordData) {
  return e.inventory_requests === 1 && e.mcp_errors === 1 &&
    e.mcp_rpc_error === true && e.mcp_remote_text === false;
}

export function taskPassed(row: RecordData) {
  const { id, evidence: e, completed_turns: turns, posts, pipe_ms: pipes } = row;
  if (!empty(row.failures) || !empty(row.leaked_pids) || row.daemon_panics !== 0 ||
      row.duplicate_posts !== 0 || !Array.isArray(pipes) || pipes.length < 3 ||
      !pipes.every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 100) ||
      row.max_pipe_ms !== Math.max(...pipes) || !Number.isSafeInteger(turns) || turns < 2 ||
      !hex(e?.journal_sha256) || !hex(e.archive_sha256)) return false;
  switch (id) {
    case 1:
      return posts === 4 && turns === 2 && e.failing_test === "test_three" &&
        e.diagnosis === "invoice.py:2 adds price and count instead of multiplying. test_invoice.py:6 expected 12, got 7.";
    case 2:
      return posts === 6 && turns === 2 && e.red === true && e.green === true &&
        e.regression === "test_empty" && e.tests_passed === 2;
    case 3:
      return posts === 2 && turns === 2 && e.detached === true && e.same_worker === true &&
        e.journal_intact === true && e.verify_exit === 0 && e.verified === true;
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
  if (defect.status !== "closed" || typeof defect.id !== "string" || !defect.id.trim() ||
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
  if (!r || r.schema !== "dogfood.v1" || r.role !== role || r.receipt_sha256 !== seal(r).receipt_sha256 ||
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
      !r.tasks.every((t: RecordData, i: number) => t.id === i + 1 && t.passed === true && taskPassed(t)))
    return false;
  return r.open_defects === 0 && Array.isArray(r.defects) &&
    new Set(r.defects.map((d: RecordData) => d.id)).size === r.defects.length &&
    knownDefects.every(({ id, task }) => r.defects.some((d: RecordData) => d.id === id && d.task === task));
}

export function verifyDogfoodPair(builder?: unknown, verifier?: unknown) {
  const no = (reason: string) => ({ dogfood_passed: false, reason });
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
    return { dogfood_passed: true, passed: 12, candidate_sha: a.candidate_sha,
      binary_sha256: a.binary_sha256, receipts: [a.receipt_sha256, b.receipt_sha256] };
  } catch { return no("malformed receipt"); }
}
