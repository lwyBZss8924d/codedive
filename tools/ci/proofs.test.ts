// Discovered by the existing CI command `bun test tools/ci`.
import { expect, test } from "bun:test";
import { root } from "../proofs/inventory";
import { terminalPath, terminalWithPolicy } from "../proofs/inventory.test";
import { checkTables } from "../../bench/protocol-parity/verify";

test("the pinned daemon manifest matches the wire kernel and AnTT model", checkTables);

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
