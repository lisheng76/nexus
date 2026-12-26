// Encode raw PCM (s16le, 16kHz, mono) into WeChat SILK voice bytes.
// Usage: node encode_silk.mjs --input pcm.bin --out out.silk [--sample-rate 16000]
import { readFileSync, writeFileSync } from "node:fs";
import { encode } from "silk-wasm";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const input = arg("input", "");
const out = arg("out", "");
const sampleRate = Number(arg("sample-rate", "16000"));
if (!input || !out) {
  console.log(JSON.stringify({ ok: false, error: "input and out are required" }));
  process.exit(0);
}
try {
  const pcm = readFileSync(input);
  const res = await encode(pcm, sampleRate);
  writeFileSync(out, Buffer.from(res.data));
  console.log(JSON.stringify({ ok: true, file: out, durationMs: Math.round(res.duration) }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
}
