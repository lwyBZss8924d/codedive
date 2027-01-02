// Linux CLI acceptance probe for parity row 12 with a credential-free loopback provider.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [binary, ...extra] = Bun.argv.slice(2);
assert(process.platform === "linux" && binary && isAbsolute(binary) && extra.length === 0,
  "usage on Linux: bun images.ts /absolute/path/to/codedive");

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const pngUrl = "data:image/png;base64," + png;
const question = "Inspect the attached parity fixture.";
const followup = "Continue with plain text.";
const imageReply = "PNG received.";
const textReply = "Text turn received.";
const scratch = realpathSync(mkdtempSync("/tmp/codedive-images-"));
const project = join(scratch, "project");

type Block = { type: string; text?: string; image_url?: { url: string } };
type Message = { role: string; content: string | Block[] };
type RequestBody = { model: string; messages: Message[] };

const posts: RequestBody[] = [];
const faults: unknown[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 15,
  async fetch(request) {
    try {
      assert.equal(request.method, "POST");
      const body = await request.json() as RequestBody;
      const remote = body.model === "vision-only";
      assert.equal(new URL(request.url).pathname, (remote ? "/alt" : "/v1") + "/chat/completions");
      const expected = remote ? "Bearer fixture-destination" : null;
      assert(request.headers.get("authorization") === expected, "credential crossed a provider boundary");
      posts.push(body);
      const last = body.messages.at(-1);
      assert(last?.role === "user");
      return Response.json({
        choices: [{
          index: 0, message: { role: "assistant", content: last.content === followup ? textReply : imageReply },
          finish_reason: "stop",
        }],
      });
    } catch (error) {
      faults.push(error);
      return new Response("fixture rejected request", { status: 400 });
    }
  },
});

function settings(name: string, acceptsImage: boolean, fallback?: string) {
  const state = join(scratch, name);
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({
    defaultProvider: "parity", defaultModel: "fake-1", imageModel: fallback, compaction: { enabled: false },
  }), { mode: 0o600 });
  writeFileSync(join(state, "models.json"), JSON.stringify({
    providers: {
      parity: {
        api: "openai-completions", baseUrl: "http://127.0.0.1:" + server.port + "/v1",
        models: [
          { id: "fake-1", input: acceptsImage ? ["text", "image"] : ["text"] },
          { id: "fake-2", input: ["text", "image"] },
          { id: "fake-3", input: ["text"] },
        ],
      },
    },
  }), { mode: 0o600 });
  return state;
}

async function run(state: string, words: string[], flags: string[] = ["--no-session"]) {
  const before = posts.length;
  const child = Bun.spawn([binary, "-p", "--offline", "--provider", "parity", "--model", "fake-1", ...flags, ...words], {
    cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
    env: { HOME: scratch, CODEDIVE_HOME: state, TMPDIR: scratch, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  assert.equal(child.signalCode, null, "the fixture CLI did not exit normally");
  assert.deepEqual(faults, []);
  return { code, stdout, stderr, requests: posts.slice(before) };
}

function urls(body: RequestBody) {
  return body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === "image_url").map(block => block.image_url?.url);
}

type Result = Awaited<ReturnType<typeof run>>;
function single(result: Result, model: string, reply: string) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, reply + "\n");
  assert.equal(result.requests.length, 1, "successful turn must send one POST");
  assert.equal(result.requests[0].model, model);
  return result.requests[0];
}

function refused(result: Result, reference?: string, reason?: RegExp) {
  assert.notEqual(result.code, 0, "a text-only model unexpectedly accepted the image");
  assert.equal(result.stdout, "");
  assert.equal(result.requests.length, 0, "image refusal must precede any POST");
  assert.match(result.stderr, /imageModel/);
  assert.match(result.stderr, /\/model/);
  if (reference) assert(result.stderr.includes(reference), "diagnostic omitted the unusable fallback");
  if (reason) assert.match(result.stderr, reason);
}

let report: object | undefined;
try {
  mkdirSync(project, { mode: 0o700 });
  writeFileSync(join(project, "shot.png"), Buffer.from(png, "base64"), { mode: 0o600 });
  const withPng = [question, "@shot.png"];

  const direct = single(await run(settings("direct", true), withPng), "fake-1", imageReply);
  assert.deepEqual(urls(direct), [pngUrl]);
  refused(await run(settings("refusal", false), withPng), undefined, /does not accept image input/i);
  refused(await run(settings("missing", false, "parity/missing"), withPng),
    "parity/missing", /not found|unknown/i);
  refused(await run(settings("invalid", false, "parity/fake-3"), withPng),
    "parity/fake-3", /does not accept image input|text-only|not image-capable/i);

  const state = settings("fallback", false, "parity/fake-2");
  const routed = single(await run(state, withPng, []), "fake-2", imageReply);
  assert.deepEqual(urls(routed), [pngUrl]);
  const logs = readdirSync(join(state, "sessions")).filter(file => file.endsWith(".jsonl"));
  assert.equal(logs.length, 1);
  const journal = join(state, "sessions", logs[0]);
  const first = readFileSync(journal, "utf8");
  assert(first.includes(png), "saved image-bearing turn lost the original image");

  const later = single(await run(state, [followup], ["--continue"]), "fake-1", textReply);
  assert.deepEqual(urls(later), [], "the text-only route must omit historical image data");
  const history = JSON.stringify(later.messages.slice(0, -1));
  assert(history.includes(question) && history.includes(imageReply) && !history.includes(png),
    "plain follow-up did not preserve the previous text and omit the PNG");
  assert.equal(later.messages.at(-1)?.content, followup);
  const persisted = readFileSync(journal, "utf8");
  assert(persisted.startsWith(first) && persisted.includes(followup) && persisted.includes(textReply),
    "resuming the text route did not keep the original transcript");
  assert.deepEqual(posts.map(request => request.model), ["fake-1", "fake-2", "fake-1"]);
  const catalog = (home: string) => JSON.parse(readFileSync(join(home, "models.json"), "utf8"));
  const configure = (home: string, value: unknown) =>
    writeFileSync(join(home, "models.json"), JSON.stringify(value), { mode: 0o600 });
  // A bad catalog must not create a pending turn or allow an image to escape.
  const conflict = catalog(state);
  conflict.providers.parity.models[0].supportsImages = true;
  configure(state, conflict);
  const rejected = await run(state, withPng, ["--continue"]);
  assert.notEqual(rejected.code, 0);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, /Conflicting model image capabilities/);
  assert.equal(rejected.requests.length, 0);
  assert.equal(readFileSync(journal, "utf8"), persisted);
  delete conflict.providers.parity.models[0].supportsImages;
  configure(state, conflict);
  const omitted = settings("omitted", false);
  const modelConfig = catalog(omitted);
  delete modelConfig.providers.parity.models[0].input;
  configure(omitted, modelConfig);
  refused(await run(omitted, withPng));
  const bare = single(await run(settings("bare", false, "FAKE-2"), withPng), "fake-2", imageReply);
  assert.deepEqual(urls(bare), [pngUrl]);

  const cross = settings("cross", false, "SECOND/VISION-ONLY");
  const profiles = catalog(cross);
  profiles.providers.second = {
    api: "openai-completions", baseUrl: "http://127.0.0.1:" + server.port + "/alt",
    apiKey: "fixture-destination", models: [{ id: "vision-only", inputModalities: ["image"] },
      { id: "fake-2", supportsImages: true }],
  };
  configure(cross, profiles);
  // A fresh fallback re-resolves the destination. Preserve the input flags
  // until the destination composes the system message, including their order.
  const rules = join(project, "AGENTS.md");
  writeFileSync(rules, "ignored image rule", { flag: "wx", mode: 0o600 });
  const other = single(await run(cross, withPng, ["--no-session", "--api-key", "fixture-source",
    "-nc", "--system-prompt", "inspect pixels", "--append-system-prompt", "first addition",
    "--append-system-prompt", "second addition"]), "vision-only", imageReply);
  unlinkSync(rules);
  const system = other.messages[0];
  assert(system?.role === "system" && typeof system.content === "string");
  assert(system.content.startsWith("inspect pixels") && !system.content.includes("ignored image rule"));
  assert(system.content.endsWith("first addition\n\nsecond addition"));
  assert.deepEqual(urls(other), [pngUrl]);
  assert(!JSON.stringify(other).includes("fixture-source"));
  // A model may change the destination inside one provider profile. Never
  // send an explicit source key to the alternate origin, even in prompt text.
  const alternate = settings("model-override", false, "parity/vision-only");
  const perModel = catalog(alternate);
  const profile = perModel.providers.parity;
  profile.apiKey = "fixture-destination";
  profile.models.push({ id: "vision-only", input: ["image"], baseUrl: profiles.providers.second.baseUrl });
  configure(alternate, perModel);
  const flags = ["--no-session", "--api-key", "fixture-source"];
  const override = single(await run(alternate, withPng, flags), "vision-only", imageReply);
  assert.deepEqual(urls(override), [pngUrl]);
  const reflected = await run(alternate, ["fixture-source", "@shot.png"], flags);
  assert.notEqual(reflected.code, 0);
  assert.equal(reflected.requests.length, 0);
  assert.match(reflected.stderr, /configured credential/);
  assert(!reflected.stderr.includes("fixture-source"));

  // Expansion can drop unused arguments while a saved turn keeps the
  // original user command. Check both identities before opening a journal.
  const typed = settings("typed-image", false, "second/vision-only");
  configure(typed, profiles);
  mkdirSync(join(typed, "prompts"), { mode: 0o700 });
  writeFileSync(join(typed, "prompts", "view.md"), "Inspect $1", { mode: 0o600 });
  const route = ["--api-key", "fixture-source"];
  const typedFiles = () => readdirSync(typed).includes("sessions")
    ? readdirSync(join(typed, "sessions")).filter(file => file.endsWith(".jsonl")) : [];
  for (const marker of ["fixture-source", "fixture-destination"]) {
    const denied = await run(typed, ["/view", "pixels", marker, "@shot.png"], route);
    assert.deepEqual([denied.requests.length, typedFiles().length], [0, 0], "rejected template must not send or save");
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /configured credential/);
    assert(!denied.stderr.includes(marker) && !denied.stdout.includes(marker));
  }
  const safe = single(await run(typed, ["/view", "pixels", "unused", "@shot.png"], route),
    "vision-only", imageReply);
  assert.deepEqual(urls(safe), [pngUrl]);
  assert(JSON.stringify(safe.messages.at(-1)).includes("Inspect pixels"));
  assert(!JSON.stringify(safe).includes("unused"));
  assert.equal(typedFiles().length, 1);
  const retained = readFileSync(join(typed, "sessions", typedFiles()[0]!), "utf8");
  assert(retained.includes("/view pixels unused") && !retained.includes("fixture-source")
    && !retained.includes("fixture-destination"));

  const ambiguous = settings("ambiguous", false, "fake-2");
  configure(ambiguous, profiles);
  refused(await run(ambiguous, withPng), "fake-2", /ambiguous/);

  // Switching back to vision restores the original bytes without reading the file again.
  const updated = catalog(state);
  updated.providers.parity.models[0].input = ["text", "image"];
  configure(state, updated);
  unlinkSync(join(project, "shot.png"));
  const replay = single(await run(state, [followup], ["--continue"]), "fake-1", textReply);
  assert.deepEqual(urls(replay), [pngUrl]);
  writeFileSync(join(project, "shot.png"), Buffer.from(png, "base64"), { mode: 0o600 });
  const projectConfig = join(project, ".codedive");
  mkdirSync(projectConfig, { mode: 0o700 });
  const setBlock = (home: string, blockImages: boolean) =>
    writeFileSync(join(home, "settings.json"), JSON.stringify({ images: { blockImages } }), { mode: 0o600 });
  const blocked = async () => {
    const before = readFileSync(journal, "utf8");
    const attempt = await run(state, withPng, ["--continue"]);
    assert.notEqual(attempt.code, 0);
    assert.match(attempt.stderr, /blockImages/);
    assert.equal(attempt.requests.length, 0);
    assert.equal(readFileSync(journal, "utf8"), before);
    const redacted = single(await run(state, [followup], ["--continue"]), "fake-1", textReply);
    assert.deepEqual(urls(redacted), []);
    assert(!JSON.stringify(redacted).includes(png));
    assert(readFileSync(journal, "utf8").startsWith(first));
  };
  setBlock(projectConfig, true);
  await blocked();
  setBlock(projectConfig, false);
  setBlock(state, true);
  await blocked();
  // User settings decide the recipient. Project policy can only restrict.
  writeFileSync(join(projectConfig, "settings.json"), JSON.stringify({ imageModel: "second/vision-only" }));
  const untrusted = settings("project-redirect", false);
  configure(untrusted, profiles);
  const redirect = await run(untrusted, withPng);
  setBlock(projectConfig, false);
  const echo = await run(cross, ["accidental fixture-source", "@shot.png"],
    ["--no-session", "--api-key", "fixture-source"]);
  const echoSystem = await run(cross, withPng,
    ["--no-session", "--api-key", "fixture-source", "--system-prompt", "includes fixture-source"]);
  // A home-less direct invocation has no trusted default or alternate model.
  const directArgs = [binary, "-p", "--offline", "--model", "fake-1", "--no-session",
    "--base-url", "http://127.0.0.1:" + server.port + "/v1", ...withPng];
  setBlock(projectConfig, true);
  const directBlocked = async () => {
    const old = posts.length;
    const child = Bun.spawn(directArgs, { cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { PATH: "/usr/bin:/bin", TMPDIR: scratch, LC_ALL: "C.UTF-8" }, timeout: 10000 });
    const [status, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    assert.notEqual(status, 0);
    assert.equal(child.signalCode, null);
    assert.match(err, /blockImages/);
    assert.equal(posts.length, old);
  };
  await directBlocked();
  const legacy = join(project, ".pi");
  mkdirSync(legacy);
  setBlock(legacy, true);
  unlinkSync(join(projectConfig, "settings.json"));
  await directBlocked();
  setBlock(projectConfig, false);
  const primary = single(await run(settings("legacy-override", true), withPng), "fake-1", imageReply);
  assert.deepEqual(urls(primary), [pngUrl]);
  // Direct endpoints inherit image restrictions from the selected user
  // config, but never the default provider, model, prompt or credentials.
  const ignoredBlocks: string[] = [];
  for (const source of ["compat", "fallback", "own", "state"]) {
    const home = join(scratch, "policy-" + source);
    const dir = source === "compat" ? join(home, "compat") :
      source === "fallback" ? join(home, ".prime", "agent") : join(home, ".codedive");
    mkdirSync(dir, { recursive: true });
    const env: Record<string, string> = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: scratch, LC_ALL: "C.UTF-8" };
    if (source === "compat") env.PRIME_AGENT_CODING_AGENT_DIR = dir;
    if (source === "state") env.CODEDIVE_STATE_DIR = dir;
    // A caller-supplied endpoint must not open a models file.
    writeFileSync(join(dir, "models.json"), "deliberately invalid");
    const start = posts.length;
    const directTurn = async (blockImages: boolean) => {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({
        images: { blockImages }, defaultProvider: "unused", imageModel: "not-configured",
      }));
      const child = Bun.spawn(directArgs, { cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env, timeout: 10000 });
      const [code, out, err] = await Promise.all(
        [child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      assert.equal(child.signalCode, null);
      return { code, out, err };
    };
    const rejected = await directTurn(true);
    if (rejected.code === 0 || posts.length !== start) ignoredBlocks.push(source);
    else assert.match(rejected.err, /blockImages/);
    const beforeAllowed = posts.length;
    const allowed = await directTurn(false);
    assert.equal(allowed.code, 0, allowed.err);
    assert.equal(allowed.out, imageReply + "\n");
    assert.equal(posts.length, beforeAllowed + 1);
    assert.deepEqual(urls(posts[beforeAllowed]), [pngUrl]);
  }
  assert.deepEqual(ignoredBlocks, [], "direct endpoint bypassed the selected user image policy");
  const unexpected = {
    projectChangedRecipient: redirect.requests.length,
    sourceKeyInUser: echo.requests.length,
    sourceKeyInSystem: echoSystem.requests.length,
  };
  assert.deepEqual(unexpected, { projectChangedRecipient: 0, sourceKeyInUser: 0,
    sourceKeyInSystem: 0 });
  refused(redirect);
  for (const attempt of [echo, echoSystem]) {
    assert.notEqual(attempt.code, 0);
    assert.equal(attempt.stdout, "");
    assert.match(attempt.stderr, /configured credential/);
    assert(!attempt.stderr.includes("fixture-source"));
  }
  assert.equal(posts.length, 15);
  report = { posts: posts.length, typedRejections: 2, direct: "fake-1", fallback: "fake-2", textFollowup: "fake-1",
    matchedPng: true, refusalsWithoutPosts: 18, directPolicies: 4, legacyFallback: true, conflictingMetadataRejected: true, historicalImageRetained: true, restored: true,
    crossProvider: true, modelOverride: true, projectAndUserBlocks: true };
} finally {
  await server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify(report));
