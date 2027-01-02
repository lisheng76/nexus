import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {unpack} from '../plugins/skills/src/packages.ts';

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
async function waitUntil(fn, timeoutMs = 15000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) { lastError = e; }
    await sleep(200);
  }
  throw new Error(`${label} timeout${lastError ? `: ${lastError}` : ""}`);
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

test("Federation: relay discovery, remote agents/files, P2P fallback, manual token, roles and remote friends", async (t) => {
  const relayPort = await freePort();
  const portA = await freePort();
  const portB = await freePort();
  const portC = await freePort();
  const relayUrl = `http://127.0.0.1:${relayPort}/`;
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;
  const baseC = `http://127.0.0.1:${portC}`;
  const dirs = [];
  const children = [];
  t.after(async () => {
    for (const child of children) { try { child.kill(); } catch { /* ignore */ } }
    await sleep(300);
    for (const dir of dirs) { try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  const relay = spawn(process.execPath, ["--import", "tsx", "apps/relay/src/main.ts"], {
    cwd: repoRoot,
    env: { ...process.env, RELAY_PORT: String(relayPort), RELAY_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(relay);
  await waitFor(`http://127.0.0.1:${relayPort}/health`);

  // Mock global LLM provider used by a remote device's agent.
  const llmCalls = [];
  const mockLlm = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const auth = String(req.headers.authorization || "");
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        llmCalls.push({ auth, model: parsed.model });
        if (auth !== "Bearer sk-fed-global") { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "bad key" })); return; }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `MOCK_FED:${parsed.model}` } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => mockLlm.listen(0, "127.0.0.1", r));
  const mockBase = `http://127.0.0.1:${mockLlm.address().port}/v1`;
  t.after(() => { try { mockLlm.close(); } catch { /* ignore */ } });

  async function startNexus(port, relayEndpoint, discoveryPort, password = "admin12345") {
    const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase20-"));
    dirs.push(dataDir);
    const child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXUS_PORT: String(port), NEXUS_HOST: "127.0.0.1", NEXUS_DATA_DIR: dataDir,
        NEXUS_ADMIN_USER: "admin", NEXUS_ADMIN_PASSWORD: password, NEXUS_RESTART_DISABLED: "1",
        NEXUS_RELAY_URL: relayEndpoint, NEXUS_PUBLIC_URL: `http://127.0.0.1:${port}`,
        NEXUS_DISCOVERY_PORT: String(discoveryPort),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    await waitFor(`http://127.0.0.1:${port}/api/v1/health`);
    return { child, dataDir };
  }

  await startNexus(portA, relayUrl, 41101);
  await startNexus(portB, relayUrl, 41102);
  const a = makeClient(baseA), b = makeClient(baseB);
  assert.equal((await a.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  assert.equal((await b.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);

  const infoA = (await a.api("GET", "/api/v1/federation/info")).data.device;
  const infoB = (await b.api("GET", "/api/v1/federation/info")).data.device;
  assert.ok(infoA.id && infoB.id && infoA.id !== infoB.id);
  assert.ok(infoA.token.startsWith("nxdev_"));
  assert.ok(infoA.invite.startsWith("nexus-device:"));

  // Relay discovery + automatic proxy sync.
  await waitUntil(async () => {
    const list = (await a.api("GET", "/api/v1/federation/devices")).data.devices || [];
    return list.some((d) => d.id === infoB.id && d.online);
  }, 15000, "relay discovery");
  const proxyEcho = `federation:${infoB.id}:echo`;
  await waitUntil(async () => {
    const agents = (await a.api("GET", "/api/v1/agents")).data.agents || [];
    return agents.some((x) => x.id === proxyEcho && x.deviceId === infoB.id);
  }, 15000, "proxy agent sync");

  // Remote management (create / patch / delete) through superadmin.
  const previewDir = await mkdtemp(join(tmpdir(), "nexus-web-preview-"));
  dirs.push(previewDir);
  const entryPath = join(previewDir, "demo page.html");
  await writeFile(entryPath, '<script src="game.js"></script>');
  await writeFile(join(previewDir, "game.js"), "window.ready = true;");
  for (const endpoint of ["/api/v1/fs/preview", `/api/v1/federation/devices/${infoB.id}/fs/preview`]) {
    const preview = await a.api("POST", endpoint, { path: entryPath });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    const page = await fetch(baseA + preview.data.url);
    assert.equal(page.status, 200, endpoint);
    assert.match(await page.text(), /game\.js/);
    const script = await fetch(`${baseA}${preview.data.session}/game.js`);
    assert.equal(await script.text(), "window.ready = true;");
    assert.equal((await a.api("DELETE", preview.data.session)).status, 200);
  }

  const paste = (action, from, to) => a.api("POST", "/api/v1/federation/files/paste", { action, from, to });
  const local = path => ({ scope: "local", path });
  const remote = path => ({ scope: "remote", deviceId: infoB.id, path });
  const src = join(previewDir, "测试 1"), dest = join(previewDir, "remote");
  await mkdir(join(src, "empty"), {recursive: true});
  await mkdir(dest);
  const bytes = Buffer.alloc(600000, 237);
  await writeFile(join(src, "binary.bin"), bytes);
  await writeFile(join(src, "zero.txt"), "");
  const copied = await paste("copy", local(src), remote(dest));
  assert.equal(copied.status, 200, JSON.stringify(copied.data));
  const received = join(dest, "测试 1");
  for (const url of ["/api/v1/fs/search", `/api/v1/federation/devices/${infoB.id}/fs/search`]) {
    const found = await a.api("POST", url, { path: previewDir, query: "BINARY.BIN" });
    assert.equal(found.status, 200, JSON.stringify(found.data));
    assert.deepEqual(found.data.entries.map(e => e.path).sort(), [join(src, "binary.bin"), join(received, "binary.bin")].sort());
  }
  assert.deepEqual(await readFile(join(received, "binary.bin")), bytes);
  assert.deepEqual(await readdir(join(received, "empty")), []);
  const moved = await paste("cut", remote(received), local(previewDir));
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.equal(moved.data.name, "测试 1 (1)");
  assert.deepEqual(await readdir(dest), []);
  assert.equal((await readFile(join(previewDir, moved.data.name, "zero.txt"))).length, 0);
  assert.deepEqual(await readFile(join(src, "binary.bin")), bytes);
  assert.equal((await paste("cut", local(src), local(join(src, "empty")))).status, 400);
  const missing = await paste("cut", local(src), remote(join(dest, "missing")));
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, "PATH_NOT_FOUND");
  const listing = await a.api("GET", `/api/v1/federation/devices/${infoB.id}/fs/list?path=${encodeURIComponent(dest)}`);
  assert.equal(listing.data.writable, true);
  const searchUrl = `/api/v1/federation/devices/${infoB.id}/fs/search`;
  await Promise.all(Array.from({length: 260}, (_, i) => writeFile(join(dest, `match-${i}.txt`), "")));
  const names = new Set();
  let cursor = null;
  do {
    const page = await a.api("POST", searchUrl, { path: dest, query: "MATCH-", cursor });
    assert.equal(page.status, 200);
    page.data.entries.forEach(e => names.add(e.name));
    cursor = page.data.cursor;
  } while (cursor);
  assert.equal(names.size, 260);
  assert.deepEqual(await readFile(join(src, "binary.bin")), bytes);

  // Remote device upload/download/archive and configurable transfer size limit.
  const uploadDir = join(previewDir, "remote-upload");
  await mkdir(uploadDir);
  const large = Buffer.alloc(33 * 1024 * 1024, 5);
  const upRaw = await fetch(`${baseA}/api/v1/federation/devices/${infoB.id}/fs/upload-raw?path=${encodeURIComponent(join(uploadDir, "big.bin"))}`, {
    method: "POST", headers: { "content-type": "application/octet-stream", cookie: a.cookie }, body: large,
  });
  assert.equal(upRaw.status, 200, await upRaw.text());
  assert.equal((await stat(join(uploadDir, "big.bin"))).size, large.length);
  const dlRaw = await fetch(`${baseA}/api/v1/federation/devices/${infoB.id}/fs/download?path=${encodeURIComponent(join(uploadDir, "big.bin"))}`, { headers: { cookie: a.cookie } });
  assert.equal(dlRaw.status, 200);
  assert.deepEqual(Buffer.from(await dlRaw.arrayBuffer()), large);
  const zipDir = join(previewDir, "remote-zip");
  await mkdir(join(zipDir, "sub"), { recursive: true });
  await writeFile(join(zipDir, "a.txt"), "AAA");
  await writeFile(join(zipDir, "sub", "b.txt"), "BBB");
  const zipRes = await fetch(`${baseA}/api/v1/federation/devices/${infoB.id}/fs/download?path=${encodeURIComponent(zipDir)}`, { headers: { cookie: a.cookie } });
  assert.equal(zipRes.status, 200);
  const zipFiles = unpack(Buffer.from(await zipRes.arrayBuffer()));
  assert.equal(zipFiles.get("remote-zip/a.txt").toString(), "AAA");
  assert.equal(zipFiles.get("remote-zip/sub/b.txt").toString(), "BBB");
  const shareRes = await a.api("POST", `/api/v1/federation/devices/${infoB.id}/fs/share`, { path: join(zipDir, "a.txt") });
  assert.equal(shareRes.status, 200, JSON.stringify(shareRes.data));
  const sharedFile = await fetch(baseA + shareRes.data.shareUrl);
  assert.equal(sharedFile.status, 200);
  assert.equal(await sharedFile.text(), "AAA");
  const originalPrefs = (await a.api("GET", "/api/v1/settings")).data.preferences;
  assert.equal(originalPrefs.remoteTransferMaxBytes, 1024 * 1024 * 1024);
  assert.equal((await a.api("PUT", "/api/v1/settings/preferences", { remoteTransferMaxBytes: 1024 * 1024 })).status, 200);
  const tooBig = Buffer.alloc(2 * 1024 * 1024, 9);
  const limitedUp = await fetch(`${baseA}/api/v1/federation/devices/${infoB.id}/fs/upload-raw?path=${encodeURIComponent(join(uploadDir, "too-big.bin"))}`, {
    method: "POST", headers: { "content-type": "application/octet-stream", cookie: a.cookie }, body: tooBig,
  });
  assert.equal(limitedUp.status, 413);
  const limitedDl = await fetch(`${baseA}/api/v1/federation/devices/${infoB.id}/fs/download?path=${encodeURIComponent(join(uploadDir, "big.bin"))}`, { headers: { cookie: a.cookie } });
  assert.equal(limitedDl.status, 413);
  const limitFile = join(previewDir, "limit-2mb.bin");
  await writeFile(limitFile, tooBig);
  const limitedPaste = await a.api("POST", "/api/v1/federation/files/paste", { action: "copy", from: { scope: "local", path: limitFile }, to: { scope: "remote", deviceId: infoB.id, path: uploadDir } });
  assert.equal(limitedPaste.status, 413);
  assert.equal((await a.api("PUT", "/api/v1/settings/preferences", { remoteTransferMaxBytes: 1024 * 1024 * 1024 })).status, 200);

  // System MCP servers are shared across devices; admin/user MCP servers stay local/private.
  const fakeMcp = join(previewDir, "mcp-echo.mjs");
  await writeFile(fakeMcp, `let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "echo" } } }));
    else if (msg.method === "tools/list") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_tool", description: "Echo", inputSchema: { type: "object", properties: {} } }] } }));
    else if (msg.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECHO_OK" }] } }));
  }
});
`, "utf8");
  const systemMcp = await a.api("POST", "/api/v1/mcp/servers", { name: "SystemEcho", transport: "stdio", command: process.execPath, args: [fakeMcp], scope: "system" });
  assert.equal(systemMcp.status, 201, JSON.stringify(systemMcp.data));
  const systemMcpId = systemMcp.data.server.id;
  const systemTest = await a.api("POST", `/api/v1/mcp/servers/${systemMcpId}/test`, {});
  assert.equal(systemTest.status, 200, JSON.stringify(systemTest.data));
  assert.equal(systemTest.data.ok, true, JSON.stringify(systemTest.data));
  const adminMcp = await a.api("POST", "/api/v1/mcp/servers", { name: "AdminEcho", transport: "stdio", command: process.execPath, args: [fakeMcp], scope: "admin" });
  assert.equal(adminMcp.status, 201, JSON.stringify(adminMcp.data));
  const adminMcpId = adminMcp.data.server.id;
  const userMcp = await a.api("POST", "/api/v1/mcp/servers", { name: "UserEcho", transport: "stdio", command: process.execPath, args: [fakeMcp], scope: "user" });
  assert.equal(userMcp.status, 201, JSON.stringify(userMcp.data));
  const userMcpId = userMcp.data.server.id;
  const peerList = await fetch(`${baseA}/api/v1/peer/mcp/servers`, { headers: { "x-nexus-device-token": infoA.token, "x-nexus-device-id": infoB.id } });
  const peerListText = await peerList.text();
  assert.equal(peerList.status, 200, peerListText);
  assert.ok((JSON.parse(peerListText).servers || []).some((s) => s.id === systemMcpId), peerListText);
  assert.equal((await b.api("POST", `/api/v1/federation/devices/${infoA.id}/refresh`, {})).status, 200);
  const getBServers = async () => (await b.api("GET", "/api/v1/mcp/servers")).data.servers || [];
  const mirrored = await waitUntil(async () => (await getBServers()).find((s) => s.id === systemMcpId), 10000, "system MCP sync");
  const bServers = await getBServers();
  assert.equal(mirrored.remote, true);
  assert.equal(mirrored.federationDeviceId, infoA.id);
  assert.equal(mirrored.federationDeviceName, infoA.name);
  assert.equal(mirrored.canManage, false);
  assert.equal(mirrored.canManageGrants, false);
  assert.equal(mirrored.canUse, true);
  assert.ok((mirrored.tools || []).some((t) => t.name === "echo_tool"));
  assert.ok(!bServers.some((s) => s.id === adminMcpId || s.id === userMcpId), "admin/user MCP must not sync");
  const bUserRes = await b.api("POST", "/api/v1/users", { username: "mcpuser", password: "mcpuser123", displayName: "MCP User" });
  assert.equal(bUserRes.status, 201, JSON.stringify(bUserRes.data));
  const bUser = makeClient(baseB);
  assert.equal((await bUser.api("POST", "/api/v1/auth/login", { username: "mcpuser", password: "mcpuser123" })).status, 200);
  assert.ok((await bUser.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === systemMcpId && s.canUse && s.remote));
  const mirrorOff = await bUser.api("PUT", `/api/v1/mcp/servers/${systemMcpId}/use`, { enabled: false });
  assert.equal(mirrorOff.status, 200, JSON.stringify(mirrorOff.data));
  assert.equal(mirrorOff.data.server.canUse, false);
  const mirrorListed = (await bUser.api("GET", "/api/v1/mcp/servers")).data.servers.find((s) => s.id === systemMcpId);
  assert.ok(mirrorListed, "disabled shared MCP should stay visible on the local device");
  assert.equal(mirrorListed.userEnabled, false);
  assert.equal(mirrorListed.canUse, false);
  const mirrorOn = await bUser.api("PUT", `/api/v1/mcp/servers/${systemMcpId}/use`, { enabled: true });
  assert.equal(mirrorOn.status, 200);
  assert.equal(mirrorOn.data.server.canUse, true);
  const bLocalAdmin = await b.api("POST", "/api/v1/mcp/servers", { name: "LocalAdminEcho", transport: "http", url: "https://example.invalid/mcp", scope: "admin" });
  assert.equal(bLocalAdmin.status, 201, JSON.stringify(bLocalAdmin.data));
  const bLocalAdminId = bLocalAdmin.data.server.id;
  assert.ok((await bUser.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === bLocalAdminId && s.canUse && !s.canManage));
  assert.equal((await a.api("POST", `/api/v1/federation/devices/${infoB.id}/refresh`, {})).status, 200);
  assert.ok(!(await a.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === bLocalAdminId), "admin MCP must stay on its own device");
  const peerCall = await fetch(`${baseA}/api/v1/peer/mcp/call`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-nexus-device-token": infoA.token, "x-nexus-device-id": infoB.id },
    body: JSON.stringify({ id: systemMcpId, tool: "echo_tool", args: {} }),
  });
  const peerCallText = await peerCall.text();
  assert.equal(peerCall.status, 200, peerCallText);
  assert.match(JSON.parse(peerCallText).text, /ECHO_OK/);
  const peerDenied = await fetch(`${baseA}/api/v1/peer/mcp/call`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-nexus-device-token": infoA.token, "x-nexus-device-id": infoB.id },
    body: JSON.stringify({ id: adminMcpId, tool: "echo_tool", args: {} }),
  });
  assert.equal(peerDenied.status, 404);
  assert.equal((await a.api("DELETE", `/api/v1/mcp/servers/${systemMcpId}`)).status, 204);
  await waitUntil(async () => !(await getBServers()).some((s) => s.id === systemMcpId), 10000, "system MCP removal sync");

  const remoteCreate = await a.api("POST", `/api/v1/federation/devices/${infoB.id}/agents`, {
    name: "Remote Writer", description: "writes a file", kind: "local", scope: "system", enabled: true,
    config: { adapter: "echo" },
  });
  assert.equal(remoteCreate.status, 201, JSON.stringify(remoteCreate.data));
  const remoteWriterId = remoteCreate.data.agent.id;
  assert.equal((await b.api("GET", "/api/v1/admin/agents")).data.agents.some((x) => x.id === remoteWriterId), true);
  const remotePatch = await a.api("PATCH", `/api/v1/federation/devices/${infoB.id}/agents/${remoteWriterId}`, { name: "Remote Writer 2", enabled: false });
  assert.equal(remotePatch.status, 200);
  assert.equal(remotePatch.data.agent.enabled, false);
  const remoteDelete = await a.api("DELETE", `/api/v1/federation/devices/${infoB.id}/agents/${remoteWriterId}`);
  assert.equal(remoteDelete.status, 204);
  assert.equal((await b.api("GET", "/api/v1/admin/agents")).data.agents.some((x) => x.id === remoteWriterId), false);

  // Create a local writer agent on B via federation, run from A and verify generated file syncs back.
  const marker = "REMOTE_GENERATED_FILE_OK";
  const writerScript = join(dirs[1] || dirs[0], "writer-agent.mjs");
  // The B gateway workspace is also reachable; create the script in the B data dir so B's Node can run it.
  const bDataDir = dirs[1];
  const scriptPath = join(bDataDir, "writer-agent.mjs");
  await writeFile(scriptPath, `import { writeFileSync } from "node:fs"; writeFileSync("remote-generated.txt", ${JSON.stringify(marker)}); console.log("WROTE_REMOTE_AGENT");\n`, "utf8");
  const writerCreate = await a.api("POST", `/api/v1/federation/devices/${infoB.id}/agents`, {
    id: "remote-file-writer", name: "Remote File Writer", description: "", kind: "local", scope: "system", enabled: true,
    config: { adapter: "generic", command: process.execPath, args: [scriptPath], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(writerCreate.status, 201, JSON.stringify(writerCreate.data));
  const writerProxyId = `federation:${infoB.id}:remote-file-writer`;
  await waitUntil(async () => (await a.api("GET", "/api/v1/agents")).data.agents.some((x) => x.id === writerProxyId), 10000, "writer proxy sync");

  // Local workspace context file should also reach remote agent through sync.
  assert.equal((await a.api("POST", "/api/v1/files/write", { path: "local-context.txt", content: "LOCAL_CONTEXT_SYNC_OK" })).status, 200);
  const chat = await a.api("POST", "/api/v1/chat/sessions", { agentId: proxyEcho, title: "远程测试" });
  assert.equal(chat.status, 201, JSON.stringify(chat.data));
  const sid = chat.data.session.id;
  assert.equal((await a.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "hello remote", contextFiles: ["local-context.txt"] })).status, 201);
  let detail;
  for (let i = 0; i < 80; i++) {
    detail = (await a.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
    const assistant = detail.messages.find((m) => m.role === "assistant");
    if (assistant && assistant.status === "done") break;
    await sleep(150);
  }
  const assistantText = (detail.messages.find((m) => m.role === "assistant")?.content || []).map((x) => x.text || "").join("\n");
  assert.ok(assistantText.includes("Echo: hello remote"), assistantText);
  assert.ok(assistantText.includes("LOCAL_CONTEXT_SYNC_OK"), `remote agent should receive synced workspace context: ${assistantText}`);

  // Run the file-writing remote agent and verify generated file arrives in A workspace.
  const writerSession = await a.api("POST", "/api/v1/chat/sessions", { agentId: writerProxyId, title: "远程生成文件" });
  assert.equal(writerSession.status, 201);
  const wsid = writerSession.data.session.id;
  assert.equal((await a.api("POST", `/api/v1/chat/sessions/${wsid}/messages`, { content: "write file" })).status, 201);
  for (let i = 0; i < 100; i++) {
    const d = (await a.api("GET", `/api/v1/chat/sessions/${wsid}`)).data;
    const assistant = d.messages.find((m) => m.role === "assistant");
    if (assistant && assistant.status === "done") break;
    await sleep(150);
  }
  await waitUntil(async () => {
    const files = (await a.api("GET", "/api/v1/files/all")).data.files || [];
    return files.some((f) => f.path === "remote-generated.txt");
  }, 10000, "generated file sync back");
  const generated = await a.api("GET", "/api/v1/files/read?path=remote-generated.txt");
  assert.equal(generated.status, 200);
  assert.equal(generated.data.content, marker);

  // Group chat with a remote agent also syncs generated files back to the group workspace.
  assert.equal((await a.api("POST", "/api/v1/files/delete", { path: "remote-generated.txt" })).status, 204);
  const grp = await a.api("POST", "/api/v1/groups", { title: "跨设备群聊", mode: "sequential", members: [{ type: "agent", id: writerProxyId }] });
  assert.equal(grp.status, 201, JSON.stringify(grp.data));
  const gid = grp.data.group.group.id;
  // Add a local echo agent as well so sequential batch has both local and remote members.
  assert.equal((await a.api("POST", `/api/v1/groups/${gid}/members`, { type: "agent", id: "echo" })).status, 201);
  assert.equal((await a.api("POST", `/api/v1/groups/${gid}/messages`, { content: "群聊远程文件同步" })).status, 201);
  for (let i = 0; i < 100; i++) {
    const d = (await a.api("GET", `/api/v1/groups/${gid}`)).data;
    if (!d.running && d.messages.filter((m) => m.senderType === "agent").length >= 2) break;
    await sleep(150);
  }
  await waitUntil(async () => {
    const files = (await a.api("GET", "/api/v1/files/all")).data.files || [];
    return files.some((f) => f.path === "remote-generated.txt");
  }, 10000, "group generated file sync");
  const groupGenerated = await a.api("GET", "/api/v1/files/read?path=remote-generated.txt");
  assert.equal(groupGenerated.data.content, marker);

  // Global LLM provider on A becomes available to agents on B and is actually used by a remote run.
  const providerRes = await a.api("POST", "/api/v1/providers", {
    name: "Fed Global", baseUrl: mockBase, apiKey: "sk-fed-global", models: ["fed-model"], defaultModel: "fed-model", scope: "system",
  });
  assert.equal(providerRes.status, 201, JSON.stringify(providerRes.data));
  const providerId = providerRes.data.provider.id;
  await waitUntil(async () => {
    const p = (await b.api("GET", "/api/v1/providers")).data.providers.find((x) => x.id === providerId);
    return p && p.scope === "system" && p.apiKeySet && p.deviceName;
  }, 15000, "global provider sync to B");
  const llmProxy = `federation:${infoB.id}:li`;
  await waitUntil(async () => (await a.api("GET", "/api/v1/agents")).data.agents.some((x) => x.id === llmProxy), 10000, "llm proxy sync");
  const llmCfg = await a.api("PATCH", `/api/v1/federation/devices/${infoB.id}/agents/li`, {
    config: { adapter: "openai", llmProviderId: providerId, llmModel: "fed-model" },
  });
  assert.equal(llmCfg.status, 200, JSON.stringify(llmCfg.data));
  const llmChat = await a.api("POST", "/api/v1/chat/sessions", { agentId: llmProxy, title: "跨设备全局供应商" });
  const llmSid = llmChat.data.session.id;
  assert.equal((await a.api("POST", `/api/v1/chat/sessions/${llmSid}/messages`, { content: "use global provider" })).status, 201);
  let llmDetail;
  for (let i = 0; i < 100; i++) {
    llmDetail = (await a.api("GET", `/api/v1/chat/sessions/${llmSid}`)).data;
    const assistant = llmDetail.messages.find((m) => m.role === "assistant" && m.status === "done");
    if (assistant) break;
    await sleep(150);
  }
  const llmText = (llmDetail.messages.find((m) => m.role === "assistant" && m.status === "done")?.content || []).map((x) => x.text || "").join("");
  assert.ok(llmText.includes("MOCK_FED:fed-model"), llmText);
  assert.ok(llmCalls.some((c) => c.auth === "Bearer sk-fed-global" && c.model === "fed-model"));
  // Provider updates/removal propagate to the remote device.
  assert.equal((await a.api("PATCH", `/api/v1/providers/${providerId}`, { enabled: false })).status, 200);
  await waitUntil(async () => {
    const p = (await b.api("GET", "/api/v1/providers")).data.providers.find((x) => x.id === providerId);
    return p && p.enabled === false;
  }, 15000, "provider disable sync");
  assert.equal((await a.api("DELETE", `/api/v1/providers/${providerId}`)).status, 204);
  await waitUntil(async () => !((await b.api("GET", "/api/v1/providers")).data.providers.some((x) => x.id === providerId)), 15000, "provider delete sync");

  // Relay offline: direct P2P HTTP to cached peer address still works.
  relay.kill();
  await sleep(1500);
  const directList = await a.api("GET", `/api/v1/federation/devices/${infoB.id}/agents`);
  assert.equal(directList.status, 200, JSON.stringify(directList.data));
  assert.ok(directList.data.agents.some((x) => x.id === "echo"));

  // Manual token connection to B from C (relay unreachable) works directly.
  await startNexus(portC, "http://127.0.0.1:1/", 41103);
  const c = makeClient(baseC);
  assert.equal((await c.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const manualAdd = await c.api("POST", "/api/v1/federation/devices", { url: baseB, token: infoB.token });
  assert.equal(manualAdd.status, 201, JSON.stringify(manualAdd.data));
  assert.equal(manualAdd.data.device.id, infoB.id);
  await waitUntil(async () => (await c.api("GET", "/api/v1/agents")).data.agents.some((x) => x.id === proxyEcho), 12000, "manual device proxy sync");
  const cInfo = (await c.api("GET", "/api/v1/federation/info")).data.device;
  assert.ok(cInfo.id);
  // Direct run over manual token connection.
  const manualSession = await c.api("POST", "/api/v1/chat/sessions", { agentId: proxyEcho });
  assert.equal(manualSession.status, 201);
  const msid = manualSession.data.session.id;
  assert.equal((await c.api("POST", `/api/v1/chat/sessions/${msid}/messages`, { content: "manual direct" })).status, 201);
  let manualDetail;
  for (let i = 0; i < 80; i++) {
    manualDetail = (await c.api("GET", `/api/v1/chat/sessions/${msid}`)).data;
    const assistant = manualDetail.messages.find((m) => m.role === "assistant");
    if (assistant && assistant.status === "done") break;
    await sleep(150);
  }
  assert.ok((manualDetail.messages.find((m) => m.role === "assistant")?.content || []).map((x) => x.text || "").join("").includes("Echo: manual direct"));

  // Three-level roles and grants.
  const adminCreate = await a.api("POST", "/api/v1/users", { username: "adminuser", password: "adminuser123", displayName: "Admin User", role: "admin" });
  assert.equal(adminCreate.status, 201);
  const adminId = adminCreate.data.user.id;
  assert.equal(adminCreate.data.user.role, "admin");
  const normalCreate = await a.api("POST", "/api/v1/users", { username: "normaluser", password: "normaluser123", displayName: "Normal User", role: "user" });
  const normalId = normalCreate.data.user.id;
  const adminClient = makeClient(baseA), normalClient = makeClient(baseA);
  assert.equal((await adminClient.api("POST", "/api/v1/auth/login", { username: "adminuser", password: "adminuser123" })).status, 200);
  assert.equal((await normalClient.api("POST", "/api/v1/auth/login", { username: "normaluser", password: "normaluser123" })).status, 200);
  // Admin manages local agents but not remote agents/devices.
  const adminLocal = await adminClient.api("POST", "/api/v1/agents/manage", { name: "Admin Local", description: "", kind: "local", config: { adapter: "echo" } });
  assert.equal(adminLocal.status, 201, JSON.stringify(adminLocal.data));
  const adminLocalId = adminLocal.data.agent.id;
  assert.equal((await adminClient.api("PATCH", `/api/v1/agents/manage/${proxyEcho}`, { name: "hack" })).status, 403);
  assert.equal((await adminClient.api("GET", "/api/v1/federation/info")).status, 403);
  assert.equal((await adminClient.api("GET", `/api/v1/federation/devices/${infoB.id}/agents`)).status, 403);
  // Admin can grant local agent to normal user, but not remote proxy until superadmin grants it.
  assert.equal((await adminClient.api("PUT", `/api/v1/users/${normalId}/agents`, { agentIds: [adminLocalId] })).status, 200);
  assert.equal((await adminClient.api("PUT", `/api/v1/users/${normalId}/agents`, { agentIds: [proxyEcho] })).status, 403);
  // Superadmin can directly assign remote (federation proxy) agents to normal users.
  assert.equal((await a.api("PUT", `/api/v1/users/${normalId}/agents`, { agentIds: [proxyEcho] })).status, 200);
  assert.ok((await normalClient.api("GET", "/api/v1/agents")).data.agents.some((x) => x.id === proxyEcho));
  assert.equal((await a.api("PUT", `/api/v1/users/${adminId}/agents`, { agentIds: [proxyEcho] })).status, 200);
  assert.equal((await adminClient.api("PUT", `/api/v1/users/${normalId}/agents`, { agentIds: [adminLocalId, proxyEcho] })).status, 200);
  const normalAgents = (await normalClient.api("GET", "/api/v1/agents")).data.agents.map((x) => x.id);
  assert.ok(normalAgents.includes(proxyEcho));
  const normalSession = await normalClient.api("POST", "/api/v1/chat/sessions", { agentId: proxyEcho });
  assert.equal(normalSession.status, 201);
  assert.equal((await normalClient.api("POST", `/api/v1/chat/sessions/${normalSession.data.session.id}/messages`, { content: "normal user remote" })).status, 201);

  // Cross-device friends: search, request, accept, invite, bind remote friend agent.
  const bAdminId = (await b.api("GET", "/api/v1/auth/me")).data.user.id;
  const searchRemote = await a.api("GET", `/api/v1/friends/remote/search?deviceId=${encodeURIComponent(infoB.id)}&q=admin`);
  assert.equal(searchRemote.status, 200, JSON.stringify(searchRemote.data));
  assert.ok(searchRemote.data.users.some((u) => u.id === bAdminId));
  const friendReq = await a.api("POST", "/api/v1/friends/remote/requests", { deviceId: infoB.id, userId: bAdminId, username: "admin", displayName: "Administrator" });
  assert.equal(friendReq.status, 201, JSON.stringify(friendReq.data));
  await waitUntil(async () => (await b.api("GET", "/api/v1/friends")).data.incoming.some((r) => r.remote && r.id === friendReq.data.request.id), 10000, "remote friend request delivery");
  const accept = await b.api("POST", `/api/v1/friends/remote/requests/${friendReq.data.request.id}/respond`, { accept: true });
  assert.equal(accept.status, 200, JSON.stringify(accept.data));
  await waitUntil(async () => (await a.api("GET", "/api/v1/friends")).data.friends.some((u) => u.remote && u.deviceId === infoB.id && u.userId === bAdminId), 10000, "remote friend accept sync");
  assert.ok((await b.api("GET", "/api/v1/friends")).data.friends.some((u) => u.remote && u.deviceId === infoA.id));
  const remoteFriendId = `remote:${infoB.id}:${bAdminId}`;
  const remoteFriendAgents = await a.api("GET", `/api/v1/friends/${encodeURIComponent(remoteFriendId)}/agents`);
  assert.equal(remoteFriendAgents.status, 200, JSON.stringify(remoteFriendAgents.data));
  assert.ok(remoteFriendAgents.data.agents.some((x) => x.id === "echo"));
  const friendRemoteAgent = await a.api("POST", "/api/v1/agents/manage", {
    name: "Friend Echo", description: "", kind: "remote", config: { remoteDeviceId: infoB.id, remoteUserId: bAdminId, remoteAgentId: "echo" },
  });
  assert.equal(friendRemoteAgent.status, 201, JSON.stringify(friendRemoteAgent.data));
  const friendProxy = friendRemoteAgent.data.agent;
  await waitUntil(async () => (await a.api("GET", "/api/v1/agents/manage")).data.agents.some((x) => x.id === friendProxy.id), 5000, "friend remote agent visible");
  // Admin login can also see and assign a manually added remote (friend) agent to normal users.
  assert.ok((await adminClient.api("GET", "/api/v1/agents/manage")).data.agents.some((x) => x.id === friendProxy.id));
  assert.equal((await adminClient.api("PUT", `/api/v1/users/${normalId}/agents`, { agentIds: [adminLocalId, friendProxy.id] })).status, 200);
  assert.ok((await normalClient.api("GET", "/api/v1/agents")).data.agents.some((x) => x.id === friendProxy.id));
  // Cross-device invite accepted by a third user (normaluser on A) adds B admin as friend there too.
  const invite = await b.api("POST", "/api/v1/friends/remote/invites", {});
  assert.equal(invite.status, 201);
  assert.ok(invite.data.invite.invite.startsWith("nexus-friend:"));
  const inviteAccept = await normalClient.api("POST", "/api/v1/friends/remote/invites/accept", { invite: invite.data.invite.invite });
  assert.equal(inviteAccept.status, 200, JSON.stringify(inviteAccept.data));
  assert.ok((await normalClient.api("GET", "/api/v1/friends")).data.friends.some((u) => u.remote && u.deviceId === infoB.id && u.userId === bAdminId));

  // Cross-device user management: superadmin on A lists and manages users on connected device B.
  const fedUsers = await a.api("GET", "/api/v1/federation/users");
  assert.equal(fedUsers.status, 200, JSON.stringify(fedUsers.data));
  assert.ok(fedUsers.data.devices.some((d) => d.id === infoA.id && d.local));
  assert.ok(fedUsers.data.devices.some((d) => d.id === infoB.id && d.name === infoB.name && !d.local));
  assert.ok(fedUsers.data.users.some((u) => u.username === "admin" && !u.remote && u.deviceName === infoA.name));
  assert.ok(fedUsers.data.users.some((u) => u.id === bAdminId && u.remote && u.deviceId === infoB.id && u.deviceName === infoB.name));
  assert.equal((await adminClient.api("GET", "/api/v1/federation/users")).status, 403);
  const remoteUserCreate = await a.api("POST", `/api/v1/federation/devices/${infoB.id}/users`, {
    username: "remoteuser", password: "remoteuser123", displayName: "Remote User", role: "user",
  });
  assert.equal(remoteUserCreate.status, 201, JSON.stringify(remoteUserCreate.data));
  const remoteUserId = remoteUserCreate.data.user.id;
  assert.equal((await makeClient(baseB).api("POST", "/api/v1/auth/login", { username: "remoteuser", password: "remoteuser123" })).status, 200);
  const remoteUserPatch = await a.api("PATCH", `/api/v1/federation/devices/${infoB.id}/users/${remoteUserId}`, { displayName: "Remote User 2", status: "disabled" });
  assert.equal(remoteUserPatch.status, 200, JSON.stringify(remoteUserPatch.data));
  assert.equal(remoteUserPatch.data.user.displayName, "Remote User 2");
  assert.equal(remoteUserPatch.data.user.status, "disabled");
  assert.equal((await makeClient(baseB).api("POST", "/api/v1/auth/login", { username: "remoteuser", password: "remoteuser123" })).status, 403);
  assert.equal((await a.api("PATCH", `/api/v1/federation/devices/${infoB.id}/users/${remoteUserId}`, { status: "active" })).status, 200);
  const remoteUserAgents = await a.api("GET", `/api/v1/federation/devices/${infoB.id}/user-agents`);
  assert.equal(remoteUserAgents.status, 200, JSON.stringify(remoteUserAgents.data));
  assert.ok(remoteUserAgents.data.agents.some((x) => x.id === "echo"));
  const remoteGrant = await a.api("PUT", `/api/v1/federation/devices/${infoB.id}/users/${remoteUserId}/agents`, { agentIds: ["echo"] });
  assert.equal(remoteGrant.status, 200, JSON.stringify(remoteGrant.data));
  assert.deepEqual(remoteGrant.data.agentIds, ["echo"]);
  const remoteUserClient = makeClient(baseB);
  assert.equal((await remoteUserClient.api("POST", "/api/v1/auth/login", { username: "remoteuser", password: "remoteuser123" })).status, 200);
  assert.ok((await remoteUserClient.api("GET", "/api/v1/agents")).data.agents.some((x) => x.id === "echo"));
  const fedUsers2 = await a.api("GET", "/api/v1/federation/users");
  assert.ok(fedUsers2.data.users.some((u) => u.id === remoteUserId && u.remote && u.deviceId === infoB.id && u.displayName === "Remote User 2" && (u.agentIds || []).includes("echo")));
  assert.equal((await a.api("DELETE", `/api/v1/federation/devices/${infoB.id}/users/${remoteUserId}`)).status, 204);
  assert.equal((await makeClient(baseB).api("POST", "/api/v1/auth/login", { username: "remoteuser", password: "remoteuser123" })).status, 401);

  // Auth-free peer endpoints must reject unauthenticated callers.
  assert.equal((await fetch(`${baseB}/api/v1/peer/agents`)).status, 401);
  assert.equal((await fetch(`${baseB}/api/v1/peer/info`)).status, 401);
  assert.equal((await fetch(`${baseB}/api/v1/peer/users`)).status, 401);
});
