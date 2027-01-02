import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const check = join(import.meta.dir, "check.sh");

// The Git tree is real. A process-local wrapper can fail a selected read.
// Substitute Bun only in the nested command so it does not run these tests recursively.
function run(failure: string) {
  const cwd = mkdtempSync(join(tmpdir(), "ci-guards-"));
  const git = Bun.which("git")!;
  const clean = { HOME: cwd, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
  try {
    const init = (args: string[]) => {
      const child = Bun.spawnSync({ cmd: [git, ...args], cwd, env: clean });
      if (child.exitCode !== 0) throw new Error("test repository setup failed");
      return child.stdout.toString().trim();
    };
    init(["init", "-q", "--template="]);
    writeFileSync(join(cwd, "tracked"), "one\n");
    if (failure === "runner") {
      mkdirSync(join(cwd, "bench/c01-runner"), { recursive: true });
      writeFileSync(join(cwd, "bench/c01-runner/runner.test.ts"), "");
    }
    init(["add", "tracked", ...(failure === "runner" ? ["bench"] : [])]);
    const tree = init(["write-tree"]);
    const head = init(["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit-tree", tree, "-m", "fixture"]);
    init(["update-ref", "HEAD", head]);
    writeFileSync(join(cwd, "git"), `#!/bin/sh
if [ "$1" = status ]; then
    if [ "$FAILURE" = first ] || { [ "$FAILURE" = final ] && [ -f started ]; }; then exit 128; fi
    touch started
fi
case "$1" in
    cat-file|ls-tree)
        case "$*" in
            *bench/*)
                if [ "$FAILURE" = discovery ]; then exit 129; fi
                if [ "$FAILURE" = previous ] && [ -f inspected ]; then exit 128; fi
                touch inspected ;;
        esac ;;
esac
exec "$REAL_GIT" "$@"
`, { mode: 0o700 });
    writeFileSync(join(cwd, "bun"), `#!/bin/sh
if [ "$1" = --version ]; then echo 1.3.14; fi
if [ "$1" = tools/ci/bitter-lesson.ts ] && [ "$FAILURE" = bitter ]; then exit 31; fi
if [ "$*" = "test bench/c01-runner/runner.test.ts" ]; then exit 32; fi
if [ "$*" = "test tools/proofs/mutation-gate.test.ts" ] && [ "$FAILURE" = mutation ]; then exit 33; fi
`, { mode: 0o700 });
    const env: Record<string, string> = {
      ...clean, PATH: cwd + ":" + clean.PATH, FAILURE: failure, REAL_GIT: git,
    };
    if (failure === "index") {
      env.GIT_INDEX_FILE = join(cwd, "bad-index");
      writeFileSync(env.GIT_INDEX_FILE, "invalid\n");
    }
    if (failure === "dirty") writeFileSync(join(cwd, "tracked"), "two\n");
    return Bun.spawnSync({ cmd: ["bash", check, head, head], cwd, env, timeout: 10000 });
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

test("genuine absence on both sides succeeds", () => {
  const result = run("none");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().match(/absent on both revisions/g)).toHaveLength(2);
});

test("the candidate check propagates Bitter Lesson, runner and mutation coverage failures", () => {
  expect(run("bitter").exitCode).toBe(31);
  expect(run("runner").exitCode).toBe(32);
  expect(run("mutation").exitCode).toBe(33);
});

for (const failure of ["first", "final", "index", "dirty", "discovery", "previous"]) {
  test("reject failed repository check " + failure, () => {
    const result = run(failure);
    expect(result.signalCode).toBeFalsy();
    expect(result.exitCode).toBeGreaterThan(0);
    if (failure === "discovery" || failure === "previous") {
      expect(result.stdout.toString()).not.toContain("absent on both revisions");
    }
  });
}
