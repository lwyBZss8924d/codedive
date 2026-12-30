// Linux PTY fixture for the external sys_probe tty diagnostic.
import assert from "node:assert/strict";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

assert(process.platform === "linux", "Linux PTY required");
const supplied = Bun.argv[2];
assert(supplied && isAbsolute(supplied) && Bun.argv.length === 3,
  "usage: bun tty-test.ts /absolute/sys_probe");
const probe = realpathSync(supplied);
assert(statSync(probe).isFile(), "probe must be an executable file");
accessSync(probe, constants.X_OK);

const rows = 24, cols = 96;
const env = { LC_ALL: "C", PATH: "/usr/bin:/bin", TERM: "xterm-256color" };

async function until<T>(label: string, sample: () => T | undefined, ms: number): Promise<T> {
  const deadline = performance.now() + ms;
  do {
    const result = sample();
    if (result !== undefined) return result;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw Error(label + " timed out");
}

const plain = Bun.spawnSync({
  cmd: [probe, "tty"], env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  timeout: 3000, killSignal: "SIGKILL", maxBuffer: 8192,
});
assert(!plain.signalCode && plain.exitCode > 0, "non-TTY input must end with an ordinary rejection");
assert(!/^(raw |byte )/m.test(plain.stdout.toString()), "non-TTY input reported a successful raw read");

// GNU timeout --foreground keeps the test probe in the PTY's foreground
// group and bounds it independently if the parent assertion fails.
const wrapper = [
  "set -eu",
  "stty icanon echo",
  "before=$(stty -g)",
  'trap \'stty "$before" 2>/dev/null || :\' EXIT',
  'printf "before %s\\n" "$before"',
  'timeout --foreground --kill-after=1s 6s "$1" tty',
  "after=$(stty -g)",
  'printf "after %s\\n" "$after"',
].join("\n");

let text = "", overflow = false;
const decoder = new TextDecoder();
const terminal = new Bun.Terminal({
  rows, cols,
  data(_, bytes) {
    if (overflow) return;
    text += decoder.decode(bytes, { stream: true });
    overflow = text.length > 8192;
  },
});

function lines() {
  assert(!overflow, "fixture PTY output exceeded 8 KiB");
  return text.split("\n").slice(0, -1).map(line => line.replace(/\r$/, ""));
}

try {
  const child = Bun.spawn({
    cmd: ["/bin/sh", "-c", wrapper, "codedive-tty-fixture", probe],
    env, terminal,
  });
  const alive = () => child.exitCode === null && !child.signalCode;
  const waitExit = (ms: number) => until("fixture wrapper exit", () => alive() ? undefined : true, ms);
  try {
    const before = await until("raw-mode readiness", () => {
      assert(alive(), "probe exited before reporting raw mode");
      const output = lines();
      if (output.length < 2) return;
      assert.match(output[0], /^before [0-9a-f:]+$/i, "missing terminal mode snapshot");
      assert.equal(output[1], "raw " + rows + " " + cols);
      assert.equal(output.length, 2, "probe reported input before any byte was written");
      return output[0].slice("before ".length);
    }, 4000);

    await Bun.sleep(60);
    assert(alive() && lines().length === 2, "probe did not wait for input");
    assert.equal(terminal.write(Uint8Array.of(90)), 1, "the PTY did not accept the test byte");
    const observation = await until("one byte without newline", () => lines()[2], 2000);
    assert.equal(observation, "byte 90", "wrong byte or unexpected terminal echo");

    await waitExit(5000);
    assert.equal(await child.exited, 0);
    assert(!child.signalCode);
    const output = await until("restored mode snapshot", () => {
      const complete = lines();
      return complete.length >= 4 ? complete : undefined;
    }, 1000);
    assert.deepEqual(output, ["before " + before, "raw " + rows + " " + cols, "byte 90", "after " + before]);
    assert.equal(text.split("\n").at(-1), "", "unexpected trailing terminal output");
    console.log("PASS non-TTY rejection, 24x96 PTY, unbuffered byte 90 and exact canonical/echo restoration");
  } finally {
    if (alive()) {
      try {
        await waitExit(7200);
      } catch (error) {
        if (alive()) child.kill("SIGKILL");
        await waitExit(2000);
        throw error;
      }
    }
    await child.exited;
  }
} finally {
  terminal.close();
}
