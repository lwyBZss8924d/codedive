// Kill only the session launched here. Its private process monitor must
// stop the job on owner EOF and leave a terminal receipt for a later session.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createConnection } from "node:net";

const bin = Bun.argv[2];
assert(process.platform === "linux" && bin && isAbsolute(bin));
process.umask(0o077);
const root = realpathSync(mkdtempSync("/tmp/codedive-job-recovery-"));
const home = join(root, "agent"), cwd = join(root, "project");
mkdirSync(home);
mkdirSync(cwd);
const file = join(home, "settings.json"), witness = join(cwd, "started");
const env = { HOME:root, CODEDIVE_HOME:home, PATH:"/usr/bin:/bin", TMPDIR:root };
const policy = (tools: object) => writeFileSync(file, JSON.stringify({tools}), {mode:0o600});
const attempts = () => readdirSync(home).filter(name => name.startsWith("jobs-"));
const call = (id: string, name: string, args: object) => Response.json({
  choices: [{message:{role:"assistant", content:null, tool_calls:[{
    id, type:"function", function:{name,arguments:JSON.stringify(args)}
  }]}, finish_reason:"tool_calls"}]
});
const text = () => Response.json({choices:[{message:{content:"checked"},finish_reason:"stop"}]});
let contacts = 0, failure: unknown;
const server = Bun.serve({hostname:"127.0.0.1", port:0, async fetch(req) {
  try {
    const body = await req.json(), messages = body.messages;
    const last = messages.at(-1), enabled = body.tools.some(t => t.function.name === "bash");
    switch (++contacts) {
      case 1:
        assert(!enabled);
        return call("off","bash",{command:"touch denied"});
      case 2:
        assert.match(JSON.parse(last.content).error, /disabled/);
        return text();
      case 3:
        assert(!enabled);
        return call("forbidden","bash",{command:"touch denied"});
      case 4:
        assert.match(JSON.parse(last.content).error, /deny:bash/);
        return text();
      case 5:
        assert(enabled && last.content === "start");
        return call("owned","bash",{command:"sleep 300 & echo $$ $! >> started; wait"});
      case 6:
        assert.equal(last.content, "read receipt");
        assert.equal(messages.filter(m => m.tool_call_id === "owned").length, 1);
        assert.match(messages.find(m => m.tool_call_id === "owned").content, /unknown after interruption/);
        return call("poll","bash_poll",{handle:"job-1"});
      case 7: {
        const job = JSON.parse(last.content);
        assert.equal(job.running, false);
        assert.equal(job.exit_code, 143);
        assert.equal(job.output_available, false);
        return call("old","bash_kill",{handle:"job-1"});
      }
      case 8:
        assert.match(JSON.parse(last.content).error, /no live job monitor/);
        return text();
      default: throw Error("unexpected provider request");
    }
  } catch (e) { failure = e; return new Response(null, {status:400}); }
} });
const options = ["--offline","--base-url",server.url.origin + "/v1","--model","jobs"];
const start = (args: string[]) => Bun.spawn([bin,...args,...options],
  {cwd,env,stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:25000});
async function print(args: string[], refused = false) {
  const job = start(["-p", ...args]);
  const [code,out,err] = await Promise.all([job.exited,new Response(job.stdout).text(),new Response(job.stderr).text()]);
  if (failure) throw failure;
  assert.equal(code,refused ? 1 : 0,err);
  assert.equal(out,refused ? "" : "checked\n");
  if (refused) assert.match(err,/private|permission/i);
}
async function wait(label: string, condition: () => boolean, ms = 6500) {
  const end = performance.now() + ms;
  while (!condition()) {
    if (failure) throw failure;
    assert(performance.now() < end, label + " timed out");
    await Bun.sleep(10);
  }
}
let session: ReturnType<typeof start> | undefined, peer: ReturnType<typeof createConnection> | undefined;
try {
  policy({});
  await print(["--no-session","off"]);
  policy({allowShell:true,deny:["bash"]});
  await print(["--no-session","forbidden"]);
  assert(!existsSync(join(cwd,"denied")) && attempts().length === 0);
  policy({allowShell:true});
  chmodSync(file,0o644);
  await print(["--no-session","refused"],true);
  chmodSync(file,0o600);
  assert.equal(contacts,4);
  session = start(["session","serve"]);
  const reader = session.stdout.getReader();
  let line = "";
  while (!line.includes("\n")) {
    const {value,done} = await reader.read();
    assert(!done,"session did not start");
    line += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const {socket,id,pid} = JSON.parse(line);
  assert.equal(pid,session.pid);
  peer = createConnection({path:socket}).setEncoding("utf8");
  let frames = "";
  peer.on("data", piece => { frames += piece; });
  peer.on("error", e => { failure = e; });
  peer.write('{"type":"prompt","text":"start"}\n');
  await wait("job start", () => existsSync(witness) && readFileSync(witness,"utf8").endsWith("\n"));
  assert(frames.includes('"accepted"'));
  const owner = attempts();
  assert.equal(owner.length,1);
  const record = join(home,owner[0],"job-1");
  const ids = readFileSync(witness,"utf8").trim().split(" ").map(Number);
  assert(ids.length === 2 && ids.every(n => n > 1 && existsSync("/proc/" + n + "/stat")));
  const before = readFileSync(record,"utf8");
  assert(before.startsWith("group " + ids[0] + " ") && !before.includes("sleep") && !before.includes("reaped"));
  assert(readFileSync(join(home,"sessions",id+".jsonl"),"utf8").includes('"owned"'));
  peer.destroy();
  const tick = performance.now();
  session.kill("SIGKILL");
  await session.exited;
  assert.equal(session.signalCode,"SIGKILL");
  await wait("post-crash group cleanup", () => readFileSync(record,"utf8").includes("reaped 15 false\n") &&
    ids.every(n => !existsSync("/proc/"+n+"/stat")));
  const elapsed = Math.round(performance.now()-tick);
  await print(["--resume",id,"read receipt"]);
  assert.equal(contacts,8);
  assert.equal(readFileSync(witness,"utf8").trim().split("\n").length,1);
  assert.deepEqual(readdirSync(join(home,owner[0])),["job-1"]);
  console.log(JSON.stringify({owner_killed:true,reaped_ms:elapsed,children_gone:2,launches:1,stale_kill_refused:true}));
} finally {
  peer?.destroy();
  if (session && session.exitCode === null && !session.signalCode) { session.kill("SIGKILL"); await session.exited; }
  await server.stop(true);
  rmSync(root,{recursive:true,force:true});
}
