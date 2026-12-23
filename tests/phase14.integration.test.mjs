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

test("Rollback from user messages: chat and group hide the user turn + reply and restore workspace, then restore branch", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase14-"));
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
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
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

  // ---- Chat: rollback from the user message ----
  await api("POST", "/api/v1/files/write", { path: "chat-base.txt", content: "base" });
  const sess = await api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(sess.status, 201);
  const sid = sess.data.session.id;
  const send = await api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "撤回用户消息测试" });
  assert.equal(send.status, 201);
  const userMsgId = send.data.message.id;
  let detail = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    detail = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!detail.running && detail.messages.some((m) => m.role === "assistant" && m.status === "done")) break;
  }
  assert.ok(detail.messages.some((m) => m.role === "assistant"), `assistant reply missing: ${stderr.slice(-300)}`);
  await api("POST", "/api/v1/files/write", { path: "chat-generated.txt", content: "generated" });

  const chatRb = await api("POST", `/api/v1/chat/sessions/${sid}/messages/${userMsgId}/rollback`);
  assert.equal(chatRb.status, 201, JSON.stringify(chatRb.data));
  detail = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
  assert.ok(!detail.messages.some((m) => m.id === userMsgId), "user message should be hidden after rollback");
  assert.ok(!detail.messages.some((m) => m.role === "assistant"), "following assistant reply should be hidden after user rollback");
  let files = (await api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(!files.includes("chat-generated.txt"), "workspace should restore to before the turn");
  assert.ok(files.includes("chat-base.txt"));

  const chatRestore = await api("POST", `/api/v1/chat/sessions/${sid}/rollbacks/${chatRb.data.rollback.id}/restore`);
  assert.equal(chatRestore.status, 200);
  detail = (await api("GET", `/api/v1/chat/sessions/${sid}`)).data;
  assert.ok(detail.messages.some((m) => m.id === userMsgId), "user message should be visible after restore");
  assert.ok(detail.messages.some((m) => m.role === "assistant"), "assistant reply should be visible after restore");
  files = (await api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(files.includes("chat-generated.txt"));

  // ---- Group: rollback from the user message (owner only) ----
  await api("POST", "/api/v1/files/write", { path: "group-base.txt", content: "base" });
  const grp = await api("POST", "/api/v1/groups", { title: "撤回测试群", mode: "sequential", members: [{ type: "agent", id: "echo" }] });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  const gsend = await api("POST", `/api/v1/groups/${gid}/messages`, { content: "@echo 群撤回用户消息测试" });
  assert.equal(gsend.status, 201);
  const groupUserMsgId = gsend.data.message.id;
  let gdetail = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    gdetail = (await api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gdetail.running && gdetail.messages.some((m) => m.senderType === "agent" && m.status === "done")) break;
  }
  assert.ok(gdetail.messages.some((m) => m.senderType === "agent"), `group agent reply missing: ${stderr.slice(-300)}`);
  await api("POST", "/api/v1/files/write", { path: "group-generated.txt", content: "generated" });

  const groupRb = await api("POST", `/api/v1/groups/${gid}/messages/${groupUserMsgId}/rollback`);
  assert.equal(groupRb.status, 201, JSON.stringify(groupRb.data));
  gdetail = (await api("GET", `/api/v1/groups/${gid}`)).data;
  assert.ok(!gdetail.messages.some((m) => m.id === groupUserMsgId), "group user message should be hidden");
  assert.ok(!gdetail.messages.some((m) => m.senderType === "agent"), "group agent reply should be hidden");
  files = (await api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(!files.includes("group-generated.txt"));
  assert.ok(files.includes("group-base.txt"));

  const groupRestore = await api("POST", `/api/v1/groups/${gid}/rollbacks/${groupRb.data.rollback.id}/restore`);
  assert.equal(groupRestore.status, 200);
  gdetail = (await api("GET", `/api/v1/groups/${gid}`)).data;
  assert.ok(gdetail.messages.some((m) => m.id === groupUserMsgId));
  assert.ok(gdetail.messages.some((m) => m.senderType === "agent"));
  files = (await api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(files.includes("group-generated.txt"));
});
