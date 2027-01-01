import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const manifest = join(import.meta.dir, "mutants.v1.json");
const compilerPin = "f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0";
const toolchain = "+nightly-2025-09-03";
const polarities = ["guard_relaxation", "state_or_witness_corruption"] as const;
type Polarity = typeof polarities[number];
type Edit = { from: string; to: string; goal: string; args: string; before: string; after: string };
type Pair = Record<Polarity, Edit> & { crate: string; target: string; family: string; function: string };

// A family tag on an adjacent policy cannot stand in for a mandatory kernel.
const kernels: Record<string, string[]> = {
  K1: ["cli", "daemon", "serve"], K2: ["session"], K3: ["mcp", "mcp-http"],
  K4: ["oauth"], K5: ["settings"], K6: ["tls", "sys"], K7: ["json", "tui"],
  K8: ["ultra-swarm", "ultra-driver"],
};
const adjacent: Record<string, string[]> = {
  K1: ["rpc", "acp", "logs", "schedule", "update"], K3: ["mcp-auth"],
  K5: ["keys"], K8: ["goals"],
};

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function sha(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}
function hash(value: unknown) {
  return sha(JSON.stringify(value));
}
function fields(row: object, names: string) {
  check(row && typeof row === "object" && !Array.isArray(row) &&
    Object.keys(row).sort().join(" ") === names.split(" ").sort().join(" "), `expected ${names}`);
}
function read(path: string) {
  check(realpathSync(path) === path && statSync(path).isFile(), `not a regular input: ${path}`);
  return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
}

function antt(dir: string) {
  const files = readdirSync(dir).sort();
  check(files.includes("Lib.antt") && files.every(f => /^(Lib|Invariants)\.antt$/.test(f)), dir);
  return files.map(name => ({ name, text: read(join(dir, name)) }));
}

// Only single-root, core-only policies. Refuse a changed rule rather than silently dropping inputs.
export function policy(build: string, target: string) {
  const rules = [...build.matchAll(/^rattle_library\(\n([^()]*?)^\)$/gm)]
    .map(m => m[1].trim().split(/\n/).map(line => line.trim()))
    .filter(lines => lines.includes(`name = "${target}",`));
  check(rules.length === 1, `missing or ambiguous library ${target}`);
  const lines = rules[0];
  const root = lines.includes('root = "src/policy.rt",') ? "policy.rt" : "lib.rt";
  const expected = [`name = "${target}",`, "proved = True,"];
  if (root === "policy.rt") expected.push('root = "src/policy.rt",', 'srcs = ["src/policy.rt"],');
  const attrs = lines.filter(line => !/^visibility = \["[a-zA-Z0-9_:/-]+"\],$/.test(line));
  check(attrs.sort().join("\n") === expected.sort().join("\n"), `unsupported rule for ${target}`);
  return root;
}

function inputs(crate: string, target: string) {
  const dir = join(repo, "crates", crate);
  const build = read(join(dir, "BUILD.bazel"));
  const root = policy(build, target);
  const source = read(join(dir, "src", root));
  check(!/#\!?\[(?:partial|unconfined)\]|^\s*(?:pub )?mod |\/\*/m.test(source) &&
    !existsSync(join(dir, "lemmas")), `unsupported source in ${crate}`);
  return { crate, target, build, root, source, specs: antt(join(dir, "specs")), proofs: antt(join(dir, "proofs")) };
}
type Target = ReturnType<typeof inputs>;

function literalList(text: string) {
  return text.split(", ").every(v => /^(?:true|false|0|[1-9]\d*|[A-Z]\w*::[A-Z]\w*|"[a-z0-9]*")$/.test(v));
}

export function mutate(source: string, fn: string, edit: Edit) {
  fields(edit, "from to goal args before after");
  const { from, to, goal, args, before, after } = edit;
  const result = (s: string) => literalList(s.startsWith("(") && s.endsWith(")") ? s.slice(1, -1) : s);
  check(Object.values(edit).every(v => typeof v === "string" && v.trim() && v.length <= 256) &&
    literalList(args) && result(before) && result(after) && before !== after, `invalid witness for ${fn}`);
  check([from, to].every(s => /^[\w (),.:&|!<>=+*-]+$/.test(s)) &&
    from.replaceAll(" ", "") !== to.replaceAll(" ", ""), `invalid edit for ${fn}`);
  check(/^[a-z][a-z_0-9]*$/.test(fn), "invalid function");
  const starts = [...source.matchAll(new RegExp(`^pub fn ${fn}\\(`, "gm"))];
  const start = starts[0]?.index;
  check(starts.length === 1 && start !== undefined &&
    (/^#!\[total\]$/m.test(source) || source.slice(0, start).endsWith("#[total]\n")), `expected total ${fn}`);
  const open = source.indexOf("\n{\n", start);
  const end = source.indexOf("\n}", open);
  const header = source.slice(start, open);
  const clauses = [...header.matchAll(/^    ensures(?: ([a-z_0-9]+))? \{ .+ \}$/gm)].map(m => m[1]);
  // AnTT groups the ordinary and IO postconditions into one function-specific return goal.
  const io = clauses.includes("io");
  const goals = io ? ["returns"] : clauses.map(name => name ? `returns-clause-${name}` : "returns");
  check(open > start && end > open && !header.includes("\npub fn") && clauses.some(name => name !== "io") && goals.includes(goal),
    `expected postcondition ${fn} ${goal}`);
  const body = source.slice(open + 3, end);
  const pos = body.indexOf(from);
  check(pos >= 0 && body.lastIndexOf(from) === pos && !body.includes("//"), `expected one site in ${fn}`);
  const at = open + 3 + pos;
  const mutated = source.slice(0, at) + to + source.slice(at + from.length);
  const line = (offset: number) => source.slice(0, offset).split("\n").length;
  return { mutated, declaration: line(start), first: line(open) + 2, last: line(end), io };
}

export function plan(rows: Pair[]) {
  check(Array.isArray(rows) && rows.length > 0, "empty manifest");
  const targets = new Map<string, Target>();
  const functions = new Set<string>();
  const changes = new Set<string>();
  const cases = rows.flatMap(row => {
    fields(row, "crate target family function " + polarities.join(" "));
    const { crate, target, family, function: fn } = row;
    check([crate, target, family, fn].every(v => typeof v === "string") &&
      /^codedive-[a-z0-9-]+(?:\/policy)?$/.test(crate) && /^[a-z][a-z_0-9]*$/.test(target) &&
      /^K[1-8]$/.test(family), "invalid target or family");
    const unit = crate.split("/")[0].slice("codedive-".length);
    const critical = kernels[family].includes(unit);
    check(critical || adjacent[family]?.includes(unit), `wrong family for ${crate}`);
    const key = `${crate}:${target}`;
    const t = targets.get(key) ?? inputs(crate, target);
    targets.set(key, t);
    const id = `${key}::${fn}`;
    check(!functions.has(id), `duplicate function ${id}`);
    functions.add(id);
    return polarities.map(polarity => {
      const edit = row[polarity];
      const { mutated, ...lines } = mutate(t.source, fn, edit);
      const mutant_sha256 = sha(mutated);
      check(!changes.has(mutant_sha256), `duplicate mutation ${id}`);
      changes.add(mutant_sha256);
      return { id, t, family, critical, fn, polarity, edit, lines, mutated, mutant_sha256 };
    });
  });
  return { targets: [...targets.values()], cases };
}
type Plan = ReturnType<typeof plan>;
type Case = Plan["cases"][number];

export function witness(c: Case, baseline: boolean) {
  const { args, before, after } = c.edit;
  return `let observed = ${c.fn}(${args}); assert!(observed == ${baseline ? before : after});` +
    (baseline ? "" : ` assert!(observed != ${before});`);
}

type Result = { status: number; stderr: string; stdout: string };

function command(cwd: string, file: string, args: string[], timeout = 120_000): Result {
  const r = spawnSync(file, args, {
    cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME, LC_ALL: "C" },
  });
  if (r.error) throw r.error;
  check(!r.signal && r.status !== null, `${file} ${args[0]} signal ${r.signal}`);
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
}

function success(r: Result, stage: string) {
  check(r.status === 0 && !r.stderr && !r.stdout, `invalid ${stage} (${r.status}): ${(r.stderr + r.stdout).slice(0, 1200)}`);
}

export function dialect(dir: string, source: string, checks: string[]) {
  const rust = source.replace(/^#(?:!\[dialect\(Rust\)\]|!\[targets\("x86_64-linux"\)\]|!?\[total\])$|^    (?:ensures(?: \w+)?|spec) \{ .+ \}$/gm, "");
  writeFileSync(join(dir, "control.rs"), `${rust}\nfn main() {\n${checks.join("\n")}\n}\n`);
  success(command(dir, "rustc", [toolchain, "--edition=2024", "-D", "warnings", "control.rs", "-o", "control"]), "dialect");
  success(command(dir, "./control", [], 5_000), "witness");
}

function artifact(dir: string, file: string) {
  const path = join(dir, file);
  check(statSync(path).isFile() && statSync(path).size > 0, `missing ${file}`);
  return sha(readFileSync(path));
}

const upstream = resolve(process.env.RATTLE_REPO ?? "/rattle/rattle");
const rattle = join(upstream, "rattle");
const stage5 = join(rattle, "build/stage5");
const compiler = join(stage5, "rattle");

function step(dir: string, target: string, action: string, args: string[], timeout?: number) {
  const out = `${target}.${action}`;
  // One worker keeps AnTT's low-memory scheduling notices out of proof diagnostics.
  const r = command(dir, compiler, [action, "--crate-name", target, "--threads", "1", "--output", out, ...args], timeout);
  success(r, action);
  return artifact(dir, action === "logic" ? out + "/libraries" : out);
}

function files(dir: string) {
  return readdirSync(dir, { recursive: true }).filter(f => f.endsWith(".antt")).sort();
}

// Rebuild the pinned :checked_logic inputs in Bazel order. No target output or cache is imported.
function prepare(dir: string) {
  check(artifact(stage5, "rattle") === compilerPin, "wrong Stage-5 compiler");
  check(artifact(stage5, "core.interface") === "92d491b809f5edd1659909b0862469c425d34cd38e239e80346180b1e60fb72f" &&
    artifact(stage5, "core.codegen-interface") === "8b9f12f552273e20905a72d6a8b59c8858a3cc97ea36010cb239e3426e61c99b",
    "wrong Stage-5 core interfaces");
  const bazel = join(rattle, "bazel");
  const build = read(join(bazel, "BUILD.bazel")).split('name = "linux_logic"')[0];
  const paths: Record<string, string> = {
    "//antt:std": "antt/lib/src", "//antt:native": "antt/lib/native/src",
    "//antt:collections": "antt/port/collections/src", "//antt:seplogic": "antt/port/seplogic/src",
    "//antt:reals": "antt/lib/reals/src", "//antt:text": "antt/lib/native-text/src",
    "//logic/linux/table": "rattle/build/call-table/src",
  };
  const flags = ["--logic-hashes", join(dir, "logic.hashes")];
  let hashes = "";
  for (const [, label, name] of build.matchAll(/^        "(\/\/(?:antt:|logic\/)[^"]+)": "(\w+)",$/gm)) {
    const folder = join(upstream, paths[label] ?? `rattle/${label.slice(2)}/src`);
    const names = files(folder);
    const h = createHash("sha256");
    const length = names.reduce((n, f) => n + statSync(join(folder, f)).size + 1, 0);
    const prefix = Buffer.alloc(8);
    prefix.writeBigUInt64LE(BigInt(length));
    h.update(prefix);
    for (const file of names) h.update(readFileSync(join(folder, file))).update("\0");
    hashes += `${name} ${h.digest("hex")} ${names.join(" ")}\n`;
    flags.push("--logic", `${name}=${folder}`);
  }
  check(sha(hashes) === "594b7a278027d0b69d339ed250c1ccbd0c09dc88aaf6ab6019e3d89fc8e5963f", "logic input drift");
  writeFileSync(flags[1], hashes);
  console.error("Checking Stage-5 logic");
  step(dir, "core", "logic", flags, 1_200_000);
  const proof = [...flags, "--checked-logic", join(dir, "core.logic"), "--untracked"];
  const core = join(rattle, "library/core");
  const specs = join(core, "specs");
  const modules = [...files(specs), "../proofs/Impls.antt", ...files(join(core, "proofs/Impls")).map(f => "../proofs/Impls/" + f)];
  console.error("Checking core contracts");
  step(dir, "core", "contracts", [...proof, "--library-crates", "core", "--max-type-depth", "2",
    ...modules.flatMap(f => ["--antt", `${f}=${join(specs, f)}`]), join(core, "src/lib.rt")], 1_200_000);
  return [...proof, "--contracts", join(dir, "core.contracts")];
}

function noOOM() {
  check(/^oom_kill 0$/m.test(readFileSync("/sys/fs/cgroup/memory.events", "utf8")), "cgroup OOM kill");
}

export function classify(c: Case, r: Result) {
  const { status, stdout, stderr } = r;
  if (status === 0) {
    success(r, "theorem");
    return "survived";
  }
  const header = "error: `" + c.fn + "` has goals that its tactic doesn't prove\n";
  const margin = " ".repeat(String(c.lines.declaration).length);
  const location = `${margin}--> src/${c.t.root}:${c.lines.declaration}:1\n`;
  const goals = [...stderr.matchAll(/^    goal ([\w-]+), line (\d+) : (.+)$/gm)];
  check(status === 1 && stdout === "" && stderr.startsWith(header + location) && stderr.trimEnd().endsWith("\nfound 1 error") &&
    !/^\s*(?:error|fatal|warning):|\bpanic(?:ked)?\b|segmentation fault|timed? ?out|out of memory|\boom\b|killed|internal error|step limit/im.test(stderr.slice(header.length)) &&
    goals.some(([, goal, line, obligation]) => goal === c.edit.goal && Number(line) >= c.lines.first &&
      Number(line) <= c.lines.last && (!c.lines.io || obligation.startsWith(c.fn + "-io-ensures-as-written "))),
    `invalid theorem result for ${c.id} ${c.edit.goal} (${status}): ${stderr.slice(0, 280)} ${goals.map(g => g[1])}`);
  return "killed_by_proof";
}

function runTarget(dir: string, proof: string[], t: Target, cases: Case[], mutant?: Case) {
  mkdirSync(dir);
  mkdirSync(join(dir, "src"));
  const source = mutant?.mutated ?? t.source;
  const root = "src/" + t.root;
  writeFileSync(join(dir, root), source);
  const { target } = t;
  function modules(folder: "specs" | "proofs") {
    mkdirSync(join(dir, folder));
    return t[folder].flatMap(({ name, text }) => {
      writeFileSync(join(dir, folder, name), text);
      return ["--antt", `${name}=${folder}/${name}`];
    });
  }
  const specs = modules("specs");
  const proofs = modules("proofs");
  dialect(dir, source, cases.map(c => witness(c, !mutant)));
  const deps = ["--interface", join(stage5, "core.interface"), "--codegen-interface", join(stage5, "core.codegen-interface")];
  const args = [...proof, "--library-crates", "core", ...deps];
  const interface_sha256 = step(dir, target, "interface", [...deps, root]);
  const bodies_sha256 = step(dir, target, "bodies", [...deps, root]);
  const contracts_sha256 = step(dir, target, "contracts", [...args, ...specs, root]);
  const theorem = target + ".theorem";
  const r = command(dir, compiler, ["theorem", "--crate-name", target, "--threads", "1", "--output", theorem,
    ...args, "--contracts", target + ".contracts", ...proofs, root]);
  noOOM();
  if (mutant) classify(mutant, r);
  else success(r, "baseline theorem");
  let verified = null;
  if (r.status === 0) {
    verified = { theorem_sha256: artifact(dir, theorem), typing_sha256: step(dir, target, "typing", [...proof, theorem]) };
  } else {
    check(!existsSync(join(dir, theorem)), "unexpected theorem output");
  }
  return { interface_sha256, bodies_sha256, contracts_sha256, verified, ...r };
}
type Evidence = ReturnType<typeof runTarget>;

function execute(p: Plan) {
  check(process.platform === "linux" && process.arch === "x64", "need Linux amd64");
  noOOM();
  const rust = command(repo, "rustc", [toolchain, "--version"]);
  check(rust.status === 0 && rust.stdout.trim() === "rustc 1.91.0-nightly (51ff89506 2025-09-02)", "wrong rustc");
  const dir = mkdtempSync(join(tmpdir(), "mutation-"));
  try {
    const proof = prepare(dir);
    const baselines = p.targets.map((t, i) => {
      console.error("Baseline", t.target);
      return runTarget(join(dir, "base-" + i), proof, t, p.cases.filter(c => c.t === t));
    });
    const mutants = p.cases.map((c, i) => {
      console.error(i + 1, c.id, c.polarity);
      return runTarget(join(dir, "case-" + i), proof, c.t, [c], c);
    });
    noOOM();
    return { baselines, mutants };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateEvidence(e: Evidence) {
  fields(e, "interface_sha256 bodies_sha256 contracts_sha256 verified status stderr stdout");
  const digest = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  check([e.interface_sha256, e.bodies_sha256, e.contracts_sha256].every(digest) &&
    typeof e.stderr === "string" && typeof e.stdout === "string", "invalid stage evidence");
  if (e.status === 0) {
    check(e.verified, "missing verified theorem");
    fields(e.verified, "theorem_sha256 typing_sha256");
    check(digest(e.verified.theorem_sha256) && digest(e.verified.typing_sha256), "bad theorem evidence");
  } else check(e.verified === null, "unexpected theorem");
}

export function receipt(p: Plan, evidence: { baselines: Evidence[]; mutants: Evidence[] }) {
  const { baselines, mutants } = evidence;
  const { targets, cases } = p;
  check(Array.isArray(baselines) && baselines.length === targets.length &&
    Array.isArray(mutants) && mutants.length === cases.length, "missing evidence");
  const inputs = targets.map(({ crate, target, build, source, specs, proofs }, i) => {
    validateEvidence(baselines[i]);
    success(baselines[i], "baseline");
    return { crate, target, build_sha256: sha(build), source_sha256: sha(source),
      spec_sha256: hash(specs), proof_sha256: hash(proofs), baseline: baselines[i] };
  });
  const results = cases.map((c, i) => {
    const e = mutants[i];
    validateEvidence(e);
    const outcome = classify(c, e);
    return { id: c.id, family: c.family, polarity: c.polarity, goal: c.edit.goal,
      mutant_sha256: c.mutant_sha256, diagnostic_sha256: sha(e.stderr), outcome, evidence: e };
  });
  const survivors = results.filter(r => r.outcome === "survived").length;
  const critical = cases.filter(c => c.critical);
  const families = [...new Set(critical.map(c => c.family))].sort();
  const functions = new Set(cases.map(c => c.id)).size;
  const criticalFunctions = new Set(critical.map(c => c.id)).size;
  const milestone = survivors === 0 && critical.length >= 72 && criticalFunctions >= 36 && families.length === 8;
  const body = {
    schema: "codedive.proof-mutation-gate.v1",
    harness_sha256: sha(read(import.meta.path)), manifest_sha256: sha(read(manifest)),
    compiler_sha256: compilerPin, rustc: toolchain, oom_kill: 0,
    source_sha256: hash(inputs.map(t => [t.crate, t.target, t.build_sha256, t.source_sha256])),
    spec_sha256: hash(inputs.map(t => t.spec_sha256)), proof_sha256: hash(inputs.map(t => t.proof_sha256)),
    mutant_sha256: hash(results.map(r => r.mutant_sha256)),
    diagnostic_sha256: hash(results.map(r => r.diagnostic_sha256)),
    total_mutants: cases.length, total_functions: functions, killed_by_proof: cases.length - survivors, survivors,
    critical_functions: criticalFunctions, critical_families: families,
    wave_1_passed: survivors === 0 && functions >= 18 && cases.length >= 36,
    milestone_72_gate_met: milestone, proof_mutation_gate_passed: milestone, inputs, results,
  };
  return { ...body, receipt_sha256: hash(body) };
}

function currentPlan() {
  return plan(JSON.parse(read(manifest)));
}

export function verifyReceipt(candidate: ReturnType<typeof receipt>) {
  const expected = receipt(currentPlan(), {
    baselines: candidate.inputs.map(t => t.baseline), mutants: candidate.results.map(r => r.evidence),
  });
  check(JSON.stringify(expected) === JSON.stringify(candidate), "receipt mismatch");
  return expected;
}

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    const floor = args.at(-1) === "--require-milestone-floor";
    if (floor) args.pop();
    check(!args.length || (args.length === 2 && args[0] === "--verify"),
      "usage: bun tools/proofs/mutation-gate.ts [--verify receipt.json] [--require-milestone-floor]");
    let result;
    if (args.length) result = verifyReceipt(JSON.parse(readFileSync(args[1], "utf8")));
    else {
      const p = currentPlan();
      result = verifyReceipt(receipt(p, execute(p)));
    }
    console.log(JSON.stringify(result));
    if (!result.wave_1_passed || (floor && !result.milestone_72_gate_met)) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "invalid run");
    process.exitCode = 2;
  }
}
