import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
    async raw(method, path, body, headers = {}) {
      const h = { ...headers };
      if (cookie) h.cookie = cookie;
      const res = await fetch(base + path, { method, headers: h, body });
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString("utf8");
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, data, buf, headers: res.headers };
    },
  };
}

function encodeClientWsFrame(payload, opcode = 0x1) {
  const data = Buffer.from(payload);
  const mask = Buffer.from([1, 2, 3, 4]);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

async function openWs(port, cookie, callId, timeoutMs = 8000) {
  const socket = net.connect(port, "127.0.0.1");
  await new Promise((res, rej) => { socket.once("connect", res); socket.once("error", rej); });
  const key = Buffer.from("nexus-test-ws-key").toString("base64");
  socket.write(
    `GET /api/v1/realtime/ws?callId=${encodeURIComponent(callId)} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookie}\r\n\r\n`,
  );
  return await new Promise((resolveWs, rejectWs) => {
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const events = [];
    let waiter = null;
    const waiters = [];
    const timer = setTimeout(() => { cleanup(); rejectWs(new Error(`ws timeout; events=${JSON.stringify(events)}`)); }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); try { socket.destroy(); } catch { /* ignore */ } };
    const pushEvent = (ev) => {
      events.push(ev);
      if (waiter) { const w = waiter; waiter = null; w(ev); }
      while (waiters.length) {
        const w = waiters.shift();
        w();
      }
    };
    const parse = () => {
      while (true) {
        if (!upgraded) {
          const idx = buf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const head = buf.subarray(0, idx).toString("utf8");
          if (!head.startsWith("HTTP/1.1 101")) { cleanup(); rejectWs(new Error(`upgrade failed: ${head.slice(0, 200)}`)); return; }
          upgraded = true;
          buf = buf.subarray(idx + 4);
          resolveWs({
            sendJson: (obj) => socket.write(encodeClientWsFrame(JSON.stringify(obj))),
            nextEvent: (predicate, ms = 8000) => new Promise((res, rej) => {
              const found = events.find(predicate);
              if (found) { res(found); return; }
              const started = Date.now();
              const poll = setInterval(() => {
                const f = events.find(predicate);
                if (f) { clearInterval(poll); res(f); }
                else if (Date.now() - started > ms) { clearInterval(poll); rej(new Error(`event timeout; events=${JSON.stringify(events)}`)); }
              }, 20);
            }),
            events,
            close: cleanup,
          });
        }
        if (buf.length < 2) return;
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          try { pushEvent(JSON.parse(payload.toString("utf8"))); } catch { /* ignore */ }
        } else if (opcode === 0x8) {
          cleanup();
          return;
        }
      }
    };
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      parse();
    });
    socket.on("error", (err) => { clearTimeout(timer); rejectWs(err); });
  });
}

test("Queued speech gets a full idle window after playback and still respects the call limit", async (t) => {
  const { RealtimeService } = await import("../plugins/realtime/src/index.ts");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const start = new Date().toISOString();
  const call = { id: "c", scope: "chat", status: "active", started_at: start, last_activity_at: start };
  const ended = [];
  const service = Object.create(RealtimeService.prototype);
  service.ctx = {
    db: { all: () => [call], run: (_, at) => { call.last_activity_at = at; } },
    tts: { getRealtimeConfig: () => ({ maxCallMinutes: 2 }), getUserRealtimeIdleMinutes: () => 0.5 },
    chat: { hasActiveRun: () => false },
  };
  service.activeTurns = new Map();
  service.endCallInternal = async (_, reason) => ended.push(reason);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(10000);
    await service.checkTimeouts();
    service.touchCall(call.id);
  }
  t.mock.timers.tick(29999);
  await service.checkTimeouts();
  assert.deepEqual(ended, []);
  t.mock.timers.tick(2);
  await service.checkTimeouts();
  assert.deepEqual(ended, ["idle_timeout"]);
  t.mock.timers.tick(30000);
  service.touchCall(call.id);
  await service.checkTimeouts();
  assert.deepEqual(ended, ["idle_timeout", "max_duration"]);
});

test("Realtime voice/video call: personal STT/TTS, HTTP fallback, WebSocket, vision, recording and session lock", async (t) => {
  const mockPort = await freePort();
  const mockBase = `http://127.0.0.1:${mockPort}/v1`;
  const ttsInputs = [];
  const ttsVoices = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url === "/v1/audio/transcriptions" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        const raw = body.toString("utf8");
        const text = raw.includes("UTT_B") ? "第二条消息" : raw.includes("UTT_A") ? "第一条消息" : raw.includes("SHORT") ? "嗯" : "ping";
        res.end(JSON.stringify({ text }));
        return;
      }
      if (req.url === "/v1/audio/speech" && req.method === "POST") {
        let voice = "";
        try {
          const parsed = JSON.parse(body.toString("utf8"));
          ttsInputs.push(String(parsed.input || ""));
          voice = String(parsed.voice || "");
        } catch { /* ignore */ }
        ttsVoices.push(voice);
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(Buffer.from("ID3MOCK-TTS-AUDIO"));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let parsed = {};
        try { parsed = JSON.parse(body.toString("utf8")); } catch { /* ignore */ }
        const hasImage = (parsed.messages || []).some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          let closed = false;
          res.on("close", () => { closed = true; });
          const model = String(parsed.model || "");
          if (model === "mock-a" || model === "mock-b") {
            // mock-a answers slowly, mock-b quickly, so sequential and parallel group replies differ.
            const slow = model === "mock-a";
            const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
            const last = msgs.length ? String(msgs[msgs.length - 1].content || "") : "";
            const content = `${slow ? "甲慢回复完成" : "乙快回复完成"}${last.slice(0, 12)}。`;
            setTimeout(() => {
              if (closed) return;
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
              res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
              res.write("data: [DONE]\n\n");
              res.end();
            }, slow ? 450 : 40);
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "第一段内容" } }] })}\n\n`);
          setTimeout(() => {
            if (closed) return;
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "第二段内容" } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }, 2500);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: hasImage ? "画面里是一张测试图" : "mock reply" } }] }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
  });
  await new Promise((res) => mock.listen(mockPort, "127.0.0.1", res));

  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-phase25-"));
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
    await rm(dataDir, { recursive: true, force: true });
  });
  await waitFor(`${base}/api/v1/health`);
  const admin = makeClient(base);
  assert.equal((await admin.api("POST", "/api/v1/auth/login", { username: "admin", password: "admin12345" })).status, 200);

  // Mock LLM provider + echo agent configured to use it (vision follows the called agent's model).
  const provider = await admin.api("POST", "/api/v1/providers", {
    name: "mock-realtime-llm", baseUrl: mockBase, apiKey: "sk-test", models: ["mock-vl", "mock-a", "mock-b"], defaultModel: "mock-vl", scope: "system",
  });
  assert.equal(provider.status, 201, JSON.stringify(provider.data));
  const providerId = provider.data.provider.id;
  const agentRes = await admin.api("POST", "/api/v1/admin/agents", {
    id: "rt-echo", name: "Realtime Echo", kind: "local", scope: "system",
    config: { adapter: "echo", llmProviderId: providerId, llmModel: "mock-vl" },
  });
  assert.equal(agentRes.status, 201, JSON.stringify(agentRes.data));
  const slowAgent = await admin.api("POST", "/api/v1/admin/agents", {
    id: "rt-slow", name: "Realtime Slow", kind: "local", scope: "system",
    config: { adapter: "openai", llmProviderId: providerId, llmModel: "mock-vl" },
  });
  assert.equal(slowAgent.status, 201, JSON.stringify(slowAgent.data));
  for (const [id, name, model] of [["grp-a", "Group A", "mock-a"], ["grp-b", "Group B", "mock-b"]]) {
    const created = await admin.api("POST", "/api/v1/admin/agents", {
      id, name, kind: "local", scope: "system",
      config: { adapter: "openai", llmProviderId: providerId, llmModel: model },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
  }

  // Voice config catalog exists; personal settings expose STT/TTS APIs.
  // Hidden downloader temp folders must not be reported as a downloaded model.
  mkdirSync(join(dataDir, "voice-models", "faster-whisper-small", "._____temp"), { recursive: true });
  writeFileSync(join(dataDir, "voice-models", "faster-whisper-small", "._____temp", "partial.bin"), "partial");
  const voiceCfg = await admin.api("GET", "/api/v1/voice/config");
  assert.equal(voiceCfg.status, 200, JSON.stringify(voiceCfg.data));
  assert.ok(voiceCfg.data.models.some((m) => m.id === "faster-whisper-small"));
  assert.ok(voiceCfg.data.models.some((m) => m.id === "sensevoice-small"));
  assert.ok(voiceCfg.data.models.some((m) => m.id === "cosyvoice2-0.5b"));
  assert.equal(voiceCfg.data.models.find((m) => m.id === "faster-whisper-small").downloaded, false);
  assert.equal(typeof voiceCfg.data.runtime?.depsReady, "boolean");
  assert.equal(voiceCfg.data.personal.prefs.voiceSensitivity, 50);
  assert.equal(voiceCfg.data.personal.prefs.realtimeIdleMinutes, 3);
  assert.equal(voiceCfg.data.effective.tts.provider, "edge-tts");
  // A CosyVoice voice left in preferences must not be sent to Edge TTS as-is.
  await admin.api("PUT", "/api/v1/voice/preferences", { ttsProvider: "auto", ttsVoice: "中文女" });
  const sanitizedVoice = await admin.api("GET", "/api/v1/voice/config");
  assert.equal(sanitizedVoice.data.effective.tts.provider, "edge-tts");
  assert.equal(sanitizedVoice.data.effective.tts.voice, "zh-CN-XiaoxiaoNeural");
  assert.equal(sanitizedVoice.data.personal.prefs.ttsVoice, "");
  // A valid default voice chosen in Voice Models becomes the effective default used by realtime calls.
  await admin.api("PUT", "/api/v1/voice/preferences", { ttsProvider: "auto", ttsVoice: "zh-CN-YunxiNeural" });
  const defaultVoiceCfg = await admin.api("GET", "/api/v1/voice/config");
  assert.equal(defaultVoiceCfg.data.effective.tts.provider, "edge-tts");
  assert.equal(defaultVoiceCfg.data.effective.tts.voice, "zh-CN-YunxiNeural");
  // Selecting SenseVoice with an old faster-whisper model id must resolve to the SenseVoice model.
  await admin.api("PUT", "/api/v1/voice/preferences", { sttProvider: "sensevoice", localAsrProvider: "sensevoice", localAsrModel: "faster-whisper-small" });
  const mismatchCfg = await admin.api("GET", "/api/v1/voice/config");
  assert.equal(mismatchCfg.data.effective.stt.provider, "sensevoice");
  assert.equal(mismatchCfg.data.effective.stt.model, "sensevoice-small");
  // Base URLs entered with a full /audio/speech suffix are normalized instead of producing doubled paths.
  const normTts = await admin.api("PUT", "/api/v1/admin/tts", {
    defaultProvider: "edge-tts",
    openai: { enabled: true, baseUrl: `${mockBase}/audio/speech`, model: "tts-1", voice: "alloy", apiKey: "sk-global" },
  });
  assert.equal(normTts.status, 200, JSON.stringify(normTts.data));
  assert.equal(normTts.data.config.openai.baseUrl, mockBase);
  const globalSynth = await admin.api("POST", "/api/v1/tts/synthesize", { text: "global tts path test", provider: "openai-tts" });
  assert.equal(globalSynth.status, 200, JSON.stringify(globalSynth.data));
  const pref = await admin.api("PUT", "/api/v1/voice/preferences", {
    ttsProvider: "personal-tts",
    ttsVoice: "alloy",
    sttProvider: "personal-stt",
    voiceSensitivity: 80,
    realtimeIdleMinutes: 5,
    realtimeRecordingEnabled: true,
    ttsApi: { enabled: true, baseUrl: mockBase, model: "tts-1", voice: "alloy", apiKey: "sk-tts" },
    sttApi: { enabled: true, baseUrl: mockBase, model: "whisper-1", language: "zh", apiKey: "sk-stt" },
  });
  assert.equal(pref.status, 200, JSON.stringify(pref.data));
  assert.equal(pref.data.personal.prefs.voiceSensitivity, 80);
  assert.equal(pref.data.personal.prefs.realtimeIdleMinutes, 5);
  assert.equal(pref.data.effective.tts.provider, "personal-tts");
  assert.equal(pref.data.effective.stt.provider, "personal-stt");

  // Standalone TTS/STT test endpoints use personal APIs.
  const synth = await admin.api("POST", "/api/v1/tts/synthesize", { text: "你好" });
  assert.equal(synth.status, 200, JSON.stringify(synth.data));
  const sttTest = await admin.raw("POST", "/api/v1/voice/stt-test", Buffer.from("FAKE-AUDIO"), { "content-type": "audio/webm" });
  assert.equal(sttTest.status, 200);
  assert.equal(sttTest.data.ok, true);
  assert.equal(sttTest.data.text, "ping");

  const session = await admin.api("POST", "/api/v1/chat/sessions", { agentId: "rt-echo" });
  assert.equal(session.status, 201, JSON.stringify(session.data));
  const sid = session.data.session.id;

  const started = await admin.api("POST", "/api/v1/realtime/calls", { scope: "chat", targetId: sid });
  assert.equal(started.status, 201, `${JSON.stringify(started.data)} STDERR=${stderr.slice(-1500)}`);
  const callId = started.data.call.id;
  assert.equal(started.data.call.recordingEnabled, true);
  assert.equal(started.data.call.voiceProvider, "personal-tts");
  assert.equal(started.data.call.voiceId, "alloy");

  // Session text input is locked while call is active.
  const locked = await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "text during call" });
  assert.equal(locked.status, 409);
  assert.equal(locked.data.error.code, "REALTIME_CALL_ACTIVE");

  // HTTP fallback: upload a frame, then an utterance; stream NDJSON events.
  const frameUp = await admin.raw("POST", `/api/v1/realtime/calls/${callId}/frame`, Buffer.from("FAKE-JPEG"), { "content-type": "image/jpeg" });
  assert.equal(frameUp.status, 200);
  const utt = await fetch(`${base}/api/v1/realtime/calls/${callId}/utterance`, {
    method: "POST", headers: { cookie: admin.cookie, "content-type": "audio/webm" }, body: Buffer.from("FAKE-AUDIO"),
  });
  assert.equal(utt.status, 200);
  const ndjson = await utt.text();
  const events = ndjson.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  assert.ok(events.some((e) => e.type === "transcript" && e.text === "ping"), JSON.stringify(events));
  assert.ok(events.some((e) => e.type === "assistant_delta" || e.type === "assistant_message"), JSON.stringify(events));
  const assistantMsg = events.find((e) => e.type === "assistant_message");
  assert.ok(assistantMsg, JSON.stringify(events));
  assert.ok(String(assistantMsg.text).includes("Echo"), String(assistantMsg.text));
  assert.ok(String(assistantMsg.text).includes("画面里是一张测试图"), "vision description should be injected into agent prompt");
  assert.ok(events.some((e) => e.type === "audio" && e.data), JSON.stringify(events));
  const chatAudio = events.filter((e) => e.type === "audio" && e.data);
  assert.ok(chatAudio.every((e) => e.agentId === "rt-echo" && e.agentName), JSON.stringify(chatAudio.slice(0, 2)));
  assert.ok(events.some((e) => e.type === "turn_end" && e.status === "done"), JSON.stringify(events));

  // Noise transcribed as a filler syllable is ignored and never starts a turn / interrupts the agent.
  const noiseUtt = await fetch(`${base}/api/v1/realtime/calls/${callId}/utterance`, {
    method: "POST", headers: { cookie: admin.cookie, "content-type": "audio/webm" }, body: Buffer.from("SHORT-NOISE"),
  });
  assert.equal(noiseUtt.status, 200);
  const noiseEvents = (await noiseUtt.text()).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  assert.ok(noiseEvents.some((e) => e.type === "noise_ignored"), JSON.stringify(noiseEvents));
  assert.ok(!noiseEvents.some((e) => e.type === "turn_start" || e.type === "interrupted"), JSON.stringify(noiseEvents));

  // Messages from realtime call are persisted in the chat session (clean user transcript, no injected vision prompt).
  const detail = await admin.api("GET", `/api/v1/chat/sessions/${sid}`);
  const userMsg = detail.data.messages.find((m) => m.role === "user" && (m.content || []).some((b) => b.type === "text" && b.text === "ping"));
  assert.ok(userMsg, JSON.stringify(detail.data.messages));
  assert.ok(detail.data.messages.some((m) => m.role === "assistant" && (m.content || []).some((b) => b.type === "text" && String(b.text).includes("Echo"))));

  // Switching the call voice must apply to the next spoken reply (and invalid voices must be normalized).
  const badEdgeVoice = await admin.api("PATCH", `/api/v1/realtime/calls/${callId}`, { voiceProvider: "edge-tts", voice: "中文女" });
  assert.equal(badEdgeVoice.status, 200, JSON.stringify(badEdgeVoice.data));
  assert.equal(badEdgeVoice.data.call.voiceProvider, "edge-tts");
  assert.equal(badEdgeVoice.data.call.voiceId, "zh-CN-XiaoxiaoNeural");
  if (voiceCfg.data.runtime?.cosyvoiceAvailable === false) {
    const noCosy = await admin.api("PATCH", `/api/v1/realtime/calls/${callId}`, { voiceProvider: "cosyvoice", voice: "中文男" });
    assert.equal(noCosy.status, 200, JSON.stringify(noCosy.data));
    assert.equal(noCosy.data.call.voiceProvider, "edge-tts");
    assert.equal(noCosy.data.call.voiceId, "zh-CN-XiaoxiaoNeural");
  }
  const voicePatch = await admin.api("PATCH", `/api/v1/realtime/calls/${callId}`, { voiceProvider: "personal-tts", voice: "nova" });
  assert.equal(voicePatch.status, 200, JSON.stringify(voicePatch.data));
  assert.equal(voicePatch.data.call.voiceId, "nova");
  const voiceMark = ttsVoices.length;

  // WebSocket path works too.
  const ws = await openWs(port, admin.cookie, callId);
  try {
    await ws.nextEvent((e) => e.type === "hello");
    ws.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const wsEnd = await ws.nextEvent((e) => e.type === "turn_end");
    assert.equal(wsEnd.status, "done", JSON.stringify(ws.events));
    assert.ok(ws.events.some((e) => e.type === "transcript" && e.text === "ping"));
    assert.ok(ws.events.some((e) => e.type === "audio" && e.data));
    // A turn can be over on the server while the client still plays queued audio.
    const lastActivity = async () => Date.parse((await admin.api("GET", `/api/v1/realtime/calls/${callId}`)).data.call.lastActivityAt);
    const afterTurn = await lastActivity();
    await sleep(25);
    ws.sendJson({ type: "playback" });
    ws.sendJson({ type: "ping" });
    await ws.nextEvent((e) => e.type === "pong");
    const playing = await lastActivity();
    assert.ok(playing > afterTurn);
    await sleep(25);
    assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${callId}/playback`)).status, 200);
    assert.ok(await lastActivity() > playing);
  } finally {
    ws.close();
  }
  assert.ok(ttsVoices.slice(voiceMark).includes("nova"), `expected switched voice, got ${JSON.stringify(ttsVoices.slice(voiceMark))}`);

  // Recording upload + private download.
  const recUp = await admin.raw("POST", `/api/v1/realtime/calls/${callId}/recordings`, Buffer.from("MOCK-WEBM-RECORDING"), {
    "content-type": "video/webm", "x-recording-mime": "video/webm;codecs=vp8,opus", "x-recording-ext": "webm",
  });
  assert.equal(recUp.status, 201, JSON.stringify(recUp.data));
  const recId = recUp.data.recording.id;
  const recDown = await admin.raw("GET", `/api/v1/realtime/recordings/${recId}`);
  assert.equal(recDown.status, 200);
  assert.equal(recDown.buf.toString("utf8"), "MOCK-WEBM-RECORDING");

  // End call releases session lock and keeps recordings listed.
  const ended = await admin.api("POST", `/api/v1/realtime/calls/${callId}/end`);
  assert.equal(ended.status, 200);
  const activeAfter = await admin.api("GET", `/api/v1/realtime/calls/active?scope=chat&targetId=${sid}`);
  assert.equal(activeAfter.data.call, null);
  const callAfter = await admin.api("GET", `/api/v1/realtime/calls/${callId}`);
  assert.equal(callAfter.data.call.status, "ended");
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${callId}/playback`)).status, 409);
  assert.equal(callAfter.data.recordings.length, 1);
  const afterMsg = await admin.api("POST", `/api/v1/chat/sessions/${sid}/messages`, { content: "after call" });
  assert.equal(afterMsg.status, 201, JSON.stringify(afterMsg.data));
  await sleep(300);

  // Group chat realtime: selected agent only; transcript written to group; group locked during call.
  const group = await admin.api("POST", "/api/v1/groups", { title: "Realtime Group", mode: "sequential", shareContext: true, members: [{ type: "agent", id: "rt-echo" }] });
  assert.equal(group.status, 201, JSON.stringify(group.data));
  const gid = group.data.group.group.id;
  const gCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "group", targetId: gid, agentId: "rt-echo" });
  assert.equal(gCall.status, 201, JSON.stringify(gCall.data));
  const gCallId = gCall.data.call.id;
  const gLocked = await admin.api("POST", `/api/v1/groups/${gid}/messages`, { content: "locked text" });
  assert.equal(gLocked.status, 409);
  const gUtt = await fetch(`${base}/api/v1/realtime/calls/${gCallId}/utterance`, {
    method: "POST", headers: { cookie: admin.cookie, "content-type": "audio/webm" }, body: Buffer.from("FAKE-AUDIO"),
  });
  assert.equal(gUtt.status, 200);
  const gText = await gUtt.text();
  const gEvents = gText.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  assert.ok(gEvents.some((e) => e.type === "turn_end" && e.status === "done"), JSON.stringify(gEvents));
  const gDetail = await admin.api("GET", `/api/v1/groups/${gid}`);
  assert.ok(gDetail.data.messages.some((m) => m.senderType === "user" && (m.content || []).some((b) => b.type === "text" && b.text === "ping")));
  assert.ok(gDetail.data.messages.some((m) => m.senderType === "agent" && (m.content || []).some((b) => b.type === "text" && String(b.text).includes("Echo"))));
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${gCallId}/end`)).status, 200);

  // Group call runs all member agents: sequential follows member order, parallel speaks actual completion order.
  const seqGroup = await admin.api("POST", "/api/v1/groups", {
    title: "Group Sequential Call", mode: "sequential", shareContext: false,
    members: [{ type: "agent", id: "grp-a" }, { type: "agent", id: "grp-b" }],
  });
  assert.equal(seqGroup.status, 201, JSON.stringify(seqGroup.data));
  const seqGid = seqGroup.data.group.group.id;
  const seqGroupCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "group", targetId: seqGid });
  assert.equal(seqGroupCall.status, 201, JSON.stringify(seqGroupCall.data));
  const seqGroupCallId = seqGroupCall.data.call.id;
  const seqTtsStart = ttsInputs.length;
  const seqUtt = await fetch(`${base}/api/v1/realtime/calls/${seqGroupCallId}/utterance`, {
    method: "POST", headers: { cookie: admin.cookie, "content-type": "audio/webm" }, body: Buffer.from("FAKE-AUDIO"),
  });
  assert.equal(seqUtt.status, 200);
  const seqEvents = (await seqUtt.text()).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const seqMsg = seqEvents.find((e) => e.type === "assistant_message");
  assert.ok(seqMsg, JSON.stringify(seqEvents));
  assert.deepEqual((seqMsg.replies || []).map((r) => r.agentId), ["grp-a", "grp-b"], JSON.stringify(seqMsg.replies));
  const seqAudio = seqEvents.filter((e) => e.type === "audio" && e.data);
  assert.ok(seqAudio.length > 0 && seqAudio.every((e) => e.agentId && e.agentName && e.replyId), JSON.stringify(seqAudio.slice(0, 2)));
  assert.equal(seqAudio[0].agentId, "grp-a");
  assert.equal(seqAudio[seqAudio.length - 1].agentId, "grp-b");
  assert.ok(seqEvents.some((e) => e.type === "turn_end" && e.status === "done"), JSON.stringify(seqEvents));
  const seqTts = ttsInputs.slice(seqTtsStart);
  const seqIdxA = seqTts.findIndex((t) => t.includes("甲"));
  const seqIdxB = seqTts.findIndex((t) => t.includes("乙"));
  assert.ok(seqIdxA >= 0 && seqIdxB >= 0, JSON.stringify(seqTts));
  assert.ok(seqIdxA < seqIdxB, `sequential group speech should follow member order: ${JSON.stringify(seqTts)}`);
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${seqGroupCallId}/end`)).status, 200);

  const parGroup = await admin.api("POST", "/api/v1/groups", {
    title: "Group Parallel Call", mode: "parallel", shareContext: false,
    members: [{ type: "agent", id: "grp-a" }, { type: "agent", id: "grp-b" }],
  });
  assert.equal(parGroup.status, 201, JSON.stringify(parGroup.data));
  const parGid = parGroup.data.group.group.id;
  const parGroupCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "group", targetId: parGid });
  assert.equal(parGroupCall.status, 201, JSON.stringify(parGroupCall.data));
  const parGroupCallId = parGroupCall.data.call.id;
  const parTtsStart = ttsInputs.length;
  const parUtt = await fetch(`${base}/api/v1/realtime/calls/${parGroupCallId}/utterance`, {
    method: "POST", headers: { cookie: admin.cookie, "content-type": "audio/webm" }, body: Buffer.from("UTT_B"),
  });
  assert.equal(parUtt.status, 200);
  const parEvents = (await parUtt.text()).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const parMsg = parEvents.find((e) => e.type === "assistant_message");
  assert.ok(parMsg, JSON.stringify(parEvents));
  assert.deepEqual((parMsg.replies || []).map((r) => r.agentId), ["grp-b", "grp-a"], JSON.stringify(parMsg.replies));
  assert.ok(parEvents.some((e) => e.type === "turn_end" && e.status === "done"), JSON.stringify(parEvents));
  const parTts = ttsInputs.slice(parTtsStart);
  const parIdxA = parTts.findIndex((t) => t.includes("甲"));
  const parIdxB = parTts.findIndex((t) => t.includes("乙"));
  assert.ok(parIdxA >= 0 && parIdxB >= 0, JSON.stringify(parTts));
  assert.ok(parIdxB < parIdxA, `parallel group speech should follow actual reply order: ${JSON.stringify(parTts)}`);
  const parDetail = await admin.api("GET", `/api/v1/realtime/calls/${parGroupCallId}`);
  assert.deepEqual((parDetail.data.turns?.[0]?.replies || []).map((r) => r.agentId), ["grp-b", "grp-a"]);
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${parGroupCallId}/end`)).status, 200);

  // Group call multi-user: another group member joins, speaks, receives shared events and relays video frames.
  const caller2Res = await admin.api("POST", "/api/v1/users", { username: "caller2", password: "caller2pass", displayName: "Caller Two" });
  assert.equal(caller2Res.status, 201, JSON.stringify(caller2Res.data));
  const caller2Id = caller2Res.data.user.id;
  assert.equal((await admin.api("PUT", `/api/v1/users/${caller2Id}/agents`, { agentIds: ["grp-a", "grp-b"] })).status, 200);
  const caller2 = makeClient(base);
  assert.equal((await caller2.api("POST", "/api/v1/auth/login", { username: "caller2", password: "caller2pass" })).status, 200);
  assert.equal((await caller2.api("PUT", "/api/v1/voice/preferences", {
    ttsProvider: "personal-tts", ttsVoice: "alloy", sttProvider: "personal-stt",
    ttsApi: { enabled: true, baseUrl: mockBase, model: "tts-1", voice: "alloy", apiKey: "sk-tts" },
    sttApi: { enabled: true, baseUrl: mockBase, model: "whisper-1", language: "zh", apiKey: "sk-stt" },
  })).status, 200);
  const muGroup = await admin.api("POST", "/api/v1/groups", {
    title: "Multi User Call", mode: "sequential", shareContext: false,
    members: [{ type: "agent", id: "grp-b" }],
  });
  assert.equal(muGroup.status, 201, JSON.stringify(muGroup.data));
  const muGid = muGroup.data.group.group.id;
  assert.equal((await admin.api("POST", `/api/v1/groups/${muGid}/members`, { type: "user", id: caller2Id })).status, 201);
  const muCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "group", targetId: muGid });
  assert.equal(muCall.status, 201, JSON.stringify(muCall.data));
  const muCallId = muCall.data.call.id;
  const activeForOther = await caller2.api("GET", `/api/v1/realtime/calls/active?scope=group&targetId=${muGid}`);
  assert.equal(activeForOther.data.call.isOwner, false);
  assert.equal(activeForOther.data.call.canJoin, true);
  const joinRes = await caller2.api("POST", `/api/v1/realtime/calls/${muCallId}/join`);
  assert.equal(joinRes.status, 200, JSON.stringify(joinRes.data));
  assert.equal(joinRes.data.participants.filter((p) => p.status === "active").length, 2);
  const adminMuWs = await openWs(port, admin.cookie, muCallId);
  const caller2Ws = await openWs(port, caller2.cookie, muCallId);
  try {
    await adminMuWs.nextEvent((e) => e.type === "hello");
    await caller2Ws.nextEvent((e) => e.type === "hello");
    caller2Ws.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const muEnd = await adminMuWs.nextEvent((e) => e.type === "turn_end" && e.status === "done", 10000);
    assert.equal(muEnd.status, "done", JSON.stringify(adminMuWs.events));
    assert.ok(adminMuWs.events.some((e) => e.type === "participant_audio" && e.userId === caller2Id), JSON.stringify(adminMuWs.events));
    assert.ok(adminMuWs.events.some((e) => e.type === "transcript" && e.userId === caller2Id && e.text === "ping"), JSON.stringify(adminMuWs.events));
    assert.ok(adminMuWs.events.some((e) => e.type === "audio" && e.data), JSON.stringify(adminMuWs.events));
    caller2Ws.sendJson({ type: "video_frame", mime: "image/jpeg", data: "AAAA" });
    const frameEv = await adminMuWs.nextEvent((e) => e.type === "participant_frame" && e.userId === caller2Id, 3000);
    assert.equal(frameEv.data, "AAAA");
    const muDetail = await admin.api("GET", `/api/v1/groups/${muGid}`);
    assert.ok(muDetail.data.messages.some((m) => m.senderType === "user" && m.senderId === caller2Id && (m.content || []).some((b) => b.type === "text" && b.text === "ping")));
    // Non-owner hangup leaves the shared call without ending it for the owner.
    assert.equal((await caller2.api("POST", `/api/v1/realtime/calls/${muCallId}/end`)).status, 200);
    const stillActive = await admin.api("GET", `/api/v1/realtime/calls/active?scope=group&targetId=${muGid}`);
    assert.equal(stillActive.data.call?.id, muCallId);
  } finally {
    adminMuWs.close();
    caller2Ws.close();
  }
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${muCallId}/end`)).status, 200);

  const room = await admin.api("POST", "/api/v1/groups", { title: "Two humans", members: [{ type: "user", id: caller2Id }] });
  const roomId = room.data.group.group.id;
  const meeting = await admin.api("POST", "/api/v1/realtime/calls", { scope: "group", targetId: roomId });
  assert.equal(meeting.status, 201, JSON.stringify(meeting.data));
  assert.equal(meeting.data.call.agentId, "");
  const mid = meeting.data.call.id;
  const invites = async client => (await client.api("GET", "/api/v1/realtime/invitations")).data.calls.map(c => c.id);
  assert.deepEqual(await invites(admin), []);
  assert.deepEqual(await invites(caller2), [mid]);
  assert.equal((await caller2.api("POST", `/api/v1/realtime/calls/${mid}/join`)).status, 200);
  assert.deepEqual(await invites(caller2), []);
  const host = await openWs(port, admin.cookie, mid);
  const guest = await openWs(port, caller2.cookie, mid);
  try {
    await guest.nextEvent(e => e.type === "hello");
    const data = Buffer.alloc(1364, 7).toString("base64");
    guest.sendJson({ type: "conference_audio", userId: "fake", data, ts: 1234 });
    host.sendJson({ type: "conference_audio", data, ts: 4567 });
    const packet = await host.nextEvent(e => e.type === "conference_audio");
    assert.equal(packet.userId, caller2Id);
    assert.equal(packet.data, data);
    assert.equal(packet.ts, 1234);
    assert.equal((await guest.nextEvent(e => e.type === "conference_audio")).ts, 4567);
    guest.sendJson({ type: "camera", enabled: true });
    guest.sendJson({ type: "video_frame", ts: 1250, data: "YWJj" });
    assert.equal((await host.nextEvent(e => e.type === "participant_frame")).ts, 1250);
    guest.sendJson({ type: "utterance", liveAudio: true, data, audio: data });
    guest.sendJson({ type: "camera", enabled: false });
    await host.nextEvent(e => e.type === "participants" && e.participants.some(p => p.userId === caller2Id && !p.cameraEnabled));
    assert.ok(!host.events.some(e => ["turn_start", "participant_audio", "transcript"].includes(e.type)));
    await caller2.api("POST", `/api/v1/realtime/calls/${mid}/end`);
    assert.deepEqual(await invites(caller2), []);
    await admin.api("POST", `/api/v1/realtime/calls/${mid}/end`);
    await host.nextEvent(e => e.type === "call_end");
  } finally { host.close(); guest.close(); }

  // Barge-in: user speech during agent reply aborts the current run, and the next utterance starts a new
  // turn immediately even while the old agent run is still winding down (no 409 / multi-second wait).
  const slowSession = await admin.api("POST", "/api/v1/chat/sessions", { agentId: "rt-slow" });
  const slowSid = slowSession.data.session.id;
  const slowCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "chat", targetId: slowSid });
  assert.equal(slowCall.status, 201, JSON.stringify(slowCall.data));
  const slowCallId = slowCall.data.call.id;
  const slowWs = await openWs(port, admin.cookie, slowCallId);
  try {
    await slowWs.nextEvent((e) => e.type === "hello");
    slowWs.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const firstStart = await slowWs.nextEvent((e) => e.type === "turn_start");
    await slowWs.nextEvent((e) => e.type === "assistant_delta" && String(e.delta).includes("第一段内容"));
    const bargeAt = Date.now();
    slowWs.sendJson({ type: "barge" });
    slowWs.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const nextStart = await slowWs.nextEvent((e) => e.type === "turn_start" && e.turnId !== firstStart.turnId, 3000);
    const bargeToNextTurn = Date.now() - bargeAt;
    assert.ok(bargeToNextTurn < 1500, `new turn should start immediately after barge, took ${bargeToNextTurn}ms: ${JSON.stringify(slowWs.events)}`);
    const abortedEnd = await slowWs.nextEvent((e) => e.type === "turn_end" && e.turnId === firstStart.turnId, 2000);
    assert.equal(abortedEnd.status, "aborted", JSON.stringify(slowWs.events));
    assert.ok(String(abortedEnd.text).includes("第一段内容"), String(abortedEnd.text));
    assert.ok(!String(abortedEnd.text).includes("第二段内容"), String(abortedEnd.text));
    const nextEnd = await slowWs.nextEvent((e) => e.type === "turn_end" && e.turnId === nextStart.turnId, 10000);
    assert.equal(nextEnd.status, "done", JSON.stringify(slowWs.events));
    assert.ok(!slowWs.events.some((e) => e.type === "error"), JSON.stringify(slowWs.events));
  } finally {
    slowWs.close();
  }
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${slowCallId}/end`)).status, 200);

  // Group barge-in: interrupting a group reply aborts all member agents and starts the next turn immediately.
  const slowGroup = await admin.api("POST", "/api/v1/groups", {
    title: "Group Barge Call", mode: "sequential", shareContext: false,
    members: [{ type: "agent", id: "rt-slow" }],
  });
  assert.equal(slowGroup.status, 201, JSON.stringify(slowGroup.data));
  const slowGid = slowGroup.data.group.group.id;
  const slowGCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "group", targetId: slowGid });
  assert.equal(slowGCall.status, 201, JSON.stringify(slowGCall.data));
  const slowGCallId = slowGCall.data.call.id;
  const slowGWs = await openWs(port, admin.cookie, slowGCallId);
  try {
    await slowGWs.nextEvent((e) => e.type === "hello");
    slowGWs.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const firstStart = await slowGWs.nextEvent((e) => e.type === "turn_start");
    await slowGWs.nextEvent((e) => e.type === "assistant_delta" && String(e.delta).includes("第一段内容"));
    const bargeAt = Date.now();
    slowGWs.sendJson({ type: "barge" });
    slowGWs.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const nextStart = await slowGWs.nextEvent((e) => e.type === "turn_start" && e.turnId !== firstStart.turnId, 3000);
    assert.ok(Date.now() - bargeAt < 1500, `group new turn should start immediately after barge: ${JSON.stringify(slowGWs.events)}`);
    const abortedEnd = await slowGWs.nextEvent((e) => e.type === "turn_end" && e.turnId === firstStart.turnId, 2000);
    assert.equal(abortedEnd.status, "aborted", JSON.stringify(slowGWs.events));
    assert.ok(!String(abortedEnd.text).includes("第二段内容"), String(abortedEnd.text));
    const nextEnd = await slowGWs.nextEvent((e) => e.type === "turn_end" && e.turnId === nextStart.turnId, 10000);
    assert.equal(nextEnd.status, "done", JSON.stringify(slowGWs.events));
    assert.ok(!slowGWs.events.some((e) => e.type === "error"), JSON.stringify(slowGWs.events));
  } finally {
    slowGWs.close();
  }
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${slowGCallId}/end`)).status, 200);

  // Consecutive voice inputs: newer utterance sequence supersedes older pending input (latest wins).
  const seqSession = await admin.api("POST", "/api/v1/chat/sessions", { agentId: "rt-echo" });
  const seqSid = seqSession.data.session.id;
  const seqCall = await admin.api("POST", "/api/v1/realtime/calls", { scope: "chat", targetId: seqSid });
  assert.equal(seqCall.status, 201, JSON.stringify(seqCall.data));
  const seqCallId = seqCall.data.call.id;
  const seqWs = await openWs(port, admin.cookie, seqCallId);
  try {
    await seqWs.nextEvent((e) => e.type === "hello");
    seqWs.sendJson({ type: "utterance", audio: Buffer.from("UTT_A").toString("base64"), mime: "audio/webm", seq: 1 });
    seqWs.sendJson({ type: "utterance", audio: Buffer.from("UTT_B").toString("base64"), mime: "audio/webm", seq: 2 });
    const seqEnd = await seqWs.nextEvent((e) => e.type === "turn_end", 5000);
    assert.equal(seqEnd.status, "done", JSON.stringify(seqWs.events));
    assert.ok(seqWs.events.some((e) => e.type === "transcript" && e.text === "第二条消息"), JSON.stringify(seqWs.events));
    assert.ok(!seqWs.events.some((e) => e.type === "transcript" && e.text === "第一条消息"), JSON.stringify(seqWs.events));
  } finally {
    seqWs.close();
  }
  assert.equal((await admin.api("POST", `/api/v1/realtime/calls/${seqCallId}/end`)).status, 200);

  assert.ok(stderr.length >= 0);
});
