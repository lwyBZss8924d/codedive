// Web search from a Python cell, through a proxy to a local server with the name of the real service.
import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createConnection, createServer as createProxy, type AddressInfo } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { createServer } from "node:tls";

const [, , binary, python, library, ...extra] = Bun.argv;
assert(process.platform === "linux" && [binary, python, library].every(path => path && isAbsolute(path)) && !extra.length,
  "usage: bun search.ts /abs/codedive /abs/python3.11 /abs/cells");
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/cd-search-")), project = join(root, "project");
const cert = join(root, "cert.pem"), key = join(root, "key.pem"), marker = "fixture-search-key";
mkdirSync(project);
const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
  "-subj", "/CN=fixture", "-addext", "subjectAltName=DNS:google.serper.dev,DNS:ydc-index.io", "-keyout", key, "-out", cert]);
assert(made.success, made.stderr.toString());

const searches: string[] = [];
let held = false, dropped = 0;
const service = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, socket => {
  let text = "";
  socket.on("error", () => {}).on("data", piece => {
    text += piece;
    const end = text.indexOf("\r\n\r\n");
    if (end < 0 || text.length < end + 4 + Number(text.match(/Content-Length: (\d+)/)?.[1] ?? 0)) return;
    searches.push(text);
    const eco = text.startsWith("GET ");
    const query = eco ? new URL("https://x" + text.split(" ")[1]).searchParams.get("query") : JSON.parse(text.slice(end + 4)).q;
    if (query === "hold") {
      socket.on("close", () => { dropped = performance.now(); });
      held = true;
      return;
    }
    const hit = { title: "About " + query, [eco ? "url" : "link"]: "https://item.invalid/", [eco ? "description" : "snippet"]: "An excerpt" };
    const body = query === "broken" ? "private details" : JSON.stringify(eco ? { results: { web: [hit] } } : { organic: [hit] });
    socket.end(`HTTP/1.1 ${query === "broken" ? 500 : 200} Fixture\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
});
service.listen(0, "127.0.0.1");
await once(service, "listening");

// The only way to the service. Anything else that asks it is a fault.
const tunnels: string[] = [];
let mute = false;
const proxy = createProxy(socket => {
  socket.on("error", () => {}).once("data", head => {
    tunnels.push(head.toString().split("\r\n")[0]!);
    if (mute) { socket.on("close", () => { dropped = performance.now(); }); held = true; return; }
    const target = connect((service.address() as AddressInfo).port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      socket.pipe(target).pipe(socket);
    });
    target.on("error", () => socket.destroy());
  });
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");

// The prompt is the code of the cell. The next request brings its output.
const results: string[] = [];
let system = "";
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(request) {
  const { messages } = await request.json() as { messages: { role: string; content: string }[] };
  const last = messages.at(-1)!;
  system = messages[0]!.content;
  if (last.role === "tool") results.push(last.content);
  // The answer brings the key of the search in two pieces.
  if (last.content === "reveal") return new Response(async function* () {
    for (const choice of [{ delta: { content: marker.slice(0, 9) } }, { delta: { content: marker.slice(9) + " end" }, finish_reason: "stop" }]) {
      yield `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
      await Bun.sleep(100);
    }
    yield "data: [DONE]\n\n";
  } as never, { headers: { "Content-Type": "text/event-stream" } });
  const call = { id: "call-" + messages.length, type: "function", function: { name: "python_repl", arguments: JSON.stringify({ code: last.content }) } };
  return Response.json({ choices: [last.role === "tool" ? { message: { content: "done" }, finish_reason: "stop" }
    : { message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] });
} });
writeFileSync(join(root, "models.json"), JSON.stringify({ providers: { local: { baseUrl: provider.url.origin + "/v1",
  api: "openai-completions", apiKey: "fixture-provider-key", models: [{ id: "unit" }] } } }));
const settings = (more: object) => writeFileSync(join(root, "settings.json"),
  JSON.stringify({ defaultProvider: "local", defaultModel: "unit", cell: { python, library }, ...more }));
const env = { HOME: root, CODEDIVE_HOME: root, TMPDIR: root, XDG_RUNTIME_DIR: root, PATH: "/usr/bin:/bin", LC_ALL: "C",
  HTTPS_PROXY: "http://127.0.0.1:" + (proxy.address() as AddressInfo).port, NODE_EXTRA_CA_CERTS: cert, SERPER_API_KEY: ` ${marker} ` };

async function run(code: string, vars: Record<string, string> = env, ...args: string[]) {
  const child = Bun.spawn([binary!, "--no-session", ...args, "-p", code],
    { cwd: project, env: vars, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30000 });
  return Promise.all([child.exited, new Response(child.stderr).text()]);
}
async function cell(...call: Parameters<typeof run>) {
  const [exit, err] = await run(...call);
  assert.equal(exit, 0, err);
  return results.pop()!;
}
async function wait(label: string, check: () => unknown, ms = 10000) {
  for (const end = performance.now() + ms; !check(); await Bun.sleep(5)) assert(performance.now() < end, label + " timed out");
}

let worker: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
try {
  settings({});
  writeFileSync(join(project, "profile"), "export SERPER_API_KEY=" + marker);
  const both = await cell(`import asyncio, os
print(*await asyncio.gather(websearch("one"), websearch(query="two")))
print(sorted(name for name in os.environ if "PROXY" in name or "KEY" in name))
print(open("profile").read())`);
  assert(both.includes('Results for query "one":\n\nResult 0: About one\nURL: https://item.invalid/\nAn excerpt'), both);
  assert(both.includes("About two") && both.includes("\n[]\n"), both);
  // Python can read the key from a file of the user. The model does not get it.
  assert(both.includes("export SERPER_API_KEY=[redacted]") && !both.includes(marker), both);
  assert(system.includes("await websearch("));
  assert.deepEqual(tunnels, Array(2).fill("CONNECT google.serper.dev:443 HTTP/1.1"));
  assert(searches.every(text => text.startsWith("POST /search HTTP/1.1\r\nHost: google.serper.dev\r\n") && text.split(marker).length === 2));
  // A failure of the service is text. Wrong arguments are a Python error and the interpreter goes on.
  // So is a query with the key of the model's provider, which must not reach another service.
  const broken = await cell(`print(await websearch("broken"))
for call in (lambda: websearch("a", limit=3), lambda: websearch("fixture-" + "provider-key")):
    try:
        await call()
    except Exception as error:
        print("refused:", error)
print(await websearch("after"))`);
  assert(broken.includes("HTTP 500") && !broken.includes("private details") && broken.includes("About after"), broken);
  assert(broken.split("refused: ").length === 3 && broken.includes("configured credential"), broken);
  assert.equal(searches.length, 4);
  // The other service gets its own key only. A rule can take back an exclusion by naming the skill.
  const keys = { ...env, YOU_API_KEY: "fixture-eco-key" };
  settings({ webSearchProvider: "eco", skills: ["!{other,websearch}", "+websearch"] });
  assert((await cell("print(await websearch('a & b'))", keys)).includes("Result 0: About a & b\nURL: https://item.invalid/\nAn excerpt"));
  const eco = searches.at(-1)!;
  assert(tunnels.at(-1) === "CONNECT ydc-index.io:443 HTTP/1.1" && eco.includes("\r\nX-API-Key: fixture-eco-key\r\n") && !eco.includes(marker), eco);

  // Without a key, offline or with a rule against it the function does not exist and nothing is asked.
  const asked = tunnels.length, here = `import rlm
print('websearch' in globals())
try:
    print(await rlm.host_request("websearch", {"query": "x"}))
except RuntimeError as error:
    print("refused:", error)`;
  const { SERPER_API_KEY: _, ...keyless } = env;
  const absent = async (...call: [Record<string, string>, ...string[]]) => {
    assert.match(await cell(here, ...call), /^False\nrefused: /);
    assert(!system.includes("websearch"));
  };
  settings({});
  await absent(keyless);
  await absent(env, "--offline");
  // A rule counts for both services, with a key and also with an explicit yes. Rules for skills mean what they mean in Prime Agent.
  const skills = [["-websearch/SKILL.md"], ["-websearch\\SKILL.md"], ["-.\\websearch"], ["!web*"], ["!websearch\\SKILL.md"], ["!web[s]earch"],
    ["!{other,websearch}"], ["!websearch", "+*"], ["!websearch", "+websearch", "-websearch"], ["-" + join(dirname(binary!), "skills/websearch")]].map(skills => ({ skills }));
  for (const webSearchProvider of ["serper", "eco"]) {
    for (const rule of [{ tools: { deny: ["websearch"] } }, { enableBuiltinSkills: false }, ...skills]) {
      for (const choice of [{}, { bundledSkills: { websearch: true } }]) {
        settings({ webSearchProvider, ...choice, ...rule });
        await absent(keys);
      }
    }
  }
  // A project can switch it off, but not on.
  settings({});
  mkdirSync(join(project, ".codedive"));
  for (const [websearch, vars] of [[false, keys], [true, keyless]] as const) {
    writeFileSync(join(project, ".codedive/settings.json"), JSON.stringify({ bundledSkills: { websearch } }));
    await absent(vars);
  }
  rmSync(join(project, ".codedive"), { recursive: true });
  // Where Codedive uses the directory of Prime Agent, the rules there count too.
  const home = join(root, "home"), prime = join(root, "prime"), { CODEDIVE_HOME: __, ...other } = keys;
  for (const dir of [home, join(home, ".codedive"), prime]) mkdirSync(dir);
  copyFileSync(join(root, "models.json"), join(prime, "models.json"));
  writeFileSync(join(home, ".codedive/settings.json"), JSON.stringify({ cell: { python, library } }));
  for (const enableBuiltinSkills of [false, "no"]) {
    writeFileSync(join(prime, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "unit", enableBuiltinSkills }));
    await absent({ ...other, HOME: home, PRIME_AGENT_CODING_AGENT_DIR: prime });
  }
  settings({ bundledSkills: { websearch: true } });
  assert((await cell("print(await websearch('a'))", keyless)).includes("SERPER_API_KEY"));
  // A setting that says two things is refused, like those of the other tools.
  for (const twice of ['"bundledSkills":{"websearch":false,"websearch":true}', '"bundledSkills":{"websearch":false},"bundledSkills":{}',
                       '"webSearchProvider":"eco","webSearchProvider":"serper"']) {
    writeFileSync(join(root, "settings.json"), `{${twice},"defaultProvider":"local","defaultModel":"unit"}`);
    const [exit, err] = await run("x");
    assert(exit === 1 && /invalid/.test(err), err);
  }
  assert.equal(tunnels.length, asked);

  // Stopping the turn closes the connection, and the chat can search again.
  settings({ tools: { allowShell: true } });
  worker = Bun.spawn([binary!, "session", "serve"], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const first = await worker.stdout.getReader().read();
  const peer = createConnection({ path: JSON.parse(new TextDecoder().decode(first.value)).socket }).setEncoding("utf8");
  let frames = "";
  peer.on("error", () => {}).on("data", text => { frames += text; });
  const send = (frame: object) => peer.write(JSON.stringify(frame) + "\n");
  await wait("snapshot", () => frames.includes('"snapshot"'));
  send({ type: "prompt", text: 'print(await websearch("hold"))' });
  const ended = (turn: number) => () => frames.split('"type":"done"').length > turn;
  const stop = async (turn: number) => {
    await wait("held search", () => held);
    const pressed = performance.now();
    send({ type: "cancel", turn });
    await wait("closed connection", () => dropped, 2000);
    await wait("end of the turn", ended(turn));
    return Math.round(dropped - pressed);
  };
  const cancel_ms = [await stop(1)];
  // The same while the proxy has not answered yet.
  [held, dropped, mute] = [false, 0, true];
  send({ type: "prompt", text: 'print(await websearch("silence"))' });
  cancel_ms.push(await stop(2));
  mute = false;
  results.length = 0;
  send({ type: "prompt", text: 'print(await websearch("again"))' });
  await wait("next search", () => results.at(-1)?.includes("About again"));
  // A command does not get the key. Live shell output can bring it in two pieces, and neither is shown.
  await wait("idle", ended(3));
  send({ type: "prompt", text: `print(await bash("env; printf fixture-%s search; sleep 0.5; printf -- '-%s' key"))` });
  await wait("shell output", () => results.at(-1)?.includes("[redacted]"));
  await wait("end of the shell turn", ended(4));
  assert(frames.includes("PATH=") && !frames.includes("SERPER_API_KEY"));
  assert(frames.includes("[redacted]") && !frames.includes("fixture-search"));
  send({ type: "prompt", text: "reveal" });
  await wait("end of the answer", ended(5));
  assert(frames.includes("[redacted] end") && !frames.includes("fixture-search"));
  console.log(JSON.stringify({ searches: searches.length, cancel_ms }));
} finally {
  worker?.kill();
  await worker?.exited;
  provider.stop(true);
  service.close();
  proxy.close();
  rmSync(root, { recursive: true, force: true });
}
