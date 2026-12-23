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

test("Per-user agent alias + superadmin project name (default Nexus)", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase16-"));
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

  // Project name: default Nexus, only superadmin can change it.
  const initialPub = await admin.api("GET", "/api/v1/settings/public");
  assert.equal(initialPub.status, 200);
  assert.equal(initialPub.data.settings.siteName, "Nexus");
  const aliceId = (await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345", displayName: "Alice" })).data.user.id;
  await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo"] });
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);
  assert.equal((await alice.api("PUT", "/api/v1/admin/settings", { siteName: "Hack" })).status, 403);
  const renamed = await admin.api("PUT", "/api/v1/admin/settings", { siteName: "我的项目" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.settings.siteName, "我的项目");
  assert.equal((await alice.api("GET", "/api/v1/settings/public")).data.settings.siteName, "我的项目");
  await admin.api("PUT", "/api/v1/admin/settings", { siteName: "Nexus" });

  // Alias is per-user: admin and alice can set different aliases for the same shared agent.
  assert.equal((await admin.api("PUT", "/api/v1/agents/settings/echo", { alias: "管理员助手" })).status, 200);
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/echo", { alias: "爱丽丝助手" })).status, 200);
  assert.equal((await alice.api("GET", "/api/v1/agents")).data.agents.find((a) => a.id === "echo").alias, "爱丽丝助手");
  assert.equal((await admin.api("GET", "/api/v1/agents")).data.agents.find((a) => a.id === "echo").alias, "管理员助手");
  assert.equal((await alice.api("GET", "/api/v1/agents/manage")).data.agents.find((a) => a.id === "echo").settings.alias, "爱丽丝助手");
  assert.equal((await admin.api("GET", "/api/v1/agents/manage")).data.agents.find((a) => a.id === "echo").settings.alias, "管理员助手");
  assert.equal((await admin.api("GET", "/api/v1/admin/agents")).data.agents.find((a) => a.id === "echo").alias, "管理员助手");

  // Partial updates preserve alias; alias validation.
  const withInstruction = await alice.api("PUT", "/api/v1/agents/settings/echo", { customInstruction: "KEEP_ALIAS" });
  assert.equal(withInstruction.status, 200);
  assert.equal(withInstruction.data.settings.alias, "爱丽丝助手");
  assert.equal((await alice.api("PUT", "/api/v1/agents/settings/echo", { alias: "a".repeat(61) })).status, 400);
  const cleared = await alice.api("PUT", "/api/v1/agents/settings/echo", { alias: "" });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.settings.alias, "");
  assert.equal(cleared.data.settings.customInstruction, "KEEP_ALIAS");
  await alice.api("PUT", "/api/v1/agents/settings/echo", { alias: "爱丽丝助手" });

  // Group chat @mention accepts the user's alias (and does not match someone else's alias).
  const grp = await alice.api("POST", "/api/v1/groups", { title: "别名群", mode: "sequential", members: [{ type: "agent", id: "echo" }] });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  async function waitIdle() {
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const d = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
      if (!d.running) { await sleep(120); return (await alice.api("GET", `/api/v1/groups/${gid}`)).data; }
    }
    throw new Error("group did not become idle");
  }
  assert.equal((await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@管理员助手 不应匹配管理员别名" })).status, 201);
  let detail = await waitIdle();
  assert.equal(detail.messages.filter((m) => m.senderType === "agent").length, 1, "unmatched alias falls back to all agents");
  assert.equal((await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@爱丽丝助手 请回复" })).status, 201);
  detail = await waitIdle();
  assert.equal(detail.messages.filter((m) => m.senderType === "agent").length, 2, `${JSON.stringify(detail.messages.slice(-3))} ${stderr.slice(-200)}`);

  // Bob has no alias and cannot see Alice's.
  const bobId = (await admin.api("POST", "/api/v1/users", { username: "bob", password: "bob12345", displayName: "Bob" })).data.user.id;
  await admin.api("PUT", `/api/v1/users/${bobId}/agents`, { agentIds: ["echo"] });
  assert.equal((await bob.api("POST", "/api/v1/auth/login", { username: "bob", password: "bob12345" })).status, 200);
  assert.equal((await bob.api("GET", "/api/v1/agents")).data.agents.find((a) => a.id === "echo").alias, "");
});
