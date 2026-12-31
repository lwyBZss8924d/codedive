// From a configured Linux checkout, build both libraries first. Then run
// bazel aquery --output=jsonproto //crates/codedive-oauth:oauth_pkce | bun crates/codedive-oauth/probe/mutations.ts
// Only the checked logic and core dependencies are shared. Each candidate
// gets fresh bodies, contracts and theorem outputs outside the checkout.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Each pair changes a boundary first and the result second. Scanner
// relaxations break preservation of the remaining-input invariant.
type Edit = [string, string, "loop-b-preserved"?];
type Obligation = { fn: string, id: string };
type Pair = [string, Edit, Edit];
const s256 = "base64url(&digest(&compress(&schedule(verifier))))";
const pkce: Pair[] = [
    ["symbol", ["n < 26", "n <= 26"], ["b'-'", "b'+'"]],
    ["base64url", ["0..43usize", "0..42usize"], ["\n    encoded\n", "\n    encoded[42] = b'=';\n    encoded\n"]],
    ["block", ["0..10usize", "0..9usize"], ["w[15] = 344", "w[15] = 43"]],
    ["schedule", ["16..64usize", "16..63usize"], ["\n    w\n", "\n    w[63] = w[62];\n    w\n"]],
    ["compress", ["0..64usize", "0..63usize"], ["\n    state\n", "\n    state[7] = state[6];\n    state\n"]],
    ["digest", ["0..32usize", "0..31usize"], ["\n    out\n", "\n    out[31] = out[30];\n    out\n"]],
    ["challenge", [s256, "let mut v = *verifier;\n    v[42] = 0;\n    base64url(&digest(&compress(&schedule(&v))))"],
        [s256, "let mut hash = digest(&compress(&schedule(verifier)));\n    hash[0] = hash[1];\n    base64url(&hash)"]],
];
const policy: Pair[] = [
    ["grant_expiry", ["end <= now", "end < now"], ["Some(end as u64)", "Some(issued)"]],
    ["reusable", ["at < issued", "at < issued && !renewable"], ["!needs_refresh(", "needs_refresh("]],
    ["needs_refresh", [">= expires", "> expires"], ["(skew as u128)", "(skew as u128) * 2"]],
    ["valid_state", ["expected.cmp(received).is_eq()", "(expected.cmp(received).is_eq() | received.is_empty())"],
        ["& expected.cmp", "& !expected.cmp"]],
    ["redirect", ["code_len == 0", "(code_len == 0) & error"], ["Redirect::Denied", "Redirect::Accept"]],
    ["alphanumeric", ["b <= b'9'", "b <= b':'"], ["b >= b'A'", "b >= b'a'"]],
    ["reserved", ['\n        | key.cmp("accept").is_eq()', ''], ['key.cmp("host")', '!key.cmp("host")']],
    ["callback_path", ["root | (dots", "(root & start) | (dots", "loop-b-preserved"],
        ["!start & (dots", "start & (dots"]],
    ["target", ["b < 33", "b < 32", "loop-b-preserved"], ["\n    true\n", "\n    false\n"]],
    ["query_bytes", ["b < 33", "b < 32", "loop-b-preserved"], ["\n    true\n", "\n    false\n"]],
    ["header_size", ["next > 8192", "next > 8193"], ["Some(next as usize)", "Some(used)"]],
    ["header_bytes", ["b < 32", "b < 31", "loop-b-preserved"], ["\n    true\n", "\n    false\n"]],
    ["bearer", ["padding | !", "(padding & !seen) | !", "loop-b-preserved"], ["\n    seen\n", "\n    !seen\n"]],
    ["loopback", ['host.cmp("localhost").is_eq()', '(host.cmp("localhost").is_eq() | host.cmp("0.0.0.0").is_eq())'],
        ['Some("[::1]")', 'Some("127.0.0.1")']],
];

const base = resolve(import.meta.dir, "..");
const bin = realpathSync("bazel-bin");
const cwd = resolve(bin, "../../..");
const tool = join(bin, "external/rattle+");
const compiler = join(tool, "rattle");
const core = join(tool, "library/core/core");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const query = JSON.parse(readFileSync(0, "utf8"));
const args: string[] = query.actions.find((a: { mnemonic: string }) => a.mnemonic === "RattleTheorem").arguments;
const logic: string[] = [];
for (let i = 0; i < args.length; ++i) {
    if (args[i] === "--logic") logic.push("--logic", args[++i]);
}
if (!logic.length) throw Error("missing logic roots");
logic.push("--logic-hashes", join(tool, "bazel/logic.hashes"), "--checked-logic", join(tool, "bazel/checked_logic"));

function mutate(text: string, fn: string, [before, after]: Edit) {
    const start = text.indexOf("fn " + fn + "(");
    const left = text.indexOf("\n{\n", start);
    const right = text.indexOf("\n}", left);
    const body = text.slice(left, right + 1);
    if (start < 0 || left < 0 || right < 0 || before === after || body.split(before).length !== 2) {
        throw Error("expected exactly one body edit in " + fn);
    }
    return text.slice(0, left) + body.replace(before, after) + text.slice(right + 1);
}

function run(argv: string[], reject?: Obligation) {
    const p = Bun.spawnSync(argv, { cwd, timeout: 90000, stdout: "pipe", stderr: "pipe" });
    const log = p.stdout.toString() + p.stderr.toString();
    const fail = () => { throw Error(argv[1] + " failed acceptance for " + (reject?.fn ?? "baseline") + "\n" + log); };
    if (p.signalCode || /warning:|resource limit|out of memory|timed out|step limit|axiom|unproved module/i.test(log)) fail();
    if (!reject) {
        if (p.exitCode !== 0 || /^error:/m.test(log)) fail();
        return;
    }
    const errors = log.match(/^error: .*$/gm) ?? [];
    const goals = [...log.matchAll(/^    goal ([^,]+), line (\d+) : ([^\n]+)/gm)];
    const { fn, id } = reject;
    const expected = id === "returns" ? fn + "-io-ensures-as-written " : fn + ".loop-b ";
    if (p.exitCode !== 1 || errors.length !== 1 ||
        errors[0] !== "error: `" + fn + "` has goals that its tactic doesn't prove" ||
        goals.length !== 1 || goals[0][1] !== id || !goals[0][3].startsWith(expected)) fail();
    console.error(log);
    return { exit: p.exitCode, goals: goals.map(([, id, line]) => [id, Number(line)]), diagnostic: sha(log) };
}

function check(crate: string, dir: string, text: string, goal?: Obligation) {
    const out = mkdtempSync(join(tmpdir(), crate + "-"));
    try {
        const path = join(out, crate);
        writeFileSync(path + ".rt", text);
        // Rust checks only the executable dialect. Stage-5 always reads the original contracts.
        writeFileSync(path + ".rs", text.replace(/^(?:#!\[targets\(.*\)\]|#\[total\]|    ensures .* \})$/gm, ""));
        run(["rustc", "+nightly-2025-09-03", "--edition=2024", "-D", "warnings", "--crate-type=lib",
            "--emit=metadata", path + ".rs", "-o", path + ".rmeta"]);
        const step = (name: string, flags: string[], reject?: Obligation) =>
            run([compiler, name, "--crate-name", crate, "--threads", "2", "--output", path + "." + name, ...flags], reject);
        const intf = ["--interface", core + ".rti", "--codegen-interface", core + ".rtc"];
        step("interface", [...intf, "--codegen-output", path + ".rtc", path + ".rt"]);
        step("bodies", [...intf, "--export-output", path + ".rtg", path + ".rt"]);
        step("object", [path + ".bodies", core + ".rtg"]);
        const common = [...logic, "--interface", core + ".rti", "--contracts", core + ".contracts"];
        step("contracts", ["--library-crates", "core", ...common, "--antt", "Lib.antt=" + dir + "/specs/Lib.antt",
            "--untracked", path + ".rt"]);
        const verdict = step("theorem", [...common, "--contracts", path + ".contracts",
            "--antt", "Lib.antt=" + dir + "/proofs/Lib.antt", "--antt", "Invariants.antt=" + dir + "/proofs/Invariants.antt",
            "--untracked", path + ".rt"], goal);
        if (!goal) step("typing", [...logic, "--contracts", core + ".contracts", path + ".theorem"]);
        return { source: sha(text), dialect: true, bodies: true, contracts: true,
            theorem: verdict ?? { exit: 0, typing: true, hash: sha(readFileSync(path + ".theorem")) } };
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
}

function verify(crate: string, dir: string, root: string, pairs: Pair[]) {
    const text = readFileSync(join(dir, root), "utf8");
    const functions = [...text.matchAll(/^#\[total\]\n(?:pub )?fn (\w+)\(/gm)].map(m => m[1]);
    if (functions.length !== pairs.length || functions.some(fn => !pairs.some(([name]) => name === fn))) {
        throw Error("mutation coverage differs from the total functions in " + crate);
    }
    const inputs = ["BUILD.bazel", "specs/Lib.antt", "proofs/Lib.antt", "proofs/Invariants.antt"];
    const hashes = Object.fromEntries(inputs.map(file => [file, sha(readFileSync(join(dir, file)))]));
    const baseline = check(crate, dir, text);
    console.error(crate + " baseline passed");
    const refused = pairs.flatMap(([fn, boundary, result]) => [boundary, result].map((edit, i) => {
        const polarity = i === 0 ? "boundary" : "result";
        const proof = check(crate, dir, mutate(text, fn, edit), { fn, id: edit[2] ?? "returns" });
        console.error("REFUSED", fn, polarity);
        return { fn, polarity, ...proof };
    }));
    return { crate, hashes, baseline, refused };
}

const count = new Set([...policy, ...pkce].map(([fn]) => fn)).size;
if (count < 5 || count !== policy.length + pkce.length) throw Error("incomplete or repeated contract pair");
const checks = [
    verify("oauth_pkce", base, "src/pkce.rt", pkce),
    verify("oauth_policy", join(base, "policy"), "src/lib.rt", policy),
];
const receipt = { compiler: sha(readFileSync(compiler)), runner: sha(readFileSync(import.meta.path)), checks };
console.log(JSON.stringify({ sha256: sha(JSON.stringify(receipt)), receipt }));
