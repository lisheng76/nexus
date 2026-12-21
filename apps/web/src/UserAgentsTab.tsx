import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";
import LlmModelSelect, { splitLlmValue } from "./LlmModelSelect";

type UserAgent = {
  id: string;
  name: string;
  description: string;
  kind: string;
  scope: string;
  enabled: boolean;
  settings: { llmProviderId: string; llmModel: string; customInstruction: string; updatedAt: string | null };
  defaults: { llmProviderId: string; llmModel: string };
};

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

export default function UserAgentsTab() {
  const [agents, setAgents] = useState<UserAgent[]>([]);
  const [providers, setProviders] = useState<any[]>([]);
  const [drafts, setDrafts] = useState<Record<string, { llm: string; instruction: string }>>({});
  const [saving, setSaving] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const [a, p] = await Promise.all([
        api<{ agents: UserAgent[] }>("/api/v1/agents/settings"),
        api<{ providers: any[] }>("/api/v1/providers"),
      ]);
      const list = a.agents || [];
      setAgents(list);
      setProviders(p.providers || []);
      setDrafts(Object.fromEntries(list.map((ag) => [ag.id, {
        llm: ag.settings.llmProviderId && ag.settings.llmModel ? `${ag.settings.llmProviderId}::${ag.settings.llmModel}` : "",
        instruction: ag.settings.customInstruction || "",
      }])));
    } catch (e) { setErr(errMessage(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(ag: UserAgent, reset = false) {
    setErr(""); setMsg(""); setSaving(ag.id);
    try {
      const d = drafts[ag.id] || { llm: "", instruction: "" };
      const parsed = reset ? null : splitLlmValue(d.llm);
      const body = reset
        ? { llmProviderId: "", llmModel: "", customInstruction: "" }
        : { llmProviderId: parsed?.llmProviderId || "", llmModel: parsed?.llmModel || "", customInstruction: d.instruction || "" };
      await api(`/api/v1/agents/settings/${ag.id}`, { method: "PUT", body: JSON.stringify(body) });
      setMsg(reset ? `已重置「${ag.name}」的个人设置，恢复跟随默认配置` : `已保存「${ag.name}」的个人设置（仅对你生效）`);
      await load();
    } catch (e) { setErr(errMessage(e)); }
    finally { setSaving(""); }
  }

  const hasModels = providers.some((p) => (p.models || []).length > 0 || p.defaultModel);

  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}
      <section className="card">
        <h3>智能体设置（仅对自己生效）</h3>
        <p className="muted small">这里只列出管理员授权给你的智能体。你可以为每个智能体单独选择默认大模型（系统供应商或自己添加的个人供应商）和自定义指令；这些设置只对当前账号生效，不会影响其他用户，也不会修改管理员的全局配置。</p>
        {!hasModels && <p className="muted small">暂无可用模型：可先在「大模型供应商」添加个人供应商并获取模型；不选模型则跟随 Agent 默认配置。</p>}
      </section>
      {!agents.length && <section className="card"><p className="muted">暂无授权给你的智能体，请联系管理员在「用户与权限」中授权。</p></section>}
      {agents.map((ag) => {
        const d = drafts[ag.id] || { llm: "", instruction: "" };
        const busy = saving === ag.id;
        return (
          <section className="card" key={ag.id}>
            <div className="card-head">
              <h3>{ag.name} <code>{ag.id}</code></h3>
              <span className="muted small">{ag.kind} · {ag.scope === "system" ? "系统级分享" : "个人"}</span>
            </div>
            {ag.description && <p className="muted small">{ag.description}</p>}
            <div className="form grid2">
              <label>默认大模型（仅自己）
                <LlmModelSelect
                  value={d.llm}
                  onChange={(llm) => setDrafts((cur) => ({ ...cur, [ag.id]: { ...(cur[ag.id] || { instruction: "" }), llm } }))}
                  providers={providers}
                  placeholder="跟随默认配置（不覆盖）"
                />
              </label>
              <label>当前生效说明
                <div className="settings-static muted small">
                  {ag.settings.llmProviderId && ag.settings.llmModel
                    ? `使用你选择的供应商模型：${ag.settings.llmModel}`
                    : (ag.defaults.llmProviderId && ag.defaults.llmModel ? `跟随 Agent 默认：${ag.defaults.llmModel}` : "跟随 Agent 自带配置")}
                </div>
              </label>
              <label className="full-span">自定义指令（仅自己）
                <textarea
                  rows={3}
                  maxLength={2000}
                  value={d.instruction}
                  onChange={(e) => setDrafts((cur) => ({ ...cur, [ag.id]: { ...(cur[ag.id] || { llm: "" }), instruction: e.target.value } }))}
                  placeholder="例如：回答尽量简洁并使用中文；重点关注……（会附加到此智能体的系统提示或对话上下文中）"
                />
              </label>
              <div className="form-actions">
                <button type="button" onClick={() => void save(ag, true)} disabled={busy}>重置</button>
                <button className="primary" type="button" onClick={() => void save(ag)} disabled={busy}>{busy ? "保存中…" : "保存设置"}</button>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}
