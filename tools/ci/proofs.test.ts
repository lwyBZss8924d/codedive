// Run the parser and accounting fixtures under the existing bun test tools/ci job.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { glueBudget, inputs, root, validate, type Inventory } from "../proofs/inventory";
import { terminalPath, terminalWithPolicy } from "../proofs/inventory.test";

const path = "docs/PROOF_INVENTORY.json";
const inventory: Inventory = JSON.parse(readFileSync(root + "/" + path, "utf8"));
const files = inputs();
const live = validate(files, inventory);

// The checked-in snapshot may predate a new, entirely proved library. Measure
// the actual comparison tree too, so deleting that library cannot relax the ratio.
function previousInventory() {
  const base = process.env.BASE_SHA;
  if (!base || /^0{40}$/.test(base)) return;
  if (!/^[0-9a-f]{40}$/.test(base)) throw Error("invalid BASE_SHA");
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (!git("ls-tree", "--name-only", base, "--", path)) return;
  const previous: Inventory = JSON.parse(git("show", base + ":" + path));
  const paths = new Set(git("ls-tree", "-rz", "--name-only", base, "--", "crates").split("\0"));
  const prior = new Map(files);
  const changed = git("diff", "--name-only", "-z", "--no-renames", base, "HEAD", "--", "crates");
  for (const file of changed.split("\0")) {
    if (!/\.(rt|antt)$|\/BUILD\.bazel$/.test(file)) continue;
    if (paths.has(file)) prior.set(file, git("show", base + ":" + file));
    else prior.delete(file);
  }
  return { previous, measured: validate(prior, previous) };
}

test("the live inventory records all progress without increasing glue or missing declarations", () => {
  const base = previousInventory();
  const initial = inventory.initialBaseline;
  expect(initial).toMatchObject({
    dev: "f0b982c1e0c015dd9f0d5cfadbb587f08e6237db",
    hostedLoc: 14599, ffiLoc: 960, glueLoc: 13639, nonTestLoc: 51365,
    allowance_lines: 7704, outstanding_excess_lines: 5935, milestone_15pct_gate_met: false,
  });
  const { glueLoc, nonTestLoc, missingProved } = live;
  expect(inventory.glueRatchet).toEqual({ glueLoc, nonTestLoc: nonTestLoc - live.addedProvedLoc });
  expect(inventory.missingProved).toEqual(missingProved);
  if (base) {
    const { previous, measured } = base;
    for (const label of missingProved) expect(previous.missingProved).toContain(label);
    glueBudget(inventory.glueRatchet, previous.glueRatchet);
    glueBudget(live, measured);
  }
  glueBudget(live, initial);
  expect(missingProved.length).toBeLessThanOrEqual(9);
  expect(live.explicitProved).toBe(live.proved + live.adapters + live.testHarnesses);
  expect(live.rattleTargets).toBe(live.explicitProved + missingProved.length);
  expect(live.adapters).toBeLessThanOrEqual(30);
  expect(live.support).toBe(2);
  expect(live.hostedLoc).toBe(glueLoc + live.ffiLoc);
  console.log(JSON.stringify(live));
});

test("default and strict modes agree on live lines, declarations and whole-line excess", () => {
  const allowance = Math.floor(live.nonTestLoc * 15 / 100);
  const excess = Math.max(0, live.glueLoc - allowance);
  expect(live.allowance_lines).toBe(allowance);
  expect(live.outstanding_excess_lines).toBe(excess);
  expect(live.milestone_15pct_gate_met).toBe(excess === 0);
  expect(live.explicit_proved_gate_met).toBe(live.missingProved.length === 0);
  function check(expectedExit: number, ...args: string[]) {
    const run = Bun.spawnSync([process.execPath, "tools/proofs/inventory.ts", ...args], { cwd: root });
    expect(JSON.parse(run.stdout.toString())).toEqual(live);
    expect(run.exitCode).toBe(expectedExit);
    return run.stderr.toString();
  }
  check(0);
  const milestone = check(excess ? 1 : 0, "--require-milestone-ceiling");
  if (excess) expect(milestone).toContain("exceeds 15% by " + excess + " lines");
  const attribution = check(live.missingProved.length ? 1 : 0, "--require-explicit-proved");
  for (const label of live.missingProved) expect(attribution).toContain(label);
});

test("same-length terminal queue mutation exits nonzero at the glue ratchet", () => {
  // Substitute in memory so CI never edits a tracked adapter.
  const check = Bun.spawnSync([process.execPath, "-e", `
    import { inputs, validate } from "./tools/proofs/inventory";
    import inventory from "./docs/PROOF_INVENTORY.json";
    validate(inputs().set(${JSON.stringify(terminalPath)}, await Bun.stdin.text()), inventory);
  `], { cwd: root, stdin: Buffer.from(terminalWithPolicy()) });
  expect(check.exitCode).toBe(1);
  expect(check.stderr.toString()).toContain("glue exceeds ratchet");
});
