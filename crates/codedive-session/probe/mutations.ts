// From the Linux checkout after building session_policy and tui_policy:
// bazel aquery --output=jsonproto //crates/codedive-session/policy:session_policy | bun crates/codedive-session/probe/mutations.ts
// The query supplies the pinned logic roots. Only the compiler, checked logic
// and library dependencies are reused. Every body gets fresh proof outputs.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Edit = [string, string, string?];
type Pair = [string, Edit, Edit];
const session: Pair[] = [
    ["link", ["parent >= child", "parent > child"], ["Some(parent)", "Some(child)"]],
    ["walk", ["index == wanted", "(index == wanted) | ((wanted == 0) & (parent < index))", "loop-parent-preserved"],
        ["chain.push(index - 1)", "chain.push(index)", "loop-parent-preserved"]],
    ["owns", ["start == Some(generation)", "start.is_none() | (start == Some(generation))"], ["pid == worker", "pid != worker"]],
    ["tail_bytes", ["size > 268435456", "size > 268435457"], ["Some(size)", "Some(end)"]],
    ["retain", ["used > suffix", "(used > suffix) & complete", "returns-then-complete-used"],
        ["Some(keep as u64)", "Some(committed)"]],
    ["checkpoint", ["recorded.len() == 64", "recorded.len() >= 63"], ["recorded.cmp", "!recorded.cmp"]],
    ["ticket", ["count < 32", "count <= 32"], ["turn <= slot", "turn > slot"]],
    ["rank", ["position < listed", "(position < listed) | (position == usize::MAX)"], ["{ 0 } else { 1 }", "{ 1 } else { 0 }"]],
    ["parked", ["requested &", "requested |"], ["requested &", "!requested &"]],
    ["revision", ["next <= slot", "next < slot"], ["Some(next)", "Some(slot)"]],
];
const tui: Pair[] = [
    ["boundary", ["byte < 128", "byte <= 128"], ["byte >= 192", "byte < 192"]],
    ["clamp", ["if boundary(text, pos)", "if boundary(text, pos) || pos == 1", "returns-then-pos-eq1"],
        ["return pos;", "return target;", "returns-then-boundary"]],
    ["advance", ["if !boundary(text, at)", "if !boundary(text, at) && at >= text.len()"], ["Some(end)", "Some(at)"]],
    ["window", ["(anchor == cursor)", "((anchor == cursor) & (cursor == 0))"], ["Some((cursor, anchor))", "Some((anchor, cursor))"]],
];

const bin = realpathSync("bazel-bin");
const cwd = resolve(bin, "../../..");
const tool = join(bin, "external/rattle+");
const compiler = join(tool, "rattle");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const query = JSON.parse(readFileSync(0, "utf8"));
const args: string[] = query.actions.find((a: { mnemonic: string }) => a.mnemonic === "RattleTheorem").arguments;
const logic: string[] = [];
for (let i = 0; i < args.length; ++i) {
    if (args[i] === "--logic") logic.push("--logic", args[++i]);
}
if (!logic.length) throw Error("no theorem logic roots");
logic.push("--logic-hashes", join(tool, "bazel/logic.hashes"), "--checked-logic", join(tool, "bazel/checked_logic"));

function mutate(source: string, fn: string, [before, after]: Edit) {
    const start = source.indexOf("fn " + fn + "(");
    const left = source.indexOf("\n{\n", start);
    const right = source.indexOf("\n}", left);
    const body = source.slice(left, right);
    if (start < 0 || left < 0 || right < 0 || before === after || body.split(before).length !== 2) {
        throw Error("expected exactly one body edit in " + fn);
    }
    return source.slice(0, left) + body.replace(before, after) + source.slice(right);
}

type Refusal = { fn: string, goal: string, clause: string, spec: string };
function run(argv: string[], refusal?: Refusal) {
    const p = Bun.spawnSync(argv, { cwd, timeout: 90000, stdout: "pipe", stderr: "pipe" });
    const log = p.stdout.toString() + p.stderr.toString();
    const fail = () => { throw Error(argv[1] + " unexpected verdict for " + (refusal?.fn ?? "baseline") + "\n" + log); };
    if (p.signalCode || /warning:|resource limit|out of memory|timed out|step limit|broke off|own limit|axiom|unproved module/i.test(log)) fail();
    if (!refusal) {
        if (p.exitCode !== 0 || /^error:/m.test(log)) fail();
        return;
    }
    const { fn, goal, clause, spec } = refusal;
    const errors = log.match(/^error: .*$/gm) ?? [];
    const goals = [...log.matchAll(/^    goal ([^,]+), line (\d+) : ([^\n]+)/gm)];
    if (p.exitCode !== 1 || errors.length !== 1 || !/^found 1 error$/m.test(log) || goals.length !== 1 ||
        errors[0] !== "error: `" + fn + "` has goals that its tactic doesn't prove") fail();
    const [, id, line, obligation] = goals[0];
    if (goal.startsWith("returns")) {
        const tag = "-clause-" + clause;
        if (!id.includes(tag) || id.replace(tag, "") !== goal || !obligation.includes("specs." + spec + " ")) fail();
    } else if (id !== goal || !obligation.startsWith(fn + ".loop-parent ")) fail();
    console.error(log);
    return { exit: 1, goal: id, line: Number(line), diagnostic: sha(log) };
}

function check(unit: string, dir: string, text: string, refusal?: Refusal) {
    const crate = unit + "_policy";
    const out = mkdtempSync(join(tmpdir(), crate + "-"));
    try {
        const path = join(out, crate);
        writeFileSync(path + ".rt", text);
        writeFileSync(path + ".rs", text.replace(/^(?:#\[total\]|    ensures .* \})$/gm, ""));
        run(["rustc", "+nightly-2025-09-03", "--edition=2024", "-D", "warnings", "--crate-type=lib",
            "--emit=metadata", path + ".rs", "-o", path + ".rmeta"]);
        const step = (name: string, flags: string[], reject?: Refusal) =>
            run([compiler, name, "--crate-name", crate, "--threads", "2", "--output", path + "." + name, ...flags], reject);
        const libs = unit === "session" ? ["core", "os", "access", "global", "alloc", "heap", "std"] : ["core"];
        const lib = (name: string) => join(tool, "library", name, name);
        const direct = libs.filter(name => name === "core" || name === "std");
        const interfaces = direct.flatMap(name => ["--interface", lib(name) + ".rti"]);
        const codegen = direct.flatMap(name => ["--codegen-interface", lib(name) + ".rtc"]);
        const contracts = libs.flatMap(name => ["--contracts", lib(name) + ".contracts"]);
        step("interface", [...interfaces, ...codegen, "--codegen-output", path + ".rtc", path + ".rt"]);
        step("bodies", [...interfaces, ...codegen, "--export-output", path + ".rtg", path + ".rt"]);
        step("object", [path + ".bodies", ...libs.map(name => lib(name) + ".rtg")]);
        const common = [...logic, ...interfaces, ...contracts];
        step("contracts", ["--library-crates", libs.join(","), ...common,
            "--antt", "Lib.antt=" + dir + "/specs/Lib.antt", "--untracked", path + ".rt"]);
        const verdict = step("theorem", [...common, "--contracts", path + ".contracts",
            "--antt", "Lib.antt=" + dir + "/proofs/Lib.antt", "--antt", "Invariants.antt=" + dir + "/proofs/Invariants.antt",
            "--untracked", path + ".rt"], refusal);
        if (refusal && existsSync(path + ".theorem")) throw Error("refusal produced a theorem");
        if (!refusal) step("typing", [...logic, ...contracts, path + ".theorem"]);
        const hash = (step: string) => sha(readFileSync(path + "." + step));
        return { source: sha(text), dialect: hash("rmeta"), bodies: hash("bodies"), object: hash("object"),
            contracts: hash("contracts"), theorem: verdict ?? { exit: 0, typing: hash("typing"), hash: hash("theorem") } };
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
}

function verify(unit: string, pairs: Pair[]) {
    const dir = resolve("crates/codedive-" + unit, "policy");
    const text = readFileSync(join(dir, "src/lib.rt"), "utf8");
    const functions = [...text.matchAll(/^#\[total\]\n(?:pub )?fn (\w+)\(/gm)].map(m => m[1]);
    if (functions.length !== pairs.length || functions.some(fn => !pairs.some(([name]) => name === fn))) {
        throw Error("missing or repeated mutation pair for " + unit);
    }
    const files = ["BUILD.bazel", "specs/Lib.antt", "proofs/Lib.antt", "proofs/Invariants.antt"];
    const hashes = Object.fromEntries(files.map(file => [file, sha(readFileSync(join(dir, file)))]));
    const baseline = check(unit, dir, text);
    console.error(unit, "baseline passed");
    const refused = pairs.flatMap(([fn, boundary, result]) => [boundary, result].map((edit, i) => {
        const polarity = i === 0 ? "guard" : "result";
        const header = text.slice(text.indexOf("fn " + fn + "(")).split("\n{\n", 1)[0];
        const names = header.match(/ensures (\w+) \{ .*?specs\.(\w+)/);
        if (!names) throw Error("missing named contract for " + fn);
        const proof = check(unit, dir, mutate(text, fn, edit),
            { fn, goal: edit[2] ?? "returns", clause: names[1], spec: names[2] });
        console.error("REFUSED", fn, polarity);
        return { fn, polarity, ...proof };
    }));
    return { unit, hashes, baseline, refused };
}

if (session.length < 4 || tui.length < 3) throw Error("insufficient policy coverage");
const checks = [verify("session", session), verify("tui", tui)];
const receipt = { compiler: sha(readFileSync(compiler)), runner: sha(readFileSync(import.meta.path)), checks };
console.log(JSON.stringify({ sha256: sha(JSON.stringify(receipt)), receipt }));
