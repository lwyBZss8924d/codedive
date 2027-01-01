// This checks source attribution and budgets. Only a Stage-5 build checks theorems.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type Sources = Map<string, string>;
type Rule = {
  kind: string; pkg: string; label: string; proved?: boolean; defaulted?: boolean;
  files: string[]; crate?: string; root?: string;
};
type Adapter = {
  target: string; effect: "os" | "ffi" | "probe" | "test"; reason: string;
  kernel: string; oracle: string; maxLoc: number; ffiModules?: string[];
};
type GlueCounts = { glueLoc: number; nonTestLoc: number };
export type Inventory = {
  version: number; glueRatchet: GlueCounts; proved: Record<string, string[]>; adapters: Adapter[];
  testHarnesses: Adapter[]; support: Record<string, string>;
  missingProved: string[];
  initialBaseline: GlueCounts & { dev: string; hostedLoc: number; ffiLoc: number;
    allowance_lines: number; outstanding_excess_lines: number; milestone_15pct_gate_met: boolean };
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
function parse(file: string, text: string, paths: string[], defaults: ReadonlySet<string>): Rule[] {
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
    if (!s || s.length < 2 || !/^["']/.test(s)) fail("expected literal string");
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
      // The pinned Rattle rules default proved to True (bazel/proofs.bzl).
      // Track inherited values separately. Never accept a malformed attribute.
      if (typeof attrs.proved === "boolean") rule.proved = attrs.proved;
      else if (!("proved" in attrs) && defaults.has(label)) {
        rule.proved = true;
        rule.defaulted = true;
      } else fail(label + " needs explicit proved = True or False");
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
        rule.root = pkg + "/" + entry;
        if (typeof entry !== "string" || !rule.files.includes(rule.root)) fail("root outside srcs " + label);
      }
    }
    rules.push(rule);
  }
  if (!rules.length) fail("no targets");
  return rules;
}

export function discover(files: Sources, allowedDefaults: readonly string[] = []) {
  const paths = [...files.keys()].filter(p => p.endsWith(".rt"));
  const defaults = new Set(allowedDefaults);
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
    for (const rule of parse(file, text, paths, defaults)) {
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

// Rattle contracts can have their own braced clauses before the body.
// Use the same matched token boundaries for tests and for foreign items.
function tokenize(code: string, error: string) {
  const tokens: string[] = [], lines: number[] = [], offsets: number[] = [];
  const close: number[] = [], stack: number[] = [];
  let line = 0;
  for (const match of code.matchAll(/\w+|\S|\n/g)) {
    const token = match[0];
    if (token === "\n") { line++; continue; }
    const index = tokens.length;
    if ("([{".includes(token)) stack.push(index);
    if (")]}".includes(token)) {
      const open = stack.pop();
      if (open === undefined || "([{".indexOf(tokens[open]) !== ")]}".indexOf(token)) throw Error(error);
      close[open] = index;
    }
    tokens.push(token);
    lines.push(line);
    offsets.push(match.index);
  }
  if (stack.length) throw Error(error);
  return { tokens, lines, offsets, close };
}

// Skip macro input and definition bodies. The inventory cannot infer items or
// direct foreign calls from unexpanded token trees.
function macroEnd(tokens: string[], close: number[], i: number) {
  if (tokens[i] !== "!" || !/^\w+$/.test(tokens[i - 1])) return;
  return close[tokens[i - 1] === "macro_rules" ? i + 2 : i + 1];
}

// Remove a whole attributed item, never a range of physical lines. A production
// item sharing either boundary line still contributes to the denominator.
function stripTests(path: string, code: string, dir: string, tests: Set<string>) {
  if (!/#\s*\[\s*(?:test|cfg)\b/.test(code)) return code;
  const { tokens: t, lines, close, offsets } = tokenize(code, path + " unbalanced test item");
  const unsupported = (): never => { throw Error(path + " unsupported test item"); };

  function testEnd(i: number) {
    if (t[i] === "pub") i = t[i + 1] === "(" ? close[i + 1] + 1 : i + 1;
    while (["async", "unsafe", "const"].includes(t[i])) i++;
    if (t[i] === "mod" && /^\w+$/.test(t[i + 1]) && t[i + 2] === ";") {
      tests.add(dir + "/" + t[i + 1] + ".rt");
      return i + 2;
    }
    if (!["fn", "mod", "impl"].includes(t[i])) return unsupported();
    for (let j = i + 1; j < t.length; j = (close[j] ?? j) + 1) {
      if (t[j] === "{") return close[j];
      if (["fn", "mod", "impl", ";", "#"].includes(t[j])) return unsupported();
      if (t[j] === "ensures" || t[j] === "requires") {
        if (t[j + 1] !== "{") j++; // Optional clause name, e.g. ensures io { ... }
        if (t[++j] !== "{") return unsupported();
      }
    }
    return unsupported();
  }

  let keep = "", start = 0;
  for (let i = 0; i < t.length;) {
    const macro = macroEnd(t, close, i);
    if (macro !== undefined) { i = macro + 1; continue; }
    if (t[i] !== "#" || t[i + 1] !== "[") { i++; continue; }
    const first = i;
    let test = false;
    while (t[i] === "#" && t[i + 1] === "[") {
      const end = close[i + 1];
      const attribute = t.slice(i + 2, end).join("");
      if (attribute === "test" || attribute === "cfg(test)") test = true;
      i = end + 1;
    }
    if (!test) continue;
    const last = testEnd(i);
    keep += code.slice(start, offsets[first]) + (lines[first] !== lines[last] ? "\n" : " ");
    start = offsets[last] + 1;
    i = last + 1;
  }
  return keep + code.slice(start);
}

// Restrict external test modules to the declaring target's own srcs. A probe
// or an unrelated package cannot hide a production module with the same name.
function production(files: Sources, targets: Rule[]) {
  const code: Sources = new Map();
  for (const target of targets) {
    const tests = new Set<string>();
    const stripped: Sources = new Map();
    for (const path of target.files) {
      const dir = path === target.root ? dirname(path) : path.slice(0, -3);
      const text = stripTests(path, codeOnly(files.get(path)!), dir, tests);
      const lines = text.split("\n").filter(line => line.trim());
      if (lines.length) stripped.set(path, lines.join("\n"));
    }
    for (const [path, text] of stripped) {
      if (path === target.root || !tests.has(path)) code.set(path, text);
    }
  }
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

function ffiLines(file: string, code: string): number {
  const error = "unsupported FFI exemption " + file;
  const { tokens, lines, close } = tokenize(code, error);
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
      const macro = macroEnd(tokens, close, i);
      if (macro !== undefined) {
        i = macro;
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
      if (body >= end) throw Error(error);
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
  if (!items(0, tokens.length)) throw Error(error);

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
  const valid = (x: GlueCounts) => Number.isSafeInteger(x?.glueLoc) && Number.isSafeInteger(x.nonTestLoc) &&
    x.glueLoc >= 0 && x.nonTestLoc > 0 && x.glueLoc <= x.nonTestLoc;
  if (!valid({ glueLoc, nonTestLoc }) || !valid(limit)) {
    throw Error("invalid glue ratchet");
  }
  if (glueLoc > limit.glueLoc || BigInt(glueLoc) * BigInt(limit.nonTestLoc) > BigInt(limit.glueLoc) * BigInt(nonTestLoc)) {
    throw Error(`glue exceeds ratchet ${glueLoc}/${nonTestLoc} vs ${limit.glueLoc}/${limit.nonTestLoc}`);
  }
  const max = Number(BigInt(nonTestLoc) * 15n / 100n);
  return {
    gluePercent: glueLoc * 100 / nonTestLoc,
    milestone_15pct_gate_met: glueLoc <= max,
    allowance_lines: max,
    outstanding_excess_lines: Math.max(0, glueLoc - max),
  };
}

function isProbe(t: Rule) {
  if (t.kind !== "rattle_binary") return false;
  return (t.label.endsWith("_probe") && t.root === t.pkg + "/src/probe.rt") ||
    ["//crates/codedive-mcp:mcp_integration", "//crates/codedive-settings/probe:settings_writer",
     "//crates/codedive-edit:crash_writer", "//crates/codedive-cli:gated_job_probe"].includes(t.label);
}

export function validate(files: Sources, inventory: Inventory) {
  if (inventory.version !== 1 || !Array.isArray(inventory.adapters) || !Array.isArray(inventory.testHarnesses) ||
      !Array.isArray(inventory.missingProved)) throw Error("inventory schema");
  const targets = discover(files, inventory.missingProved);
  const remaining = new Set(targets.keys());
  const listedPackages = new Set<string>();
  const claim = (label: string, proved?: boolean) => {
    const rule = targets.get(label);
    if (!rule || !remaining.delete(label) || rule.proved !== proved) throw Error("inventory mismatch " + label);
    listedPackages.add(rule.pkg);
    return rule;
  };
  for (const [label, kind] of Object.entries(inventory.support)) {
    if (claim(label).kind !== kind) throw Error("support rule mismatch " + label);
  }
  let proved = 0;
  const missingProved: string[] = [];
  function checkProved(rule: Rule) {
    for (const file of rule.files) {
      const raw = files.get(file)!;
      if (/\b(unconfined|unsafe|extern)\b/.test(raw) &&
          /#\s*!?\s*\[\s*unconfined\b|\bunsafe\b|\bextern\s+literal\b/.test(codeOnly(raw))) {
        throw Error("unconfined or foreign code in proved target " + file);
      }
    }
    if (rule.defaulted) missingProved.push(rule.label);
    else proved++;
  }
  for (const [pkg, names] of Object.entries(inventory.proved)) {
    if (!Array.isArray(names) || !names.length) throw Error("invalid package " + pkg);
    for (const name of names) checkProved(claim(pkg + ":" + name, true));
  }
  if (inventory.adapters.length > 30) throw Error("adapter count exceeds 30");
  const hosted = new Set<string>();
  const ffiModules = new Set<string>();
  for (const a of [...inventory.adapters, ...inventory.testHarnesses]) {
    const t = claim(a.target, false);
    // A test harness inherits its crate's inputs and has no shell of its own.
    if (Boolean(t.crate) !== inventory.testHarnesses.includes(a)) throw Error("invalid harness " + t.label);
    const expected = t.crate ? "test" : isProbe(t) ? "probe" :
      /^crates\/codedive-(sys|tls)$/.test(t.pkg) ? "ffi" : "os";
    if (a.effect !== expected || typeof a.reason !== "string" || a.reason.trim().length < 16) {
      throw Error("missing or invalid effect justification " + t.label);
    }
    const kernel = targets.get(a.kernel);
    const oracle = targets.get(a.oracle);
    if (!kernel?.proved || kernel.defaulted || kernel.kind !== "rattle_library") throw Error("expected proved kernel " + t.label);
    if (!oracle || oracle.pkg !== t.pkg || !(oracle.crate || isProbe(oracle))) throw Error("invalid oracle " + t.label);
    // Hard ceilings include blank lines, inline tests and all test crate inputs.
    const raw = t.files.reduce((n, f) => n + files.get(f)!.split(/\n(?!$)/).length, 0);
    if (!Number.isSafeInteger(a.maxLoc) || a.maxLoc <= 0 || raw > a.maxLoc) {
      throw Error(`LOC cap ${t.label}: ${raw} > ${a.maxLoc}`);
    }
    // Only dedicated sys/tls libraries can own foreign bindings. Count their
    // callers in full, including mixed terminal/UI and transport/policy files.
    if (a.ffiModules !== undefined && (expected !== "ffi" || t.kind !== "rattle_library" || !Array.isArray(a.ffiModules))) {
      throw Error("unsupported FFI exemption " + t.label);
    }
    for (const part of a.ffiModules ?? []) {
      const file = t.pkg + "/" + part;
      if (!t.files.includes(file) || ffiModules.has(file)) {
        throw Error("unsupported FFI exemption " + file);
      }
      ffiModules.add(file);
    }
    if (t.root && !isProbe(t)) for (const file of t.files) hosted.add(file);
  }
  // A newly added library package can supply its own complete inventory when
  // every library and test explicitly requests proofs. Existing packages,
  // binaries, shells and support rules always need an exact manifest entry.
  const addedFiles = new Set<string>();
  for (const label of remaining) {
    const t = targets.get(label)!;
    if (listedPackages.has(t.pkg) || !t.proved || t.defaulted ||
        (t.kind !== "rattle_library" && t.kind !== "rattle_test")) {
      throw Error("unclassified target " + label);
    }
    checkProved(t);
    for (const file of t.files) addedFiles.add(file);
  }
  const products = [...targets.values()].filter(t => t.root && !isProbe(t));
  const productionCode = production(files, products);
  let nonTestLoc = 0, hostedLoc = 0, ffiLoc = 0, addedProvedLoc = 0;
  for (const file of ffiModules) ffiLoc += ffiLines(file, productionCode.get(file) ?? "");
  for (const [f, code] of productionCode) {
    const loc = code.split("\n").length;
    nonTestLoc += loc;
    if (addedFiles.has(f)) addedProvedLoc += loc;
    if (hosted.has(f)) hostedLoc += loc;
  }
  const glueLoc = hostedLoc - ffiLoc;
  const support = Object.keys(inventory.support).length;
  const rattleTargets = targets.size - support;
  return { proved, adapters: inventory.adapters.length, testHarnesses: inventory.testHarnesses.length, support,
    addedProvedTargets: [...remaining].sort(), addedProvedLoc,
    rattleTargets, explicitProved: rattleTargets - missingProved.length, missingProved: missingProved.sort(),
    explicit_proved_gate_met: missingProved.length === 0,
    nonTestLoc, hostedLoc, ffiLoc, glueLoc, ...glueBudget({ glueLoc, nonTestLoc }, inventory.glueRatchet) };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.some(arg => !["--require-milestone-ceiling", "--require-explicit-proved"].includes(arg))) {
    throw Error("usage: bun tools/proofs/inventory.ts [--require-milestone-ceiling] [--require-explicit-proved]");
  }
  const inventory = JSON.parse(readFileSync(join(root, "docs/PROOF_INVENTORY.json"), "utf8"));
  const result = validate(inputs(), inventory);
  console.log(JSON.stringify(result));
  if (args.includes("--require-explicit-proved") && !result.explicit_proved_gate_met) {
    console.error("Missing explicit proved = True or False: " + result.missingProved.join(", "));
    process.exitCode = 1;
  }
  if (args.includes("--require-milestone-ceiling") && !result.milestone_15pct_gate_met) {
    console.error(`Pillar 1A glue exceeds 15% by ${result.outstanding_excess_lines} lines`);
    process.exitCode = 1;
  }
}
