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

test("Federation relay expires stale devices and local device list prunes them", async (t) => {
  const portA = await freePort();
  const portB = await freePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;
  const ttlMs = 4000;
  const dirs = [];
  const children = [];
  t.after(async () => {
    for (const child of children) { try { child.kill(); } catch { /* ignore */ } }
    await sleep(300);
    for (const dir of dirs) { try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  async function startNexus(port, relayEndpoint, discoveryPort) {
    const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase22-"));
    dirs.push(dataDir);
    const child = spawn(process.execPath, ["--import", "tsx", "apps/gateway/src/main.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXUS_PORT: String(port), NEXUS_HOST: "127.0.0.1", NEXUS_DATA_DIR: dataDir,
        NEXUS_ADMIN_USER: "admin", NEXUS_ADMIN_PASSWORD: "admin12345", NEXUS_RESTART_DISABLED: "1",
        NEXUS_RELAY_URL: relayEndpoint, NEXUS_PUBLIC_URL: `http://127.0.0.1:${port}`,
        NEXUS_DISCOVERY_PORT: String(discoveryPort),
        NEXUS_RELAY_DEVICE_TTL_MS: String(ttlMs),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    await waitFor(`http://127.0.0.1:${port}/api/v1/health`);
    return { child, dataDir };
  }

  // A hosts the embedded relay and also polls it like a normal Nexus instance.
  await startNexus(portA, `http://127.0.0.1:${portA}/`, 41201);
  const b = await startNexus(portB, `http://127.0.0.1:${portA}/`, 41202);
  const a = makeClient(baseA), bClient = makeClient(baseB);
  assert.equal((await a.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  assert.equal((await bClient.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const infoA = (await a.api("GET", "/api/v1/federation/info")).data.device;
  const infoB = (await bClient.api("GET", "/api/v1/federation/info")).data.device;

  // B is discovered through A's embedded relay.
  await waitUntil(async () => {
    const list = (await a.api("GET", "/api/v1/federation/devices")).data.devices || [];
    return list.some((d) => d.id === infoB.id && d.online);
  }, 15000, "relay discovery of B");

  // A stale entry that stops heartbeating is expired by the embedded relay.
  const reg = await fetch(`${baseA}/api/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceId: "dev_stale_test", name: "stale-test", address: "http://127.0.0.1:1", port: 1, publicKey: "stale-key", token: "stale-token-12345" }),
  });
  assert.equal(reg.status, 200);
  let health = await (await fetch(`${baseA}/health`)).json();
  assert.equal(health.devices, 3, `expected A+B+stale, got ${JSON.stringify(health)}`);
  await sleep(ttlMs + 700);
  health = await (await fetch(`${baseA}/health`)).json();
  assert.equal(health.devices, 2, `stale relay device should expire: ${JSON.stringify(health)}`);
  assert.equal(health.online, 2);

  // When B goes away its relay entry expires and A removes it from the visible device list/proxies.
  try { b.child.kill(); } catch { /* ignore */ }
  await waitUntil(async () => {
    const list = (await a.api("GET", "/api/v1/federation/devices")).data.devices || [];
    return !list.some((d) => d.id === infoB.id);
  }, 16000, "stale local relay device cleanup");
  health = await (await fetch(`${baseA}/health`)).json();
  assert.equal(health.devices, 1, `relay should keep only A: ${JSON.stringify(health)}`);
  const info = (await a.api("GET", "/api/v1/federation/info")).data;
  assert.equal(info.devices.some((d) => d.id === infoA.id), false);
  assert.equal(info.devices.some((d) => d.id === infoB.id), false);
});
