import { policySha256 } from "./relay";
import { runMatrix } from "./runner";

const args = process.argv.slice(2);
const resume = args[0] === "--resume" ? args.splice(0, 2)[1] : undefined;
if (args[0] === "--policy" ? args.length !== 2 || resume !== undefined : ![1, 4, 6].includes(args.length)) {
    console.error("Usage: bun bench/c02-runner/cli.ts [--resume journal.jsonl] config.json [pilot.json approval.json trusted-sha256 [primary.json trusted-primary-sha256]]");
    console.error("       bun bench/c02-runner/cli.ts --policy tariff.json");
    process.exitCode = 2;
} else {
    try {
        if (args[0] === "--policy") {
            console.log(policySha256(await Bun.file(args[1]!).json()));
        } else {
            const config = await Bun.file(args[0]!).json();
            if (resume !== undefined) {
                if (config.resumeJournal !== undefined && config.resumeJournal !== resume) throw new Error("journal mismatch");
                config.resumeJournal = resume;
            }
            if ((config.manifest.runRole === "replay") !== (args.length === 6)) {
                throw new Error("primary evidence is required only for replay");
            }
            const evidence = args.length >= 4 ? {
                pilotRun: await Bun.file(args[1]!).bytes(),
                budgetApproval: await Bun.file(args[2]!).bytes(),
                trustedBudgetApprovalSha256: args[3]!,
                ...(args.length === 6 ? {
                    primaryRun: await Bun.file(args[4]!).bytes(),
                    trustedPrimaryRunSha256: args[5]!,
                } : {}),
            } : undefined;
            const { input, gate, deadlineReceiptLag } = await runMatrix(config, evidence,
                attempt => console.error(JSON.stringify(attempt)));
            console.error(JSON.stringify({ deadlineReceiptLag, gate }));
            const bytes = new TextEncoder().encode(JSON.stringify(input) + "\n");
            if (await Bun.write(Bun.stdout, bytes) !== bytes.length) throw new Error("incomplete score output");
            // Only a complete score document can return an unmet gate.
            process.exitCode = gate.pilotComplete || gate.numericConditionsMet ? 0 : 1;
        }
    } catch {
        // Never echo potentially sensitive configuration, provider errors or command lines.
        console.error("Run refused or incomplete. Check configuration, evidence and attempt receipts.");
        process.exitCode = 2;
    }
}
