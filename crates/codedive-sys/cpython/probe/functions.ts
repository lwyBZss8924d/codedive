// Real, offline print turns. No account, API credential or network beyond loopback.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [, , client, python, library, ...rest] = Bun.argv;
assert(process.platform === "linux" && client && python && library && !rest.length &&
  [client, python, library].every(isAbsolute), "usage: bun functions.ts /abs/codedive /abs/python3.11 /abs/plugin");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-functions-"));
const cwd = join(root, "project");
const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
const read = (path: string) => readFileSync(join(cwd, path), "utf8");
const chmod = (path: string, bits: number) => chmodSync(join(cwd, path), bits);
const mode = (path: string) => statSync(join(cwd, path)).mode & 0o777;
const model = "file-checks";
type Step = { name: string; args: object; error?: boolean; check: (text: string) => void };
const cell = (code: string, check: (text: string) => void, error = false): Step =>
  ({ name: "python_repl", args: { code }, check, error });
const patch = (end: string) => "*** Begin Patch\n*** Update File: one\n@@\n-red\n+RED\n" +
  "*** Update File: two\n@@\n-" + end + "\n+BLUE\n*** End Patch";
const good = patch("blue"), bad = patch("missing");
const fileTools = ["read", "edit", "apply_patch"];
const baseline = ["read_file", "list_files", "echo"];
let total = 0;

async function exercise(label: string, options: object, offered: string[], steps: Step[]) {
  const home = join(root, label), observations: string[] = [], faults: unknown[] = [];
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "settings.json"), JSON.stringify(options), { mode: 0o600 });
  let posts = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 20, async fetch(req) {
    try {
      const i = posts++;
      assert(i <= steps.length, "extra provider POST");
      assert.equal(req.method, "POST");
      assert(!req.headers.has("authorization"));
      const body = await req.json();
      assert.equal(body.model, model);
      assert.deepEqual(body.tools.map((x: any) => x.function.name).sort(), [...offered].sort());
      if (i > 0) {
        const previous = steps[i - 1], result = body.messages.at(-1);
        assert.equal(result.role, "tool");
        assert.equal(result.tool_call_id, label + i);
        assert.equal(typeof result.content, "string");
        previous.check(result.content);
        observations.push(result.content);
      }
      const step = steps[i];
      const delta = step ? { tool_calls: [{ index: 0, id: label + (i + 1), type: "function",
        function: { name: step.name, arguments: JSON.stringify(step.args) } }] } : { content: "OK " + label };
      const event = (delta: object, finish_reason: string | null) => "data: " +
        JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      return new Response(event(delta, null) + event({}, step ? "tool_calls" : "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } catch (e) { faults.push(e); return new Response(null, { status: 400 }); }
  } });
  const child = Bun.spawn([client, "--offline", "--model", model, "--base-url",
    "http://127.0.0.1:" + server.port + "/v1", "-p", label], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { CODEDIVE_HOME: home, HOME: root, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TMPDIR: root },
  });
  const timer = setTimeout(() => {
    faults.push(new Error("print watchdog expired"));
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }, 30000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (faults.length) throw faults[0];
    assert.equal(code, 0, err.slice(-320));
    assert.equal(out, "OK " + label + "\n");
    assert.equal(posts, steps.length + 1);
    const folder = join(home, "sessions"), paths = readdirSync(folder).filter(p => p.endsWith(".jsonl"));
    assert.equal(paths.length, 1);
    const rows = readFileSync(join(folder, paths[0]), "utf8").trimEnd().split("\n").map(row => JSON.parse(row));
    const results = rows.filter(r => r.message?.role === "toolResult").map(r => r.message);
    assert.deepEqual(results.map(m => [m.toolCallId, m.isError, m.content.map((p: any) => p.text).join("\n")]),
      steps.map((s, i) => [label + (i + 1), !!s.error, observations[i]]));
    total += posts;
  } finally { clearTimeout(timer); server.stop(true); }
}

try {
  mkdirSync(cwd, { mode: 0o700 });
  write("one", "red\r\n"); chmod("one", 0o755);
  write("two", "blue\n");
  write("shared", "one\n");
  write("unread", "before\n");
  write("stale", "same\n");
  write("legacy", "original\n");
  write("restricted", "keep\n");
  write("through-path", "text\n");
  symlinkSync("unread", join(cwd, "alias"));
  const enabled = { tools: { allowEdit: true }, cell: { python, library } };
  const all = [...baseline, ...fileTools, "python_repl"];
  await exercise("ledger", enabled, all, [
    { name: "read", args: { path: "shared" }, check: t => assert.equal(t, "1: one\n") },
    cell("import pickle, copy, rlm, os\nfrom pathlib import Path\n" +
      "initial = os.stat('shared').st_ino\nchange = edit('shared', 'one', 'two')\n" +
      "assert os.stat('shared').st_ino == initial\n" +
      "assert not hasattr(change, 'output')\nvalue = await change\n" +
      "assert pickle.loads(pickle.dumps(value)) == copy.deepcopy(value)\n" +
      "try: await change\nexcept RuntimeError: pass\nelse: raise AssertionError('ran twice')\n" +
      "print(value)", text => {
        assert.equal(text, "Edited shared\n"); assert.equal(read("shared"), "two\n");
      }),
    cell("assert Path('through-path').read_text() == 'text\\n'\n" +
      "assert (await echo(text='value')) == 'value'\n" +
      "assert 'shared' in await list_files()\n" +
      "assert (await read_file('shared')) == 'two\\n'\n" +
      "assert await rlm.read(Path('shared'), offset=1, limit=1) == '1: two\\n'\n" +
      "print('read complete')", t => assert.equal(t, "read complete\n")),
    cell("import asyncio\nasync with asyncio.TaskGroup() as group:\n" +
      "    tasks = [group.create_task(echo(text)) for text in ('a', 'b')]\n" +
      "late = asyncio.create_task(edit('shared', 'two', 'never'))\nlate.cancel()\n" +
      "try: await late\nexcept asyncio.CancelledError: print([task.result() for task in tasks])\n" +
      "gone = edit('shared', 'two', 'never')\ngone.close()\ntry: await gone\nexcept Exception: print('closed')", t => {
        assert.equal(t, "['a', 'b']\nclosed\n"); assert.equal(read("shared"), "two\n");
      }),
    { name: "edit", args: { path: "through-path", old_str: "text", new_str: "next" },
      check: t => { assert.match(t, /-1 text\n\+1 next/); assert.equal(read("through-path"), "next\n"); } },
    { name: "read_file", args: { path: "legacy" }, check: t => assert.deepEqual(JSON.parse(t), { text: "original\n" }) },
    cell("before = os.stat('legacy').st_ino\n" +
      "later = rlm.host_request('edit', {'path':'legacy', 'old_str':'original', 'new_str':'revised'})\n" +
      "assert os.stat('legacy').st_ino == before\n" +
      "assert 'Edited legacy' in await later\n" +
      "try: await later\nexcept RuntimeError: pass\nelse: raise AssertionError('duplicate dispatch')\n" +
      "sync = rlm.host_request_sync('echo', {'text':'sync'})\n" +
      "raw = await rlm.repl.host_request({'type':'echo', 'text':'raw'})\n" +
      "assert raw == {'status':'ok', 'result':{'text':'raw'}} and sync == {'text':'sync'}\n" +
      "assert rlm.repl.host_request_sync({'type':'echo','text':'raw'}) == raw\n" +
      "print('typed and raw')", t => { assert.equal(t, "typed and raw\n"); assert.equal(read("legacy"), "revised\n"); }),
    cell("open('stale').read()\nprint('read before external replacement')", t => {
      assert.match(t, /read before external/); write("stale", "else\n");
    }),
    cell("await edit('stale', 'else', 'oops')", t => {
      assert.match(t, /changed on disk/); assert.equal(read("stale"), "else\n");
    }, true),
    cell("with open('unread', 'a') as not_readable: pass\n" +
      "await edit('unread', 'before', 'never')", t => {
        assert.match(t, /Read unread before/); assert.equal(read("unread"), "before\n");
      }, true),
    cell("await apply_patch.run(" + JSON.stringify(bad) + ")", t => {
      assert.match(t, /hunk|match/i); assert.equal(read("one"), "red\r\n"); assert.equal(read("two"), "blue\n");
    }, true),
    cell("result = await apply_patch(" + JSON.stringify(good) + ")\n" +
      "assert pickle.loads(pickle.dumps(result)) == copy.deepcopy(result)\nprint(result)", t => {
        assert.match(t, /Applied patch: 2/); assert.equal(read("one"), "RED\r\n");
        assert.equal(mode("one"), 0o755); assert.equal(read("two"), "BLUE\n");
      }),
    { name: "read", args: { path: "alias" }, error: true, check: t => assert.match(t, /error/) },
    { name: "read", args: { path: "../outside" }, error: true, check: t => assert.match(t, /error/) },
    cell("before_death = 42\nos._exit(7)", t => {
      assert.match(t, /restart/i); assert.match(t, /without the previous variables/);
    }, true),
    cell("print('before_death' in globals())", t => assert.equal(t, "False\n")),
  ]);
  await exercise("missing", { tools: { allowEdit: true }, cell: { python: join(root, "none"), library } },
    [...baseline, ...fileTools], [
      { name: "read", args: { path: "two" }, check: t => assert.match(t, /1: BLUE/) },
      { name: "edit", args: { path: "two", old_str: "BLUE", new_str: "new" }, check: t => assert.match(t, /\+1 new/) },
      { name: "apply_patch", args: { patch: "*** Begin Patch\n*** Add File: added\n+hello\n*** End Patch" },
        check: t => { assert.match(t, /Applied patch/); assert.equal(read("added"), "hello\n"); } },
    ]);
  await exercise("disabled", {}, baseline, [
    { name: "edit", args: { path: "restricted", old_str: "keep", new_str: "oops" },
      error: true, check: t => assert.match(t, /allowEdit/) },
  ]);
  await exercise("policy", { tools: { allowEdit: true }, cell: { python, library, deny: ["edit", "apply_patch"] } },
    [...baseline, "read", "python_repl"], [
      cell("assert 'edit' not in globals() and not hasattr(rlm, 'apply_patch')\n" +
        "await rlm.host_request('edit', {'path':'restricted','old_str':'keep','new_str':'oops'})",
        t => assert.match(t, /deny:edit/), true),
      { name: "edit", args: { path: "restricted", old_str: "keep", new_str: "oops" },
        error: true, check: t => assert.match(t, /deny:edit/) },
    ]);
  assert.equal(read("restricted"), "keep\n");
  assert(!existsSync(join(root, "outside")));
  console.log(JSON.stringify({ provider_posts: total, sessions: 4, numbered_diff: true, model_restart: true,
    whole_patch_preflight: true, crlf_and_mode: true, no_interpreter: true, policy: true }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
