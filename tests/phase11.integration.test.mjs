import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}
async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = new Error(`HTTP ${res.status}`);
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw last || new Error("timeout");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("Direct chat prompt suggestions: context-aware LLM suggestions with arrow-fill UX support and heuristic fallback", async (t) => {
  const calls = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const auth = String(req.headers.authorization || "");
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        calls.push({ auth, model: parsed.model, stream: parsed.stream, messages: parsed.messages });
        if (auth !== "Bearer sk-test") { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "bad key" })); return; }
        const content = JSON.stringify(["地球为什么会有四季？", "请给出地球公转的示意图说明", "还有哪些有趣的地球知识？"]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockPort = mock.address().port;
  const mockBase = `http://127.0.0.1:${mockPort}/v1`;

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase11-"));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NEXUS_PORT: String(port),
      NEXUS_HOST: "127.0.0.1",
      NEXUS_DATA_DIR: dataDir,
      NEXUS_ADMIN_USER: "admin",
      NEXUS_ADMIN_PASSWORD: "admin12345",
      NEXUS_RELAY_URL: "",
      NEXUS_DISCOVERY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((r) => mock.close(r));
    await sleep(300);
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);

  let cookie = "";
  async function api(method, path, body) {
    const headers = { "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }

  assert.equal((await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);

  // Session + user message exist before any LLM provider: heuristic fallback is returned.
  const sess = await api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(sess.status, 201);
  const sid = sess.data.session.id;
  const center='/api/v1/agents/learning/li';
  assert.equal((await api('GET',center)).data.mode,'manual');
  assert.equal((await api('PUT',center,{mode:'auto',start:Date.now()+60000,minutes:60})).data.minutes,60);
  assert.equal((await api('PUT',center,{mode:'auto',start:Date.now(),minutes:0})).status,400);
  assert.equal((await api('PUT',center,{budget:{daily:1,model:'unknown::other',online:false,maxCost:0,unitCost:0}})).status,400);
  assert.equal((await api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "请介绍一下地球" })).status, 201);
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    const d = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!d.running) break;
  }
  const fallback = await api("GET", `/api/v1/chat/sessions/${sid}/suggestions`);
  const messageId=(await api('GET',`/api/v1/chat/sessions/${sid}`)).data.messages.find(m=>m.role==='assistant').id;
  const skillPath='/api/v1/skills/agent-self-improvement';
  const builtin=(await api('GET','/api/v1/skills?q=agent-self-improvement')).data.skills[0];
  assert.equal(builtin.builtin,true);assert.equal(builtin.canManage,false);
  assert.match((await api('GET',skillPath)).data.skill.content,/自学习设置/);
  const recent=await api('GET',skillPath+'/tasks?agentId=echo');
  assert.equal(recent.status,200,JSON.stringify(recent.data));
  assert.equal(recent.data.tasks[0].id,messageId);
  assert.equal(recent.data.tasks[0].question,'请介绍一下地球');
  assert.deepEqual((await api('GET',skillPath+'/tasks?agentId=li')).data.tasks,[]);
  assert.equal((await api('PUT',center,{messageId})).status,400);
  assert.equal((await api('PUT',center,{messageIds:[messageId]})).status,400);
  const prefs={mode:'manual',recent:1,threshold:4,run:true};
  const selected=await api('PUT','/api/v1/agents/learning/echo',prefs);
  assert.equal(selected.status,200);assert.deepEqual(selected.data.batch,{sessions:1,added:1});
  assert.equal((await api('GET','/api/v1/agents/learning/echo')).data.threshold,4);
  assert.equal((await api('PUT','/api/v1/agents/learning/echo',{...prefs,recent:51})).status,400);
  assert.equal((await api('PUT','/api/v1/agents/learning/echo',{messageIds:[messageId]})).status,200);
  assert.equal((await api('GET',skillPath+'/tasks?agentId=echo')).data.tasks[0].reviewed,1);
  const review=await api('PUT','/api/v1/agents/learning/echo',{messageId,feedback:'fail'});
  assert.equal(review.status,200);assert.equal(review.data.jobs[0].id,messageId);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.data.source, "fallback");
  assert.ok(Array.isArray(fallback.data.suggestions) && fallback.data.suggestions.length >= 1);

  // Registering a provider does not authorize using it for this agent.
  const prov = await api("POST", "/api/v1/providers", { name: "mock-llm", baseUrl: mockBase, apiKey: "sk-test", models: ["model-a"], defaultModel: "model-a" });
  assert.equal(prov.status, 201);
  assert.equal((await api('GET',`/api/v1/chat/sessions/${sid}/suggestions`)).data.source,'fallback');
  assert.equal(calls.length,0);
  assert.equal((await api('PUT','/api/v1/agents/settings/echo',{llmProviderId:prov.data.provider.id,llmModel:'model-a'})).status,200);
  for(const kind of ['prompt','memory','skill']){
    const library='/api/v1/agents/learning/echo/library/'+kind;
    const first=await api('GET',library);assert.equal(first.status,200,JSON.stringify(first.data));
    const draft={version:first.data.version,title:'learning test',content:'first version',llmModel:'ignored'};
    const created=await api('PUT',library,draft);assert.equal(created.status,200,JSON.stringify(created.data));
    const url=library+'?target='+created.data.id;
    const one=(await api('GET',url)).data;assert.equal(one.current.content,draft.content);
    assert.equal((await api('PUT',url,{...draft,version:one.version,content:'updated'})).status,200);
    assert.equal((await api('PUT',url,{...draft,version:one.version})).status,409);
    const two=(await api('GET',url)).data;assert.equal(two.restore.content,draft.content);
    assert.equal((await api('PUT',url,{version:two.version,restore:true})).status,200);
    assert.equal((await api('GET',url)).data.current.content,draft.content);
  }
  const echo=(await api('GET','/api/v1/agents/settings')).data.agents.find(a=>a.id==='echo');
  assert.equal(echo.settings.llmModel,'model-a');assert.equal(echo.settings.customInstruction,'first version');
  const llm = await api("GET", `/api/v1/chat/sessions/${sid}/suggestions`);
  assert.equal(llm.status, 200);
  assert.equal(llm.data.source, "llm");
  assert.deepEqual(llm.data.suggestions, ["地球为什么会有四季？", "请给出地球公转的示意图说明", "还有哪些有趣的地球知识？"]);
  const call = calls.at(-1);
  assert.ok(call, "LLM suggestion request should be made");
  assert.equal(call.auth, "Bearer sk-test");
  assert.equal(call.model, "model-a");
  assert.equal(call.stream, false);
  assert.ok(call.messages.some((m) => String(m.content || "").includes("请介绍一下地球")), "suggestion prompt should include conversation context");
  assert.equal((await api('PUT','/api/v1/agents/settings/li',{llmProviderId:prov.data.provider.id,llmModel:'model-a'})).status,200);
  async function ask(agentId='li'){
    const id=(await api('POST','/api/v1/chat/sessions',{agentId})).data.session.id;
    const n=calls.length;
    assert.equal((await api('POST',`/api/v1/chat/sessions/${id}/messages`,{content:'介绍一下地图标注的常见原则'})).status,201);
    for(let i=0;i<80;i++){
      await sleep(100);
      const d=(await api('GET',`/api/v1/chat/sessions/${id}`)).data;
      if(d.running)continue;
      assert.ok(calls.length>n);assert.equal(calls[n].model,'model-a');
      return {prompt:JSON.stringify(calls[n].messages),messageId:d.messages.find(m=>m.role==='assistant').id};
    }
    assert.fail('task timeout');
  }
  const lesson='优先说明字号及留白',first=await ask();
  assert.ok(!first.prompt.includes(lesson));
  assert.equal((await api('PUT',center,{messageId:first.messageId,feedback:'fail',lesson})).status,200);
  for(let i=0;i<30&&!(await api('GET',center)).data.rules.length;i++)await sleep(100);
  assert.ok((await ask()).prompt.includes(lesson));
  const second='review-agent';
  const create=await api('POST','/api/v1/admin/agents',{id:second,name:'Review Agent',kind:'local',config:{adapter:'openai',llmProviderId:prov.data.provider.id,llmModel:'model-a'}});
  assert.equal(create.status,201,JSON.stringify(create.data));
  const next=await ask(second);assert.ok(!next.prompt.includes(lesson));
  const otherCenter='/api/v1/agents/learning/'+second,otherLesson='逐个核对每个标签是否可见';
  assert.equal((await api('PUT',otherCenter,{messageId:next.messageId,feedback:'fail',lesson:otherLesson})).status,200);
  for(let i=0;i<30&&!(await api('GET',otherCenter)).data.rules.length;i++)await sleep(100);
  assert.ok((await ask(second)).prompt.includes(otherLesson));assert.ok(!(await ask()).prompt.includes(otherLesson));
  assert.equal((await api('PUT',center,{mode:'off',start:0,minutes:60})).status,200);
  assert.ok(!(await ask()).prompt.includes(lesson));
});
