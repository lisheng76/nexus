import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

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

test("Group chat: generated files are pushed to every member workspace and versioned as snapshots", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase6-"));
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

  const admin = client(), alice = client(), bob = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const aliceId = (await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345", displayName: "Alice" })).data.user.id;
  const bobId = (await admin.api("POST", "/api/v1/users", { username: "bob", password: "bob12345", displayName: "Bob" })).data.user.id;
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);
  assert.equal((await bob.api("POST", "/api/v1/auth/login", { username: "bob", password: "bob12345" })).status, 200);

  // Alice and Bob are friends.
  const fr = await alice.api("POST", "/api/v1/friends/requests", { username: "bob" });
  assert.equal(fr.status, 201);
  assert.equal((await bob.api("POST", `/api/v1/friends/requests/${fr.data.request.id}/respond`, { accept: true })).status, 200);

  // Agent that generates a file in its cwd (group owner's workspace).
  const script = "const fs=require('fs');let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{fs.mkdirSync('docs',{recursive:true});fs.writeFileSync('docs/joke.txt','JOKE:'+d.trim());setTimeout(()=>process.stdout.write('WROTE:'+d.trim()),50)})";
  const writer = await admin.api("POST", "/api/v1/admin/agents", {
    id: "file-writer", name: "File Writer", kind: "local", scope: "system",
    config: { adapter: "generic", command: "node", args: ["-e", script], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(writer.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["file-writer"] })).status, 200);
  assert.equal((await admin.api("PUT", `/api/v1/users/${bobId}/agents`, { agentIds: ["file-writer"] })).status, 200);

  // Pre-existing personal files must stay private to each workspace.
  assert.equal((await alice.api("POST", "/api/v1/files/write", { path: "private.txt", content: "alice-only" })).status, 200);
  assert.equal((await bob.api("POST", "/api/v1/files/write", { path: "bob.txt", content: "bob-own" })).status, 200);

  const grp = await alice.api("POST", "/api/v1/groups", {
    title: "文件群", mode: "sequential",
    members: [{ type: "user", id: bobId }, { type: "agent", id: "file-writer" }],
  });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  assert.equal((await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@file-writer 讲个笑话" })).status, 201);
  let detail = null;
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    detail = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!detail.running && detail.messages.some((m) => m.senderType === "agent" && m.status === "done")) break;
  }
  assert.ok(detail && !detail.running, "group run did not finish");
  assert.ok(detail.messages.some((m) => m.senderType === "agent" && m.status === "done"), `${JSON.stringify(detail.messages)} | ${stderr.slice(-300)}`);

  // Owner workspace has the generated file.
  const aliceRead = await alice.api("GET", "/api/v1/files/read?path=docs%2Fjoke.txt");
  assert.equal(aliceRead.status, 200);
  assert.match(aliceRead.data.content, /^JOKE:/);
  const aliceRoot = (await alice.api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(aliceRoot.includes("private.txt"));
  assert.ok(!aliceRoot.includes("bob.txt"));

  // Bob's workspace received the generated file, kept his own file, and did not get Alice's private file.
  const bobRead = await bob.api("GET", "/api/v1/files/read?path=docs%2Fjoke.txt");
  assert.equal(bobRead.status, 200);
  assert.equal(bobRead.data.content, aliceRead.data.content);
  const bobRoot = (await bob.api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(bobRoot.includes("docs"));
  assert.ok(bobRoot.includes("bob.txt"));
  assert.ok(!bobRoot.includes("private.txt"));

  // Both workspaces got a version snapshot covering the generated file.
  const aliceSnaps = (await alice.api("GET", "/api/v1/files/snapshots")).data.snapshots;
  const bobSnaps = (await bob.api("GET", "/api/v1/files/snapshots")).data.snapshots;
  const aliceSync = aliceSnaps.find((s) => s.label.includes("群聊") && s.label.includes("生成"));
  const bobSync = bobSnaps.find((s) => s.label.includes("群聊") && s.label.includes("生成"));
  assert.ok(aliceSync, `alice snapshots: ${JSON.stringify(aliceSnaps.map((s) => s.label))}`);
  assert.ok(bobSync, `bob snapshots: ${JSON.stringify(bobSnaps.map((s) => s.label))}`);

  const db = new DatabaseSync(join(dataDir, "nexus.db"), { readOnly: true });
  try {
    const aliceFiles = db.prepare("SELECT path FROM workspace_snapshot_files WHERE snapshot_id = ?").all(aliceSync.id).map((r) => r.path);
    const bobFiles = db.prepare("SELECT path FROM workspace_snapshot_files WHERE snapshot_id = ?").all(bobSync.id).map((r) => r.path);
    const aliceSnapOwner = db.prepare("SELECT user_id FROM workspace_snapshots WHERE id = ?").get(aliceSync.id).user_id;
    const bobSnapOwner = db.prepare("SELECT user_id FROM workspace_snapshots WHERE id = ?").get(bobSync.id).user_id;
    assert.equal(aliceSnapOwner, aliceId);
    assert.equal(bobSnapOwner, bobId);
    assert.ok(aliceFiles.includes("docs/joke.txt"));
    assert.ok(aliceFiles.includes("private.txt"));
    assert.ok(bobFiles.includes("docs/joke.txt"));
    assert.ok(bobFiles.includes("bob.txt"));
    assert.ok(!bobFiles.includes("private.txt"));
  } finally {
    db.close();
  }
});
