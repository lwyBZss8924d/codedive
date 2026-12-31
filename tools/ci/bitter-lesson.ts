import { execFileSync } from "node:child_process";

const product = /^crates\/codedive-(?:cli|ultra-[^/]+)(?:\/|$)/;
const forbidden = /harbor|prime[-_]envs|evoeval|swe-?bench|terminal-bench/i;
const driver = "crates/codedive-ultra-driver/";
const roles = ["PLAN", "AGENT", "REDUCE"];

// Read Rattle literals as units so comments and JSON inside raw strings cannot
// supply declarations. Reject expressions whose static byte length is unknown.
function collectPrompts(source: string, prompts: Set<string>) {
  const tokens = source.replaceAll("\r\n", "\n")
    .match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])'|\br(#{0,255})"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|\w+|\S/g)
    ?.filter(t => !t.startsWith("//") && !t.startsWith("/*")) ?? [];
  let bytes = 0;
  for (let i = 0; i < tokens.length; i++) {
    const role = tokens[i + 1];
    if ((tokens[i] !== "const" && tokens[i] !== "static") || !roles.includes(role)) continue;
    const [colon, ref, type, equals, literal, end] = tokens.slice(i + 2, i + 8);
    if (prompts.has(role) || colon !== ":" || ref !== "&" || type !== "str" || equals !== "=" ||
        end !== ";" || !/^(?:r#*)?"/.test(literal)) {
      throw Error("BL-03 requires one static string literal per role");
    }
    const quote = literal.indexOf('"');
    const value = quote ? literal.slice(quote + 1, -quote) : JSON.parse(literal);
    bytes += Buffer.byteLength(value, "utf8");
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
  if (prompts.size !== roles.length) throw Error("BL-03 missing PLAN, AGENT or REDUCE");
  if (bytes > 1500) throw Error("BL-03 combined prompts exceed 1500 UTF-8 bytes");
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
