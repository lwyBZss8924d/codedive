import { phase } from "./adapter";

try {
    process.exitCode = await phase(process.argv.slice(2));
} catch {
    // Runner audits phase status. Never log paths, task material, provider text or client diagnostics.
    process.exitCode = 2;
}
