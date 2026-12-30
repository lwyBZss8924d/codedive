import { cpSync, existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ARMS } from "../c02-scorer/score";
import { sha256 } from "../c02-scorer/tariff";
import type { Lock, Task } from "./cohort";
import { bytes, check, checkImage, checkPrimeBundle, codeDigest, executable, inspectTask, json } from "./pins";
import { record } from "./trace";

function write(path: string, data: string) {
    writeFileSync(path, data, { mode: 0o600, flag: "wx" });
}

function fresh(name: string) {
    const path = join(process.cwd(), name);
    mkdirSync(path, { mode: 0o700 });
    return path;
}

async function capture(argv: string[], options: { env: NodeJS.ProcessEnv; stdin: Uint8Array | "ignore" }, limit: number) {
    const proc = Bun.spawn(argv, { ...options, stdout: "pipe", stderr: "ignore" });
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of proc.stdout) {
        size += part.length;
        if (size > limit) {
            proc.kill("SIGKILL");
            break;
        }
        parts.push(part);
    }
    check(await proc.exited === 0 && size <= limit, "agent failed");
    return Buffer.concat(parts);
}

export function reward(dir: string) {
    const file = join(dir, "reward.json");
    if (lstatSync(file, { throwIfNoEntry: false })) {
        const values = json(bytes(file, 1024 * 1024));
        check(values && typeof values === "object" && !Array.isArray(values) && Object.hasOwn(values, "reward") &&
            Object.values(values).every(Number.isFinite), "bad JSON reward");
        return values.reward >= 1 ? 0 : 1;
    }
    const text = bytes(join(dir, "reward.txt"), 1024 * 1024).toString().trim();
    check(/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) && Number.isFinite(Number(text)),
        "bad scalar reward");
    return Number(text) >= 1 ? 0 : 1;
}

function sandbox(bwrap: string, task: Task, workspace: string) {
    check(task.image && lstatSync(task.image).isDirectory(), "missing frozen image");
    return [bwrap, "--unshare-all", "--die-with-parent", "--cap-drop", "ALL",
        "--ro-bind", task.image, "/", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--tmpfs", "/logs", "--tmpfs", "/c02", "--dir", "/tmp/home",
        "--bind", workspace, task.workdir];
}

export async function phase(args: string[]) {
    const [action, path, digest, stage, runId, environment, stratum, taskId, seedText, arm] = args;
    const cwd = process.cwd();
    check(args.length === 10 && process.env.HOME && process.env.TMPDIR &&
        realpathSync(process.env.HOME) === cwd && realpathSync(process.env.TMPDIR) === cwd, "runner cwd required");
    const raw = bytes(path!);
    check(sha256(raw) === digest, "lock mismatch");
    const lock: Lock = json(raw);
    const task = lock.tasks.find(t => t.taskId === taskId && t.stratum === stratum);
    const seed = Number(seedText);
    check(task && environment === lock.environmentId + "-" + digest &&
        lock.codeSha256 === codeDigest() && lock.bun === Bun.version &&
        stage === lock.stage && runId === lock.runId && task.stage === stage && ARMS.some(a => a === arm) &&
        String(seed) === seedText && lock.seeds.includes(seed), "slot or runtime mismatch");
    if (action !== "run") {
        check(!process.env.OPENAI_BASE_URL && !process.env.CODEDIVE_CHILD_BASE_URL &&
            !process.env.CODEDIVE_ATTEMPT_ID, "relay outside run");
    }
    const stamp = sha256(JSON.stringify(args.slice(2)));
    const work = join(cwd, "work");
    const prime = arm === "prime" || arm === "prime_high";
    const client = prime ? lock.prime : lock.codedive;
    const box = lock.bwrap && (await executable(lock.bwrap)).path;
    const binary = box ? (prime ? "/c02/client/prime-agent" : "/c02/codedive") : client.path;
    const agentBox = box ? [...sandbox(box, task, work), "--chdir", "/c02", "--ro-bind",
        prime ? dirname(client.path) : client.path, prime ? "/c02/client" : binary] : [];
    const env = {
        PATH: box ? "/usr/local/bin:/usr/bin:/bin" : process.env.PATH!,
        HOME: box ? "/tmp/home" : fresh(action + "-home"),
        TMPDIR: box ? "/tmp" : fresh(action + "-tmp"),
        C02_SEED: seedText!,
    };
    if (action !== "verify") await executable(client);
    if (action === "prepare") {
        const actual = await inspectTask(task.dir);
        check(actual.datasetSha256 === task.datasetSha256 && actual.evaluatorSha256 === task.evaluatorSha256 &&
            sha256(bytes(task.license.path)) === task.license.sha256, "installation changed");
        if (box) {
            await checkImage(task.image!, task.imageSha256!);
            if (prime) await checkPrimeBundle(client);
        }
        const src = box ? join(task.image!, task.workdir) : join(task.dir, "environment/workspace");
        fresh("work");
        if (box || existsSync(src)) {
            check(lstatSync(src).isDirectory(), "workspace must be a directory");
            cpSync(src, work, { recursive: true, verbatimSymlinks: true });
        }
        const version = await capture([...agentBox, binary, "--version"], {
            env: { ...env, PI_OFFLINE: "1", DO_NOT_TRACK: "1" }, stdin: "ignore",
        }, 256);
        check([client.version, (prime ? "prime-agent " : "codedive ") + client.version].includes(version.toString().trim()),
            "wrong client version");
        write("prepared", stamp);
        return 0;
    }
    check(lstatSync(work).isDirectory() && bytes("prepared").toString() === stamp, "missing preparation");
    if (action === "run") {
        const prompt = bytes(join(task.dir, "instruction.md"));
        check(sha256(prompt) === task.promptSha256, "task changed after preparation");
        const socket = join(cwd, "relay.sock");
        const trace = record(socket, lock, prime, seed, prompt);
        try {
            const script = join(import.meta.dir, "client.ts");
            const inner = box ? [
                ...agentBox, "--ro-bind", process.execPath, "/c02/bun",
                "--ro-bind", script, "/c02/client.ts", "--ro-bind", socket, "/c02/relay.sock",
                "--", "/c02/bun", "--no-env-file", "--no-install", "/c02/client.ts",
            ] : [process.execPath, "--no-env-file", "--no-install", script];
            const { model, maxInputTokens, maxOutputTokens } = lock.model;
            const answer = await capture([...inner, binary, box ? task.workdir : work, arm!, model, lock.thinking, String(maxInputTokens),
                String(maxOutputTokens), trace.id, box ? "/c02/relay.sock" : socket, String(seed)],
                { env, stdin: prompt }, 32 * 1024 * 1024);
            const { data, trajectorySha256 } = trace.finish(answer);
            write("trajectory.json", data);
            write("result.json", JSON.stringify({ trajectorySha256 }));
            return 0;
        } finally {
            await trace.server.stop(true);
        }
    }
    check(action === "verify", "unexpected phase");
    const current = await inspectTask(task.dir);
    check(current.evaluatorSha256 === task.evaluatorSha256 && current.datasetSha256 === task.datasetSha256,
        "task or verifier drift");
    const tests = join(task.dir, "tests");
    const logs = fresh("grading");
    const cmd = box ? [
        ...sandbox(box, task, work), "--ro-bind", tests, "/tests", "--bind", logs, "/logs/verifier",
        "--chdir", task.workdir, "--", "/bin/bash", "/tests/test.sh",
    ] : ["/bin/bash", join(tests, "test.sh")];
    const grader = Bun.spawn(cmd, {
        cwd: work, timeout: task.verifyMs, killSignal: "SIGKILL",
        env: { ...env, TEST_DIR: box ? "/tests" : tests, VERIFIER_LOGS_DIR: box ? "/logs/verifier" : logs },
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    const status = await grader.exited;
    check(!grader.signalCode && status < 128, "verifier interrupted");
    // Both Harbor and verifiers v1 use the fresh reward even on an ordinary nonzero test exit.
    return reward(logs);
}
