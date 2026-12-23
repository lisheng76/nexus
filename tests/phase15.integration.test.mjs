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

test("Group chat: @mentioned agents reply; no mention replies all by mode", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase15-"));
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
      NEXUS_RESTART_DISABLED: "1",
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

  let cookie = "";
  async function api(method, path, body) {
    const headers = { "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }

  assert.equal((await api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const createdAgent = await api("POST", "/api/v1/admin/agents", {
    id: "echo-two", name: "Echo Two", description: "second echo", kind: "local", scope: "system", config: { adapter: "echo" },
  });
  assert.equal(createdAgent.status, 201, JSON.stringify(createdAgent.data));
  const grp = await api("POST", "/api/v1/groups", {
    title: "提及测试群", mode: "sequential",
    members: [{ type: "agent", id: "echo" }, { type: "agent", id: "echo-two" }],
  });
  assert.equal(grp.status, 201);
  const gid = grp.data.group.group.id;

  async function waitIdle(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let detail = null;
    while (Date.now() < deadline) {
      detail = (await api("GET", `/api/v1/groups/${gid}`)).data;
      if (!detail.running) {
        // Give the async batch a tick to persist messages after run_end.
        await sleep(150);
        detail = (await api("GET", `/api/v1/groups/${gid}`)).data;
        if (!detail.running) return detail;
      }
      await sleep(120);
    }
    throw new Error("group did not become idle");
  }
  const agentMsgs = (detail) => detail.messages.filter((m) => m.senderType === "agent");
  const agentIds = (detail) => agentMsgs(detail).map((m) => m.agentId || m.senderId);

  // No @mention -> all agents reply according to the group mode (sequential order).
  assert.equal((await api("POST", `/api/v1/groups/${gid}/messages`, { content: "大家好，没有提及任何人" })).status, 201);
  let detail = await waitIdle();
  await sleep(300);
  detail = (await api("GET", `/api/v1/groups/${gid}`)).data;
  assert.deepEqual(agentIds(detail), ["echo", "echo-two"], JSON.stringify(agentMsgs(detail)));

  // @echo by id -> only echo replies.
  assert.equal((await api("POST", `/api/v1/groups/${gid}/messages`, { content: "@echo 只回复我" })).status, 201);
  detail = await waitIdle();
  assert.deepEqual(agentIds(detail), ["echo", "echo-two", "echo"], JSON.stringify(agentMsgs(detail)));

  // @EchoTwo (display name with whitespace removed, as inserted by the UI) -> only echo-two replies.
  assert.equal((await api("POST", `/api/v1/groups/${gid}/messages`, { content: "@EchoTwo 请回复" })).status, 201);
  detail = await waitIdle();
  assert.deepEqual(agentIds(detail), ["echo", "echo-two", "echo", "echo-two"], JSON.stringify(agentMsgs(detail)));

  // Mention both -> both reply.
  assert.equal((await api("POST", `/api/v1/groups/${gid}/messages`, { content: "@echo @Echo Two 两位都来" })).status, 201);
  detail = await waitIdle();
  assert.deepEqual(agentIds(detail), ["echo", "echo-two", "echo", "echo-two", "echo", "echo-two"], JSON.stringify(agentMsgs(detail)));

  // Parallel mode without @mention -> all agents still reply.
  assert.equal((await api("PATCH", `/api/v1/groups/${gid}`, { mode: "parallel" })).status, 200);
  assert.equal((await api("POST", `/api/v1/groups/${gid}/messages`, { content: "并行回答一下" })).status, 201);
  detail = await waitIdle();
  const lastTwo = agentIds(detail).slice(-2).sort();
  assert.deepEqual(lastTwo, ["echo", "echo-two"], JSON.stringify(agentMsgs(detail)));
  assert.ok(stderr.length >= 0);
});
