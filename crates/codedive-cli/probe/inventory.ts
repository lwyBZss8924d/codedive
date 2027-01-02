// Drive discovery through the installed CLI. The server never executes a tool.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

if (Bun.argv[2] === "--stdio") {
  assert(!process.env._CODEDIVE_MCP_INPUTS && !process.env.INVENTORY_BEARER && !process.env.UNRELATED && !process.env.NOTES_LABEL);
  assert.equal(process.env.LABEL, Bun.argv[3] === "mapped" ? "two words" : undefined);
  for await (const line of console) {
    const { id, method, params } = JSON.parse(line);
    if (method === "notifications/initialized") continue;
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: "local" } } : { tools: [{ name: "local" }] };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
  process.exit(0);
}

const binary = Bun.argv[2];
assert(isAbsolute(binary));
const root = mkdtempSync("/tmp/codedive-inventory-");
const settings = root + "/settings.json";
const tools = [{ name: "alpha", description: "first", inputSchema: { type: "object" } },
  { name: "beta", description: "", inputSchema: {} }];
let scenario = "", name = "", args = "", changed = false;
const bearer = crypto.randomUUID(), header = crypto.randomUUID();
const posts: any[] = [], rpc: any[] = [];
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json();
  if (new URL(req.url).pathname === "/mcp") {
    rpc.push(body);
    if (scenario === "success" && (req.headers.get("authorization") !== "Bearer " + bearer ||
        req.headers.get("x-inventory") !== header)) return new Response(null, { status: 401 });
    const { id, method, params } = body;
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (scenario === "rpc" || scenario === "wrong-id") return Response.json({
      jsonrpc: "2.0", id: scenario === "rpc" ? id : id + 1, error: { code: -32603, message: "private peer text" },
    });
    return Response.json({ jsonrpc: "2.0", id, result: params.cursor ?
      { tools: [{ name: "beta" }] } : { tools: [tools[0], { name: "hidden" }], nextCursor: "two" } });
  }
  posts.push(body);
  if (scenario === "changed" && !changed) { changed = true; writeFileSync(settings, "{}"); }
  const message = posts.length === 1 ? { role: "assistant", content: null,
    tool_calls: [{ type: "function", id: "inspect", function: { name, arguments: args } }] } :
    { role: "assistant", content: "continued" };
  return Response.json({ choices: [{ index: 0, message, finish_reason: posts.length === 1 ? "tool_calls" : "stop" }] });
} });

try {
  for (scenario of ["success", "alias", "rpc", "wrong-id", "changed", "denied", "disabled", "bad", "unknown", "offline", "missing-input", "stdio", "stdio-mapped", "stdio-missing"]) {
    posts.length = rpc.length = 0;
    name = scenario === "alias" ? "mcp_list_tools" : "mcp.list_tools";
    args = scenario === "bad" ? '{"server":"demo","server":"demo"}' :
      JSON.stringify({ server: scenario === "unknown" ? "absent" : "demo" });
    const stdio = scenario.startsWith("stdio");
    writeFileSync(settings, JSON.stringify({
      tools: { deny: scenario === "denied" ? ["mcp_list_tools"] : [] },
      mcpServers: {
        other: { command: process.execPath, env: { UNRELATED: { env: "UNRELATED" } } },
        demo: stdio ? { command: process.execPath, args: [import.meta.path, "--stdio", scenario.slice(6)],
          ...(scenario === "stdio" ? {} : { env: { LABEL: { env: "NOTES_LABEL" } } }) } :
        { type: "http", url: scenario === "offline" ? "http://outside.invalid/" : server.url.origin + "/mcp",
        ...(["success", "missing-input"].includes(scenario) ? {
          bearerTokenEnvVar: "INVENTORY_BEARER", headers: { "x-inventory": { env: "INVENTORY_HEADER" } },
        } : {}),
        disabled: scenario === "disabled", disabledTools: ["hidden"] } },
    }), { mode: 0o600 });
    const proc = Bun.spawn([binary, "--no-session", ...(stdio ? [] : ["--offline"]), "--base-url", server.url.origin + "/v1/",
      "--model", "unit", "-p", "List tools."], { cwd: root, env: {
        CODEDIVE_HOME: root, HOME: root, PATH: "/usr/bin:/bin",
        INVENTORY_BEARER: bearer, UNRELATED: "not-for-the-worker",
        ...(scenario === "stdio-missing" ? {} : { NOTES_LABEL: "two words" }),
        ...(scenario === "missing-input" ? {} : { INVENTORY_HEADER: header }),
      }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000 });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    assert.deepEqual([code, out, err, posts.length], [0, "continued\n", "", 2], scenario + " " + err);
    assert.equal(posts[0].tools.some((t: any) => t.function.name === "mcp_list_tools"), scenario !== "denied");
    const result = posts[1].messages.at(-1);
    assert.equal(result.role, "tool");
    assert.equal(result.tool_call_id, "inspect");
    for (const marker of ["private peer text", bearer, header, "two words", "not-for-the-worker"])
      assert(!JSON.stringify(posts).includes(marker) && !out.includes(marker) && !err.includes(marker));
    const success = scenario === "success" || scenario === "alias";
    const list = ["initialize", "notifications/initialized", "tools/list"];
    assert.deepEqual(rpc.map(r => r.method), success ? [...list, "tools/list"] :
      ["rpc", "wrong-id"].includes(scenario) ? list : [], scenario);
    const value = JSON.parse(result.content);
    if (scenario === "stdio-missing") {
      assert.deepEqual(value, { error: "MCP MissingEnv", raw: args });
    } else if (stdio) {
      assert.deepEqual(value, [{ name: "local", description: "", inputSchema: {} }]);
    } else if (success) {
      assert.deepEqual(rpc[3].params, { cursor: "two" });
      assert.deepEqual(value, tools);
    } else {
      assert.equal(value.raw, args);
      assert(value.error && (value.error === "MCP RPC error") === (scenario === "rpc"));
    }
  }
  console.log("MCP CLI inventory passed stdio (plain, mapped, missing, unrelated), HTTP, both spellings, pagination, filters, RPC correlation and seven no-RPC refusals.");
} finally {
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
