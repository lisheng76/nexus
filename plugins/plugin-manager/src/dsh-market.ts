import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, asString, isRecord, nowIso, type HttpServer, type RouteContext } from "@nexus/core";
import type { SqliteDatabase } from "@nexus/plugin-storage-sqlite";

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

export interface DshMarketConfig {
  profile: string;
  sources: string[];
  proxy: string;
}

export interface DshMarketPluginVersion {
  version: string;
  installSpec: string;
  publishTimestamp?: number;
  enginesDsh?: string;
  sourceType?: string;
  registry?: string;
  commit?: string;
  path?: string;
}

export interface DshMarketPlugin {
  name: string;
  slug?: string;
  title: string;
  description: string;
  author: string;
  category: string;
  version: string;
  versions: DshMarketPluginVersion[];
  installSpec: string;
  tags: string[];
  features: string[];
  repo?: string;
  homepage?: string;
  icon?: string;
  stars?: number;
  forks?: number;
  verified?: boolean;
  updatedAt?: string;
  addedAt?: string;
  source: "hub" | "format1";
  installed?: boolean;
  installedVersion?: string;
}

interface MarketCatalog {
  source: string;
  format: "hub" | "format1";
  title: string;
  description: string;
  categories: Array<{ id: string; title: string }>;
  plugins: DshMarketPlugin[];
  fetchedAt: number;
}

const CONFIG_KEY = "dsh_market_config";
const DEFAULT_SOURCE = "https://api.dsh-plugin.org/plugins.zh.json";
const DEFAULT_PROFILE = "headless";
const CATALOG_TTL_MS = 10 * 60 * 1000;
const HUB_CATEGORY_TITLES: Record<string, string> = {
  interface: "界面与体验",
  session: "会话与消息",
  memory: "记忆与上下文",
  tools: "工具与能力",
  agent: "技能与智能体",
  workflow: "工作流与自动化",
  integration: "集成与连接",
  model: "模型与推理",
  dev: "开发与运维",
  knowledge: "数据与知识",
  fun: "娱乐",
  other: "其他",
};
const PROTECTED_DSH_PACKAGES = new Set(["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-tui"]);

const IS_WINDOWS = process.platform === "win32";
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

function stripAnsi(text: string): string {
  return String(text || "").replace(ANSI_RE, "");
}

function clampString(text: any, max: number): string {
  const s = typeof text === "string" ? text : "";
  return s.length > max ? s.slice(0, max) : s;
}

function localized(value: any): string {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    for (const key of ["zh", "zh-CN", "zh-cn", "en"]) {
      if (typeof value[key] === "string" && value[key]) return value[key] as string;
    }
    for (const val of Object.values(value)) {
      if (typeof val === "string" && val) return val;
    }
  }
  return "";
}

function parseSemver(value: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(String(value || "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a) || [0, 0, 0];
  const pb = parseSemver(b) || [0, 0, 0];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  const apre = /-(.+)$/.exec(String(a))?.[1] || "";
  const bpre = /-(.+)$/.exec(String(b))?.[1] || "";
  if (apre && !bpre) return -1;
  if (!apre && bpre) return 1;
  return apre.localeCompare(bpre);
}

function cleanVersion(raw: any): string {
  return String(raw || "").trim().replace(/^v(?=\d)/i, "");
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolveOpen(ok);
    };
    try {
      const socket = net.connect({ host, port });
      socket.setTimeout(250, () => { socket.destroy(); finish(false); });
      socket.once("connect", () => { socket.destroy(); finish(true); });
      socket.once("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function quoteCmdArg(value: string): string {
  const s = String(value).replace(/\r?\n/g, " ");
  if (s === "") return '""';
  if (/^[A-Za-z0-9_./:\\@-]+$/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

function runProcess(bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolveRun) => {
    const timeoutMs = opts.timeoutMs ?? 120000;
    const env = opts.env || process.env;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const done = (result: RunResult) => {
      if (settled) return;
      settled = true;
      resolveRun(result);
    };
    try {
      const lower = bin.toLowerCase();
      if (/\.(mjs|cjs|js)$/.test(lower)) {
        child = spawn(process.execPath, [bin, ...args], { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } else if (IS_WINDOWS && /\.(cmd|bat)$/.test(lower)) {
        const line = [bin, ...args].map(quoteCmdArg).join(" ");
        const comspec = process.env.ComSpec || "cmd.exe";
        child = spawn(comspec, ["/d", "/s", "/c", '"' + line + '"'], {
          cwd: opts.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } else {
        child = spawn(bin, args, { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      }
    } catch (error) {
      done({ code: 1, stdout: "", stderr: String((error as Error)?.message || error) });
      return;
    }
    const append = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString("utf8");
      return next.length > 80000 ? next.slice(-80000) : next;
    };
    child.stdout?.on("data", (d: Buffer) => { stdout = append(stdout, d); });
    child.stderr?.on("data", (d: Buffer) => { stderr = append(stderr, d); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      if (IS_WINDOWS && child.pid) {
        try { execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch { /* ignore */ }
      }
      done({ code: 124, stdout, stderr: (stderr + `\nTimed out after ${timeoutMs} ms`).trim(), timedOut: true });
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      done({ code: 1, stdout, stderr: stderr + String((error as Error)?.message || error) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      done({ code: typeof code === "number" ? code : 1, stdout, stderr });
    });
  });
}

function listCommonDshDirs(): string[] {
  const home = homedir();
  const dirs: string[] = [];
  const add = (p: string | undefined | null) => {
    if (!p) return;
    const clean = String(p);
    if (clean && !dirs.includes(clean)) dirs.push(clean);
  };
  for (const part of String(process.env.PATH || "").split(delimiter)) add(part);
  add(join(home, "AppData", "Roaming", "npm"));
  if (process.env.APPDATA) add(join(process.env.APPDATA, "npm"));
  add(join(home, ".local", "bin"));
  add(join(home, ".npm-global", "bin"));
  add(join(home, ".bun", "bin"));
  add("/usr/local/bin");
  return dirs;
}

function resolveDshBinary(): string | null {
  const configured = String(process.env.NEXUS_DSH_BIN || "").trim();
  const tryFile = (p: string) => {
    try { return statSync(p).isFile() ? p : null; } catch { return null; }
  };
  const searchNames = IS_WINDOWS ? ["dsh.cmd", "dsh.exe", "dsh.bat", "dsh"] : ["dsh"];
  if (configured) {
    if (existsSync(configured) && tryFile(configured)) return configured;
    if (/[\\/]/.test(configured) || /\.[a-z0-9]+$/i.test(configured)) {
      if (IS_WINDOWS && !/\.[a-z0-9]+$/i.test(configured)) {
        for (const ext of [".cmd", ".exe", ".bat"]) {
          const hit = tryFile(configured + ext);
          if (hit) return hit;
        }
      }
    } else {
      for (const dir of listCommonDshDirs()) {
        for (const name of searchNames) {
          const hit = tryFile(join(dir, name));
          if (hit) return hit;
        }
      }
    }
  }
  for (const dir of listCommonDshDirs()) {
    for (const name of searchNames) {
      const hit = tryFile(join(dir, name));
      if (hit) return hit;
    }
  }
  return null;
}

function validateSourceUrl(raw: string): string {
  const value = raw.trim();
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new HttpError(400, "DSH_INVALID_SOURCE", "索引源必须是有效的 URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HttpError(400, "DSH_INVALID_SOURCE", "索引源仅支持 http(s)");
  if (parsed.username || parsed.password) throw new HttpError(400, "DSH_INVALID_SOURCE", "索引源不能包含用户名或密码");
  if (parsed.hash) throw new HttpError(400, "DSH_INVALID_SOURCE", "索引源不能包含 # 片段");
  if (value.length > 1000) throw new HttpError(400, "DSH_INVALID_SOURCE", "索引源地址过长");
  return value;
}

function validateProfileName(value: string): string {
  const s = String(value || "").trim();
  if (!/^[a-zA-Z0-9_.-]{1,40}$/.test(s) || s.startsWith("-")) throw new HttpError(400, "DSH_INVALID_PROFILE", "profile 名称无效");
  return s;
}

function validatePluginName(value: string): string {
  const s = String(value || "").trim();
  if (s.length < 1 || s.length > 200 || s.startsWith("-")) throw new HttpError(400, "DSH_INVALID_PACKAGE", "插件包名无效");
  if (!/^(@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(s)) throw new HttpError(400, "DSH_INVALID_PACKAGE", "插件包名无效");
  return s;
}

function validateInstallSpec(value: string): string {
  const s = String(value || "").trim();
  if (!s || s.length > 1000 || s.startsWith("-")) throw new HttpError(400, "DSH_INVALID_PACKAGE", "安装 spec 无效");
  const npmSpec = /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9.^~+:._-]+)?$/;
  const ghSpec = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[A-Za-z0-9._-]+)?$/;
  const gitSpec = /^git\+https:\/\/[^\s]+$/;
  if (!npmSpec.test(s) && !ghSpec.test(s) && !gitSpec.test(s)) throw new HttpError(400, "DSH_INVALID_PACKAGE", "安装 spec 无效");
  return s;
}

function specFromInstallCommand(command: any): string {
  const text = typeof command === "string" ? command.trim() : "";
  const idx = text.indexOf(" add ");
  if (idx < 0) return "";
  return text.slice(idx + 5).trim();
}

function normalizedHubCatalog(source: string, payload: any[], fetchedAt: number): MarketCatalog {
  const plugins: DshMarketPlugin[] = [];
  const seenCategories = new Set<string>();
  for (const raw of payload) {
    if (!isRecord(raw)) continue;
    const pkg = isRecord(raw.r) && typeof raw.r.npmPackage === "string" ? raw.r.npmPackage : "";
    const slug = typeof raw.s === "string" ? raw.s : "";
    const name = pkg || slug || (typeof raw.n === "string" ? raw.n : "");
    if (!name) continue;
    const version = cleanVersion(raw.vr) || String(raw.v || "");
    const repo = isRecord(raw.r) && typeof raw.r.repo === "string" ? raw.r.repo : "";
    const cmdSpec = specFromInstallCommand(raw.ic);
    let installSpec = "";
    if (pkg) {
      const semverish = parseSemver(version) ? version : (/^[0-9][0-9A-Za-z.+-]*$/.test(version) ? version : "");
      installSpec = semverish ? `${pkg}@${semverish}` : pkg;
    } else if (cmdSpec) {
      installSpec = cmdSpec;
    } else if (repo) {
      installSpec = `github:${repo}`;
    }
    if (!installSpec) installSpec = name;
    const category = typeof raw.c === "string" && raw.c ? raw.c : "other";
    seenCategories.add(category);
    const tags = Array.isArray(raw.t) ? raw.t.filter((x: any) => typeof x === "string").slice(0, 40) : [];
    const features = Array.isArray(raw.f) ? raw.f.filter((x: any) => typeof x === "string").slice(0, 20) : [];
    plugins.push({
      name,
      slug: slug || undefined,
      title: typeof raw.n === "string" && raw.n ? raw.n : name,
      description: clampString(raw.d, 2000),
      author: typeof raw.o === "string" ? raw.o : "",
      category,
      version,
      versions: version ? [{ version, installSpec }] : [],
      installSpec,
      tags,
      features,
      repo: repo || undefined,
      homepage: repo ? `https://github.com/${repo}` : (slug ? `https://dsh-plugin.org/plugins/${slug}` : undefined),
      stars: typeof raw.sg === "number" ? raw.sg : undefined,
      forks: typeof raw.fk === "number" ? raw.fk : undefined,
      verified: raw.v === "verified",
      updatedAt: typeof raw.u === "string" ? raw.u : undefined,
      addedAt: typeof raw.a === "string" ? raw.a : undefined,
      source: "hub",
    });
  }
  const categories = Object.entries(HUB_CATEGORY_TITLES)
    .filter(([id]) => seenCategories.has(id) || id !== "other")
    .map(([id, title]) => ({ id, title }));
  return {
    source,
    format: "hub",
    title: "DSH Plugin Hub",
    description: "DeepSeek Harness 社区插件市场（dsh-plugin.org）",
    categories,
    plugins,
    fetchedAt,
  };
}

function normalizedFormat1Catalog(source: string, payload: any, fetchedAt: number): MarketCatalog {
  const plugins: DshMarketPlugin[] = [];
  const metadata = isRecord(payload.metadata) ? payload.metadata : {};
  const catMap = isRecord(metadata.categories) ? metadata.categories : {};
  const categories = Object.entries(catMap).map(([id, meta]) => ({
    id,
    title: localized(isRecord(meta) ? meta.title : meta) || id,
  }));
  const rawPlugins = Array.isArray(payload.plugins) ? payload.plugins : [];
  for (const raw of rawPlugins) {
    if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) continue;
    const name = raw.name;
    const versionsRaw = Array.isArray(raw.versions) ? raw.versions : [];
    const versions: DshMarketPluginVersion[] = [];
    for (const v of versionsRaw) {
      if (!isRecord(v) || typeof v.version !== "string") continue;
      const src = isRecord(v.source) ? v.source : {};
      const sourceType = typeof src.type === "string" ? src.type : "";
      let installSpec = "";
      let registry = "";
      let commit = "";
      let path = "";
      if (sourceType === "npm") {
        installSpec = `${name}@${v.version}`;
        registry = typeof src.registry === "string" ? src.registry : "";
      } else if (sourceType === "git" && typeof src.url === "string") {
        const url = src.url.endsWith(".git") ? src.url : `${src.url}.git`;
        commit = typeof src.commit === "string" ? src.commit : "";
        path = typeof src.path === "string" ? src.path : "";
        installSpec = `git+${url}#${commit}${path ? `&path:/${path}` : ""}`;
      }
      versions.push({
        version: v.version,
        installSpec,
        publishTimestamp: typeof v.publishTimestamp === "number" ? v.publishTimestamp : undefined,
        enginesDsh: isRecord(v.engines) && typeof v.engines.dsh === "string" ? v.engines.dsh : undefined,
        sourceType: sourceType || undefined,
        registry: registry || undefined,
        commit: commit || undefined,
        path: path || undefined,
      });
    }
    versions.sort((a, b) => compareVersions(b.version, a.version));
    const best = versions.find((v) => v.installSpec);
    const meta = isRecord(raw.metadata) ? raw.metadata : {};
    const repoObj = isRecord(raw.repository) ? raw.repository : null;
    const repo = repoObj && typeof repoObj.url === "string" ? repoObj.url : (typeof raw.repository === "string" ? raw.repository : "");
    const category = typeof meta.category === "string" ? meta.category : "";
    const labels = Array.isArray(meta.labels) ? meta.labels.filter((x: any) => typeof x === "string") : [];
    plugins.push({
      name,
      title: localized(raw.title) || name,
      description: clampString(localized(raw.description), 2000),
      author: typeof raw.author === "string" ? raw.author : "",
      category: category || "other",
      version: best?.version || versions[0]?.version || "",
      versions,
      installSpec: best?.installSpec || name,
      tags: labels,
      features: [],
      repo: repo || undefined,
      homepage: typeof raw.homepage === "string" ? raw.homepage : undefined,
      icon: typeof raw.icon === "string" ? raw.icon : undefined,
      source: "format1",
    });
  }
  return {
    source,
    format: "format1",
    title: localized(payload.title) || "DSH Plugin Index",
    description: localized(payload.description),
    categories,
    plugins,
    fetchedAt,
  };
}

export class DshMarketController {
  private readonly db: SqliteDatabase;
  private readonly http: HttpServer;
  private readonly auth: AuthLike;
  private readonly audit: AuditLike | null;
  private readonly catalogCache = new Map<string, MarketCatalog>();
  private readonly inflight = new Map<string, Promise<MarketCatalog>>();
  private dshVersionCache: { bin: string; at: number; version: string } | null = null;
  private profileQueue: Promise<unknown> = Promise.resolve();

  constructor(ctx: { db: SqliteDatabase; http: HttpServer; auth: AuthLike; audit?: AuditLike | null }) {
    this.db = ctx.db;
    this.http = ctx.http;
    this.auth = ctx.auth;
    this.audit = ctx.audit || null;
    this.registerRoutes();
  }

  private registerRoutes(): void {
    this.http.get("/api/v1/admin/plugins/dsh/status", async (rc) => {
      await this.auth.requireAdmin(rc);
      rc.sendJson(200, await this.status());
    });
    this.http.get("/api/v1/admin/plugins/dsh/market", async (rc) => {
      await this.auth.requireAdmin(rc);
      rc.sendJson(200, await this.marketSearch(rc));
    });
    this.http.post("/api/v1/admin/plugins/dsh/install", async (rc) => {
      const actor = await this.auth.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const result = await this.installPlugin(body);
      this.audit?.log(actor, "plugin.dsh.install", "dsh_plugin", result.name, { profile: result.profile, spec: result.spec });
      rc.sendJson(201, result);
    });
    this.http.post("/api/v1/admin/plugins/dsh/uninstall", async (rc) => {
      const actor = await this.auth.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const name = validatePluginName(String(body.name || ""));
      const result = await this.uninstallPlugin(name);
      this.audit?.log(actor, "plugin.dsh.uninstall", "dsh_plugin", name, { profile: result.profile });
      rc.sendJson(200, result);
    });
    this.http.post("/api/v1/admin/plugins/dsh/toggle", async (rc) => {
      const actor = await this.auth.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const name = validatePluginName(String(body.name || ""));
      if (typeof body.enabled !== "boolean") throw new HttpError(400, "VALIDATION_ERROR", "enabled must be boolean");
      const result = await this.togglePlugin(name, body.enabled);
      this.audit?.log(actor, "plugin.dsh.toggle", "dsh_plugin", name, { profile: result.profile, enabled: body.enabled });
      rc.sendJson(200, result);
    });
    this.http.put("/api/v1/admin/plugins/dsh/config", async (rc) => {
      const actor = await this.auth.requireAdmin(rc);
      const body = await rc.readJson();
      if (!isRecord(body)) throw new HttpError(400, "VALIDATION_ERROR", "JSON object required");
      const config = this.updateConfig(body, actor);
      rc.sendJson(200, { config });
    });
  }

  private get dshHome(): string {
    const envHome = String(process.env.NEXUS_DSH_HOME || process.env.DSH_HOME || "").trim();
    return envHome ? resolve(envHome) : join(homedir(), ".dsh");
  }

  private profileDir(profile: string): string {
    return join(this.dshHome, "profiles", profile);
  }

  private getConfig(): DshMarketConfig {
    const row = this.db.get<any>("SELECT value FROM settings WHERE key = ?", CONFIG_KEY);
    let parsed: any = null;
    if (row?.value) {
      try { parsed = JSON.parse(row.value); } catch { parsed = null; }
    }
    const sources = Array.isArray(parsed?.sources)
      ? parsed.sources.filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim()).slice(0, 10)
      : [];
    return {
      profile: typeof parsed?.profile === "string" && /^[a-zA-Z0-9_.-]{1,40}$/.test(parsed.profile) ? parsed.profile : DEFAULT_PROFILE,
      sources: sources.length > 0 ? sources : [DEFAULT_SOURCE],
      proxy: typeof parsed?.proxy === "string" ? parsed.proxy : "",
    };
  }

  private updateConfig(body: Record<string, unknown>, _actor: UserPublic): DshMarketConfig {
    const current = this.getConfig();
    const next: DshMarketConfig = { ...current };
    if (body.profile !== undefined) next.profile = validateProfileName(asString(body.profile, "profile", { min: 1, max: 40 }));
    if (body.proxy !== undefined) {
      const proxy = String(body.proxy ?? "").trim();
      if (proxy && (!/^(https?|socks5h?):\/\/[^\s]+$/i.test(proxy) || proxy.length > 300)) {
        throw new HttpError(400, "DSH_INVALID_PROXY", "代理地址格式无效，例如 http://127.0.0.1:7897");
      }
      next.proxy = proxy;
    }
    if (body.sources !== undefined) {
      let list: string[];
      if (typeof body.sources === "string") list = body.sources.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
      else if (Array.isArray(body.sources)) list = body.sources.map((x) => String(x ?? "").trim()).filter(Boolean);
      else throw new HttpError(400, "VALIDATION_ERROR", "sources must be a string or array");
      const seen = new Set<string>();
      const sources: string[] = [];
      for (const raw of list) {
        const url = validateSourceUrl(raw);
        if (seen.has(url)) continue;
        seen.add(url);
        sources.push(url);
      }
      if (sources.length === 0) throw new HttpError(400, "VALIDATION_ERROR", "至少需要一个插件索引源");
      if (sources.length > 10) throw new HttpError(400, "VALIDATION_ERROR", "索引源最多 10 个");
      next.sources = sources;
    }
    const now = nowIso();
    this.db.run(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      CONFIG_KEY, JSON.stringify(next), now,
    );
    return next;
  }

  private async resolveProxy(): Promise<string> {
    const configured = this.getConfig().proxy.trim();
    if (configured) return configured;
    const envProxy = String(process.env.NEXUS_DSH_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "").trim();
    if (envProxy) return envProxy;
    if (await portOpen("127.0.0.1", 7897)) return "http://127.0.0.1:7897";
    if (await portOpen("127.0.0.1", 7890)) return "http://127.0.0.1:7890";
    if (await portOpen("127.0.0.1", 7891)) return "http://127.0.0.1:7891";
    return "";
  }

  private async fetchText(url: string, opts: { proxy: string; timeoutMs?: number; maxBytes?: number }): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? 30000;
    const maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
    const proxy = isLoopbackUrl(url) ? "" : opts.proxy;
    if (proxy) {
      const curl = IS_WINDOWS ? "curl.exe" : "curl";
      try {
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun) => {
          execFile(curl, [
            "-sS", "-L", "--fail", "--max-time", String(Math.max(1, Math.ceil(timeoutMs / 1000))),
            "--proxy", proxy, url,
          ], { encoding: "utf8", maxBuffer: maxBytes, windowsHide: true, timeout: timeoutMs + 5000 }, (err: any, stdout: string, stderr: string) => {
            resolveRun({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
          });
        });
        if (result.code === 0) return result.stdout;
        throw new HttpError(502, "DSH_MARKET_FETCH_FAILED", `插件市场索引获取失败: ${clampString(result.stderr.trim() || `curl exited ${result.code}`, 300)}`);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        // Fall through to direct fetch when curl is unavailable.
      }
    }
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
    } catch (error) {
      throw new HttpError(502, "DSH_MARKET_FETCH_FAILED", `插件市场索引获取失败: ${clampString(String((error as Error)?.message || error), 300)}`);
    }
    if (!res.ok) throw new HttpError(502, "DSH_MARKET_FETCH_FAILED", `插件市场索引获取失败: HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > maxBytes) throw new HttpError(413, "DSH_MARKET_TOO_LARGE", "插件市场索引过大");
    return text;
  }

  private async loadCatalog(source: string, refresh = false, proxy = ""): Promise<MarketCatalog> {
    const cached = this.catalogCache.get(source);
    if (!refresh && cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached;
    if (!refresh) {
      const running = this.inflight.get(source);
      if (running) return running;
    }
    const task = (async () => {
      const text = await this.fetchText(source, { proxy, timeoutMs: 45000 });
      let parsed: any;
      try { parsed = JSON.parse(text); } catch { throw new HttpError(502, "DSH_MARKET_INVALID", "插件市场索引不是有效的 JSON"); }
      const fetchedAt = Date.now();
      let catalog: MarketCatalog;
      if (Array.isArray(parsed)) {
        catalog = normalizedHubCatalog(source, parsed, fetchedAt);
      } else if (isRecord(parsed) && parsed.format === 1 && Array.isArray(parsed.plugins)) {
        catalog = normalizedFormat1Catalog(source, parsed, fetchedAt);
      } else {
        throw new HttpError(502, "DSH_MARKET_INVALID", "未识别的插件市场索引格式（支持 DSH Hub 目录或官方 format 1 索引）");
      }
      this.catalogCache.set(source, catalog);
      return catalog;
    })();
    this.inflight.set(source, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(source);
    }
  }

  private readProfileManifest(profile: string): any {
    const file = join(this.profileDir(profile), "package.json");
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return isRecord(parsed) ? parsed : {};
    } catch {
      return { dependencies: {}, dsh: { profile: { bundles: [] } } };
    }
  }

  private readInstalled(profile: string): any[] {
    const dir = this.profileDir(profile);
    const manifest = this.readProfileManifest(profile);
    const deps = isRecord(manifest.dependencies) ? manifest.dependencies : {};
    const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles.filter((x: any) => typeof x === "string") : [];
    const names = new Set<string>([...Object.keys(deps), ...bundles]);
    const out: any[] = [];
    for (const name of names) {
      if (typeof name !== "string") continue;
      // Keep the profile's shipped core bundles out of the user-managed plugin list.
      if (name.startsWith("@deepseek-ai/dsh-") && !PROTECTED_DSH_PACKAGES.has(name)) continue;
      const pkgDir = join(dir, "node_modules", ...name.split("/"));
      let meta: any = null;
      try { meta = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")); } catch { meta = null; }
      const hasBundle = !!(meta && isRecord(meta.dsh) && isRecord(meta.dsh.bundle));
      const isCore = PROTECTED_DSH_PACKAGES.has(name);
      const installed = Object.prototype.hasOwnProperty.call(deps, name);
      const selected = bundles.includes(name);
      out.push({
        name,
        version: String(meta?.version || (typeof deps[name] === "string" ? deps[name] : "") || ""),
        description: String(meta?.description || ""),
        repository: typeof meta?.repository === "string" ? meta.repository : (typeof meta?.repository?.url === "string" ? meta.repository.url : ""),
        homepage: typeof meta?.homepage === "string" ? meta.homepage : "",
        hasBundle,
        bundlePatch: hasBundle && typeof meta.dsh.bundle.patch === "string" ? meta.dsh.bundle.patch : undefined,
        installed,
        selected,
        enabled: selected,
        core: isCore,
        protected: isCore || !installed,
        hasClient: !!(meta?.dsh && isRecord(meta.dsh.client)),
        availability: meta ? "installed" : "missing",
      });
    }
    out.sort((a, b) => Number(a.core) - Number(b.core) || a.name.localeCompare(b.name));
    return out;
  }

  private listProfiles(): string[] {
    const root = join(this.dshHome, "profiles");
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "package.json")))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  private async dshVersion(bin: string): Promise<string> {
    if (this.dshVersionCache && this.dshVersionCache.bin === bin && Date.now() - this.dshVersionCache.at < 60000) return this.dshVersionCache.version;
    const result = await runProcess(bin, ["--version"], { timeoutMs: 8000 });
    const text = stripAnsi(result.stdout + "\n" + result.stderr).trim();
    const line = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).find((s) => /\d+\.\d+/.test(s)) || text.split(/\r?\n/)[0] || "";
    const version = line.trim();
    this.dshVersionCache = { bin, at: Date.now(), version };
    return version;
  }

  async status(): Promise<any> {
    const config = this.getConfig();
    const bin = resolveDshBinary();
    const profiles = this.listProfiles();
    if (!profiles.includes(config.profile) && existsSync(this.profileDir(config.profile))) profiles.push(config.profile);
    profiles.sort();
    const profileInfo = {
      name: config.profile,
      dir: this.profileDir(config.profile),
      manifestPath: join(this.profileDir(config.profile), "package.json"),
      exists: existsSync(join(this.profileDir(config.profile), "package.json")),
    };
    const installed = this.readInstalled(config.profile);
    const version = bin ? await this.dshVersion(bin) : "";
    const proxy = await this.resolveProxy();
    return {
      available: !!bin,
      bin: bin || null,
      version,
      dshHome: this.dshHome,
      profile: config.profile,
      profileInfo,
      profiles,
      config,
      proxyEffective: proxy,
      installed,
      compatibility: {
        nexusPlugins: "Cordis 模块（apply(ctx, config)），可直接加载到 Nexus 网关。",
        dshPlugins: "DSH bundle 插件依赖 @deepseek-ai/dsh-* 宿主服务（webServer/tools/sessions/settings/llm 等）及 dsh.client 浏览器半部，与 Nexus 插件不是完全兼容。",
        usage: "此处安装的 DSH 插件会进入所选 DSH profile，由 Nexus 内的 DeepSeek Harness 智能体（dsh 适配器）加载使用。",
      },
    };
  }

  async marketSearch(rc: RouteContext): Promise<any> {
    const config = this.getConfig();
    const sourceParam = String(rc.query.get("source") || "").trim();
    const source = sourceParam || config.sources[0];
    if (!config.sources.includes(source)) throw new HttpError(400, "DSH_MARKET_UNKNOWN_SOURCE", "索引源未在配置中，请先在插件市场设置里添加该索引源");
    const refresh = rc.query.get("refresh") === "1" || rc.query.get("refresh") === "true";
    const proxy = await this.resolveProxy();
    const catalog = await this.loadCatalog(source, refresh, proxy);
    const q = String(rc.query.get("q") || "").trim().toLowerCase();
    const category = String(rc.query.get("category") || "").trim();
    const sort = String(rc.query.get("sort") || (q ? "relevance" : "stars")).trim();
    const offsetRaw = Number(rc.query.get("offset") || 0);
    const limitRaw = Number(rc.query.get("limit") || 24);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 24;
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored: Array<{ plugin: DshMarketPlugin; score: number; index: number }> = [];
    let index = 0;
    for (const plugin of catalog.plugins) {
      const currentIndex = index++;
      if (category && plugin.category !== category) continue;
      let score = 0;
      if (tokens.length > 0) {
        const hayName = `${plugin.name} ${plugin.slug || ""}`.toLowerCase();
        const hayTitle = plugin.title.toLowerCase();
        const hayDesc = plugin.description.toLowerCase();
        const hayTags = `${plugin.tags.join(" ")} ${plugin.features.join(" ")} ${plugin.author}`.toLowerCase();
        let matched = true;
        for (const token of tokens) {
          let best = 0;
          if (hayName.includes(token)) best = Math.max(best, 12);
          if (hayTitle.includes(token)) best = Math.max(best, 9);
          if (hayTags.includes(token)) best = Math.max(best, 6);
          if (hayDesc.includes(token)) best = Math.max(best, 3);
          if (best === 0) { matched = false; break; }
          score += best;
        }
        if (!matched) continue;
      }
      scored.push({ plugin, score, index: currentIndex });
    }
    const installed = this.readInstalled(config.profile);
    const installedMap = new Map(installed.map((row) => [row.name, row.version]));
    const decorate = (plugin: DshMarketPlugin): DshMarketPlugin => {
      const installedVersion = installedMap.get(plugin.name);
      return { ...plugin, installed: installedVersion !== undefined, installedVersion: installedVersion || undefined };
    };
    let ordered: DshMarketPlugin[];
    if (sort === "relevance") {
      ordered = scored
        .slice()
        .sort((a, b) => b.score - a.score || (b.plugin.stars ?? 0) - (a.plugin.stars ?? 0) || a.index - b.index)
        .map((entry) => entry.plugin);
    } else if (sort === "name") {
      ordered = scored.slice().sort((a, b) => a.plugin.title.localeCompare(b.plugin.title) || a.index - b.index).map((entry) => entry.plugin);
    } else if (sort === "updated") {
      ordered = scored.slice().sort((a, b) => String(b.plugin.updatedAt || "").localeCompare(String(a.plugin.updatedAt || "")) || a.index - b.index).map((entry) => entry.plugin);
    } else if (sort === "index") {
      ordered = scored.slice().sort((a, b) => a.index - b.index).map((entry) => entry.plugin);
    } else {
      ordered = scored.slice().sort((a, b) => (b.plugin.stars ?? 0) - (a.plugin.stars ?? 0) || a.index - b.index).map((entry) => entry.plugin);
    }
    const total = ordered.length;
    const entries = ordered.slice(offset, offset + limit).map(decorate);
    const nextOffset = offset + entries.length < total ? offset + entries.length : null;
    return {
      source,
      format: catalog.format,
      title: catalog.title,
      description: catalog.description,
      categories: catalog.categories,
      fetchedAt: catalog.fetchedAt,
      total,
      offset,
      limit,
      nextOffset,
      entries,
      sources: config.sources,
    };
  }

  private async serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.profileQueue.then(fn, fn);
    this.profileQueue = run.catch(() => undefined);
    return await run;
  }

  private async dshPluginCommand(profile: string, args: string[], timeoutMs = 300000): Promise<RunResult> {
    const bin = resolveDshBinary();
    if (!bin) throw new HttpError(503, "DSH_NOT_FOUND", "未检测到 DeepSeek Harness CLI（dsh），请先安装并确保在 PATH 或 npm 全局目录中");
    const profileDir = this.profileDir(profile);
    const workspaceFile = join(profileDir, "pnpm-workspace.yaml");
    // A missing profile is initialized by dsh with pnpm-workspace.yaml, so pnpm still needs -w.
    const hasWorkspace = existsSync(profileDir) ? existsSync(workspaceFile) : true;
    const fullArgs = ["plugin", "--profile", profile, ...args];
    if (hasWorkspace) {
      // Insert -w right after the pnpm subcommand (add/remove/etc.) so pnpm treats the profile as the workspace root.
      if (args.length >= 1) fullArgs.splice(4, 0, "-w");
    }
    const proxy = await this.resolveProxy();
    const extraEnv: NodeJS.ProcessEnv = { NO_COLOR: "1", FORCE_COLOR: "0" };
    if (proxy) {
      extraEnv.HTTPS_PROXY = proxy;
      extraEnv.HTTP_PROXY = proxy;
      extraEnv.https_proxy = proxy;
      extraEnv.http_proxy = proxy;
    }
    return await runProcess(bin, fullArgs, { cwd: this.dshHome, env: { ...process.env, ...extraEnv }, timeoutMs });
  }

  private summarizeOutput(result: RunResult): string {
    return clampString(stripAnsi((result.stderr || "") + "\n" + (result.stdout || "")).trim(), 4000);
  }

  async installPlugin(body: Record<string, unknown>): Promise<any> {
    return await this.serialize(async () => {
      const config = this.getConfig();
      const profile = body.profile ? validateProfileName(String(body.profile)) : config.profile;
      let spec = "";
      if (typeof body.spec === "string" && body.spec.trim()) {
        spec = validateInstallSpec(body.spec.trim());
      } else {
        const name = validatePluginName(String(body.name || body.package || ""));
        const version = typeof body.version === "string" ? body.version.trim() : "";
        if (version && !/^[0-9A-Za-z.+_-]+$/.test(version)) throw new HttpError(400, "DSH_INVALID_VERSION", "版本号无效");
        spec = version ? `${name}@${version}` : name;
      }
      const result = await this.dshPluginCommand(profile, ["add", spec], 300000);
      if (result.code !== 0) {
        const output = this.summarizeOutput(result);
        throw new HttpError(result.timedOut ? 504 : 502, "DSH_PLUGIN_INSTALL_FAILED", output ? `DSH 插件安装失败: ${clampString(output, 1000)}` : `DSH 插件安装失败 (exit ${result.code})`);
      }
      return {
        ok: true,
        name: body.name ? String(body.name) : spec,
        spec,
        profile,
        output: this.summarizeOutput(result),
        status: await this.status(),
      };
    });
  }

  async uninstallPlugin(name: string): Promise<any> {
    return await this.serialize(async () => {
      const config = this.getConfig();
      const profile = config.profile;
      const manifest = this.readProfileManifest(profile);
      const deps = isRecord(manifest.dependencies) ? manifest.dependencies : {};
      if (!Object.prototype.hasOwnProperty.call(deps, name)) throw new HttpError(404, "DSH_PLUGIN_NOT_FOUND", `该 DSH profile 未安装插件 ${name}`);
      if (PROTECTED_DSH_PACKAGES.has(name)) throw new HttpError(400, "DSH_CORE_PLUGIN", "DSH 内置核心 bundle 不能卸载");
      const result = await this.dshPluginCommand(profile, ["remove", name], 180000);
      if (result.code !== 0) {
        const output = this.summarizeOutput(result);
        throw new HttpError(result.timedOut ? 504 : 502, "DSH_PLUGIN_UNINSTALL_FAILED", output ? `DSH 插件卸载失败: ${clampString(output, 1000)}` : `DSH 插件卸载失败 (exit ${result.code})`);
      }
      return {
        ok: true,
        name,
        profile,
        output: this.summarizeOutput(result),
        status: await this.status(),
      };
    });
  }

  async togglePlugin(name: string, enabled: boolean): Promise<any> {
    return await this.serialize(async () => {
      const config = this.getConfig();
      const profile = config.profile;
      if (PROTECTED_DSH_PACKAGES.has(name)) throw new HttpError(400, "DSH_CORE_PLUGIN", "DSH 内置核心 bundle 不能停用");
      const file = join(this.profileDir(profile), "package.json");
      if (!existsSync(file)) throw new HttpError(404, "DSH_PROFILE_NOT_FOUND", "DSH profile 不存在");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      if (!isRecord(manifest)) throw new HttpError(500, "DSH_PROFILE_INVALID", "DSH profile package.json 无效");
      const deps = isRecord(manifest.dependencies) ? manifest.dependencies : {};
      if (!Object.prototype.hasOwnProperty.call(deps, name)) throw new HttpError(404, "DSH_PLUGIN_NOT_FOUND", `该 DSH profile 未安装插件 ${name}`);
      const dsh = isRecord(manifest.dsh) ? manifest.dsh : {};
      const profileSection = isRecord(dsh.profile) ? dsh.profile : {};
      const bundles: string[] = Array.isArray(profileSection.bundles) ? profileSection.bundles.filter((x: any) => typeof x === "string") : [];
      const pkgDir = join(this.profileDir(profile), "node_modules", ...name.split("/"));
      let meta: any = null;
      try { meta = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")); } catch { meta = null; }
      if (enabled && !(meta && isRecord(meta.dsh) && isRecord(meta.dsh.bundle))) {
        throw new HttpError(400, "DSH_NOT_A_BUNDLE", "该包未声明 dsh.bundle，无法加入 DSH profile bundles");
      }
      let nextBundles: string[];
      if (enabled) nextBundles = bundles.includes(name) ? bundles : [...bundles, name];
      else nextBundles = bundles.filter((x) => x !== name);
      manifest.dsh = { ...dsh, profile: { ...profileSection, bundles: nextBundles } };
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      renameSync(tmp, file);
      return { ok: true, name, profile, enabled, status: await this.status() };
    });
  }
}
