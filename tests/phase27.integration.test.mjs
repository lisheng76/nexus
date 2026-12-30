import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import http from "node:http";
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

test("WeChat channel: bridge proxy, QR login, group binding, @-mention trigger rules and plain-text agent replies", async (t) => {
  const calls = { bindings: [], unbound: [], sent: [], announcements: [], files: [], logout: 0 };
  const mockPort = await freePort();
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== "Bearer bridge-secret") return json(401, { error: "unauthorized" });
      const url = req.url.split("?")[0];
      if (req.method === "GET" && url === "/status") return json(200, { loggedIn: true, account: { wxid: "wx_bot", name: "小号" }, wechatRunning: true });
      if (req.method === "GET" && url === "/qrcode") return json(200, { loggedIn: false, qrDataUrl: "data:image/png;base64,AAAA", capturedAt: Date.now() });
      if (req.method === "GET" && url === "/groups") return json(200, { groups: [{ id: "room1@chatroom", name: "测试微信群" }] });
      if (req.method === "POST" && url === "/bindings") { calls.bindings.push(JSON.parse(bodyText)); return json(200, { ok: true }); }
      if (req.method === "POST" && url === "/unbind") { calls.unbound.push(JSON.parse(bodyText)); return json(200, { ok: true }); }
      if (req.method === "POST" && url === "/send") { calls.sent.push(JSON.parse(bodyText)); return json(200, { ok: true }); }
      if (req.method === "POST" && url === "/announcement") { calls.announcements.push(JSON.parse(bodyText)); return json(200, { ok: true }); }
      if (req.method === "POST" && url === "/send-file") { calls.files.push(JSON.parse(bodyText)); return json(200, { ok: true }); }
      if (req.method === "POST" && url === "/logout") { calls.logout++; return json(200, { ok: true }); }
      return json(404, { error: "not found" });
    });
  });
  await new Promise((res) => mock.listen(mockPort, "127.0.0.1", res));

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase27-"));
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
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    try { mock.close(); } catch { /* ignore */ }
    await sleep(300);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const me = await admin.api("GET", "/api/v1/auth/me");
  const adminId = me.data.user.id;

  // WeChat channel: webhook token is generated automatically, bridge address/token live in config.
  const chRes = await admin.api("POST", "/api/v1/channels", {
    name: "我的微信", provider: "wechat",
    config: { bridgeUrl: `http://127.0.0.1:${mockPort}`, bridgeToken: "bridge-secret" },
  });
  assert.equal(chRes.status, 201, JSON.stringify(chRes.data));
  const ch = chRes.data.channel;
  assert.equal(ch.provider, "wechat");
  assert.ok(ch.token && ch.tokenSet, "wechat channel should get an auto-generated webhook token");
  const chId = ch.id;

  // Bridge proxy endpoints (status / QR / groups / logout).
  const st = await admin.api("GET", `/api/v1/channels/${chId}/wechat/status`);
  assert.equal(st.status, 200);
  assert.equal(st.data.bridgeReachable, true);
  assert.equal(st.data.loggedIn, true);
  assert.equal(st.data.account.name, "小号");
  const qr = await admin.api("GET", `/api/v1/channels/${chId}/wechat/qrcode`);
  assert.equal(qr.status, 200);
  assert.ok(String(qr.data.qrDataUrl).startsWith("data:image/png;base64,"));
  const groups = await admin.api("GET", `/api/v1/channels/${chId}/wechat/groups`);
  assert.equal(groups.status, 200);
  assert.deepEqual(groups.data.groups, [{ id: "room1@chatroom", name: "测试微信群" }]);
  assert.equal((await admin.api("POST", `/api/v1/channels/${chId}/wechat/logout`, {})).status, 200);
  assert.equal(calls.logout, 1);

  // Group with a single echo agent (no shared context so prompts stay simple).
  const grp = await admin.api("POST", "/api/v1/groups", {
    title: "微信群桥接", mode: "sequential", shareContext: false, members: [{ type: "agent", id: "echo" }],
  });
  assert.equal(grp.status, 201, JSON.stringify(grp.data));
  const gid = grp.data.group.group.id;

  // Binding registers the Nexus webhook (with token) with the bridge.
  const bindRes = await admin.api("POST", `/api/v1/channels/${chId}/bindings`, { externalGroupId: "room1@chatroom", groupId: gid });
  assert.equal(bindRes.status, 201, JSON.stringify(bindRes.data));
  assert.equal(calls.bindings.length, 1);
  assert.equal(calls.bindings[0].externalGroupId, "room1@chatroom");
  assert.equal(calls.bindings[0].channelId, chId);
  assert.ok(calls.bindings[0].webhookUrl.startsWith(`http://127.0.0.1:${port}/api/v1/channels/${chId}/webhook?token=`), calls.bindings[0].webhookUrl);
  // Binding a WeChat group posts a roster message (agents + user members) and pins the roster as group announcement.
  for (let i = 0; i < 20 && calls.sent.length < 1; i++) await sleep(100);
  for (let i = 0; i < 20 && calls.announcements.length < 1; i++) await sleep(100);
  const baseline = calls.sent.length;
  assert.ok(baseline >= 1, JSON.stringify(calls.sent));
  assert.ok(calls.sent[0].text.includes("Nexus 群聊「微信群桥接」成员"), JSON.stringify(calls.sent[0]));
  assert.ok(calls.sent[0].text.includes("智能体：Echo（内置测试）"), JSON.stringify(calls.sent[0]));
  assert.ok(calls.sent[0].text.includes("用户：Administrator"), JSON.stringify(calls.sent[0]));
  assert.ok(calls.sent[0].text.includes("@Echo（内置测试）"), JSON.stringify(calls.sent[0]));
  assert.equal(calls.announcements[0].groupId, "room1@chatroom");
  assert.ok(calls.announcements[0].text.includes("用户：Administrator"), JSON.stringify(calls.announcements[0]));

  const detail = async () => (await admin.api("GET", `/api/v1/groups/${gid}`)).data;
  const waitIdle = async () => {
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const d = await detail();
      if (!d.running) return d;
    }
    throw new Error("group run did not finish");
  };
  const webhook = async (payload) => {
    const res = await fetch(`${base}/api/v1/channels/${chId}/webhook?token=${encodeURIComponent(ch.token)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  // 1) Plain WeChat message without @: recorded in the Nexus group, no agent runs, nothing sent back.
  const r1 = await webhook({ externalId: "wx_u1", senderName: "张三", content: "大家好", externalGroupId: "room1@chatroom", atBot: false, trigger: "mentioned" });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  await sleep(600);
  let d = await detail();
  assert.ok(d.messages.some((m) => m.senderType === "channel_contact" && m.senderName === "张三" && m.content[0].text === "大家好"));
  assert.ok(!d.messages.some((m) => m.senderType === "agent"), "no @ mention must not trigger agents");
  assert.equal(calls.sent.length, baseline);

  // 2) Native @ of the logged-in WeChat account: all agents reply per group mode; reply is sent back to WeChat.
  const r2 = await webhook({ externalId: "wx_u1", senderName: "张三", content: "讲个笑话", externalGroupId: "room1@chatroom", atBot: true, trigger: "auto" });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  d = await waitIdle();
  const agentMsg = d.messages.find((m) => m.senderType === "agent");
  assert.ok(agentMsg, JSON.stringify(d.messages));
  assert.equal(agentMsg.content.find((b) => b.type === "text").text, "Echo: 讲个笑话");
  for (let i = 0; i < 30 && calls.sent.length < baseline + 1; i++) await sleep(100);
  assert.equal(calls.sent.length, baseline + 1, JSON.stringify(calls.sent));
  assert.equal(calls.sent[baseline].groupId, "room1@chatroom");
  assert.equal(calls.sent[baseline].text, "[Echo（内置测试）] Echo: 讲个笑话");

  // 3) Plain-text @agent mention triggers only that agent; Markdown in the reply is stripped to plain text.
  const r3 = await webhook({ externalId: "wx_u2", senderName: "李四", content: "@Echo **你好**", externalGroupId: "room1@chatroom", atBot: false, trigger: "mentioned" });
  assert.equal(r3.status, 200);
  d = await waitIdle();
  for (let i = 0; i < 30 && calls.sent.length < baseline + 2; i++) await sleep(100);
  assert.equal(calls.sent.length, baseline + 2, JSON.stringify(calls.sent));
  assert.ok(calls.sent[baseline + 1].text.includes("你好"));
  assert.ok(!calls.sent[baseline + 1].text.includes("**"), `markdown should be stripped: ${calls.sent[baseline + 1].text}`);

  // 4) Non-text placeholder (trigger never): recorded only, no agent run, nothing sent.
  const r4 = await webhook({ externalId: "wx_u1", senderName: "张三", content: "[图片]", externalGroupId: "room1@chatroom", atBot: false, trigger: "never" });
  assert.equal(r4.status, 200);
  await sleep(500);
  d = await detail();
  assert.ok(d.messages.some((m) => m.senderType === "channel_contact" && m.content[0].text === "[图片]"));
  assert.equal(calls.sent.length, baseline + 2);

  // 5) Nexus user member messages are shown in the WeChat group with a [user name] prefix; the agent reply follows.
  const human = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@Echo 来自 Nexus" });
  assert.equal(human.status, 201);
  await waitIdle();
  for (let i = 0; i < 40 && calls.sent.length < baseline + 4; i++) await sleep(100);
  assert.equal(calls.sent.length, baseline + 4, JSON.stringify(calls.sent.map((s) => s.text)));
  assert.equal(calls.sent[baseline + 2].text, "[Administrator] @Echo 来自 Nexus");
  assert.equal(calls.sent[baseline + 3].text, "[Echo（内置测试）] Echo: @Echo 来自 Nexus");

  // 5b) @mentioning a Nexus user member (no agent mentioned) does not run any agent.
  const toUser = await webhook({ externalId: "wx_u1", senderName: "张三", content: "@Administrator 你好", externalGroupId: "room1@chatroom", atBot: true, trigger: "auto" });
  assert.equal(toUser.status, 200);
  await sleep(600);
  d = await detail();
  assert.ok(!d.messages.some((m) => m.senderType === "agent" && m.content?.[0]?.text?.includes("Administrator")), "user-only mention must not trigger agents");
  assert.equal(calls.sent.length, baseline + 4);

  // 5c) Files/images sent into the WeChat group are downloaded and attached so agents can read them.
  const beforeFile = calls.sent.length;
  const rFile = await webhook({
    externalId: "wx_u1", senderName: "张三", content: "[文件] note.txt", externalGroupId: "room1@chatroom",
    atBot: true, trigger: "auto", files: [{ name: "note.txt", mime: "text/plain", dataBase64: Buffer.from("文件里的秘密内容", "utf8").toString("base64") }],
  });
  assert.equal(rFile.status, 200, JSON.stringify(rFile.data));
  d = await waitIdle();
  const fileMsg = d.messages.find((m) => m.senderType === "channel_contact" && Array.isArray(m.content) && m.content.some((b) => b.type === "file" && b.name === "note.txt"));
  assert.ok(fileMsg, JSON.stringify(d.messages.slice(-4)));
  const fileReply = d.messages.filter((m) => m.senderType === "agent").slice(-1)[0];
  assert.ok(fileReply && fileReply.content.some((b) => b.type === "text" && b.text.includes("文件里的秘密内容")), JSON.stringify(fileReply));
  for (let i = 0; i < 30 && calls.sent.length < beforeFile + 1; i++) await sleep(100);
  assert.ok(calls.sent.slice(beforeFile).some((s) => s.text.startsWith("[Echo（内置测试）] ")), JSON.stringify(calls.sent.slice(beforeFile)));

  // 6) Group with two agents: replies are prefixed with [agent name] and long replies are split into chunks.
  const echoB = await admin.api("POST", "/api/v1/admin/agents", { id: "echo-b", name: "EchoB", kind: "local", scope: "system", config: { adapter: "echo" } });
  assert.equal(echoB.status, 201, JSON.stringify(echoB.data));
  const grp2 = await admin.api("POST", "/api/v1/groups", { title: "双智能体", mode: "parallel", shareContext: false, members: [{ type: "agent", id: "echo" }, { type: "agent", id: "echo-b" }] });
  const gid2 = grp2.data.group.group.id;
  const bind2 = await admin.api("POST", `/api/v1/channels/${chId}/bindings`, { externalGroupId: "room2@chatroom", groupId: gid2 });
  assert.equal(bind2.status, 201);
  await sleep(300);
  const longText = "长".repeat(3200);
  const before = calls.sent.length;
  const r5 = await webhook({ externalId: "wx_u3", senderName: "王五", content: longText, externalGroupId: "room2@chatroom", atBot: true, trigger: "auto" });
  assert.equal(r5.status, 200);
  for (let i = 0; i < 100; i++) {
    await sleep(150);
    const d2 = (await admin.api("GET", `/api/v1/groups/${gid2}`)).data;
    if (!d2.running && calls.sent.length >= before + 6) break;
  }
  const sent = calls.sent.slice(before);
  assert.ok(sent.some((s) => s.text.startsWith("[Echo（内置测试）] Echo: ")), JSON.stringify(sent.map((s) => s.text.slice(0, 40))));
  assert.ok(sent.some((s) => s.text.startsWith("[EchoB] Echo: ")), JSON.stringify(sent.map((s) => s.text.slice(0, 40))));
  assert.ok(sent.every((s) => s.groupId === "room2@chatroom"));
  assert.ok(sent.every((s) => s.text.length <= 1520), `chunks should be split: ${sent.map((s) => s.text.length)}`);
  assert.ok(sent.length >= 6, `two 3200-char replies should split into at least 6 chunks: ${sent.length}`);

  // 6b) Workspace files referenced by Markdown links/images in a reply are forwarded to WeChat too.
  const up = await admin.api("POST", "/api/v1/files/upload", { name: "ref-test.png", path: "ref-test.png", dataBase64: Buffer.from("fake-png-bytes").toString("base64") });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const beforeRefFiles = calls.files.length;
  await admin.api('POST',`/api/v1/groups/${gid}/messages`,{content:'![private](ref-test.png)'});
  await waitIdle();
  assert.equal(calls.files.length,beforeRefFiles);
  const refMsg = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "看这个 ![图](ref-test.png)",contextFiles:['ref-test.png'] });
  assert.equal(refMsg.status, 201, JSON.stringify(refMsg.data));
  await waitIdle();
  for (let i = 0; i < 40 && calls.files.length <= beforeRefFiles; i++) await sleep(100);
  assert.ok(calls.files.slice(beforeRefFiles).some((f) => f.name === "ref-test.png" && f.groupId === "room1@chatroom"), JSON.stringify(calls.files.map((f) => f.name)));

  // 7) General channel settings: edit, disable/enable, unbind, delete (bridge is kept in sync).
  const patched = await admin.api("PATCH", `/api/v1/channels/${chId}`, { name: "改名后的微信", enabled: false });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.channel.name, "改名后的微信");
  assert.equal(patched.data.channel.enabled, false);
  const disabledHook = await webhook({ externalId: "wx_u1", senderName: "张三", content: "hi", externalGroupId: "room1@chatroom", trigger: "never" });
  assert.equal(disabledHook.status, 404);
  assert.equal((await admin.api("PATCH", `/api/v1/channels/${chId}`, { enabled: true })).status, 200);
  assert.equal((await admin.api("DELETE", `/api/v1/channels/${chId}/bindings/${encodeURIComponent("room1@chatroom")}`)).status, 204);
  assert.ok(calls.unbound.some((u) => u.externalGroupId === "room1@chatroom" && u.channelId === chId));
  assert.equal((await admin.api("DELETE", `/api/v1/channels/${chId}`)).status, 204);
  assert.ok(calls.unbound.some((u) => u.externalGroupId === "room2@chatroom" && u.channelId === chId));

  // 8) Bridge unreachable is reported (not a 500) so the settings page can show it.
  const ch2 = await admin.api("POST", "/api/v1/channels", { name: "离线桥接", provider: "wechat", config: { bridgeUrl: `http://127.0.0.1:${await freePort()}`, bridgeToken: "x" } });
  const offStatus = await admin.api("GET", `/api/v1/channels/${ch2.data.channel.id}/wechat/status`);
  assert.equal(offStatus.status, 200);
  assert.equal(offStatus.data.bridgeReachable, false);
  assert.ok(offStatus.data.error);
  assert.ok(stderr.length >= 0);
});
