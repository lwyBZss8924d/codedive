// Run this offline check on Linux against the installed executable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";

const [, , product, ...extra] = Bun.argv;
assert(process.platform === "linux" && product && isAbsolute(product) && !extra.length,
  "usage: bun offline.ts /absolute/codedive");
const binary = realpathSync(product);
process.umask(0o077);
const temp = realpathSync(mkdtempSync("/tmp/cd-offline-"));
const root = join(temp, "state"), fixture = "init03-smoke.jsonl", log = join(root, fixture);
const checksum = (data: string) => createHash("sha256").update(data).digest("hex");
const expected = (value: string) => JSON.stringify({ result: value, sha256: checksum(value) }) + "\n";
const run = (text: string) => ["run", "--state-dir", root, "--task", "init03-smoke", "--input", text];
const verify = ["resume", "--state-dir", root, "--task", "init03-smoke", "--verify"];
function spawn(args: string[]) {
  return Bun.spawn([binary, ...args], { cwd: temp, env: { PATH: "/unavailable" }, timeout: 5000,
    stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}
async function collect(child: ReturnType<typeof spawn>) {
  const [code, stdout, stderr] = await Promise.all([child.exited,
    new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(child.signalCode, null);
  return { code, stdout, stderr };
}
async function passes(args: string[], text: string) {
  const result = await collect(spawn(args));
  assert.deepEqual(result, { code: 0, stdout: expected(text), stderr: "" });
}
let refusals = 0;
async function refuses(args: string[], reason: RegExp) {
  const result = await collect(spawn(args));
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
  refusals++;
}
const snapshot = () => {
  const stat = lstatSync(log, { bigint: true });
  assert(stat.isFile() && (stat.mode & 0o777n) === 0o600n);
  return [stat.ino, stat.ctimeNs, stat.mtimeNs, readFileSync(log, "utf8")];
};

try {
  mkdirSync(root, { mode: 0o700 });
  await refuses(verify, /no saved offline task/);
  await refuses(run(""), /expected/);
  await refuses(run("x".repeat(4097)), /expected/);
  await refuses(run("hello").with(4, "other"), /expected/);
  assert.deepEqual(readdirSync(root), []);
  chmodSync(root, 0o755);
  await refuses(run("hello"), /0700/);
  chmodSync(root, 0o700);
  await passes(run("hello"), "hello");
  const saved = snapshot();
  const bytes = readFileSync(log, "utf8"), rows = bytes.trimEnd().split("\n");
  assert.deepEqual(rows.map(row => JSON.parse(row).type), ["input", "operation", "output", "checkpoint"]);
  assert.equal(JSON.parse(rows[3]).sha256, checksum(rows.slice(0, 3).join("\n") + "\n"));
  await passes(verify, "hello");
  await passes(run("hello"), "hello");
  await refuses(run("different"), /different input/);
  assert.deepEqual(snapshot(), saved);
  const bad = [
    "", bytes.slice(0, -1), bytes + bytes, rows.slice(1).join("\n") + "\n",
    [rows[1], rows[0], rows[2], rows[3]].join("\n") + "\n",
    bytes.replace("echo", "read_file"), bytes.replace('"result":"hello"', '"result":"other"'),
    bytes.replace('"events":3', '"events":2'), bytes.replace(checksum("hello"), "0".repeat(64)),
    bytes.replace(JSON.parse(rows[3]).sha256, "1".repeat(64)), "x".repeat(96 * 1024 + 1),
  ];
  for (const variant of bad) {
    writeFileSync(log, variant);
    const broken = snapshot();
    await refuses(verify, /invalid offline task journal/);
    await refuses(run("hello"), /invalid offline task journal/);
    assert.deepEqual(snapshot(), broken);
  }
  rmSync(log);
  const other = join(temp, "other");
  writeFileSync(other, bytes, { mode: 0o600 });
  symlinkSync(other, log);
  await refuses(run("hello"), /invalid offline task journal/);
  await refuses(verify, /invalid offline task journal/);
  assert.equal(readFileSync(other, "utf8"), bytes);
  rmSync(log);
  const choices = ["λ\n\"雪\"\\", "other", "third", "x".repeat(4096)];
  const writers = await Promise.all(choices.map(text => collect(spawn(run(text)))));
  const winner = writers.findIndex(result => result.code === 0);
  assert(winner >= 0);
  for (let i = 0; i < writers.length; i++) {
    if (i === winner) assert.equal(writers[i].stdout, expected(choices[i]));
    else {
      assert.equal(writers[i].code, 1);
      assert.equal(writers[i].stdout, "");
      assert.match(writers[i].stderr, /different input|directory is busy/);
    }
  }
  await passes(verify, choices[winner]);
  assert.deepEqual(readdirSync(root), [fixture]);
  for (const text of [choices[0], choices[3]]) {
    rmSync(log);
    await passes(run(text), text);
    await passes(verify, text);
  }
  console.log(JSON.stringify({ task: "init03-smoke", hello_sha256: checksum("hello"),
    same_inode_and_bytes: true, corruptions: bad.length, refusals, competing_writers: choices.length, winners: 1 }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
