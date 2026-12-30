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

test("# workspace file context, generated file blocks, chat agent switching, group file access", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase7-"));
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
      get cookie() { return cookie; },
    };
  }

  const admin = client(), alice = client(), bob = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const aliceId = (await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345" })).data.user.id;
  assert.equal((await admin.api("POST", "/api/v1/users", { username: "bob", password: "bob12345" })).status, 201);
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);
  assert.equal((await bob.api("POST", "/api/v1/auth/login", { username: "bob", password: "bob12345" })).status, 200);

  const writerScript = "const fs=require('fs');let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{fs.writeFileSync('page.html','<h1>Hello</h1>');fs.writeFileSync('pic.png',Buffer.from([0x89,0x50,0x4e,0x47]));fs.writeFileSync('tone.mp3',Buffer.from('ID3fake'));fs.writeFileSync('clip.mp4',Buffer.from('fake-mp4'));process.stdout.write('created')})";
  const writer = await admin.api("POST", "/api/v1/admin/agents", {
    id: "gen-media", name: "Media Writer", kind: "local", scope: "system",
    config: { adapter: "generic", command: "node", args: ["-e", writerScript], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(writer.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo", "gen-media"] })).status, 200);

  // Workspace files index + context file read.
  assert.equal((await alice.api("POST", "/api/v1/files/write", { path: "notes/secret.txt", content: "PROJECT_SECRET_123" })).status, 200);
  const allFiles = await alice.api("GET", "/api/v1/files/all");
  assert.ok(allFiles.data.files.some((f) => f.path === "notes/secret.txt"));

  // Chat: # contextFiles content is injected into the prompt and stored as a workspace file block.
  const chat = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(chat.status, 201);
  const sid = chat.data.session.id;
  const send1 = await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "请总结文件", contextFiles: ["notes/secret.txt"] });
  assert.equal(send1.status, 201);
  assert.ok(send1.data.message.content.some((b) => b.type === "file" && b.id === "ws:notes/secret.txt"));
  let chatDetail = null;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    chatDetail = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!chatDetail.running) break;
  }
  let assist = chatDetail.messages.filter((m) => m.role === "assistant").at(-1);
  assert.ok(assist && assist.status === "done", `${JSON.stringify(assist)} | ${stderr.slice(-300)}`);
  const text1 = assist.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  assert.ok(text1.includes("PROJECT_SECRET_123"), text1);
  assert.ok(text1.includes("notes/secret.txt"), text1);
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "x", contextFiles: ["missing.txt"] })).status, 400);
  assert.equal((await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data.messages.length, 2);

  // Chat: switch current session agent via PATCH (slash agent selection backend).
  const switched = await alice.api("PATCH", `/api/v1/chat/sessions/${sid}`, { agentId: "gen-media" });
  assert.equal(switched.status, 200);
  assert.equal(switched.data.session.agentId, "gen-media");
  assert.equal((await alice.api("PATCH", `/api/v1/chat/sessions/${sid}`, { agentId: "file-writer-not-granted" })).status, 404);

  // Chat: generated files are attached to the assistant message and served raw.
  assert.equal((await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "生成文件" })).status, 201);
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    chatDetail = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    if (!chatDetail.running) {
      assist = chatDetail.messages.filter((m) => m.role === "assistant").at(-1);
      if (assist && assist.status !== "streaming") break;
    }
  }
  assert.equal(assist.status, "done", JSON.stringify(assist));
  const genFiles = assist.content.filter((b) => b.type === "file");
  for (const name of ["page.html", "pic.png", "tone.mp3", "clip.mp4"]) {
    assert.ok(genFiles.some((f) => f.path === name && f.id === `ws:${name}`), `missing generated block ${name}: ${JSON.stringify(genFiles)}`);
  }
  assert.match(genFiles.find((f) => f.path === "page.html").mime, /^text\/html/);
  assert.equal(genFiles.find((f) => f.path === "pic.png").mime, "image/png");
  assert.equal(genFiles.find((f) => f.path === "tone.mp3").mime, "audio/mpeg");
  assert.equal(genFiles.find((f) => f.path === "clip.mp4").mime, "video/mp4");
  const rawHtml = await fetch(`${base}/api/v1/files/raw?path=page.html`, { headers: { cookie: alice.cookie } });
  assert.equal(rawHtml.status, 200);
  assert.match(rawHtml.headers.get("content-type") || "", /text\/html/);
  assert.equal(await rawHtml.text(), "<h1>Hello</h1>");

  // File manager preview can resolve nested modules without sending session cookies.
  const entry = "demo/游戏 1.html";
  for (const [path, content] of [[entry, "<h1>saved</h1>"], ["demo/js/lib/a b.mjs", "export default 42"], ["demo/.hidden.json", "{}"], ["demo/config.env", "private"]]) {
    assert.equal((await alice.api("POST", "/api/v1/files/write", { path, content })).status, 200);
  }
  assert.equal((await client().api("POST", "/api/v1/files/preview", { path: entry })).status, 401);
  assert.equal((await alice.api("POST", "/api/v1/fs/preview", { path: entry })).status, 403);
  const preview = await alice.api("POST", "/api/v1/files/preview", { path: entry, draft: '<!doctype html><script type="module" src="/js/lib/a b.mjs"></script>' });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const { url, session: lease } = preview.data;
  const page = await fetch(base + url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /sandbox allow-scripts/);
  assert.doesNotMatch(page.headers.get("content-security-policy"), /allow-same-origin/);
  assert.ok((await page.text()).includes(`${lease}/js/lib/a b.mjs`));
  const module = await fetch(new URL("js/lib/a%20b.mjs?v=2", base + url));
  assert.match(module.headers.get("content-type"), /javascript/);
  assert.equal(module.headers.get("access-control-allow-origin"), "null");
  assert.equal(await module.text(), "export default 42");
  for (const path of [".hidden.json", "config.env", "..%5Cpage.html", "..%2Fpage.html", "js%2flib%2fa%20b.mjs", "%ZZ.js"]) {
    assert.equal((await fetch(`${base}${lease}/${path}`)).status, 404, path);
  }
  assert.equal((await bob.api("POST", lease)).status, 404);
  assert.equal((await alice.api("POST", lease)).status, 200);
  assert.equal((await alice.api("DELETE", lease)).status, 200);
  assert.equal((await fetch(base + url)).status, 404);
  assert.equal((await alice.api("GET", `/api/v1/files/read?path=${encodeURIComponent(entry)}`)).data.content, "<h1>saved</h1>");

  // Fork a new chat session from the assistant message (copies history up to that message).
  const workspace = path => ({ scope: "workspace", path });
  const search = (path, query) => alice.api("POST", "/api/v1/files/search", { path, query });
  assert.deepEqual((await search("", "A B.MJS")).data.entries.map(e => e.path), ["demo/js/lib/a b.mjs"]);
  assert.deepEqual((await search("demo/js", "游戏")).data.entries, []);
  assert.equal((await search("demo", "lib")).data.entries[0].type, "dir");
  assert.equal((await search("../other", "lib")).status, 400);
  const paste = (action, from, to) => alice.api("POST", "/api/v1/files/paste", { action, from, to });
  assert.equal((await paste("copy", workspace(entry), { scope: "local", path: dataDir })).status, 403);
  assert.equal((await paste("copy", workspace(entry), { scope: "remote", path: dataDir, deviceId: "other" })).status, 403);
  assert.equal((await paste("copy", workspace(entry), workspace("../other"))).status, 400);
  const duplicate = await paste("copy", workspace(entry), workspace("demo"));
  assert.equal(duplicate.data.name, "游戏 1 (1).html", JSON.stringify(duplicate.data));
  assert.equal((await paste("cut", workspace(`demo/${duplicate.data.name}`), workspace(""))).status, 200);
  assert.equal((await alice.api("GET", `/api/v1/files/read?path=${encodeURIComponent(duplicate.data.name)}`)).data.content, "<h1>saved</h1>");
  const chatBeforeFork = chatDetail.messages.length;
  const forkRes = await alice.api("POST", `/api/v1/chat/sessions/${sid}/fork`, { messageId: assist.id });
  assert.equal(forkRes.status, 201);
  assert.notEqual(forkRes.data.session.id, sid);
  assert.equal(forkRes.data.messageCount, chatBeforeFork);
  const forkedDetail = await alice.api("GET", `/api/v1/chat/sessions/${forkRes.data.session.id}`);
  assert.equal(forkedDetail.status, 200);
  assert.equal(forkedDetail.data.session.agentId, "gen-media");
  assert.equal(forkedDetail.data.messages.length, chatBeforeFork);
  assert.match(forkedDetail.data.session.title, /（分叉）$/);
  assert.ok(forkedDetail.data.messages.at(-1).content.some((b) => b.type === "file" && b.path === "page.html"));

  // Remove chat-generated files so the group run generates fresh ones.
  for (const name of ["page.html", "pic.png", "tone.mp3", "clip.mp4"]) {
    assert.equal((await alice.api("POST", "/api/v1/files/delete", { path: name })).status, 204);
  }
  assert.equal((await alice.api("POST", "/api/v1/files/write", { path: "group-secret.md", content: "GROUP_SECRET_456" })).status, 200);

  // Group: workspace file list/raw endpoints, context file prompt, generated file blocks.
  const grp = await alice.api("POST", "/api/v1/groups", {
    title: "媒体群", mode: "sequential",
    members: [{ type: "agent", id: "echo" }, { type: "agent", id: "gen-media" }],
  });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;
  const gFiles = await alice.api("GET", `/api/v1/groups/${gid}/files`);
  assert.equal(gFiles.status, 200);
  assert.ok(!gFiles.data.files.some((f) => f.path === "group-secret.md"));
  assert.equal((await bob.api("GET", `/api/v1/groups/${gid}/files`)).status, 403);
  assert.equal((await bob.api("GET", `/api/v1/groups/${gid}/files/raw?path=group-secret.md`)).status, 403);
  const gRaw = await fetch(`${base}/api/v1/groups/${gid}/files/raw?path=group-secret.md`, { headers: { cookie: alice.cookie } });
  assert.equal(gRaw.status, 404);

  const gSend = await alice.api("POST", `/api/v1/groups/${gid}/messages`, { content: "@echo @gen-media 请参考文件并生成", contextFiles: ["group-secret.md"] });
  assert.equal(gSend.status, 201);
  const sharedRaw=await fetch(`${base}/api/v1/groups/${gid}/files/raw?path=group-secret.md`,{headers:{cookie:alice.cookie}});
  assert.equal(await sharedRaw.text(),"GROUP_SECRET_456");
  let gDetail = null;
  for (let i = 0; i < 100; i++) {
    await sleep(150);
    gDetail = (await alice.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!gDetail.running && gDetail.messages.filter((m) => m.senderType === "agent" && m.status === "done").length >= 2) break;
  }
  const agentMsgs = gDetail.messages.filter((m) => m.senderType === "agent");
  assert.ok(agentMsgs.length >= 2, JSON.stringify(gDetail.messages));
  const echoMsg = agentMsgs.find((m) => m.agentId === "echo");
  const echoText = echoMsg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  assert.ok(echoText.includes("GROUP_SECRET_456"), echoText);
  const triggerMsg = gDetail.messages.find((m) => m.senderType === "user");
  assert.ok(triggerMsg.content.some((b) => b.type === "file" && b.id === "ws:group-secret.md"));
  const lastAgent = agentMsgs.at(-1);
  assert.ok(lastAgent.content.some((b) => b.type === "file" && b.path === "page.html"), JSON.stringify(lastAgent.content));
  assert.ok(lastAgent.content.some((b) => b.type === "file" && b.path === "clip.mp4"));
  const gHtml = await fetch(`${base}/api/v1/groups/${gid}/files/raw?path=page.html`, { headers: { cookie: alice.cookie } });
  assert.equal(gHtml.status, 200);
  assert.equal(await gHtml.text(), "<h1>Hello</h1>");

  // Group mode can be switched immediately by the owner; non-member cannot.
  assert.equal((await bob.api("PATCH", `/api/v1/groups/${gid}`, { mode: "sequential" })).status, 403);
  const modePatch = await alice.api("PATCH", `/api/v1/groups/${gid}`, { mode: "parallel" });
  assert.equal(modePatch.status, 200);
  assert.equal(modePatch.data.group.group.mode, "parallel");

  // Fork a new group chat from the agent message (copies members + messages up to that message).
  const gFork = await alice.api("POST", `/api/v1/groups/${gid}/fork`, { messageId: lastAgent.id });
  assert.equal(gFork.status, 201);
  assert.match(gFork.data.group.group.title, /（分叉）$/);
  assert.equal(gFork.data.group.group.ownerUserId, aliceId);
  assert.equal(gFork.data.group.group.mode, "parallel");
  assert.ok(gFork.data.group.members.some((m) => m.type === "agent" && m.id === "echo"));
  assert.ok(gFork.data.group.members.some((m) => m.type === "agent" && m.id === "gen-media"));
  assert.equal(gFork.data.group.messages.length, gDetail.messages.length);
  assert.equal((await bob.api("GET", `/api/v1/groups/${gFork.data.group.group.id}`)).status, 403);

  // Group attachment uploads live in the owner workspace and are readable by group members.
  const att = await alice.api("POST", `/api/v1/groups/${gid}/attachments`, { name: "upload.html", mime: "text/html", dataBase64: Buffer.from("<b>uploaded</b>").toString("base64") });
  assert.equal(att.status, 201);
  const attRaw = await fetch(`${base}/api/v1/groups/${gid}/files/raw?path=${encodeURIComponent(att.data.attachment.path)}`, { headers: { cookie: alice.cookie } });
  assert.equal(attRaw.status, 200);
  assert.equal(await attRaw.text(), "<b>uploaded</b>");
});
