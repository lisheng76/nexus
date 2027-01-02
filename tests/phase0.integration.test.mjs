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
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw lastError || new Error("timeout");
}

test("Phase 0: gateway, auth, RBAC, agent grants, settings, plugins and web UI", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase0-"));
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
    await new Promise((r) => setTimeout(r, 300));
    await rm(dataDir, { recursive: true, force: true });
  });

  await waitFor(`${base}/api/v1/health`);

  let cookie = "";
  async function api(method, path, body, opts = {}) {
    const headers = { "content-type": "application/json" };
    if (opts.cookie !== false && cookie) headers.cookie = cookie;
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data, raw: text };
  }

  // Health & setup
  const health = await api("GET", "/api/v1/health", undefined, { cookie: false });
  assert.equal(health.status, 200);
  assert.equal(health.data.name, "nexus");
  assert.equal(health.data.version, "1.10.7");
  assert.equal("phase" in health.data, false);

  const setup = await api("GET", "/api/v1/auth/setup", undefined, { cookie: false });
  assert.equal(setup.data.needsSetup, false);
  assert.equal(setup.data.registrationEnabled, false);

  // Admin bootstrap + login
  const login = await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" }, { cookie: false });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.role, "superadmin");
  assert.ok(cookie.startsWith("nexus_session="));
  const me = await api("GET", "/api/v1/auth/me");
  assert.equal(me.data.user.username, "admin");
  assert.equal(me.data.isAdmin, true);

  // Admin creates local agent + user + grants
  const agent = await api("POST", "/api/v1/admin/agents", { id: "demo-local", name: "Demo Local", kind: "local", scope: "system", config: { command: "echo" } });
  assert.equal(agent.status, 201);
  assert.equal(agent.data.agent.id, "demo-local");
  const remote = await api("POST", "/api/v1/admin/agents", { id: "demo-remote", name: "Demo Remote", kind: "remote", scope: "system", config: { url: "http://127.0.0.1:9" } });
  assert.equal(remote.status, 201);

  const alice = await api("POST", "/api/v1/users", { username: "alice", password: "alice12345", displayName: "Alice" });
  assert.equal(alice.status, 201);
  assert.equal(alice.data.user.role, "user");
  assert.deepEqual(alice.data.user.agentIds, ["li"]);
  const aliceId = alice.data.user.id;
  const grant = await api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["demo-local"] });
  assert.equal(grant.status, 200);
  assert.deepEqual(grant.data.agentIds, ["demo-local"]);
  assert.equal((await api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["missing-agent"] })).status, 400);

  // Registration disabled by default
  cookie = "";
  const regDisabled = await api("POST", "/api/v1/auth/register", { username: "bob", password: "bob123456" }, { cookie: false });
  assert.equal(regDisabled.status, 403);

  // Enable registration + system settings (admin)
  cookie = "";
  await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" }, { cookie: false });
  const settings = await api("PUT", "/api/v1/admin/settings", { siteName: "Nexus Test", registrationEnabled: true });
  assert.equal(settings.status, 200);
  assert.equal(settings.data.settings.siteName, "Nexus Test");
  assert.equal(settings.data.settings.registrationEnabled, true);

  // Self registration works, default no agents
  cookie = "";
  const reg = await api("POST", "/api/v1/auth/register", { username: "bob", password: "bob123456", displayName: "Bob" }, { cookie: false });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.role, "user");
  assert.equal(reg.data.pendingApproval, false);
  assert.ok(cookie.startsWith("nexus_session="));
  const bobAgents = await api("GET", "/api/v1/agents");
  assert.equal(bobAgents.status, 200);
  assert.deepEqual(bobAgents.data.agents.map((a) => a.id), ["li"]);
  assert.equal((await api("GET", "/api/v1/users")).status, 403);
  assert.equal((await api("GET", "/api/v1/admin/agents")).status, 403);

  // Alice can see only granted agent; cannot admin
  cookie = "";
  await api("POST", "/api/v1/auth/logout", undefined, { cookie: false });
  const aliceLogin = await api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" }, { cookie: false });
  assert.equal(aliceLogin.status, 200);
  const aliceAgents = await api("GET", "/api/v1/agents");
  assert.deepEqual(aliceAgents.data.agents.map((a) => a.id).sort(), ["demo-local", "li"].sort());
  assert.equal((await api("GET", "/api/v1/users")).status, 403);

  // Personal API token + Bearer auth
  const tokenRes = await api("POST", "/api/v1/auth/tokens", { name: "integration" });
  assert.equal(tokenRes.status, 201);
  assert.ok(tokenRes.data.token.startsWith("nx_"));
  const bearerMe = await api("GET", "/api/v1/auth/me", undefined, { cookie: false, token: tokenRes.data.token });
  assert.equal(bearerMe.status, 200);
  assert.equal(bearerMe.data.user.username, "alice");

  // Preferences
  const prefsDefault = await api("GET", "/api/v1/settings");
  assert.equal(prefsDefault.data.preferences.promptSuggestionsEnabled, true);
  assert.equal(prefsDefault.data.preferences.promptSuggestionsCount, 1);
  assert.equal(prefsDefault.data.preferences.searchResultCount, 20);
  assert.equal(prefsDefault.data.preferences.webSearchEnabled, true);
  assert.equal(prefsDefault.data.preferences.remoteTransferMaxBytes, 1024 * 1024 * 1024);
  assert.deepEqual(prefsDefault.data.preferences.toolPriority, ["builtin", "skill", "mcp"]);
  for(const toolPriority of [["builtin","skill"],["builtin","builtin","mcp"],["builtin","skill","other"],"builtin",null]){
    assert.equal((await api('PUT','/api/v1/settings/preferences',{toolPriority})).status,400);
  }
  assert.equal((await api('PUT','/api/v1/settings/preferences',{toolPriority:["mcp","builtin","skill"]})).status,200);
  for(const searchResultCount of [0,51,2.5,"20",null]){
    assert.equal((await api('PUT','/api/v1/settings/preferences',{searchResultCount})).status,400);
  }
  for(const webSearchEnabled of ["false",0,1,null,{}]){
    assert.equal((await api('PUT','/api/v1/settings/preferences',{webSearchEnabled})).status,400);
  }
  assert.equal((await api('PUT','/api/v1/settings/preferences',{webSearchEnabled:false})).status,200);
  assert.equal((await api('GET','/api/v1/settings')).data.preferences.webSearchEnabled,false);
  assert.equal((await api('PUT','/api/v1/settings/preferences',{webSearchEnabled:true})).status,200);
  assert.equal((await api('PUT','/api/v1/settings/preferences',{searchResultCount:37})).status,200);
  for(const remoteTransferMaxBytes of [0,512*1024,4*1024*1024*1024+1,"1024",1.5,null]){
    assert.equal((await api('PUT','/api/v1/settings/preferences',{remoteTransferMaxBytes})).status,400);
  }
  assert.equal((await api('PUT','/api/v1/settings/preferences',{remoteTransferMaxBytes:512*1024*1024})).status,200);
  const personal=(await api('GET','/api/v1/settings')).data.preferences;
  assert.equal(personal.searchResultCount,37);
  assert.equal(personal.remoteTransferMaxBytes,512*1024*1024);
  assert.deepEqual(personal.toolPriority,["mcp","builtin","skill"]);
  assert.equal(personal.searchSources,undefined);
  const exaCustom=[{id:'exa',type:'exa',name:'Exa',url:'https://example.org/mcp?exaApiKey=test',enabled:true}];
  assert.equal((await api('PUT','/api/v1/settings/preferences',{searchSources:exaCustom})).status,200);
  assert.equal((await api('GET','/api/v1/settings')).data.preferences.searchSources[0].url,'https://example.org/mcp?exaApiKey=test');
  for(const badUrl of ['not-a-url','ftp://example.org/mcp']){
    assert.equal((await api('PUT','/api/v1/settings/preferences',{searchSources:[{...exaCustom[0],url:badUrl}]})).status,400);
  }
  assert.equal((await api('PUT','/api/v1/settings/preferences',{searchSources:null})).status,200);
  const prefs = await api("PUT", "/api/v1/settings/preferences", { theme: "dark", ttsVoice: "zh-CN-YunxiNeural", promptSuggestionsEnabled: false, promptSuggestionsCount: 3 });
  assert.equal(prefs.status, 200);
  assert.equal(prefs.data.preferences.theme, "dark");
  assert.equal(prefs.data.preferences.promptSuggestionsEnabled, false);
  assert.equal(prefs.data.preferences.promptSuggestionsCount, 3);
  assert.equal((await api("PUT", "/api/v1/settings/preferences", { promptSuggestionsCount: 6 })).status, 400);

  // Plugins list + toggle placeholder
  cookie = "";
  await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" }, { cookie: false });
  const plugins = await api("GET", "/api/v1/plugins");
  assert.equal((await api('GET','/api/v1/settings')).data.preferences.searchResultCount,20);
  assert.equal(plugins.status, 200);
  assert.ok(plugins.data.plugins.length >= 15);
  assert.ok(plugins.data.plugins.some((p) => p.id === "chat"));
  const toggled = await api("PATCH", "/api/v1/admin/plugins/tts", { enabled: false });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.data.plugin.enabled, false);
  const toggledBack = await api("PATCH", "/api/v1/admin/plugins/tts", { enabled: true });
  assert.equal(toggledBack.status, 200);
  assert.equal(toggledBack.data.plugin.enabled, true);

  // Audit logs + OpenAPI + web shell
  const audit = await api("GET", "/api/v1/admin/audit");
  assert.equal(audit.status, 200);
  assert.ok(audit.data.logs.length >= 4);
  const openapi = await api("GET", "/api/v1/openapi.json", undefined, { cookie: false });
  assert.equal(openapi.status, 200);
  assert.equal(openapi.data.openapi, "3.1.0");
  const web = await fetch(base + "/");
  const html = await web.text();
  assert.equal(web.status, 200);
  assert.match(html, /<div id="root">/);

  // User isolation: delete user cascades grants
  const del = await api("DELETE", `/api/v1/users/${aliceId}`);
  assert.equal(del.status, 204);
  assert.equal((await api("GET", `/api/v1/users/${aliceId}/agents`)).status, 404);
});
