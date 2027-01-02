import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { knownDefects, seal, sha256, taskPassed, verifyDogfoodPair } from "./verify-receipt";

export { verifyDogfoodPair };

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const digest = (path: string) => sha256(readFileSync(path));

export function seatDigest(seat?: string) {
  const id = seat?.trim().toLowerCase();
  if (!id) throw new Error("expected non-empty --seat ID");
  return sha256(id);
}

export function saveEvidence(directory: string, id: number, data: unknown) {
  const bytes = JSON.stringify(data) + "\n";
  writeFileSync(`${directory}/task-${id}.json`, bytes, { flag: "wx", mode: 0o600 });
  return sha256(bytes);
}

async function run(args: string[]) {
  const { values: flags } = parseArgs({ args, options: {
    role: { type: "string" }, seat: { type: "string" }, "candidate-sha": { type: "string" },
    "codedive-bin": { type: "string" }, "python-bin": { type: "string", default: "/usr/bin/python3.11" },
    "cells-lib": { type: "string", default: process.env.HOME + "/.local/lib/codedive/cells-311" },
    "evidence-dir": { type: "string", default: "/tmp" },
    defects: { type: "string" }, "live-provider": { type: "boolean" },
  } });
  const role = flags.role, candidate = flags["candidate-sha"];
  const seat_sha256 = seatDigest(flags.seat);
  if ((role !== "builder" && role !== "verifier") || !flags["codedive-bin"] ||
      !candidate || !/^[a-f0-9]{40}$/.test(candidate) || /^0+$/.test(candidate))
    throw new Error("expected --role builder|verifier --codedive-bin PATH --candidate-sha REVISION");
  if (process.platform !== "linux" || process.arch !== "x64" ||
      !/^(docker-init|tini)$/.test(readFileSync("/proc/1/comm", "utf8").trim()) ||
      readdirSync("/sys/class/net").join() !== "lo")
    throw new Error("run in a dedicated Linux x86-64 container with --init --network none");
  const runtime = await import("./runtime");
  const check: typeof runtime.check = runtime.check;
  const { seed, tasks } = await import("./tasks");
  const options = {
    binary: realpathSync(flags["codedive-bin"]), python: realpathSync(flags["python-bin"]!),
    library: realpathSync(flags["cells-lib"]!),
  };
  const defects = flags.defects ? json(flags.defects) : [];
  check(Array.isArray(defects) && defects.every(d => d && typeof d.id === "string"), "expected defect array");
  for (const issue of knownDefects) {
    if (!defects.some(d => d.id === issue.id && d.task === issue.task))
      defects.push({ ...issue, status: "open" });
  }
  const identity = {
    schema: "dogfood.v2", role, seat_sha256, platform: "linux-x64", run_id: crypto.randomUUID(),
    started_at: new Date().toISOString(), candidate_sha: candidate, binary_sha256: digest(options.binary),
    python_sha256: digest(options.python),
    cells_sha256: digest(options.library + "/sitecustomize.cpython-311-x86_64-linux-gnu.so"),
    harness_sha256: sha256(["dogfood.ts", "runtime.ts", "tasks.ts", "fixtures.ts", "verify-receipt.ts", "../c01-runner/pty.ts"]
      .map(file => digest(import.meta.dir + "/" + file)).join("")),
  };
  const evidence_dir = mkdtempSync(realpathSync(flags["evidence-dir"]!) + "/dogfood-evidence-");
  const scratch = mkdtempSync("/tmp/dogfood-");
  let archived = false;
  console.error(JSON.stringify({ evidence_dir, run_id: identity.run_id }));
  try {
    if (flags["live-provider"]) {
      const url = new URL(process.env.DOGFOOD_LIVE_URL ?? "");
      const model = process.env.DOGFOOD_LIVE_MODEL;
      check(url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username &&
        !url.password && !url.search && !url.hash && model, "expected a trusted loopback provider");
      const result = Bun.spawnSync([options.binary, "--offline", "--base-url", url.href, "--model", model,
        "--no-session", "-p", "Reply with OK."], { cwd: scratch, timeout: 30000,
        env: { HOME: scratch, PATH: "/usr/bin:/bin", PI_OFFLINE: "1" } });
      check(result.exitCode === 0 && result.stdout.toString().trim() === "OK", "live provider preflight");
    }
    seed(scratch + "/seed");
    const results = [];
    for (const [index, exercise] of tasks.entries()) {
      const id = index + 1;
      const root = scratch + "/" + id;
      mkdirSync(root, { mode: 0o700 });
      cpSync(scratch + "/seed", root + "/repo", { recursive: true });
      const t = new runtime.Trial(options, root);
      try {
        t.evidence.candidate_sha = candidate;
        await t.start(identity.binary_sha256);
        await exercise(t);
        t.journal();
      } catch (error) {
        t.failures.push(String(error).slice(0, 240));
        if (t.room) {
          try { t.journal(); } catch { t.failures.push("journal unavailable"); }
        }
      }
      const row = await t.finish(id);
      if (digest(options.binary) !== identity.binary_sha256 || digest(options.python) !== identity.python_sha256 ||
          digest(options.library + "/sitecustomize.cpython-311-x86_64-linux-gnu.so") !== identity.cells_sha256)
        row.failures.push("build changed during trial");
      row.evidence.archive_sha256 = saveEvidence(evidence_dir, id, {
        run_id: identity.run_id, task: id, ...t.archive(), observations: row,
      });
      const passed = taskPassed(row);
      if (!passed) {
        const known = knownDefects.find(d => d.task === id);
        const open = defects.find(d => d.id === known?.id && d.status === "open");
        const defect = open ?? { id: identity.run_id + "/" + id, task: id, status: "open" };
        defect.observations = row.failures.length ? row.failures : ["failed evidence checks"];
        if (!open) defects.push(defect);
      }
      results.push({ ...row, passed });
      console.error(JSON.stringify({ id, passed, posts: row.posts, turns: row.completed_turns,
        failures: row.failures, leaked: row.leaked_pids.length, max_pipe_ms: row.max_pipe_ms }));
    }
    const passed = results.filter(r => r.passed).length;
    const receipt = seal({ ...identity, scratch, evidence_dir, finished_at: new Date().toISOString(), tasks: results,
      daemon_panics: results.reduce((sum, r) => sum + r.daemon_panics, 0),
      leaked_pids: results.flatMap(r => r.leaked_pids),
      pipe_holds_over_100ms: results.flatMap(r => r.pipe_ms).filter(ms => ms > 100).length,
      duplicate_posts: results.reduce((sum, r) => sum + r.duplicate_posts, 0),
      passed, defects, open_defects: defects.filter(d => d.status !== "closed").length, dogfood_passed: false });
    archived = true;
    console.log(JSON.stringify(receipt, null, 2));
    return passed === 6 && !receipt.open_defects;
  } finally {
    if (archived) rmSync(scratch, { recursive: true, force: true });
    else console.error(JSON.stringify({ retained_scratch: scratch }));
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  try {
    if (args[0] === "--verify-pair") {
      const { values } = parseArgs({ args: args.slice(3), options: {
        "candidate-sha": { type: "string" }, "codedive-bin": { type: "string" },
        "builder-evidence": { type: "string" }, "verifier-evidence": { type: "string" },
      } });
      const result = verifyDogfoodPair(json(args[1]), json(args[2]), {
        candidate_sha: values["candidate-sha"]!, binary_sha256: digest(values["codedive-bin"]!),
        builder: values["builder-evidence"]!, verifier: values["verifier-evidence"]!,
      });
      console.log(JSON.stringify(result));
      if (!result.dogfood_passed) process.exitCode = 1;
    } else if (!await run(args)) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ dogfood_passed: false,
      reason: args[0] === "--verify-pair" ? "unreadable receipt" : String(error).slice(0, 200) }));
    process.exitCode = 1;
  }
}
