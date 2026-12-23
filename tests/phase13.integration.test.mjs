import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cleanSpeechText, splitSpeechChunks } from "../apps/web/src/speech-text.ts";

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

test("TTS speech text cleaning and sentence chunking (frontend helpers)", () => {
  const markdown = [
    "# 标题一",
    "",
    "- **粗体内容** 和 *斜体内容*",
    "> 引用一句话",
    "",
    "| 列A | 列B |",
    "| --- | --- |",
    "| 值1 | 值2 |",
    "",
    "查看 [链接文字](https://example.com/x) 和 `inlineCode`，~~删除线~~。",
    "",
    "```js",
    "const secretCode = 123;",
    "```",
    "",
    "$E=mc^2$ 与 ***重点***。",
    "",
    "---",
    "1. 第一项",
  ].join("\n");
  const cleaned = cleanSpeechText(markdown);
  for (const forbidden of ["#", "*", "`", ">", "|", "$", "~", "\\", "---"]) {
    assert.ok(!cleaned.includes(forbidden), `cleaned speech text should not include ${JSON.stringify(forbidden)}: ${cleaned}`);
  }
  assert.ok(!cleaned.includes("secretCode"), "fenced code should not be spoken");
  assert.ok(!cleaned.includes("https://"), "link URL should not be spoken");
  for (const expected of ["标题一", "粗体内容", "斜体内容", "引用一句话", "列A，列B", "值1，值2", "链接文字", "inlineCode", "删除线", "第一项", "重点"]) {
    assert.ok(cleaned.includes(expected), `expected ${expected} in cleaned text: ${cleaned}`);
  }
  assert.equal(cleanSpeechText("```\ncode only\n```"), "");

  const long = "这是第一句话，比较短。".repeat(5) + "这是第二句比较长的话，包含很多内容。".repeat(25);
  const chunks = splitSpeechChunks(cleanSpeechText(long));
  assert.ok(chunks.length >= 3, `expected multiple chunks, got ${chunks.length}`);
  assert.ok(chunks[0].length <= 90, `first chunk should be small, got ${chunks[0].length}`);
  for (const c of chunks) assert.ok(c.length > 0 && c.length <= 240, `chunk length ${c.length}`);
  assert.equal(chunks.join(""), cleanSpeechText(long));
});

test("TTS synthesize sanitizes markdown before calling provider and caches by cleaned text", async (t) => {
  const inputs = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/audio/speech" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
        inputs.push(parsed.input);
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(Buffer.from("FAKEAUDIO"));
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase13-"));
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
    await new Promise((r) => mock.close(r));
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
  const cfg = await api("PUT", "/api/v1/admin/tts", {
    defaultProvider: "openai-tts",
    openai: { enabled: true, baseUrl: mockBase, model: "tts-1", voice: "alloy", apiKey: "sk-test" },
  });
  assert.equal(cfg.status, 200, JSON.stringify(cfg.data));

  const raw = "## 标题\n- **加粗** 和 `代码` 以及 [链接](https://example.com)\n| A | B |\n| --- | --- |\n| 1 | 2 |";
  const first = await api("POST", "/api/v1/tts/synthesize", { text: raw });
  assert.equal(first.status, 200, `${JSON.stringify(first.data)} ${stderr.slice(-300)}`);
  assert.equal(inputs.length, 1);
  const spoken = inputs[0];
  for (const sym of ["#", "*", "`", "[", "]", "(", ")", "|", "---"]) {
    assert.ok(!spoken.includes(sym), `provider input should not contain ${sym}: ${spoken}`);
  }
  assert.ok(spoken.includes("标题") && spoken.includes("加粗") && spoken.includes("代码") && spoken.includes("链接"));
  assert.ok(spoken.includes("A，B") && spoken.includes("1，2"));

  // Same cleaned text from different markdown should hit the cache (no second provider call).
  const second = await api("POST", "/api/v1/tts/synthesize", { text: "标题\n加粗 和 代码 以及 链接\nA，B\n1，2" });
  assert.equal(second.status, 200);
  assert.equal(inputs.length, 1, "second request should be served from cache");

  const empty = await api("POST", "/api/v1/tts/synthesize", { text: "```\nconst x = 1;\n```" });
  assert.equal(empty.status, 400);
  assert.equal(empty.data.error.code, "EMPTY_SPEECH");
});
