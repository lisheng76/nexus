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

test("Realtime voice/video call: personal STT/TTS, HTTP fallback, WebSocket, vision, recording and session lock", async (t) => {
  const mockPort = await freePort();
  const mockBase = `http://127.0.0.1:${mockPort}/v1`;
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
    name: "mock-realtime-llm", baseUrl: mockBase, apiKey: "sk-test", models: ["mock-vl"], defaultModel: "mock-vl", scope: "system",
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
  assert.equal(voiceCfg.data.effective.tts.provider, "edge-tts");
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
    realtimeRecordingEnabled: true,
    ttsApi: { enabled: true, baseUrl: mockBase, model: "tts-1", voice: "alloy", apiKey: "sk-tts" },
    sttApi: { enabled: true, baseUrl: mockBase, model: "whisper-1", language: "zh", apiKey: "sk-stt" },
  });
  assert.equal(pref.status, 200, JSON.stringify(pref.data));
  assert.equal(pref.data.personal.prefs.voiceSensitivity, 80);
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
  assert.ok(events.some((e) => e.type === "turn_end" && e.status === "done"), JSON.stringify(events));

  // Messages from realtime call are persisted in the chat session (clean user transcript, no injected vision prompt).
  const detail = await admin.api("GET", `/api/v1/chat/sessions/${sid}`);
  const userMsg = detail.data.messages.find((m) => m.role === "user" && (m.content || []).some((b) => b.type === "text" && b.text === "ping"));
  assert.ok(userMsg, JSON.stringify(detail.data.messages));
  assert.ok(detail.data.messages.some((m) => m.role === "assistant" && (m.content || []).some((b) => b.type === "text" && String(b.text).includes("Echo"))));

  // WebSocket path works too.
  const ws = await openWs(port, admin.cookie, callId);
  try {
    await ws.nextEvent((e) => e.type === "hello");
    ws.sendJson({ type: "utterance", audio: Buffer.from("FAKE-AUDIO").toString("base64"), mime: "audio/webm" });
    const wsEnd = await ws.nextEvent((e) => e.type === "turn_end");
    assert.equal(wsEnd.status, "done", JSON.stringify(ws.events));
    assert.ok(ws.events.some((e) => e.type === "transcript" && e.text === "ping"));
    assert.ok(ws.events.some((e) => e.type === "audio" && e.data));
  } finally {
    ws.close();
  }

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
