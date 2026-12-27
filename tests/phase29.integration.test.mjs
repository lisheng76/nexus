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

test("Phase 29: appended messages during running chat/group tasks complete both tasks in order", async (t) => {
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

  // Single chat: first task finishes, then the appended message runs with the completed context
  const sid = (await admin.api("POST", "/api/v1/chat/sessions", { agentId: "slow-steer-all" })).data.session.id;
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "chat-first" })).status, 201);
  await sleep(80);
  const chatSecond = await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "chat-second" });
  assert.equal(chatSecond.status, 202, JSON.stringify(chatSecond.data));
  assert.equal(chatSecond.data.queued, true);
  assert.equal(chatSecond.data.steered, false);
  let chatDetail;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    chatDetail = (await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!chatDetail.running && chatDetail.messages.filter((m) => m.role === "assistant" && m.status === "done").length >= 2) break;
  }
  assert.ok(!chatDetail.running, JSON.stringify(chatDetail));
  const chatDone = chatDetail.messages.filter((m) => m.role === "assistant" && m.status === "done");
  assert.equal(chatDone.length, 2);
  const chatFirstText = chatDone[0].content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const chatSecondText = chatDone[1].content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.match(chatFirstText, /SLOW:chat-first/);
  assert.match(chatSecondText, /SLOW:chat-second/);
  assert.match(chatSecondText, /chat-first/);
  assert.ok(!chatDetail.messages.some((m) => m.role === "assistant" && m.status === "aborted"));
  assert.equal(chatDetail.messages.filter((m) => m.role === "assistant").length, 2);
  assert.equal(chatDetail.messages.filter((m) => m.role === "user").length, 2);

  // Group chat: current batch finishes, then the appended message runs as a follow-up batch with context
  const created = await admin.api("POST", "/api/v1/groups", {
    title: "Append Group", mode: "sequential", shareContext: false,
    members: [{ type: "agent", id: "slow-steer-all" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const gid = created.data.group.group.id;
  const gFirst = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "group-first" });
  assert.equal(gFirst.status, 201, JSON.stringify(gFirst.data));
  await sleep(100);
  const gSecond = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "group-second" });
  assert.equal(gSecond.status, 202, JSON.stringify(gSecond.data));
  assert.equal(gSecond.data.queued, true);
  assert.equal(gSecond.data.steered, false);
  let gDetail;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    gDetail = (await admin.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gDetail.running && gDetail.messages.filter((m) => m.senderType === "agent" && m.status === "done").length >= 2) break;
  }
  assert.ok(!gDetail.running, JSON.stringify(gDetail));
  const gDone = gDetail.messages.filter((m) => m.senderType === "agent" && m.status === "done");
  assert.equal(gDone.length, 2);
  const gFirstText = (gDone[0].content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const gSecondText = (gDone[1].content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.match(gFirstText, /group-first/);
  assert.match(gSecondText, /group-second/);
  assert.match(gSecondText, /group-first/);
  assert.ok(!gDetail.messages.some((m) => m.senderType === "agent" && m.status === "aborted"));
  assert.equal(gDetail.messages.filter((m) => m.senderType === "agent").length, 2);
  assert.equal(gDetail.messages.filter((m) => m.senderType === "user").length, 2);

  // Workspace web file sharing: anonymous link serves HTML with a sandbox CSP header
  const webPath = "shared-page.html";
  assert.equal((await admin.api("POST", "/api/v1/files/write", { path: webPath, content: "<!doctype html><h1>Shared Page</h1>" })).status, 200);
  const shared = await admin.api("POST", "/api/v1/files/share", { path: webPath });
  assert.equal(shared.status, 200, JSON.stringify(shared.data));
  assert.ok(shared.data.shareUrl.startsWith("/api/v1/share/file/"));
  const anon = await fetch(base + shared.data.shareUrl);
  assert.equal(anon.status, 200);
  assert.match(anon.headers.get("content-type") || "", /text\/html/);
  assert.match(anon.headers.get("content-security-policy") || "", /sandbox/);
  assert.match(await anon.text(), /Shared Page/);
  assert.equal((await admin.api("DELETE", `/api/v1/files/share?path=${encodeURIComponent(webPath)}`)).status, 200);
  assert.equal((await fetch(base + shared.data.shareUrl)).status, 404);

  // Download: file and folder (zip archive) for workspace and local host files
  assert.equal((await admin.api("POST", "/api/v1/files/write", { path: "dl-folder/a.txt", content: "hello zip" })).status, 200);
  const noAuthDl = await fetch(`${base}/api/v1/files/download?path=${encodeURIComponent("dl-folder/a.txt")}`);
  assert.equal(noAuthDl.status, 401);
  const cookieHeader = await (async () => {
    const res = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "admin12345" }) });
    return (res.headers.get("set-cookie") || "").split(";")[0];
  })();
  const dlFile = await fetch(`${base}/api/v1/files/download?path=${encodeURIComponent("dl-folder/a.txt")}`, { headers: { cookie: cookieHeader } });
  assert.equal(dlFile.status, 200);
  assert.equal(await dlFile.text(), "hello zip");
  const dlZip = await fetch(`${base}/api/v1/files/download?path=${encodeURIComponent("dl-folder")}`, { headers: { cookie: cookieHeader } });
  assert.equal(dlZip.status, 200);
  assert.match(dlZip.headers.get("content-type") || "", /application\/zip/);
  const zipBuf = Buffer.from(await dlZip.arrayBuffer());
  assert.equal(zipBuf[0], 0x50);
  assert.equal(zipBuf[1], 0x4b);
  const hostFolder = join(dataDir, "ziphost");
  assert.equal((await admin.api("POST", "/api/v1/fs/mkdir", { path: hostFolder })).status, 200);
  assert.equal((await admin.api("POST", "/api/v1/fs/write", { path: join(hostFolder, "h.txt"), content: "host zip" })).status, 200);
  const hostZip = await fetch(`${base}/api/v1/fs/download?path=${encodeURIComponent(hostFolder)}`, { headers: { cookie: cookieHeader } });
  assert.equal(hostZip.status, 200);
  assert.match(hostZip.headers.get("content-type") || "", /application\/zip/);
  const hostZipBuf = Buffer.from(await hostZip.arrayBuffer());
  assert.equal(hostZipBuf[0], 0x50);
  assert.equal(hostZipBuf[1], 0x4b);
  const hostShared = await admin.api("POST", "/api/v1/fs/share", { path: join(hostFolder, "h.txt") });
  assert.equal(hostShared.status, 200, JSON.stringify(hostShared.data));
  const hostShareRes = await fetch(base + hostShared.data.shareUrl);
  assert.equal(hostShareRes.status, 200);
  assert.equal(await hostShareRes.text(), "host zip");

  // Workspace listing must be complete (including hidden/dependency-style directories)
  assert.equal((await admin.api("POST", "/api/v1/files/write", { path: ".venv_map/inside.txt", content: "x" })).status, 200);
  assert.equal((await admin.api("POST", "/api/v1/files/write", { path: "node_modules/pkg/index.js", content: "x" })).status, 200);
  const wsList = (await admin.api("GET", "/api/v1/files")).data.entries.map((e) => e.name);
  assert.ok(wsList.includes(".venv_map"), JSON.stringify(wsList));
  assert.ok(wsList.includes("node_modules"), JSON.stringify(wsList));
});
