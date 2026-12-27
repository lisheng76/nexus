import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolvePort(p)); });
  });
}
async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { const res = await fetch(url); if (res.ok) return; last = new Error(`HTTP ${res.status}`); } catch (e) { last = e; }
    await sleep(200);
  }
  throw last || new Error("timeout");
}
function makeClient(base) {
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

test("Phase 29: steering running agents in single chat and group chat without queueing", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase29-"));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NEXUS_PORT: String(port), NEXUS_HOST: "127.0.0.1", NEXUS_DATA_DIR: dataDir,
      NEXUS_ADMIN_USER: "admin", NEXUS_ADMIN_PASSWORD: "admin12345", NEXUS_RESTART_DISABLED: "1",
      NEXUS_RELAY_URL: "", NEXUS_DISCOVERY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    try { await rm(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);

  const slowScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>setTimeout(()=>process.stdout.write('SLOW:'+d.trim()),700))";
  const agent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "slow-steer-all", name: "Slow Steer All", kind: "local", scope: "system",
    config: { adapter: "generic", command: "node", args: ["-e", slowScript], promptVia: "stdin", inputFormat: "text", steer: false },
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.data));

  // Single chat: steer even when config says steer:false (no queue)
  const sid = (await admin.api("POST", "/api/v1/chat/sessions", { agentId: "slow-steer-all" })).data.session.id;
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "chat-first" })).status, 201);
  await sleep(80);
  const chatSecond = await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "chat-second" });
  assert.equal(chatSecond.status, 202, JSON.stringify(chatSecond.data));
  assert.equal(chatSecond.data.queued, false);
  assert.equal(chatSecond.data.steered, true);
  let chatDetail;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    chatDetail = (await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!chatDetail.running && chatDetail.messages.some((m) => m.role === "assistant" && m.status === "done")) break;
  }
  assert.ok(!chatDetail.running, JSON.stringify(chatDetail));
  const chatDone = chatDetail.messages.find((m) => m.role === "assistant" && m.status === "done");
  const chatText = chatDone.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.match(chatText, /SLOW:chat-second/);
  assert.match(chatText, /chat-first/);
  assert.ok(!chatDetail.messages.some((m) => m.role === "assistant" && m.status === "aborted"));
  assert.equal(chatDetail.messages.filter((m) => m.role === "assistant").length, 1);
  assert.equal(chatDetail.messages.filter((m) => m.role === "user").length, 2);

  // Group chat: steer aborts the running batch and restarts with both messages merged even when shareContext is off
  const created = await admin.api("POST", "/api/v1/groups", {
    title: "Steer Group", mode: "sequential", shareContext: false,
    members: [{ type: "agent", id: "slow-steer-all" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const gid = created.data.group.group.id;
  const gFirst = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "group-first" });
  assert.equal(gFirst.status, 201, JSON.stringify(gFirst.data));
  await sleep(100);
  const gSecond = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "group-second" });
  assert.equal(gSecond.status, 202, JSON.stringify(gSecond.data));
  assert.equal(gSecond.data.queued, false);
  assert.equal(gSecond.data.steered, true);
  let gDetail;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    gDetail = (await admin.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gDetail.running && gDetail.messages.some((m) => m.senderType === "agent" && m.status === "done")) break;
  }
  assert.ok(!gDetail.running, JSON.stringify(gDetail));
  const gDone = gDetail.messages.find((m) => m.senderType === "agent" && m.status === "done");
  const gText = (gDone.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.match(gText, /group-second/);
  assert.match(gText, /group-first/);
  assert.ok(!gDetail.messages.some((m) => m.senderType === "agent" && m.status === "aborted"));
  assert.equal(gDetail.messages.filter((m) => m.senderType === "agent").length, 1);
  assert.equal(gDetail.messages.filter((m) => m.senderType === "user").length, 2);
});
