import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isWindows = process.platform === "win32";
async function writeWrapper(binDir, name, scriptPath) {
  const wrapperPath = join(binDir, isWindows ? `${name}.cmd` : name);
  if (isWindows) {
    await writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
  } else {
    await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
    await chmod(wrapperPath, 0o755);
  }
  return wrapperPath;
}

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
        const lastMsg = (body.messages || [])[(body.messages || []).length - 1] || {};
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (Array.isArray(body.tools) && body.tools.length && String(userMsg).includes("run-tool")) {
          if (lastMsg.role === "tool") {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `TOOL_OK:${lastMsg.content}` } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
          } else {
            const seen = (body.tools || []).map((t) => t.function && t.function.name);
            if (!seen.includes("Bash")) {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "MISSING_TOOLS" }, finish_reason: "stop" }] })}\n\n`);
            } else {
              const firstArgs = '{"command":';
              const secondArgs = '"echo hi"}';
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: firstArgs } }] } }] })}\n\n`);
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: secondArgs } }] } }] })}\n\n`);
              res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
            }
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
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
  const claudeCmd = await writeWrapper(binDir, "fake-claude", claudeScript);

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
  const ocCmd = await writeWrapper(binDir, "fake-opencode", ocScript);

  // Fake Claude Code CLI with a tool loop: verifies the Nexus bridge forwards tool definitions, parses tool_use, and returns tool_result.
  const claudeToolsScript = join(binDir, "fake-claude-tools.mjs");
  await writeFile(claudeToolsScript, `
async function call(base, token, messages) {
  const res = await fetch(base + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude", max_tokens: 256, stream: true, messages,
      tools: [
        { name: "Bash", description: "Run shell command", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
        { name: "Read", description: "Read file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
      ],
    }),
  });
  const raw = await res.text();
  const blocks = [];
  let stop = null;
  for (const line of raw.split(/\\r?\\n/)) {
    if (!line.startsWith("data: ")) continue;
    let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
    if (ev.type === "content_block_start") blocks[ev.index] = { ...ev.content_block, partial: "" };
    else if (ev.type === "content_block_delta" && blocks[ev.index]) {
      if (ev.delta.type === "text_delta") blocks[ev.index].text = (blocks[ev.index].text || "") + ev.delta.text;
      if (ev.delta.type === "input_json_delta") blocks[ev.index].partial += ev.delta.partial_json || "";
    } else if (ev.type === "message_delta" && ev.delta) stop = ev.delta.stop_reason;
  }
  return { blocks: blocks.filter(Boolean), stop };
}
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => prompt += c);
process.stdin.on("end", async () => {
  const base = process.env.ANTHROPIC_BASE_URL || "";
  const token = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || "";
  const sid = "fake-claude-tools-session";
  const first = await call(base, token, [{ role: "user", content: prompt.trim() }]);
  const toolUse = first.blocks.find((b) => b.type === "tool_use");
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
  if (toolUse && first.stop === "tool_use") {
    const input = JSON.parse(toolUse.partial || "{}");
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUse.id, name: toolUse.name, input }] } }));
    const output = input.command === "echo hi" ? "hi from tool" : "unexpected input";
    const second = await call(base, token, [
      { role: "user", content: prompt.trim() },
      { role: "assistant", content: [{ type: "tool_use", id: toolUse.id, name: toolUse.name, input }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: output }] },
    ]);
    const text = second.blocks.filter((b) => b.type === "text").map((b) => b.text || "").join("");
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
    console.log(JSON.stringify({ type: "result", is_error: false, result: text, session_id: sid }));
  } else {
    const text = first.blocks.filter((b) => b.type === "text").map((b) => b.text || "").join("");
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "NO_TOOL:" + text }] } }));
    console.log(JSON.stringify({ type: "result", is_error: false, result: text, session_id: sid }));
  }
});
`, "utf8");
  const claudeToolsCmd = await writeWrapper(binDir, "fake-claude-tools", claudeToolsScript);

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

  // Claude bridge must forward tools, return tool_use, and accept the tool_result on the next round.
  {
    const id = "fake-claude-tools";
    const created = await api("POST", "/api/v1/admin/agents", {
      id, name: id, description: "", kind: "local", scope: "system",
      config: { adapter: "claude", command: claudeToolsCmd, llmProviderId: providerId, llmModel: "mock-model" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const chat = await api("POST", "/api/v1/chat/sessions", { agentId: id, title: "测试-tools" });
    const sid = chat.data.session.id;
    assert.equal((await api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "run-tool hello" })).status, 201);
    let msg = null;
    for (let i = 0; i < 80; i++) {
      const d = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      msg = d.messages.find((m) => m.role === "assistant" && m.status !== "streaming");
      if (msg && msg.status !== "queued") break;
      await sleep(150);
    }
    assert.ok(msg, "fake-claude-tools assistant message missing");
    const text = (msg.content || []).map((b) => b.text || "").join("");
    assert.equal(msg.status, "done", `fake-claude-tools failed: ${msg.error || text}`);
    assert.ok(text.includes("TOOL_OK:hi from tool"), `tool bridge got: ${text}`);
  }
});
