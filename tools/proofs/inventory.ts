// This checks source attribution and budgets. Only a Stage-5 build checks theorems.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { plan } from "./mutation-gate";
import mutations from "./mutants.v1.json";

export type Sources = Map<string, string>;
type Rule = {
  kind: string; pkg: string; label: string; proved?: boolean; defaulted?: boolean;
  files: string[]; deps: string[]; crate?: string; root?: string;
};
type Adapter = {
  target: string; effect: "os" | "ffi" | "probe" | "test"; reason: string;
  kernel: string; oracle: string; oracleCheck?: string; maxLoc: number; ffiModules?: string[];
};
type KernelTrace = {
  family: string; kernel: string; consumer: string; oracle: string;
  calls: Record<string, string[]>; cli?: { consumer: string; calls: Record<string, string[]> }; scope?: string;
};
type GlueCounts = { glueLoc: number; nonTestLoc: number };
export type Inventory = {
  version: number; glueRatchet: GlueCounts; proved: Record<string, string[]>; adapters: Adapter[];
  testHarnesses: Adapter[]; support: Record<string, string>;
  kernelTraces: KernelTrace[];
  separateRuntime: { build: string; scope: string };
  missingProved: string[];
  initialBaseline: GlueCounts & { dev: string; hostedLoc: number; ffiLoc: number;
    allowance_lines: number; outstanding_excess_lines: number; milestone_15pct_gate_met: boolean };
};

export const root = resolve(import.meta.dir, "../..");
const bridge = "crates/codedive-sys/cpython";
export function inputs(base = root): Sources {
  const files: Sources = new Map();
  function walk(dir: string) {
    for (const entry of readdirSync(join(base, dir), { withFileTypes: true })) {
      const file = dir + "/" + entry.name;
      if (entry.isSymbolicLink()) throw Error("symlink in crate tree");
      if (entry.isDirectory()) walk(file);
      else if (/\.(rt|antt)$|\/BUILD\.bazel$/.test(file) || file === bridge + "/build.sh")
        files.set(file, readFileSync(join(base, file), "utf8"));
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
    const rule: Rule = { kind, pkg, label, files: [], deps: [] };
    if (kind.startsWith("rattle_")) {
      // A test can reach its crate. A library cannot reach a policy via test_deps.
      const deps = attrs.deps ?? [];
      if (!Array.isArray(deps)) fail("expected literal deps " + label);
      for (const dep of deps as string[]) {
        if (dep.startsWith("@")) continue;
        if (!/^(?:\/\/crates\/[\w/-]+)?:\w+$/.test(dep)) fail("invalid dependency " + dep);
        rule.deps.push(dep.startsWith(":") ? "//" + pkg + dep : dep);
      }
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
        rule.deps.push(rule.crate);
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
    // Retain the exact ABI tag for extern blocks. Other literal contents are opaque.
    const literal = match[0] === '"C"' ? '"C"' : '""';
    code += source.slice(start, match.index) + (match[0].startsWith("/") ? " " : literal);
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
  for (const match of code.matchAll(/"C"|""|r#\w+|\w+|\S|\n/g)) {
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
  if (tokens[i] !== "!" || !/^(?:r#)?\w+$/.test(tokens[i - 1])) return;
  return close[tokens[i - 1] === "macro_rules" ? i + 2 : i + 1];
}

// Rattle's clause_list follows the result type and optional where/logic
// predicates. A braced clause, like a const argument, is not the item body.
const contracts = new Set(["requires", "ensures", "always", "canceled", "panics_only_if",
  "spec", "total_if", "decreases"]);

function itemBody(t: string[], close: number[], item: number, end: number, error: string) {
  const fn = t[item] === "fn";
  let parameters = false;
  for (let i = item + 1; i < end; i = (close[i] ?? i) + 1) {
    if (t[i] === "{") {
      if ([">", ","].includes(t[close[i] + 1])) continue;
      if (fn && !parameters) throw Error(error);
      return i;
    }
    if ([";", "mod", "pub", "struct", "enum", "trait"].includes(t[i]) ||
        (fn && parameters && ["}", ")"].includes(t[i - 1]) && ["impl", "#"].includes(t[i])) ||
        (t[i] === "fn" && t[i + 1] !== "(")) throw Error(error);
    if (t[i] === "(") parameters = true;
    if (!fn || !parameters) continue;
    // Contextual clause words can also name types, e.g. -> types::spec.
    if ([":", "&", "mut", "const", "impl", "dyn", "+", "'"].includes(t[i - 1]) ||
        (t[i - 1] === ">" && t[i - 2] === "-") || (t[i - 2] === "'" && t[i - 3] === "&")) continue;
    if (contracts.has(t[i])) {
      if ([">", ",", ":", "<"].includes(t[i + 1])) continue;
      if (t[i + 1] === "*") i++;
      if (/^(?:r#)?\w+$/.test(t[i + 1])) i++;
    } else if (t[i] === "ghost" && t[i + 2] === ":") {
      i += 2;
    } else if (t[i] === "for" && t[i + 1]?.startsWith('"')) {
      i++;
    } else continue;
    if (t[++i] !== "{") throw Error(error);
  }
  throw Error(error);
}

// Remove whole items, preserving production tokens on either boundary line.
// Inline and external modules both append their own name to the module path.
function stripTests(path: string, code: string, dir: string, testOnly: boolean,
                    child: (path: string, testOnly: boolean) => void) {
  if (!/#\s*\[\s*(?:test|cfg)\b|\bmod\b/.test(code)) return code;
  const { tokens: t, lines, close, offsets } = tokenize(code, path + " unbalanced test item");
  const error = path + " unsupported test item";
  let keep = "", start = 0;

  function scan(first: number, end: number, folder: string | undefined, hidden: boolean) {
    for (let i = first; i < end;) {
      const macro = macroEnd(t, close, i);
      if (macro !== undefined) { i = macro + 1; continue; }
      // In a test-only subtree only module edges can affect other files.
      if (hidden && t[i] !== "mod") { i = (close[i] ?? i) + 1; continue; }
      const begin = i;
      let test = false, cfg = false;
      while (t[i] === "#" && t[i + 1] === "[") {
        const last = close[i + 1];
        const attr = t.slice(i + 2, last).join(" ");
        test ||= attr === "test";
        cfg ||= attr === "cfg ( test )";
        i = last + 1;
      }
      if (test || cfg) {
        if (t[i] === "pub") i = t[i + 1] === "(" ? close[i + 1] + 1 : i + 1;
        while (["async", "unsafe", "const"].includes(t[i])) i++;
        if (t[i] === "extern") i += t[i + 1]?.startsWith('"') ? 2 : 1;
        if (test && t[i] !== "fn") throw Error(error);
      }
      if (folder && t[i] === "mod") {
        const name = t[i + 1]?.replace(/^r#/, "");
        if (!name || !/^\w+$/.test(name)) throw Error(error);
        const nested = folder + "/" + name;
        i += 2;
        if (t[i] === ";") child(nested + ".rt", hidden || cfg);
        else if (t[i] === "{") {
          scan(i + 1, close[i], nested, hidden || cfg);
          i = close[i];
        } else throw Error(error);
      } else if (cfg && t[i] === "use") {
        // Consume exactly one import. Searching for the next semicolon could
        // swallow a production item when the import is unterminated.
        i++;
        if (t[i] === ":" && t[i + 1] === ":") i += 2;
        const ident = /^(?:r#)?\w+$/;
        while (ident.test(t[i]) && t[i + 1] === ":" && t[i + 2] === ":") i += 3;
        if (t[i] === "{") i = close[i] + 1;
        else if (t[i] === "*") i++;
        else if (ident.test(t[i])) {
          i++;
          if (t[i] === "as" && ident.test(t[i + 1])) i += 2;
        } else throw Error(error);
        if (i >= end || t[i] !== ";") throw Error(error);
      } else if (test || cfg) {
        if (t[i] !== "fn" && t[i] !== "impl") throw Error(error);
        i = close[itemBody(t, close, i, end, error)];
      } else if (close[i] !== undefined) {
        // Methods can be test-only. Only module bodies resolve external files.
        if (t[i] === "{") scan(i + 1, close[i], undefined, false);
        i = close[i];
      }
      if ((test || cfg) && !hidden) {
        keep += code.slice(start, offsets[begin]) + (lines[begin] !== lines[i] ? "\n" : " ");
        start = offsets[i] + 1;
      }
      i++;
    }
  }

  scan(0, t.length, dir, testOnly);
  return keep + code.slice(start);
}

// Resolve modules per target, starting at its actual crate root. A production
// path wins over a test path, including when two targets share a source file.
export function production(files: Sources, targets: Pick<Rule, "root" | "files">[]) {
  const code: Sources = new Map();
  const linked = new Set<string>();
  for (const target of targets) {
    const owned = new Set(target.files);
    const seen = new Map<string, boolean>();
    function visit(path: string, testOnly: boolean) {
      if (!owned.has(path) || seen.get(path) === false || (testOnly && seen.has(path))) return;
      seen.set(path, testOnly);
      const dir = path === target.root ? dirname(path) : path.slice(0, -3);
      const text = stripTests(path, codeOnly(files.get(path)!), dir, testOnly, visit);
      if (testOnly) return;
      const lines = text.split("\n").filter(line => line.trim());
      if (lines.length) code.set(path, lines.join("\n"));
    }
    visit(target.root!, false);
    for (const [path, testOnly] of seen) if (!testOnly) linked.add(path);
    // BUILD-owned sources without a module edge still count as production.
    for (const path of target.files) if (!seen.has(path)) visit(path, false);
  }
  const nonTestLoc = [...code.values()].reduce((n, text) => n + text.split("\n").length, 0);
  return { code, linked, nonTestLoc };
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

// Collect declarations at one scope only. A function-local extern block
// cannot vouch for another function, even if the names happen to match.
function declarations({ tokens: t, close }: ReturnType<typeof tokenize>,
                      first = 0, end = t.length, openssl = false) {
  const names = new Set<string>();
  for (let i = first; i < end; i = (close[i] ?? i) + 1) {
    const match = openssl ? t[i] === "openssl" && t[i + 1] === "!" :
      t[i] === "extern" && t[i + 1] === '"C"';
    if (!match || t[i + 2] !== "{") continue;
    i += 2;
    for (let j = i + 1; j < close[i]; j = (close[j] ?? j) + 1) {
      if (t[j] === "fn" && /^\w+$/.test(t[j + 1]) && t[j + 2] === "(") names.add(t[j + 1]);
    }
  }
  return names;
}

function ffiLines(file: string, sources: Sources, modules: Set<string>): number {
  const error = "unsupported FFI exemption " + file;
  const code = sources.get(file) ?? "";
  const parsed = tokenize(code, error);
  const { tokens, lines, close } = parsed;
  const exempt = new Array<boolean>(tokens.length).fill(false);
  const names = new Set(abiConstants[file]?.split(" "));
  const abiItems = new Map<string, [number, number]>();
  const symbols = declarations(parsed);
  // The TLS library imports the explicit symbol table of its dlsym loader.
  // The macro definition and its invocation themselves remain glue.
  const loader = "crates/codedive-tls/src/native.rt";
  if (file === "crates/codedive-tls/src/lib.rt" && modules.has(loader) && /\buse\s+native::\*\s*;/.test(code)) {
    const native = tokenize(sources.get(loader) ?? "", error);
    const libc = declarations(native);
    if (libc.has("dlopen") && libc.has("dlsym")) {
      for (const name of declarations(native, 0, native.tokens.length, true)) symbols.add(name);
    }
  }
  // The two wrappers that take ownership of an OS descriptor without
  // calling libc directly are confined to these imports and modules.
  let fdOwner: string | undefined;
  if (/\buse\s+std::os::fd::[^;]*\bFromRawFd\b/.test(code)) {
    if (file === "crates/codedive-sys/src/job.rt" && /\buse\s+std::fs::[^;]*\bFile\b/.test(code)) fdOwner = "File";
    if (file === "crates/codedive-sys/src/spawn.rt" && /\buse\s+std::os::fd::[^;]*\bOwnedFd\b/.test(code)) fdOwner = "OwnedFd";
  }

  function rawConstant(i: number, end: number) {
    if (!names.has(tokens[i + 1]) || tokens[i + 2] !== ":" || tokens[i + 4] !== "=" ||
        !/^(i32|usize|c_(short|int|uint|long|ulong))$/.test(tokens[i + 3])) return false;
    const value = tokens.slice(i + 5, end);
    return value.length % 2 === 1 && value.every((token, n) =>
      n % 2 ? token === "|" : /^(0x[\da-fA-F_]+|\d[\d_]*)$/.test(token) || names.has(token));
  }

  // A nested function or a macro's token tree cannot establish that the
  // enclosing function performs a foreign operation.
  function directBinding(fn: number, body: number, end: number) {
    const local = declarations(parsed, body + 1, end);
    const shadowed = new Set<string>();
    for (let i = fn + 2; i < body; i++) {
      if (tokens[i + 1] === ":" && tokens[i + 2] !== ":") shadowed.add(tokens[i]);
    }
    let direct = false, unsafeEnd = 0;
    for (let i = body + 1; i < end; i++) {
      const macro = macroEnd(tokens, close, i);
      if (macro !== undefined) {
        i = macro;
      } else if (tokens[i] === "extern" && tokens[i + 1] === '"C"' && tokens[i + 2] === "{") {
        i = close[i + 2];
      } else if (tokens[i] === "fn" && /^\w+$/.test(tokens[i + 1])) {
        return false;
      } else if (tokens[i] === "let") {
        shadowed.add(tokens[tokens[i + 1] === "mut" ? i + 2 : i + 1]);
      } else if (tokens[i] === "unsafe" && tokens[i + 1] === "{") {
        unsafeEnd = Math.max(unsafeEnd, close[i + 1]);
      } else if (i < unsafeEnd && tokens[i - 1] !== "." && tokens[i - 1] !== ":" && !shadowed.has(tokens[i])) {
        if (tokens[i + 1] === "(" && (symbols.has(tokens[i]) || local.has(tokens[i]))) direct = true;
        if (tokens[i] === fdOwner && tokens[i + 1] === ":" && tokens[i + 2] === ":" &&
            tokens[i + 3] === "from_raw_fd" && tokens[i + 4] === "(") direct = true;
      }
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
      const foreign = tokens[i] === "extern" && tokens[i + 1] === '"C"';
      if (tokens[i] === "extern") i += tokens[i + 1]?.startsWith('"') ? 2 : 1;
      const kind = tokens[i];
      let body = kind === "fn" ? itemBody(tokens, close, i, end, error) : i;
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
                 (kind === "fn" && (foreign || directBinding(i, body, next - 1))))) {
        exempt.fill(true, start, next);
        binding = true;
      } else if (reprC && ["struct", "union", "enum"].includes(kind)) {
        abiItems.set(tokens[i + 1], [start, next]);
      } else if (!inImpl && !block && kind === "const" && rawConstant(i, body)) {
        abiItems.set(tokens[i + 1], [start, next]);
      }
      start = next;
    }
    return binding;
  }
  if (!items(0, tokens.length)) throw Error(error);

  // Only follow layouts and constants referenced by actual binding items.
  function use(name: string) {
    const range = abiItems.get(name);
    if (!range) return;
    abiItems.delete(name);
    exempt.fill(true, ...range);
    for (let i = range[0]; i < range[1]; i++) use(tokens[i]);
  }
  tokens.forEach((t, i) => { if (exempt[i]) use(t); });
  // A line shared with any ordinary item is glue. Never subtract it twice.
  const glue = new Set(lines.filter((_, i) => !exempt[i]));
  return new Set(lines).size - glue.size;
}

// Both the absolute line count and the exact fraction must fit the stored limits.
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

// Physical caps include blank lines, inline tests and all test crate inputs.
export function physicalLoc(files: Sources, paths: string[]) {
  return paths.reduce((n, f) => n + files.get(f)!.split(/\n(?!$)/).length, 0);
}

// Use the mutation gate's critical/adjacent distinction, once per contract.
// This is source attribution. A plan is not a Stage-5 refusal receipt.
const mandatory = plan(mutations).cases.filter(c => c.critical && c.polarity === "guard_relaxation")
  .map(c => ({ family: c.family, kernel: "//crates/" + c.t.crate + ":" + c.t.target, fn: c.fn }));

// Check literal call sites, not function declarations or unexpanded macro arguments.
function callSites(text: string, file: string) {
  const { tokens, close, offsets } = tokenize(text, file);
  const sites = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const end = macroEnd(tokens, close, i);
    if (end !== undefined) { i = end; continue; }
    if (tokens[i + 1] !== "(" || tokens[i - 1] === "fn" || !/^\w+$/.test(tokens[i])) continue;
    const start = tokens[i - 1] === ":" && tokens[i - 2] === ":" ? i - 3 : i;
    sites.add(tokens.slice(start, i + 1).join(""));
    sites.add(text.slice(offsets[start], offsets[close[i + 1]] + 1));
  }
  return sites;
}

function traceKernels(files: Sources, inventory: Inventory, targets: Map<string, Rule>,
                      { code, linked }: ReturnType<typeof production>) {
  function paths(start: string) {
    const found = new Map([[start, [start]]]);
    for (const [label, path] of found) {
      const rule = targets.get(label);
      if (!rule) throw Error("unknown dependency " + label);
      for (const dep of rule.deps) if (!found.has(dep)) found.set(dep, [...path, dep]);
    }
    return found;
  }
  const cli = paths("//crates/codedive-cli:codedive");
  const expected = new Set(mandatory.map(c => c.kernel));
  const kernelTraces = inventory.kernelTraces.map(trace => {
    const { family, kernel, consumer, oracle, calls } = trace;
    const policy = targets.get(kernel);
    const contracts = mandatory.filter(c => c.kernel === kernel && c.family === family).map(c => c.fn);
    if (!expected.delete(kernel) || !contracts.length || !policy?.proved || policy.defaulted ||
        policy.kind !== "rattle_library") throw Error("invalid mandatory kernel " + kernel);
    const source = code.get(policy.root!)!;
    const total = /^#!\[total\]$/m.test(source) ? "" : "#\\[total\\]\\s+";
    for (const fn of contracts) {
      if (!new RegExp("^" + total + "(?:pub )?fn " + fn + "(?:<'[a-z]+>)?\\(", "m").test(source))
        throw Error("missing total contract " + kernel + "::" + fn);
    }
    const test = targets.get(oracle), oraclePath = paths(oracle).get(consumer);
    if (!test || !(test.crate || isProbe(test)) || !oraclePath)
      throw Error("unrelated kernel oracle " + oracle);
    function checkCalls(consumer: string, calls: KernelTrace["calls"]) {
      const caller = targets.get(consumer);
      if (!caller || !caller.root || isProbe(caller) || !Object.keys(calls).length ||
          (consumer !== kernel && !caller.deps.includes(kernel))) throw Error("invalid consumer " + kernel);
      for (const [path, names] of Object.entries(calls)) {
        const file = caller.pkg + "/" + path, text = code.get(file);
        if (!caller.files.includes(file) || !linked.has(file) || !text || !Array.isArray(names) || !names.length)
          throw Error("invalid production source " + file);
        const sites = callSites(text, file), library = kernel.split(":")[1];
        for (const name of names) {
          const parts = name.split("(")[0].split("::"), fn = parts.at(-1)!;
          const bound = consumer === kernel || parts[0] === library ||
            (parts[0] === "policy" && new RegExp("\\buse " + library + "(?:::\\{self)? as policy\\b").test(text)) ||
            (parts.length === 1 && /^\w+$/.test(fn) && new RegExp("\\buse " + library + "::\\{[^}]*\\b" + fn + "\\b").test(text));
          if (!bound || !sites.has(name) || !/^\w+$/.test(fn) || !new RegExp("\\bfn " + fn + "(?:<'[a-z]+>)?\\(").test(source))
            throw Error("missing production call " + file + " " + name);
        }
      }
    }
    checkCalls(consumer, calls);
    if (consumer !== kernel) oraclePath.push(kernel);
    const via = trace.cli?.consumer ?? consumer;
    if (trace.cli) checkCalls(via, trace.cli.calls);
    const path = cli.get(via);
    if (!path) throw Error("mandatory consumer outside CLI closure " + via);
    const cliPath = via === kernel ? path : [...path, kernel];
    return { ...trace, contracts, cliPath, oraclePath };
  });
  if (expected.size || new Set(kernelTraces.map(t => t.family)).size !== 8)
    throw Error("incomplete mandatory kernels " + [...expected].join(", "));
  const kernelLinks = [...inventory.adapters, ...inventory.testHarnesses].map(a => {
    const { target, kernel, oracle, oracleCheck } = a;
    const path = paths(target).get(kernel), oraclePath = paths(oracle).get(kernel);
    if (!path || !oraclePath) throw Error("unreachable kernel " + target + " -> " + kernel);
    const trace = kernelTraces.find(t => t.kernel === kernel);
    if (trace?.family === "K6") {
      const test = targets.get(oracle)!;
      if (!path.includes(trace.consumer) || !oraclePath.includes(trace.consumer) ||
          !oracleCheck || !/^\w+(?:::\w+)?$/.test(oracleCheck) ||
          !test.files.some(f => codeOnly(files.get(f)!).includes(
            (test.crate ? "#[test]\nfn " : "") + oracleCheck + "(")))
        throw Error("missing K6 oracle check " + target);
    }
    const reachable = paths(kernel);
    return { target, kernel, oracle, path, oraclePath, ...(oracleCheck && { oracleCheck }),
      mandatoryKernels: kernelTraces.filter(t => reachable.has(t.kernel)).map(t => t.kernel) };
  });
  return { kernelLinks, kernelTraces, mandatoryContracts: mandatory.length };
}

function runtimeScope(files: Sources, targets: Map<string, Rule>, runtime: Inventory["separateRuntime"]) {
  const owned = new Set([...targets.values()].flatMap(t => t.files));
  const sources = [...files.keys()].filter(f => f.endsWith(".rt") && !owned.has(f)).sort();
  const root = bridge + "/src/lib.rt";
  const build = files.get(runtime.build);
  if (runtime.build !== bridge + "/build.sh" || !runtime.scope?.trim() ||
      !build?.includes('\ncp -- "$src"/src/*.rt codedive-python/src/\n') ||
      !build.includes('\nsource_step link codedive_python "$lib" --unproved ') || !sources.includes(root))
    throw Error("missing CPython runtime");
  for (const path of sources) {
    if (dirname(path) !== bridge + "/src") throw Error("unclassified Rattle source " + path);
  }
  for (const [, mod] of codeOnly(files.get(root)!).matchAll(/^mod (\w+);/gm)) {
    const path = mod === "digest" ? "crates/codedive-edit/src/digest.rt" : bridge + "/src/" + mod + ".rt";
    if (mod === "digest" ? !owned.has(path) : !sources.includes(path)) throw Error("missing bridge module " + path);
  }
  const { nonTestLoc } = production(files, [{ root, files: sources }]);
  return { ...runtime, sources, physicalLoc: physicalLoc(files, sources), nonTestLoc,
    proved: false, includedInBuildBudget: false, ffiDeductions: 0 };
}

export function validate(files: Sources, inventory: Inventory) {
  if (inventory.version !== 1 || !Array.isArray(inventory.adapters) || !Array.isArray(inventory.testHarnesses) ||
      !Array.isArray(inventory.missingProved) || !Array.isArray(inventory.kernelTraces) ||
      !inventory.separateRuntime) throw Error("inventory schema");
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
          /#\s*!?\s*\[\s*unconfined\b|\bunsafe\b|\bextern\s+"/.test(codeOnly(raw))) {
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
    const raw = physicalLoc(files, t.files);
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
  const product = production(files, products);
  const { code: productionCode, nonTestLoc } = product;
  let hostedLoc = 0, ffiLoc = 0, addedProvedLoc = 0;
  for (const file of ffiModules) ffiLoc += ffiLines(file, productionCode, ffiModules);
  for (const [f, code] of productionCode) {
    const loc = code.split("\n").length;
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
    nonTestLoc, hostedLoc, ffiLoc, glueLoc, ...glueBudget({ glueLoc, nonTestLoc }, inventory.glueRatchet),
    ...traceKernels(files, inventory, targets, product),
    separateRuntime: runtimeScope(files, targets, inventory.separateRuntime) };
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
