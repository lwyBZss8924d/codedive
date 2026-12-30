import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseJson } from "../c02-runner/json";
import { sha256 } from "../c02-scorer/tariff";

export class InputError extends Error {}

export function check(ok: unknown, message: string): asserts ok {
    if (!ok) throw new InputError(message);
}

export function json(bytes: Uint8Array | string) {
    return parseJson(bytes, () => { throw new InputError("duplicate key"); });
}

export function bytes(path: string, limit = 64 * 1024 * 1024) {
    const info = lstatSync(path);
    check(info.isFile() && info.size > 0 && info.size <= limit, "invalid input file");
    return readFileSync(path);
}

export function inside(root: string, path: string) {
    check(typeof path === "string" && path.split("/").every(part =>
        part && part !== "." && part !== ".." && !/[\\\x00-\x1f]/.test(part)), "invalid relative path");
    const full = join(root, path);
    check(realpathSync(full) === full, "path crosses a link");
    return full;
}

export interface Pin { path: string; sha256: string }
export interface Client extends Pin { version: string; bundleSha256?: string }

export async function fileDigest(path: string) {
    check(lstatSync(path).isFile(), "expected regular file");
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
    return hash.digest("hex");
}

export async function executable(pin: Pin) {
    const path = realpathSync(pin.path);
    accessSync(path, constants.X_OK);
    check(await fileDigest(path) === pin.sha256, "executable digest mismatch");
    return { path, sha256: pin.sha256 };
}

// Images may contain Linux symlinks. Hash the link itself, never its host target.
export async function treeDigest(path: string, image = false): Promise<string> {
    const s = lstatSync(path);
    if (image && s.isSymbolicLink()) return sha256(JSON.stringify(["link", readlinkSync(path)]));
    if (s.isFile()) {
        if (!image && s.size > 0 && s.size < 1024) {
            check(!readFileSync(path).toString().startsWith("version https://git-lfs.github.com/spec/"), "missing LFS data");
        }
        return sha256(JSON.stringify(["file", s.mode & 0o7777, await fileDigest(path)]));
    }
    check(s.isDirectory(), "unsupported tree entry");
    const items = [];
    for (const name of readdirSync(path).sort()) items.push([name, await treeDigest(join(path, name), image)]);
    return sha256(JSON.stringify(["dir", s.mode & 0o7777, items]));
}

export async function checkPrimeBundle(client: Client) {
    const root = dirname(client.path);
    check(client.bundleSha256 && /^[0-9a-f]{64}$/.test(client.bundleSha256) &&
        client.path.endsWith("/prime-agent") && existsSync(join(root, "kernel-venv/bin/python")) &&
        await treeDigest(root, true) === client.bundleSha256, "expected dedicated pinned Prime installation");
}

export async function checkImage(root: string, digest: string) {
    for (const mount of ["tmp", "dev", "proc", "tests", "logs", "c02"]) {
        check(lstatSync(inside(root, mount)).isDirectory(), "missing sandbox mount point");
    }
    check(!readdirSync(join(root, "tests")).length && !existsSync(join(root, "solution")) &&
        await treeDigest(root, true) === digest, "invalid or changed task image");
}

export interface License extends Pin { id: string }

export function licenseFile(root: string, license: License, approved: Record<string, string>) {
    const path = inside(root, license.path);
    check(typeof license.id === "string" && /^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(license.id) &&
        !/^(unknown|noassertion|none|unlicensed)$/i.test(license.id) && Object.hasOwn(approved, license.id) &&
        approved[license.id] === license.sha256 && sha256(bytes(path)) === license.sha256, "unapproved license");
    return { id: license.id, path, sha256: license.sha256 };
}

// Only single-step, file-graded, offline tasks. Never traverse a solution directory.
export async function inspectTask(dir: string) {
    const instruction = inside(dir, "instruction.md");
    const config = inside(dir, "task.toml");
    const tests = inside(dir, "tests");
    const script = lstatSync(inside(tests, "test.sh"));
    check(script.isFile() && script.size > 0, "missing verifier");
    const meta = Bun.TOML.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(config))) as any;
    const v = meta.verifier ?? {};
    check(!meta.steps && !existsSync(join(dir, "trajectory.json")) &&
        !v.environment && (!v.environment_mode || v.environment_mode === "shared") &&
        !v.collect?.length && v.user == null && !Object.keys(v.env ?? {}).length &&
        !Object.keys(meta.environment?.env ?? {}).length, "unsupported task configuration");
    const timeout = v.timeout_sec ?? 600;
    check(Number.isFinite(timeout) && timeout > 0, "invalid verifier timeout");
    const environment = join(dir, "environment");
    const prompt = bytes(instruction);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(prompt);
    check(text.trim() && !text.startsWith("version https://git-lfs.github.com/spec/"), "unavailable task input");
    const promptSha256 = sha256(prompt);
    const datasetSha256 = sha256(JSON.stringify([await treeDigest(config), promptSha256,
        existsSync(environment) ? await treeDigest(environment) : null]));
    return { datasetSha256, promptSha256, evaluatorSha256: await treeDigest(tests), license: meta.task?.license ?? meta.metadata?.license,
        verifyMs: Math.min(600_000, Math.ceil(timeout * 1000)) };
}

export function codeDigest() {
    return sha256(JSON.stringify(["pins.ts", "cohort.ts", "cli.ts", "adapter.ts", "client.ts", "trace.ts",
        "../c02-runner/runner.ts", "../c02-runner/relay.ts", "../c02-runner/atif.ts", "../c02-runner/json.ts",
        "../c02-runner/cli.ts", "../c02-scorer/protocol.json", "../c02-scorer/tariff.ts",
        "../c02-scorer/check.ts", "../c02-scorer/score.ts"].map(name => sha256(bytes(join(import.meta.dir, name))))));
}
