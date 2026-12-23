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

test("Phase 3: third-party external plugin install (upload/local), enable/disable, route registration, uninstall, persistence", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase3-"));
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    NEXUS_PORT: String(port),
    NEXUS_HOST: "127.0.0.1",
    NEXUS_DATA_DIR: dataDir,
    NEXUS_ADMIN_USER: "admin",
    NEXUS_ADMIN_PASSWORD: "admin12345",
      NEXUS_RELAY_URL: "",
      NEXUS_DISCOVERY_DISABLED: "1",
  };
  let child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  t.after(async () => {
    try { child.kill(); } catch { /* ignore */ }
    await sleep(300);
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);

  let cookie = "";
  async function api(method, path, body, useCookie = true) {
    const headers = { "content-type": "application/json" };
    if (useCookie && cookie) headers.cookie = cookie;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }

  assert.equal((await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" }, false)).status, 200);

  // Non-admin cannot install
  const u = await api("POST", "/api/v1/users", { username: "alice", password: "alice12345" });
  assert.equal(u.status, 201);
  let aliceCookie = "";
  const loginRes = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice", password: "alice12345" }) });
  aliceCookie = loginRes.headers.get("set-cookie").split(";")[0];
  const denied = await fetch(`${base}/api/v1/admin/plugins/install`, { method: "POST", headers: { "content-type": "application/json", cookie: aliceCookie }, body: JSON.stringify({ source: "upload", id: "denied", code: "export default function () {}" }) });
  assert.equal(denied.status, 403);

  // Route does not exist yet
  assert.equal((await api("GET", "/api/v1/p3-echo", undefined, false)).status, 404);

  // Install by source upload
  const code = `export default {
    name: "p3-echo",
    inject: ["http"],
    apply(ctx, config) {
      ctx.http.get("/api/v1/p3-echo", (rc) => rc.sendJson(200, { ok: true, from: "external", cfg: config }));
    },
  };`;
  const install = await api("POST", "/api/v1/admin/plugins/install", { source: "upload", id: "p3-echo", name: "P3 Echo", version: "1.2.3", description: "test external plugin", code, config: { hello: "world" } });
  assert.equal(install.status, 201);
  assert.equal(install.data.plugin.kind, "external");
  assert.equal(install.data.plugin.enabled, true);
  const route1 = await api("GET", "/api/v1/p3-echo", undefined, false);
  assert.equal(route1.status, 200);
  assert.equal(route1.data.ok, true);
  assert.equal(route1.data.from, "external");
  const list = await api("GET", "/api/v1/plugins");
  assert.ok(list.data.plugins.some((p) => p.id === "p3-echo" && p.kind === "external"));

  // Disable -> loader removes route; enable -> route returns
  assert.equal((await api("PATCH", "/api/v1/admin/plugins/p3-echo", { enabled: false })).status, 200);
  assert.equal((await api("GET", "/api/v1/p3-echo", undefined, false)).status, 404);
  assert.equal((await api("PATCH", "/api/v1/admin/plugins/p3-echo", { enabled: true })).status, 200);
  assert.equal((await api("GET", "/api/v1/p3-echo", undefined, false)).status, 200);

  // Install from local directory example
  const localPath = join(repoRoot, "examples", "plugins", "hello-nexus");
  const local = await api("POST", "/api/v1/admin/plugins/install", { source: "local", path: localPath });
  assert.equal(local.status, 201);
  assert.equal(local.data.plugin.id, "hello-nexus");
  const hello = await api("GET", "/api/v1/hello-nexus", undefined, false);
  assert.equal(hello.status, 200);
  assert.equal(hello.data.plugin, "hello-nexus");

  // Uninstall upload plugin -> route gone; local plugin remains
  assert.equal((await api("DELETE", "/api/v1/admin/plugins/p3-echo")).status, 204);
  assert.equal((await api("GET", "/api/v1/p3-echo", undefined, false)).status, 404);
  assert.equal((await api("GET", "/api/v1/hello-nexus", undefined, false)).status, 200);

  // Restart gateway with same data dir: enabled external plugin loads on startup
  try { child.kill(); } catch { /* ignore */ }
  await sleep(400);
  child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  await waitFor(`${base}/api/v1/health`);
  const afterRestart = await fetch(`${base}/api/v1/hello-nexus`);
  assert.equal(afterRestart.status, 200);
  assert.equal((await afterRestart.json()).plugin, "hello-nexus");
});
