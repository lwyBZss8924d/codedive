import { execFileSync } from "node:child_process";

// Inspect Git blobs rather than following checkout symlinks. Never print
// matched text or suspicious file names in a public job log.
const localPath = /(?:^|[\s"'`=(:])(?:file:\/\/)?(?:\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/])/im;
const localState = /(?:^|[\\/\s])\.(?:codex-test|teamloom|agents)\/(?:sessions|specs\/recall\/private|auth\.json|state|tokens|secrets)(?:[\\/\s"']|$)/i;
const privateFilename = /(?:^|\/)(?:\.env(?:\.[^/]*)?|auth\.json|tokens?\.json|[^/]*\.(?:key|pem|p12|pfx|tfstate))$/i;
const privateHeader = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;

export function checkBlob(path: string, bytes: Uint8Array): string | undefined {
  if (privateFilename.test(path)) return "private file name";
  const normalized = path.replaceAll("\\", "/");
  if (localState.test(normalized) || /(?:^|\/)\.(?:teamloom|codex-test)(?:\/|$)/i.test(normalized)) {
    return "machine-local path";
  }
  const text = new TextDecoder().decode(bytes);
  if (localPath.test(text) || localState.test(text)) return "machine-local path";
  if (privateHeader.test(text)) return "private key header";
  return undefined;
}

function git(args: string[]): Buffer {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  });
}

export function inspect(revision: string): number {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("expected a full commit SHA");
  if (git(["rev-parse", "--verify", "HEAD"]).toString().trim() !== revision) {
    throw Error("checkout differs from the requested head");
  }
  const entries = git(["ls-tree", "-rz", revision]).toString().split("\0");
  let count = 0;
  for (const entry of entries) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [, type, oid] = entry.slice(0, tab).split(" ");
    if (type !== "blob" || !/^[a-f0-9]{40}$/.test(oid)) throw Error("unexpected tree entry");
    const reason = checkBlob(entry.slice(tab + 1), git(["cat-file", "blob", oid]));
    if (reason) throw Error(reason + " in tracked object " + oid);
    count++;
  }
  if (!count) throw Error("empty tree");
  return count;
}

if (import.meta.main) {
  try {
    console.log("Checked " + inspect(Bun.argv[2] ?? "") + " tracked objects.");
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    console.error(message.startsWith("Command failed") ? "Git object check failed" : message);
    process.exitCode = 1;
  }
}
