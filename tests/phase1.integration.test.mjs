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
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw lastError || new Error("timeout");
}

test("Phase 1: chat streaming with attachments, agent adapters, per-user workspace files and isolation", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase1-"));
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
    await new Promise((r) => setTimeout(r, 300));
    await rm(dataDir, { recursive: true, force: true });
  });

  await waitFor(`${base}/api/v1/health`);

  function makeClient() {
    let cookie = "";
    async function api(method, path, body) {
      const headers = { "content-type": "application/json" };
      if (cookie) headers.cookie = cookie;
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) cookie = setCookie.split(";")[0];
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, data };
    }
    return { api, getCookie: () => cookie };
  }

  const admin = makeClient();
  const alice = makeClient();

  // Admin bootstrap
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const allAgents = (await admin.api("GET", "/api/v1/admin/agents")).data.agents;
  assert.ok(allAgents.some((a) => a.id === "echo"), "built-in echo agent should be seeded");

  // Create alice and grant only echo
  const created = await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345", displayName: "Alice" });
  assert.equal(created.status, 201);
  const aliceId = created.data.user.id;
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo"] })).status, 200);

  // Alice login
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);
  const aliceAgents = (await alice.api("GET", "/api/v1/agents")).data.agents;
  // The built-in li agent remains available alongside explicit grants.
  assert.deepEqual(aliceAgents.map((a) => a.id).sort(), ["echo", "li"]);
  // Unauthorized agent denied (agent exists but is not granted to alice)
  assert.equal((await admin.api("POST", "/api/v1/admin/agents", { id: "secret-agent", name: "Secret", kind: "local", scope: "system", config: { adapter: "echo" } })).status, 201);
  assert.equal((await alice.api("POST", "/api/v1/chat/sessions", { agentId: "secret-agent" })).status, 403);

  // Create chat session with echo
  const sessRes = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(sessRes.status, 201);
  const sid = sessRes.data.session.id;

  // Upload attachment
  const attRes = await alice.api("POST", `/api/v1/chat/sessions/${sid}/attachments`, {
    name: "note.txt",
    mime: "text/plain",
    dataBase64: Buffer.from("hello attachment").toString("base64"),
  });
  assert.equal(attRes.status, 201);
  const attachment = attRes.data.attachment;
  assert.ok(attachment.path.startsWith("uploads/"));

  // Open SSE stream before sending
  const sseController = new AbortController();
  const sseRes = await fetch(`${base}/api/v1/chat/sessions/${sid}/events`, {
    headers: { cookie: alice.getCookie() },
    signal: sseController.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let sseBuf = "";
  const sseDone = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
          const frame = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try { events.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ }
          }
        }
        if (events.some((e) => e.type === "run_end")) break;
      }
    } catch {
      /* aborted */
    }
  })();

  // Send message with attachment
  const sendRes = await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "Hello Nexus", attachmentIds: [attachment.id] });
  assert.equal(sendRes.status, 201);
  assert.equal(sendRes.data.queued, false);

  await Promise.race([sseDone, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE timeout")), 15000))]);
  sseController.abort();
  assert.ok(events.some((e) => e.type === "hello"));
  assert.ok(events.some((e) => e.type === "run_start"));
  assert.ok(events.some((e) => e.type === "text_delta"));
  assert.ok(events.some((e) => e.type === "message"));
  assert.ok(events.some((e) => e.type === "run_end"));

  const detail = await alice.api("GET", `/api/v1/chat/sessions/${sid}`);
  assert.equal(detail.status, 200);
  const finalAssistant = detail.data.messages.filter((m) => m.role === "assistant").at(-1);
  assert.equal(finalAssistant.status, "done");
  const textBlock = finalAssistant.content.find((b) => b.type === "text");
  assert.match(textBlock.text, /Echo: Hello Nexus/);
  assert.match(textBlock.text, new RegExp(attachment.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.ok(finalAssistant.snapshotId, "assistant turn should record a workspace snapshot");
  const userMsg = detail.data.messages.find((m) => m.role === "user");
  assert.ok(userMsg.content.some((b) => b.type === "file" && b.name === "note.txt"));

  // Files API: upload, read, write, raw, list, snapshot existence
  const uploaded = await alice.api("POST", "/api/v1/files/upload", {
    path: "docs/hello.md",
    dataBase64: Buffer.from("# Hello Nexus").toString("base64"),
  });
  assert.equal(uploaded.status, 201);
  const readRes = await alice.api("GET", `/api/v1/files/read?path=${encodeURIComponent("docs/hello.md")}`);
  assert.equal(readRes.status, 200);
  assert.equal(readRes.data.content, "# Hello Nexus");
  assert.equal((await alice.api("POST", "/api/v1/files/write", { path: "docs/hello.md", content: "# Updated" })).status, 200);
  const rawRes = await fetch(`${base}/api/v1/files/raw?path=${encodeURIComponent("docs/hello.md")}`, { headers: { cookie: alice.getCookie() } });
  assert.equal(rawRes.status, 200);
  assert.equal(await rawRes.text(), "# Updated");
  const listRes = await alice.api("GET", "/api/v1/files");
  assert.ok(listRes.data.entries.some((e) => e.path === "uploads" && e.type === "dir"));
  assert.ok(listRes.data.entries.some((e) => e.path === "docs" && e.type === "dir"));
  // Path traversal blocked
  assert.equal((await alice.api("GET", `/api/v1/files/read?path=${encodeURIComponent("../nexus.db")}`)).status, 400);
  // Attachment file exists in alice workspace
  const attRead = await alice.api("GET", `/api/v1/files/read?path=${encodeURIComponent(attachment.path)}`);
  assert.equal(attRead.data.content, "hello attachment");
  // Snapshots recorded
  const snaps = await alice.api("GET", "/api/v1/files/snapshots");
  assert.ok(snaps.data.snapshots.length >= 1);

  // Workspace isolation: admin does not see alice's files; alice cannot see admin's workspace
  const adminFiles = await admin.api("GET", "/api/v1/files");
  assert.equal(adminFiles.status, 200);
  assert.equal(adminFiles.data.entries.length, 0);
  // Session isolation: admin cannot read alice's chat session
  assert.equal((await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).status, 404);

  // Second user cannot be granted by alice; admin can delete alice and cascades sessions
  assert.equal((await alice.api("GET", "/api/v1/users")).status, 403);
  assert.equal((await admin.api("DELETE", `/api/v1/users/${aliceId}`)).status, 204);
  assert.equal((await alice.api("GET", "/api/v1/chat/sessions")).status, 401);
});
