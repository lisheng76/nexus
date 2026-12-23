import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    await sleep(200);
  }
  throw last || new Error("timeout");
}

test("CLI adapters use Nexus LLM providers: Claude proxy bridge + OpenCode config overlay", async (t) => {
  // Mock OpenAI-compatible provider.
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const auth = String(req.headers.authorization || "");
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (auth !== "Bearer sk-test-key") { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "bad key" } })); return; }
        const userMsg = [...(body.messages || [])].reverse().find((m) => m.role === "user")?.content || "";
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `OK:${body.model}:${userMsg}` } }] })}\n\n`);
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
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase21-"));
  const binDir = await mkdtemp(join(tmpdir(), "nexus-phase21-bin-"));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NEXUS_PORT: String(port), NEXUS_HOST: "127.0.0.1", NEXUS_DATA_DIR: dataDir,
      NEXUS_ADMIN_USER: "admin", NEXUS_ADMIN_PASSWORD: "admin12345",
      NEXUS_RESTART_DISABLED: "1", NEXUS_RELAY_URL: "",
      NEXUS_DISCOVERY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    try { mock.close(); } catch { /* ignore */ }
    await sleep(300);
    await rm(dataDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);

  let cookie = "";
  async function api(method, path, body) {
    const res = await fetch(base + path, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }
  assert.equal((await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const fedInfo = await api("GET", "/api/v1/federation/info");
  assert.equal(fedInfo.status, 200, JSON.stringify(fedInfo.data));
  assert.equal(fedInfo.data.device.relayUrl, "");
  const provider = await api("POST", "/api/v1/providers", { name: "CLI Test Provider", baseUrl: mockBase, apiKey: "sk-test-key", models: ["mock-model"], defaultModel: "mock-model", scope: "system" });
  assert.equal(provider.status, 201);
  const providerId = provider.data.provider.id;

  // Fake Claude Code CLI: calls the Nexus Anthropic bridge with its env token and converts the SSE result to stream-json.
  const claudeScript = join(binDir, "fake-claude.mjs");
  await writeFile(claudeScript, `
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => prompt += c);
process.stdin.on("end", async () => {
  const base = process.env.ANTHROPIC_BASE_URL || "";
  const token = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || "";
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude", max_tokens: 128, stream: true, messages: [{ role: "user", content: prompt.trim() }] }),
  });
  const text = await res.text();
  let out = "";
  for (const line of text.split(/\\r?\\n/)) {
    if (!line.startsWith("data: ")) continue;
    try {
      const ev = JSON.parse(line.slice(6));
      if (ev.type === "content_block_delta" && ev.delta && ev.delta.text) out += ev.delta.text;
    } catch {}
  }
  const sid = "fake-claude-session";
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: out }] } }));
  console.log(JSON.stringify({ type: "result", is_error: false, result: out, session_id: sid }));
});
`, "utf8");
  const claudeCmd = join(binDir, "fake-claude.cmd");
  await writeFile(claudeCmd, `@echo off\r\n"${process.execPath}" "${claudeScript}" %*\r\n`, "utf8");

  // Fake OpenCode CLI: reads the injected OPENCODE_CONFIG_CONTENT custom provider and calls it directly.
  const ocScript = join(binDir, "fake-opencode.mjs");
  await writeFile(ocScript, `
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => prompt += c);
process.stdin.on("end", async () => {
  const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}");
  const prov = cfg.providers && cfg.providers.nexus;
  const settings = prov.settings || {};
  const model = Object.keys(prov.models || {})[0] || "";
  const res = await fetch(settings.baseURL.replace(/\\/+$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...(settings.apiKey ? { authorization: "Bearer " + settings.apiKey } : {}) },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt.trim() }], stream: true }),
  });
  const text = await res.text();
  let out = "";
  for (const line of text.split(/\\r?\\n/)) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const ev = JSON.parse(data);
      for (const ch of ev.choices || []) if (ch.delta && ch.delta.content) out += ch.delta.content;
    } catch {}
  }
  console.log(JSON.stringify({ type: "session", sessionID: "fake-oc-session" }));
  console.log(JSON.stringify({ type: "text", part: { text: out } }));
});
`, "utf8");
  const ocCmd = join(binDir, "fake-opencode.cmd");
  await writeFile(ocCmd, `@echo off\r\n"${process.execPath}" "${ocScript}" %*\r\n`, "utf8");

  for (const [id, adapter, command] of [["fake-claude", "claude", claudeCmd], ["fake-opencode", "opencode", ocCmd]]) {
    const created = await api("POST", "/api/v1/admin/agents", {
      id, name: id, description: "", kind: "local", scope: "system",
      config: { adapter, command, llmProviderId: providerId, llmModel: "mock-model" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const chat = await api("POST", "/api/v1/chat/sessions", { agentId: id, title: `测试-${id}` });
    const sid = chat.data.session.id;
    assert.equal((await api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: `hello-${id}` })).status, 201);
    let msg = null;
    for (let i = 0; i < 80; i++) {
      const d = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      msg = d.messages.find((m) => m.role === "assistant" && m.status !== "streaming");
      if (msg && msg.status !== "queued") break;
      await sleep(150);
    }
    assert.ok(msg, `${id} assistant message missing`);
    const text = (msg.content || []).map((b) => b.text || "").join("");
    assert.equal(msg.status, "done", `${id} failed: ${msg.error || text}`);
    assert.ok(text.includes(`OK:mock-model:hello-${id}`), `${id} got: ${text}`);
  }
});
