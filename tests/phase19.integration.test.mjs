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

test("Chat session pin, rename, archive, delete and anonymous share link", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase19-"));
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
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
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

  const admin = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const created = await admin.api("POST", "/api/v1/chat/sessions", { agentId: "echo", title: "待整理会话" });
  assert.equal(created.status, 201);
  const sid = created.data.session.id;

  // Send text + image attachment so the shared conversation covers both renderers.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const attRes = await admin.api("POST", `/api/v1/chat/sessions/${sid}/attachments`, { name: "pixel.png", mime: "image/png", dataBase64: png.toString("base64") });
  assert.equal(attRes.status, 201);
  const attId = attRes.data.attachment.id;
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "SHARE_TEST hello", attachmentIds: [attId] })).status, 201);
  let detail;
  for (let i = 0; i < 60; i++) {
    detail = (await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    const assistants = detail.messages.filter((m) => m.role === "assistant");
    if (detail.messages.length >= 2 && assistants.length >= 1 && assistants.every((m) => m.status === "done")) break;
    await sleep(100);
  }
  assert.ok(detail.messages.length >= 2, "expected user and assistant messages");

  // Rename.
  const renamed = await admin.api("PATCH", `/api/v1/chat/sessions/${sid}`, { title: "分享测试会话" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.session.title, "分享测试会话");

  // Pin: pinned session appears first.
  const pinned = await admin.api("PATCH", `/api/v1/chat/sessions/${sid}`, { pinned: true });
  assert.equal(pinned.status, 200);
  assert.equal(pinned.data.session.pinned, true);
  const listAfterPin = (await admin.api("GET", "/api/v1/chat/sessions")).data.sessions;
  assert.equal(listAfterPin[0].id, sid);
  assert.equal(listAfterPin[0].pinned, true);

  // Share: token is stable until revoked.
  const shared1 = await admin.api("POST", `/api/v1/chat/sessions/${sid}/share`);
  assert.equal(shared1.status, 200);
  assert.ok(shared1.data.shareToken.length >= 16);
  assert.equal(shared1.data.shareUrl, `/share/chat/${shared1.data.shareToken}`);
  const shared2 = await admin.api("POST", `/api/v1/chat/sessions/${sid}/share`);
  assert.equal(shared2.data.shareToken, shared1.data.shareToken);
  assert.equal((await admin.api("GET", "/api/v1/chat/sessions")).data.sessions.find((s) => s.id === sid).shared, true);

  // Anonymous access requires no cookie and returns read-only conversation content.
  const anonShare = await fetch(`${base}/api/v1/share/chat/${shared1.data.shareToken}`);
  assert.equal(anonShare.status, 200);
  const anonData = await anonShare.json();
  assert.equal(anonData.title, "分享测试会话");
  assert.ok(String(anonData.agentName).includes("Echo"));
  assert.ok(anonData.messages.length >= 2);
  assert.ok(anonData.messages.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text.includes("SHARE_TEST hello"))));
  const sharedFile = anonData.messages.flatMap((m) => m.content).find((b) => b.type === "file");
  assert.ok(sharedFile, "shared payload should include file block");
  assert.equal(sharedFile.name, "pixel.png");
  assert.equal(sharedFile.mime, "image/png");
  const fileUrl = `${base}/api/v1/share/chat/${shared1.data.shareToken}/file?path=${encodeURIComponent(sharedFile.path)}`;
  const anonFile = await fetch(fileUrl);
  assert.equal(anonFile.status, 200);
  assert.equal(anonFile.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await anonFile.arrayBuffer()), png);
  const anonDownload = await fetch(`${fileUrl}&download=1`);
  assert.equal(anonDownload.status, 200);
  assert.match(anonDownload.headers.get("content-disposition") || "", /^attachment;/);
  // Files not referenced by the shared conversation are not exposed.
  assert.equal((await admin.api("POST", "/api/v1/files/write", { path: "not-shared.txt", content: "secret" })).status, 200);
  assert.equal((await fetch(`${base}/api/v1/share/chat/${shared1.data.shareToken}/file?path=not-shared.txt`)).status, 404);
  assert.equal(anonData.userId, undefined);
  assert.equal(anonData.shareToken, undefined);
  assert.equal((await fetch(`${base}/api/v1/chat/sessions`)).status, 401);

  // Revoke share link.
  assert.equal((await admin.api("DELETE", `/api/v1/chat/sessions/${sid}/share`)).status, 204);
  assert.equal((await fetch(`${base}/api/v1/share/chat/${shared1.data.shareToken}`)).status, 404);
  assert.equal((await fetch(fileUrl)).status, 404);
  const shared3 = await admin.api("POST", `/api/v1/chat/sessions/${sid}/share`);
  assert.notEqual(shared3.data.shareToken, shared1.data.shareToken);

  // Archive keeps the row manageable and toggleable.
  const archived = await admin.api("PATCH", `/api/v1/chat/sessions/${sid}`, { archived: true });
  assert.equal(archived.status, 200);
  assert.equal(archived.data.session.archived, true);
  assert.equal((await admin.api("GET", "/api/v1/chat/sessions")).data.sessions.find((s) => s.id === sid).archived, true);
  assert.equal((await admin.api("PATCH", `/api/v1/chat/sessions/${sid}`, { archived: false })).data.session.archived, false);

  // Delete removes session and invalidates share.
  assert.equal((await admin.api("DELETE", `/api/v1/chat/sessions/${sid}`)).status, 204);
  assert.equal((await fetch(`${base}/api/v1/share/chat/${shared3.data.shareToken}`)).status, 404);
  assert.equal((await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).status, 404);
});
