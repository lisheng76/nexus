import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Context, Service } from "@deepseek-ai/cordis";
import type { UserPublic } from "@nexus/contracts";
import {
  HttpError,
  asString,
  decryptSecret,
  encryptSecret,
  isRecord,
  loadMasterKey,
  newId,
  nowIso,
  type HttpServer,
  type RouteContext,
} from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";import { VoiceRuntime, VOICE_MODELS, type VoiceRuntimeConfig } from "./voice-runtime";

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
  requireManager(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

export const EDGE_VOICES = [
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓（中文女声，默认）", language: "zh-CN", provider: "edge-tts" },
  { id: "zh-CN-XiaoyiNeural", label: "晓伊（中文女声）", language: "zh-CN", provider: "edge-tts" },
  { id: "zh-CN-YunxiNeural", label: "云希（中文男声）", language: "zh-CN", provider: "edge-tts" },
  { id: "zh-CN-YunjianNeural", label: "云健（中文男声）", language: "zh-CN", provider: "edge-tts" },
  { id: "zh-CN-YunyangNeural", label: "云扬（中文男声）", language: "zh-CN", provider: "edge-tts" },
  { id: "en-US-AriaNeural", label: "Aria (English female)", language: "en-US", provider: "edge-tts" },
  { id: "en-US-GuyNeural", label: "Guy (English male)", language: "en-US", provider: "edge-tts" },
];
const EDGE_VOICE_IDS = new Set(EDGE_VOICES.map((v) => v.id));
const COSYVOICE_VOICES = ["中文女", "中文男", "英文女", "英文男", "日语男", "粤语女"];

export interface TtsConfig {
  defaultProvider: "edge-tts" | "openai-tts";
  edgeTts: { command: string; proxy: string; defaultVoice: string };
  openai: { enabled: boolean; baseUrl: string; apiKeyEncrypted: string; model: string; voice: string };
}

export interface VoiceApiConfig {
  enabled: boolean;
  baseUrl: string;
  apiKeyEncrypted: string;
  model: string;
  voice: string;
  language: string;
  timeoutMs: number;
}

export interface VoiceGlobalConfig {
  stt: VoiceApiConfig;
  realtime: {
    maxCallMinutes: number;
    idleMinutes: number;
    recordingPolicy: "user" | "forced-off";
    allowUserCustomApis: boolean;
  };
  models: {
    dir: string;
    proxy: string;
    pythonPath: string;
    cosyvoiceRepoDir: string;
  };
}

export interface UserVoiceData {
  tts: VoiceApiConfig;
  stt: VoiceApiConfig;
}

export interface RealtimeVoiceConfig {
  maxCallMinutes: number;
  idleMinutes: number;
  recordingPolicy: "user" | "forced-off";
  allowUserCustomApis: boolean;
}

function defaultTtsProxy(): string {
  const env = process.env.NEXUS_TTS_PROXY;
  if (env !== undefined) return env.trim();
  // The local Clash proxy is a Windows-dev convenience only; other hosts should go direct by default.
  return process.platform === "win32" ? "http://127.0.0.1:7897" : "";
}

const DEFAULT_CONFIG: TtsConfig = {
  defaultProvider: "edge-tts",
  edgeTts: { command: "edge-tts", proxy: defaultTtsProxy(), defaultVoice: "zh-CN-XiaoxiaoNeural" },
  openai: { enabled: false, baseUrl: "", apiKeyEncrypted: "", model: "tts-1", voice: "alloy" },
};

function defaultVoiceApi(): VoiceApiConfig {
  return { enabled: false, baseUrl: "", apiKeyEncrypted: "", model: "", voice: "", language: "", timeoutMs: 60000 };
}

function defaultVoiceConfig(dataDir: string): VoiceGlobalConfig {
  return {
    stt: { ...defaultVoiceApi(), model: "whisper-1", language: "zh" },
    realtime: { maxCallMinutes: 30, idleMinutes: 3, recordingPolicy: "user", allowUserCustomApis: true },
    models: { dir: join(dataDir, "voice-models"), proxy: process.env.NEXUS_TTS_PROXY !== undefined ? (process.env.NEXUS_TTS_PROXY || "") : defaultTtsProxy(), pythonPath: "", cosyvoiceRepoDir: process.env.NEXUS_COSYVOICE_DIR || "" },
  };
}

function mimeExt(mime: string): string {
  const m = String(mime || "").toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("webm")) return "webm";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  return "webm";
}

function normalizeSpeechBase(baseUrl: string): string {
  return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/audio\/speech$/i, "");
}

function normalizeTranscriptionBase(baseUrl: string): string {
  return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/audio\/transcriptions$/i, "");
}

function abortError(): HttpError {
  return new HttpError(499, "ABORTED", "语音合成已取消");
}

function timeoutOrAbort(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  const anyFn = (AbortSignal as any).any;
  if (typeof anyFn === "function") return anyFn.call(AbortSignal, [timeout, signal]);
  return signal;
}

async function readRawBody(req: any, limit = 12 * 1024 * 1024): Promise<Buffer> {
  return await new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        rejectBody(new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", (err: any) => rejectBody(err));
  });
}

/** Convert markdown / rich formatting into clean spoken plain text (no formatting symbols). */
export function sanitizeSpeechText(input: string): string {
  let text = String(input || "").replace(/\r\n?/g, "\n");
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = text.replace(/~~~[\s\S]*?~~~/g, "\n");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<(think|thinking|reasoning|analysis)>[\s\S]*?<\/\1>/gi, "\n");
  const mathToSpeech = (s: string) => String(s || "")
    .replace(/\\ce\{([\s\S]*?)\}/g, "$1")
    .replace(/\\pu\{([\s\S]*?)\}/g, "$1")
    .replace(/\\[a-zA-Z]+/g, " ")
    .replace(/[{}^_$\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner) => ` ${mathToSpeech(inner)} `);
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner) => ` ${mathToSpeech(inner)} `);
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner) => ` ${mathToSpeech(inner)} `);
  text = text.replace(/\$([^$\n]+)\$/g, (_m, inner) => ` ${mathToSpeech(inner)} `);

  const cleanInline = (raw: string): string => {
    let s = raw;
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
    s = s.replace(/`([^`]+)`/g, "$1");
    s = s.replace(/(\*\*|__)(.*?)\1/g, "$2");
    s = s.replace(/~~(.*?)~~/g, "$1");
    s = s.replace(/(^|[^\w])\*([^*\n]+)\*(?=[^\w]|$)/g, "$1$2");
    s = s.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
    s = s.replace(/<[^>]+>/g, " ");
    s = s.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&#39;/gi, "'");
    s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, "");
    s = s.replace(/[*_`~#>|^${}\[\]\\]/g, "");
    s = s.replace(/[ \t]+/g, " ");
    return s.trim();
  };

  const outLines: string[] = [];
  for (const rawLine of text.split("\n")) {
    let line = rawLine.replace(/\t/g, " ");
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)) continue;
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) continue;
    if (/^\s*=+\s*$/.test(line)) continue;
    line = line.replace(/^\s*(?:>\s*)+/, "");
    line = line.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^\s{0,3}#{1,6}$/, "");
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, "");
    line = line.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/, "");
    if (line.includes("|")) line = line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").replace(/\s*\|\s*/g, "，");
    line = cleanInline(line);
    outLines.push(line);
  }
  return outLines
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([，。！？；：、])/g, "$1")
    .trim();
}

function resolveCommand(command: string): string | null {
  const raw = String(command || "").trim();
  if (!raw) return null;
  if (existsSync(raw)) {
    try { return statSync(raw).isFile() ? raw : null; } catch { return null; }
  }
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of String(process.env.PATH || "").split(process.platform === "win32" ? ";" : ":").filter(Boolean)) {
    for (const ext of exts) {
      const p = join(dir, raw + ext);
      try {
        if (statSync(p).isFile()) return p;
      } catch { /* next */ }
    }
  }
  if (process.platform === "win32" && existsSync("C:\\Python312\\Scripts\\edge-tts.exe") && raw === "edge-tts") {
    return "C:\\Python312\\Scripts\\edge-tts.exe";
  }
  return null;
}

export class TtsService extends Service {
  static inject = ["db", "http", "auth", "audit"] as string[];
  private readonly masterKey: Buffer;
  private readonly cacheDir: string;
  private readonly dataDir: string;
  private readonly runtime: VoiceRuntime;

  constructor(ctx: Context) {
    super(ctx, "tts");
    const db = ctx.db as SqliteDatabase;
    this.masterKey = loadMasterKey(db.dataDir);
    this.dataDir = db.dataDir;
    this.cacheDir = join(db.dataDir, "tts-cache");
    mkdirSync(this.cacheDir, { recursive: true });
    this.runtime = new VoiceRuntime(db.dataDir, () => this.runtimeConfig());
    try {
      db.run(`
        CREATE TABLE IF NOT EXISTS user_voice_configs (
          user_id TEXT PRIMARY KEY,
          tts_api_json TEXT NOT NULL DEFAULT '',
          stt_api_json TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        )
      `);
    } catch { /* ignore */ }
    try {
      (ctx as any).effect?.(() => () => {
        try { this.runtime.dispose(); } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
    setTimeout(() => { this.prewarmLocalAsr(); }, 1500).unref?.();
    const http = ctx.http as HttpServer;
    http.get("/api/v1/voice/config", async (rc) => {
      const user = await this.requireUser(rc);
      rc.sendJson(200, this.voiceConfigForUser(user));
    });
    http.put("/api/v1/voice/preferences", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      this.updateUserVoicePreferences(user.id, body);
      rc.sendJson(200, this.voiceConfigForUser(user));
    });
    http.get("/api/v1/voice/models", async (rc) => {
      await this.requireUser(rc);
      rc.sendJson(200, { models: this.runtime.listModels(), installJob: this.runtime.getInstallJob() });
    });
    http.get("/api/v1/admin/voice/config", async (rc) => {
      await this.requireAdmin(rc);
      rc.sendJson(200, { config: this.publicVoiceConfig(), tts: this.publicConfigFor(this.getConfig()) });
    });
    http.put("/api/v1/admin/voice/config", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const cfg = this.updateVoiceConfig(body);
      this.audit?.log(actor, "voice.config.update", "voice_config", "global", { fields: Object.keys(body) });
      rc.sendJson(200, { config: this.publicVoiceConfigFor(cfg), tts: this.publicConfigFor(this.getConfig()) });
    });
    http.post("/api/v1/admin/voice/models/:id/download", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const job = this.runtime.startDownload(rc.params.id);
      this.audit?.log(actor, "voice.model.download", "voice_model", rc.params.id);
      rc.sendJson(202, { job, models: this.runtime.listModels() });
    });
    http.delete("/api/v1/admin/voice/models/:id", async (rc) => {
      const actor = await this.requireAdmin(rc);
      this.runtime.deleteModel(rc.params.id);
      this.audit?.log(actor, "voice.model.delete", "voice_model", rc.params.id);
      rc.sendJson(200, { ok: true, models: this.runtime.listModels() });
    });
    http.post("/api/v1/admin/voice/install", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const job = this.runtime.startInstallDeps();
      this.audit?.log(actor, "voice.runtime.install", "voice_runtime", "local");
      rc.sendJson(202, { job });
    });
    http.post("/api/v1/voice/stt-test", async (rc) => {
      const user = await this.requireUser(rc);
      const audio = await readRawBody(rc.req);
      if (!audio.length) throw new HttpError(400, "VALIDATION_ERROR", "audio body is required");
      const mime = String(rc.req.headers["content-type"] || "audio/webm").split(";")[0].trim();
      const provider = String(rc.query.get("provider") || "").trim();
      const localAsrProvider = String(rc.query.get("localAsrProvider") || "").trim();
      const localAsrModel = String(rc.query.get("localAsrModel") || "").trim();
      const language = String(rc.query.get("language") || "").trim();
      try {
        const result = await this.transcribe(user.id, audio, mime, { provider, language, localAsrProvider, localAsrModel });
        rc.sendJson(200, { ok: true, ...result });
      } catch (e) {
        rc.sendJson(200, { ok: false, error: String((e as Error)?.message || e), code: String((e as any)?.code || "") });
      }
    });
    http.get("/api/v1/tts/voices", async (rc) => {
      await this.requireUser(rc);
      const cfg = this.getConfig();
      const voices = [...EDGE_VOICES];
      if (cfg.openai.enabled) {
        for (const v of ["alloy", "echo", "fable", "onyx", "nova", "shimmer"]) {
          voices.push({ id: v, label: `OpenAI ${v}`, language: "multi", provider: "openai-tts" });
        }
      }
      const cosy = this.runtime.listModels().find((m) => m.id === "cosyvoice2-0.5b");
      if (cosy?.downloaded && this.runtime.cosyvoiceAvailable()) {
        for (const v of COSYVOICE_VOICES) {
          voices.push({ id: v, label: `CosyVoice ${v}`, language: "multi", provider: "cosyvoice" });
        }
      }
      rc.sendJson(200, { voices, defaultProvider: cfg.defaultProvider });
    });
    http.post("/api/v1/tts/synthesize", async (rc) => {
      const user = await this.requireUser(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const text = asString(body.text, "text", { min: 1, max: 4000 });
      const prefs = this.getUserPreferences(user.id);
      const provider = typeof body.provider === "string" && body.provider ? body.provider : (prefs.ttsProvider || this.getConfig().defaultProvider);
      const voice = typeof body.voice === "string" && body.voice ? body.voice : (prefs.ttsVoice || "");
      let audio: { buffer: Buffer; mime: string; file: string };
      try {
        audio = await this.synthesize(user.id, text, provider, voice);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, "TTS_FAILED", String((e as Error)?.message || e));
      }
      rc.res.writeHead(200, {
        "content-type": audio.mime,
        "content-length": audio.buffer.length,
        "cache-control": "no-store",
      });
      rc.res.end(audio.buffer);
    });
    http.get("/api/v1/admin/tts", async (rc) => {
      await this.requireAdmin(rc);
      rc.sendJson(200, { config: this.publicConfig() });
    });
    http.put("/api/v1/admin/tts", async (rc) => {
      const actor = await this.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const cfg = this.updateConfig(body);
      this.audit?.log(actor, "tts.config.update", "tts_config", "global", { fields: Object.keys(body) });
      rc.sendJson(200, { config: this.publicConfigFor(cfg) });
    });
  }

  private get db(): SqliteDatabase {
    return this.ctx.db as SqliteDatabase;
  }
  private get audit(): AuditLike | null {
    const a = (this.ctx as any).audit;
    return a && typeof a.log === "function" ? a : null;
  }
  private requireUser(rc: RouteContext): Promise<UserPublic> {
    return (this.ctx as any).auth.requireUser(rc);
  }
  private requireAdmin(rc: RouteContext): Promise<UserPublic> {
    return (this.ctx as any).auth.requireManager(rc);
  }

  getConfig(): TtsConfig {
    const row = this.db.get<any>("SELECT value FROM settings WHERE key = 'ttsConfig'");
    const out: TtsConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === "object") {
          if (parsed.defaultProvider === "openai-tts" || parsed.defaultProvider === "edge-tts") out.defaultProvider = parsed.defaultProvider;
          if (parsed.edgeTts && typeof parsed.edgeTts === "object") {
            if (typeof parsed.edgeTts.command === "string" && parsed.edgeTts.command) out.edgeTts.command = parsed.edgeTts.command;
            if (typeof parsed.edgeTts.proxy === "string") out.edgeTts.proxy = parsed.edgeTts.proxy;
            if (typeof parsed.edgeTts.defaultVoice === "string" && parsed.edgeTts.defaultVoice) out.edgeTts.defaultVoice = parsed.edgeTts.defaultVoice;
          }
          if (parsed.openai && typeof parsed.openai === "object") {
            if (typeof parsed.openai.enabled === "boolean") out.openai.enabled = parsed.openai.enabled;
            if (typeof parsed.openai.baseUrl === "string") out.openai.baseUrl = normalizeSpeechBase(parsed.openai.baseUrl);
            if (typeof parsed.openai.apiKeyEncrypted === "string") out.openai.apiKeyEncrypted = parsed.openai.apiKeyEncrypted;
            if (typeof parsed.openai.model === "string" && parsed.openai.model) out.openai.model = parsed.openai.model;
            if (typeof parsed.openai.voice === "string" && parsed.openai.voice) out.openai.voice = parsed.openai.voice;
          }
        }
      } catch { /* ignore */ }
    }
    return out;
  }

  private publicConfigFor(cfg: TtsConfig) {
    return {
      defaultProvider: cfg.defaultProvider,
      edgeTts: { command: cfg.edgeTts.command, proxy: cfg.edgeTts.proxy, defaultVoice: cfg.edgeTts.defaultVoice },
      openai: { enabled: cfg.openai.enabled, baseUrl: cfg.openai.baseUrl, model: cfg.openai.model, voice: cfg.openai.voice, apiKeySet: !!cfg.openai.apiKeyEncrypted },
    };
  }
  publicConfig() {
    return this.publicConfigFor(this.getConfig());
  }

  updateConfig(patch: Record<string, unknown>): TtsConfig {
    const cfg = this.getConfig();
    if (patch.defaultProvider === "edge-tts" || patch.defaultProvider === "openai-tts") cfg.defaultProvider = patch.defaultProvider;
    if (isRecord(patch.edgeTts)) {
      if (typeof patch.edgeTts.command === "string" && patch.edgeTts.command.trim()) cfg.edgeTts.command = patch.edgeTts.command.trim();
      if (typeof patch.edgeTts.proxy === "string") cfg.edgeTts.proxy = patch.edgeTts.proxy.trim();
      if (typeof patch.edgeTts.defaultVoice === "string" && patch.edgeTts.defaultVoice.trim()) cfg.edgeTts.defaultVoice = patch.edgeTts.defaultVoice.trim();
    }
    if (isRecord(patch.openai)) {
      if (typeof patch.openai.enabled === "boolean") cfg.openai.enabled = patch.openai.enabled;
      if (typeof patch.openai.baseUrl === "string") cfg.openai.baseUrl = normalizeSpeechBase(patch.openai.baseUrl);
      if (typeof patch.openai.model === "string" && patch.openai.model.trim()) cfg.openai.model = patch.openai.model.trim();
      if (typeof patch.openai.voice === "string" && patch.openai.voice.trim()) cfg.openai.voice = patch.openai.voice.trim();
      if (typeof patch.openai.apiKey === "string") {
        cfg.openai.apiKeyEncrypted = patch.openai.apiKey.trim() ? encryptSecret(patch.openai.apiKey.trim(), this.masterKey) : "";
      }
    }
    const now = nowIso();
    this.db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES ('ttsConfig', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      JSON.stringify(cfg), now,
    );
    return cfg;
  }

  getUserPreferences(userId: string): { ttsProvider: string; ttsVoice: string } {
    const out = { ttsProvider: "", ttsVoice: "" };
    const rows = this.db.all<any>("SELECT key, value FROM user_preferences WHERE user_id = ? AND key IN ('ttsProvider','ttsVoice')", userId);
    for (const r of rows) {
      try {
        const v = JSON.parse(r.value);
        if (r.key === "ttsProvider" && typeof v === "string") out.ttsProvider = v;
        if (r.key === "ttsVoice" && typeof v === "string") out.ttsVoice = v;
      } catch { /* ignore */ }
    }
    return out;
  }

  private getRawPref(userId: string, key: string): unknown {
    try {
      const row = this.db.get<any>("SELECT value FROM user_preferences WHERE user_id = ? AND key = ?", userId, key);
      return row ? JSON.parse(row.value) : undefined;
    } catch {
      return undefined;
    }
  }

  private setRawPref(userId: string, key: string, value: unknown): void {
    this.db.run(
      "INSERT INTO user_preferences (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      userId, key, JSON.stringify(value), nowIso(),
    );
  }

  private normalizeApiBase(value: unknown): string {
    const s = typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
    if (!s) return "";
    let parsed: URL;
    try { parsed = new URL(s); } catch { throw new HttpError(400, "VALIDATION_ERROR", "Base URL 格式无效"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HttpError(400, "VALIDATION_ERROR", "仅支持 http/https Base URL");
    return s;
  }

  private defaultVoiceApi(): VoiceApiConfig {
    return defaultVoiceApi();
  }

  getVoiceConfig(): VoiceGlobalConfig {
    const base = defaultVoiceConfig(this.dataDir);
    const row = this.db.get<any>("SELECT value FROM settings WHERE key = 'voiceConfig'");
    if (!row?.value) return base;
    try {
      const parsed = JSON.parse(row.value);
      if (!isRecord(parsed)) return base;
      if (isRecord(parsed.stt)) {
        if (typeof parsed.stt.enabled === "boolean") base.stt.enabled = parsed.stt.enabled;
        if (typeof parsed.stt.baseUrl === "string") base.stt.baseUrl = parsed.stt.baseUrl;
        if (typeof parsed.stt.apiKeyEncrypted === "string") base.stt.apiKeyEncrypted = parsed.stt.apiKeyEncrypted;
        if (typeof parsed.stt.model === "string") base.stt.model = parsed.stt.model;
        if (typeof parsed.stt.language === "string") base.stt.language = parsed.stt.language;
        if (typeof parsed.stt.timeoutMs === "number") base.stt.timeoutMs = parsed.stt.timeoutMs;
      }
      if (isRecord(parsed.realtime)) {
        if (typeof parsed.realtime.maxCallMinutes === "number") base.realtime.maxCallMinutes = parsed.realtime.maxCallMinutes;
        if (typeof parsed.realtime.idleMinutes === "number") base.realtime.idleMinutes = parsed.realtime.idleMinutes;
        if (parsed.realtime.recordingPolicy === "forced-off" || parsed.realtime.recordingPolicy === "user") base.realtime.recordingPolicy = parsed.realtime.recordingPolicy;
        if (typeof parsed.realtime.allowUserCustomApis === "boolean") base.realtime.allowUserCustomApis = parsed.realtime.allowUserCustomApis;
      }
      if (isRecord(parsed.models)) {
        if (typeof parsed.models.dir === "string" && parsed.models.dir.trim()) base.models.dir = parsed.models.dir.trim();
        if (typeof parsed.models.proxy === "string") base.models.proxy = parsed.models.proxy;
        if (typeof parsed.models.pythonPath === "string") base.models.pythonPath = parsed.models.pythonPath;
        if (typeof parsed.models.cosyvoiceRepoDir === "string") base.models.cosyvoiceRepoDir = parsed.models.cosyvoiceRepoDir;
      }
    } catch { /* ignore */ }
    return base;
  }

  private runtimeConfig(): VoiceRuntimeConfig {
    const cfg = this.getVoiceConfig();
    return { modelDir: cfg.models.dir, proxy: cfg.models.proxy, pythonPath: cfg.models.pythonPath, cosyvoiceRepoDir: cfg.models.cosyvoiceRepoDir };
  }

  private publicVoiceApi(cfg: VoiceApiConfig) {
    return {
      enabled: cfg.enabled,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      voice: cfg.voice,
      language: cfg.language,
      timeoutMs: cfg.timeoutMs,
      apiKeySet: !!cfg.apiKeyEncrypted,
    };
  }

  private publicVoiceConfigFor(cfg: VoiceGlobalConfig) {
    return {
      stt: this.publicVoiceApi(cfg.stt),
      realtime: { ...cfg.realtime },
      models: { ...cfg.models },
    };
  }

  publicVoiceConfig() {
    return this.publicVoiceConfigFor(this.getVoiceConfig());
  }

  getRealtimeConfig(): RealtimeVoiceConfig {
    const cfg = this.getVoiceConfig();
    return { ...cfg.realtime };
  }

  updateVoiceConfig(patch: Record<string, unknown>): VoiceGlobalConfig {
    const cfg = this.getVoiceConfig();
    if (isRecord(patch.stt)) {
      const s = patch.stt;
      if (typeof s.enabled === "boolean") cfg.stt.enabled = s.enabled;
      if (s.baseUrl !== undefined) cfg.stt.baseUrl = this.normalizeApiBase(s.baseUrl);
      if (typeof s.model === "string") cfg.stt.model = s.model.trim();
      if (typeof s.language === "string") cfg.stt.language = s.language.trim();
      if (typeof s.timeoutMs === "number" && Number.isFinite(s.timeoutMs)) cfg.stt.timeoutMs = Math.max(5000, Math.min(300000, Math.trunc(s.timeoutMs)));
      if (typeof s.apiKey === "string") cfg.stt.apiKeyEncrypted = s.apiKey.trim() ? encryptSecret(s.apiKey.trim(), this.masterKey) : "";
      else if (s.apiKey === null) cfg.stt.apiKeyEncrypted = "";
    }
    if (isRecord(patch.realtime)) {
      const r = patch.realtime;
      if (typeof r.maxCallMinutes === "number" && Number.isFinite(r.maxCallMinutes)) cfg.realtime.maxCallMinutes = Math.max(1, Math.min(480, Math.trunc(r.maxCallMinutes)));
      if (typeof r.idleMinutes === "number" && Number.isFinite(r.idleMinutes)) cfg.realtime.idleMinutes = Math.max(0.5, Math.min(120, r.idleMinutes));
      if (r.recordingPolicy === "forced-off" || r.recordingPolicy === "user") cfg.realtime.recordingPolicy = r.recordingPolicy;
      if (typeof r.allowUserCustomApis === "boolean") cfg.realtime.allowUserCustomApis = r.allowUserCustomApis;
    }
    if (isRecord(patch.models)) {
      const m = patch.models;
      if (typeof m.dir === "string" && m.dir.trim()) cfg.models.dir = resolve(m.dir.trim());
      if (typeof m.proxy === "string") cfg.models.proxy = m.proxy.trim();
      if (typeof m.pythonPath === "string") cfg.models.pythonPath = m.pythonPath.trim();
      if (typeof m.cosyvoiceRepoDir === "string") cfg.models.cosyvoiceRepoDir = m.cosyvoiceRepoDir.trim();
    }
    this.db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES ('voiceConfig', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      JSON.stringify(cfg), nowIso(),
    );
    return cfg;
  }

  getUserVoiceData(userId: string): UserVoiceData {
    const out: UserVoiceData = { tts: { ...defaultVoiceApi() }, stt: { ...defaultVoiceApi(), model: "whisper-1" } };
    const row = this.db.get<any>("SELECT tts_api_json, stt_api_json FROM user_voice_configs WHERE user_id = ?", userId);
    const apply = (target: VoiceApiConfig, raw: string) => {
      if (!raw) return;
      try {
        const p = JSON.parse(raw);
        if (!isRecord(p)) return;
        if (typeof p.enabled === "boolean") target.enabled = p.enabled;
        if (typeof p.baseUrl === "string") target.baseUrl = p.baseUrl;
        if (typeof p.apiKeyEncrypted === "string") target.apiKeyEncrypted = p.apiKeyEncrypted;
        if (typeof p.model === "string") target.model = p.model;
        if (typeof p.voice === "string") target.voice = p.voice;
        if (typeof p.language === "string") target.language = p.language;
        if (typeof p.timeoutMs === "number") target.timeoutMs = p.timeoutMs;
      } catch { /* ignore */ }
    };
    if (row?.tts_api_json) apply(out.tts, String(row.tts_api_json));
    if (row?.stt_api_json) apply(out.stt, String(row.stt_api_json));
    return out;
  }

  private saveUserVoiceData(userId: string, data: UserVoiceData): void {
    this.db.run(
      "INSERT INTO user_voice_configs (user_id, tts_api_json, stt_api_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET tts_api_json = excluded.tts_api_json, stt_api_json = excluded.stt_api_json, updated_at = excluded.updated_at",
      userId, JSON.stringify(data.tts), JSON.stringify(data.stt), nowIso(),
    );
  }

  private updateUserApiConfig(current: VoiceApiConfig, patch: Record<string, unknown>): VoiceApiConfig {
    const next = { ...current };
    if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
    if (patch.baseUrl !== undefined) next.baseUrl = this.normalizeApiBase(patch.baseUrl);
    if (typeof patch.model === "string") next.model = patch.model.trim();
    if (typeof patch.voice === "string") next.voice = patch.voice.trim();
    if (typeof patch.language === "string") next.language = patch.language.trim();
    if (typeof patch.timeoutMs === "number" && Number.isFinite(patch.timeoutMs)) next.timeoutMs = Math.max(5000, Math.min(300000, Math.trunc(patch.timeoutMs)));
    if (typeof patch.apiKey === "string") {
      if (patch.apiKey.trim()) next.apiKeyEncrypted = encryptSecret(patch.apiKey.trim(), this.masterKey);
      else if (patch.clearApiKey === true) next.apiKeyEncrypted = "";
    } else if (patch.apiKey === null) {
      next.apiKeyEncrypted = "";
    }
    return next;
  }

  private prewarmLocalAsr(): void {
    try {
      const row = this.db.get<any>("SELECT user_id FROM user_preferences WHERE key = 'voiceLocalAsrProvider' ORDER BY updated_at DESC LIMIT 1");
      if (row?.user_id) {
        const resolved = this.resolveSttProvider(String(row.user_id));
        if (resolved.provider === "faster-whisper" || resolved.provider === "sensevoice") {
          this.runtime.warmup(resolved.provider, resolved.model);
          return;
        }
      }
      const models = this.runtime.listModels();
      const preferred = models.find((m) => m.id === "sensevoice-small" && m.downloaded) || models.find((m) => m.id === "faster-whisper-small" && m.downloaded);
      if (preferred) this.runtime.warmup(preferred.engine, preferred.id);
    } catch { /* ignore prewarm errors */ }
  }

  getUserVoicePrefs(userId: string): {
    ttsProvider: string; ttsVoice: string; sttProvider: string;
    localAsrProvider: string; localAsrModel: string; localTtsModel: string;
    recordingEnabled: boolean; micId: string; cameraId: string; voiceSensitivity: number;
    realtimeIdleMinutes: number;
  } {
    const legacy = this.getUserPreferences(userId);
    const boolVal = this.getRawPref(userId, "realtimeRecordingEnabled");
    const strVal = (key: string, fallback = "") => {
      const v = this.getRawPref(userId, key);
      return typeof v === "string" ? v : fallback;
    };
    const preferSenseVoice = (() => {
      try { return this.runtime.listModels().some((m) => m.id === "sensevoice-small" && m.downloaded); } catch { return false; }
    })();
    const defaultLocalAsr = preferSenseVoice ? "sensevoice" : "faster-whisper";
    return {
      ttsProvider: legacy.ttsProvider || "auto",
      ttsVoice: legacy.ttsVoice || "",
      sttProvider: strVal("voiceSttProvider", "auto") || "auto",
      localAsrProvider: strVal("voiceLocalAsrProvider", defaultLocalAsr) || defaultLocalAsr,
      localAsrModel: strVal("voiceLocalAsrModel", "") || "",
      localTtsModel: strVal("voiceLocalTtsModel", "") || "",
      recordingEnabled: typeof boolVal === "boolean" ? boolVal : false,
      micId: strVal("realtimeMicId", ""),
      cameraId: strVal("realtimeCameraId", ""),
      voiceSensitivity: this.normalizeVoiceSensitivity(this.getRawPref(userId, "voiceSensitivity")),
      realtimeIdleMinutes: this.normalizeRealtimeIdleMinutes(this.getRawPref(userId, "realtimeIdleMinutes"), this.getRealtimeConfig().idleMinutes),
    };
  }

  getUserRealtimeIdleMinutes(userId: string): number {
    return this.getUserVoicePrefs(userId).realtimeIdleMinutes;
  }

  private normalizeRealtimeIdleMinutes(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === "") return Math.max(0, Math.min(120, Number.isFinite(fallback) ? fallback : 3));
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return Math.max(0, Math.min(120, Number.isFinite(fallback) ? fallback : 3));
    return Math.max(0, Math.min(120, Math.round(n * 2) / 2));
  }

  private normalizeVoiceSensitivity(value: unknown): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return 50;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  updateUserVoicePreferences(userId: string, patch: Record<string, unknown>): void {
    if (patch.ttsProvider !== undefined) {
      const v = typeof patch.ttsProvider === "string" && patch.ttsProvider.trim() ? patch.ttsProvider.trim().slice(0, 60) : "auto";
      this.setRawPref(userId, "ttsProvider", v);
    }
    if (patch.ttsVoice !== undefined) this.setRawPref(userId, "ttsVoice", typeof patch.ttsVoice === "string" ? patch.ttsVoice.trim().slice(0, 120) : "");
    if (patch.sttProvider !== undefined) {
      const v = typeof patch.sttProvider === "string" && patch.sttProvider.trim() ? patch.sttProvider.trim().slice(0, 60) : "auto";
      this.setRawPref(userId, "voiceSttProvider", v);
    }
    if (patch.localAsrProvider !== undefined) {
      const v = patch.localAsrProvider === "sensevoice" ? "sensevoice" : "faster-whisper";
      this.setRawPref(userId, "voiceLocalAsrProvider", v);
    }
    if (patch.localAsrModel !== undefined) this.setRawPref(userId, "voiceLocalAsrModel", typeof patch.localAsrModel === "string" ? patch.localAsrModel.trim().slice(0, 80) : "");
    if (patch.localTtsModel !== undefined) this.setRawPref(userId, "voiceLocalTtsModel", typeof patch.localTtsModel === "string" ? patch.localTtsModel.trim().slice(0, 80) : "");
    if (patch.realtimeRecordingEnabled !== undefined) this.setRawPref(userId, "realtimeRecordingEnabled", !!patch.realtimeRecordingEnabled);
    if (patch.realtimeMicId !== undefined) this.setRawPref(userId, "realtimeMicId", typeof patch.realtimeMicId === "string" ? patch.realtimeMicId.trim().slice(0, 200) : "");
    if (patch.realtimeCameraId !== undefined) this.setRawPref(userId, "realtimeCameraId", typeof patch.realtimeCameraId === "string" ? patch.realtimeCameraId.trim().slice(0, 200) : "");
    if (patch.voiceSensitivity !== undefined) this.setRawPref(userId, "voiceSensitivity", this.normalizeVoiceSensitivity(patch.voiceSensitivity));
    if (patch.realtimeIdleMinutes !== undefined) this.setRawPref(userId, "realtimeIdleMinutes", this.normalizeRealtimeIdleMinutes(patch.realtimeIdleMinutes, this.getRealtimeConfig().idleMinutes));
    const data = this.getUserVoiceData(userId);
    let changed = false;
    if (isRecord(patch.ttsApi)) { data.tts = this.updateUserApiConfig(data.tts, patch.ttsApi); changed = true; }
    if (isRecord(patch.sttApi)) { data.stt = this.updateUserApiConfig(data.stt, patch.sttApi); changed = true; }
    if (changed) this.saveUserVoiceData(userId, data);
    if (patch.sttProvider !== undefined || patch.localAsrProvider !== undefined || patch.localAsrModel !== undefined) {
      try {
        const resolved = this.resolveSttProvider(userId);
        if (resolved.provider === "faster-whisper" || resolved.provider === "sensevoice") {
          this.runtime.warmup(resolved.provider, resolved.model);
        }
      } catch { /* ignore warmup errors */ }
    }
  }

  private publicUserVoiceConfig(userId: string) {
    const data = this.getUserVoiceData(userId);
    const prefs = this.getUserVoicePrefs(userId);
    const cosyAvailable = this.runtime.cosyvoiceAvailable();
    if (prefs.ttsProvider === "cosyvoice" && !cosyAvailable) {
      prefs.ttsProvider = "auto";
      if (COSYVOICE_VOICES.includes(prefs.ttsVoice)) prefs.ttsVoice = "";
    } else if (prefs.ttsProvider !== "cosyvoice" && COSYVOICE_VOICES.includes(prefs.ttsVoice)) {
      prefs.ttsVoice = "";
    }
    return {
      prefs,
      ttsApi: this.publicVoiceApi(data.tts),
      sttApi: this.publicVoiceApi(data.stt),
    };
  }

  private validEdgeVoice(voice: string, fallback: string): string {
    const requested = String(voice || "").trim();
    if (requested && EDGE_VOICE_IDS.has(requested)) return requested;
    const fb = String(fallback || "").trim();
    if (fb && EDGE_VOICE_IDS.has(fb)) return fb;
    return EDGE_VOICES[0].id;
  }

  private validOpenAiVoice(voice: string, fallback: string): string {
    const requested = String(voice || "").trim();
    if (requested && !/Neural$/.test(requested) && !COSYVOICE_VOICES.includes(requested)) return requested;
    const fb = String(fallback || "").trim();
    if (fb && !/Neural$/.test(fb) && !COSYVOICE_VOICES.includes(fb)) return fb;
    return "alloy";
  }

  private normalizeTtsChoice(
    providerRaw: string,
    voiceRaw: string,
    prefs: { ttsVoice: string },
    cfg: TtsConfig,
    data: UserVoiceData,
  ): { provider: string; voice: string } {
    let provider = providerRaw;
    let voice = String(voiceRaw || "").trim();
    if (provider === "cosyvoice" && !this.runtime.cosyvoiceAvailable()) {
      provider = cfg.defaultProvider === "openai-tts" && cfg.openai.enabled && cfg.openai.baseUrl ? "openai-tts" : "edge-tts";
      voice = "";
    }
    if (!["edge-tts", "openai-tts", "personal-tts", "cosyvoice"].includes(provider)) provider = cfg.defaultProvider;
    if (provider === "edge-tts") {
      return { provider, voice: this.validEdgeVoice(voice, this.validEdgeVoice(prefs.ttsVoice, cfg.edgeTts.defaultVoice)) };
    }
    if (provider === "cosyvoice") {
      return { provider, voice: COSYVOICE_VOICES.includes(voice) ? voice : (COSYVOICE_VOICES.includes(prefs.ttsVoice) ? prefs.ttsVoice : COSYVOICE_VOICES[0]) };
    }
    if (provider === "openai-tts") {
      return { provider, voice: this.validOpenAiVoice(voice, this.validOpenAiVoice(prefs.ttsVoice, cfg.openai.voice)) };
    }
    if (provider === "personal-tts") {
      return { provider, voice: voice || data.tts.voice || prefs.ttsVoice };
    }
    return { provider, voice };
  }

  private resolveAutoTtsProvider(userId: string): { provider: string; voice: string } {
    const global = this.getVoiceConfig();
    const data = this.getUserVoiceData(userId);
    const prefs = this.getUserVoicePrefs(userId);
    if (global.realtime.allowUserCustomApis && data.tts.enabled && data.tts.baseUrl) {
      return { provider: "personal-tts", voice: data.tts.voice || prefs.ttsVoice };
    }
    const cfg = this.getConfig();
    if (cfg.defaultProvider === "openai-tts" && cfg.openai.enabled && cfg.openai.baseUrl) {
      return { provider: "openai-tts", voice: this.validOpenAiVoice(prefs.ttsVoice, cfg.openai.voice) };
    }
    return { provider: "edge-tts", voice: this.validEdgeVoice(prefs.ttsVoice, cfg.edgeTts.defaultVoice) };
  }

  resolveTtsChoice(userId: string, requestedProvider = "", requestedVoice = ""): { provider: string; voice: string } {
    const prefs = this.getUserVoicePrefs(userId);
    const cfg = this.getConfig();
    const data = this.getUserVoiceData(userId);
    let provider = (requestedProvider || "").trim();
    if (!provider || provider === "auto") {
      const pref = (prefs.ttsProvider || "").trim();
      if (pref && pref !== "auto") provider = pref;
      else {
        const auto = this.resolveAutoTtsProvider(userId);
        const voice = requestedVoice.trim() || auto.voice || prefs.ttsVoice;
        return this.normalizeTtsChoice(auto.provider, voice, prefs, cfg, data);
      }
    }
    let voice = requestedVoice.trim();
    if (!voice) {
      if (provider === "personal-tts") voice = data.tts.voice || prefs.ttsVoice;
      else if (provider === "cosyvoice") voice = COSYVOICE_VOICES.includes(prefs.ttsVoice) ? prefs.ttsVoice : COSYVOICE_VOICES[0];
      else if (provider === "openai-tts") voice = this.validOpenAiVoice(prefs.ttsVoice, cfg.openai.voice);
      else voice = this.validEdgeVoice(prefs.ttsVoice, cfg.edgeTts.defaultVoice);
    }
    return this.normalizeTtsChoice(provider, voice, prefs, cfg, data);
  }

  resolveSttProvider(userId: string, requestedProvider = "", overrides: { localAsrProvider?: string; localAsrModel?: string } = {}): { provider: string; model: string } {
    const prefs = this.getUserVoicePrefs(userId);
    const prefLocalAsrProvider = overrides.localAsrProvider || prefs.localAsrProvider || "faster-whisper";
    let provider = (requestedProvider || "").trim();
    if (!provider || provider === "auto") {
      const pref = (prefs.sttProvider || "").trim();
      provider = pref && pref !== "auto" ? pref : "";
    }
    const global = this.getVoiceConfig();
    const data = this.getUserVoiceData(userId);
    if (!provider) {
      if (global.realtime.allowUserCustomApis && data.stt.enabled && data.stt.baseUrl) provider = "personal-stt";
      else if (global.stt.enabled && global.stt.baseUrl) provider = "http-stt";
      else if (prefLocalAsrProvider === "sensevoice") provider = "sensevoice";
      else provider = "faster-whisper";
    }
    const localEngine = provider === "sensevoice" ? "sensevoice" : "faster-whisper";
    const requestedLocalModel = (overrides.localAsrModel || prefs.localAsrModel || "").trim();
    const requestedDef = requestedLocalModel ? VOICE_MODELS.find((m) => m.id === requestedLocalModel) : null;
    const localModel = requestedDef && requestedDef.engine === localEngine
      ? requestedDef.id
      : (localEngine === "sensevoice" ? "sensevoice-small" : "faster-whisper-small");
    const model = provider === "personal-stt"
      ? (data.stt.model || "whisper-1")
      : provider === "http-stt"
        ? (global.stt.model || "whisper-1")
        : localModel;
    return { provider, model };
  }

  private voiceConfigForUser(user: UserPublic) {
    return {
      isAdmin: user.role === "superadmin",
      tts: this.publicConfigFor(this.getConfig()),
      global: this.publicVoiceConfig(),
      personal: this.publicUserVoiceConfig(user.id),
      models: this.runtime.listModels(),
      installJob: this.runtime.getInstallJob(),
      runtime: this.runtime.runtimeInfo(),
      effective: {
        tts: this.resolveTtsChoice(user.id),
        stt: this.resolveSttProvider(user.id),
      },
    };
  }

  private async transcribeHttp(cfg: VoiceApiConfig, audio: Buffer, mime: string, language: string, timeoutMs: number): Promise<string> {
    if (!cfg.baseUrl) throw new HttpError(400, "STT_NOT_CONFIGURED", "语音转文字 API 未配置 Base URL");
    const key = cfg.apiKeyEncrypted ? decryptSecret(cfg.apiKeyEncrypted, this.masterKey) : "";
    const base = normalizeTranscriptionBase(cfg.baseUrl);
    const form = new FormData();
    const ext = mimeExt(mime);
    form.append("file", new Blob([new Uint8Array(audio)], { type: mime || "audio/webm" }), `audio.${ext}`);
    form.append("model", cfg.model || "whisper-1");
    if (language || cfg.language) form.append("language", language || cfg.language);
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: "POST",
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body: form,
      signal: AbortSignal.timeout(timeoutMs || 60000),
    });
    const text = await res.text();
    if (!res.ok) throw new HttpError(502, "STT_UPSTREAM_ERROR", `语音转文字服务 HTTP ${res.status}: ${text.slice(0, 300)}`);
    try {
      const j = JSON.parse(text);
      if (j && typeof j.text === "string") return j.text.trim();
      if (j && typeof j.transcript === "string") return j.transcript.trim();
    } catch { /* plain text response */ }
    return text.trim();
  }

  async transcribe(userId: string, audio: Buffer, mime: string, opts: { provider?: string; language?: string; localAsrProvider?: string; localAsrModel?: string } = {}): Promise<{ text: string; provider: string; model: string }> {
    const resolved = this.resolveSttProvider(userId, opts.provider || "", { localAsrProvider: opts.localAsrProvider, localAsrModel: opts.localAsrModel });
    const global = this.getVoiceConfig();
    const data = this.getUserVoiceData(userId);
    const language = opts.language || global.stt.language || "zh";
    if (resolved.provider === "personal-stt") {
      if (!global.realtime.allowUserCustomApis) throw new HttpError(403, "CUSTOM_API_DISABLED", "管理员已禁止用户自定义语音 API");
      const cfg = data.stt;
      if (!cfg.enabled || !cfg.baseUrl) throw new HttpError(400, "STT_NOT_CONFIGURED", "尚未启用或配置个人语音转文字 API");
      const text = await this.transcribeHttp(cfg, audio, mime, language, cfg.timeoutMs || 60000);
      return { text, provider: resolved.provider, model: cfg.model || "whisper-1" };
    }
    if (resolved.provider === "http-stt") {
      const cfg = global.stt;
      if (!cfg.enabled || !cfg.baseUrl) throw new HttpError(400, "STT_NOT_CONFIGURED", "尚未启用或配置全局语音转文字 API");
      const text = await this.transcribeHttp(cfg, audio, mime, language, cfg.timeoutMs || 60000);
      return { text, provider: resolved.provider, model: cfg.model || "whisper-1" };
    }
    if (resolved.provider === "faster-whisper" || resolved.provider === "sensevoice") {
      const engine = resolved.provider;
      const modelId = resolved.model || (engine === "sensevoice" ? "sensevoice-small" : "faster-whisper-small");
      const modelStatus = this.runtime.listModels().find((m) => m.id === modelId);
      if (!modelStatus) throw new HttpError(400, "VOICE_MODEL_NOT_FOUND", `未知本地语音模型：${modelId}`);
      if (!modelStatus.downloaded) {
        try { this.runtime.startDownload(modelId); } catch { /* ignore */ }
        throw new HttpError(409, "VOICE_MODEL_DOWNLOADING", `本地语音模型 ${modelId} 尚未下载，已开始自动下载，请稍后重试`);
      }
      const text = await this.runtime.transcribeLocal(engine, modelId, audio, mime, language);
      return { text, provider: engine, model: modelId };
    }
    throw new HttpError(400, "STT_PROVIDER_UNKNOWN", `未知语音转写方案：${resolved.provider}`);
  }

  async synthesize(userId: string, text: string, providerRaw: string, voiceRaw: string, signal?: AbortSignal): Promise<{ buffer: Buffer; mime: string; file: string }> {
    if (signal?.aborted) throw abortError();
    const speechText = sanitizeSpeechText(text);
    if (!speechText) throw new HttpError(400, "EMPTY_SPEECH", "没有可朗读的文本");
    if (!/[\p{L}\p{N}]/u.test(speechText)) throw new HttpError(400, "EMPTY_SPEECH", "没有可朗读的文本");
    const cfg = this.getConfig();
    let choice = this.resolveTtsChoice(userId, providerRaw, voiceRaw);
    let provider = choice.provider;
    let voice = choice.voice;
    if (!["edge-tts", "openai-tts", "personal-tts", "cosyvoice"].includes(provider)) provider = cfg.defaultProvider;
    if (provider === "openai-tts" && !cfg.openai.enabled) provider = "edge-tts";
    if (provider === "personal-tts") {
      const global = this.getVoiceConfig();
      const data = this.getUserVoiceData(userId);
      if (!global.realtime.allowUserCustomApis || !data.tts.enabled || !data.tts.baseUrl) {
        // fall back to next available provider in the priority chain
        if (cfg.openai.enabled && cfg.openai.baseUrl) { provider = "openai-tts"; voice = voice || cfg.openai.voice; }
        else { provider = "edge-tts"; voice = voice || cfg.edgeTts.defaultVoice; }
      }
    }
    if (provider === "openai-tts" && !voice) voice = cfg.openai.voice;
    if (provider === "edge-tts" && !voice) voice = cfg.edgeTts.defaultVoice;
    if (provider === "cosyvoice" && !voice) voice = "中文女";
    const expectedExt = provider === "cosyvoice" ? "wav" : "mp3";
    const expectedMime = expectedExt === "wav" ? "audio/wav" : "audio/mpeg";
    const hash = createHash("sha256").update(`${provider}|${voice}|${speechText}`).digest("hex");
    const cacheFile = join(this.cacheDir, `${hash}.${expectedExt}`);
    if (existsSync(cacheFile)) {
      const buf = readFileSync(cacheFile);
      return { buffer: buf, mime: expectedMime, file: cacheFile };
    }
    let buffer: Buffer;
    let mime = "audio/mpeg";
    let actualCacheFile = cacheFile;
    if (provider === "personal-tts") {
      const data = this.getUserVoiceData(userId);
      const api = data.tts;
      const key = api.apiKeyEncrypted ? decryptSecret(api.apiKeyEncrypted, this.masterKey) : "";
      const baseUrl = normalizeSpeechBase(api.baseUrl);
      const res = await fetch(`${baseUrl}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: api.model || "tts-1", input: speechText, voice: voice || api.voice || "alloy", response_format: "mp3" }),
        signal: timeoutOrAbort(api.timeoutMs || 60000, signal),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new HttpError(502, "TTS_UPSTREAM_ERROR", `自定义 TTS HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      buffer = Buffer.from(await res.arrayBuffer());
      mime = (res.headers.get("content-type") || "audio/mpeg").split(";")[0] || "audio/mpeg";
    } else if (provider === "cosyvoice") {
      const prefs = this.getUserVoicePrefs(userId);
      const modelId = prefs.localTtsModel || this.runtime.defaultModelId("cosyvoice");
      try {
        const status = this.runtime.listModels().find((m) => m.id === modelId);
        if (!status) throw new HttpError(400, "VOICE_MODEL_NOT_FOUND", `未知本地 TTS 模型：${modelId}`);
        if (!status.downloaded) throw new HttpError(409, "VOICE_MODEL_NOT_DOWNLOADED", `本地 TTS 模型 ${modelId} 尚未下载，请先在“语音模型”设置中下载`);
        const local = await this.runtime.synthesizeLocal("cosyvoice", modelId, speechText, voice || "中文女");
        buffer = local.buffer;
        mime = local.mime;
        actualCacheFile = join(this.cacheDir, `${hash}.wav`);
      } catch (cosyErr) {
        if (signal?.aborted) throw abortError();
        // CosyVoice is optional; if it is not installed/downloaded, fall back to edge-tts so playback still works.
        const fallbackVoice = this.validEdgeVoice(prefs.ttsVoice, cfg.edgeTts.defaultVoice);
        try {
          return await this.synthesize(userId, text, "edge-tts", fallbackVoice, signal);
        } catch (fallbackErr) {
          if (signal?.aborted) throw abortError();
          throw new HttpError(
            502,
            "TTS_FAILED",
            `本地 CosyVoice 不可用（${String((cosyErr as Error)?.message || cosyErr)}）；备用语音合成失败：${String((fallbackErr as Error)?.message || fallbackErr)}`,
          );
        }
      }
    } else if (provider === "openai-tts") {
      const key = cfg.openai.apiKeyEncrypted ? decryptSecret(cfg.openai.apiKeyEncrypted, this.masterKey) : "";
      const baseUrl = normalizeSpeechBase(cfg.openai.baseUrl) || "https://api.openai.com/v1";
      const res = await fetch(`${baseUrl}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: cfg.openai.model, input: speechText, voice, response_format: "mp3" }),
        signal: timeoutOrAbort(60000, signal),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new HttpError(502, "TTS_UPSTREAM_ERROR", `OpenAI TTS HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      buffer = Buffer.from(await res.arrayBuffer());
      mime = (res.headers.get("content-type") || "audio/mpeg").split(";")[0] || "audio/mpeg";
    } else {
      try {
        buffer = await this.synthesizeEdge(speechText, voice || cfg.edgeTts.defaultVoice, signal);
      } catch (edgeErr) {
        if (signal?.aborted) throw abortError();
        // Some servers cannot reliably reach speech.platform.bing.com (connections reset). Fall back to a
        // lightweight HTTPS TTS endpoint that works from mainland networks so replies are still voiced.
        try {
          buffer = await this.synthesizeBaiduFallback(speechText, signal);
        } catch (fallbackErr) {
          if (signal?.aborted) throw abortError();
          throw new HttpError(
            502,
            "TTS_FAILED",
            `${String((edgeErr as Error)?.message || edgeErr)}；备用语音合成失败：${String((fallbackErr as Error)?.message || fallbackErr)}`,
          );
        }
      }
    }
    writeFileSync(actualCacheFile, buffer);
    return { buffer, mime, file: actualCacheFile };
  }

  private async synthesizeEdge(speechText: string, voice: string, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw abortError();
    const cfg = this.getConfig();
    let command = resolveCommand(cfg.edgeTts.command) || this.runtime.localBinary("edge-tts");
    if (!command) {
      try { await this.runtime.ensureRuntimeReady(); } catch { /* ignore and report below */ }
      command = resolveCommand(cfg.edgeTts.command) || this.runtime.localBinary("edge-tts");
    }
    let prefixArgs: string[] = [];
    if (!command) {
      const py = this.runtime.pythonExecutable();
      if (py && existsSync(py)) { command = py; prefixArgs = ["-m", "edge_tts"]; }
      else if (py) { command = py; prefixArgs = ["-m", "edge_tts"]; }
    }
    if (!command) throw new HttpError(500, "TTS_UNAVAILABLE", `edge-tts command not found: ${cfg.edgeTts.command}`);
    const normalized = speechText
      .replace(/℃/g, "摄氏度")
      .replace(/℉/g, "华氏度")
      .replace(/[~～]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const fallbackVoice = /[\u3400-\u9fff]/.test(normalized) ? "zh-CN-XiaoxiaoNeural" : "en-US-AriaNeural";
    const stripped = normalized.replace(/[^\p{L}\p{N}\s，。！？、；：,.!?;:]/gu, "").replace(/\s+/g, " ").trim();
    const variants: Array<{ voice: string; text: string }> = [{ voice: voice || cfg.edgeTts.defaultVoice, text: normalized }];
    if ((voice || cfg.edgeTts.defaultVoice) !== fallbackVoice) variants.push({ voice: fallbackVoice, text: normalized });
    if (stripped && stripped !== normalized) variants.push({ voice: fallbackVoice, text: stripped });
    // Skip a configured proxy that is not listening on this host (e.g. a dev-machine proxy inherited via env on a server).
    const configuredProxy = (cfg.edgeTts.proxy || "").trim();
    const proxyUsable = configuredProxy ? await this.runtime.proxyReachable(configuredProxy) : false;
    const primaryProxy = proxyUsable ? configuredProxy : "";
    // Edge's service occasionally drops the websocket mid-stream (close 1006 / IncompleteAudio) or a direct
    // connection blips; retry the same/fallback voices three rounds, then retry directly if a proxy was used.
    const planned: Array<{ voice: string; text: string; proxy: string }> = [];
    for (let round = 0; round < 3; round++) for (const v of variants) planned.push({ ...v, proxy: primaryProxy });
    if (primaryProxy) for (const v of variants) planned.push({ ...v, proxy: "" });
    let lastErr: Error | null = null;
    let attemptNo = 0;
    for (const attempt of planned) {
      if (signal?.aborted) throw abortError();
      if (!/[\p{L}\p{N}]/u.test(attempt.text)) continue;
      if (attemptNo > 0) await new Promise((r) => setTimeout(r, Math.min(1500, 250 * attemptNo)));
      if (signal?.aborted) throw abortError();
      attemptNo++;
      const textFile = join(tmpdir(), `nexus-tts-${newId("txt")}.txt`);
      const outFile = join(tmpdir(), `nexus-tts-${newId("mp3")}.mp3`);
      writeFileSync(textFile, attempt.text, "utf8");
      try {
        const args = [...prefixArgs, "--file", textFile, "--voice", attempt.voice, "--write-media", outFile, "--no-progress"];
        if (attempt.proxy) args.push("--proxy", attempt.proxy);
        await new Promise<void>((resolveRun, rejectRun) => {
          const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
          const proc = isCmd
            ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: true })
            : spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
          let stderr = "";
          let killedByAbort = false;
          const onAbort = () => {
            killedByAbort = true;
            try { proc.kill(); } catch { /* ignore */ }
          };
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
          const cleanupAbort = () => { try { signal?.removeEventListener("abort", onAbort); } catch { /* ignore */ } };
          proc.stderr?.on("data", (d) => { stderr += d.toString("utf8"); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
          const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } rejectRun(new HttpError(504, "TTS_TIMEOUT", "TTS synthesis timed out")); }, 30000);
          proc.once("error", (err) => { clearTimeout(timer); cleanupAbort(); rejectRun(new HttpError(500, "TTS_FAILED", err.message)); });
          proc.once("close", (code) => {
            clearTimeout(timer);
            cleanupAbort();
            if (killedByAbort || signal?.aborted) rejectRun(abortError());
            else if (code === 0) resolveRun();
            else rejectRun(new HttpError(502, "TTS_FAILED", `edge-tts exited ${code}: ${stderr.trim().slice(-500)}`));
          });
        });
        if (signal?.aborted) throw abortError();
        if (!existsSync(outFile)) throw new HttpError(502, "TTS_FAILED", "edge-tts produced no output");
        const buf = readFileSync(outFile);
        if (!buf.length) throw new HttpError(502, "TTS_FAILED", "edge-tts produced empty audio");
        return buf;
      } catch (e) {
        if (signal?.aborted) throw abortError();
        lastErr = e instanceof Error ? e : new Error(String(e));
      } finally {
        try { rmSync(textFile, { force: true }); } catch { /* ignore */ }
        try { rmSync(outFile, { force: true }); } catch { /* ignore */ }
      }
    }
    throw lastErr || new HttpError(502, "TTS_FAILED", "edge-tts produced no audio");
  }

  /** Fallback TTS when Edge TTS cannot connect: Baidu Translate TTS returns MP3 over plain HTTPS. */
  private async synthesizeBaiduFallback(speechText: string, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw abortError();
    const clean = String(speechText || "").replace(/\s+/g, " ").trim();
    if (!clean) throw new HttpError(400, "EMPTY_SPEECH", "没有可朗读的文本");
    const chunks: string[] = [];
    let rest = clean;
    while (rest.length > 120) {
      let cut = -1;
      for (let i = Math.min(rest.length - 1, 118); i >= 40; i--) {
        if (/[，。！？、；：,.!?;:\s]/.test(rest[i])) { cut = i + 1; break; }
      }
      if (cut < 0) cut = 120;
      const piece = rest.slice(0, cut).trim();
      if (piece) chunks.push(piece);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    const lan = /[\u3400-\u9fff]/.test(clean) ? "zh" : "en";
    const parts: Buffer[] = [];
    for (const text of chunks) {
      if (signal?.aborted) throw abortError();
      const url = `https://fanyi.baidu.com/gettts?lan=${lan}&text=${encodeURIComponent(text)}&spd=5&source=web`;
      const res = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
          referer: "https://fanyi.baidu.com/",
        },
        signal: timeoutOrAbort(20000, signal),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const ct = String(res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok || !ct.includes("audio") || buf.length < 200) {
        throw new HttpError(502, "TTS_FAILED", `Baidu TTS HTTP ${res.status} (${ct || "unknown"}): ${buf.subarray(0, 160).toString("utf8")}`);
      }
      parts.push(buf);
    }
    if (!parts.length) throw new HttpError(502, "TTS_FAILED", "Baidu TTS produced no audio");
    return Buffer.concat(parts);
  }

  /** Realtime-friendly TTS: tries the selected provider, then falls back to Edge TTS on failure. */
  async synthesizeReliable(userId: string, text: string, providerRaw: string, voiceRaw: string, signal?: AbortSignal): Promise<{ buffer: Buffer; mime: string; file: string }> {
    try {
      return await this.synthesize(userId, text, providerRaw, voiceRaw, signal);
    } catch (e) {
      if (signal?.aborted) throw abortError();
      const choice = this.resolveTtsChoice(userId, providerRaw, voiceRaw);
      if (choice.provider === "edge-tts") throw e;
      const cfg = this.getConfig();
      try {
        return await this.synthesize(userId, text, "edge-tts", cfg.edgeTts.defaultVoice, signal);
      } catch {
        throw e;
      }
    }
  }
}

export default TtsService;
