// A real tty and local provider check the CLI with no subcommand, an
// explicit /dev/tty input, a long paste, a window change and manager loss.
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";

const [bin, option, ...extra] = Bun.argv.slice(2);
assert(isAbsolute(bin) && process.platform === "linux" && (!option || option === "--extended") && !extra.length);
process.umask(0o077);
const root = mkdtempSync("/tmp/codedive-typing-"), state = join(root, "state");
const env = { HOME: root, CODEDIVE_HOME: state, TMPDIR: root, PATH: "/usr/bin:/bin", PI_OFFLINE: "1", TERM: "xterm" };
const models = Array.from({length:1197}, (_, i) => ({ provider: "demo", id: "example-" + i,
  contextWindow: i === 1196 ? 524288 : 32768, maxTokens: i === 1196 ? 1048576 : 2048 }));
const chosen = "example-1196";
const catalog = join(state, "models", "provider-model-catalog.v1.json");
const posts: string[] = [];
let fault: unknown;
const hold = Promise.withResolvers<void>();
const provider = Bun.serve({ hostname:"127.0.0.1", port:0, idleTimeout:45, async fetch(req) {
  try {
    const payload = await req.json(), prompt = payload.messages.at(-1).content;
    assert(payload.model === chosen && typeof prompt === "string");
    posts.push(prompt);
    if (prompt === "slow") await hold.promise;
    if (prompt === "busy") return new Response("try later", { status: 429 });
    if (prompt === "cut") return new Response('data: {"choices":[{"delta":{"content":"began"}}]}\n\n',
      { headers: { "content-type": "text/event-stream" } });
    const answer = "answer " + posts.length;
    return Response.json({choices:[{message:{content:answer}, finish_reason:"stop"}]});
  } catch (e) { fault = e; return new Response("unexpected", {status:400}); }
} });
const libc = dlopen("libc.so.6", {
  pidfd_open:{args:["i32","u32"],returns:"i32"}, pidfd_send_signal:{args:["i32","i32","ptr","u32"],returns:"i32"},
  close:{args:["i32"],returns:"i32"},
});
let output = "";
const decoder = new TextDecoder(), encoder = new TextEncoder();
const tty = new Bun.Terminal({cols:80,rows:24,data(_,b){output += decoder.decode(b,{stream:true});}});
let ui: ReturnType<typeof Bun.spawn> | undefined;
async function wait(label: string, fn: () => boolean, ms=5000) {
  const end=performance.now()+ms;
  while (!fn()) {
    if (fault) throw fault;
    assert(ui && ui.exitCode===null && !ui.signalCode && performance.now()<end,label);
    await Bun.sleep(6);
  }
}
async function send(str:string) {
  // Terminal queues the whole write. Only the provider can attest delivery.
  tty.write(encoder.encode(str));
  await Bun.sleep(1);
}
// Do not invoke a CLI that could start the manager as a side effect.
async function automaticReplacement(previous: number, worker: number) {
  const deadline = performance.now() + 5000;
  const path = join(state, "door.sock");
  while (performance.now() < deadline) {
    if (fault) throw fault;
    assert(ui && ui.exitCode === null && !ui.signalCode, "display exited during manager recovery");
    const reply = await new Promise<string | undefined>((resolve, reject) => {
      const peer = createConnection({ path }).setEncoding("utf8");
      let text = "";
      peer.setTimeout(350, () => peer.destroy());
      peer.once("connect", () => peer.write(JSON.stringify({ op: "list", cwd: root }) + "\n"));
      peer.on("data", chunk => {
        text += chunk;
        if (text.length > 16384) { reject(new Error("oversized manager reply")); peer.destroy(); }
        else if (text.includes("\n")) { resolve(text); peer.destroy(); }
      });
      peer.once("error", err => {
        if (!["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(err.code ?? "")) reject(err);
      });
      peer.once("close", () => resolve(undefined));
    });
    if (reply) {
      const found = JSON.parse(reply);
      if (found.pid !== previous) {
        assert(Number.isSafeInteger(found.pid) && found.pid > 1);
        assert(readFileSync("/proc/" + found.pid + "/cmdline").includes(Buffer.from(path)));
        assert.equal(found.sessions.length, 1);
        assert.equal(found.sessions[0].pid, worker);
        return found.pid;
      }
    }
    await Bun.sleep(15);
  }
  throw new Error("the existing terminal did not restore its manager");
}

const ctl=async(...args:string[])=>{
  const child=Bun.spawn([bin,...args],{cwd:root,env,stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:9000});
  const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  assert.equal(code,0,err);
  return JSON.parse(out);
};
try {
  mkdirSync(join(state,"models"),{recursive:true,mode:0o700});
  // Keep terminal failures in this paste test. retry.ts exercises the default retry policy.
  writeFileSync(join(state,"settings.json"),JSON.stringify({defaultProvider:"demo",defaultModel:chosen,tools:{},retry:{enabled:false}}));
  writeFileSync(join(state,"models.json"),JSON.stringify({providers:{demo:{
    baseUrl:provider.url.origin+"/v1", api:"openai-completions"}}}));
  writeFileSync(catalog,JSON.stringify({schemaVersion:1,models}));
  // setsid creates the controlling tty that the shell opens again.
  ui=Bun.spawn(["/usr/bin/setsid","--ctty","/bin/bash","--norc","-c",'exec "$1" </dev/tty',"screen",bin],
    {cwd:root,env,terminal:tty});
  await wait("implicit chat with selected window",()=>output.includes("ready>") && output.includes("524288"));
  assert(!existsSync(join(state,"catalog-use.json")),"undated local data cannot prove a cache hit");
  for (const [cols,rows] of [[40,6],[20,6],[12,4],[80,24]]) {
    const from=output.length;
    tty.resize(cols,rows);
    await wait("idle resize",()=>output.slice(from).includes("\x1b[2J"));
    await send("z");
  }
  await wait("draft retained after tiny viewport",()=>output.includes("zzzz"));
  await send("\x7f".repeat(4)+"\r");
  await Bun.sleep(60);
  assert.equal(posts.length,0);
  for(const prompt of ["busy","cut","slow"]) {
    const before=posts.length, from=output.length;
    await send(prompt+"\r");
    await wait("request began",()=>posts.length===before+1);
    const suffix="\ntouch FLAG\nnot executed "+prompt;
    const text="t".repeat(12000-Buffer.byteLength(suffix))+suffix;
    await send("\x1b[200~"+text+"\x1b[201~");
    await wait("visible draft",()=>output.slice(from).includes("not executed "+prompt));
    if(prompt==="slow"){await Bun.sleep(option ? 20000 : 100);hold.resolve();}
    const finished=prompt==="busy"?"429":prompt==="cut"?"incomplete":"answer "+(before+1);
    await wait("end of first turn",()=>output.slice(from).includes(finished));
    assert.equal(posts.length,before+1);
    await send("\r");
    await wait("submit preserved draft",()=>posts.length===before+2);
    assert.equal(posts.at(-1),text);
    await wait("draft answer",()=>output.slice(from).includes("answer "+(before+2)));
    assert(!existsSync(join(root,"FLAG")));
  }
  const roster=await ctl("list","--json");
  assert.equal(roster.sessions.length,1);
  const pid=roster.pid;
  assert(pid>1);
  const fd=libc.symbols.pidfd_open(pid,0);
  assert(fd>=0);
  try {
    assert(readFileSync("/proc/"+pid+"/cmdline").includes(Buffer.from(join(state,"door.sock"))));
    await send("preserved");
    await wait("pending text before door death",()=>output.includes("preserved"));
    assert.equal(libc.symbols.pidfd_send_signal(fd,9,null,0),0);
  } finally { libc.symbols.close(fd); }
  const automatic = await automaticReplacement(pid, roster.sessions[0].pid);
  assert.equal(posts.length, 6, "manager recovery repeated an earlier prompt");
  await send(" after restart\r");
  await wait("session still active",()=>posts.at(-1)==="preserved after restart" && output.includes("answer 7"));
  const replacement=await ctl("list","--json");
  assert.equal(replacement.sessions[0].pid,roster.sessions[0].pid);
  assert.notEqual(replacement.pid,pid);
  assert.equal(replacement.pid, automatic, "a second client had to launch another manager");
  await send("\x04");
  await wait("Ctrl-D",()=>ui!.exitCode!==null);
  assert.equal(await ui.exited,0);
  console.log(JSON.stringify({catalog:models.length,selected_window:524288,posts:posts.length,
    retained_pastes:3,bytes_each:12000,held_ms:option?20000:100,replaced_manager:true}));
} finally {
  hold.resolve();
  if(ui && ui.exitCode===null && !ui.signalCode){ui.kill("SIGTERM");await ui.exited;}
  tty.close();
  try { if(existsSync(join(state,"door.sock"))) await ctl("shutdown","--force"); }
  finally {provider.stop(true);libc.close();rmSync(root,{recursive:true,force:true});}
}
