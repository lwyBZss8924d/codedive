import { lstatSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { score as scoreObservations } from "../c01-scorer/score";
import { runBenchmark } from "./runner";

const usage = "Usage: bun bench/c01-runner/cli.ts --config manifest.json --out observations.json [--score report.json]";
function save(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string" }, out: { type: "string" }, score: { type: "string" }, help: { type: "boolean" },
    },
  });
  const { config, out, score } = values;
  if (values.help) {
    console.log(usage);
  } else if (!config || !out || score === "" || (score && resolve(score) === resolve(out)) ||
             lstatSync(out, { throwIfNoEntry: false }) || (score && lstatSync(score, { throwIfNoEntry: false }))) {
    throw new Error("invalid paths");
  } else {
    const manifest = await Bun.file(config).json();
    let observations: unknown;
    try {
      await runBenchmark(manifest, current => { observations = current; });
    } finally {
      // Preserve the live prefix even if setup of a later block throws.
      if (observations) save(out, observations);
    }
    const report = scoreObservations(observations);
    if (score) save(score, report);
    if (report.status === "invalid") {
      console.error(report.reason);
      process.exitCode = 1;
    }
  }
} catch {
  console.error(usage + "\nCheck the manifest and use new, distinct output paths.");
  process.exitCode = 2;
}
