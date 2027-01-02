import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {createZipBuffer} from '../plugins/files/src/index.ts';
import {publicIP,sourceURL} from '../plugins/skills/src/download.ts';
import {maxBytes,unpack} from '../plugins/skills/src/packages.ts';
import {BUILTIN_TOOLS,releaseSkillResources,loadMcpToolBindings,execMcpTool} from '../plugins/agents/src/agentic/builtin-tools.ts';
import {DatabaseSync} from 'node:sqlite';
import {readFile,readdir} from 'node:fs/promises';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('skill packages validate file paths, checksums and public sources',()=>{
  assert.equal(maxBytes,1024*1024*1024);
  for(const name of ['../outside','/root','C:/test','nested/../test','a/.env','a/COM1.txt']){
    assert.throws(()=>unpack(createZipBuffer([{name,data:Buffer.from('x')}])),/路径/);
  }
  const damaged=createZipBuffer([{name:'SKILL.md',data:Buffer.from('x')}]);damaged[38]^=1;
  assert.throws(()=>unpack(damaged));
  for(const ip of ['127.0.0.1','10.144.144.1','169.254.169.254','192.168.1.1','::1','100.64.1.2'])assert.equal(publicIP(ip),false);
  assert.equal(publicIP('1.1.1.1'),true);
  assert.throws(()=>sourceURL('file:///tmp/test'));
  const source=sourceURL('https://github.com/org/repo/tree/main/skills/hello');
  assert.equal(source.url.href,'https://codeload.github.com/org/repo/zip/main');assert.equal(source.subdir,'skills/hello');
});

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolvePort(p)); });
  });
}
async function waitFor(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { const res = await fetch(url); if (res.ok) return; last = new Error(`HTTP ${res.status}`); } catch (e) { last = e; }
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

test("Phase 28: three-tier permissions, skills/MCP/memory resources, plugin scopes and host filesystem access", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase28-"));
  const fsDir = await mkdtemp(join(tmpdir(), "nexus-phase28-fs-"));
  const mcpDir = await mkdtemp(join(tmpdir(), "nexus-phase28-mcp-"));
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
    try { await rm(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { await rm(fsDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { await rm(mcpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base);
  const manager = makeClient(base);
  const user = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);

  // Create admin-role and user-role accounts
  const mgr = await admin.api("POST", "/api/v1/users", { username: "mgr", password: "mgr123456", displayName: "Manager", role: "admin" });
  assert.equal(mgr.status, 201, JSON.stringify(mgr.data));
  const mgrId = mgr.data.user.id;
  const usr = await admin.api("POST", "/api/v1/users", { username: "usr", password: "usr123456", displayName: "User" });
  assert.equal(usr.status, 201, JSON.stringify(usr.data));
  const usrId = usr.data.user.id;
  assert.equal((await manager.api("POST", "/api/v1/auth/login", { username: "mgr", password: "mgr123456" })).status, 200);
  assert.equal((await user.api("POST", "/api/v1/auth/login", { username: "usr", password: "usr123456" })).status, 200);
  // Grant echo agent to user
  assert.equal((await admin.api("PUT", `/api/v1/users/${usrId}/agents`, { agentIds: ["echo"] })).status, 200);
  // Command permission is granted only by superadmin and does not change the role
  assert.equal((await manager.api("PATCH", `/api/v1/users/${usrId}`, { canRunCommands: true })).status, 403);
  assert.equal((await user.api("PATCH", `/api/v1/users/${usrId}`, { canRunCommands: true })).status, 403);
  const cmdOn = await admin.api("PATCH", `/api/v1/users/${usrId}`, { canRunCommands: true });
  assert.equal(cmdOn.status, 200, JSON.stringify(cmdOn.data));
  assert.equal(cmdOn.data.user.canRunCommands, true);
  assert.equal(cmdOn.data.user.role, "user");
  assert.equal((await admin.api("PATCH", `/api/v1/users/${usrId}`, { canRunCommands: "yes" })).status, 400);
  const listed = await admin.api("GET", "/api/v1/users");
  assert.equal(listed.data.users.find((u) => u.id === usrId).canRunCommands, true);
  const cmdOff = await admin.api("PATCH", `/api/v1/users/${usrId}`, { canRunCommands: false });
  assert.equal(cmdOff.data.user.canRunCommands, false);

  // ---- Skills scopes ----
  const sysSkill = await admin.api("POST", "/api/v1/skills", { name: "SystemSkill", description: "sys", content: "# sys", scope: "system" });
  assert.equal(sysSkill.status, 201, JSON.stringify(sysSkill.data));
  assert.equal((await manager.api("POST", "/api/v1/skills", { name: "BadSystem", scope: "system" })).status, 403);
  assert.equal((await manager.api("POST", "/api/v1/skills", { name: "BadUserScope", scope: "user" })).status, 201);
  const mgrSkill = await manager.api("POST", "/api/v1/skills", { name: "AdminSkill", description: "adm", content: "# adm", scope: "admin" });
  assert.equal(mgrSkill.status, 201, JSON.stringify(mgrSkill.data));
  const mgrSkillId = mgrSkill.data.skill.id;
  assert.equal((await user.api("POST", "/api/v1/skills", { name: "UserSkill", description: "mine", content: "# user", scope: "user" })).status, 201);
  assert.equal((await user.api("POST", "/api/v1/skills", { name: "Nope", scope: "admin" })).status, 403);
  let list = await user.api("GET", "/api/v1/skills");
  assert.equal(list.status, 200);
  assert.ok(list.data.skills.some((s) => s.name === "SystemSkill"));
  assert.ok(list.data.skills.some((s) => s.name === "AdminSkill"));
  assert.ok(list.data.skills.some((s) => s.name === "UserSkill"));
  const upload=(path,data)=>user.api('POST','/api/v1/files/upload',{path,dataBase64:Buffer.from(data).toString('base64')});
  const archive=createZipBuffer([{name:'demo/SKILL.md',data:Buffer.from('---\nname: mine-demo\ndescription: 用户私有技能\n---\nhello')},
    {name:'demo/scripts/run.py',data:Buffer.from('print(1)\n'.repeat(100))},{name:'demo/assets/图.bin',data:Buffer.from([0,1,255])}]);
  const zipped=await upload('my-skill.zip',archive);
  assert.deepEqual(zipped.data.installed,['mine-demo'],JSON.stringify(zipped.data));
  assert.match((await upload('same.zip',archive)).data.skillWarning,/同名/);
  await upload('projects/second/scripts/demo.js','function demo(){}');
  assert.deepEqual((await upload('projects/second/SKILL.md','# folder-demo')).data.installed,['folder-demo']);
  const rawUpload=(path,data,extra={})=>fetch(base+'/api/v1/files/upload-raw?'+new URLSearchParams({path,skillPackage:'1',...extra}),{
    method:'POST',headers:{'content-type':'application/octet-stream',cookie:user.cookie},body:data});
  assert.equal((await rawUpload('skill-imports/denied/big.bin',Buffer.from('x'),{skillPackage:'0'})).status,400);
  assert.equal((await rawUpload('outside.bin',Buffer.from('x'))).status,400);
  const bigBytes=Buffer.alloc(33*1024*1024,7);
  const bigRaw=await rawUpload('skill-imports/big/assets/big.bin',bigBytes);
  assert.equal(bigRaw.status,201,await bigRaw.text());
  const bigSkill=await user.api('POST','/api/v1/files/upload',{path:'skill-imports/big/SKILL.md',
    dataBase64:Buffer.from('---\nname: big-demo\ndescription: 大文件技能\n---\nhello').toString('base64'),
    skillPackage:true,detectSkill:true,skillFiles:['SKILL.md','assets/big.bin']});
  assert.deepEqual(bigSkill.data.installed,['big-demo'],JSON.stringify(bigSkill.data));
  const bigImported=(await user.api('GET','/api/v1/skills?q=big-demo')).data.skills[0];
  const bigEndpoint='/api/v1/skills/'+bigImported.id+'/files';
  assert.equal((await user.api('GET',bigEndpoint)).data.files.find(f=>f.path==='assets/big.bin').size,bigBytes.length);
  const assetRaw=await fetch(base+bigEndpoint+'/raw?path='+encodeURIComponent('scripts/extra.txt'),{
    method:'POST',headers:{'content-type':'application/octet-stream',cookie:user.cookie},body:'extra'});
  assert.equal(assetRaw.status,200,await assetRaw.text());
  const assetDownload=await fetch(base+bigEndpoint+'/raw?path='+encodeURIComponent('scripts/extra.txt'),{headers:{cookie:user.cookie}});
  assert.equal(assetDownload.status,200);assert.equal(await assetDownload.text(),'extra');
  const imported=(await user.api('GET','/api/v1/skills?q=mine-demo')).data.skills[0];
  assert.equal(imported.ownerUserId,usrId);assert.equal(imported.scope,'user');assert.equal(imported.enabled,true);
  assert.equal((await manager.api('GET','/api/v1/skills?q=mine-demo')).data.skills.length,0);
  const endpoint='/api/v1/skills/'+imported.id+'/files';
  assert.equal((await manager.api('GET',endpoint)).status,404);
  assert.equal((await manager.api('PUT',endpoint,{path:'oops',dataBase64:''})).status,404);
  assert.equal((await user.api('GET',endpoint)).data.files.length,2);
  assert.equal((await user.api('GET',endpoint+'?path='+encodeURIComponent('assets/图.bin'))).data.dataBase64,'AAH/');
  assert.equal((await user.api('PUT',endpoint,{path:'../oops',dataBase64:''})).status,400);
  const write={path:'scripts/run.py',dataBase64:Buffer.from('print(2)').toString('base64')};
  assert.equal((await user.api('PUT',endpoint,write)).status,409);
  assert.equal((await user.api('PUT',endpoint,{...write,replace:true})).status,200);
  assert.equal((await user.api('PUT',endpoint,{...write,path:'references/note.txt'})).status,200);
  assert.equal((await user.api('DELETE',endpoint+'?path=references%2Fnote.txt')).status,200);
  assert.equal((await user.api('POST','/api/v1/skills/install',{url:'https://127.0.0.1/test.zip'})).status,400);
  assert.deepEqual((await user.api('POST',`/api/v1/skills/${sysSkill.data.skill.id}/copy`)).data.installed,['SystemSkill']);
  const sql=new DatabaseSync(join(dataDir,'nexus.db'));
  try{
    const db={dataDir,...Object.fromEntries(['get','all','run'].map(k=>[k,(q,...args)=>sql.prepare(q)[k](...args)]))};
    const ctx={db,userId:usrId,workspace:fsDir};
    const loader=BUILTIN_TOOLS.find(t=>t.name==='skill_load');
    const result=await loader.exec(ctx,{name:'mine-demo'});
    assert.match(result.text,/scripts\/run.py/);
    const dir=(await readdir(fsDir)).find(v=>v.startsWith('.nexus-skill-'));
    assert.equal(await readFile(join(fsDir,dir,'scripts/run.py'),'utf8'),'print(2)');
    await releaseSkillResources(ctx);assert.ok(!(await readdir(fsDir)).includes(dir));
    assert.equal((await loader.exec({...ctx,userId:mgrId},{name:'mine-demo'})).isError,true);
  }finally{sql.close();}
  // Admin denies AdminSkill to user via grant override
  assert.equal((await manager.api("PUT", `/api/v1/skills/${mgrSkillId}/grants`, { userId: usrId, granted: false })).status, 200);
  list = await user.api("GET", "/api/v1/skills");
  assert.ok(!list.data.skills.some((s) => s.id === mgrSkillId));
  assert.equal((await manager.api("PUT", `/api/v1/skills/${mgrSkillId}/grants`, { userId: usrId, granted: true })).status, 200);
  // Admin cannot manage system skill
  assert.equal((await manager.api("PATCH", `/api/v1/skills/${sysSkill.data.skill.id}`, { name: "Hack" })).status, 403);

  // ---- Memory ----
  assert.equal((await admin.api("POST", "/api/v1/memories", { title: "SystemMem", content: "SYS_MEM", scope: "system" })).status, 201);
  const admMem = await manager.api("POST", "/api/v1/memories", { title: "AdminMem", content: "ADM_MEM", scope: "admin" });
  assert.equal(admMem.status, 201);
  assert.equal((await user.api("POST", "/api/v1/memories", { title: "UserMem", content: "USR_MEM", scope: "user" })).status, 201);
  assert.equal((await user.api("POST", "/api/v1/memories", { title: "Bad", content: "x", scope: "system" })).status, 403);
  const memList = await user.api("GET", "/api/v1/memories");
  const catalog='/api/v1/skills?catalog=mine';
  const tool={title:'Blender 5.3 安装路径及 API 注意事项',tags:['blender','3d'],content:'local-only-path'};
  for(const m of [tool,tool,{...tool,title:'Other 安装路径',tags:['Other'],enabled:false},{...tool,title:'个人笔记',tags:['技能:示例工具']}]){
    assert.equal((await user.api('POST','/api/v1/memories',m)).status,201);
  }
  const personalCatalog=(await user.api('GET',catalog)).data;
  assert.deepEqual(personalCatalog.toolMemories.map(m=>m.name).sort(),['Blender','示例工具']);
  assert.ok(!JSON.stringify(personalCatalog).includes(tool.content));
  const ownAdmin=(await admin.api('GET',catalog)).data;
  assert.deepEqual(ownAdmin.toolMemories,[]);assert.ok(!ownAdmin.skills.some(s=>s.name==='UserSkill'));
  assert.equal((await user.api('POST','/api/v1/skills',{name:'blender',content:tool.content})).status,201);
  assert.deepEqual((await user.api('GET',catalog+'&q=Blender')).data.toolMemories,[]);
  assert.equal(memList.status, 200);
  assert.ok(memList.data.memories.some((m) => m.title === "SystemMem") && memList.data.memories.some((m) => m.title === "AdminMem") && memList.data.memories.some((m) => m.title === "UserMem"));

  // ---- MCP server with fake stdio server + secrets masked ----
  const fakeMcp = join(mcpDir, "fake-mcp.mjs");
  await writeFile(fakeMcp, `process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp" } } }));
    else if (msg.method === "tools/list") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_tool", description: "Echo test" }] } }));
    else if (msg.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECHO_OK" }] } }));
  }
});
`, "utf8");
  const mcpRes = await manager.api("POST", "/api/v1/mcp/servers", {
    name: "FakeMCP", transport: "stdio", command: process.execPath, args: [fakeMcp], env: { API_TOKEN: "super-secret-token" }, scope: "admin",
  });
  assert.equal(mcpRes.status, 201, JSON.stringify(mcpRes.data));
  const mcpId = mcpRes.data.server.id;
  assert.deepEqual(mcpRes.data.server.envKeys, ["API_TOKEN"]);
  assert.equal(mcpRes.data.server.envMasked.API_TOKEN, "***");
  assert.ok(!JSON.stringify(mcpRes.data).includes("super-secret-token"));
  assert.equal((await manager.api("POST", `/api/v1/mcp/servers/${mcpId}/test`, {})).status,403);
  const testRes = await admin.api("POST", `/api/v1/mcp/servers/${mcpId}/test`, {});
  assert.equal(testRes.status, 200, JSON.stringify(testRes.data));
  assert.equal(testRes.data.ok, true, JSON.stringify(testRes.data));
  assert.ok(testRes.data.tools.some((tool) => tool.name === "echo_tool"));
  const userMcp = await user.api("GET", "/api/v1/mcp/servers");
  assert.equal(userMcp.status, 200);
  assert.ok(userMcp.data.servers.some((s) => s.name === "FakeMCP" && s.canUse));
  // Admin-level MCP is shared with local users by default and can be hidden per user.
  assert.equal((await manager.api("PUT", `/api/v1/mcp/servers/${mcpId}/grants`, { userId: usrId, granted: false })).status, 200);
  assert.ok(!(await user.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === mcpId));
  assert.equal((await manager.api("PUT", `/api/v1/mcp/servers/${mcpId}/grants`, { userId: usrId, granted: true })).status, 200);
  assert.ok((await user.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === mcpId && s.canUse));
  const useOff = await user.api("PUT", `/api/v1/mcp/servers/${mcpId}/use`, { enabled: false });
  assert.equal(useOff.status, 200, JSON.stringify(useOff.data));
  assert.equal(useOff.data.server.canUse, false);
  const listedOff = (await user.api("GET", "/api/v1/mcp/servers")).data.servers.find((s) => s.id === mcpId);
  assert.ok(listedOff, "disabled MCP should stay visible for the current user");
  assert.equal(listedOff.userEnabled, false);
  assert.equal(listedOff.canUse, false);
  const useOn = await user.api("PUT", `/api/v1/mcp/servers/${mcpId}/use`, { enabled: true });
  assert.equal(useOn.status, 200);
  assert.equal(useOn.data.server.canUse, true);
  // User-level MCP is private to its owner and cannot be shared.
  const privateMcp = await user.api("POST", "/api/v1/mcp/servers", { name: "PrivateMCP", transport: "http", url: "https://example.invalid/mcp", scope: "user" });
  assert.equal(privateMcp.status, 201, JSON.stringify(privateMcp.data));
  const privateId = privateMcp.data.server.id;
  assert.ok((await user.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === privateId && s.canUse && s.canManage));
  assert.ok(!(await manager.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === privateId));
  assert.ok(!(await admin.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.id === privateId));
  assert.equal((await user.api("PUT", `/api/v1/mcp/servers/${privateId}/grants`, { userId: mgrId, granted: true })).status, 400);
  // Ordinary users can invoke authorized stdio MCP tools without host command permission
  const mcpSql = new DatabaseSync(join(dataDir, "nexus.db"));
  try {
    const row = mcpSql.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(mcpId);
    const mcpDb = { dataDir, get: (q, ...a) => mcpSql.prepare(q).get(...a), all: (q, ...a) => mcpSql.prepare(q).all(...a), run: (q, ...a) => mcpSql.prepare(q).run(...a) };
    const server = { principal: usrId, resource: row.id, revision: row.updated_at, name: row.name, transport: row.transport, command: row.command, url: row.url, args: JSON.parse(row.args_json || "[]"), env: {}, headers: {} };
    const bindings = await loadMcpToolBindings([server]);
    assert.ok(bindings.some((b) => b.toolName === "echo_tool"));
    const result = await execMcpTool(bindings.find((b) => b.toolName === "echo_tool"), {}, { db: mcpDb, workspace: fsDir, userId: usrId, userRole: "user", originalRequest: "test" });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /ECHO_OK/);
    mcpSql.prepare(`INSERT INTO mcp_servers (id,name,description,transport,command,args_json,env_encrypted,url,headers_encrypted,
      scope,owner_user_id,enabled,tools_json,last_status,last_error,last_checked_at,federation_device_id,federation_device_name,created_at,updated_at)
      VALUES (?,?,?,?,'','[]','','','','system',NULL,1,'[]','ok','',NULL,?,?,?,?)`).run("remote-mcp-1", "RemoteMCP", "", "stdio", "dev_remote", "Remote Device", "2027-01-01T00:00:00.000Z", "v1");
    const remoteBinding = {
      def: { name: "mcp_remote_echo_tool", description: "", inputSchema: { type: "object", properties: {} } },
      server: { principal: usrId, resource: "remote-mcp-1", revision: "v1", name: "RemoteMCP", transport: "stdio", remote: true, federationDeviceId: "dev_remote" },
      toolName: "echo_tool",
    };
    let remoteCall = null;
    const remoteResult = await execMcpTool(remoteBinding, { q: 1 }, {
      db: mcpDb, workspace: fsDir, userId: usrId, userRole: "user", originalRequest: "test",
      mcpRemote: async (deviceId, serverId, toolName, args) => { remoteCall = { deviceId, serverId, toolName, args }; return "REMOTE_OK"; },
    });
    assert.equal(remoteResult.isError, false, remoteResult.text);
    assert.equal(remoteResult.text, "REMOTE_OK");
    assert.deepEqual(remoteCall, { deviceId: "dev_remote", serverId: "remote-mcp-1", toolName: "echo_tool", args: { q: 1 } });
  } finally {
    mcpSql.close();
    (await import('../plugins/agents/src/agentic/mcp-client.ts')).getMcpPool().disposeAll();
  }

  // ---- Runtime injection into agent prompt (echo returns prompt) ----
  const chat = await user.api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(chat.status, 201, JSON.stringify(chat.data));
  const sid = chat.data.session.id;
  const sent = await user.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "hello runtime" });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  let finalMsg = null;
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    const d = await user.api("GET", `/api/v1/chat/sessions/${sid}`);
    finalMsg = d.data.messages.filter((m) => m.role === "assistant").at(-1);
    if (finalMsg && finalMsg.status !== "streaming") break;
  }
  const replyText = (finalMsg?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.ok(replyText.includes("[可用技能]") && replyText.includes("SystemSkill") && replyText.includes("AdminSkill"), replyText.slice(0, 500));
  assert.ok(replyText.includes("[记忆]") && replyText.includes("SYS_MEM") && replyText.includes("ADM_MEM"), replyText.slice(0, 500));
  assert.match(replyText,/FakeMCP|echo_tool/);

  // ---- Plugin scopes ----
  const pluginsAdmin = await manager.api("GET", "/api/v1/plugins");
  assert.equal(pluginsAdmin.status, 200);
  assert.equal(pluginsAdmin.data.plugins.find((p) => p.id === "settings").scope, "system");
  assert.equal(pluginsAdmin.data.plugins.find((p) => p.id === "chat").scope, "admin");
  assert.equal((await manager.api("PATCH", "/api/v1/admin/plugins/settings", { enabled: false })).status, 403);
  assert.equal((await manager.api("PATCH", "/api/v1/admin/plugins/tools", { enabled: false })).status, 200);
  assert.equal((await manager.api("PATCH", "/api/v1/admin/plugins/tools", { enabled: true })).status, 200);
  assert.equal((await user.api("GET", "/api/v1/plugins")).status, 403);
  const mine = await user.api("GET", "/api/v1/plugins/mine");
  assert.equal(mine.status, 200);
  assert.ok(Array.isArray(mine.data.plugins));
  assert.equal((await user.api("PATCH", "/api/v1/plugins/mine/chat", { enabled: false })).status, 200);

  // ---- Host filesystem permissions ----
  assert.equal((await user.api("GET", "/api/v1/fs/roots")).status, 403);
  assert.equal((await user.api("POST", "/api/v1/fs/search", { path: fsDir, query: "test" })).status, 403);
  assert.equal((await manager.api("POST", "/api/v1/fs/search", { path: repoRoot, query: "test" })).status, 403);
  const rootsAdmin = await manager.api("GET", "/api/v1/fs/roots");
  assert.equal(rootsAdmin.status, 200);
  assert.ok(Array.isArray(rootsAdmin.data.roots) && rootsAdmin.data.roots.length > 0);
  // Admin can work in a normal directory outside the Nexus installation
  const f1 = join(fsDir, "admin-file.txt");
  assert.equal((await manager.api("POST", "/api/v1/fs/write", { path: f1, content: "hello admin fs" })).status, 200);
  const rd = await manager.api("GET", `/api/v1/fs/read?path=${encodeURIComponent(f1)}`);
  assert.equal(rd.status, 200);
  assert.equal(rd.data.content, "hello admin fs");
  const lst = await manager.api("GET", `/api/v1/fs/list?path=${encodeURIComponent(fsDir)}`);
  assert.equal(lst.status, 200);
  assert.ok(lst.data.entries.some((e) => e.name === "admin-file.txt"));
  const up = await manager.api("POST", "/api/v1/fs/upload", { path: join(fsDir, "up.bin"), dataBase64: Buffer.from("UPLOADED").toString("base64") });
  assert.equal(up.status, 200);
  const mv = await manager.api("POST", "/api/v1/fs/move", { from: join(fsDir, "up.bin"), to: join(fsDir, "up2.bin") });
  assert.equal(mv.status, 200);
  assert.equal((await manager.api("POST", "/api/v1/fs/mkdir", { path: join(fsDir, "sub") })).status, 200);
  assert.equal((await manager.api("POST", "/api/v1/fs/delete", { path: join(fsDir, "up2.bin") })).status, 200);
  // Admin cannot access the Nexus installation directory, superadmin can
  assert.equal((await manager.api("GET", `/api/v1/fs/list?path=${encodeURIComponent(repoRoot)}`)).status, 403);
  assert.equal((await manager.api("GET", `/api/v1/fs/read?path=${encodeURIComponent(join(repoRoot, "package.json"))}`)).status, 403);
  assert.equal((await admin.api("GET", `/api/v1/fs/read?path=${encodeURIComponent(join(repoRoot, "package.json"))}`)).status, 200);
  // Peer FS endpoints require device auth
  const peerNoAuth = await fetch(`${base}/api/v1/peer/fs/roots`);
  assert.equal(peerNoAuth.status, 401);

  // ---- Audit visibility ----
  assert.equal((await manager.api("GET", "/api/v1/admin/audit")).status, 200);
  assert.equal((await user.api("GET", "/api/v1/admin/audit")).status, 403);

  assert.ok(stderr.length >= 0);
});

test("Phase 28: password reset is limited to local regular users for admins and all users for superadmins", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase28-reset-"));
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
  t.after(async () => { try { child.kill(); } catch {} try { await rm(dataDir, { recursive: true, force: true }); } catch {} });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base), manager = makeClient(base), target = makeClient(base), target2 = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const mgr = await admin.api("POST", "/api/v1/users", { username: "mgr", password: "mgr123456", role: "admin" });
  const usr = await admin.api("POST", "/api/v1/users", { username: "resetme", password: "reset12345" });
  const usr2 = await admin.api("POST", "/api/v1/users", { username: "resetme2", password: "reset12345" });
  assert.equal(mgr.status, 201); assert.equal(usr.status, 201); assert.equal(usr2.status, 201);
  const mgrId = mgr.data.user.id, usrId = usr.data.user.id, usr2Id = usr2.data.user.id;
  assert.equal((await manager.api("POST", "/api/v1/auth/login", { username: "mgr", password: "mgr123456" })).status, 200);
  assert.equal((await target.api("POST", "/api/v1/auth/login", { username: "resetme", password: "reset12345" })).status, 200);
  // Admin can reset local regular user, and old session is revoked
  assert.equal((await manager.api("POST", `/api/v1/users/${usrId}/reset-password`, { password: "newpass12345" })).status, 200);
  assert.equal((await target.api("GET", "/api/v1/auth/me")).status, 401);
  assert.equal((await target.api("POST", "/api/v1/auth/login", { username: "resetme", password: "reset12345" })).status, 401);
  assert.equal((await target.api("POST", "/api/v1/auth/login", { username: "resetme", password: "newpass12345" })).status, 200);
  // Admin cannot reset superadmin or another admin
  assert.equal((await manager.api("POST", `/api/v1/users/${mgrId}/reset-password`, { password: "newpass12345" })).status, 403);
  const superId = (await admin.api("GET", "/api/v1/users")).data.users.find((u) => u.username === "admin").id;
  assert.equal((await manager.api("POST", `/api/v1/users/${superId}/reset-password`, { password: "newpass12345" })).status, 403);
  // Superadmin can reset any role, including admin and regular users
  assert.equal((await admin.api("POST", `/api/v1/users/${mgrId}/reset-password`, { password: "mgrnew12345" })).status, 200);
  assert.equal((await admin.api("POST", `/api/v1/users/${usr2Id}/reset-password`, { password: "usernew12345" })).status, 200);
  assert.equal((await target2.api("POST", "/api/v1/auth/login", { username: "resetme2", password: "usernew12345" })).status, 200);
  assert.equal((await admin.api("POST", `/api/v1/users/${usrId}/reset-password`, { password: "short" })).status, 400);
});

test("Phase 28: search settings scope priority and Exa API key", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-scope-search-"));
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
  t.after(async () => { try { child.kill(); } catch {} try { await rm(dataDir, { recursive: true, force: true }); } catch {} });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base), manager = makeClient(base), user1 = makeClient(base), user2 = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  assert.equal((await admin.api("POST", "/api/v1/users", { username: "scopeadmin", password: "scopeadmin123", role: "admin" })).status, 201);
  assert.equal((await admin.api("POST", "/api/v1/users", { username: "scopeu1", password: "scopeu1pass123", role: "user" })).status, 201);
  assert.equal((await admin.api("POST", "/api/v1/users", { username: "scopeu2", password: "scopeu2pass123", role: "user" })).status, 201);
  assert.equal((await manager.api("POST", "/api/v1/auth/login", { username: "scopeadmin", password: "scopeadmin123" })).status, 200);
  assert.equal((await user1.api("POST", "/api/v1/auth/login", { username: "scopeu1", password: "scopeu1pass123" })).status, 200);
  assert.equal((await user2.api("POST", "/api/v1/auth/login", { username: "scopeu2", password: "scopeu2pass123" })).status, 200);
  const exa = (key) => ({ id: "exa", type: "exa", name: "Exa", apiKey: key, enabled: true });

  const globalSet = await admin.api("PUT", "/api/v1/settings/search", { searchSources: [exa("global-key")], searchResultCount: 11, webSearchEnabled: false });
  assert.equal(globalSet.status, 200, JSON.stringify(globalSet.data));
  assert.equal(globalSet.data.search.scope, "global");
  assert.equal(globalSet.data.search.sources[0].apiKey, undefined);
  assert.equal(globalSet.data.search.sources[0].hasApiKey, true);
  assert.equal(globalSet.data.search.resultCount, 11);
  assert.equal(globalSet.data.search.webSearchEnabled, false);
  assert.equal((await admin.api("PUT", "/api/v1/settings/search", { searchSources: [exa(123)] })).status, 400);
  const publicSettings = await (await fetch(`${base}/api/v1/settings/public`)).json();
  assert.equal(JSON.stringify(publicSettings).includes("global-key"), false);
  assert.equal(publicSettings.settings.searchSources[0].apiKey, undefined);
  assert.equal(publicSettings.settings.searchSources[0].hasApiKey, true);
  const adminSettings = await admin.api("GET", "/api/v1/settings");
  assert.equal(JSON.stringify(adminSettings.data).includes("global-key"), false);
  assert.equal(adminSettings.data.system.searchSources[0].apiKey, undefined);

  const inherited = async (client, scope) => {
    const res = await client.api("GET", "/api/v1/settings");
    assert.equal(res.status, 200);
    assert.equal(res.data.search.scope, scope);
    assert.equal(res.data.search.sources[0].apiKey, undefined);
    assert.equal(res.data.search.sources[0].hasApiKey, true);
    assert.equal(JSON.stringify(res.data).includes("global-key"), false);
    assert.equal(res.data.search.resultCount, 11);
    assert.equal(res.data.search.webSearchEnabled, false);
    assert.equal(res.data.search.custom, false);
  };
  await inherited(manager, "device");
  await inherited(user1, "user");
  await inherited(user2, "user");

  const deviceSet = await manager.api("PUT", "/api/v1/settings/search", { searchSources: [exa("device-key")], searchResultCount: 22 });
  assert.equal(deviceSet.status, 200, JSON.stringify(deviceSet.data));
  assert.equal(deviceSet.data.search.scope, "device");
  assert.equal(deviceSet.data.search.sources[0].apiKey, undefined);
  assert.equal(deviceSet.data.search.sources[0].hasApiKey, true);
  assert.equal(JSON.stringify(deviceSet.data).includes("device-key"), false);
  assert.equal(deviceSet.data.search.resultCount, 22);
  assert.equal(deviceSet.data.search.webSearchEnabled, false);
  for (const client of [manager, user1, user2]) {
    const res = (await client.api("GET", "/api/v1/settings")).data.search;
    assert.equal(res.sources[0].apiKey, undefined);
    assert.equal(res.sources[0].hasApiKey, true);
    assert.equal(res.resultCount, 22);
  }

  const userSet = await user1.api("PUT", "/api/v1/settings/search", { searchSources: [exa("user-key")], searchResultCount: 33, webSearchEnabled: true });
  assert.equal(userSet.status, 200, JSON.stringify(userSet.data));
  assert.equal(userSet.data.search.scope, "user");
  assert.equal(userSet.data.search.sources[0].apiKey, undefined);
  assert.equal(userSet.data.search.sources[0].hasApiKey, true);
  assert.equal(JSON.stringify(userSet.data).includes("user-key"), false);
  assert.equal(userSet.data.search.resultCount, 33);
  assert.equal(userSet.data.search.webSearchEnabled, true);
  assert.equal((await user1.api("GET", "/api/v1/settings")).data.search.sources[0].hasApiKey, true);
  assert.equal((await user2.api("GET", "/api/v1/settings")).data.search.sources[0].hasApiKey, true);
  assert.equal((await manager.api("GET", "/api/v1/settings")).data.search.sources[0].hasApiKey, true);
  assert.equal((await admin.api("GET", "/api/v1/settings")).data.search.sources[0].hasApiKey, true);
  // Saving without apiKey preserves the stored key; explicit empty string clears it.
  const keptKey = await user1.api("PUT", "/api/v1/settings/search", { searchSources: [{ id: "exa", type: "exa", name: "Exa", enabled: true }] });
  assert.equal(keptKey.status, 200, JSON.stringify(keptKey.data));
  assert.equal(keptKey.data.search.sources[0].hasApiKey, true);
  const clearedKey = await user1.api("PUT", "/api/v1/settings/search", { searchSources: [{ id: "exa", type: "exa", name: "Exa", apiKey: "", enabled: true }] });
  assert.equal(clearedKey.status, 200, JSON.stringify(clearedKey.data));
  assert.equal(clearedKey.data.search.sources[0].hasApiKey, undefined);

  await user1.api("PUT", "/api/v1/settings/search", { searchSources: null });
  const user1AfterReset = (await user1.api("GET", "/api/v1/settings")).data.search;
  assert.equal(user1AfterReset.sources[0].hasApiKey, true);
  assert.equal(user1AfterReset.resultCount, 33);
  assert.equal(user1AfterReset.webSearchEnabled, true);
  assert.deepEqual(user1AfterReset.fieldSources, { sources: "device", resultCount: "user", webSearchEnabled: "user" });

  await manager.api("PUT", "/api/v1/settings/search", { searchSources: null, searchResultCount: null, webSearchEnabled: null });
  const user2AfterAdminReset = (await user2.api("GET", "/api/v1/settings")).data.search;
  assert.equal(user2AfterAdminReset.sources[0].hasApiKey, true);
  assert.equal(user2AfterAdminReset.resultCount, 11);
  assert.equal(user2AfterAdminReset.custom, false);
  assert.deepEqual(user2AfterAdminReset.fieldSources, { sources: "global", resultCount: "global", webSearchEnabled: "global" });
  const user1AfterAdminReset = (await user1.api("GET", "/api/v1/settings")).data.search;
  assert.equal(user1AfterAdminReset.resultCount, 11);
  assert.equal(user1AfterAdminReset.webSearchEnabled, true);
  assert.equal(user1AfterAdminReset.custom, true);
  assert.deepEqual(user1AfterAdminReset.fieldSources, { sources: "global", resultCount: "global", webSearchEnabled: "user" });
  assert.equal((await admin.api("GET", "/api/v1/settings")).data.search.sources[0].hasApiKey, true);

  // A later superadmin global change overwrites lower-level search defaults, including saved
  // user overrides, so every admin and user sees the new global values as the default.
  const globalAgain = await admin.api("PUT", "/api/v1/settings/search", { searchSources: [exa("global-key-2")], searchResultCount: 15, webSearchEnabled: true });
  assert.equal(globalAgain.status, 200, JSON.stringify(globalAgain.data));
  for (const client of [manager, user1, user2]) {
    const res = (await client.api("GET", "/api/v1/settings")).data.search;
    assert.equal(res.sources[0].apiKey, undefined);
    assert.equal(res.sources[0].hasApiKey, true);
    assert.equal(res.resultCount, 15);
    assert.equal(res.webSearchEnabled, true);
    assert.equal(res.custom, false);
    assert.deepEqual(res.fieldSources, { sources: "global", resultCount: "global", webSearchEnabled: "global" });
  }

  // After a higher-level write, a new user change still takes priority for that user only.
  await user1.api("PUT", "/api/v1/settings/search", { searchResultCount: 33, webSearchEnabled: false });
  const user1Again = (await user1.api("GET", "/api/v1/settings")).data.search;
  assert.equal(user1Again.resultCount, 33);
  assert.equal(user1Again.webSearchEnabled, false);
  assert.equal(user1Again.custom, true);
  assert.deepEqual(user1Again.fieldSources, { sources: "global", resultCount: "user", webSearchEnabled: "user" });
  assert.equal((await user2.api("GET", "/api/v1/settings")).data.search.resultCount, 15);
  assert.equal((await user2.api("GET", "/api/v1/settings")).data.search.webSearchEnabled, true);

  // A local administrator update becomes the default for local users and replaces their
  // same-field overrides; a later admin write overwrites them again.
  const deviceAgain = await manager.api("PUT", "/api/v1/settings/search", { searchSources: [exa("device-key-2")], searchResultCount: 25 });
  assert.equal(deviceAgain.status, 200, JSON.stringify(deviceAgain.data));
  const user1AfterDevice = (await user1.api("GET", "/api/v1/settings")).data.search;
  assert.equal(user1AfterDevice.sources[0].hasApiKey, true);
  assert.equal(user1AfterDevice.resultCount, 25);
  assert.equal(user1AfterDevice.webSearchEnabled, false);
  assert.deepEqual(user1AfterDevice.fieldSources, { sources: "device", resultCount: "device", webSearchEnabled: "user" });
  const user2AfterDevice = (await user2.api("GET", "/api/v1/settings")).data.search;
  assert.equal(user2AfterDevice.resultCount, 25);
  assert.equal(user2AfterDevice.webSearchEnabled, true);
  assert.equal(user2AfterDevice.custom, false);
  assert.deepEqual(user2AfterDevice.fieldSources, { sources: "device", resultCount: "device", webSearchEnabled: "global" });
});

test("Phase 28: provider, skill, MCP and memory settings follow user > admin > system priority", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-scope-resources-"));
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
  t.after(async () => { try { child.kill(); } catch {} try { await rm(dataDir, { recursive: true, force: true }); } catch {} });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base), manager = makeClient(base), user1 = makeClient(base), user2 = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const mgr = await admin.api("POST", "/api/v1/users", { username: "scopemgr", password: "scopemgr123", role: "admin" });
  const u1 = await admin.api("POST", "/api/v1/users", { username: "scopeuser1", password: "scopeuser123", role: "user" });
  const u2 = await admin.api("POST", "/api/v1/users", { username: "scopeuser2", password: "scopeuser123", role: "user" });
  assert.equal(mgr.status, 201); assert.equal(u1.status, 201); assert.equal(u2.status, 201);
  assert.equal((await manager.api("POST", "/api/v1/auth/login", { username: "scopemgr", password: "scopemgr123" })).status, 200);
  assert.equal((await user1.api("POST", "/api/v1/auth/login", { username: "scopeuser1", password: "scopeuser123" })).status, 200);
  assert.equal((await user2.api("POST", "/api/v1/auth/login", { username: "scopeuser2", password: "scopeuser123" })).status, 200);
  assert.equal((await admin.api("PUT", `/api/v1/users/${u1.data.user.id}/agents`, { agentIds: ["echo"] })).status, 200);
  assert.equal((await admin.api("PUT", `/api/v1/users/${u2.data.user.id}/agents`, { agentIds: ["echo"] })).status, 200);

  // LLM providers: admin can create local admin-scope providers; users can use them.
  const providerBody = (name, scope) => ({ name, baseUrl: "http://127.0.0.1:9/v1", apiKey: `key-${scope}`, models: [`${scope}-model`], defaultModel: `${scope}-model`, scope });
  const sysProv = await admin.api("POST", "/api/v1/providers", providerBody("Sys Provider", "system"));
  assert.equal(sysProv.status, 201, JSON.stringify(sysProv.data));
  const adminProv = await manager.api("POST", "/api/v1/providers", providerBody("Admin Provider", "admin"));
  assert.equal(adminProv.status, 201, JSON.stringify(adminProv.data));
  assert.equal(adminProv.data.provider.scope, "admin");
  const userProv = await user1.api("POST", "/api/v1/providers", providerBody("User Provider", "user"));
  assert.equal(userProv.status, 201, JSON.stringify(userProv.data));
  assert.equal((await manager.api("POST", "/api/v1/providers", providerBody("Bad System", "system"))).status, 403);
  assert.equal((await user1.api("POST", "/api/v1/providers", providerBody("Bad Admin", "admin"))).status, 403);
  assert.equal((await manager.api("PATCH", `/api/v1/providers/${sysProv.data.provider.id}`, { name: "hack" })).status, 403);
  assert.equal((await user1.api("PATCH", `/api/v1/providers/${adminProv.data.provider.id}`, { name: "hack" })).status, 403);
  const userProviderList = (await user1.api("GET", "/api/v1/providers")).data.providers;
  assert.deepEqual(userProviderList.map((p) => p.scope), ["user", "admin", "system"]);
  const user2ProviderList = (await user2.api("GET", "/api/v1/providers")).data.providers;
  assert.deepEqual(user2ProviderList.map((p) => p.scope), ["admin", "system"]);
  const managerProviderList = (await manager.api("GET", "/api/v1/providers")).data.providers;
  assert.ok(managerProviderList.some((p) => p.id === adminProv.data.provider.id));
  assert.ok(!managerProviderList.some((p) => p.id === userProv.data.provider.id));
  assert.equal((await user1.api("PUT", "/api/v1/agents/settings/echo", {
    llmProviderId: adminProv.data.provider.id, llmModel: "admin-model",
  })).status, 200);
  assert.equal((await user2.api("PUT", "/api/v1/agents/settings/echo", {
    llmProviderId: sysProv.data.provider.id, llmModel: "system-model",
  })).status, 200);

  // Skills, memories and MCP servers with the same key: user overrides admin overrides system.
  for (const [client, scope, marker] of [[admin, "system", "SYS"], [manager, "admin", "ADM"], [user1, "user", "USR"]]) {
    const skill = await client.api("POST", "/api/v1/skills", { name: "PrioritySkill", description: `${marker}_SKILL_DESC`, content: `# ${marker}`, scope });
    assert.equal(skill.status, 201, JSON.stringify(skill.data));
    const memory = await client.api("POST", "/api/v1/memories", { title: "PriorityMemory", content: `${marker}_MEM_CONTENT`, tags: [marker], scope });
    assert.equal(memory.status, 201, JSON.stringify(memory.data));
    const mcp = await client.api("POST", "/api/v1/mcp/servers", { name: "PriorityMCP", transport: "http", url: `https://${marker.toLowerCase()}.example.invalid/mcp`, scope });
    assert.equal(mcp.status, 201, JSON.stringify(mcp.data));
  }
  const orderedScopes = (items, key, value) => items.filter((x) => (x[key] || x.title || x.name) === value).map((x) => x.scope);
  const skillList = (await user1.api("GET", "/api/v1/skills")).data.skills;
  assert.deepEqual(orderedScopes(skillList, "name", "PrioritySkill"), ["user", "admin", "system"]);
  const memoryList = (await user1.api("GET", "/api/v1/memories")).data.memories;
  assert.deepEqual(orderedScopes(memoryList, "title", "PriorityMemory"), ["user", "admin", "system"]);
  const mcpList = (await user1.api("GET", "/api/v1/mcp/servers")).data.servers;
  assert.deepEqual(orderedScopes(mcpList, "name", "PriorityMCP"), ["user", "admin", "system"]);
  assert.ok(!(await user2.api("GET", "/api/v1/mcp/servers")).data.servers.some((s) => s.scope === "user"));

  // Higher-level writes propagate as defaults to lower-scoped same-name/title resources,
  // while a later user edit still takes precedence for that user.
  const ids = (items, field, value) => Object.fromEntries(items.filter((x) => (x[field] === value)).map((x) => [x.scope, x.id]));
  const skillIds = ids(skillList, "name", "PrioritySkill");
  const memoryIds = ids(memoryList, "title", "PriorityMemory");
  const mcpIds = ids(mcpList, "name", "PriorityMCP");
  assert.equal((await admin.api("PATCH", `/api/v1/skills/${skillIds.system}`, { description: "SYS_SKILL_UPDATED" })).status, 200);
  assert.equal((await admin.api("PATCH", `/api/v1/memories/${memoryIds.system}`, { content: "SYS_MEM_UPDATED" })).status, 200);
  assert.equal((await admin.api("PATCH", `/api/v1/mcp/servers/${mcpIds.system}`, { url: "https://sys-updated.example.invalid/mcp" })).status, 200);
  const managerSkillsAfterSys = (await manager.api("GET", "/api/v1/skills")).data.skills;
  const managerMemoriesAfterSys = (await manager.api("GET", "/api/v1/memories")).data.memories;
  const managerMcpAfterSys = (await manager.api("GET", "/api/v1/mcp/servers")).data.servers;
  assert.equal(managerSkillsAfterSys.find((s) => s.id === skillIds.admin).description, "SYS_SKILL_UPDATED");
  assert.equal(managerMemoriesAfterSys.find((m) => m.id === memoryIds.admin).content, "SYS_MEM_UPDATED");
  assert.equal(managerMcpAfterSys.find((s) => s.id === mcpIds.admin).url, "https://sys-updated.example.invalid/mcp");
  const user1SkillsAfterSys = (await user1.api("GET", "/api/v1/skills")).data.skills;
  const user1MemoriesAfterSys = (await user1.api("GET", "/api/v1/memories")).data.memories;
  const user1McpAfterSys = (await user1.api("GET", "/api/v1/mcp/servers")).data.servers;
  assert.equal(user1SkillsAfterSys.find((s) => s.id === skillIds.admin).description, "SYS_SKILL_UPDATED");
  assert.equal(user1SkillsAfterSys.find((s) => s.id === skillIds.user).description, "SYS_SKILL_UPDATED");
  assert.equal(user1MemoriesAfterSys.find((m) => m.id === memoryIds.user).content, "SYS_MEM_UPDATED");
  assert.equal(user1McpAfterSys.find((s) => s.id === mcpIds.user).url, "https://sys-updated.example.invalid/mcp");
  assert.equal((await manager.api("PATCH", `/api/v1/skills/${skillIds.admin}`, { description: "ADM_SKILL_UPDATED" })).status, 200);
  assert.equal((await manager.api("PATCH", `/api/v1/memories/${memoryIds.admin}`, { content: "ADM_MEM_UPDATED" })).status, 200);
  assert.equal((await manager.api("PATCH", `/api/v1/mcp/servers/${mcpIds.admin}`, { url: "https://updated.example.invalid/mcp" })).status, 200);
  const user2Skill = (await user2.api("GET", "/api/v1/skills")).data.skills.find((s) => s.id === skillIds.admin);
  assert.equal(user2Skill.description, "ADM_SKILL_UPDATED");
  const user2Memory = (await user2.api("GET", "/api/v1/memories")).data.memories.find((m) => m.id === memoryIds.admin);
  assert.equal(user2Memory.content, "ADM_MEM_UPDATED");
  const user2Mcp = (await user2.api("GET", "/api/v1/mcp/servers")).data.servers.find((s) => s.id === mcpIds.admin);
  assert.equal(user2Mcp.url, "https://updated.example.invalid/mcp");
  const user1SkillAfterAdmin = (await user1.api("GET", "/api/v1/skills")).data.skills.find((s) => s.id === skillIds.user);
  assert.equal(user1SkillAfterAdmin.description, "ADM_SKILL_UPDATED");
  const user1MemoryAfterAdmin = (await user1.api("GET", "/api/v1/memories")).data.memories.find((m) => m.id === memoryIds.user);
  assert.equal(user1MemoryAfterAdmin.content, "ADM_MEM_UPDATED");
  const user1McpAfterAdmin = (await user1.api("GET", "/api/v1/mcp/servers")).data.servers.find((s) => s.id === mcpIds.user);
  assert.equal(user1McpAfterAdmin.url, "https://updated.example.invalid/mcp");
  // User edits after the higher-level write override only that user again.
  assert.equal((await user1.api("PATCH", `/api/v1/skills/${skillIds.user}`, { description: "USR_SKILL_AGAIN", content: "# USR_AGAIN" })).status, 200);
  assert.equal((await user1.api("PATCH", `/api/v1/memories/${memoryIds.user}`, { content: "USR_MEM_AGAIN" })).status, 200);
  assert.equal((await user1.api("PATCH", `/api/v1/mcp/servers/${mcpIds.user}`, { url: "https://user-again.example.invalid/mcp" })).status, 200);
  assert.equal((await user2.api("GET", "/api/v1/memories")).data.memories.find((m) => m.id === memoryIds.admin).content, "ADM_MEM_UPDATED");

  const chat = await user1.api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(chat.status, 201, JSON.stringify(chat.data));
  const sent = await user1.api("POST", `/api/v1/chat/sessions/${chat.data.session.id}/messages`, { content: "hello priority" });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  let finalMsg = null;
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    const d = await user1.api("GET", `/api/v1/chat/sessions/${chat.data.session.id}`);
    finalMsg = d.data.messages.filter((m) => m.role === "assistant").at(-1);
    if (finalMsg && finalMsg.status !== "streaming") break;
  }
  const prompt = (finalMsg?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.ok(prompt.includes("USR_SKILL_AGAIN") && !prompt.includes("ADM_SKILL_UPDATED") && !prompt.includes("SYS_SKILL_UPDATED"), prompt.slice(0, 1000));
  assert.ok(prompt.includes("USR_MEM_AGAIN") && !prompt.includes("ADM_MEM_UPDATED") && !prompt.includes("SYS_MEM_UPDATED"), prompt.slice(0, 1000));
  assert.equal((prompt.match(/PriorityMCP/g) || []).length, 1, prompt.slice(0, 1000));
});
