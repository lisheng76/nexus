import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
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

test("Auto-discovery of local agent CLIs (Pi + Aider) with working adapters and rescan endpoint", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "nexus-phase17-"));
  const fakeBin = join(tmp, "bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakePi = join(fakeBin, "fake-pi.mjs");
  writeFileSync(fakePi, `
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "session", version: 3, id: "fake-pi-session" }));
  console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PI:" + prompt } }));
});
`, "utf8");
  writeFileSync(join(fakeBin, "pi.cmd"), `@echo off\r\n"${process.execPath}" "${fakePi}" %*\r\n`, "utf8");
  const fakeAider = join(fakeBin, "fake-aider.mjs");
  writeFileSync(fakeAider, `
const args = process.argv.slice(2);
const idx = args.indexOf("--message");
const prompt = idx >= 0 ? (args[idx + 1] || "") : "";
console.log("Detected dumb terminal, disabling fancy input and pretty output.");
console.log("AIDER:" + prompt);
`, "utf8");
  writeFileSync(join(fakeBin, "aider.cmd"), `@echo off\r\n"${process.execPath}" "${fakeAider}" %*\r\n`, "utf8");

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase17-data-"));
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
      NEXUS_RESTART_DISABLED: "1",
      PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    await sleep(300);
    await rm(tmp, { recursive: true, force: true });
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

  const managed = await api("GET", "/api/v1/agents/manage");
  assert.equal(managed.status, 200, JSON.stringify(managed.data) + " STDERR:" + stderr.slice(-800));
  const pi = managed.data.agents.find((a) => a.id === "pi");
  const aider = managed.data.agents.find((a) => a.id === "aider");
  assert.ok(pi, `pi agent should be auto-discovered: ${JSON.stringify(managed.data.agents.map((a) => a.id))}`);
  assert.ok(aider, `aider agent should be auto-discovered: ${JSON.stringify(managed.data.agents.map((a) => a.id))}`);
  assert.equal(pi.enabled, true);
  assert.equal(aider.enabled, true);
  assert.equal(pi.config.adapter, "pi");
  assert.equal(aider.config.adapter, "aider");

  const rescan = await api("POST", "/api/v1/admin/agents/discover");
  assert.equal(rescan.status, 200);
  assert.deepEqual(rescan.data.discovered, []);

  async function chatWith(agentId, text) {
    const sess = await api("POST", "/api/v1/chat/sessions", { agentId });
    assert.equal(sess.status, 201, `${agentId} session: ${JSON.stringify(sess.data)}`);
    const sid = sess.data.session.id;
    assert.equal((await api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: text })).status, 201);
    let assistant = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const d = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      if (!d.running) {
        assistant = d.messages.filter((m) => m.role === "assistant").at(-1);
        if (assistant?.status === "done") break;
      }
    }
    assert.ok(assistant && assistant.status === "done", `${agentId} assistant failed: ${JSON.stringify(assistant)} | ${stderr.slice(-400)}`);
    return assistant.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  }
  assert.ok((await chatWith("pi", "你好Pi")).includes("PI:你好Pi"));
  const longPrompt = "长消息" + "x".repeat(10000);
  const longReply = await chatWith("pi", longPrompt);
  assert.ok(longReply.includes("PI:" + longPrompt), "long Pi prompt should be passed via stdin");
  const aiderText = await chatWith("aider", "你好Aider");
  assert.ok(aiderText.includes("AIDER:你好Aider"), `aider text: ${aiderText}`);
  assert.ok(!aiderText.includes("Detected dumb terminal"), "aider startup noise should be filtered");
});
