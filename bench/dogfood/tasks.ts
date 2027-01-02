import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { call, check, crashWorker, exists, owned, Trial, wait, type Row } from "./runtime";
import { inventoryPassed, inventoryReply, sha256, verifiedAnswer } from "./verify-receipt";

const bug = "return price + count";
const fix = "return price * count";
const regression = "self.assertEqual(total(4, 0), 0)";
const source = "def total(price, count):\n    " + bug + "\n";
const tests = `import unittest
from invoice import total

class Tests(unittest.TestCase):
    def test_three(self):
        self.assertEqual(total(4, 3), 12)
`;
const added = "\n    def test_empty(self):\n        " + regression + "\n";
const run = call("bash", { command: "python3 -B -m unittest -v" });
const python = (code: string) => call("python_repl", { code });

export function seed(path: string) {
  mkdirSync(path);
  writeFileSync(path + "/invoice.py", source);
  writeFileSync(path + "/test_invoice.py", tests);
  for (const args of [["init", "-q"], ["add", "."],
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "Seed"]]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: path, env: {
      PATH: "/usr/bin:/bin", HOME: path, GIT_CONFIG_NOSYSTEM: "1",
    } });
    check(result.exitCode === 0, "Git fixture setup");
  }
}

function shell(tool: Row, code: number) {
  check(tool.name === "bash" && !tool.isError, "shell unavailable: " + tool.text.slice(0, 120));
  const result = JSON.parse(tool.text);
  check(result.exit_code === code && result.running === false, "unexpected test exit");
  return result.output as string;
}

function cell(tool: Row, marker: string) {
  check(tool.name === "python_repl" && !tool.isError && tool.text.includes(marker),
    "native cell: " + tool.text.slice(0, 120));
}

async function diagnose(t: Trial) {
  const [baseline] = await t.turn("Reproduce the failing invoice test.", run, "The test failed.");
  const output = shell(baseline, 1);
  check(output.includes("AssertionError: 7 != 12") && output.includes('test_invoice.py", line 6'),
    "seed failure missing");
  const report = "invoice.py:2 adds price and count instead of multiplying. test_invoice.py:6 expected 12, got 7.";
  const [inspection] = await t.turn("Inspect both sources and locate the cause.",
    python('print(await read("invoice.py"))\nprint(await read("test_invoice.py"))'), report);
  cell(inspection, bug);
  cell(inspection, "total(4, 3)");
  check(readFileSync(t.repo + "/invoice.py", "utf8") === source, "diagnostic changed source");
  t.evidence.diagnosis = report;
  t.evidence.failing_test = "test_three";
}

async function patch(t: Trial) {
  const [edit, red] = await t.turn("Add an empty-order regression and run it before the fix.",
    python(`await read("test_invoice.py")
await edit("test_invoice.py", ${JSON.stringify(tests)}, ${JSON.stringify(tests + added)})
print(await read("test_invoice.py"))`), run, "Empty orders also fail.");
  cell(edit, regression);
  check(readFileSync(t.repo + "/invoice.py", "utf8") === source, "fix before red");
  const output = shell(red, 1);
  check(output.includes("FAIL: test_empty") && output.includes("AssertionError: 4 != 0"), "no red regression");
  t.evidence.red = true;
  const [change, green] = await t.turn("Fix the calculation and rerun the whole suite.",
    python(`await read("invoice.py")
await edit("invoice.py", "${bug}", "${fix}")
print(await read("invoice.py"))`), run, "Both tests pass.");
  cell(change, fix);
  const result = shell(green, 0);
  check(result.includes("test_empty") && result.includes("Ran 2 tests") && result.trimEnd().endsWith("OK"),
    "missing green result");
  check(readFileSync(t.repo + "/test_invoice.py", "utf8") === tests + added &&
    readFileSync(t.repo + "/invoice.py", "utf8") === source.replace(bug, fix), "patch mismatch");
  Object.assign(t.evidence, { green: true, regression: "test_empty", tests_passed: 2 });
}

function content(row: Row): string {
  const part = row.message.content;
  return typeof part === "string" ? part : part.map((block: Row) => block.text).join("");
}

async function reconnect(t: Trial) {
  await t.turn("Identify this run.", "Reconnect trial");
  const first = await t.attach();
  const from = t.client.frames.length;
  const release = t.provider.hold("half written");
  first.send("Stream a result.\r");
  await first.see("partial", s => s.includes("half written"));
  await first.detach();
  check(!t.client.frames.slice(from).some(r => r.type === "done"), "not mid-stream");
  t.evidence.detached = true;
  const row = await t.roster();
  check(row.pid === t.room.pid && row.activeSessionId === t.room.activeSessionId &&
    row.socket === t.room.socket, "changed live worker");
  const next = await t.attach();
  await next.see("partial replay", s => s.includes("half written"));
  t.evidence.same_worker = true;
  release(" and finished");
  const done = await t.client.until("done", from);
  check(done.saved && !done.error && t.provider.posts.length === 2, "stream completion");
  await next.see("finished", s => s.includes("half written and finished"));
  t.completed++;
  await next.detach();
  const journal = t.journal().filter(r => r.type === "message");
  check(journal.length === 4 && journal.map(content).join("|") ===
    "Identify this run.|Reconnect trial|Stream a result.|half written and finished", "journal replay");
  t.evidence.journal_intact = true;
  const before = t.evidence.before_sha256 = t.evidence.journal_sha256;
  const id = t.room.activeSessionId;
  check(typeof id === "string" && id.length > 0 && id !== "init03-smoke", "expected live ID");
  t.evidence.active_id_sha256 = sha256(id);
  const verify = await t.cli(["resume", "--state-dir", t.home, "--task", id, "--verify"], true);
  t.evidence.verify_exit = verify.code;
  t.journal();
  check(before === t.evidence.journal_sha256 && t.provider.posts.length === 2, "verify changed the session");
  check(verifiedAnswer(verify),
    "live resume --verify: " + verify.stderr.trim().slice(0, 180));
  t.evidence.verify_sha256 = JSON.parse(verify.stdout).sha256;
  t.evidence.verified = true;
}

// Use completed session messages for the threshold. JSON envelopes, prompts and repaints add no bytes.
async function scroll(t: Trial) {
  const display = await t.attach();
  const marker = (n: number) => `page-${String(n).padStart(3, "0")}!`;
  const output = (n: number) => (marker(n) + " " + "abcdef".repeat(16) + "\n").repeat(16);
  for (let n = 1; n <= 100; n++) await t.turn("Request " + n, output(n));
  const rows = t.journal().filter(r => r.message?.role === "assistant");
  check(rows.length === 100 && rows.every((r, i) => content(r) === output(i + 1)), "journal transcript");
  const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(content(row)), 0);
  Object.assign(t.evidence, { turns: rows.length, transcript_bytes: bytes, cols: 120, rows: 36 });
  check(bytes > 150000, "short transcript");
  const frames: Record<string, string> = t.evidence.frames = {};
  for (const [label, target, key] of [["tail", 100, ""], ["middle", 50, "\x1b[5~"],
    ["top", 1, "\x1b[5~"], ["return", 100, "\x1b[6~"]] as const) {
    const visible = (s: string) => s.includes(marker(target)) &&
      (label === "middle" || (label === "top" ? /\b0 above\b/.test(s) : /\b0 below\b/.test(s)));
    for (let i = 0; key && !visible(display.text) && i < 150; i++) {
      const previous = display.text;
      display.send(key);
      await display.see(label, s => s !== previous);
    }
    await display.see(label, visible);
    frames[label] = sha256(display.text);
  }
  const summary = "The archive begins with request one.";
  const start = t.client.frames.length;
  // The planner can request a separate summary of the beginning of a split turn.
  t.provider.summaries = [summary, "The last split turn begins here."];
  display.send("/compact\r");
  const compacted = await t.client.until("compacted", start);
  const requests = t.provider.posts.slice(rows.length);
  check(compacted.manual && [1, 2].includes(requests.length) && requests.every(r => !r.tools?.length) &&
    JSON.stringify(requests[0].messages).includes(marker(1)), "wrong compaction request");
  if (requests.length === 2)
    check(requests[1].messages.at(-1).content.includes("beginning of one turn"), "unexpected second summary");
  t.evidence.summary_posts = requests.length;
  const checkpoint = t.journal().filter(r => r.type === "compaction");
  check(checkpoint.length === 1 && checkpoint[0].summary.includes(summary), "missing checkpoint");
  t.evidence.manual_compact = true;
  await t.turn("What was archived?", "The early requests.");
  const context = JSON.stringify(t.provider.posts.at(-1)!.messages);
  check(context.includes(summary) && context.includes(marker(100)) && !context.includes(marker(1)),
    "summary not used");
  t.evidence.summary_reused = true;
  await display.detach();
}

async function cancel(t: Trial) {
  await t.turn("Prepare an interruptible job.", "Ready.");
  const start = t.client.frames.length;
  // Keep each shell alive so the parent chain can be checked before cancellation.
  t.provider.steps.push(call("bash", { command:
    `echo $$ > leader; bash -c 'echo $$ > child; sleep 90 & echo $! > leaf; wait' & wait` }));
  t.client.send({ type: "prompt", text: "Start the long job." });
  const pid = (name: string) => Number(readFileSync(t.repo + "/" + name, "utf8").trim());
  await wait("tool descendants", () => {
    try { return pid("leaf") > 1; } catch { return false; }
  });
  const tree = [pid("leader"), pid("child"), pid("leaf")];
  check(owned(tree[1], tree[0], t.repo) && owned(tree[2], tree[1], t.repo), "wrong descendant tree");
  const accepted = await t.client.until("accepted", start);
  t.client.send({ type: "cancel", turn: accepted.turn });
  const done = await t.client.until("done", start);
  check(done.saved && done.error === "cancelled", "cancellation was not saved");
  t.evidence.tree = tree;
  await wait("tree reaping", () => tree.every(n => !exists(n)), 2000).catch(() => {});
  t.evidence.surviving_pids = tree.filter(exists);
  if (t.evidence.surviving_pids.length) t.failures.push("surviving tool tree");

  const old = t.room;
  const offset = t.client.frames.length;
  t.provider.hold("uncommitted worker output");
  t.client.send({ type: "prompt", text: "Begin an interruptible response." });
  const delta = await t.client.until("delta", offset);
  check(delta.text === "uncommitted worker output", "worker not streaming");
  crashWorker(old.pid, t.manager!.child.pid, t.repo);
  t.evidence.killed_worker = old.pid;
  await wait("dead worker", () => !exists(old.pid));
  const deadline = performance.now() + 15000;
  while (true) {
    const row = await t.roster();
    if (row && row.pid !== old.pid && row.pid > 1 && exists(row.pid)) {
      check(row.activeSessionId === old.activeSessionId && owned(row.pid, t.manager!.child.pid, t.repo),
        "wrong recovered session");
      t.room = row;
      break;
    }
    check(performance.now() < deadline, "worker restart");
    await Bun.sleep(100);
  }
  t.client = await t.connect();
  t.evidence.replacement = t.room.pid;
  await t.turn("Confirm recovery.", "Recovered once.");
  const log = t.journal().filter(r => r.type === "message");
  check(log.some(r => content(r) === "Ready.") && content(log.at(-1)!) === "Recovered once." &&
    t.provider.posts.length === 4, "session lost or request replayed");
  t.evidence.recovered = true;
}

async function recover(t: Trial) {
  const peer = await t.connect();
  const [mcp] = await t.turn("List tools on the failing fixture server.",
    call("mcp.list_tools", { server: "fixture" }), "The inventory failed.");
  t.provider.mcpClosed = true;
  const inventoryOnFirstTurn = t.provider.inventoryRequests === 1 && t.provider.mcpErrors === 1;
  t.evidence.mcp_rpc_error = inventoryReply(mcp);
  t.evidence.mcp_code = t.provider.inventoryCode;
  const bad = '{"command":';
  const [error] = await t.turn("Try the malformed tool call.", call("bash", bad), "Invalid arguments.");
  const [sentinel] = await t.turn("Retry with the invalid argument envelope.",
    call("bash", { INVALID_JSON: bad }), "Refused.");
  for (const [tool, raw] of [[error, bad], [sentinel, JSON.stringify({ INVALID_JSON: bad })]] as const) {
    const body = JSON.parse(tool.text);
    check(tool.isError === true && body.raw === raw && body.error.includes("invalid tool arguments"),
      "INVALID_JSON was not preserved");
  }
  t.evidence.invalid_json = true;
  const [good] = await t.turn("Recover using echo.", call("echo", { text: "healthy" }), "Both clients recovered.");
  check(!good.isError && good.text.includes("healthy"), "clean tool failed");
  await wait("peer completion", () => peer.frames.filter(r => r.type === "done").length === 4);
  const log = t.journal();
  t.provider.recordInventory(t.evidence, mcp, log, t.client.frames, peer.frames);
  const saved = log.find(r => r.message?.role === "toolResult")?.message;
  if (!inventoryOnFirstTurn || t.provider.unexpected || !inventoryPassed(t.evidence) ||
      saved?.toolCallId !== mcp.id || saved?.toolName !== mcp.name || saved?.isError !== true ||
      content({ message: saved }) !== mcp.text || t.provider.posts[1].messages.at(-1).content !== mcp.text)
    t.failures.push("expected one inventory request on turn one and a sanitized MCP RPC error");
  const histories = [t.client, peer].map(c => {
    const rows = c.frames.filter(r => r.seq !== undefined);
    check(rows.every((r, i) => r.seq === rows[0].seq + i) &&
      rows.filter(r => r.type === "toolResult").length === 4, "missing dual-client events");
    return sha256(JSON.stringify(rows));
  });
  t.evidence.clients = histories;
  check(histories[0] === histories[1], "divergent clients");
  check(log.filter(r => r.message?.role === "toolResult" && r.message.isError).length === 3 &&
    content(log.at(-1)!) === "Both clients recovered.", "lost durable errors or recovery");
  t.evidence.recovered = true;
}

export const tasks = [diagnose, patch, reconnect, scroll, cancel, recover];
