import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import type { UserPublic } from "@nexus/contracts";
import { HttpError, type HttpServer, type RouteContext } from "@nexus/core";

interface AuthLike {
  requireAdmin(rc: RouteContext): Promise<UserPublic>;
}
interface AuditLike {
  log(actor: Pick<UserPublic, "id" | "username"> | null, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): void;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

function runCommand(command: string, args: string[], opts: CommandOptions = {}): Promise<RunResult> {
  return new Promise((resolveResult) => {
    try {
      execFile(command, args, {
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        windowsHide: true,
        timeout: opts.timeoutMs || 30000,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      }, (err: any, stdout: string, stderr: string) => {
        resolveResult({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      });
    } catch (e) {
      resolveResult({ code: 1, stdout: "", stderr: String((e as Error)?.message || e) });
    }
  });
}

function trimOutput(text: string, max = 500): string {
  const clean = String(text || "").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function parseSemver(value: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(String(value || "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a) || [0, 0, 0];
  const pb = parseSemver(b) || [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = net.connect({ host, port });
    const done = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveOpen(open);
    };
    socket.setTimeout(350, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function readVersionFromSource(root: string): string {
  try {
    const text = readFileSync(join(root, "packages", "core", "src", "index.ts"), "utf8");
    const m = /NEXUS_VERSION\s*=\s*"([^"]+)"/.exec(text);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

function releaseUrlForRemote(remoteUrl: string, tag: string): string | null {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(String(remoteUrl || "").trim());
  if (!m) return null;
  return `https://github.com/${m[1]}/${m[2]}/releases/tag/${tag}`;
}

export function registerSystemRoutes(opts: {
  http: HttpServer;
  auth: AuthLike;
  audit: AuditLike | null;
  rootDir: string;
  repoRoot: string;
  version: string;
  updateRoot?: string;
}): void {
  const { http, auth, audit } = opts;
  const updateRoot = resolve(opts.updateRoot || process.env.NEXUS_UPDATE_ROOT || opts.rootDir);
  const runtimeRoot = opts.repoRoot;

  const gitCandidate = process.env.NEXUS_GIT
    || ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\Git\\bin\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"].find((p) => existsSync(p))
    || "git";
  const pnpmCandidate = process.env.NEXUS_PNPM
    || ["C:\\Users\\pc\\AppData\\Roaming\\npm\\pnpm.cmd", "C:\\Program Files\\nodejs\\pnpm.cmd"].find((p) => existsSync(p))
    || "pnpm.cmd";

  let upgradeInProgress = false;
  let restartScheduled = false;

  async function git(args: string[], options: { network?: boolean; timeoutMs?: number } = {}): Promise<RunResult> {
    const fullArgs = [...args];
    if (options.network) {
      try {
        const remote = await runCommand(gitCandidate, ["remote", "get-url", "origin"], { cwd: updateRoot, timeoutMs: 5000 });
        const remoteUrl = remote.stdout.trim();
        if (/^https?:\/\//i.test(remoteUrl)) {
          const proxy = await resolveProxy();
          if (proxy) {
            fullArgs.unshift("-c", `http.proxy=${proxy}`, "-c", `https.proxy=${proxy}`);
          }
        }
      } catch { /* best effort */ }
    }
    return await runCommand(gitCandidate, fullArgs, {
      cwd: updateRoot,
      timeoutMs: options.timeoutMs || 30000,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
  }

  async function resolveProxy(): Promise<string> {
    const explicit = String(process.env.NEXUS_UPDATE_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
    if (explicit) return explicit;
    if (await portOpen("127.0.0.1", 7897)) return "http://127.0.0.1:7897";
    if (await portOpen("127.0.0.1", 7890)) return "http://127.0.0.1:7890";
    return "";
  }

  async function runPnpm(args: string[], env: Record<string, string> = {}, timeoutMs = 300000): Promise<RunResult> {
    if (/\.(mjs|cjs|js)$/i.test(pnpmCandidate)) {
      return await runCommand(process.execPath, [pnpmCandidate, ...args], { cwd: updateRoot, timeoutMs, env });
    }
    if (/\.(cmd|bat)$/i.test(pnpmCandidate)) {
      const cjs = join(dirname(pnpmCandidate), "node_modules", "pnpm", "bin", "pnpm.cjs");
      if (existsSync(cjs)) {
        return await runCommand(process.execPath, [cjs, ...args], { cwd: updateRoot, timeoutMs, env });
      }
      const comspec = process.env.ComSpec || "cmd.exe";
      const line = `"${pnpmCandidate}" ${args.join(" ")}`;
      return await runCommand(comspec, ["/d", "/s", "/c", line], { cwd: updateRoot, timeoutMs, env });
    }
    return await runCommand(pnpmCandidate, args, { cwd: updateRoot, timeoutMs, env });
  }

  async function gitText(args: string[], options: { network?: boolean; timeoutMs?: number } = {}): Promise<string> {
    const res = await git(args, options);
    if (res.code !== 0) throw new Error(trimOutput(res.stderr || res.stdout || `git ${args[0]} failed`));
    return res.stdout.trim();
  }

  async function checkUpdate() {
    const hasGit = existsSync(join(updateRoot, ".git"));
    if (!hasGit) {
      return {
        currentVersion: opts.version,
        latestVersion: opts.version,
        latestTag: "",
        updateAvailable: false,
        gitRepo: false,
        branch: "",
        currentCommit: "",
        latestCommit: "",
        dirty: false,
        releaseUrl: null,
        changes: [] as string[],
        checkedAt: new Date().toISOString(),
      };
    }
    const branchRes = await git(["rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 8000 });
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : "";
    const headRes = await git(["rev-parse", "HEAD"], { timeoutMs: 8000 });
    const head = headRes.code === 0 ? headRes.stdout.trim() : "";
    const statusRes = await git(["status", "--porcelain", "--untracked-files=no"], { timeoutMs: 8000 });
    const dirty = statusRes.code === 0 && statusRes.stdout.trim().length > 0;
    const remoteRes = await git(["remote", "get-url", "origin"], { timeoutMs: 8000 });
    const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : "";

    const fetchRes = await git(["fetch", "--tags", "--prune", "origin"], { network: true, timeoutMs: 30000 });
    if (fetchRes.code !== 0) {
      throw new HttpError(502, "UPDATE_CHECK_FAILED", `检查更新失败：${trimOutput(fetchRes.stderr || fetchRes.stdout || "无法连接更新源")}`);
    }
    const tagsRes = await git(["tag", "--list", "v*"], { timeoutMs: 8000 });
    const tags = (tagsRes.code === 0 ? tagsRes.stdout : "")
      .split(/\r?\n/)
      .map((t) => t.trim())
      .filter((t) => parseSemver(t) !== null)
      .sort((a, b) => compareSemver(b, a));
    const latestTag = tags[0] || "";
    const latestVersion = latestTag ? latestTag.replace(/^v/i, "") : opts.version;
    let latestCommit = "";
    if (latestTag) {
      const c = await git(["rev-parse", `${latestTag}^{commit}`], { timeoutMs: 8000 });
      if (c.code === 0) latestCommit = c.stdout.trim();
    }
    const updateAvailable = compareSemver(latestVersion, opts.version) > 0;
    let changes: string[] = [];
    if (updateAvailable && latestTag) {
      const log = await git(["log", "--pretty=format:%s", "-10", `${head}..${latestTag}`], { timeoutMs: 8000 });
      if (log.code === 0) changes = log.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
    return {
      currentVersion: opts.version,
      latestVersion,
      latestTag,
      updateAvailable,
      gitRepo: true,
      branch,
      currentCommit: head ? head.slice(0, 12) : "",
      latestCommit: latestCommit ? latestCommit.slice(0, 12) : "",
      dirty,
      releaseUrl: releaseUrlForRemote(remoteUrl, latestTag),
      remoteUrl,
      changes,
      checkedAt: new Date().toISOString(),
    };
  }

  function scheduleRestart(delayMs: number): void {
    if (restartScheduled) return;
    restartScheduled = true;
    setTimeout(() => {
      try {
        const helper = join(runtimeRoot, "scripts", "restart-nexus.mjs");
        let child: ReturnType<typeof spawn> | null = null;
        if (existsSync(helper)) {
          child = spawn(process.execPath, [helper, String(process.pid), runtimeRoot], {
            cwd: runtimeRoot,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: process.env,
          });
        } else {
          const ps1 = join(runtimeRoot, "scripts", "run-nexus.ps1");
          child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1], {
            cwd: runtimeRoot,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: process.env,
          });
        }
        child.unref();
      } catch { /* scheduled guard task will recover */ }
      setTimeout(() => {
        try { process.exit(0); } catch { /* ignore */ }
      }, 600);
    }, delayMs);
  }

  http.get("/api/v1/admin/system/update", async (rc) => {
    await auth.requireAdmin(rc);
    rc.sendJson(200, await checkUpdate());
  });

  http.post("/api/v1/admin/system/upgrade", async (rc) => {
    const actor = await auth.requireAdmin(rc);
    if (upgradeInProgress) throw new HttpError(409, "UPDATE_IN_PROGRESS", "正在升级中，请稍候");
    upgradeInProgress = true;
    try {
      const info = await checkUpdate();
      if (!info.gitRepo) throw new HttpError(400, "NOT_GIT_REPO", "当前部署不是 Git 仓库，无法自动升级");
      if (!info.updateAvailable) {
        rc.sendJson(200, { ok: true, updated: false, alreadyLatest: true, currentVersion: opts.version, latestVersion: info.latestVersion, latestTag: info.latestTag, restarting: false });
        return;
      }
      if (info.dirty) throw new HttpError(409, "WORKTREE_DIRTY", "工作区存在未提交的修改，请先清理后再升级");
      const targetTag = info.latestTag;
      const headRes = await git(["rev-parse", "HEAD"], { timeoutMs: 8000 });
      if (headRes.code !== 0) throw new HttpError(500, "UPDATE_FAILED", "无法读取当前版本信息");
      const oldHead = headRes.stdout.trim();

      const distDir = join(updateRoot, "apps", "web", "dist");
      const backupDir = join(updateRoot, "apps", "web", `.dist-update-backup-${Date.now()}`);
      let backedUp = false;
      if (existsSync(distDir)) {
        try { renameSync(distDir, backupDir); backedUp = true; } catch { backedUp = false; }
      }
      const restoreDist = () => {
        if (!backedUp) return;
        try {
          if (existsSync(distDir)) rmSync(distDir, { recursive: true, force: true });
          renameSync(backupDir, distDir);
        } catch { /* best effort */ }
      };
      const rollback = async () => {
        try { await git(["reset", "--hard", oldHead], { timeoutMs: 15000 }); } catch { /* ignore */ }
        restoreDist();
      };

      const merge = await git(["merge", "--ff-only", targetTag], { timeoutMs: 20000 });
      if (merge.code !== 0) {
        restoreDist();
        throw new HttpError(500, "UPDATE_FAILED", `代码合并失败：${trimOutput(merge.stderr || merge.stdout)}`);
      }

      const changed = await git(["diff", "--name-only", oldHead, "HEAD"], { timeoutMs: 8000 });
      const changedFiles = changed.code === 0 ? changed.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
      if (changedFiles.some((f) => f === "pnpm-lock.yaml" || f === "package.json" || f.endsWith("/package.json"))) {
        const install = await runPnpm(["install", "--frozen-lockfile"], {}, 240000);
        if (install.code !== 0) {
          await rollback();
          throw new HttpError(500, "UPDATE_INSTALL_FAILED", `依赖安装失败：${trimOutput(install.stderr || install.stdout)}`);
        }
      }
      const build = await runPnpm(["--filter", "@nexus/web", "build"], {}, 300000);
      if (build.code !== 0) {
        await rollback();
        throw new HttpError(500, "UPDATE_BUILD_FAILED", `前端构建失败：${trimOutput(build.stderr || build.stdout)}`);
      }
      if (backedUp) {
        try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      const newHeadRes = await git(["rev-parse", "HEAD"], { timeoutMs: 8000 });
      const newHead = newHeadRes.code === 0 ? newHeadRes.stdout.trim() : oldHead;
      const newVersion = readVersionFromSource(updateRoot) || info.latestVersion;
      audit?.log(actor, "system.update", "system", "gateway", {
        fromVersion: info.currentVersion,
        toVersion: newVersion,
        tag: targetTag,
        fromCommit: oldHead.slice(0, 12),
        toCommit: newHead.slice(0, 12),
      });
      const restartDisabled = process.env.NEXUS_RESTART_DISABLED === "1";
      if (!restartDisabled) scheduleRestart(1200);
      rc.sendJson(200, {
        ok: true,
        updated: true,
        fromVersion: info.currentVersion,
        toVersion: newVersion,
        latestTag: targetTag,
        previousCommit: oldHead.slice(0, 12),
        currentCommit: newHead.slice(0, 12),
        restarting: !restartDisabled,
      });
    } finally {
      upgradeInProgress = false;
    }
  });

  http.post("/api/v1/admin/system/restart", async (rc) => {
    const actor = await auth.requireAdmin(rc);
    audit?.log(actor, "system.restart", "system", "gateway", {});
    const disabled = process.env.NEXUS_RESTART_DISABLED === "1";
    rc.sendJson(disabled ? 200 : 202, { ok: true, restarting: !disabled });
    if (!disabled) scheduleRestart(400);
  });
}
