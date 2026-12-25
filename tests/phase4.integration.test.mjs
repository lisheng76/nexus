import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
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

test("LLM providers default model + agent default LLM used in chat and group chat", async (t) => {
  // Mock OpenAI-compatible provider.
  const calls = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const auth = String(req.headers.authorization || "");
      if (req.url === "/v1/models") {
        calls.push({ path: req.url, auth });
        if (auth !== "Bearer sk-test") { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "bad key" })); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "model-b" }, { id: "model-a" }, { id: "model-c" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        calls.push({ path: req.url, auth, model: parsed.model, messages: parsed.messages });
        if (auth !== "Bearer sk-test") { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "bad key" })); return; }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `MOCK:${parsed.model}` } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockPort = mock.address().port;
  const mockBase = `http://127.0.0.1:${mockPort}/v1`;

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase4-"));
  const base = `http://127.0.0.1:${port}`;
  // Fake prime-agent CLI that reports the provider config Nexus materialized for it.
  const primeBin = await mkdtemp(join(tmpdir(), "nexus-primebin-"));
  const fakePrime = join(primeBin, "fake-prime.mjs");
  writeFileSync(fakePrime, `
import { readFileSync } from "node:fs";
import { join } from "node:path";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const resumeIdx = args.indexOf("--resume");
  if (resumeIdx >= 0) {
    const rid = args[resumeIdx + 1] || "";
    if (rid.endsWith("-b")) {
      console.error("Error: No session found matching '" + rid + "'. Open prime-agent and press left-arrow to browse sessions.");
    } else {
      console.error("Error: session " + rid + " belongs to a different project (D:\\\\other\\\\workspace). Pass --fork " + rid + " to use it here, or run from that project's directory.");
    }
    process.exit(1);
  }
  const pick = (flag) => { const i = args.indexOf(flag); return i >= 0 ? (args[i + 1] || "") : ""; };
  const dir = process.env.PRIME_AGENT_CODING_AGENT_DIR || "";
  let info = { name: "", baseUrl: "", key: "", first: "", count: 0 };
  try {
    const mj = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
    const p = mj.providers && mj.providers.nexus;
    if (p) info = { name: p.name || "", baseUrl: p.baseUrl || "", key: p.apiKey ? "key-ok" : "no-key", first: (p.models && p.models[0] && p.models[0].id) || "", count: (p.models || []).length };
  } catch {}
  const sid = input.includes("hello third") ? "prime-session-c" : (input.includes("hello again") ? "prime-session-b" : "prime-session-a");
  console.log(JSON.stringify({ type: "session", version: 3, id: sid }));
  const text = "PRIME:" + info.name + ":" + pick("--provider") + ":" + pick("--model") + ":" + info.first + ":" + info.baseUrl + ":" + info.key + ":" + info.count + ":" + input.trim();
  console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } }));
});
`);
  writeFileSync(join(primeBin, "prime-agent.cmd"), `@echo off\r\n"${process.execPath}" "${fakePrime}" %*\r\n`);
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
      PATH: `${primeBin}${delimiter}${process.env.PATH || ""}`,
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
    await rm(primeBin, { recursive: true, force: true });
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

  const admin = client(), alice = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const createdUser = await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345", displayName: "Alice" });
  assert.equal(createdUser.status, 201);
  const aliceId = createdUser.data.user.id;
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);

  // 1) Fetch model list from provider URL + API key before saving.
  const fetched = await admin.api("POST", "/api/v1/providers/models", { baseUrl: mockBase, apiKey: "sk-test" });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.ok, true);
  assert.deepEqual(fetched.data.models, ["model-a", "model-b", "model-c"]);

  // 2) Provider create with default model; API key stays hidden.
  const prov = await admin.api("POST", "/api/v1/providers", {
    name: "Mock LLM", baseUrl: mockBase, apiKey: "sk-test", models: ["model-a", "model-b"], defaultModel: "model-b", scope: "system",
  });
  assert.equal(prov.status, 201);
  assert.equal(prov.data.provider.defaultModel, "model-b");
  assert.equal(prov.data.provider.apiKeySet, true);
  assert.equal(JSON.stringify(prov.data).includes("sk-test"), false);
  const providerId = prov.data.provider.id;
  assert.ok((await alice.api("GET", "/api/v1/providers")).data.providers.some((p) => p.id === providerId));

  // 3) Refresh models using stored key (no key in request).
  const refreshed = await admin.api("POST", "/api/v1/providers/models", { providerId });
  assert.equal(refreshed.data.ok, true);
  assert.equal(refreshed.data.count, 3);
  assert.equal(calls.filter((c) => c.path === "/v1/models").at(-1).auth, "Bearer sk-test");

  // 4) Update default model (auto-added to models list when not present).
  const patchedProv = await admin.api("PATCH", `/api/v1/providers/${providerId}`, { defaultModel: "model-c" });
  assert.equal(patchedProv.status, 200);
  assert.equal(patchedProv.data.provider.defaultModel, "model-c");
  assert.ok(patchedProv.data.provider.models.includes("model-c"));

  // 5) Built-in OpenAI-compatible LLM agent exists.
  const agentList = await admin.api("GET", "/api/v1/admin/agents");
  assert.ok(agentList.data.agents.some((a) => a.id === "llm" && a.config.adapter === "openai"));

  // 6) Agent LLM selection validation + creation.
  assert.equal((await admin.api("POST", "/api/v1/admin/agents", {
    id: "bad-provider", name: "Bad Provider", kind: "remote", config: { adapter: "openai", llmProviderId: "prv_missing", llmModel: "x" },
  })).status, 400);
  assert.equal((await admin.api("POST", "/api/v1/admin/agents", {
    id: "bad-model", name: "Bad Model", kind: "remote", config: { adapter: "openai", llmProviderId: providerId, llmModel: "nope" },
  })).status, 400);

  const mockAgent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "mock-llm", name: "Mock LLM Agent", kind: "remote", scope: "system",
    config: { adapter: "openai", llmProviderId: providerId, llmModel: "model-a" },
  });
  assert.equal(mockAgent.status, 201);
  assert.equal(mockAgent.data.agent.config.llmModel, "model-a");

  // 7) Generic CLI agent bound to the same provider/model (env + {{model}}).
  const envScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write('GEN:'+process.env.NEXUS_LLM_MODEL+':'+process.env.NEXUS_LLM_BASE_URL+':'+process.env.OPENAI_BASE_URL+':'+process.argv[1]+':'+d.trim()))";
  const cliAgent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "model-echo", name: "Model Env Echo", kind: "local", scope: "system",
    config: { adapter: "generic", command: "node", args: ["-e", envScript, "{{model}}"], promptVia: "stdin", inputFormat: "text", llmProviderId: providerId, llmModel: "model-c" },
  });
  assert.equal(cliAgent.status, 201);

  const primeAgent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "prime-model", name: "Prime Model Agent", kind: "local", scope: "system",
    config: { adapter: "prime-agent", command: "prime-agent", llmProviderId: providerId, llmModel: "model-c" },
  });
  assert.equal(primeAgent.status, 201);

  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["mock-llm", "model-echo", "llm", "prime-model"] })).status, 200);

  // 8) Chat uses the agent's selected provider/model (baseUrl/key/model all from provider).
  const sess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "mock-llm" });
  assert.equal(sess.status, 201);
  const sid = sess.data.session.id;
  const send = await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "hello" });
  assert.equal(send.status, 201);
  let lastAssistant = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!d.running) {
      lastAssistant = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (lastAssistant && ["done", "error"].includes(lastAssistant.status)) break;
    }
  }
  assert.ok(lastAssistant && lastAssistant.status === "done", `assistant failed: ${JSON.stringify(lastAssistant)} | stderr: ${stderr.slice(-400)}`);
  assert.equal(lastAssistant.content.find((b) => b.type === "text").text, "MOCK:model-a");
  const chatCall = calls.filter((c) => c.path === "/v1/chat/completions").at(-1);
  assert.equal(chatCall.auth, "Bearer sk-test");
  assert.equal(chatCall.model, "model-a");

  // 9) Change agent default model -> next chat message uses it.
  const switched = await admin.api("PATCH", "/api/v1/admin/agents/mock-llm", {
    config: { adapter: "openai", llmProviderId: providerId, llmModel: "model-b" },
  });
  assert.equal(switched.status, 200);
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "second" })).status, 201);
  let secondAssistant = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    const assists = d.messages.filter((m) => m.role === "assistant" && m.status === "done");
    if (!d.running && assists.length >= 2) { secondAssistant = assists.at(-1); break; }
  }
  assert.ok(secondAssistant);
  assert.equal(secondAssistant.content.find((b) => b.type === "text").text, "MOCK:model-b");
  assert.equal(calls.filter((c) => c.path === "/v1/chat/completions").at(-1).model, "model-b");

  // 10) Group chat uses the agent's selected model too.
  const grp = await alice.api("POST", "/api/v1/groups", { title: "LLM 群聊", mode: "sequential", members: [{ type: "agent", id: "mock-llm" }] });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  const gsend = await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@mock-llm 群聊测试" });
  assert.equal(gsend.status, 201);
  let gAgentMsg = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!d.running) {
      gAgentMsg = d.messages.filter((m) => m.senderType === "agent").at(-1);
      if (gAgentMsg && ["done", "error"].includes(gAgentMsg.status)) break;
    }
  }
  assert.ok(gAgentMsg && gAgentMsg.status === "done", `group agent failed: ${JSON.stringify(gAgentMsg)} | stderr: ${stderr.slice(-400)}`);
  assert.equal(gAgentMsg.content.find((b) => b.type === "text").text, "MOCK:model-b");
  assert.equal(calls.filter((c) => c.path === "/v1/chat/completions").at(-1).model, "model-b");

  // 11) CLI/generic agent receives the selected model and provider connection through env/{{model}}.
  const cliSess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "model-echo" });
  assert.equal(cliSess.status, 201);
  const cliSid = cliSess.data.session.id;
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${cliSid}/messages`, { content: "hi" })).status, 201);
  let cliAssistant = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${cliSid}`)).data;
    if (!d.running) {
      cliAssistant = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (cliAssistant && ["done", "error"].includes(cliAssistant.status)) break;
    }
  }
  assert.ok(cliAssistant && cliAssistant.status === "done", `cli agent failed: ${JSON.stringify(cliAssistant)}`);
  assert.equal(cliAssistant.content.find((b) => b.type === "text").text.trim(), `GEN:model-c:${mockBase}:${mockBase}:model-c:hi`);

  // 12) Prime Agent gets a materialized coding-agent dir (models.json/settings + env + --provider/--model).
  const primeSess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "prime-model" });
  assert.equal(primeSess.status, 201);
  const primeSid = primeSess.data.session.id;
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${primeSid}/messages`, { content: "hello prime" })).status, 201);
  let primeAssistant = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${primeSid}`)).data;
    if (!d.running) {
      primeAssistant = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (primeAssistant && ["done", "error"].includes(primeAssistant.status)) break;
    }
  }
  assert.ok(primeAssistant && primeAssistant.status === "done", `prime agent failed: ${JSON.stringify(primeAssistant)}`);
  assert.equal(
    primeAssistant.content.find((b) => b.type === "text").text.trim(),
    `PRIME:nexus:nexus:model-c:model-a:${mockBase}:key-ok:3:hello prime`,
  );
  // 13) Prime Agent session from another project: recovery starts a fresh session instead of failing.
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${primeSid}/messages`, { content: "hello again" })).status, 201);
  let primeAssistant2 = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${primeSid}`)).data;
    if (!d.running) {
      primeAssistant2 = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (primeAssistant2 && ["done", "error"].includes(primeAssistant2.status)) break;
    }
  }
  assert.ok(primeAssistant2 && primeAssistant2.status === "done", `prime agent retry failed: ${JSON.stringify(primeAssistant2)}`);
  assert.ok(
    primeAssistant2.content.find((b) => b.type === "text").text.trim().startsWith(`PRIME:nexus:nexus:model-c:model-a:${mockBase}:key-ok:3:hello again`),
    JSON.stringify(primeAssistant2),
  );
  // 14) Prime Agent missing session: recovery also starts a fresh session.
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${primeSid}/messages`, { content: "hello third" })).status, 201);
  let primeAssistant3 = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${primeSid}`)).data;
    if (!d.running) {
      primeAssistant3 = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (primeAssistant3 && ["done", "error"].includes(primeAssistant3.status)) break;
    }
  }
  assert.ok(primeAssistant3 && primeAssistant3.status === "done", `prime agent missing-session retry failed: ${JSON.stringify(primeAssistant3)}`);
  assert.ok(
    primeAssistant3.content.find((b) => b.type === "text").text.trim().startsWith(`PRIME:nexus:nexus:model-c:model-a:${mockBase}:key-ok:3:hello third`),
    JSON.stringify(primeAssistant3),
  );
});
