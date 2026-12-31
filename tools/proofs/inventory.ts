// This checks source attribution and budgets. Only a Stage-5 build checks theorems.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type Sources = Map<string, string>;
type Rule = { kind: string; pkg: string; label: string; proved?: boolean; files: string[]; crate?: string };
const wire = "//crates/codedive-wire-spec:codedive_wire_spec";
type Adapter = {
  target: string; effect: "os" | "ffi" | "probe" | "test"; reason: string;
  kernel: string; oracle: string; maxLoc: number; ffiModules?: string[];
};
type GlueCounts = { glueLoc: number; nonTestLoc: number };
export type Inventory = {
  version: number; glueRatchet: GlueCounts; proved: Record<string, string[]>; adapters: Adapter[];
  support: Record<string, string>;
};

export const root = resolve(import.meta.dir, "../..");
export function inputs(base = root): Sources {
  const files: Sources = new Map();
  function walk(dir: string) {
    for (const entry of readdirSync(join(base, dir), { withFileTypes: true })) {
      const file = dir + "/" + entry.name;
      if (entry.isSymbolicLink()) throw Error("symlink in crate tree");
      if (entry.isDirectory()) walk(file);
      else if (/\.(rt|antt)$|\/BUILD\.bazel$/.test(file)) files.set(file, readFileSync(join(base, file), "utf8"));
      else if (entry.name === "BUILD") throw Error("use BUILD.bazel");
    }
  }
  walk("crates");
  return files;
}

// Accept the repository's literal BUILD subset. Reject aliases, macros, selects,
// computed fields and unexpected syntax instead of silently missing a target.
function parse(file: string, text: string, paths: string[]): Rule[] {
  const pkg = dirname(file);
  const fail = (reason: string): never => { throw Error(file + " " + reason); };
  const tokens = (text.match(/#[^\n]*|"[^"\\\n]*"|'[^'\\\n]*'|\w+|[^\s]/g) ?? [])
    .filter(t => !t.startsWith("#"));
  let i = 0;
  const take = (expected: string) => {
    if (tokens[i++] !== expected) fail("expected " + expected);
  };
  const literal = (): string => {
    const s = tokens[i++];
    if (!s || !/^["']/.test(s)) fail("expected literal string");
    return s.slice(1, -1);
  };
  const list = (close: string) => {
    const items: string[] = [];
    while (tokens[i] !== close) {
      items.push(literal());
      if (tokens[i] !== close) take(",");
    }
    take(close);
    return items;
  };
  const rules: Rule[] = [];
  const loads = new Set(["genrule"]);
  while (i < tokens.length) {
    const kind = tokens[i++];
    take("(");
    if (kind === "load") {
      const [module, ...symbols] = list(")");
      for (const symbol of symbols) {
        if (!(module === "@rattle//bazel:rules.bzl" && /^rattle_(library|binary|test)$/.test(symbol)) &&
            !(module === "@rules_cc//cc:cc_library.bzl" && symbol === "cc_library")) fail("unsupported load");
        loads.add(symbol);
      }
      continue;
    }
    if (!loads.has(kind)) fail("unsupported rule " + kind);
    const attrs: Record<string, unknown> = Object.create(null);
    while (tokens[i] !== ")") {
      const key = tokens[i++];
      if (!/^\w+$/.test(key) || key in attrs) fail("invalid or duplicate attribute " + key);
      if (/^(axioms?|unproved(_tests)?)$/.test(key)) fail("forbidden " + key);
      take("=");
      const value = tokens[i];
      if (value === "[") {
        take("[");
        attrs[key] = list("]");
      } else if (value === "True" || value === "False") {
        attrs[key] = tokens[i++] === "True";
      } else if (/^\d+$/.test(value)) {
        attrs[key] = Number(tokens[i++]);
        while (tokens[i] === "*") {
          take("*");
          if (!/^\d+$/.test(tokens[i++])) fail("invalid size");
        }
      } else attrs[key] = literal();
      if (tokens[i] !== ")") take(",");
    }
    take(")");
    if (typeof attrs.name !== "string" || !/^\w+$/.test(attrs.name)) fail("invalid name");
    const label = "//" + pkg + ":" + attrs.name;
    const rule: Rule = { kind, pkg, label, files: [] };
    if (kind.startsWith("rattle_")) {
      if (typeof attrs.proved !== "boolean") fail(label + " needs explicit proved = True or False");
      rule.proved = attrs.proved as boolean;
      if (label === wire && ("proofs" in attrs || "specs" in attrs)) fail("wire requires default proof inputs");
      if (kind === "rattle_test") {
        if (typeof attrs.crate !== "string" || !attrs.crate.startsWith(":") || "srcs" in attrs) fail("test crate");
        rule.crate = "//" + pkg + attrs.crate;
      } else {
        const sources = attrs.srcs ?? paths.filter(p => p.startsWith(pkg + "/src/")).map(p => p.slice(pkg.length + 1));
        if (!Array.isArray(sources)) fail("expected literal srcs");
        for (const src of sources as string[]) {
          if (src === ":check_linux_abi" && pkg === "crates/codedive-sys") continue;
          const path = pkg + "/" + src;
          if (!src.endsWith(".rt") || !paths.includes(path) || rule.files.includes(path)) fail("invalid srcs " + label);
          rule.files.push(path);
        }
        const entry = attrs.root ?? (kind === "rattle_binary" ? "src/main.rt" : "src/lib.rt");
        if (!rule.files.includes(pkg + "/" + entry)) fail("root outside srcs " + label);
      }
    }
    rules.push(rule);
  }
  if (!rules.length) fail("no targets");
  return rules;
}

export function discover(files: Sources) {
  const paths = [...files.keys()];
  const targets = new Map<string, Rule>();
  for (const [file, text] of files) {
    const escape = /\b(axioms?|unproved)\b/;
    if (file.endsWith(".rt") && escape.test(text) && escape.test(codeOnly(text))) {
      throw Error(file + " forbidden proof escape");
    }
    if (file.endsWith(".antt") && /\b(axioms?|unproved)\b/.test(text.replace(/--.*/g, ""))) {
      throw Error(file + " forbidden assumption");
    }
    if (!file.endsWith("/BUILD.bazel")) continue;
    for (const rule of parse(file, text, paths.filter(p => p.endsWith(".rt")))) {
      if (targets.has(rule.label)) throw Error("duplicate target " + rule.label);
      targets.set(rule.label, rule);
    }
  }
  for (const target of targets.values()) {
    if (!target.crate) continue;
    const parent = targets.get(target.crate);
    if (!parent || parent.crate || parent.proved === undefined || (target.proved && !parent.proved)) {
      throw Error("invalid tested crate " + target.label);
    }
    target.files = parent.files;
  }
  if (!targets.size) throw Error("no builds");
  return targets;
}

// Keep line boundaries while masking comments and strings, so sample code
// inside a fixture cannot mark a file as an FFI adapter or a test module.
function codeOnly(source: string) {
  const token = /\/\/[^\n]*|\/\*|b?r(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^'\\\n])'/g;
  let code = "", start = 0;
  for (let match; (match = token.exec(source));) {
    if (match[0] === "/*") {
      // Block comments nest. Text after an inner */ is still a comment.
      const boundary = /\/\*|\*\//g;
      boundary.lastIndex = token.lastIndex;
      for (let depth = 1; depth;) {
        const marker = boundary.exec(source);
        if (!marker) throw Error("unterminated block comment");
        depth += marker[0] === "/*" ? 1 : -1;
      }
      token.lastIndex = boundary.lastIndex;
    }
    code += source.slice(start, match.index) + (match[0].startsWith("/") ? " " : "literal");
    code += source.slice(match.index, token.lastIndex).replace(/[^\n]/g, "");
    start = token.lastIndex;
  }
  return code + source.slice(start);
}

// Production LOC counts each BUILD-owned source once. Test-only files are
// identified by their module declarations, including nested editor modules.
// The crate dialect uses top-level, unindented items with bare #[cfg(test)].
function production(files: Sources): Sources {
  const code: Sources = new Map();
  const tests = new Set<string>();
  for (const [path, source] of files) {
    if (!path.endsWith(".rt")) continue;
    const lines = codeOnly(source).split("\n");
    const keep = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/^#\[(?:cfg\(test\)|test)\]\s*$/.test(lines[i])) {
        if (lines[i].trim()) keep.push(lines[i]);
        continue;
      }
      if (lines[i + 1] === "#[test]") i++;
      const item = lines[++i];
      const mod = /^mod (\w+);$/.exec(item);
      if (mod) {
        const dir = /\/(lib|main)\.rt$/.test(path) ? dirname(path) : path.slice(0, -3);
        tests.add(dir + "/" + mod[1] + ".rt");
      } else {
        if (!/^(mod|impl|fn) \w+.*\{/.test(item)) throw Error(path + " unsupported test item");
        if (!item.endsWith("}")) {
          while (++i < lines.length && !/^}\s*$/.test(lines[i])) {}
          if (i === lines.length) throw Error(path + " unterminated test item");
        }
      }
    }
    if (keep.length) code.set(path, keep.join("\n"));
  }
  for (const path of tests) code.delete(path);
  return code;
}

// Audited libc and OpenSSL numbers and masks, scoped to their defining module.
// An integer type alone would also exclude queue limits, deadlines and protocol tags.
const abiConstants: Record<string, string> = {
  "crates/codedive-sys/src/guard.rt":
    "INPUT OUTPUT HUP INT QUIT KILL RESUMED TERM CHLD CONT STOP TSTP TTIN TTOU " +
    "SIG_BLOCK SIG_SETMASK NOHANG_STOPPED TCIFLUSH SPAWN_SIGNALS",
  "crates/codedive-sys/src/spawn.rt":
    "SETPGROUP SETSIGDEF SETSIGMASK SETSID F_GETFD F_GETFL F_SETFL F_DUPFD_CLOEXEC O_NONBLOCK " +
    "ESRCH EINTR ECHILD SIGKILL SIGTERM SIGCHLD SIGSTOP PR_SET_CHILD_SUBREAPER SYS_PIDFD_OPEN " +
    "P_PID WNOHANG WEXITED WNOWAIT SIGINFO_PID_WORD",
  "crates/codedive-sys/src/terminal.rt":
    "NCCS VTIME VMIN TCSANOW RAW_LOCAL_MASK TIOCGWINSZ FIONREAD F_DUPFD_CLOEXEC " +
    "POLLIN POLLOUT POLLERR POLLHUP POLLNVAL END",
  "crates/codedive-tls/src/lib.rt":
    "TLS12 TLS13 MIN_VERSION MAX_VERSION SNI VERIFY_PEER ALWAYS_CHECK_SUBJECT NO_PARTIAL_WILDCARDS " +
    "NEVER_CHECK_SUBJECT HOSTNAME_MISMATCH IP_ADDRESS_MISMATCH WANT_READ WANT_WRITE ZERO_RETURN",
};

// Production has already masked comments and literals and removed tests.
// Match delimiters before walking items so multiline signatures, array lengths,
// nested blocks and multiple items on one line have the same boundaries.
function ffiLines(file: string, code: string): number {
  const tokens: string[] = [], lines: number[] = [], close: number[] = [], stack: number[] = [];
  function unsupported(): never { throw Error("unsupported FFI exemption " + file); }
  for (const [line, text] of code.split("\n").entries()) {
    for (const token of text.match(/\w+|\S/g) ?? []) {
      const index = tokens.length;
      if ("([{".includes(token)) stack.push(index);
      if (")]}".includes(token)) {
        const open = stack.pop();
        if (open === undefined || "([{".indexOf(tokens[open]) !== ")]}".indexOf(token)) unsupported();
        close[open] = index;
      }
      tokens.push(token);
      lines.push(line);
    }
  }
  if (stack.length) unsupported();

  const exempt = new Array<boolean>(tokens.length).fill(false);
  const names = new Set(abiConstants[file]?.split(" "));
  const constants = new Map<string, [number, number]>();

  function rawConstant(i: number, end: number) {
    if (!names.has(tokens[i + 1]) || tokens[i + 2] !== ":" || tokens[i + 4] !== "=" ||
        !/^(i32|usize|c_(short|int|uint|long|ulong))$/.test(tokens[i + 3])) return false;
    const value = tokens.slice(i + 5, end);
    return value.length % 2 === 1 && value.every((token, n) =>
      n % 2 ? token === "|" : /^(0x[\da-fA-F_]+|\d[\d_]*)$/.test(token) || names.has(token));
  }

  // A nested function or a macro's token tree cannot establish that the
  // enclosing function performs a foreign operation.
  function directBinding(first: number, end: number) {
    let direct = false;
    for (let i = first; i < end; i++) {
      if (tokens[i] === "!" && /^\w+$/.test(tokens[i - 1]) && close[i + 1]) {
        i = close[i + 1];
      } else if (tokens[i] === "extern") {
        const body = tokens[i + 1] === "literal" ? i + 2 : i + 1;
        if (tokens[body] === "{") {
          direct = true;
          i = close[body];
        }
      } else if (tokens[i] === "fn" && /^\w+$/.test(tokens[i + 1])) {
        return false;
      } else if (tokens[i] === "unsafe" && tokens[i + 1] === "{") direct = true;
    }
    return direct;
  }

  function items(first: number, end: number, inImpl = false): boolean {
    let binding = false;
    for (let start = first; start < end;) {
      if (tokens[start] === "#" && tokens[start + 1] === "!" && tokens[start + 2] === "[") {
        start = close[start + 2] + 1;
        continue;
      }
      let i = start, reprC = false;
      while (tokens[i] === "#" && tokens[i + 1] === "[") {
        const last = close[i + 1];
        if (tokens.slice(i + 2, last).join("") === "repr(C)") reprC = true;
        i = last + 1;
      }
      if (tokens[i] === "pub") i = tokens[i + 1] === "(" ? close[i + 1] + 1 : i + 1;
      if (tokens[i] === "const" && ["unsafe", "extern", "fn"].includes(tokens[i + 1])) i++;
      if (tokens[i] === "async") i++;
      if (tokens[i] === "unsafe") i++;
      const foreign = tokens[i] === "extern";
      if (foreign) i += tokens[i + 1] === "literal" ? 2 : 1;
      const kind = tokens[i];
      let body = i;
      while (body < end && tokens[body] !== "{" && tokens[body] !== ";") {
        body = (close[body] ?? body) + 1;
      }
      if (body >= end) unsupported();
      const block = tokens[body] === "{";
      const next = block ? close[body] + 1 : body + 1;
      if (block && kind === "impl") {
        // Only the impl header and braces are shared. Classify every method
        // separately, including safe methods between two foreign adapters.
        if (items(body + 1, next - 1, true)) {
          exempt.fill(true, start, body + 1);
          exempt[next - 1] = true;
          binding = true;
        }
      } else if (block && ((foreign && kind === "{") ||
                 (kind === "fn" && (foreign || directBinding(body + 1, next - 1))))) {
        exempt.fill(true, start, next);
        binding = true;
      } else if (reprC && ["struct", "union", "enum"].includes(kind)) {
        exempt.fill(true, start, next);
      } else if (!inImpl && !block && kind === "const" && rawConstant(i, body)) {
        constants.set(tokens[i + 1], [start, next]);
      }
      start = next;
    }
    return binding;
  }
  if (!items(0, tokens.length)) unsupported();

  // Only follow constant references from binding items, including flag masks.
  function use(name: string) {
    const range = constants.get(name);
    if (!range) return;
    constants.delete(name);
    exempt.fill(true, ...range);
    for (let i = range[0]; i < range[1]; i++) use(tokens[i]);
  }
  tokens.forEach((t, i) => { if (exempt[i]) use(t); });
  // A line shared with any ordinary item is glue. Never subtract it twice.
  const glue = new Set(lines.filter((_, i) => !exempt[i]));
  return new Set(lines).size - glue.size;
}

// Keep both the absolute line count and the exact fraction from increasing.
// The milestone is a separate whole-line limit, even when CI passes the ratchet.
export function glueBudget({ glueLoc, nonTestLoc }: GlueCounts, limit: GlueCounts) {
  if (!nonTestLoc || !Number.isSafeInteger(limit?.glueLoc) || !Number.isSafeInteger(limit.nonTestLoc) ||
      limit.glueLoc < 0 || limit.nonTestLoc <= 0 || limit.glueLoc > limit.nonTestLoc) {
    throw Error("invalid glue ratchet");
  }
  if (glueLoc > limit.glueLoc || BigInt(glueLoc) * BigInt(limit.nonTestLoc) > BigInt(limit.glueLoc) * BigInt(nonTestLoc)) {
    throw Error(`glue exceeds ratchet ${glueLoc}/${nonTestLoc} vs ${limit.glueLoc}/${limit.nonTestLoc}`);
  }
  const max = Number(BigInt(nonTestLoc) * 15n / 100n);
  return {
    gluePercent: glueLoc * 100 / nonTestLoc,
    milestone_15pct_gate_met: glueLoc <= max,
    outstanding_excess_lines: Math.max(0, glueLoc - max),
  };
}

// Static guard against accidentally deleting proof inputs between Stage-5 runs.
// The actual verdict still comes from the compiler, never this syntax check.
function checkKernel(files: Sources, code: Sources, t: Rule | undefined) {
  const pkg = "crates/codedive-wire-spec";
  const lib = pkg + "/src/lib.rt";
  if (!t?.proved || !t.files.includes(lib)) throw Error("missing proved wire kernel");
  const text = code.get(lib) ?? "";
  const declarations = [...text.matchAll(/^(?:pub )?fn (\w+)/gm)];
  const contracts = [...text.matchAll(/^#\[total\]\n(?:pub )?fn (\w+)[^{}]*\n    ensures \w+ \{[^}]+\}/gm)];
  if (contracts.length < 20 || contracts.length !== declarations.length) throw Error("expected total wire contracts");
  const antt = (path: string) => files.get(pkg + "/" + path)?.replace(/--.*/g, "") ?? "";
  const model = antt("specs/Lib.antt");
  const invariants = antt("proofs/Invariants.antt");
  if (!/\bdefault_tactic\b/.test(antt("proofs/Lib.antt")) ||
      !/decode-given/.test(invariants) || !/frame-given/.test(invariants) ||
      !/\bLookup\b/.test(model) || !/\bFramed\b/.test(model)) throw Error("missing wire proof inputs");
}

export function validate(files: Sources, inventory: Inventory) {
  if (inventory.version !== 1 || !Array.isArray(inventory.adapters)) throw Error("inventory schema");
  const targets = discover(files);
  const remaining = new Set(targets.keys());
  const claim = (label: string, proved?: boolean) => {
    const rule = targets.get(label);
    if (!rule || !remaining.delete(label) || rule.proved !== proved) throw Error("inventory mismatch " + label);
    return rule;
  };
  for (const [label, kind] of Object.entries(inventory.support)) {
    if (claim(label).kind !== kind) throw Error("support rule mismatch " + label);
  }
  let proved = 0;
  for (const [pkg, names] of Object.entries(inventory.proved)) {
    if (!Array.isArray(names) || !names.length) throw Error("invalid package " + pkg);
    for (const name of names) {
      const rule = claim(pkg + ":" + name, true);
      for (const file of rule.files) {
        const raw = files.get(file)!;
        if (raw.includes("unconfined") && /#\s*!?\s*\[\s*unconfined\b/.test(codeOnly(raw))) {
          throw Error("unconfined " + file);
        }
      }
      proved++;
    }
  }
  if (inventory.adapters.length > 30) throw Error("adapter count exceeds 30");
  const productionCode = production(files);
  const hosted = new Set<string>();
  const exemptions = new Map<string, number>();
  const isProbe = (t: Rule) => t.kind === "rattle_binary" && /(_probe|:mcp_integration|:settings_writer|:crash_writer)$/.test(t.label);
  for (const a of inventory.adapters) {
    const t = claim(a.target, false);
    const expected = t.crate ? "test" : isProbe(t) ? "probe" :
      /^crates\/codedive-(sys|tls)$/.test(t.pkg) ? "ffi" : "os";
    if (a.effect !== expected || typeof a.reason !== "string" || a.reason.trim().length < 16) {
      throw Error("missing or invalid effect justification " + t.label);
    }
    const kernel = targets.get(a.kernel);
    const oracle = targets.get(a.oracle);
    if (!kernel?.proved || kernel.kind !== "rattle_library") throw Error("expected proved kernel " + t.label);
    if (!oracle || oracle.pkg !== t.pkg || !(oracle.crate || isProbe(oracle))) throw Error("invalid oracle " + t.label);
    // Hard ceilings include blank lines, inline tests and all test crate inputs.
    const raw = t.files.reduce((n, f) => n + files.get(f)!.split(/\n(?!$)/).length, 0);
    if (!Number.isSafeInteger(a.maxLoc) || a.maxLoc <= 0 || raw > a.maxLoc) throw Error("LOC cap " + t.label);
    // Only dedicated sys/tls libraries can own foreign bindings. Count their
    // callers in full, including mixed terminal/UI and transport/policy files.
    if (a.ffiModules !== undefined && (expected !== "ffi" || t.kind !== "rattle_library" || !Array.isArray(a.ffiModules))) {
      throw Error("unsupported FFI exemption " + t.label);
    }
    for (const part of a.ffiModules ?? []) {
      const file = t.pkg + "/" + part;
      if (!t.files.includes(file) || exemptions.has(file)) {
        throw Error("unsupported FFI exemption " + file);
      }
      exemptions.set(file, ffiLines(file, productionCode.get(file) ?? ""));
    }
    if (!t.crate && !isProbe(t)) for (const file of t.files) hosted.add(file);
  }
  if (remaining.size) throw Error("unclassified target " + remaining.values().next().value);
  checkKernel(files, productionCode, targets.get(wire));
  const product = new Set<string>();
  for (const t of targets.values()) {
    if (!t.crate && !isProbe(t)) for (const f of t.files) product.add(f);
  }
  const loc = (f: string) => productionCode.get(f)?.split("\n").length ?? 0;
  let nonTestLoc = 0, hostedLoc = 0, ffiLoc = 0;
  for (const f of product) {
    nonTestLoc += loc(f);
    if (hosted.has(f)) hostedLoc += loc(f);
    ffiLoc += exemptions.get(f) ?? 0;
  }
  const glueLoc = hostedLoc - ffiLoc;
  return { proved, adapters: inventory.adapters.length, support: Object.keys(inventory.support).length,
    nonTestLoc, hostedLoc, ffiLoc, glueLoc, ...glueBudget({ glueLoc, nonTestLoc }, inventory.glueRatchet) };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--require-milestone-ceiling")) {
    throw Error("usage: bun tools/proofs/inventory.ts [--require-milestone-ceiling]");
  }
  const inventory = JSON.parse(readFileSync(join(root, "docs/PROOF_INVENTORY.json"), "utf8"));
  const result = validate(inputs(), inventory);
  console.log(JSON.stringify(result));
  if (args.length && !result.milestone_15pct_gate_met) {
    console.error(`Pillar 1A glue exceeds 15% by ${result.outstanding_excess_lines} lines`);
    process.exitCode = 1;
  }
}
