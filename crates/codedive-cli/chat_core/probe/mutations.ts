// Executable sensitivity check for the Rust subset. Stage 5 checks the original
// contracts separately. Force one decision both ways, or substitute two distinct
// field values for a straight-line encoder. Require assertion failures in the
// owning module. Compilation errors, crashes, timeouts and empty runs all fail.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Change = string | [string, string, string];
const cases: Record<string, Record<string, Change>> = {
  children: {
    depth: "occurrences == 0", pool_depth: "recorded == requested", hex_key: "text.len() != width",
    binding: "hex_key(family, 64)", task_identity: "boot.cmp(expected_boot).is_eq()",
    origin: "given.is_empty()", spawn_key: "nested", spawn_shape: "options_object",
    required_text: "value.trim().is_empty()", spawn_name: ["name", "None", 'Some("other")'],
    spawn_allowed: "prompt.len() <= 120 * 1024", readable: "links == 1", same_file: "named.1 == opened.1",
    publish: "s.cmp(data).is_eq()", same_worker: "start == born", poll: "receipt",
    permit_step: "has_id", launch: "owner_matches", scan: "cancelled", permit: "allowed",
    continuation: "byte < 192", notice_cut: ["128 * 1024 - 96", "130972", "130980"],
    notice: ["state", "\"\"", "\"other\""], contention: "before_deadline",
    local_tokens: ["side as u128", "0", "u64::MAX as u128"],
    descendants: ["own", "0", "total"], report_row: "incomplete", sync_usage: "deferred",
    followup: "unknown != 0", finish: "id == turn", usage_source: "assistant",
    usage_step: "sum != reported as u128", receipt_name: ["owner.1", "0", "u64::MAX"],
    report: "selected <= 1",
  },
  door: {
    port: "value == 0", options: 'word.cmp("--local").is_eq()',
    manager_args: ["socket", '""', '"other"'], worker_args: ["family", '""', '"other"'],
    start_read: "actual == child", connect: "remaining_ns == 0", response: "actual == peer",
    dispatch: "count > 1", open_request: "absolute_cwd", resolve_saved: "attach",
    resolve_room: "selected", restart: ["attempts", "0", "5"], advance: "seconds >= 30",
    restart_message: ["index + 1", "index", "index + 2"], worker_wait: "watchable",
    client_phase: "awaiting", poll: "closing", word: ["at", "0", "args.len()"],
    command: "args.len() >= 4", operand: "explicit",
    stop: "opening", progress: "pid_matches", after_poll: "launching", accept: "clients == 64", init_wait: "issuer", notify: "same_observers",
  },
  requests: {
    opening: "checkpoint", manage: "depth.is_some()", append_child: 'prefix != "["',
    dispatch: "enabled", permission: "require_busy & (idle | parked)", shell_progress: "flush",
    information: "children", disclosable: "body.contains(key)",
    session: ["prompts", "0", "u64::MAX"], context: "c.answers == c.unknown",
    earlier: "x < y", deadline: "batch_ready", queue: "parked == next", print_step: "retry", print_delay: "n < 60_000_000_000",
  },
  turns: {
    prompt: "state.queued >= capacity", stop: "state.grouped", stopped: "queued != 0",
    edit: "other == steering", begin_group: "count > 1", summary_start: "manual",
    summary_saved: "rounds >= limit", feed_options: "foreground", tool: "batch.flush",
    cell_route: "same_id", background: "queued < 32", delivery: "due", delivery_result: "success",
    promotion: "success", persist: "flush", persisted: "recursive", group_display: ["ticket.turn", "0", "u64::MAX"],
    consume: "recovered", correction: "error", tool_text: "provider", poll_after: "s.delayed",
    write_result: "success",
  },
  wire: {
    hex: "n < 10", escape: "b < 32", quote: ["text", '""', '"x"'], field: ["text", '""', '"x"'],
    number: ["value", "0", "u64::MAX"], boolean: "flag", nullable: ["text", "None", 'Some("")'],
    tokens: ["count", "None", "Some(1)"], failure: ["message", '""', '"x"'],
    binding: ["id as u64", "0", "u64::MAX"], outcome: "success",
    open_child: ["slot", "0", "usize::MAX"], exchange: 'op == "attach"', roster: ["pid as u64", "0", "u32::MAX as u64"],
    snapshot: "s.truncated", event: 'kind == "cell"', done: "truncated", tool_result: "failed",
    admitted: "queued", info: "out.len() > 4 * 1024 * 1024",
  },
};

const src = join(import.meta.dir, "../src");
const compiler = execFileSync("rustup", ["which", "--toolchain", "nightly-2025-09-03", "rustc"], { encoding: "utf8" }).trim();
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const mutations: { name: string; module: string; from: string; to: string }[] = [];
const scratch = mkdtempSync(join(tmpdir(), "chat-core-"));
const sources: Record<string, string> = {};

function instrument(module: string, code: string) {
  const defined: string[] = [];
  const changed = code.replace(/^#\[total\]\n(?:pub )?fn (\w+)[^{]+(?:\n    (?:ensures|requires) [a-z]+ \{ .* \})+\n\{\n([^]*?)^\}/gm,
    (full, name, body) => {
      const key = module + "." + name;
      assert.match(full, /^(?:    )ensures [a-z]+ \{ .*(?:result|out\.new).*\}/m, key);
      defined.push(name);
      const change = cases[module]?.[name];
      assert(change, "missing mutation pair for " + key);
      const [from, low, high] = typeof change === "string" ? [change, "false", "true"] : change;
      const id = mutations.length + 1;
      for (const to of [low, high]) mutations.push({ name: key, module, from, to });
      // Match identifiers outside string literals, including repeated reads.
      const token = from.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
      const pattern = new RegExp('(?<![\\w.])' + token + '(?!\\w)|"(?:\\\\.|[^"\\\\])*"', "g");
      const next = body.replace(pattern, (word: string) =>
        word === from ? "crate::choose(" + id + ", " + from + ", " + low + ", " + high + ")" : word);
      assert.notEqual(next, body, "unchanged site " + key);
      return full.replace(body, () => next);
    });
  const names = [...code.matchAll(/^(?:pub )?fn (\w+)/gm)].map(m => m[1]).sort();
  assert.deepEqual(defined.sort(), names, "unchecked function in " + module);
  assert.deepEqual(names, Object.keys(cases[module] ?? {}).sort(), "stale cases in " + module);
  return changed;
}

const selector = [
  "fn choose<T>(id: usize, original: T, low: T, high: T) -> T {",
  "    static SELECT: std::sync::OnceLock<usize> = std::sync::OnceLock::new();",
  '    let selected = *SELECT.get_or_init(|| std::env::var("CHAT_MUTATION").unwrap().parse().unwrap());',
  "    if selected == id { low } else if selected == id + 1 { high } else { original }",
  "}",
].join("\n");

try {
  const modules = new Set<string>();
  for (const file of readdirSync(src).filter(f => f.endsWith(".rt")).sort()) {
    const path = join(src, file);
    sources[file] = hash(path);
    const module = file.slice(0, -3);
    let code = readFileSync(path, "utf8");
    if (!module.endsWith("_tests")) {
      code = instrument(module, code);
      if (module !== "lib") modules.add(module);
    }
    code = code.replace(/^#!\[dialect\(Rust\)\]$|^#\[total\]$|^    (?:ensures|requires) [a-z]+ \{ .* \}$/gm, "");
    if (module === "lib") code += "\n" + selector + "\n";
    writeFileSync(join(scratch, module + ".rs"), code);
  }
  assert.deepEqual([...modules].sort(), Object.keys(cases).sort());
  const bin = join(scratch, "tests");
  execFileSync(compiler, ["--edition", "2024", "-D", "warnings", "--test", join(scratch, "lib.rs"), "-o", bin],
    { stdio: "inherit" });
  const run = (id: number, filter: string) => {
    // A notice mismatch prints both byte vectors and can exceed 1 MiB.
    const result = spawnSync(bin, ["--test-threads=1", filter], {
      encoding: "utf8", env: { ...process.env, CHAT_MUTATION: String(id) },
      timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, `selector ${id} terminated by ${result.signal}`);
    return result;
  };
  const baseline = run(0, "");
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  assert.match(baseline.stdout, /test result: ok\. [1-9]\d* passed; 0 failed/);
  const results = mutations.map((mutation, i) => {
    const filter = mutation.module + "_tests::";
    const result = run(i + 1, filter);
    const failures = [...(result.stdout ?? "").matchAll(/^test (.+) \.\.\. FAILED$/gm)].map(m => m[1]);
    const killed = result.status === 101 && failures.some(t => t.startsWith(filter)) &&
      /assertion .*failed/.test(result.stdout);
    if (!killed) console.error("Undetected or invalid mutation", mutation, result.status, result.signal);
    return { ...mutation, killed, failures };
  });
  const killed = results.filter(m => m.killed).length;
  console.log(JSON.stringify({ sources, probe: hash(import.meta.path), compiler: hash(compiler), binary: hash(bin),
    baseline: baseline.stdout.trim().split("\n").pop(), killed, total: results.length, results }, null, 2));
  assert.equal(killed, results.length);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
