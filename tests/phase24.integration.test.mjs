import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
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

test("Agent replies stay fast with virtualenv-heavy workspaces and a hung session does not block others", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase24-"));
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
  const adminId = (await admin.api("GET", "/api/v1/auth/me")).data.user.id;

  // Build a large dependency directory (like .venv_map) inside the user workspace.
  const wsRoot = join(dataDir, "workspaces", adminId);
  const venvDir = join(wsRoot, ".venv_map");
  await mkdir(join(venvDir, "Lib", "site-packages"), { recursive: true });
  await writeFile(join(venvDir, "pyvenv.cfg"), "home = /usr/bin\n", "utf8");
  for (let i = 0; i < 300; i++) {
    await writeFile(join(venvDir, "Lib", "site-packages", `pkg_${i}.py`), `VALUE = ${i}\n`.repeat(20), "utf8");
  }
  await writeFile(join(wsRoot, "keep.txt"), "user file", "utf8");

  async function waitAssistant(sid, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const d = (await admin.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      const msg = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (msg && msg.status !== "streaming" && msg.status !== "queued") return msg;
      await sleep(50);
    }
    throw new Error("assistant timeout");
  }

  // Echo reply should be near-instant; virtualenv files must not be scanned/snapshotted.
  const sid = (await admin.api("POST", "/api/v1/chat/sessions", { agentId: "echo" })).data.session.id;
  const t0 = Date.now();
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "ping" })).status, 201);
  const msg = await waitAssistant(sid);
  const elapsed = Date.now() - t0;
  assert.equal(msg.status, "done", JSON.stringify(msg));
  assert.ok(elapsed < 2500, `echo response took ${elapsed}ms`);
  assert.ok((msg.content || []).map((b) => b.text || "").join("").includes("Echo: ping"));
  const db = new DatabaseSync(join(dataDir, "nexus.db"), { readOnly: true });
  try {
    const snap = db.prepare("SELECT id FROM workspace_snapshots WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").get(adminId);
    const paths = snap ? db.prepare("SELECT path FROM workspace_snapshot_files WHERE snapshot_id = ?").all(snap.id).map((r) => r.path) : [];
    assert.ok(paths.includes("keep.txt"), JSON.stringify(paths));
    assert.ok(!paths.some((p) => p.includes(".venv_map")), `venv should be skipped: ${JSON.stringify(paths.slice(0, 10))}`);
  } finally {
    db.close();
  }
  await admin.api("DELETE", `/api/v1/chat/sessions/${sid}`);

  // A hung agent in one session must not block another session for the same user.
  const hangScript = "process.stdin.resume();setTimeout(()=>{console.log('late');process.exit(0)},10000);";
  const hang = await admin.api("POST", "/api/v1/admin/agents", {
    id: "hang-agent", name: "Hang Agent", kind: "local", scope: "system",
    config: { adapter: "generic", command: process.execPath, args: ["-e", hangScript], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(hang.status, 201, JSON.stringify(hang.data));
  const hangSid = (await admin.api("POST", "/api/v1/chat/sessions", { agentId: "hang-agent" })).data.session.id;
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${hangSid}/messages`, { content: "hang" })).status, 201);
  await sleep(200);
  const fastSid = (await admin.api("POST", "/api/v1/chat/sessions", { agentId: "echo" })).data.session.id;
  const t1 = Date.now();
  assert.equal((await admin.api("POST", `/api/v1/chat/sessions/${fastSid}/messages`, { content: "ping2" })).status, 201);
  const fastMsg = await waitAssistant(fastSid, 3000);
  const fastElapsed = Date.now() - t1;
  assert.equal(fastMsg.status, "done", JSON.stringify(fastMsg));
  assert.ok(fastElapsed < 2000, `fast session waited ${fastElapsed}ms behind hung session`);
  assert.ok((fastMsg.content || []).map((b) => b.text || "").join("").includes("Echo: ping2"));
  await admin.api("DELETE", `/api/v1/chat/sessions/${hangSid}`);
  await admin.api("DELETE", `/api/v1/chat/sessions/${fastSid}`);
  await admin.api("DELETE", "/api/v1/admin/agents/hang-agent");
});
