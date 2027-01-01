import { execFileSync } from "node:child_process";

const product = /^crates\/codedive-(?:cli|ultra-[^/]+)(?:\/|$)/;
const forbidden = /harbor|prime[-_]envs|evoeval|swe-?bench|terminal-bench/i;
const driver = "crates/codedive-ultra-driver/";
const roles = ["PLAN", "AGENT", "REDUCE"];

function lex(source: string) {
  const tokens: string[] = [];
  const atom = /[bc]?r(#{0,255})"|(?:r#)?\p{XID_Continue}+|\s+|./suy;
  const charOrLifetime = /'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^'\\\n])'|'[_\p{XID_Start}]\p{XID_Continue}*/uy;
  for (let i = 0; i < source.length;) {
    if (source.startsWith("//", i)) {
      i = source.indexOf("\n", i + 2);
      if (i < 0) break;
      continue;
    }
    if (source.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      // Only block delimiters have meaning inside a Rust block comment.
      while (depth && i < source.length) {
        if (source.startsWith("/*", i)) { depth += 1; i += 2; }
        else if (source.startsWith("*/", i)) { depth -= 1; i += 2; }
        else i++;
      }
      if (depth) throw Error("BL-03 unclosed block comment");
      continue;
    }
    if (source.startsWith("*/", i) && source[i + 2] !== "*" && source[i + 2] !== "/") {
      throw Error("BL-03 unexpected block comment close");
    }
    const start = i;
    if (source[i] === '"') {
      i++;
      while (i < source.length && source[i] !== '"') i += source[i] === "\\" ? 2 : 1;
      if (i >= source.length) throw Error("BL-03 unclosed string");
      i++;
    } else if (source[i] === "'") {
      charOrLifetime.lastIndex = i;
      if (!charOrLifetime.test(source)) throw Error("BL-03 invalid character literal");
      i = charOrLifetime.lastIndex;
    } else {
      atom.lastIndex = i;
      const [token, hashes] = atom.exec(source)!;
      i = atom.lastIndex;
      if (/^\s/.test(token)) continue;
      if (hashes !== undefined) {
        const end = source.indexOf('"' + hashes, i);
        if (end < 0) throw Error("BL-03 unclosed raw string");
        i = end + 1 + hashes.length;
      }
    }
    tokens.push(source.slice(start, i));
  }
  return tokens;
}

function collectPrompts(source: string, prompts: Set<string>) {
  const tokens = lex(source.replaceAll("\r\n", "\n"));
  let bytes = 0;
  let macroDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (["(", "[", "{"].includes(token) &&
        (macroDepth || tokens[i - 1] === "!" || (tokens[i - 3] === "macro_rules" && tokens[i - 2] === "!"))) {
      macroDepth++;
    } else if (macroDepth && [")", "]", "}"].includes(token)) macroDepth--;
    if (token !== "const" && token !== "static") continue;
    const role = tokens[i + 1]?.replace(/^r#/, "");
    if (!roles.includes(role) && role !== "VERIFY") continue;
    const [colon, ref, type, equals, literal, end] = tokens.slice(i + 2, i + 8);
    if (macroDepth || prompts.has(role) || colon !== ":" || ref !== "&" || type !== "str" || equals !== "=" ||
        end !== ";" || !/^(?:r#*)?"/.test(literal)) {
      throw Error("BL-03 requires one static string literal per role");
    }
    const quote = literal.indexOf('"');
    let value: string;
    try {
      value = quote ? literal.slice(quote + 1, -quote) : JSON.parse(literal);
    } catch {
      throw Error("BL-03 requires a raw string or JSON-compatible escapes");
    }
    // Verification appends the same suffix to both PLAN and AGENT.
    bytes += Buffer.byteLength(value, "utf8") * (role === "VERIFY" ? 2 : 1);
    prompts.add(role);
  }
  return bytes;
}

export function checkBitterLesson(files: Iterable<readonly [string, string]>) {
  const prompts = new Set<string>();
  let bytes = 0;
  let hasDriver = false;
  for (const [path, source] of files) {
    if (!product.test(path)) continue;
    if (forbidden.test(path) || forbidden.test(source)) throw Error("BL-01 forbidden benchmark identifier");
    if (path.startsWith(driver)) {
      hasDriver = true;
      if (path.endsWith(".rt")) bytes += collectPrompts(source, prompts);
    }
  }
  if (!hasDriver) return null;
  if (!roles.every(role => prompts.has(role))) throw Error("BL-03 missing PLAN, AGENT or REDUCE");
  if (bytes > 1500) {
    throw Error("BL-03 combined prompts exceed 1500 UTF-8 bytes (" + bytes.toLocaleString("en-US") + " > 1,500)");
  }
  return bytes;
}

function* candidateFiles(revision: string) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw Error("Expected a full commit SHA");
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args]);
  for (const entry of git("ls-tree", "-rz", revision, "--", "crates").toString().split("\0")) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (!product.test(path)) continue;
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    if (type !== "blob" || mode === "120000") throw Error("BL-01 requires regular product files");
    yield [path, git("cat-file", "blob", oid).toString()] as const;
  }
}

if (import.meta.main) {
  try {
    const bytes = checkBitterLesson(candidateFiles(Bun.argv[2] ?? ""));
    console.log("BL-01 passed.", bytes === null ? "Driver absent." : "BL-03 passed with " + bytes + " UTF-8 bytes.");
  } catch (error) {
    console.error(error instanceof Error && error.message.startsWith("BL-") ? error.message : "Bitter Lesson check failed");
    process.exitCode = 1;
  }
}
