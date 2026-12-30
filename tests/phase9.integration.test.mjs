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

test("Per-user agent settings: granted agents configurable per user only (model override + custom instruction)", async (t) => {
  const calls = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const auth = String(req.headers.authorization || "");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        calls.push({ auth, model: parsed.model, messages: parsed.messages || [],tools:parsed.tools });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (String(parsed.messages?.at(-1)?.content).includes('HOLD_FIRST') && !String(parsed.messages.at(-1).content).includes('OTHER_REQUEST')) {
          res.write('data: {"choices":[{"delta":{"content":"obsolete"}}]}\n\n');
          const timeout=setTimeout(()=>res.end('data: [DONE]\n\n'),5000);
          res.on('close',()=>clearTimeout(timeout));return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `MOCK:${parsed.model}` } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase9-"));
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

  function client() {
    let cookie = "";
    return {
      async api(method, path, body) {
        const headers = { "content-type": "application/json" };
        if (cookie) headers.cookie = cookie;
        const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const sc = res.headers.get("set-cookie");
        if (sc) cookie = sc.split(";")[0];
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        return { status: res.status, data };
      },
    };
  }

  const admin = client(), alice = client(), bob = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const aliceId = (await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345", displayName: "Alice" })).data.user.id;
  const bobId = (await admin.api("POST", "/api/v1/users", { username: "bob", password: "bob12345", displayName: "Bob" })).data.user.id;
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);
  assert.equal((await bob.api("POST", "/api/v1/auth/login", { username: "bob", password: "bob12345" })).status, 200);

  const probeScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write('PROBE:'+d.trim()))";
  const probe = await admin.api("POST", "/api/v1/admin/agents", {
    id: "ctx-probe", name: "Context Probe", kind: "local", scope: "system",
    config: { adapter: "generic", command: "node", args: ["-e", probeScript], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(probe.status, 201);
  const notGranted = await admin.api("POST", "/api/v1/admin/agents", {
    id: "not-granted", name: "Not Granted", kind: "local", scope: "system", config: { adapter: "echo" },
  });
  assert.equal(notGranted.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo", "ctx-probe", "li"] })).status, 200);
  assert.equal((await admin.api("PUT", `/api/v1/users/${bobId}/agents`, { agentIds: ["ctx-probe", "li"] })).status, 200);

  // Users can add personal providers; admin can add a system provider.
  const aliceProv = await alice.api("POST", "/api/v1/providers", { name: "Alice LLM", baseUrl: mockBase, apiKey: "sk-alice", models: ["model-a"], defaultModel: "model-a" });
  assert.equal(aliceProv.status, 201);
  const aliceP = aliceProv.data.provider.id;
  const bobProv = await bob.api("POST", "/api/v1/providers", { name: "Bob LLM", baseUrl: mockBase, apiKey: "sk-bob", models: ["model-b"], defaultModel: "model-b" });
  assert.equal(bobProv.status, 201);
  const bobP = bobProv.data.provider.id;
  const sysProv = await admin.api("POST", "/api/v1/providers", { name: "Sys LLM", baseUrl: mockBase, apiKey: "sk-sys", models: ["sys-model"], scope: "system" });
  assert.equal(sysProv.status, 201);
  const sysP = sysProv.data.provider.id;

  // Listing shows only granted agents and safe metadata (no agent config secrets).
  const aliceList = await alice.api("GET", "/api/v1/agents/settings");
  assert.equal(aliceList.status, 200);
  const ids = aliceList.data.agents.map((a) => a.id);
  assert.ok(ids.includes("ctx-probe") && ids.includes("li") && ids.includes("echo"));
  assert.ok(!ids.includes("not-granted"));
  assert.equal(JSON.stringify(aliceList.data).includes("adapter"), false);
  assert.equal(aliceList.data.agents.find((a) => a.id === "ctx-probe").settings.customInstruction, "");

  // Validation: ungranted agent, someone else's provider, invalid model.
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/not-granted", { customInstruction: "x" })).status, 403);
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/ctx-probe", { llmProviderId: bobP, llmModel: "model-b" })).status, 400);
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/ctx-probe", { llmProviderId: aliceP, llmModel: "nope" })).status, 400);

  // System providers are selectable; personal settings are saved per user.
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/ctx-probe", { llmProviderId: sysP, llmModel: "sys-model", customInstruction: "ALICE_ONLY_RULE" })).status, 200);
  const okAliceProbe = await alice.api("PUT", "/api/v1/agents/settings/ctx-probe", { llmProviderId: aliceP, llmModel: "model-a", customInstruction: "ALICE_ONLY_RULE" });
  assert.equal(okAliceProbe.status, 200);
  assert.equal(okAliceProbe.data.settings.customInstruction, "ALICE_ONLY_RULE");
  const bobProbeSettings = (await bob.api("GET", "/api/v1/agents/settings")).data.agents.find((a) => a.id === "ctx-probe");
  assert.equal(bobProbeSettings.settings.customInstruction, "");
  assert.equal(bobProbeSettings.settings.llmProviderId, "");

  // Runtime custom instruction applies only to Alice in direct chat.
  const aliceSess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "ctx-probe" });
  const asid = aliceSess.data.session.id;
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${asid}/messages`, { content: "hello" })).status, 201);
  let aliceReply = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${asid}`)).data;
    if (!d.running) { aliceReply = d.messages.filter((m) => m.role === "assistant").at(-1); if (aliceReply?.status === "done") break; }
  }
  assert.ok(aliceReply && aliceReply.status === "done", JSON.stringify(aliceReply));
  assert.match(aliceReply.content.find((b) => b.type === "text").text, /ALICE_ONLY_RULE/);

  const bobSess = await bob.api("POST", "/api/v1/chat/sessions", { agentId: "ctx-probe" });
  const bsid = bobSess.data.session.id;
  assert.equal((await bob.api("POST", `/api/v1/chat/sessions/${bsid}/messages`, { content: "hello" })).status, 201);
  let bobReply = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const d = (await bob.api("GET", `/api/v1/chat/sessions/${bsid}`)).data;
    if (!d.running) { bobReply = d.messages.filter((m) => m.role === "assistant").at(-1); if (bobReply?.status === "done") break; }
  }
  assert.ok(bobReply && bobReply.status === "done", JSON.stringify(bobReply));
  const bobText = bobReply.content.find((b) => b.type === "text").text;
  assert.ok(!bobText.includes("ALICE_ONLY_RULE"), bobText);

  const grp = await alice.api("POST", "/api/v1/groups", { title: "个人设置群", mode: "sequential", members: [{ type: "agent", id: "ctx-probe" }] });
  const gid = grp.data.group.group.id;
  assert.equal((await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@ctx-probe 群消息" })).status, 201);
  let groupReply = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const d = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!d.running) { groupReply = d.messages.filter((m) => m.senderType === "agent").at(-1); if (groupReply?.status === "done") break; }
  }
  assert.ok(groupReply && groupReply.status === "done", JSON.stringify(groupReply));
  assert.doesNotMatch(groupReply.content.find((b) => b.type === "text").text, /ALICE_ONLY_RULE/);

  // Per-user LLM provider/model override: Alice and Bob use their own provider/key/model/instruction on the same agent.
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/li", { llmProviderId: aliceP, llmModel: "model-a", customInstruction: "ALICE_SYSTEM_RULE" })).status, 200);
  assert.equal((await bob.api("PUT", "/api/v1/agents/settings/li", { llmProviderId: bobP, llmModel: "model-b", customInstruction: "BOB_SYSTEM_RULE" })).status, 200);

  async function chatOnce(cl, agentId, content) {
    const s = await cl.api("POST", "/api/v1/chat/sessions", { agentId });
    assert.equal(s.status, 201);
    const sid = s.data.session.id;
    assert.equal((await cl.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content })).status, 201);
    let last = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const d = (await cl.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      if (!d.running) { last = d.messages.filter((m) => m.role === "assistant").at(-1); if (last && last.status !== "streaming") break; }
    }
    return last;
  }

  const aliceLlm = await chatOnce(alice, "li", "hi");
  assert.equal(aliceLlm.status, "done", JSON.stringify(aliceLlm));
  assert.equal(aliceLlm.content.find((b) => b.type === "text").text, "MOCK:model-a");
  const aCall = calls.at(-1);
  assert.equal(aCall.auth, "Bearer sk-alice");
  assert.equal(aCall.model, "model-a");
  const aSystem = aCall.messages.find((m) => m.role === "system")?.content || "";
  assert.ok(aSystem.includes("ALICE_SYSTEM_RULE"), aSystem);
  assert.ok(!aSystem.includes("BOB_SYSTEM_RULE"), aSystem);

  const bobLlm = await chatOnce(bob, "li", "hi");
  assert.equal(bobLlm.status, "done", JSON.stringify(bobLlm));
  assert.equal(bobLlm.content.find((b) => b.type === "text").text, "MOCK:model-b");
  const bCall = calls.at(-1);
  assert.equal(bCall.auth, "Bearer sk-bob");
  assert.equal(bCall.model, "model-b");
  const bSystem = bCall.messages.find((m) => m.role === "system")?.content || "";
  assert.ok(bSystem.includes("BOB_SYSTEM_RULE"), bSystem);
  assert.ok(!bSystem.includes("ALICE_SYSTEM_RULE"), bSystem);

  assert.ok(!bCall.tools.some(t=>t.function.name==='run_command'));
  const friend=await alice.api('POST','/api/v1/friends/requests',{username:'bob'});
  assert.equal((await bob.api('POST',`/api/v1/friends/requests/${friend.data.request.id}/respond`,{accept:true})).status,200);
  const awaitLive=async fn=>{for(let i=0;i<120;i++){const result=await fn();if(result)return result;await sleep(25);}assert.fail('live input deadline');};
  for (const group of [false,true]) {
    const path=group?'/api/v1/groups':'/api/v1/chat/sessions';
    const data=(await alice.api('POST',path,group?{title:'live',mode:'parallel',members:[{type:'agent',id:'li'},{type:'user',id:bobId}]}:{agentId:'li'})).data;
    const url=path+'/'+(group?data.group.group.id:data.session.id);
    const post=(content,client=alice)=>client.api('POST',url+'/messages',{content});
    const count=calls.length;
    const first=await post('@li HOLD_FIRST');
    await awaitLive(()=>calls.length>count);
    if(group){
      assert.doesNotMatch(JSON.stringify(calls.at(-1).messages),/ALICE_SYSTEM_RULE/);
      assert.ok(!calls.at(-1).tools.some(t=>/^(memory|skill)_/.test(t.function.name)));
      assert.equal((await post('@li OTHER_REQUEST',bob)).data.queued,true);
    }
    const second=await post('@li NEW_REQUIREMENT');
    assert.equal(second.data.steered,true,JSON.stringify(second.data));
    assert.equal(second.data.runId,first.data.runId);
    const done=await awaitLive(async()=>{const d=(await alice.api('GET',url)).data;return !d.running&&d;});
    assert.equal(calls.length-count,group?3:2);
    assert.match(calls[count+1].messages.at(-1).content,/NEW_REQUIREMENT/);
    assert.doesNotMatch(JSON.stringify(calls[count+1].messages),/OTHER_REQUEST/);
    assert.doesNotMatch(JSON.stringify(done.messages),/obsolete/);
    assert.ok(!done.messages.some(m=>m.status==='queued'));
  }

  // Global agent config was not modified by per-user settings.
  const adminAgents = (await admin.api("GET", "/api/v1/admin/agents")).data.agents;
  assert.equal(adminAgents.find((a) => a.id === "li").config.llmProviderId, undefined);
  const adminAliceSettings = (await admin.api("GET", "/api/v1/agents/settings"));
  assert.equal(adminAliceSettings.status, 200);

  // Reset Bob's settings.
  const reset = await bob.api("PUT", "/api/v1/agents/settings/li", { llmProviderId: "", llmModel: "", customInstruction: "" });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.settings.llmProviderId, "");
  assert.equal(reset.data.settings.customInstruction, "");
  const bobAfterReset = (await bob.api("GET", "/api/v1/agents/settings")).data.agents.find((a) => a.id === "li");
  assert.equal(bobAfterReset.settings.llmProviderId, "");
  const aliceStill = (await alice.api("GET", "/api/v1/agents/settings")).data.agents.find((a) => a.id === "li");
  assert.equal(aliceStill.settings.llmProviderId, aliceP);
});
