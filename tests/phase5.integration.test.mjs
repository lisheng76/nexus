import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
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

test("Remote agents: pick a friend's agent, delegate runs in single chat and group chat", async (t) => {
  const calls = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const auth = String(req.headers.authorization || "");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "alice-model" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        calls.push({ auth, model: parsed.model });
        if (auth !== "Bearer alice-key") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "bad key" }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `MOCK:${parsed.model}` } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase5-"));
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
    await new Promise((r) => mock.close(r));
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

  // Admin and Alice become friends; Bob is not a friend.
  const fr = await alice.api("POST", "/api/v1/friends/requests", { username: "admin" });
  assert.equal(fr.status, 201);
  assert.equal((await admin.api("POST", `/api/v1/friends/requests/${fr.data.request.id}/respond`, { accept: true })).status, 200);

  // Alice creates her own LLM provider + personal agent; echo is also granted to her.
  const prov = await alice.api("POST", "/api/v1/providers", { name: "Alice LLM", baseUrl: mockBase, apiKey: "alice-key", models: ["alice-model"], defaultModel: "alice-model" });
  assert.equal(prov.status, 201);
  const aliceProviderId = prov.data.provider.id;
  const aliceAgent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "alice-agent", name: "Alice Agent", kind: "remote", scope: "user", ownerUserId: aliceId,
    config: { adapter: "openai", llmProviderId: aliceProviderId, llmModel: "alice-model" },
  });
  assert.equal(aliceAgent.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo"] })).status, 200);
  // Bob owns a different personal agent that Alice cannot use.
  const bobAgent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "bob-agent", name: "Bob Agent", kind: "local", scope: "user", ownerUserId: bobId, config: { adapter: "echo" },
  });
  assert.equal(bobAgent.status, 201);

  // Listing a friend's agents: allowed for friends, denied for non-friends.
  const friendAgents = await admin.api("GET", `/api/v1/friends/${aliceId}/agents`);
  assert.equal(friendAgents.status, 200, JSON.stringify(friendAgents.data));
  assert.ok(friendAgents.data.agents.some((a) => a.id === "alice-agent" && a.owned === true));
  assert.ok(friendAgents.data.agents.some((a) => a.id === "echo" && a.source === "shared"));
  assert.ok(!friendAgents.data.agents.some((a) => a.id === "bob-agent"));
  assert.equal((await admin.api("GET", `/api/v1/friends/${bobId}/agents`)).status, 403);

  // Remote agent validation: must pick a friend and an agent that friend can use.
  const badFriend = await admin.api("POST", "/api/v1/admin/agents", {
    id: "bad-friend", name: "Bad Friend", kind: "remote", config: { remoteUserId: bobId, remoteAgentId: "echo" },
  });
  assert.equal(badFriend.status, 400);
  const badTarget = await admin.api("POST", "/api/v1/admin/agents", {
    id: "bad-target", name: "Bad Target", kind: "remote", config: { remoteUserId: aliceId, remoteAgentId: "bob-agent" },
  });
  assert.equal(badTarget.status, 400);

  // Create remote agent bound to Alice's agent.
  const remote = await admin.api("POST", "/api/v1/admin/agents", {
    id: "alice-remote", name: "Alice 的智能体", description: "远程调用 Alice 的智能体", kind: "remote", scope: "system",
    config: { remoteUserId: aliceId, remoteAgentId: "alice-agent" },
  });
  assert.equal(remote.status, 201);
  assert.equal(remote.data.agent.config.remoteAgentId, "alice-agent");

  // Grant the remote agent to Bob; Bob can use it in single chat and group chat.
  assert.equal((await admin.api("PUT", `/api/v1/users/${bobId}/agents`, { agentIds: ["alice-remote"] })).status, 200);

  const sess = await bob.api("POST", "/api/v1/chat/sessions", { agentId: "alice-remote" });
  assert.equal(sess.status, 201);
  const sid = sess.data.session.id;
  assert.equal((await bob.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "hello remote" })).status, 201);
  let assistant = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await bob.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!d.running) {
      assistant = d.messages.filter((m) => m.role === "assistant").at(-1);
      if (assistant && ["done", "error"].includes(assistant.status)) break;
    }
  }
  assert.ok(assistant && assistant.status === "done", `remote chat failed: ${JSON.stringify(assistant)} | stderr: ${stderr.slice(-300)}`);
  assert.equal(assistant.content.find((b) => b.type === "text").text, "MOCK:alice-model");
  assert.equal(calls.at(-1).auth, "Bearer alice-key");
  assert.equal(calls.at(-1).model, "alice-model");

  const grp = await bob.api("POST", "/api/v1/groups", { title: "远程智能体群", mode: "sequential", members: [{ type: "agent", id: "alice-remote" }] });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  assert.equal((await bob.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@alice-remote 群聊远程测试" })).status, 201);
  let gmsg = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await bob.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!d.running) {
      gmsg = d.messages.filter((m) => m.senderType === "agent").at(-1);
      if (gmsg && ["done", "error"].includes(gmsg.status)) break;
    }
  }
  assert.ok(gmsg && gmsg.status === "done", `remote group chat failed: ${JSON.stringify(gmsg)}`);
  assert.equal(gmsg.content.find((b) => b.type === "text").text, "MOCK:alice-model");
  assert.equal(calls.at(-1).auth, "Bearer alice-key");

  // If the friend can no longer use the target, remote runs fail clearly.
  assert.equal((await admin.api("DELETE", `/api/v1/admin/agents/alice-agent`)).status, 204);
  assert.equal((await bob.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "after delete" })).status, 201);
  let failed = null;
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const d = (await bob.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!d.running) {
      const list = d.messages.filter((m) => m.role === "assistant");
      if (list.length >= 2) { failed = list.at(-1); if (failed.status !== "streaming") break; }
    }
  }
  assert.ok(failed && failed.status === "error");
  assert.match(failed.error || "", /远程智能体不存在/);
});
