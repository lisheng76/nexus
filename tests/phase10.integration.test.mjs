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

test("Shared agent management: regular users create/manage local and remote personal agents; same API as admin with permissions", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase10-"));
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

  // Alice and Bob are friends; Bob can use echo; admin creates a shared system agent and grants it to Alice.
  const fr = await alice.api("POST", "/api/v1/friends/requests", { username: "bob" });
  assert.equal(fr.status, 201);
  assert.equal((await bob.api("POST", `/api/v1/friends/requests/${fr.data.request.id}/respond`, { accept: true })).status, 200);
  assert.equal((await admin.api("PUT", `/api/v1/users/${bobId}/agents`, { agentIds: ["echo"] })).status, 200);
  const shared = await admin.api("POST", "/api/v1/admin/agents", { id: "shared-echo", name: "Shared Echo", kind: "local", scope: "system", config: { adapter: "echo" } });
  assert.equal(shared.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo", "shared-echo"] })).status, 200);

  // Admin manage endpoint works through the same unified API.
  const adminList = await admin.api("GET", "/api/v1/agents/manage");
  assert.equal(adminList.status, 200);
  assert.ok(adminList.data.agents.some((a) => a.id === "shared-echo" && a.config?.adapter === "echo"));
  assert.ok(adminList.data.agents.some((a) => a.id === "echo" && a.config?.adapter === "echo"));
  const adminLocal = await admin.api("POST", "/api/v1/agents/manage", { id: "admin-local", name: "Admin Local", kind: "local", scope: "system", config: { adapter: "echo" } });
  assert.equal(adminLocal.status, 201);
  assert.equal(adminLocal.data.agent.scope, "system");

  // Regular user list through the same manage API: granted agents only; shared config hidden.
  const aliceList = await alice.api("GET", "/api/v1/agents/manage");
  assert.equal(aliceList.status, 200);
  const initialIds = aliceList.data.agents.map((a) => a.id);
  assert.ok(initialIds.includes("shared-echo") && initialIds.includes("echo"));
  assert.ok(!initialIds.includes("admin-local"));
  const sharedRow = aliceList.data.agents.find((a) => a.id === "shared-echo");
  assert.equal(sharedRow.own, false);
  assert.equal(sharedRow.canEdit, false);
  assert.equal(sharedRow.config, undefined);
  assert.equal(JSON.stringify(aliceList.data).includes("\"adapter\""), false);

  // Providers: Bob's personal provider cannot be used by Alice when creating an agent.
  const bobProv = await bob.api("POST", "/api/v1/providers", { name: "Bob LLM", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-bob", models: ["m1"] });
  assert.equal(bobProv.status, 201);
  const badProv = await alice.api("POST", "/api/v1/agents/manage", {
    name: "Bad Provider Agent", kind: "local",
    config: { adapter: "generic", command: "node", args: ["-e", "0"], llmProviderId: bobProv.data.provider.id, llmModel: "m1" },
  });
  assert.equal(badProv.status, 400);
  assert.equal(badProv.data.error.code, "PROVIDER_FORBIDDEN");

  // Regular user creates a local agent: scope/owner are forced to user/self even if elevated values are sent.
  const probeScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write('PROBE:'+d.trim()))";
  const local = await alice.api("POST", "/api/v1/agents/manage", {
    name: "Alice Local", description: "my own local", kind: "local", scope: "system", ownerUserId: bobId,
    config: { adapter: "generic", command: "node", args: ["-e", probeScript], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(local.status, 201);
  const localId = local.data.agent.id;
  assert.equal(local.data.agent.scope, "user");
  assert.equal(local.data.agent.ownerUserId, aliceId);
  assert.equal(local.data.agent.own, true);
  assert.equal(local.data.agent.enabled, true);
  assert.ok(local.data.agent.config);

  // PATCH/DELETE: owner can edit/toggle own; shared agents are rejected.
  const renamed = await alice.api("PATCH", `/api/v1/agents/manage/${localId}`, { name: "Alice Local 2", scope: "system" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.agent.name, "Alice Local 2");
  assert.equal(renamed.data.agent.scope, "user");
  assert.equal((await alice.api("PATCH", `/api/v1/agents/manage/${localId}`, { enabled: false })).status, 200);
  assert.ok(!(await alice.api("GET", "/api/v1/agents")).data.agents.some((a) => a.id === localId));
  assert.ok((await alice.api("GET", "/api/v1/agents/manage")).data.agents.some((a) => a.id === localId && a.enabled === false));
  assert.equal((await alice.api("PATCH", `/api/v1/agents/manage/${localId}`, { enabled: true })).status, 200);
  assert.equal((await alice.api("PATCH", "/api/v1/agents/manage/shared-echo", { name: "hacked" })).status, 403);
  assert.equal((await alice.api("DELETE", "/api/v1/agents/manage/shared-echo")).status, 403);
  assert.equal((await bob.api("PATCH", `/api/v1/agents/manage/${localId}`, { name: "bob-edit" })).status, 403);
  assert.equal((await bob.api("DELETE", `/api/v1/agents/manage/${localId}`)).status, 403);

  // Regular user creates a remote agent from a friend's agent; it works in single chat and group chat.
  const bobAgents = await alice.api("GET", `/api/v1/friends/${bobId}/agents`);
  assert.equal(bobAgents.status, 200);
  assert.ok(bobAgents.data.agents.some((a) => a.id === "echo"));
  const remote = await alice.api("POST", "/api/v1/agents/manage", {
    name: "Alice Remote", description: "remote via Bob", kind: "remote",
    config: { remoteUserId: bobId, remoteAgentId: "echo" },
  });
  assert.equal(remote.status, 201);
  const remoteId = remote.data.agent.id;
  assert.equal(remote.data.agent.scope, "user");
  assert.equal(remote.data.agent.ownerUserId, aliceId);
  assert.equal(remote.data.agent.kind, "remote");
  assert.ok((await alice.api("GET", "/api/v1/agents")).data.agents.some((a) => a.id === remoteId));
  assert.equal((await alice.api("POST", "/api/v1/agents/manage", { name: "Bad Remote", kind: "remote", config: { remoteUserId: bobId, remoteAgentId: "admin-local" } })).status, 400);

  // Personal settings validation for shared agents still works via shared API.
  const settings = await alice.api("PUT", "/api/v1/agents/settings/shared-echo", { customInstruction: "ALICE_RULE" });
  assert.equal(settings.status, 200);

  // Single chat with the user-created remote agent.
  const sess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: remoteId });
  assert.equal(sess.status, 201);
  const sid = sess.data.session.id;
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "hello remote" })).status, 201);
  let assistant = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!d.running) { assistant = d.messages.filter((m) => m.role === "assistant").at(-1); if (assistant?.status === "done") break; }
  }
  assert.ok(assistant && assistant.status === "done", `${JSON.stringify(assistant)} | ${stderr.slice(-300)}`);
  assert.match(assistant.content.find((b) => b.type === "text").text, /Echo:.*hello remote/s);

  // Group chat with the user-created remote agent as a member.
  const grp = await alice.api("POST", "/api/v1/groups", { title: "Alice 远程群", mode: "sequential", members: [{ type: "agent", id: remoteId }] });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  assert.equal((await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: `@${remoteId} group remote hello` })).status, 201);
  let gmsg = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    const d = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!d.running) { gmsg = d.messages.filter((m) => m.senderType === "agent").at(-1); if (gmsg?.status === "done") break; }
  }
  assert.ok(gmsg && gmsg.status === "done", JSON.stringify(gmsg));
  assert.match(gmsg.content.find((b) => b.type === "text").text, /Echo:.*group remote hello/s);

  // Owner can delete own agents; deleting removes them from lists.
  const delLocal = await alice.api("DELETE", `/api/v1/agents/manage/${localId}`);
  assert.equal(delLocal.status, 204, JSON.stringify(delLocal.data));
  assert.equal((await alice.api("DELETE", `/api/v1/agents/manage/${remoteId}`)).status, 204);
  const finalManage = await alice.api("GET", "/api/v1/agents/manage");
  assert.ok(!finalManage.data.agents.some((a) => a.id === localId || a.id === remoteId));
});
