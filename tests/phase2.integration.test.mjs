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

test("Phase 2: friends, group chat (agents + users + channel webhook), providers, TTS config, steer/queue, non-destructive rollback", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase2-"));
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
      getCookie: () => cookie,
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

  const admin = client(), alice = client(), bob = client(), charlie = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const mk = async (username, password, displayName) => {
    const r = await admin.api("POST", "/api/v1/users", { username, password, displayName });
    assert.equal(r.status, 201);
    return r.data.user.id;
  };
  const aliceId = await mk("alice", "alice12345", "Alice");
  const bobId = await mk("bob", "bob12345", "Bob");
  const charlieId = await mk("charlie", "charlie12345", "Charlie");
  for (const id of [aliceId, bobId, charlieId]) {
    assert.equal((await admin.api("PUT", `/api/v1/users/${id}/agents`, { agentIds: ["echo"] })).status, 200);
  }
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);
  assert.equal((await bob.api("POST", "/api/v1/auth/login", { username: "bob", password: "bob12345" })).status, 200);
  assert.equal((await charlie.api("POST", "/api/v1/auth/login", { username: "charlie", password: "charlie12345" })).status, 200);

  // Friends: request + accept
  const fr = await alice.api("POST", "/api/v1/friends/requests", { username: "bob", message: "hi" });
  assert.equal(fr.status, 201);
  const accepted = await bob.api("POST", `/api/v1/friends/requests/${fr.data.request.id}/respond`, { accept: true });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.request.status, "accepted");
  assert.ok((await alice.api("GET", "/api/v1/friends")).data.friends.some((u) => u.username === "bob"));
  // Invite link
  const inv = await alice.api("POST", "/api/v1/friends/invites", {});
  assert.equal(inv.status, 201);
  const accInv = await charlie.api("POST", `/api/v1/friends/invites/${inv.data.invite.code}/accept`);
  assert.equal(accInv.status, 200);
  assert.ok((await charlie.api("GET", "/api/v1/friends")).data.friends.some((u) => u.username === "alice"));

  // Group chat with agent + friend user
  const grp = await alice.api("POST", "/api/v1/groups", { title: "测试群", mode: "sequential", members: [{ type: "agent", id: "echo" }, { type: "user", id: bobId }] });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  assert.ok((await bob.api("GET", "/api/v1/groups")).data.groups.some((g) => g.id === gid));
  assert.equal((await charlie.api("GET", `/api/v1/groups/${gid}`)).status, 403);
  const gmsg = await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@echo 群聊你好" });
  assert.equal(gmsg.status, 201);
  let gd;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    gd = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gd.running && gd.messages.some((m) => m.senderType === "agent")) break;
  }
  assert.ok(gd.messages.some((m) => m.senderType === "agent" && m.content.some((b) => b.type === "text" && b.text.includes("Echo"))));
  // Bob (friend member) can post too
  const bmsg = await bob.api("POST", `/api/v1/groups/${gid}/messages`, { content: "Bob 也来了" });
  assert.equal(bmsg.status, 201);
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    gd = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gd.running && gd.messages.some((m) => m.senderType === "user" && m.senderId === bobId)) break;
  }
  assert.ok(gd.messages.some((m) => m.senderType === "user" && m.senderId === bobId));

  // Channel webhook: admin creates channel + binds external group; webhook without token rejected; with token reaches group and creates contact
  const ch = await admin.api("POST", "/api/v1/channels", { name: "微信测试", provider: "generic", token: "tok123", config: { defaultGroupId: "external" } });
  assert.equal(ch.status, 201);
  const chId = ch.data.channel.id;
  assert.equal((await admin.api("POST", `/api/v1/channels/${chId}/bindings`, { externalGroupId: "external", groupId: gid })).status, 201);
  const noTok = await fetch(`${base}/api/v1/channels/${chId}/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ externalId: "wx_u1", senderName: "微信用户", content: "来自微信" }) });
  assert.equal(noTok.status, 401);
  const hook = await fetch(`${base}/api/v1/channels/${chId}/webhook?token=tok123`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ externalId: "wx_u1", senderName: "微信用户", content: "来自微信" }) });
  assert.equal(hook.status, 200);
  const hookJson = await hook.json();
  assert.equal(hookJson.ok, true);
  assert.ok(hookJson.messageId);
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    gd = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gd.running && gd.messages.some((m) => m.senderType === "channel_contact")) break;
  }
  assert.ok(gd.messages.some((m) => m.senderType === "channel_contact" && m.senderName === "微信用户"));
  assert.ok(gd.members.some((m) => m.type === "channel_contact" && m.displayName === "微信用户"));
  const contacts = await alice.api("GET", "/api/v1/channel-contacts");
  assert.ok(contacts.data.contacts.some((c) => c.displayName === "微信用户"));
  // Group rollback (owner only): restore workspace snapshot & hide messages, then restore branch
  await alice.api("POST", "/api/v1/files/write", { path: "group-base.txt", content: "base" });
  const gsend = await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@echo group rollback test" });
  assert.equal(gsend.status, 201);
  let lastAgentMsg = null;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    gd = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gd.running) {
      lastAgentMsg = gd.messages.filter((m) => m.senderType === "agent").at(-1);
      if (lastAgentMsg && lastAgentMsg.content.some((b) => b.text?.includes("group rollback test"))) break;
    }
  }
  assert.ok(lastAgentMsg && lastAgentMsg.snapshotId);
  await alice.api("POST", "/api/v1/files/write", { path: "group-generated.txt", content: "generated" });
  const grb = await alice.api("POST", `/api/v1/groups/${gid}/messages/${lastAgentMsg.id}/rollback`);
  assert.equal(grb.status, 201);
  let af = (await alice.api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(!af.includes("group-generated.txt"));
  assert.ok(af.includes("group-base.txt"));
  assert.equal((await bob.api("POST", `/api/v1/groups/${gid}/rollbacks/${grb.data.rollback.id}/restore`)).status, 403);
  const grr = await alice.api("POST", `/api/v1/groups/${gid}/rollbacks/${grb.data.rollback.id}/restore`);
  assert.equal(grr.status, 200);
  af = (await alice.api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(af.includes("group-generated.txt"));

  // LLM providers: personal provider isolated and key never returned
  const prov = await alice.api("POST", "/api/v1/providers", { name: "my-llm", baseUrl: "https://api.example.com/v1", apiKey: "sk-secret", models: ["m1"] });
  assert.equal(prov.status, 201);
  assert.equal(prov.data.provider.apiKeySet, true);
  assert.equal(JSON.stringify(prov.data).includes("sk-secret"), false);
  assert.equal((await bob.api("GET", "/api/v1/providers")).data.providers.length, 0);
  assert.equal((await admin.api("POST", "/api/v1/providers", { name: "sys-llm", baseUrl: "https://sys.example.com/v1", scope: "system" })).status, 201);
  assert.ok((await bob.api("GET", "/api/v1/providers")).data.providers.some((p) => p.name === "sys-llm"));
  assert.equal((await bob.api("PATCH", `/api/v1/providers/${prov.data.provider.id}`, { name: "hack" })).status, 403);

  // TTS config + voices
  const voices = await alice.api("GET", "/api/v1/tts/voices");
  assert.equal(voices.status, 200);
  assert.ok(voices.data.voices.length >= 7);
  const ttsCfg = await admin.api("GET", "/api/v1/admin/tts");
  assert.equal(ttsCfg.status, 200);
  assert.equal(ttsCfg.data.config.defaultProvider, "edge-tts");
  assert.equal((await alice.api("PUT", "/api/v1/admin/tts", { defaultProvider: "edge-tts" })).status, 403);

  // Chat rollback (non-destructive) + restore original branch
  const sess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  const sid = sess.data.session.id;
  await alice.api("POST", "/api/v1/files/write", { path: "base.txt", content: "base" });
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "rollback test" })).status, 201);
  let sd;
  let assistant;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    sd = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!sd.running) { assistant = sd.messages.find((m) => m.role === "assistant"); if (assistant?.status === "done") break; }
  }
  assert.ok(assistant && assistant.snapshotId);
  await alice.api("POST", "/api/v1/files/write", { path: "generated.txt", content: "generated after" });
  const rb = await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages/${assistant.id}/rollback`);
  assert.equal(rb.status, 201);
  let files = (await alice.api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(!files.includes("generated.txt"));
  assert.ok(files.includes("base.txt"));
  sd = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
  assert.ok(!sd.messages.some((m) => m.id === assistant.id));
  assert.equal((await alice.api("GET", `/api/v1/chat/sessions/${sid}/rollbacks`)).data.rollbacks.length, 1);
  const restore = await alice.api("POST", `/api/v1/chat/sessions/${sid}/rollbacks/${rb.data.rollback.id}/restore`);
  assert.equal(restore.status, 200);
  files = (await alice.api("GET", "/api/v1/files")).data.entries.map((e) => e.path);
  assert.ok(files.includes("generated.txt"));
  sd = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
  assert.ok(sd.messages.some((m) => m.id === assistant.id));

  // Steer vs queue with slow generic adapters (node child process)
  const slowScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>setTimeout(()=>process.stdout.write('SLOW:'+d.trim()),700))";
  const slowQueue = await admin.api("POST", "/api/v1/admin/agents", { id: "slow-queue", name: "Slow Queue", kind: "local", scope: "system", config: { adapter: "generic", command: "node", args: ["-e", slowScript], promptVia: "stdin", inputFormat: "text", steer: false } });
  assert.equal(slowQueue.status, 201);
  const slowSteer = await admin.api("POST", "/api/v1/admin/agents", { id: "slow-steer", name: "Slow Steer", kind: "local", scope: "system", config: { adapter: "generic", command: "node", args: ["-e", slowScript], promptVia: "stdin", inputFormat: "text", steer: true } });
  assert.equal(slowSteer.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo", "slow-queue", "slow-steer"] })).status, 200);

  // Steer for all agents: even a config with steer:false no longer queues; the second message
  // aborts the first run and immediately restarts with both messages in context.
  const qs = (await alice.api("POST", "/api/v1/chat/sessions", { agentId: "slow-queue" })).data.session.id;
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${qs}/messages`, { content: "first" })).status, 201);
  await sleep(80);
  const q2 = await alice.api("POST", `/api/v1/chat/sessions/${qs}/messages`, { content: "second" });
  assert.equal(q2.status, 202);
  assert.equal(q2.data.queued, false);
  assert.equal(q2.data.steered, true);
  let qmsg;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${qs}`)).data;
    if (!d.running) {
      const assists = d.messages.filter((m) => m.role === "assistant");
      if (assists.some((m) => m.status === "done" && m.content.some((b) => b.type === "text" && b.text.includes("SLOW:second")))) { qmsg = assists; break; }
    }
  }
  assert.ok(qmsg && qmsg.length >= 1);
  const qdone = qmsg.find((m) => m.status === "done");
  const qdoneText = qdone.content.find((b) => b.type === "text").text;
  assert.match(qdoneText, /SLOW:second/);
  assert.match(qdoneText, /first/);
  assert.ok(!qmsg.some((m) => m.status === "aborted"));

  // Steer: steer-capable agent aborts first run and restarts with the new message
  const ss = (await alice.api("POST", "/api/v1/chat/sessions", { agentId: "slow-steer" })).data.session.id;
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${ss}/messages`, { content: "first" })).status, 201);
  await sleep(80);
  const s2 = await alice.api("POST", `/api/v1/chat/sessions/${ss}/messages`, { content: "second" });
  assert.equal(s2.status, 202);
  assert.equal(s2.data.steered, true);
  let smsg;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const d = (await alice.api("GET", `/api/v1/chat/sessions/${ss}`)).data;
    if (!d.running) {
      const assists = d.messages.filter((m) => m.role === "assistant");
      if (assists.some((m) => m.status === "done" && m.content.some((b) => b.type === "text" && b.text.includes("SLOW:second")))) { smsg = assists; break; }
    }
  }
  assert.ok(smsg && smsg.some((m) => m.content.some((b) => b.type === "text" && b.text.includes("SLOW:second"))));
  assert.ok(smsg.some((m) => m.status === "done" && m.content.some((b) => b.type === "text" && b.text.includes("first"))));
  assert.ok(!smsg.some((m) => m.status === "aborted"));
});
