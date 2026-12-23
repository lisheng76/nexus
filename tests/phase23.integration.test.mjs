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
function makeClient(base) {
  let cookie = "";
  return {
    get cookie() { return cookie; },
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
function slowWriterScript(file, marker, delayMs) {
  return `const fs=require('fs');let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{setTimeout(()=>{fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(marker)});process.stdout.write(${JSON.stringify(marker)}+':'+d.trim())},${delayMs})})`;
}

test("Concurrent chat/group runs do not cross-attribute generated files", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase23-"));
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
    await sleep(300);
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);

  async function createAgent(id, file, marker, delayMs) {
    const res = await admin.api("POST", "/api/v1/admin/agents", {
      id, name: id, kind: "local", scope: "system",
      config: {
        adapter: "generic", command: process.execPath,
        args: ["-e", slowWriterScript(file, marker, delayMs)],
        promptVia: "stdin", inputFormat: "text",
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
  }
  await createAgent("slow-a", "only-a.png", "PNG_A", 300);
  await createAgent("slow-b", "only-b.txt", "TXT_B", 600);
  await createAgent("slow-group", "group-only.png", "PNG_GROUP", 300);
  await createAgent("slow-chat", "chat-only.txt", "TXT_CHAT", 600);

  async function createSession(agentId) {
    const res = await admin.api("POST", "/api/v1/chat/sessions", { agentId });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.session.id;
  }
  async function waitSession(sid, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let detail;
    while (Date.now() < deadline) {
      detail = (await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      const last = detail.messages.filter((m) => m.role === "assistant").at(-1);
      if (last && last.status !== "streaming" && last.status !== "queued") return last;
      await sleep(100);
    }
    throw new Error(`session ${sid} timeout: ${JSON.stringify(detail?.messages)}`);
  }
  function filePaths(msg) {
    return (msg.content || []).filter((b) => b.type === "file" && String(b.id || "").startsWith("ws:")).map((b) => b.path).sort();
  }

  // Two chat sessions for the same user run at the same time. The slow first agent writes an
  // image; the second run must only report files it generated itself, not the first session's image.
  const sidA = await createSession("slow-a");
  const sidB = await createSession("slow-b");
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sidA}/messages`, { content: "make a" })).status, 201);
  await sleep(50);
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sidB}/messages`, { content: "make b" })).status, 201);
  const [msgA, msgB] = await Promise.all([waitSession(sidA), waitSession(sidB)]);
  assert.equal(msgA.status, "done", JSON.stringify(msgA));
  assert.equal(msgB.status, "done", JSON.stringify(msgB));
  assert.deepEqual(filePaths(msgA), ["only-a.png"]);
  assert.deepEqual(filePaths(msgB), ["only-b.txt"]);
  const allFiles = (await admin.api("GET", "/api/v1/files/all")).data.files.map((f) => f.path);
  assert.ok(allFiles.includes("only-a.png"));
  assert.ok(allFiles.includes("only-b.txt"));

  // A group run and a chat session of the same workspace owner overlap too.
  const grp = await admin.api("POST", "/api/v1/groups", {
    title: "并发隔离", mode: "sequential", members: [{ type: "agent", id: "slow-group" }],
  });
  assert.equal(grp.status, 201, JSON.stringify(grp.data));
  const gid = grp.data.group.group.id;
  assert.equal((await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "make group" })).status, 201);
  await sleep(50);
  const sidC = await createSession("slow-chat");
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sidC}/messages`, { content: "make chat" })).status, 201);
  const chatMsg = await waitSession(sidC);
  let gDetail;
  for (let i = 0; i < 150; i++) {
    gDetail = (await admin.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gDetail.running && gDetail.messages.some((m) => m.senderType === "agent" && m.status === "done")) break;
    await sleep(100);
  }
  const groupMsg = gDetail.messages.filter((m) => m.senderType === "agent").at(-1);
  assert.equal(chatMsg.status, "done", JSON.stringify(chatMsg));
  assert.ok(groupMsg && groupMsg.status === "done", JSON.stringify(gDetail.messages));
  assert.deepEqual(filePaths(groupMsg), ["group-only.png"]);
  assert.deepEqual(filePaths(chatMsg), ["chat-only.txt"]);
});
