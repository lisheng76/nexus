import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError, newId } from "@nexus/core";

export type VoicePlatform = "windows" | "macos" | "linux" | "android";

export function detectVoicePlatform(): VoicePlatform {
  const prefix = String(process.env.PREFIX || "");
  const termux = process.platform === "android" || prefix.includes("com.termux") || existsSync("/data/data/com.termux/files/usr");
  if (termux) return "android";
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

const ANDROID_PACKAGES = [
  "python-numpy",
  "python-scipy",
  "python-torch",
  "python-torchaudio",
  "python-ctranslate2",
  "python-onnxruntime",
  "python-cryptography",
  "python-pillow",
];

const DOMESTIC_PIP_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple";
const DOMESTIC_TERMUX_MAIN = "https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main";

export interface VoiceModelDef {
  id: string;
  name: string;
  kind: "asr" | "tts";
  engine: "faster-whisper" | "sensevoice" | "cosyvoice";
  subdir: string;
  approxMB: number;
  description: string;
  modelscopeRepo: string;
  huggingfaceRepo: string;
  defaultVoice?: string;
}

export const VOICE_MODELS: VoiceModelDef[] = [
  {
    id: "faster-whisper-base",
    name: "Faster Whisper Base",
    kind: "asr",
    engine: "faster-whisper",
    subdir: "faster-whisper-base",
    approxMB: 145,
    description: "本地语音识别（Whisper base，速度快、资源占用低）",
    modelscopeRepo: "gpustack/faster-whisper-base",
    huggingfaceRepo: "Systran/faster-whisper-base",
  },
  {
    id: "faster-whisper-small",
    name: "Faster Whisper Small（默认）",
    kind: "asr",
    engine: "faster-whisper",
    subdir: "faster-whisper-small",
    approxMB: 460,
    description: "本地语音识别（Whisper small，中文准确率与速度均衡）",
    modelscopeRepo: "gpustack/faster-whisper-small",
    huggingfaceRepo: "Systran/faster-whisper-small",
  },
  {
    id: "faster-whisper-medium",
    name: "Faster Whisper Medium",
    kind: "asr",
    engine: "faster-whisper",
    subdir: "faster-whisper-medium",
    approxMB: 1500,
    description: "本地语音识别（Whisper medium，准确率更高、CPU 较慢）",
    modelscopeRepo: "gpustack/faster-whisper-medium",
    huggingfaceRepo: "Systran/faster-whisper-medium",
  },
  {
    id: "sensevoice-small",
    name: "SenseVoice Small",
    kind: "asr",
    engine: "sensevoice",
    subdir: "SenseVoiceSmall",
    approxMB: 900,
    description: "阿里 SenseVoice 本地语音识别，中文口语与多语种识别效果好",
    modelscopeRepo: "iic/SenseVoiceSmall",
    huggingfaceRepo: "FunAudioLLM/SenseVoiceSmall",
  },
  {
    id: "cosyvoice2-0.5b",
    name: "CosyVoice2 0.5B",
    kind: "tts",
    engine: "cosyvoice",
    subdir: "CosyVoice2-0.5B",
    approxMB: 3372,
    description: "仅下载 Nexus 语音合成所需的 11 个文件，含 CPU 推理加速模型。",
    modelscopeRepo: "iic/CosyVoice2-0.5B",
    huggingfaceRepo: "FunAudioLLM/CosyVoice2-0.5B",
    defaultVoice: "中文女",
  },
];

export interface VoiceRuntimeConfig {
  modelDir: string;
  proxy: string;
  pythonPath: string;
  cosyvoiceRepoDir?: string;
}

interface WorkerPending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface WorkerEntry {
  child: ChildProcessWithoutNullStreams;
  buffer: string;
  seq: number;
  pending: Map<number, WorkerPending>;
  stderr: string;
  ready: Promise<void>;
  alive: boolean;
}

interface JobState {
  status: "idle" | "running" | "done" | "error";
  message?: string;
  detail?: string;
  startedAt?: string;
  finishedAt?: string;
  modelId?: string;
  step?: string;
}

export interface VoiceModelStatus extends VoiceModelDef {
  dir: string;
  downloaded: boolean;
  sizeBytes: number;
  job?: JobState;
  localOnly?: boolean;
}

function dirSize(dir: string): number {
  let total = 0;
  const walk = (abs: string, depth: number) => {
    if (depth > 6) return;
    let entries: any[] = [];
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      // Ignore hidden downloader temp folders (._____temp / .nexus-download) so partial downloads never count.
      if (String(ent.name).startsWith(".")) continue;
      const p = join(abs, ent.name);
      try {
        if (ent.isDirectory()) walk(p, depth + 1);
        else if (ent.isFile()) total += statSync(p).size;
      } catch { /* ignore */ }
    }
  };
  walk(dir, 0);
  return total;
}

/** A model only counts as downloaded when real (non-hidden) model files exist. */
function hasModelFiles(dir: string): boolean {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (String(ent.name).startsWith(".")) continue;
      const p = join(dir, ent.name);
      try {
        if (ent.isDirectory()) {
          if (hasModelFiles(p)) return true;
        } else if (ent.isFile() && statSync(p).size > 0) {
          return true;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return false;
}

/** A downloader temp directory with partial files means the model is still incomplete even if other files exist. */
function hasIncompleteTemp(dir: string): boolean {
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "._____temp" || ent.name === ".nexus-download") {
        if (ent.isDirectory() && readdirSync(join(dir, ent.name)).length > 0) return true;
      }
    }
  } catch { /* ignore */ }
  return false;
}

/** Quick TCP probe used to skip configured proxies that are not running on this machine (e.g. a proxy from another OS). */
export async function isProxyReachable(proxy: string, timeoutMs = 600): Promise<boolean> {
  const raw = String(proxy || "").trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = Number(u.port || (u.protocol === "https:" ? 443 : u.protocol === "socks5:" ? 1080 : 80));
    if (!host || !port) return false;
    return await new Promise<boolean>((resolveProbe) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* ignore */ }
        resolveProbe(ok);
      };
      const sock = net.connect({ host, port });
      const timer = setTimeout(() => finish(false), timeoutMs);
      sock.once("connect", () => finish(true));
      sock.once("error", () => finish(false));
      sock.once("timeout", () => finish(false));
    });
  } catch {
    return false;
  }
}

function pythonCandidates(config: VoiceRuntimeConfig): string[] {
  const out: string[] = [];
  if (config.pythonPath && config.pythonPath.trim()) out.push(config.pythonPath.trim());
  if (process.env.NEXUS_VOICE_PYTHON) out.push(process.env.NEXUS_VOICE_PYTHON);
  if (process.platform === "win32" && existsSync("C:\\Python312\\python.exe")) out.push("C:\\Python312\\python.exe");
  out.push(process.platform === "win32" ? "python.exe" : "python3", "python");
  return Array.from(new Set(out));
}

/** Local model/download/worker manager for ASR/TTS engines. */
export class VoiceRuntime {
  private readonly dataDir: string;
  readonly scriptDir: string;
  private readonly cosyFiles: Record<string, [number, string]>;
  private workers = new Map<string, WorkerEntry>();
  private downloadJobs = new Map<string, JobState>();
  private installJob: JobState = { status: "idle" };
  private installPromise: Promise<void> | null = null;
  private cosyvoiceProbe: { at: number; ok: boolean } | null = null;
  private getConfig: () => VoiceRuntimeConfig;

  constructor(dataDir: string, getConfig: () => VoiceRuntimeConfig) {
    this.dataDir = dataDir;
    this.getConfig = getConfig;
    this.scriptDir = fileURLToPath(new URL("../python/", import.meta.url));
    this.cosyFiles = JSON.parse(readFileSync(join(this.scriptDir, "cosyvoice2-files.json"), "utf8"));
  }

  private get envDir(): string {
    return join(this.dataDir, "voice-env");
  }

  private get systemPython(): string {
    return pythonCandidates(this.getConfig())[0];
  }

  private get venvPython(): string {
    return process.platform === "win32" ? join(this.envDir, "Scripts", "python.exe") : join(this.envDir, "bin", "python");
  }

  private get runtimePython(): string {
    return existsSync(this.venvPython) ? this.venvPython : this.systemPython;
  }

  private requirementsPath(): string {
    const platform = detectVoicePlatform();
    const specific = join(this.scriptDir, `requirements-${platform}.txt`);
    if (existsSync(specific)) return specific;
    return join(this.scriptDir, "requirements.txt");
  }

  private depsMarkerPath(): string {
    let digest = "0";
    try { digest = createHash("sha256").update(readFileSync(this.requirementsPath())).digest("hex").slice(0, 12); } catch { /* ignore */ }
    return join(this.envDir, `.nexus-deps-${detectVoicePlatform()}-${digest}`);
  }

  private ensureDomesticTermuxMirror(): void {
    const prefix = String(process.env.PREFIX || "/data/data/com.termux/files/usr");
    const sources = join(prefix, "etc", "apt", "sources.list");
    try {
      if (!existsSync(sources)) return;
      const text = readFileSync(sources, "utf8");
      if (!text.includes("packages-cf.termux.dev/apt/termux-main")) return;
      const backup = `${sources}.bak-nexus`;
      if (!existsSync(backup)) writeFileSync(backup, text, "utf8");
      writeFileSync(sources, text.replace(/https:\/\/packages-cf\.termux\.dev\/apt\/termux-main/g, DOMESTIC_TERMUX_MAIN), "utf8");
    } catch { /* ignore mirror switch errors; pkg will report its own failure */ }
  }

  /** Whether the managed venv exists and matches the current requirements file. */
  depsReady(): boolean {
    return existsSync(this.venvPython) && existsSync(this.depsMarkerPath());
  }

  /** Path to an executable installed inside the managed venv (edge-tts etc.), if present. */
  localBinary(name: string): string | null {
    const p = process.platform === "win32" ? join(this.envDir, "Scripts", `${name}.exe`) : join(this.envDir, "bin", name);
    try { return existsSync(p) && statSync(p).isFile() ? p : null; } catch { return null; }
  }

  /** Python executable currently used for local engines (venv if present, otherwise system Python). */
  pythonExecutable(): string {
    return this.runtimePython;
  }

  async proxyReachable(proxy: string): Promise<boolean> {
    return await isProxyReachable(proxy);
  }

  /** Whether the CosyVoice Python runtime can actually be imported in the managed env. */
  cosyvoiceAvailable(): boolean {
    const now = Date.now();
    if (this.cosyvoiceProbe && now - this.cosyvoiceProbe.at < 60000) return this.cosyvoiceProbe.ok;
    let ok = false;
    try {
      const py = this.runtimePython;
      if (py) {
        const repoDir = (this.getConfig().cosyvoiceRepoDir || process.env.NEXUS_COSYVOICE_DIR || "").trim();
        const code = [
          "import os,sys,importlib.util as u",
          "for p in (os.environ.get('NEXUS_COSYVOICE_DIR',''), os.environ.get('NEXUS_TTS_PYTHON_DIR','')):",
          "    if p and p not in sys.path: sys.path.insert(0, p)",
          "mods=['cosyvoice','torch','onnxruntime','hyperpyyaml','diffusers','conformer','inflect','einops','soundfile','PIL','ruamel.yaml']",
          "print('1' if all(u.find_spec(m) is not None for m in mods) else '0')",
        ].join("\n");
        const r = spawnSync(py, ["-c", code], {
          env: { ...process.env, NEXUS_COSYVOICE_DIR: repoDir, NEXUS_TTS_PYTHON_DIR: this.scriptDir, PYTHONIOENCODING: "utf-8" },
          encoding: "utf8",
          timeout: 8000,
          windowsHide: true,
        });
        ok = r.status === 0 && String(r.stdout || "").trim().split(/\s+/).pop() === "1";
      }
    } catch { ok = false; }
    this.cosyvoiceProbe = { at: now, ok };
    return ok;
  }

  runtimeInfo(): { python: string; venv: string; depsReady: boolean; cosyvoiceAvailable: boolean; installJob: JobState; platform: VoicePlatform } {
    return { python: this.runtimePython, venv: this.venvPython, depsReady: this.depsReady(), cosyvoiceAvailable: this.cosyvoiceAvailable(), installJob: this.installJob, platform: detectVoicePlatform() };
  }

  /** Ensure the managed Python env and requirements are installed; auto-installs on first use. */
  async ensureRuntimeReady(): Promise<void> {
    if (this.depsReady()) return;
    if (!this.installPromise) this.startInstallDeps();
    if (this.installPromise) await this.installPromise;
    if (!this.depsReady()) {
      const detail = this.installJob.detail || this.installJob.message || "本地语音运行环境安装失败";
      throw new HttpError(503, "VOICE_RUNTIME_UNAVAILABLE", `本地语音运行环境不可用：${detail}`);
    }
  }

  private modelDef(id: string): VoiceModelDef {
    const def = VOICE_MODELS.find((m) => m.id === id);
    if (!def) throw new HttpError(404, "VOICE_MODEL_NOT_FOUND", `Voice model not found: ${id}`);
    return def;
  }

  modelDir(id: string): string {
    const def = this.modelDef(id);
    return resolve(this.getConfig().modelDir || join(this.dataDir, "voice-models"), def.subdir);
  }

  defaultModelId(engine: string): string {
    if (engine === "faster-whisper") return "faster-whisper-small";
    if (engine === "sensevoice") return "sensevoice-small";
    if (engine === "cosyvoice") return "cosyvoice2-0.5b";
    return "";
  }

  listModels(): VoiceModelStatus[] {
    return VOICE_MODELS.map((def) => {
      const dir = this.modelDir(def.id);
      const job = this.downloadJobs.get(def.id);
      const sizeBytes = existsSync(dir) ? dirSize(dir) : 0;
      const hasFiles = existsSync(dir) && hasModelFiles(dir) && !hasIncompleteTemp(dir);
      // Require at least half the expected model size (or a finished download job) so partial downloads
      // left by an interrupted downloader are never treated as usable models.
      const enough = def.engine === "cosyvoice"
        ? Object.entries(this.cosyFiles).every(([path, [bytes]]) => {
            try { return statSync(join(dir, path)).size === bytes; } catch { return false; }
          })
        : sizeBytes >= Math.max(1024 * 1024, Math.floor((def.approxMB || 1) * 1024 * 1024 * 0.5));
      const downloaded = hasFiles && (job ? job.status === "done" && enough : enough);
      return {
        ...def,
        dir,
        downloaded,
        sizeBytes: hasFiles ? sizeBytes : 0,
        job,
      };
    });
  }

  startDownload(id: string): JobState {
    const def = this.modelDef(id);
    const existing = this.downloadJobs.get(id);
    if (existing?.status === "running") return existing;
    const dest = this.modelDir(id);
    const cfg = this.getConfig();
    const job: JobState = { status: "running", modelId: id, startedAt: new Date().toISOString(), message: "正在准备本地语音运行环境", step: "runtime" };
    this.downloadJobs.set(id, job);
    void (async () => {
      let outBuf = "";
      let errBuf = "";
      let child: ChildProcessWithoutNullStreams;
      try {
        mkdirSync(resolve(dest, ".."), { recursive: true });
        // Model files are downloaded directly from domestic mirrors with Python stdlib only,
        // so downloading never depends on platform-specific inference packages being installed.
        const proxy = cfg.proxy && await this.proxyReachable(cfg.proxy) ? cfg.proxy : "";
        if (cfg.proxy && !proxy) job.message = "代理不可用，正在直连下载";
        else job.message = "准备下载";
        job.step = "modelscope";
        const script = join(this.scriptDir, "voice_model_manager.py");
        const args = [
          script,
          "download",
          "--primary-repo", def.modelscopeRepo,
          "--fallback-repo", def.huggingfaceRepo,
          "--dest", dest,
          "--proxy", proxy,
        ];
        child = spawn(this.runtimePython, args, { env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" }, windowsHide: true });
      } catch (e) {
        job.status = "error";
        job.message = "无法启动下载进程";
        job.detail = String((e as Error)?.message || e);
        job.finishedAt = new Date().toISOString();
        return;
      }
      child.stdout.on("data", (d) => {
        outBuf += d.toString("utf8");
        let idx;
        while ((idx = outBuf.indexOf("\n")) >= 0) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.event === "start") { job.step = String(ev.provider || ""); job.message = `正在从 ${ev.provider} 下载 ${ev.repo || ""}`; }
            else if (ev.event === "progress") {
              const total = Number(ev.total || 0);
              const done = Number(ev.done || 0);
              const pct = total > 0 ? ` (${Math.min(100, Math.floor((done / total) * 100))}%)` : "";
              job.message = `正在下载 ${String(ev.file || "模型文件")}${pct}`;
            }
            else if (ev.event === "provider_failed") { job.detail = String(ev.error || ""); job.message = "主下载源失败，尝试备用下载源"; }
            else if (ev.event === "done") { job.message = "下载完成"; job.detail = String(ev.path || ""); }
          } catch { /* non-json progress line */ }
        }
      });
      child.stderr.on("data", (d) => { errBuf += d.toString("utf8"); if (errBuf.length > 8000) errBuf = errBuf.slice(-8000); });
      child.on("error", (err) => {
        job.status = "error"; job.message = "下载失败"; job.detail = err.message; job.finishedAt = new Date().toISOString();
      });
      child.on("close", (code) => {
        if (job.status === "error") return;
        if (code === 0) {
          job.status = "done"; job.message = "下载完成"; job.finishedAt = new Date().toISOString();
          // Warm the newly downloaded local engine in the background so the first voice turn is fast.
          try { void this.ensureWorker(def.engine, dest).catch(() => {}); } catch { /* ignore */ }
        } else {
          job.status = "error"; job.message = "下载失败"; job.detail = (job.detail || errBuf).slice(-1000); job.finishedAt = new Date().toISOString();
        }
      });
    })();
    return job;
  }

  /** Start loading a downloaded local model in the background without throwing. */
  warmup(engine: string, modelId: string): void {
    try {
      const id = modelId || this.defaultModelId(engine);
      if (!id) return;
      const dir = this.modelDir(id);
      if (!hasModelFiles(dir)) return;
      void this.ensureWorker(engine, dir).catch(() => {});
    } catch { /* ignore warmup errors */ }
  }

  deleteModel(id: string): void {
    const job = this.downloadJobs.get(id);
    if (job?.status === "running") throw new HttpError(409, "DOWNLOAD_IN_PROGRESS", "模型正在下载中，无法删除");
    const dir = this.modelDir(id);
    rmSync(dir, { recursive: true, force: true });
    this.downloadJobs.delete(id);
  }

  getInstallJob(): JobState {
    return this.installJob;
  }

  startInstallDeps(): JobState {
    if (this.installPromise) return this.installJob;
    const job: JobState = { status: "running", step: "venv", message: "正在创建 Python 虚拟环境", startedAt: new Date().toISOString() };
    this.installJob = job;
    const script = this.requirementsPath();
    const runCmd = (cmd: string, args: string[], step: string, label: string, timeoutMs = 600000) => new Promise<{ code: number; out: string }>((resolveRun) => {
      job.step = step; job.message = label;
      let out = "";
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      const done = (code: number, extra = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (extra) out += extra;
        resolveRun({ code, out });
      };
      const timer = setTimeout(() => {
        try { child?.kill(); } catch { /* ignore */ }
        done(-1, `\n命令超时（${label}）`);
      }, timeoutMs);
      timer.unref?.();
      try {
        child = spawn(cmd, args, { env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", DEBIAN_FRONTEND: "noninteractive" }, windowsHide: true });
      } catch (e) {
        done(-1, String((e as Error)?.message || e));
        return;
      }
      child.stdout.on("data", (d) => { out += d.toString("utf8"); if (out.length > 12000) out = out.slice(-12000); });
      child.stderr.on("data", (d) => { out += d.toString("utf8"); if (out.length > 12000) out = out.slice(-12000); });
      child.on("error", (e) => done(-1, "\n" + e.message));
      child.on("close", (code) => done(code ?? -1));
    });
    const probeScore = async (py: string): Promise<number> => {
      const r = await runCmd(py, ["-c", "import importlib.util as u; print(sum(bool(u.find_spec(m)) for m in ['torch','torchaudio','modelscope','funasr','faster_whisper','edge_tts','kaldi_native_fbank']))"], "probe", "检测 Python 环境", 15000);
      if (r.code !== 0) return -1;
      const n = parseInt((r.out.match(/\d+/) || ["0"])[0], 10);
      return Number.isFinite(n) ? n : 0;
    };
    this.installPromise = (async () => {
      try {
        const platform = detectVoicePlatform();
        if (platform === "android") {
          this.ensureDomesticTermuxMirror();
          const pkg = process.env.PREFIX ? join(String(process.env.PREFIX), "bin", "pkg") : "/data/data/com.termux/files/usr/bin/pkg";
          const update = await runCmd(pkg, ["update", "-y"], "pkg-update", "正在更新 Termux 软件源（国内镜像）", 180000);
          if (update.code !== 0) throw new Error(update.out.slice(-1200));
          const install = await runCmd(pkg, ["install", "-y", ...ANDROID_PACKAGES], "pkg", "正在安装 Android/Termux 原生语音依赖（国内镜像）", 900000);
          if (install.code !== 0) throw new Error(install.out.slice(-1600));
        }
        if (!existsSync(this.venvPython)) {
          // Pick the base Python that already ships heavy/frequent packages (conda pythons often already have torch/modelscope).
          let base = this.systemPython;
          let best = -1;
          for (const candidate of pythonCandidates(this.getConfig())) {
            const score = await probeScore(candidate);
            if (score > best) { best = score; base = candidate; }
            if (score >= 4) break;
          }
          const r = await runCmd(base, ["-m", "venv", "--system-site-packages", this.envDir], "venv", "正在创建 Python 虚拟环境", 180000);
          if (r.code !== 0) throw new Error(r.out.slice(-1200));
        }
        const pipArgs = ["-m", "pip", "install", "--disable-pip-version-check", "--retries", "3", "--timeout", "60"];
        // Default to a domestic PyPI mirror; NEXUS_PIP_INDEX_URL can override it.
        pipArgs.push("-i", process.env.NEXUS_PIP_INDEX_URL || DOMESTIC_PIP_INDEX);
        const pip = await runCmd(this.runtimePython, [...pipArgs, "-r", script], "pip", `正在安装语音识别/合成依赖（${platform}，国内镜像）`, 900000);
        if (pip.code !== 0) throw new Error(pip.out.slice(-1600));
        if (platform === "android") {
          // funasr/librosa declare native-only dependencies (sentencepiece, safetensors, numba, ...)
          // that have no Android wheels. Install the engines themselves without deps; the
          // Android requirements above and the pure-Python sentencepiece fallback cover runtime.
          const noDeps = await runCmd(
            this.runtimePython,
            [...pipArgs, "--no-deps", "funasr>=1.2.0", "librosa>=0.10.0", "diffusers==0.29.0"],
            "pip-engines",
            "正在安装 Android 语音识别/合成引擎（国内镜像）",
            600000,
          );
          if (noDeps.code !== 0) throw new Error(noDeps.out.slice(-1600));
        }
        this.cosyvoiceProbe = null;
        writeFileSync(this.depsMarkerPath(), new Date().toISOString());
        job.status = "done"; job.message = "依赖安装完成"; job.finishedAt = new Date().toISOString();
      } catch (e) {
        job.status = "error"; job.message = "依赖安装失败"; job.detail = String((e as Error)?.message || e).slice(-1600); job.finishedAt = new Date().toISOString();
      } finally {
        this.installPromise = null;
      }
    })();
    return job;
  }

  private async ensureWorker(engine: string, modelDir: string): Promise<WorkerEntry> {
    const key = `${engine}|${modelDir}`;
    const existing = this.workers.get(key);
    if (existing?.alive) {
      await existing.ready.catch(() => {});
      if (existing.alive) return existing;
    }
    await this.ensureRuntimeReady();
    const script = join(this.scriptDir, "voice_worker.py");
    const child = spawn(this.runtimePython, [script, "serve", "--engine", engine, "--model", modelDir], {
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONUNBUFFERED: "1",
        ...(this.getConfig().cosyvoiceRepoDir ? { NEXUS_COSYVOICE_DIR: this.getConfig().cosyvoiceRepoDir } : {}),
      },
      windowsHide: true,
    });
    const entry: WorkerEntry = {
      child,
      buffer: "",
      seq: 0,
      pending: new Map(),
      stderr: "",
      alive: true,
      ready: Promise.resolve(),
    };
    let resolveReady!: () => void;
    let rejectReady!: (e: Error) => void;
    let settledReady = false;
    entry.ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
    child.stdout.on("data", (d) => {
      entry.buffer += d.toString("utf8");
      let idx;
      while ((idx = entry.buffer.indexOf("\n")) >= 0) {
        const line = entry.buffer.slice(0, idx).trim();
        entry.buffer = entry.buffer.slice(idx + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if ("ready" in msg && !settledReady) {
          settledReady = true;
          if (msg.ready) resolveReady();
          else rejectReady(new Error(String(msg.error || "voice worker failed to start")));
          continue;
        }
        const id = Number(msg.id || 0);
        const pending = entry.pending.get(id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        entry.pending.delete(id);
        if (msg.ok) pending.resolve(msg);
        else pending.reject(new Error(String(msg.error || "voice worker error")));
      }
    });
    child.stderr.on("data", (d) => { entry.stderr += d.toString("utf8"); if (entry.stderr.length > 8000) entry.stderr = entry.stderr.slice(-8000); });
    const failAll = (err: Error) => {
      entry.alive = false;
      // The worker is unusable from here on; stop it so a broken-pipe worker cannot linger.
      try { child.kill(); } catch { /* already gone */ }
      if (!settledReady) { settledReady = true; rejectReady(err); }
      for (const p of entry.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      entry.pending.clear();
      if (this.workers.get(key) === entry) this.workers.delete(key);
    };
    child.on("error", (e) => failAll(new Error(`无法启动本地语音引擎：${e.message}`)));
    child.on("close", (code) => failAll(new Error(`本地语音引擎已退出 (${code ?? "?"}): ${entry.stderr.trim().slice(-400)}`)));
    // A worker that exits closes its stdin pipe; the resulting async EPIPE must fail the pending call
    // instead of surfacing as an unhandled 'error' event, which would crash the whole gateway.
    child.stdin.on("error", (e) => failAll(new Error(`本地语音引擎连接已断开: ${e.message}`)));
    this.workers.set(key, entry);
    const readyTimer = setTimeout(() => {
      if (!settledReady) failAll(new Error(`本地语音引擎加载超时：${engine}`));
    }, 180000);
    readyTimer.unref?.();
    try {
      await entry.ready;
    } finally {
      clearTimeout(readyTimer);
    }
    return entry;
  }

  private async workerCall(engine: string, modelDir: string, action: string, payload: Record<string, unknown>, timeoutMs = 180000): Promise<any> {
    if (!existsSync(modelDir)) throw new HttpError(409, "VOICE_MODEL_NOT_DOWNLOADED", `本地语音模型尚未下载：${modelDir}`);
    const entry = await this.ensureWorker(engine, modelDir);
    const id = ++entry.seq;
    return await new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        rejectCall(new Error(`本地语音引擎响应超时：${action}`));
      }, timeoutMs);
      entry.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      try {
        entry.child.stdin.write(JSON.stringify({ id, action, ...payload }) + "\n", (err) => {
          if (!err) return;
          clearTimeout(timer);
          entry.pending.delete(id);
          rejectCall(err instanceof Error ? err : new Error(String(err)));
        });
      } catch (e) {
        clearTimeout(timer);
        entry.pending.delete(id);
        rejectCall(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private async convertToWav(audio: Buffer, mime: string): Promise<{ wavPath: string; cleanup: () => void }> {
    const extMap: Record<string, string> = {
      "audio/webm": ".webm", "video/webm": ".webm", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "video/mp4": ".mp4",
      "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav",
      "audio/flac": ".flac", "audio/aac": ".aac",
    };
    const ext = extMap[String(mime || "").toLowerCase()] || ".webm";
    const base = compileTempBase("audio", ext);
    const wavPath = `${base}.wav`;
    const ffmpeg = process.env.NEXUS_FFMPEG || "ffmpeg";
    const cleanup = () => {
      try { rmSync(base, { force: true }); } catch { /* ignore */ }
      try { rmSync(wavPath, { force: true }); } catch { /* ignore */ }
    };
    if (ext === ".wav") {
      writeFileSync(wavPath, audio);
      return { wavPath, cleanup };
    }
    writeFileSync(base, audio);
    const result = await new Promise<{ code: number; err: string }>((resolveRun, rejectRun) => {
      const child = spawn(ffmpeg, ["-y", "-loglevel", "error", "-i", base, "-ar", "16000", "-ac", "1", "-f", "wav", wavPath], { windowsHide: true });
      let err = "";
      child.stderr.on("data", (d) => { err += d.toString("utf8"); if (err.length > 4000) err = err.slice(-4000); });
      child.on("error", (e) => rejectRun(new Error(`ffmpeg 启动失败：${e.message}`)));
      child.on("close", (code) => resolveRun({ code: code ?? -1, err }));
    });
    if (result.code !== 0 || !existsSync(wavPath)) {
      cleanup();
      throw new HttpError(500, "AUDIO_DECODE_FAILED", `音频转码失败：${result.err.trim().slice(-300)}`);
    }
    return { wavPath, cleanup };
  }

  async transcribeLocal(engine: string, modelId: string, audio: Buffer, mime: string, language = ""): Promise<string> {
    const actualId = modelId || this.defaultModelId(engine);
    const modelDir = this.modelDir(actualId);
    const converted = await this.convertToWav(audio, mime);
    try {
      const res = await this.workerCall(engine, modelDir, "transcribe", { audioPath: converted.wavPath, language: language || "" }, 240000);
      return String(res.text || "").trim();
    } finally {
      converted.cleanup();
    }
  }

  async synthesizeLocal(engine: string, modelId: string, text: string, voice: string): Promise<{ buffer: Buffer; mime: string }> {
    const actualId = modelId || this.defaultModelId(engine);
    const modelDir = this.modelDir(actualId);
    const outPath = `${compileTempBase("speech", ".wav")}`;
    try {
      await this.workerCall(engine, modelDir, "synthesize", { text, voice, audioPath: outPath }, 300000);
      if (!existsSync(outPath)) throw new Error("local TTS produced no audio file");
      return { buffer: readFileSync(outPath), mime: "audio/wav" };
    } finally {
      try { rmSync(outPath, { force: true }); } catch { /* ignore */ }
    }
  }

  dispose(): void {
    for (const entry of this.workers.values()) {
      try { entry.child.stdin.write(JSON.stringify({ id: 0, action: "shutdown" }) + "\n"); } catch { /* ignore */ }
      try { entry.child.kill(); } catch { /* ignore */ }
    }
    this.workers.clear();
  }
}

function compileTempBase(prefix: string, ext: string): string {
  const dir = tmpdir();
  const name = `nexus-${prefix}-${newId("v")}${ext.startsWith(".") ? ext : "." + ext}`;
  return join(dir, name);
}
