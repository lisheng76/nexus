import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";

type UpdateInfo = {
  currentVersion: string;
  latestVersion: string;
  latestTag: string;
  updateAvailable: boolean;
  gitRepo: boolean;
  branch: string;
  currentCommit: string;
  latestCommit: string;
  dirty: boolean;
  releaseUrl: string | null;
  changes: string[];
  checkedAt: string;
};

type UpgradeResult = {
  ok: boolean;
  updated: boolean;
  alreadyLatest?: boolean;
  fromVersion?: string;
  toVersion?: string;
  latestTag?: string;
  previousCommit?: string;
  currentCommit?: string;
  restarting: boolean;
};

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

async function fetchHealth(): Promise<{ ok: boolean; version?: string } | null> {
  try {
    const res = await fetch(`/api/v1/health?ts=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const data: any = await res.json();
    return { ok: !!data?.ok, version: typeof data?.version === "string" ? data.version : undefined };
  } catch {
    return null;
  }
}

async function waitForHealthy(expectedVersion: string | undefined, timeoutMs = 90000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const h = await fetchHealth();
    if (h?.ok && (!expectedVersion || h.version === expectedVersion)) return;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(expectedVersion ? `等待服务重启超时（期望版本 v${expectedVersion}）` : "等待服务重启超时");
}

export default function SystemUpdatePanel() {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const busy = checking || upgrading || restarting;

  const check = useCallback(async (silent = false) => {
    if (!silent) { setChecking(true); setErr(""); setMsg(""); }
    try {
      const res = await api<UpdateInfo>("/api/v1/admin/system/update");
      setInfo(res);
    } catch (e) {
      if (!silent) setErr(errMessage(e));
    } finally {
      if (!silent) setChecking(false);
    }
  }, []);

  useEffect(() => { void check(); }, [check]);

  async function upgrade() {
    if (!info) return;
    if (!confirm(`确认将系统从 v${info.currentVersion} 升级到 v${info.latestVersion}？升级完成后系统会自动重启。`)) return;
    setUpgrading(true);
    setErr("");
    setMsg("正在拉取最新代码并构建前端，请稍候...");
    try {
      const res = await api<UpgradeResult>("/api/v1/admin/system/upgrade", { method: "POST" });
      if (res.alreadyLatest || !res.updated) {
        setMsg("当前已是最新版本");
        setUpgrading(false);
        await check(true);
        return;
      }
      const toVersion = res.toVersion || info.latestVersion;
      setMsg(`已升级到 v${toVersion}，正在重启服务...`);
      if (res.restarting) {
        await waitForHealthy(toVersion);
        setMsg(`已升级到 v${toVersion} 并完成重启，页面即将刷新...`);
        window.location.reload();
        return;
      }
      setUpgrading(false);
      setMsg(`已升级到 v${toVersion}`);
      await check(true);
    } catch (e) {
      setErr(errMessage(e));
      setMsg("");
      setUpgrading(false);
    }
  }

  async function restart() {
    if (!confirm("确认重新启动 Nexus 系统？重启期间页面会短暂断开，通常数秒后自动恢复。")) return;
    setRestarting(true);
    setErr("");
    setMsg("正在重启系统...");
    try {
      const res = await api<{ ok: boolean; restarting: boolean }>("/api/v1/admin/system/restart", { method: "POST" });
      if (!res.restarting) {
        setMsg("重启请求已提交（当前环境未启用自动重启）");
        setRestarting(false);
        return;
      }
      await new Promise((r) => setTimeout(r, 1800));
      await waitForHealthy(undefined);
      setMsg("系统已重新启动，页面即将刷新...");
      window.location.reload();
    } catch (e) {
      setErr(errMessage(e));
      setMsg("");
      setRestarting(false);
    }
  }

  return (
    <div className="stack">
      {err && <div className="banner error">{err}</div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <div className="card-head">
          <h3>版本与更新</h3>
          <button type="button" onClick={() => void check()} disabled={busy}>{checking ? "检查中..." : "检查更新"}</button>
        </div>
        {info ? (
          <div className="form grid2">
            <div><div className="muted small">当前版本</div><b>v{info.currentVersion}</b></div>
            <div>
              <div className="muted small">最新版本</div>
              <b>v{info.latestVersion}</b>
              {info.updateAvailable && <span className="tag" style={{ marginLeft: 8 }}>有新版本</span>}
            </div>
            <div><div className="muted small">当前提交</div><span className="muted small">{info.currentCommit || "未知"}{info.branch ? ` · ${info.branch}` : ""}</span></div>
            <div><div className="muted small">最新提交</div><span className="muted small">{info.latestCommit || "未知"}</span></div>
            {info.releaseUrl && (
              <div style={{ gridColumn: "1 / -1" }}>
                <div className="muted small">发布页面</div>
                <a href={info.releaseUrl} target="_blank" rel="noreferrer">{info.releaseUrl}</a>
              </div>
            )}
            {info.changes?.length > 0 && (
              <div style={{ gridColumn: "1 / -1" }}>
                <div className="muted small">更新内容</div>
                <ul style={{ margin: "4px 0 0", paddingLeft: 20 }}>
                  {info.changes.map((c, i) => <li key={i} className="small">{c}</li>)}
                </ul>
              </div>
            )}
            {!info.gitRepo && <p className="muted small" style={{ gridColumn: "1 / -1", margin: 0 }}>当前部署不是 Git 仓库，无法在线升级。</p>}
            {info.dirty && info.gitRepo && <p className="banner warn" style={{ gridColumn: "1 / -1", margin: 0 }}>工作区存在未提交的修改，自动升级前请先清理。</p>}
            {info.updateAvailable && info.gitRepo && (
              <div className="form-actions" style={{ gridColumn: "1 / -1" }}>
                <button className="primary" type="button" onClick={() => void upgrade()} disabled={busy || info.dirty}>
                  {upgrading ? "升级中..." : `升级到 v${info.latestVersion}`}
                </button>
              </div>
            )}
            {!info.updateAvailable && info.gitRepo && <p className="muted small" style={{ gridColumn: "1 / -1", margin: 0 }}>当前已是最新版本。</p>}
          </div>
        ) : (
          <p className="muted small">{checking ? "正在检查更新..." : "点击“检查更新”获取最新版本信息。"}</p>
        )}
      </section>
      <section className="card">
        <h3>重启系统</h3>
        <p className="muted small">重新启动 Nexus 网关服务；重启期间连接会短暂中断，通常数秒后自动恢复。</p>
        <div className="actions">
          <button className="danger" type="button" onClick={() => void restart()} disabled={busy}>{restarting ? "重启中..." : "重启系统"}</button>
        </div>
      </section>
    </div>
  );
}
