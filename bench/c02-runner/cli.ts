import { policySha256 } from "./relay";
import { runMatrix } from "./runner";

const args = process.argv.slice(2);
if (args[0] === "--policy" ? args.length !== 2 : ![1, 4].includes(args.length)) {
    console.error("Usage: bun bench/c02-runner/cli.ts config.json [pilot.json approval.json trusted-sha256]");
    console.error("       bun bench/c02-runner/cli.ts --policy tariff.json");
    process.exitCode = 2;
} else {
    try {
        if (args[0] === "--policy") {
            console.log(policySha256(await Bun.file(args[1]!).json()));
        } else {
            const evidence = args.length === 4 ? {
                pilotRun: await Bun.file(args[1]!).bytes(),
                budgetApproval: await Bun.file(args[2]!).bytes(),
                trustedBudgetApprovalSha256: args[3]!,
            } : undefined;
            const { input, gate, deadlineReceiptLag } = await runMatrix(await Bun.file(args[0]!).json(), evidence,
                attempt => console.error(JSON.stringify(attempt)));
            console.error(JSON.stringify({ deadlineReceiptLag, gate }));
            console.log(JSON.stringify(input));
            if (!gate.pilotComplete && !gate.numericConditionsMet) process.exitCode = 1;
        }
    } catch {
        // Never echo potentially sensitive configuration, provider errors or command lines.
        console.error("Run refused or incomplete. Check configuration, evidence and attempt receipts.");
        process.exitCode = 2;
    }
}
