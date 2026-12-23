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

test("Chat: switching agent in the current session keeps history and carries context", async (t) => {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase8-"));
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
    };
  }

  const admin = client(), alice = client();
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);
  const aliceId = (await admin.api("POST", "/api/v1/users", { username: "alice", password: "alice12345" })).data.user.id;
  assert.equal((await alice.api("POST", "/api/v1/auth/login", { username: "alice", password: "alice12345" })).status, 200);

  const probeScript = "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write('PROBE:'+d.trim()))";
  const probe = await admin.api("POST", "/api/v1/admin/agents", {
    id: "ctx-probe", name: "Context Probe", kind: "local", scope: "system",
    config: { adapter: "generic", command: "node", args: ["-e", probeScript], promptVia: "stdin", inputFormat: "text" },
  });
  assert.equal(probe.status, 201);
  assert.equal((await admin.api("PUT", `/api/v1/users/${aliceId}/agents`, { agentIds: ["echo", "ctx-probe"] })).status, 200);

  const sess = await alice.api("POST", "/api/v1/chat/sessions", { agentId: "echo" });
  assert.equal(sess.status, 201);
  const sid = sess.data.session.id;

  async function sendAndWait(content, expectAssistants) {
    const send = await alice.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content });
    assert.equal(send.status, 201);
    let detail = null;
    for (let i = 0; i < 100; i++) {
      await sleep(150);
      detail = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
      if (!detail.running) {
        const assists = detail.messages.filter((m) => m.role === "assistant" && m.status === "done");
        if (assists.length >= expectAssistants) return assists.at(-1);
      }
    }
    throw new Error(`no assistant reply | ${JSON.stringify(detail?.messages)} | ${stderr.slice(-400)}`);
  }

  const first = await sendAndWait("记住数字 42", 1);
  assert.match(first.content.find((b) => b.type === "text").text, /Echo:/);

  // Switch the current session to another agent via PATCH (same request the dropdown uses).
  const switched = await alice.api("PATCH", `/api/v1/chat/sessions/${sid}`, { agentId: "ctx-probe" });
  assert.equal(switched.status, 200);
  assert.equal(switched.data.session.agentId, "ctx-probe");
  assert.equal(switched.data.session.agentName, "Context Probe");

  // Existing messages remain, and the new agent receives prior user + assistant context.
  const detailAfterSwitch = (await alice.api("GET", `/api/v1/chat/sessions/${sid}`)).data;
  assert.equal(detailAfterSwitch.session.agentId, "ctx-probe");
  assert.equal(detailAfterSwitch.messages.length, 2);
  assert.ok(detailAfterSwitch.messages.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text === "记住数字 42")));

  const second = await sendAndWait("现在是多少？", 2);
  const secondText = second.content.find((b) => b.type === "text").text;
  assert.match(secondText, /^PROBE:/);
  assert.ok(secondText.includes("记住数字 42"), secondText);
  assert.ok(secondText.includes("Echo:"), secondText);
  assert.ok(secondText.includes("现在是多少？"), secondText);

  // Switch back to echo; the middle agent turn is also carried forward.
  const switchedBack = await alice.api("PATCH", `/api/v1/chat/sessions/${sid}`, { agentId: "echo" });
  assert.equal(switchedBack.status, 200);
  assert.equal(switchedBack.data.session.agentId, "echo");
  const third = await sendAndWait("继续", 3);
  const thirdText = third.content.find((b) => b.type === "text").text;
  assert.match(thirdText, /^Echo:/);
  assert.ok(thirdText.includes("记住数字 42"), thirdText);
  assert.ok(thirdText.includes("PROBE:"), thirdText);
  assert.ok(thirdText.includes("现在是多少？"), thirdText);
});
