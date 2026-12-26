import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VoiceRuntime } from "../plugins/tts/src/voice-runtime.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("A broken voice worker pipe fails the pending call instead of crashing the gateway", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-voice-worker-"));
  const scriptDir = join(dataDir, "scripts");
  const modelDir = join(dataDir, "model");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(modelDir, { recursive: true });
  // A stand-in worker (run by node) that reports ready and then keeps running, so the gateway
  // holds a live worker whose command pipe the test breaks below.
  writeFileSync(join(scriptDir, "voice_worker.py"), "process.stdout.write(JSON.stringify({ ready: true }) + '\\n');\nsetInterval(() => {}, 1000);\n");
  t.after(() => { runtime.dispose(); });
  t.after(async () => { await rm(dataDir, { recursive: true, force: true, maxRetries: 3 }); });

  const runtime = new VoiceRuntime(dataDir, () => ({}));
  Object.defineProperty(runtime, "scriptDir", { value: scriptDir });
  Object.defineProperty(runtime, "runtimePython", { get: () => process.execPath });
  runtime.ensureRuntimeReady = async () => {};

  const uncaught = [];
  const onUncaught = (e) => { uncaught.push(e); };
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  const entry = await runtime.ensureWorker("faster-whisper", modelDir);
  const call = runtime.workerCall("faster-whisper", modelDir, "transcribe", { wav: "x.wav" }, 4000);
  await sleep(100);
  // What the OS reports when the worker's end of the command pipe is gone.
  entry.child.stdin.emit("error", new Error("write EPIPE"));
  await assert.rejects(call, /本地语音引擎连接已断开/);
  await assert.rejects(runtime.workerCall("faster-whisper", modelDir, "transcribe", { wav: "y.wav" }, 4000), /本地语音引擎/);
  await sleep(300);

  assert.equal(uncaught.length, 0, `worker pipe error escaped as an uncaught exception: ${uncaught.map((e) => e?.message).join("; ")}`);
  assert.equal(entry.alive, false, "a worker with a broken pipe must not be reused");
  assert.equal(entry.child.exitCode !== null || entry.child.signalCode !== null, true, "a worker with a broken pipe must be stopped");
});
