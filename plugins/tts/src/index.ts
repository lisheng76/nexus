import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { statSync } from "node:fs";
import { join } from "node:path";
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
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

interface AuthLike {
  requireUser(rc: RouteContext): Promise<UserPublic>;
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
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

export interface TtsConfig {
  defaultProvider: "edge-tts" | "openai-tts";
  edgeTts: { command: string; proxy: string; defaultVoice: string };
  openai: { enabled: boolean; baseUrl: string; apiKeyEncrypted: string; model: string; voice: string };
}

const DEFAULT_CONFIG: TtsConfig = {
  defaultProvider: "edge-tts",
  edgeTts: { command: "edge-tts", proxy: process.env.NEXUS_TTS_PROXY || "http://127.0.0.1:7897", defaultVoice: "zh-CN-XiaoxiaoNeural" },
  openai: { enabled: false, baseUrl: "", apiKeyEncrypted: "", model: "tts-1", voice: "alloy" },
};

/** Convert markdown / rich formatting into clean spoken plain text (no formatting symbols). */
export function sanitizeSpeechText(input: string): string {
  let text = String(input || "").replace(/\r\n?/g, "\n");
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = text.replace(/~~~[\s\S]*?~~~/g, "\n");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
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

  constructor(ctx: Context) {
    super(ctx, "tts");
    const db = ctx.db as SqliteDatabase;
    this.masterKey = loadMasterKey(db.dataDir);
    this.cacheDir = join(db.dataDir, "tts-cache");
    mkdirSync(this.cacheDir, { recursive: true });
    const http = ctx.http as HttpServer;
    http.get("/api/v1/tts/voices", async (rc) => {
      await this.requireUser(rc);
      const cfg = this.getConfig();
      const voices = [...EDGE_VOICES];
      if (cfg.openai.enabled) {
        for (const v of ["alloy", "echo", "fable", "onyx", "nova", "shimmer"]) {
          voices.push({ id: v, label: `OpenAI ${v}`, language: "multi", provider: "openai-tts" });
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
      const audio = await this.synthesize(user.id, text, provider, voice);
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
    return (this.ctx as any).auth.requireAdmin(rc);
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
            if (typeof parsed.openai.baseUrl === "string") out.openai.baseUrl = parsed.openai.baseUrl;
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
      if (typeof patch.openai.baseUrl === "string") cfg.openai.baseUrl = patch.openai.baseUrl.trim().replace(/\/+$/, "");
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

  async synthesize(userId: string, text: string, providerRaw: string, voiceRaw: string): Promise<{ buffer: Buffer; mime: string; file: string }> {
    const speechText = sanitizeSpeechText(text);
    if (!speechText) throw new HttpError(400, "EMPTY_SPEECH", "没有可朗读的文本");
    const cfg = this.getConfig();
    let provider = providerRaw && (providerRaw === "openai-tts" || providerRaw === "edge-tts") ? providerRaw : cfg.defaultProvider;
    if (provider === "openai-tts" && !cfg.openai.enabled) provider = "edge-tts";
    const voice = voiceRaw || (provider === "openai-tts" ? cfg.openai.voice : cfg.edgeTts.defaultVoice);
    const hash = createHash("sha256").update(`${provider}|${voice}|${speechText}`).digest("hex");
    const cacheFile = join(this.cacheDir, `${hash}.mp3`);
    if (existsSync(cacheFile)) {
      const buf = readFileSync(cacheFile);
      return { buffer: buf, mime: "audio/mpeg", file: cacheFile };
    }
    let buffer: Buffer;
    if (provider === "openai-tts") {
      const key = cfg.openai.apiKeyEncrypted ? decryptSecret(cfg.openai.apiKeyEncrypted, this.masterKey) : "";
      const baseUrl = cfg.openai.baseUrl || "https://api.openai.com/v1";
      const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: cfg.openai.model, input: speechText, voice, response_format: "mp3" }),
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new HttpError(502, "TTS_UPSTREAM_ERROR", `OpenAI TTS HTTP ${res.status}: ${errText.slice(0, 300)}`);
      }
      buffer = Buffer.from(await res.arrayBuffer());
    } else {
      const command = resolveCommand(cfg.edgeTts.command);
      if (!command) throw new HttpError(500, "TTS_UNAVAILABLE", `edge-tts command not found: ${cfg.edgeTts.command}`);
      const textFile = join(tmpdir(), `nexus-tts-${newId("txt")}.txt`);
      const outFile = join(tmpdir(), `nexus-tts-${newId("mp3")}.mp3`);
      writeFileSync(textFile, speechText, "utf8");
      try {
        const args = ["--file", textFile, "--voice", voice, "--write-media", outFile, "--no-progress"];
        if (cfg.edgeTts.proxy) args.push("--proxy", cfg.edgeTts.proxy);
        await new Promise<void>((resolveRun, rejectRun) => {
          const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
          const proc = isCmd
            ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: true })
            : spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
          let stderr = "";
          proc.stderr?.on("data", (d) => { stderr += d.toString("utf8"); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
          const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } rejectRun(new HttpError(504, "TTS_TIMEOUT", "TTS synthesis timed out")); }, 60000);
          proc.once("error", (err) => { clearTimeout(timer); rejectRun(new HttpError(500, "TTS_FAILED", err.message)); });
          proc.once("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolveRun();
            else rejectRun(new HttpError(502, "TTS_FAILED", `edge-tts exited ${code}: ${stderr.trim().slice(-500)}`));
          });
        });
        if (!existsSync(outFile)) throw new HttpError(502, "TTS_FAILED", "edge-tts produced no output");
        buffer = readFileSync(outFile);
      } finally {
        try { rmSync(textFile, { force: true }); } catch { /* ignore */ }
        try { rmSync(outFile, { force: true }); } catch { /* ignore */ }
      }
    }
    writeFileSync(cacheFile, buffer);
    return { buffer, mime: "audio/mpeg", file: cacheFile };
  }
}

export default TtsService;
