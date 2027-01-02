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
  cell: {
    admit: "timed",
    identify: "native",
    start: "overlap",
    timeout: "admitted",
    detach: "same",
    interrupt: "ready",
    callback: "native",
    waiter: "shell",
    retire: "expired",
    reset: "ready",
    reason: "fenced",
  },
  events: {
    unique: "name == \"variables\"",
    handshake: "background",
    decode: "name == \"result\"",
    route: "native",
    frame: "interrupted",
    done: "admitted",
    callback_key: "key.len() <= 1024",
    target: "cursor",
  },
  front: {
    termination: "broken",
    banner: ["version","\"\"","\"other\""],
    diagnostic: ["message","\"\"","\"other\""],
    answer: "bytes[bytes.len() - 1] != 10",
    output: "limited",
    notice: "empty",
    content: "ephemeral",
  },
  host: {
    tool: "name == \"read_file\"",
    definition: ["description","\"null\"","\"0\""],
    inline: "b != 13",
    menu: "!first",
    field: "seen",
    member: ["key","\"null\"","\"0\""],
    arguments: "tagged",
    delivery: "sensitive",
    change: "hidden",
    preview: "text.len() > 65536",
    read_result: "size > 524288",
  },
  launch: {
    private_directory: "owner == expected",
    protected: "(mode / 16) % 2 == 0",
    settings: "strict",
    unchanged: "original.cmp(private).is_eq()",
    location: "b == 0",
    image: "entries == 1",
    child: "entries == 1",
    search_path: "b == 58",
    interpreter: "trusted",
    capabilities: "denied",
    journal: ["inode","0","u64::MAX"],
    recovery: "reset",
  },
  paths: {
    ordinary: "b == 127",
    component: "matches!(part, Part::Normal)",
    admissible: "links == 1",
    relative: "absolute",
    marker: "word == \"*** Move to: \"",
    patch: "!valid",
    octal: "b > 55",
    descriptor: "fd > 3",
    readable: "flags % 4 != 1",
    observed: "named.0 == opened.0",
  },
  protocol: {
    command: "text",
    identifier: ["number","0","1"],
    prefix: ["id","\"null\"","\"0\""],
    execute: "timed",
    checkpoint: "manifest.is_some()",
    signal: ["id","\"null\"","\"0\""],
    tools: ["array","\"null\"","\"[1]\""],
    started: "native",
    ended: "lost",
    disclosure: "escaped_body",
    response: ["body","\"null\"","\"0\""],
  },
  service: {
    probe: "restored",
    alias: ["fd","0","u32::MAX"],
    acceptance: "clients >= 64",
    positions: "index >= 64",
    deadline: "delay < limit - age",
    advance: "side",
    publish: "resync",
    greeting: ["socket","\"null\"","\"0\""],
    start_loop: "managed",
  },
  side: {
    started: "initial",
    poll: "consumed >= 32",
    assistant: "error",
    native_object: ["fields","\"\"","\"null\""],
    next: "active",
    save: "pending",
  },
  transport: {
    effort: "native",
    options: "limit != 0",
    summary: ["limit","0","u64::MAX"],
    user: "native",
    header: ["model","\"null\"","\"0\""],
    envelope: "native",
    guard: "converted",
    reader: "status != 200",
    progress: "observed == 0",
    context_limit: "detail",
    rejected: ["status","0","u16::MAX"],
    finish: "calls",
  },
  turn: {
    suffix: "bytes[base + i] != key[i]",
    partial: "suffix(text.as_bytes(), key.as_bytes(), n)",
    boundary: "(b < 128) | (b >= 192)",
    publication: "signalled",
    receive: "cancelled",
    progress: "thinking_sent",
    tool_line: ["arguments","\"\"","\"other\""],
    retain_row: "marker.is_empty()",
  },
};

const src = join(import.meta.dir, "../src");
const compiler = execFileSync("rustup", ["which", "--toolchain", "nightly-2025-09-03", "rustc"], { encoding: "utf8" }).trim();
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const mutations: { name: string; module: string; from: string; to: string }[] = [];
const scratch = mkdtempSync(join(tmpdir(), "runtime-core-"));
const sources: Record<string, string> = {};

// Clause labels reach the native parser even though the Rust control strips them.
const reserved = new Set((
  "abstract as async await become box break const continue crate do dyn else enum extern false final fn for gen if impl in " +
  "let loop macro match mod move mut override priv pub ref return self static struct super trait true try type typeof " +
  "union use virtual where while yield total requires ensures spec proof proof_fn decreases invariant"
).split(" "));

function instrument(module: string, code: string) {
  for (const [, label] of code.matchAll(/^\s*(?:ensures|requires)\s+(\w+)/gm)) {
    assert(!reserved.has(label), "reserved clause label in " + module + "." + label);
  }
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
  '    let selected = *SELECT.get_or_init(|| std::env::var("RUNTIME_MUTATION").unwrap().parse().unwrap());',
  "    if selected == id { low } else if selected == id + 1 { high } else { original }",
  "}",
].join("\n");

try {
  const modules = new Set<string>();
  const instrumented = new Map<string, string>();
  const strip = (text: string) => text.replace(
    /^#!\[dialect\(Rust\)\]$|^#\[total\]$|^    (?:ensures|requires) [a-z]+ \{ .* \}$/gm, "");
  for (const file of readdirSync(src).filter(f => f.endsWith(".rt")).sort()) {
    const path = join(src, file);
    sources[file] = hash(path);
    const module = file.slice(0, -3);
    let code = readFileSync(path, "utf8");
    writeFileSync(join(scratch, module + ".rs"), strip(code));
    if (!module.endsWith("_tests")) {
      code = instrument(module, code);
      if (module !== "lib") modules.add(module);
    }
    code = strip(code);
    if (module === "lib") code += "\n" + selector + "\n";
    instrumented.set(module, code);
  }
  assert.deepEqual([...modules].sort(), Object.keys(cases).sort());
  const clean = join(scratch, "baseline");
  const root = join(scratch, "lib.rs");
  const flags = ["--edition", "2024", "-D", "warnings"];
  execFileSync(compiler, [...flags, "--crate-type", "lib", root, "-o", join(scratch, "lib.rlib")], { stdio: "inherit" });
  execFileSync(compiler, [...flags, "--test", root, "-o", clean], { stdio: "inherit" });
  const cleanHash = hash(clean);
  const plain = execFileSync(clean, ["--test-threads=1"], { encoding: "utf8", timeout: 30000 });
  assert.match(plain, /test result: ok\. [1-9]\d* passed; 0 failed/);
  for (const [name, source] of instrumented) writeFileSync(join(scratch, name + ".rs"), source);
  const bin = join(scratch, "tests");
  execFileSync(compiler, [...flags, "--test", root, "-o", bin],
    { stdio: "inherit" });
  const run = (id: number, filter: string) => spawnSync(bin, ["--test-threads=1", filter],
    { encoding: "utf8", env: { ...process.env, RUNTIME_MUTATION: String(id) }, timeout: 30000 });
  const baseline = run(0, "");
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  assert.match(baseline.stdout, /test result: ok\. [1-9]\d* passed; 0 failed/);
  const passed = (log: string) => log.split("\n").filter(line => line.startsWith("test ") && line.endsWith(" ... ok"));
  assert.deepEqual(passed(baseline.stdout), passed(plain));
  assert(mutations.length > 0);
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
  console.log(JSON.stringify({ sources, probe: hash(import.meta.path), compiler: hash(compiler), clean: cleanHash, binary: hash(bin),
    baseline: baseline.stdout.trim().split("\n").pop(), killed, total: results.length, results }, null, 2));
  assert.equal(killed, results.length);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
