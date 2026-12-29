import { inputSchema, score } from "./score";

const help = [
  "Usage: bun bench/c01-scorer/cli.ts <observations.json|->",
  "",
  "Score a complete frozen C01 run from " + inputSchema + " JSON.",
  "Use - to read stdin. The JSON report cannot grant independent acceptance.",
].join("\n");

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(help);
} else if (args.length !== 1 || args[0].startsWith("--")) {
  console.error(help);
  process.exitCode = 2;
} else {
  let source: string;
  let input: unknown;
  try {
    source = await (args[0] === "-" ? Bun.stdin : Bun.file(args[0])).text();
    input = JSON.parse(source);
  } catch {
    console.error("C01 input could not be read as JSON");
    process.exit(2);
  }
  const report = score(input);
  console.log(JSON.stringify(report, null, 2));
  if (report.status === "invalid") process.exitCode = 1;
}
