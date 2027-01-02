export default function LlmModelSelect({ value, onChange, providers, placeholder }: {
  value: string; onChange: (value: string) => void; providers: any[]; placeholder?: string;
}) {
  const groups = providers
    .map((p) => ({
      p,
      models: Array.from(new Set([...(p.models || []), ...(p.defaultModel ? [p.defaultModel] : [])])) as string[],
    }))
    .filter((g) => g.models.length > 0);
  const known = new Set(groups.flatMap((g) => g.models.map((m) => `${g.p.id}::${m}`)));
  const hasFallback = !!value && !known.has(value);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder || "未指定（使用自带配置）"}</option>
      {hasFallback && <option value={value}>{value.replace("::", " / ")}（不可用）</option>}
      {groups.map(({ p, models }) => (
        <optgroup key={p.id} label={`${p.name}${p.deviceName ? `（跨设备：${p.deviceName}）` : p.scope === "system" ? "（超级管理员全局）" : p.scope === "admin" ? "（系统管理员·本机）" : "（个人）"}${p.enabled === false ? "（已禁用）" : ""}`}>
          {models.map((m) => <option key={m} value={`${p.id}::${m}`}>{m}{m === p.defaultModel ? " · 供应商默认" : ""}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

export function splitLlmValue(value: string): { llmProviderId: string; llmModel: string } | null {
  if (!value) return null;
  const idx = value.indexOf("::");
  if (idx <= 0) return null;
  return { llmProviderId: value.slice(0, idx), llmModel: value.slice(idx + 2) };
}
