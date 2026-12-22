import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import semver from "semver";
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
  npmRegistry: string;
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
  gitUrl?: string;
}

export type DshCompatibilityLevel = "compatible" | "incompatible" | "unknown";

export interface DshCompatibility {
  level: DshCompatibilityLevel;
  installable: boolean;
  summary: string;
  reasons: string[];
  warnings: string[];
  runtimeVersion?: string;
  packageName?: string;
  packageVersion?: string;
  hasBundle?: boolean;
  hasClient?: boolean;
  category?: string;
  enginesDsh?: string;
  platforms?: string[];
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
  npmPackage?: string;
  registry?: string;
  installed?: boolean;
  installedVersion?: string;
  compatibility?: DshCompatibility;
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
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org/";
const CATALOG_TTL_MS = 10 * 60 * 1000;
const MANIFEST_TTL_MS = 30 * 60 * 1000;
const MANIFEST_ERROR_TTL_MS = 2 * 60 * 1000;
const WEB_ONLY_DSH_PACKAGES = new Set([
  "@deepseek-ai/dsh-host-webserver",
  "@deepseek-ai/dsh-web-app",
  "@deepseek-ai/dsh-api-gateway",
  "@deepseek-ai/dsh-client-modules",
]);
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
      npmPackage: pkg || undefined,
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
      let gitUrl = "";
      if (sourceType === "npm") {
        installSpec = `${name}@${v.version}`;
        registry = typeof src.registry === "string" ? src.registry : "";
      } else if (sourceType === "git" && typeof src.url === "string") {
        gitUrl = src.url;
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
        gitUrl: gitUrl || undefined,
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
      npmPackage: best?.sourceType === "npm" || !best?.sourceType ? name : undefined,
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

function semverSatisfies(version: string, range: string): boolean {
  if (!range || !range.trim()) return false;
  try {
    return semver.satisfies(version, range, { includePrerelease: true });
  } catch {
    return false;
  }
}

function manifestHasHostEntry(manifest: any): boolean {
  if (typeof manifest?.main === "string" && manifest.main.trim()) return true;
  const exp = manifest?.exports;
  if (typeof exp === "string" && exp.trim()) return true;
  if (isRecord(exp)) {
    if (exp["."] !== undefined) return true;
    for (const key of ["import", "default", "require", "node"]) {
      if (typeof exp[key] === "string" && exp[key].trim()) return true;
    }
  }
  return false;
}

function evaluateDshManifest(manifest: any, opts: { runtimeVersion: string; category?: string }): DshCompatibility {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const result: DshCompatibility = {
    level: "incompatible",
    installable: false,
    summary: "",
    reasons,
    warnings,
    runtimeVersion: opts.runtimeVersion,
    category: opts.category,
  };
  if (!isRecord(manifest)) {
    result.level = "unknown";
    reasons.push("无法读取插件 package.json 清单");
    result.summary = "无法验证兼容性";
    return result;
  }
  result.packageName = typeof manifest.name === "string" ? manifest.name : undefined;
  result.packageVersion = typeof manifest.version === "string" ? manifest.version : undefined;
  const dsh = isRecord(manifest.dsh) ? manifest.dsh : {};
  const bundle = isRecord(dsh.bundle) ? dsh.bundle : null;
  const patch = bundle?.patch;
  const hasBundle = !!bundle && (typeof patch === "string" ? patch.trim() !== "" : Array.isArray(patch) && patch.length > 0 && patch.every((x: any) => typeof x === "string" && x.trim()));
  result.hasBundle = hasBundle;
  if (!hasBundle) reasons.push("不是有效的 DSH bundle 插件（缺少 dsh.bundle.patch）");
  const platforms = Array.isArray(bundle?.platforms) ? bundle!.platforms.filter((x: any) => typeof x === "string") : undefined;
  if (platforms) {
    result.platforms = platforms;
    if (platforms.length === 0 || !platforms.includes(process.platform)) {
      reasons.push(`插件仅支持平台 ${platforms.join(", ") || "(空)"}，当前平台为 ${process.platform}`);
    }
  }
  const engines = isRecord(manifest.engines) ? manifest.engines : {};
  if (typeof engines.dsh === "string") {
    result.enginesDsh = engines.dsh;
    if (!semverSatisfies(opts.runtimeVersion, engines.dsh)) reasons.push(`engines.dsh 要求 ${engines.dsh}，当前 DSH ${opts.runtimeVersion}`);
  } else if (engines.dsh !== undefined) {
    reasons.push("engines.dsh 字段格式无效");
  } else if (isRecord(manifest.peerDependencies)) {
    const unmet: string[] = [];
    for (const [name, rangeRaw] of Object.entries(manifest.peerDependencies)) {
      if (name !== "@deepseek-ai/dsh" && !name.startsWith("@deepseek-ai/dsh-")) continue;
      if (typeof rangeRaw !== "string") { reasons.push(`peerDependencies[${name}] 格式无效`); continue; }
      const range = ["workspace:^", "workspace:~", "workspace:*"].includes(rangeRaw) ? opts.runtimeVersion : rangeRaw;
      if (!semverSatisfies(opts.runtimeVersion, range)) unmet.push(`${name}@${rangeRaw}`);
    }
    if (unmet.length > 0) reasons.push(`DSH 版本不满足 peer 依赖：${unmet.join(", ")}（当前 ${opts.runtimeVersion}）`);
  }
  if (typeof engines.node === "string" && !semverSatisfies(process.versions.node, engines.node)) {
    reasons.push(`Node 版本要求 ${engines.node}，当前 ${process.versions.node}`);
  }
  const peerNames = isRecord(manifest.peerDependencies) ? Object.keys(manifest.peerDependencies) : [];
  const depNames = isRecord(manifest.dependencies) ? Object.keys(manifest.dependencies) : [];
  const allDepNames = [...new Set([...peerNames, ...depNames])];
  const webHost = allDepNames.filter((name) => WEB_ONLY_DSH_PACKAGES.has(name));
  if (webHost.length > 0) reasons.push(`依赖 DSH Web 宿主服务（${webHost.join(", ")}），headless profile 不提供`);
  const dshRuntimeDeps = depNames.filter((name) => name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-"));
  if (dshRuntimeDeps.length > 0) warnings.push(`包含 @deepseek-ai/dsh-* 运行时依赖（${dshRuntimeDeps.slice(0, 4).join(", ")}），可能与宿主内置包重复`);
  const hasClient = isRecord(dsh.client);
  result.hasClient = hasClient;
  if (hasClient) {
    if (!manifestHasHostEntry(manifest)) reasons.push("仅包含 DSH Web 客户端（dsh.client），没有宿主入口，Nexus 中无法使用");
    else warnings.push("包含 DSH Web 界面（dsh.client）：界面不会在 Nexus 显示，宿主侧工具/技能仍可用");
  }
  if (opts.category === "interface") reasons.push("界面类插件（interface）依赖 DSH Web UI，Nexus 中无法显示");
  if (reasons.length > 0) {
    result.level = "incompatible";
    result.installable = false;
    result.summary = reasons[0];
    return result;
  }
  result.level = "compatible";
  result.installable = true;
  result.summary = warnings.length > 0 ? `兼容（${warnings[0]}）` : "兼容当前系统";
  return result;
}

function unknownCompatibility(reason: string, runtimeVersion: string, category?: string): DshCompatibility {
  return {
    level: "unknown",
    installable: false,
    summary: `无法验证兼容性：${reason}`,
    reasons: [reason],
    warnings: [],
    runtimeVersion,
    category,
  };
}

function parseNpmSpec(spec: string): { name: string; version: string } | null {
  const s = String(spec || "").trim();
  if (!s || s.startsWith("-")) return null;
  if (s.startsWith("@")) {
    const slash = s.indexOf("/");
    if (slash < 0) return null;
    const at = s.indexOf("@", slash + 1);
    return { name: at >= 0 ? s.slice(0, at) : s, version: at >= 0 ? s.slice(at + 1) : "" };
  }
  const at = s.indexOf("@");
  return { name: at >= 0 ? s.slice(0, at) : s, version: at >= 0 ? s.slice(at + 1) : "" };
}

function parseGitSpec(spec: string): { gitUrl: string; commit: string; path: string } | null {
  const s = String(spec || "").trim();
  if (s.startsWith("github:")) {
    const rest = s.slice("github:".length);
    const hash = rest.indexOf("#");
    const repo = hash >= 0 ? rest.slice(0, hash) : rest;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
    return { gitUrl: `https://github.com/${repo}`, commit: hash >= 0 ? rest.slice(hash + 1) : "", path: "" };
  }
  if (!s.startsWith("git+https://")) return null;
  const raw = s.slice(4);
  const hashIdx = raw.indexOf("#");
  const base = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : "";
  const pathMarker = fragment.indexOf("&path:/");
  const commit = pathMarker >= 0 ? fragment.slice(0, pathMarker) : fragment;
  const path = pathMarker >= 0 ? fragment.slice(pathMarker + "&path:/".length) : "";
  return { gitUrl: base.replace(/\.git$/i, ""), commit, path };
}

function githubRawPackageUrl(gitUrl: string, commit: string, path: string): string | null {
  let parsed: URL;
  try { parsed = new URL(gitUrl.replace(/^git\+/, "")); } catch { return null; }
  if (parsed.hostname.toLowerCase() !== "github.com" && parsed.hostname.toLowerCase() !== "www.github.com") return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  const ref = commit || "HEAD";
  const cleanPath = path.replace(/^\/+|\/+$/g, "");
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${cleanPath ? `${cleanPath}/` : ""}package.json`;
}

function repoShorthandToGitUrl(repo: string): string | null {
  const clean = String(repo || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) return `https://github.com/${clean}`;
  if (/^https?:\/\//i.test(repo)) return repo;
  return null;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export class DshMarketController {
  private readonly db: SqliteDatabase;
  private readonly http: HttpServer;
  private readonly auth: AuthLike;
  private readonly audit: AuditLike | null;
  private readonly catalogCache = new Map<string, MarketCatalog>();
  private readonly inflight = new Map<string, Promise<MarketCatalog>>();
  private readonly manifestCache = new Map<string, { at: number; manifest: any | null; error?: string }>();
  private readonly manifestInflight = new Map<string, Promise<{ manifest: any | null; error?: string }>>();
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
      npmRegistry: typeof parsed?.npmRegistry === "string" && parsed.npmRegistry.trim() ? parsed.npmRegistry.trim() : DEFAULT_NPM_REGISTRY,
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
    if (body.npmRegistry !== undefined) {
      const raw = String(body.npmRegistry ?? "").trim();
      if (!raw) next.npmRegistry = DEFAULT_NPM_REGISTRY;
      else {
        let parsed: URL;
        try { parsed = new URL(raw); } catch { throw new HttpError(400, "DSH_INVALID_REGISTRY", "npm registry 必须是有效的 URL"); }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HttpError(400, "DSH_INVALID_REGISTRY", "npm registry 仅支持 http(s)");
        if (parsed.username || parsed.password) throw new HttpError(400, "DSH_INVALID_REGISTRY", "npm registry 不能包含用户名或密码");
        if (raw.length > 500) throw new HttpError(400, "DSH_INVALID_REGISTRY", "npm registry 地址过长");
        next.npmRegistry = raw.endsWith("/") ? raw : `${raw}/`;
      }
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

  private async fetchManifestCached(url: string, proxy: string, key: string): Promise<{ manifest: any | null; error?: string }> {
    const cached = this.manifestCache.get(key);
    if (cached) {
      const ttl = cached.manifest ? MANIFEST_TTL_MS : MANIFEST_ERROR_TTL_MS;
      if (Date.now() - cached.at < ttl) return { manifest: cached.manifest, error: cached.error };
    }
    const running = this.manifestInflight.get(key);
    if (running) return running;
    const task = (async () => {
      try {
        const text = await this.fetchText(url, { proxy, timeoutMs: 12000, maxBytes: 2 * 1024 * 1024 });
        const parsed = JSON.parse(text);
        if (!isRecord(parsed)) throw new Error("包清单不是 JSON 对象");
        const result = { manifest: parsed };
        this.manifestCache.set(key, { at: Date.now(), ...result });
        return result;
      } catch (error) {
        const message = error instanceof HttpError ? error.message : String((error as Error)?.message || error);
        const clean = clampString(message.replace(/^插件市场索引获取失败[:：]\s*/, "").replace(/^插件市场索引获取失败:\s*/, ""), 240);
        const result = { manifest: null, error: clean };
        this.manifestCache.set(key, { at: Date.now(), ...result });
        return result;
      }
    })();
    this.manifestInflight.set(key, task);
    try {
      return await task;
    } finally {
      this.manifestInflight.delete(key);
    }
  }

  private async loadManifestForEntry(entry: DshMarketPlugin, versionInfo: DshMarketPluginVersion | null, config: DshMarketConfig, proxy: string): Promise<{ manifest: any | null; error?: string }> {
    const spec = versionInfo?.installSpec || entry.installSpec || "";
    const sourceType = versionInfo?.sourceType || "";
    const gitSpec = sourceType === "git" || spec.startsWith("git+") || spec.startsWith("github:") || !!versionInfo?.gitUrl ? parseGitSpec(spec) : null;
    if (sourceType === "git" || gitSpec) {
      const gitUrl = versionInfo?.gitUrl || gitSpec?.gitUrl || (entry.repo ? repoShorthandToGitUrl(entry.repo) : null);
      const commit = versionInfo?.commit || gitSpec?.commit || "";
      const path = versionInfo?.path || gitSpec?.path || "";
      if (!gitUrl) return { manifest: null, error: "缺少 Git 仓库地址" };
      const rawUrl = githubRawPackageUrl(gitUrl, commit, path);
      if (!rawUrl) return { manifest: null, error: "无法从该 Git 主机读取 package.json（仅支持 GitHub）" };
      return await this.fetchManifestCached(rawUrl, proxy, `git:${rawUrl}`);
    }
    const npmName = entry.npmPackage || entry.name;
    const version = versionInfo?.version || entry.version;
    if (!npmName || !version || !parseSemver(version)) {
      if (entry.repo) {
        const gitUrl = repoShorthandToGitUrl(entry.repo);
        if (gitUrl) {
          const rawUrl = githubRawPackageUrl(gitUrl, "", "");
          if (rawUrl) return await this.fetchManifestCached(rawUrl, proxy, `git:${rawUrl}`);
        }
      }
      return { manifest: null, error: "缺少可查询的 npm 包名或有效版本号" };
    }
    const registry = (versionInfo?.registry || config.npmRegistry || DEFAULT_NPM_REGISTRY).trim();
    const base = registry.endsWith("/") ? registry : `${registry}/`;
    const encodedName = npmName.startsWith("@") ? npmName.replace("/", "%2f") : encodeURIComponent(npmName);
    const url = `${base}${encodedName}/${encodeURIComponent(version)}`;
    return await this.fetchManifestCached(url, proxy, `npm:${base}|${npmName}@${version}`);
  }

  private selectVersion(entry: DshMarketPlugin, runtimeVersion: string): { versionInfo: DshMarketPluginVersion | null; indexIncompatible: boolean } {
    const versions = entry.versions && entry.versions.length > 0
      ? entry.versions
      : (entry.version ? [{ version: entry.version, installSpec: entry.installSpec }] : []);
    if (entry.source === "format1" && versions.length > 1) {
      const validRuntime = !!runtimeVersion && semver.valid(runtimeVersion) !== null;
      const compatible = versions.find((v) => !v.enginesDsh || (validRuntime && semverSatisfies(runtimeVersion, v.enginesDsh)));
      if (compatible) return { versionInfo: compatible, indexIncompatible: false };
      return { versionInfo: null, indexIncompatible: true };
    }
    return { versionInfo: versions[0] || null, indexIncompatible: false };
  }

  private readInstalledPackageManifest(profile: string, name: string): any | null {
    try {
      const file = join(this.profileDir(profile), "node_modules", ...name.split("/"), "package.json");
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async compatibilityForEntry(
    entry: DshMarketPlugin,
    versionInfo: DshMarketPluginVersion | null,
    indexIncompatible: boolean,
    config: DshMarketConfig,
    proxy: string,
    runtimeVersion: string,
  ): Promise<DshCompatibility> {
    if (indexIncompatible || (!versionInfo && entry.source === "format1")) {
      const reason = `索引中列出的版本均不支持当前 DSH ${runtimeVersion}`;
      return {
        level: "incompatible",
        installable: false,
        summary: reason,
        reasons: [reason],
        warnings: [],
        runtimeVersion,
        category: entry.category,
        enginesDsh: entry.versions.map((v) => v.enginesDsh).filter(Boolean).join(" | ") || undefined,
      };
    }
    if (!runtimeVersion || semver.valid(runtimeVersion) === null) return unknownCompatibility("无法检测当前 DSH 版本", runtimeVersion || "", entry.category);
    if (versionInfo?.enginesDsh && !semverSatisfies(runtimeVersion, versionInfo.enginesDsh)) {
      const reason = `engines.dsh 要求 ${versionInfo.enginesDsh}，当前 DSH ${runtimeVersion}`;
      return {
        level: "incompatible",
        installable: false,
        summary: reason,
        reasons: [reason],
        warnings: [],
        runtimeVersion,
        category: entry.category,
        enginesDsh: versionInfo.enginesDsh,
        packageName: entry.npmPackage || entry.name,
        packageVersion: versionInfo.version,
      };
    }
    if (entry.installed) {
      const local = this.readInstalledPackageManifest(config.profile, entry.name);
      if (local) return evaluateDshManifest(local, { runtimeVersion, category: entry.category });
    }
    const loaded = await this.loadManifestForEntry(entry, versionInfo, config, proxy);
    if (!loaded.manifest) return unknownCompatibility(loaded.error || "无法获取包清单", runtimeVersion, entry.category);
    return evaluateDshManifest(loaded.manifest, { runtimeVersion, category: entry.category });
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

  private readInstalled(profile: string, runtimeVersion = ""): any[] {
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
      const compatibility = meta && !isCore && runtimeVersion && semver.valid(runtimeVersion) !== null
        ? evaluateDshManifest(meta, { runtimeVersion })
        : undefined;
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
        compatibility,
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
    const version = bin ? await this.dshVersion(bin) : "";
    const installed = this.readInstalled(config.profile, version);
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
        preflight: "安装前会检查插件 package.json：DSH 版本/Node 版本/平台要求、dsh.bundle、headless 宿主服务依赖与 Web UI 情况；默认只允许兼容当前系统的插件安装。",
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
    const compatFilter = String(rc.query.get("compat") || "compatible").trim() === "all" ? "all" : "compatible";
    const bin = resolveDshBinary();
    const runtimeVersion = bin ? await this.dshVersion(bin) : "";
    const installed = this.readInstalled(config.profile, runtimeVersion);
    const installedMap = new Map(installed.map((row) => [row.name, row.version]));
    const decorate = async (plugin: DshMarketPlugin): Promise<DshMarketPlugin> => {
      const installedVersion = installedMap.get(plugin.name);
      const withInstalled: DshMarketPlugin = { ...plugin, installed: installedVersion !== undefined, installedVersion: installedVersion || undefined };
      const { versionInfo, indexIncompatible } = this.selectVersion(withInstalled, runtimeVersion);
      const compatibility = await this.compatibilityForEntry(withInstalled, versionInfo, indexIncompatible, config, proxy, runtimeVersion);
      return {
        ...withInstalled,
        version: versionInfo?.version || withInstalled.version,
        installSpec: versionInfo?.installSpec || withInstalled.installSpec,
        registry: versionInfo?.registry || withInstalled.registry,
        compatibility,
      };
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
    if (compatFilter === "all") {
      const rawPage = ordered.slice(offset, offset + limit);
      const entries = await mapLimit(rawPage, 8, decorate);
      const nextOffset = offset + rawPage.length < total ? offset + rawPage.length : null;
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
        compatFilter,
        scanned: rawPage.length,
        matched: entries.length,
        entries,
        sources: config.sources,
      };
    }
    let cursor = offset;
    let scanned = 0;
    const collected: DshMarketPlugin[] = [];
    const maxScan = Math.min(240, Math.max(limit * 4, 96));
    while (collected.length < limit && cursor < total && scanned < maxScan) {
      const batchSize = Math.min(24, limit - collected.length);
      const batch = ordered.slice(cursor, cursor + batchSize);
      if (batch.length === 0) break;
      const results = await mapLimit(batch, 8, decorate);
      cursor += batch.length;
      scanned += batch.length;
      for (const item of results) {
        if (item.compatibility?.level === "compatible") collected.push(item);
      }
    }
    const entries = collected.slice(0, limit);
    const nextOffset = cursor < total ? cursor : null;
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
      compatFilter,
      scanned,
      matched: entries.length,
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

  private async verifyProfileBundle(profile: string, name: string, proxy: string): Promise<{ ok: boolean; error?: string }> {
    const bin = resolveDshBinary();
    if (!bin) return { ok: false, error: "未检测到 dsh" };
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    if (proxy) {
      env.HTTPS_PROXY = proxy;
      env.HTTP_PROXY = proxy;
      env.https_proxy = proxy;
      env.http_proxy = proxy;
    }
    const result = await runProcess(bin, ["--profile", profile, "--dump-config"], { cwd: this.dshHome, env, timeoutMs: 20000 });
    const output = stripAnsi(result.stdout + "\n" + result.stderr).trim();
    if (result.code !== 0) return { ok: false, error: clampString(output, 600) || `dump-config exit ${result.code}` };
    const shortName = name.split("/").pop() || name;
    if (!output.includes(name) && !output.includes(shortName)) {
      return { ok: false, error: `组合配置中未发现 ${name}，插件可能被 DSH 跳过（版本/平台不兼容）` };
    }
    return { ok: true };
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
      const bin = resolveDshBinary();
      if (!bin) throw new HttpError(503, "DSH_NOT_FOUND", "未检测到 DeepSeek Harness CLI（dsh），请先安装并确保在 PATH 或 npm 全局目录中");
      const runtimeVersion = await this.dshVersion(bin);
      if (!runtimeVersion || semver.valid(runtimeVersion) === null) {
        throw new HttpError(502, "DSH_VERSION_UNKNOWN", "无法检测当前 DeepSeek Harness 版本，无法进行安装前兼容性预检");
      }
      const proxy = await this.resolveProxy();
      const category = typeof body.category === "string" ? body.category.trim() : "";
      const requestedName = typeof body.name === "string" ? body.name.trim() : "";
      let requestedVersion = typeof body.version === "string" ? body.version.trim() : "";
      const gitSpec = parseGitSpec(spec);
      let npmName = "";
      let sourceType = "";
      let gitUrl = "";
      let commit = "";
      let path = "";
      if (gitSpec) {
        sourceType = spec.startsWith("github:") ? "github" : "git";
        gitUrl = gitSpec.gitUrl;
        commit = gitSpec.commit;
        path = gitSpec.path;
        if (!requestedVersion) requestedVersion = commit;
      } else {
        const parsed = parseNpmSpec(spec);
        if (parsed) {
          npmName = parsed.name;
          if (!requestedVersion) requestedVersion = parsed.version;
        }
      }
      if (!requestedVersion) throw new HttpError(400, "DSH_VERSION_REQUIRED", "安装前兼容性预检需要明确的插件版本号，请从插件市场选择具体版本");
      const manifestName = npmName || requestedName || validatePluginName(String(body.package || ""));
      const pseudoEntry: DshMarketPlugin = {
        name: npmName || manifestName,
        title: requestedName || manifestName,
        description: "",
        author: "",
        category,
        version: requestedVersion,
        versions: [{
          version: requestedVersion,
          installSpec: spec,
          sourceType: sourceType || (npmName ? "npm" : undefined),
          registry: typeof body.registry === "string" ? body.registry : undefined,
          commit: commit || undefined,
          path: path || undefined,
          gitUrl: gitUrl || undefined,
        }],
        installSpec: spec,
        tags: [],
        features: [],
        source: body.source === "format1" ? "format1" : "hub",
        npmPackage: npmName || undefined,
      };
      const preflight = await this.compatibilityForEntry(pseudoEntry, pseudoEntry.versions[0], false, config, proxy, runtimeVersion);
      if (!preflight.installable) {
        throw new HttpError(400, "DSH_PLUGIN_INCOMPATIBLE", `插件不兼容当前系统：${preflight.reasons.join("；") || preflight.summary}`, { compatibility: preflight });
      }
      const beforeDeps = new Set(Object.keys(isRecord(this.readProfileManifest(profile).dependencies) ? this.readProfileManifest(profile).dependencies : {}));
      const result = await this.dshPluginCommand(profile, ["add", spec], 300000);
      if (result.code !== 0) {
        const output = this.summarizeOutput(result);
        throw new HttpError(result.timedOut ? 504 : 502, "DSH_PLUGIN_INSTALL_FAILED", output ? `DSH 插件安装失败: ${clampString(output, 1000)}` : `DSH 插件安装失败 (exit ${result.code})`);
      }
      const afterManifest = this.readProfileManifest(profile);
      const afterDeps = Object.keys(isRecord(afterManifest.dependencies) ? afterManifest.dependencies : {});
      const installedName = afterDeps.find((name) => !beforeDeps.has(name)) || afterDeps.find((name) => name === manifestName || name === requestedName) || manifestName;
      const rollback = async (reason: string, code: string): Promise<never> => {
        try { await this.dshPluginCommand(profile, ["remove", installedName], 180000); } catch { /* best effort */ }
        throw new HttpError(502, code, reason);
      };
      const installedManifest = this.readInstalledPackageManifest(profile, installedName);
      if (!installedManifest) await rollback(`安装后无法读取 ${installedName} 的 package.json，已回滚`, "DSH_PLUGIN_VERIFY_FAILED");
      const postCompat = evaluateDshManifest(installedManifest, { runtimeVersion, category });
      if (!postCompat.installable) {
        await rollback(`安装后复核不兼容：${postCompat.reasons.join("；") || postCompat.summary}（已自动回滚）`, "DSH_PLUGIN_VERIFY_FAILED");
      }
      const verify = await this.verifyProfileBundle(profile, installedName, proxy);
      if (!verify.ok) {
        await rollback(`安装后 DSH profile 组合校验失败：${verify.error || "未知错误"}（已自动回滚）`, "DSH_PLUGIN_VERIFY_FAILED");
      }
      return {
        ok: true,
        name: installedName,
        spec,
        profile,
        compatibility: postCompat,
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
