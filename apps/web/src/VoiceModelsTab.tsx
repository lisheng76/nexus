import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "./api";

type VoiceApi = { enabled: boolean; baseUrl: string; model: string; voice: string; language: string; timeoutMs: number; apiKeySet: boolean };
type VoiceModel = {
  id: string; name: string; kind: "asr" | "tts"; engine: string; subdir: string; approxMB: number; description: string;
  dir: string; downloaded: boolean; sizeBytes: number; job?: { status: string; message?: string; detail?: string; step?: string };
};
type VoiceConfig = {
  isAdmin: boolean;
  tts: { defaultProvider: string; edgeTts: { command: string; proxy: string; defaultVoice: string }; openai: { enabled: boolean; baseUrl: string; model: string; voice: string; apiKeySet: boolean } };
  global: {
    stt: VoiceApi;
    realtime: { maxCallMinutes: number; idleMinutes: number; recordingPolicy: "user" | "forced-off"; allowUserCustomApis: boolean };
    models: { dir: string; proxy: string; pythonPath: string; cosyvoiceRepoDir?: string };
  };
  personal: {
    prefs: {
      ttsProvider: string; ttsVoice: string; sttProvider: string; localAsrProvider: string; localAsrModel: string; localTtsModel: string;
      recordingEnabled: boolean; micId: string; cameraId: string; voiceSensitivity?: number; realtimeIdleMinutes?: number;
    };
    ttsApi: VoiceApi;
    sttApi: VoiceApi;
  };
  models: VoiceModel[];
  installJob: { status: string; message?: string; detail?: string; step?: string };
  runtime?: { python: string; venv: string; depsReady: boolean; cosyvoiceAvailable?: boolean; installJob?: { status: string; message?: string; detail?: string; step?: string } };
  effective: { tts: { provider: string; voice: string }; stt: { provider: string; model: string } };
};

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

function fmtBytes(n: number): string {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function blobToBase64(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { const s = String(reader.result || ""); resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s); };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

export default function VoiceModelsTab({ isSuperadmin }: { isSuperadmin: boolean }) {
  const [cfg, setCfg] = useState<VoiceConfig | null>(null);
  const [voices, setVoices] = useState<Array<{ id: string; label: string; provider: string; language?: string }>>([]);
  const [devices, setDevices] = useState<{ audio: Array<{ id: string; label: string }>; video: Array<{ id: string; label: string }> }>({ audio: [], video: [] });
  const [personal, setPersonal] = useState<any>(null);
  const [ttsAdmin, setTtsAdmin] = useState<any>(null);
  const [admin, setAdmin] = useState<any>(null);
  const [personalKeys, setPersonalKeys] = useState({ tts: "", stt: "", ttsClear: false, sttClear: false });
  const [adminKeys, setAdminKeys] = useState({ stt: "", tts: "", sttClear: false, ttsClear: false });
  const [busyPersonal, setBusyPersonal] = useState(false);
  const [busyAdmin, setBusyAdmin] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [testText, setTestText] = useState("你好，这是 Nexus 语音模型测试。");
  const [testAudioUrl, setTestAudioUrl] = useState("");
  const [ttsBusy, setTtsBusy] = useState(false);
  const [asrPhase, setAsrPhase] = useState<"idle" | "recording" | "uploading">("idle");
  const [asrElapsed, setAsrElapsed] = useState(0);
  const [asrResult, setAsrResult] = useState("");
  const [asrMeta, setAsrMeta] = useState("");
  const [asrErr, setAsrErr] = useState("");
  const asrRecRef = useRef<MediaRecorder | null>(null);
  const asrStreamRef = useRef<MediaStream | null>(null);
  const asrChunksRef = useRef<Blob[]>([]);
  const asrTimerRef = useRef<number | null>(null);
  const asrAutoStopRef = useRef<number | null>(null);
  const asrFileRef = useRef<HTMLInputElement | null>(null);
  const pollRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<VoiceConfig>("/api/v1/voice/config");
      setCfg(data);
      const prefs = {
        ...data.personal.prefs,
        voiceSensitivity: typeof data.personal.prefs.voiceSensitivity === "number" ? data.personal.prefs.voiceSensitivity : 50,
        realtimeIdleMinutes: typeof data.personal.prefs.realtimeIdleMinutes === "number" ? data.personal.prefs.realtimeIdleMinutes : 3,
      };
      const engineModels = data.models.filter((m) => m.kind === "asr" && m.engine === (prefs.localAsrProvider || "faster-whisper"));
      if (!engineModels.some((m) => m.id === prefs.localAsrModel)) {
        prefs.localAsrModel = engineModels.find((m) => m.downloaded)?.id || engineModels[0]?.id || "";
      }
      setPersonal({
        ...prefs,
        ttsApi: { ...data.personal.ttsApi },
        sttApi: { ...data.personal.sttApi },
      });
      setAdmin({
        stt: { ...data.global.stt },
        realtime: { ...data.global.realtime },
        models: { ...data.global.models },
      });
      setTtsAdmin({
        defaultProvider: data.tts.defaultProvider,
        edgeTts: { ...data.tts.edgeTts },
        openai: { ...data.tts.openai },
      });
      const v = await api<{ voices: Array<{ id: string; label: string; provider: string; language?: string }> }>("/api/v1/tts/voices").catch(() => ({ voices: [] }));
      setVoices(v.voices || []);
    } catch (e) { setErr(errMessage(e)); }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => () => {
    if (asrTimerRef.current) window.clearInterval(asrTimerRef.current);
    if (asrAutoStopRef.current) window.clearTimeout(asrAutoStopRef.current);
    try { if (asrRecRef.current && asrRecRef.current.state !== "inactive") asrRecRef.current.stop(); } catch { /* ignore */ }
    try { asrStreamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    void md.enumerateDevices().then((list) => {
      const audio = list.filter((d) => d.kind === "audioinput").map((d, i) => ({ id: d.deviceId, label: d.label || `麦克风 ${i + 1}` }));
      const video = list.filter((d) => d.kind === "videoinput").map((d, i) => ({ id: d.deviceId, label: d.label || `摄像头 ${i + 1}` }));
      setDevices({ audio, video });
    }).catch(() => {});
  }, []);

  const hasRunningJob = useMemo(() => {
    if (!cfg) return false;
    const downloading = cfg.models.some((m) => m.job?.status === "running");
    return downloading || cfg.installJob?.status === "running";
  }, [cfg]);
  useEffect(() => {
    if (!hasRunningJob) {
      if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }
      return;
    }
    if (pollRef.current) return;
    pollRef.current = window.setInterval(() => { void load(); }, 2000);
    return () => { if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; } };
  }, [hasRunningJob, load]);

  async function savePersonal(e: React.FormEvent) {
    e.preventDefault();
    if (!personal) return;
    setErr(""); setMsg(""); setBusyPersonal(true);
    try {
      const ttsApi: any = {
        enabled: personal.ttsApi.enabled, baseUrl: personal.ttsApi.baseUrl, model: personal.ttsApi.model, voice: personal.ttsApi.voice,
        timeoutMs: Number(personal.ttsApi.timeoutMs) || 60000,
      };
      if (personalKeys.tts.trim()) ttsApi.apiKey = personalKeys.tts.trim();
      if (personalKeys.ttsClear) ttsApi.apiKey = null;
      const sttApi: any = {
        enabled: personal.sttApi.enabled, baseUrl: personal.sttApi.baseUrl, model: personal.sttApi.model, language: personal.sttApi.language,
        timeoutMs: Number(personal.sttApi.timeoutMs) || 60000,
      };
      if (personalKeys.stt.trim()) sttApi.apiKey = personalKeys.stt.trim();
      if (personalKeys.sttClear) sttApi.apiKey = null;
      await api("/api/v1/voice/preferences", {
        method: "PUT",
        body: JSON.stringify({
          ttsProvider: personal.ttsProvider,
          ttsVoice: personal.ttsVoice,
          sttProvider: personal.sttProvider,
          localAsrProvider: personal.localAsrProvider,
          localAsrModel: personal.localAsrModel,
          localTtsModel: personal.localTtsModel,
          realtimeRecordingEnabled: personal.recordingEnabled,
          realtimeMicId: personal.micId,
          realtimeCameraId: personal.cameraId,
          voiceSensitivity: Number(personal.voiceSensitivity ?? 50),
          realtimeIdleMinutes: Number(personal.realtimeIdleMinutes ?? 3),
          ttsApi,
          sttApi,
        }),
      });
      setPersonalKeys({ tts: "", stt: "", ttsClear: false, sttClear: false });
      setMsg("个人语音设置已保存");
      await load();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusyPersonal(false); }
  }

  async function saveAdmin(e: React.FormEvent) {
    e.preventDefault();
    if (!admin) return;
    setErr(""); setMsg(""); setBusyAdmin(true);
    try {
      const stt: any = {
        enabled: admin.stt.enabled, baseUrl: admin.stt.baseUrl, model: admin.stt.model, language: admin.stt.language,
        timeoutMs: Number(admin.stt.timeoutMs) || 60000,
      };
      if (adminKeys.stt.trim()) stt.apiKey = adminKeys.stt.trim();
      if (adminKeys.sttClear) stt.apiKey = null;
      const realtime = {
        maxCallMinutes: Number(admin.realtime.maxCallMinutes) || 30,
        idleMinutes: Number(admin.realtime.idleMinutes) || 3,
        recordingPolicy: admin.realtime.recordingPolicy,
        allowUserCustomApis: !!admin.realtime.allowUserCustomApis,
      };
      const models = { dir: admin.models.dir, proxy: admin.models.proxy, pythonPath: admin.models.pythonPath, cosyvoiceRepoDir: admin.models.cosyvoiceRepoDir || "" };
      await api("/api/v1/admin/voice/config", { method: "PUT", body: JSON.stringify({ stt, realtime, models }) });
      if (ttsAdmin) {
        const ttsBody: any = {
          defaultProvider: ttsAdmin.defaultProvider,
          edgeTts: ttsAdmin.edgeTts,
          openai: {
            enabled: ttsAdmin.openai.enabled, baseUrl: ttsAdmin.openai.baseUrl, model: ttsAdmin.openai.model, voice: ttsAdmin.openai.voice,
          },
        };
        if (adminKeys.tts.trim()) ttsBody.openai.apiKey = adminKeys.tts.trim();
        await api("/api/v1/admin/tts", { method: "PUT", body: JSON.stringify(ttsBody) });
      }
      setAdminKeys({ stt: "", tts: "", sttClear: false, ttsClear: false });
      setMsg("全局语音/实时通话设置已保存");
      await load();
    } catch (e) { setErr(errMessage(e)); }
    finally { setBusyAdmin(false); }
  }

  async function downloadModel(id: string) {
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/admin/voice/models/${encodeURIComponent(id)}/download`, { method: "POST" });
      setMsg("已开始下载模型");
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function deleteModel(id: string) {
    if (!confirm(`删除本地模型 ${id}？`)) return;
    setErr(""); setMsg("");
    try {
      await api(`/api/v1/admin/voice/models/${encodeURIComponent(id)}`, { method: "DELETE" });
      setMsg("模型已删除");
      await load();
      void load();
    } catch (e) { setErr(errMessage(e)); }
  }
  async function installDeps() {
    setErr(""); setMsg("");
    try {
      await api("/api/v1/admin/voice/install", { method: "POST" });
      setMsg("已开始安装本地语音依赖，请等待完成");
      await load();
    } catch (e) { setErr(errMessage(e)); }
  }

  async function playTestAudio() {
    if (ttsBusy) return;
    setErr(""); setMsg(""); setTtsBusy(true);
    try {
      const provider = personal?.ttsProvider || "auto";
      const voice = personal?.ttsVoice || "";
      const res = await fetch("/api/v1/tts/synthesize", {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: testText, provider: provider === "auto" ? undefined : provider, voice: voice || undefined }),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        let friendly = txt.slice(0, 300);
        try {
          const j = JSON.parse(txt);
          friendly = j?.error?.message || j?.message || friendly;
          if (j?.error?.code) friendly = `${friendly} (${j.error.code})`;
        } catch { /* keep raw text */ }
        throw new Error(`语音合成失败 (HTTP ${res.status}): ${friendly}`);
      }
      const blob = await res.blob();
      if (!blob.size) throw new Error("语音合成返回空音频，请检查 TTS 配置");
      if (testAudioUrl) URL.revokeObjectURL(testAudioUrl);
      setTestAudioUrl(URL.createObjectURL(blob));
      setMsg("试听音频已生成");
    } catch (e) { setErr(errMessage(e)); }
    finally { setTtsBusy(false); }
  }

  function sttTestQuery(): string {
    const q = new URLSearchParams();
    if (personal?.sttProvider) q.set("provider", personal.sttProvider);
    if (personal?.localAsrProvider) q.set("localAsrProvider", personal.localAsrProvider);
    if (personal?.localAsrModel) q.set("localAsrModel", personal.localAsrModel);
    if (personal?.sttApi?.language) q.set("language", personal.sttApi.language);
    return q.toString();
  }

  async function runSttTest(blob: Blob, label = "") {
    setErr(""); setAsrErr(""); setAsrResult(""); setAsrMeta(""); setAsrPhase("uploading");
    const startedAt = Date.now();
    try {
      const r = await fetch(`/api/v1/voice/stt-test?${sttTestQuery()}`, {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": blob.type || "audio/webm" },
        body: blob,
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) {
        const code = data.code || data?.error?.code || "";
        const extra = code === "VOICE_MODEL_DOWNLOADING"
          ? "（模型已开始后台下载，完成后可再次测试）"
          : code === "VOICE_RUNTIME_UNAVAILABLE"
            ? "（请在“本地语音模型”中查看运行环境安装状态）"
            : "";
        throw new Error(`${data.error?.message || data.error || data?.error?.message || `HTTP ${r.status}`}${extra}`);
      }
      setAsrResult(String(data.text || ""));
      setAsrMeta(`${data.provider || personal?.sttProvider || "auto"} / ${data.model || "-"} · ${Date.now() - startedAt}ms${label ? ` · ${label}` : ""}`);
    } catch (e) { setAsrErr(errMessage(e)); }
    finally { setAsrPhase("idle"); }
  }

  async function toggleSttTest() {
    setErr(""); setAsrErr("");
    if (asrPhase === "recording") {
      try { if (asrRecRef.current && asrRecRef.current.state !== "inactive") asrRecRef.current.stop(); } catch { /* ignore */ }
      return;
    }
    if (asrPhase === "uploading") return;
    if (!navigator.mediaDevices?.getUserMedia) { setAsrErr("当前环境无法使用麦克风（需要 HTTPS 或 localhost）"); return; }
    try {
      setAsrResult(""); setAsrMeta("");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      asrStreamRef.current = stream;
      const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
      const mime = candidates.find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) || "";
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      asrRecRef.current = rec;
      asrChunksRef.current = [];
      setAsrPhase("recording");
      setAsrElapsed(0);
      const started = Date.now();
      if (asrTimerRef.current) window.clearInterval(asrTimerRef.current);
      asrTimerRef.current = window.setInterval(() => setAsrElapsed(Math.floor((Date.now() - started) / 1000)), 200);
      const finish = () => {
        if (asrTimerRef.current) { window.clearInterval(asrTimerRef.current); asrTimerRef.current = null; }
        if (asrAutoStopRef.current) { window.clearTimeout(asrAutoStopRef.current); asrAutoStopRef.current = null; }
        try { if (rec.state !== "inactive") rec.stop(); } catch { /* ignore */ }
      };
      rec.ondataavailable = (ev) => { if (ev.data.size) asrChunksRef.current.push(ev.data); };
      rec.onstop = async () => {
        try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
        asrStreamRef.current = null; asrRecRef.current = null;
        const blob = new Blob(asrChunksRef.current, { type: rec.mimeType || mime || "audio/webm" });
        if (!blob.size) { setAsrErr("没有录到音频，请检查麦克风权限"); setAsrPhase("idle"); return; }
        await runSttTest(blob, "麦克风");
      };
      rec.start();
      asrAutoStopRef.current = window.setTimeout(() => { try { if (rec.state !== "inactive") rec.stop(); } catch { /* ignore */ } }, 10000);
      setMsg("正在录音测试：说完后点击“停止并识别”（最长 10 秒自动停止）");
    } catch (e) { setAsrPhase("idle"); setAsrErr(errMessage(e)); }
  }

  async function onSttFile(file: File | null) {
    if (!file) return;
    setErr(""); setAsrErr("");
    if (!file.size) { setAsrErr("选择的音频文件为空"); return; }
    await runSttTest(new Blob([await file.arrayBuffer()], { type: file.type || "audio/wav" }), file.name);
  }

  if (!cfg || !personal || !admin) {
    return <div className="stack">{err && <div className="banner error">{err}</div>}<section className="card"><p className="muted">正在加载语音模型设置…</p></section></div>;
  }

  const selectedTtsProvider = personal.ttsProvider === "auto" ? cfg.effective.tts.provider : personal.ttsProvider;
  const visibleVoices = voices.filter((v) => v.provider === selectedTtsProvider);
  const providerOptions = Array.from(new Set(visibleVoices.map((v) => v.provider)));

  return (
    <div className="stack">
      {err && <div className="banner error">{err}<button className="small-btn" type="button" onClick={() => setErr("")}>关闭</button></div>}
      {msg && <div className="banner ok">{msg}</div>}

      <section className="card">
        <div className="card-head"><h3>个人语音与实时通话偏好</h3><span className="muted small">生效：TTS {cfg.effective.tts.provider} · STT {cfg.effective.stt.provider}</span></div>
        <form className="form grid2" onSubmit={savePersonal}>
          <label>默认 TTS 方案
            <select value={personal.ttsProvider} onChange={(e) => {
              const nextProvider = e.target.value;
              const effectiveNext = nextProvider === "auto" ? cfg.effective.tts.provider : nextProvider;
              const keepVoice = nextProvider === "personal-tts" || voices.some((v) => v.provider === effectiveNext && v.id === personal.ttsVoice);
              setPersonal({ ...personal, ttsProvider: nextProvider, ttsVoice: keepVoice ? personal.ttsVoice : "" });
            }}>
              <option value="auto">自动（个人 API &gt; 全局 API &gt; 内置）</option>
              <option value="edge-tts">Edge TTS</option>
              <option value="openai-tts">全局 OpenAI 兼容 TTS</option>
              <option value="personal-tts">个人自定义 TTS API</option>
              {cfg.runtime?.cosyvoiceAvailable !== false && <option value="cosyvoice">CosyVoice 本地合成</option>}
            </select>
          </label>
          <label>默认音色 / 声音
            <select value={personal.ttsVoice} onChange={(e) => setPersonal({ ...personal, ttsVoice: e.target.value })}>
              <option value="">跟随供应商默认</option>
              {personal.ttsVoice && !visibleVoices.some((v) => v.id === personal.ttsVoice) && (
                <option value={personal.ttsVoice}>{personal.ttsVoice}（当前自定义）</option>
              )}
              {providerOptions.map((provider) => (
                <optgroup key={provider} label={provider === "edge-tts" ? "Edge TTS" : provider === "openai-tts" ? "OpenAI 兼容 TTS" : provider === "cosyvoice" ? "CosyVoice" : provider}>
                  {visibleVoices.filter((v) => v.provider === provider).map((v) => (
                    <option key={`${v.provider}:${v.id}`} value={v.id}>{v.label || v.id}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label>默认语音识别方案
            <select value={personal.sttProvider} onChange={(e) => setPersonal({ ...personal, sttProvider: e.target.value })}>
              <option value="auto">自动（个人 API &gt; 全局 API &gt; 本地模型）</option>
              <option value="faster-whisper">Faster Whisper（本地）</option>
              <option value="sensevoice">SenseVoice（本地）</option>
              <option value="personal-stt">个人自定义 STT API</option>
              <option value="http-stt">全局自定义 STT API</option>
            </select>
          </label>
          <label>本地语音识别引擎
            <select
              value={personal.localAsrProvider}
              onChange={(e) => {
                const nextProvider = e.target.value;
                const nextModels = cfg.models.filter((m) => m.kind === "asr" && m.engine === nextProvider);
                const nextModel = nextModels.find((m) => m.downloaded)?.id || nextModels[0]?.id || "";
                setPersonal({ ...personal, localAsrProvider: nextProvider, localAsrModel: nextModel });
              }}
            >
              <option value="faster-whisper">Faster Whisper（默认）</option>
              <option value="sensevoice">SenseVoice</option>
            </select>
          </label>
          <label>本地 ASR 模型（当前引擎）
            <select value={personal.localAsrModel} onChange={(e) => setPersonal({ ...personal, localAsrModel: e.target.value })}>
              <option value="">引擎默认</option>
              {cfg.models.filter((m) => m.kind === "asr" && m.engine === personal.localAsrProvider).map((m) => <option key={m.id} value={m.id}>{m.name}{m.downloaded ? "" : "（未下载）"}</option>)}
            </select>
          </label>
          <label className="full-span">
            人声识别灵敏度：{Number(personal.voiceSensitivity ?? 50)}（默认 50）
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={Number(personal.voiceSensitivity ?? 50)}
              onChange={(e) => setPersonal({ ...personal, voiceSensitivity: Number(e.target.value) })}
            />
            <span className="muted small">
              {Number(personal.voiceSensitivity ?? 50) <= 25 ? "偏低（更抗环境噪声）" : Number(personal.voiceSensitivity ?? 50) >= 75 ? "偏高（更灵敏，更容易打断）" : "标准（当前默认灵敏度）"} · 越高越灵敏，越低越不容易被杂音误触发
            </span>
          </label>
          <label className="full-span">
            与智能体通话空闲终止时间（分钟，默认 3，0=不自动终止）
            <input
              type="number"
              min={0}
              max={120}
              step={0.5}
              value={Number(personal.realtimeIdleMinutes ?? 3)}
              onChange={(e) => setPersonal({ ...personal, realtimeIdleMinutes: Number(e.target.value) })}
            />
            <span className="muted small">智能体生成、合成和播放回复期间不计时。语音播完或被打断后重新计算空闲时间。</span>
          </label>
          <label>本地 TTS 模型
            <select value={personal.localTtsModel} onChange={(e) => setPersonal({ ...personal, localTtsModel: e.target.value })}>
              <option value="">引擎默认</option>
              {cfg.models.filter((m) => m.kind === "tts").map((m) => <option key={m.id} value={m.id}>{m.name}{m.downloaded ? "" : "（未下载）"}</option>)}
            </select>
          </label>
          <label className="check-row full-span">
            <input type="checkbox" checked={!!personal.recordingEnabled} onChange={(e) => setPersonal({ ...personal, recordingEnabled: e.target.checked })} />
            自动保存通话音视频（默认关闭；保存文件仅本人可访问，管理员可强制关闭）
          </label>
          <label>默认麦克风
            <select value={personal.micId} onChange={(e) => setPersonal({ ...personal, micId: e.target.value })}>
              <option value="">系统默认</option>
              {devices.audio.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              {personal.micId && !devices.audio.some((d) => d.id === personal.micId) && <option value={personal.micId}>已选设备</option>}
            </select>
          </label>
          <label>默认摄像头
            <select value={personal.cameraId} onChange={(e) => setPersonal({ ...personal, cameraId: e.target.value })}>
              <option value="">系统默认</option>
              {devices.video.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              {personal.cameraId && !devices.video.some((d) => d.id === personal.cameraId) && <option value={personal.cameraId}>已选设备</option>}
            </select>
          </label>

          <div className="full-span"><h4 style={{ margin: "4px 0 0" }}>个人自定义 TTS API（OpenAI 兼容 <code>POST /audio/speech</code>）</h4></div>
          <label className="check-row"><input type="checkbox" checked={!!personal.ttsApi.enabled} onChange={(e) => setPersonal({ ...personal, ttsApi: { ...personal.ttsApi, enabled: e.target.checked } })} />启用个人 TTS API</label>
          <label>Base URL<input value={personal.ttsApi.baseUrl} onChange={(e) => setPersonal({ ...personal, ttsApi: { ...personal.ttsApi, baseUrl: e.target.value } })} placeholder="https://api.example.com/v1" /></label>
          <label>API Key（{personal.ttsApi.apiKeySet ? "已设置，留空保持不变" : "未设置"}）<input type="password" value={personalKeys.tts} onChange={(e) => { setPersonalKeys({ ...personalKeys, tts: e.target.value, ttsClear: false }); setPersonal({ ...personal, ttsApi: { ...personal.ttsApi, apiKeySet: !!e.target.value || personal.ttsApi.apiKeySet } }); }} autoComplete="off" /></label>
          <label>模型<input value={personal.ttsApi.model} onChange={(e) => setPersonal({ ...personal, ttsApi: { ...personal.ttsApi, model: e.target.value } })} placeholder="tts-1" /></label>
          <label>音色<input value={personal.ttsApi.voice} onChange={(e) => setPersonal({ ...personal, ttsApi: { ...personal.ttsApi, voice: e.target.value } })} placeholder="alloy" /></label>

          <div className="full-span"><h4 style={{ margin: "4px 0 0" }}>个人自定义 STT API（OpenAI 兼容 <code>POST /audio/transcriptions</code>）</h4></div>
          <label className="check-row"><input type="checkbox" checked={!!personal.sttApi.enabled} onChange={(e) => setPersonal({ ...personal, sttApi: { ...personal.sttApi, enabled: e.target.checked } })} />启用个人 STT API</label>
          <label>Base URL<input value={personal.sttApi.baseUrl} onChange={(e) => setPersonal({ ...personal, sttApi: { ...personal.sttApi, baseUrl: e.target.value } })} placeholder="https://api.example.com/v1" /></label>
          <label>API Key（{personal.sttApi.apiKeySet ? "已设置，留空保持不变" : "未设置"}）<input type="password" value={personalKeys.stt} onChange={(e) => { setPersonalKeys({ ...personalKeys, stt: e.target.value, sttClear: false }); }} autoComplete="off" /></label>
          <label>模型<input value={personal.sttApi.model} onChange={(e) => setPersonal({ ...personal, sttApi: { ...personal.sttApi, model: e.target.value } })} placeholder="whisper-1" /></label>
          <label>识别语言<input value={personal.sttApi.language} onChange={(e) => setPersonal({ ...personal, sttApi: { ...personal.sttApi, language: e.target.value } })} placeholder="zh" /></label>
          <div className="form-actions">
            <button type="button" onClick={() => void playTestAudio()} disabled={ttsBusy}>{ttsBusy ? "正在合成试听…" : "试听 TTS"}</button>
            <button className="primary" type="submit" disabled={busyPersonal}>{busyPersonal ? "保存中…" : "保存个人设置"}</button>
          </div>
        </form>
        <div className="form grid2" style={{ marginTop: 10 }}>
          <label>试听文本<input value={testText} onChange={(e) => setTestText(e.target.value)} /></label>
          {testAudioUrl && <div className="full-span"><audio controls src={testAudioUrl} /></div>}
        </div>
        <div className="voice-stt-test">
          <div className="card-head">
            <h3>语音识别测试</h3>
            <span className="muted small">
              测试配置：{(personal.sttProvider === "auto" ? `自动（本地 ${personal.localAsrProvider}/${personal.localAsrModel || "默认"}）` : personal.sttProvider)}
              {personal.sttProvider === "personal-stt" ? ` / ${personal.sttApi.model || "默认"}` : personal.sttProvider === "http-stt" ? ` / ${admin.stt.model || "默认"}` : ` / ${personal.localAsrModel || "默认"}`}
            </span>
          </div>
          {(() => {
            const selectedModel = cfg.models.find((m) => m.id === personal.localAsrModel);
            const localActive = ["auto", "faster-whisper", "sensevoice"].includes(personal.sttProvider);
            return localActive && selectedModel && !selectedModel.downloaded ? (
              <div className="banner warn">本地模型 {selectedModel.name} 尚未下载，测试时会自动开始下载；请稍候在“本地语音模型”中查看进度后再试。</div>
            ) : null;
          })()}
          <div className="actions" style={{ marginTop: 8 }}>
            <button
              type="button"
              className={asrPhase === "recording" ? "danger" : ""}
              onClick={() => void toggleSttTest()}
              disabled={asrPhase === "uploading"}
            >
              {asrPhase === "recording" ? "停止并识别" : asrPhase === "uploading" ? "识别中…" : "开始录音识别测试"}
            </button>
            <label className="button-link" style={{ cursor: "pointer" }}>
              上传音频测试
              <input ref={asrFileRef} type="file" accept="audio/*" hidden onChange={(e) => { const f = e.target.files?.[0] || null; e.target.value = ""; void onSttFile(f); }} />
            </label>
            {asrPhase === "recording" && <span className="muted small">● 录音中 {asrElapsed}s（最多 10 秒，说完点击“停止并识别”）</span>}
            {asrPhase === "uploading" && <span className="muted small">正在识别，请稍候…（首次使用本地模型会自动准备运行环境）</span>}
          </div>
          {asrResult && <div className="banner ok">识别结果{asrMeta ? `（${asrMeta}）` : ""}：{asrResult}</div>}
          {asrErr && <div className="banner error">{asrErr}<button className="small-btn" type="button" onClick={() => setAsrErr("")}>关闭</button></div>}
          <p className="muted small" style={{ marginBottom: 0 }}>测试会直接使用上方当前选择的方案和模型（无需先保存），支持麦克风录音或上传音频文件；本地模型首次使用/未下载时会自动下载。</p>
        </div>
      </section>

      <section className="card">
        <h3>本地语音模型</h3>
        <p className="muted small">下载目录：<code>{cfg.global.models.dir}</code>。本地运行环境会在首次下载/使用本地模型时自动创建并安装依赖；下载不自动切换默认方案，需在上方选择或在通话中切换。</p>
        {cfg.runtime && (
          <p className="muted small" style={{ marginTop: 0 }}>
            本地运行环境：{cfg.runtime.depsReady ? "已就绪" : cfg.installJob?.status === "running" ? `正在安装（${cfg.installJob.message || cfg.installJob.step || "..."}）` : "未安装（首次使用本地模型时自动安装）"}
            {" · "}Python：<code>{cfg.runtime.python}</code>
          </p>
        )}
        {!cfg.isAdmin && <p className="muted small">模型安装与下载由超级管理员管理。</p>}
        <div className="voice-models-grid">
          {cfg.models.map((m) => (
            <div key={m.id} className="voice-model-card">
              <div className="card-head">
                <h3>{m.name} <span className="tag">{m.engine}</span></h3>
                {cfg.isAdmin && <div className="actions">
                  {!m.downloaded && m.job?.status !== "running" && <button className="small-btn" type="button" onClick={() => void downloadModel(m.id)}>下载</button>}
                  {m.downloaded && <button className="danger small-btn" type="button" onClick={() => void deleteModel(m.id)}>删除</button>}
                </div>}
              </div>
              <div className="muted small">{m.description}</div>
              <div className="muted small" style={{ marginTop: 4 }}>
                状态：{m.job?.status === "running" ? <>下载中（{m.job.message || m.job.step || "..."}）</> : m.downloaded ? `已下载 · ${fmtBytes(m.sizeBytes)}` : `未下载 · 约 ${m.approxMB} MB`}
                {m.job?.status === "error" && m.job.detail ? ` · ${String(m.job.detail).slice(0, 160)}` : ""}
              </div>
              <div className="muted small" style={{ marginTop: 2, wordBreak: "break-all" }}>{m.dir}</div>
            </div>
          ))}
        </div>
        {cfg.isAdmin && (
          <div style={{ marginTop: 12 }}>
            <div className="actions" style={{ marginBottom: 8 }}>
              <button type="button" onClick={() => void installDeps()} disabled={cfg.installJob?.status === "running"}>
                {cfg.installJob?.status === "running" ? `正在安装依赖（${cfg.installJob.step || "..."}）` : "安装本地语音依赖"}
              </button>
              <span className="muted small">
                {cfg.installJob?.status === "running" ? cfg.installJob.message || "安装中…" : cfg.installJob?.status === "done" ? "依赖已安装" : cfg.installJob?.status === "error" ? `安装失败：${String(cfg.installJob.detail || "").slice(0, 200)}` : "未安装或未检测"}
              </span>
            </div>
            <p className="muted small">依赖通过独立 Python 虚拟环境安装，按操作系统自动选择对应依赖与国内下载源（Windows / Linux / macOS 使用 PyPI 清华镜像；Android / Termux 使用清华 Termux 镜像安装原生依赖）。模型文件直接从国内 ModelScope（备用 hf-mirror）下载；首次下载/识别/合成本地模型时会自动安装，也可在此手动触发。CosyVoice 在 CPU 上可能慢于实时。</p>
          </div>
        )}
      </section>

      {isSuperadmin && cfg.isAdmin && (
        <section className="card">
          <h3>管理员：全局语音、模型与实时通话策略</h3>
          <form className="form grid2" onSubmit={saveAdmin}>
            <div className="full-span"><h4 style={{ margin: "2px 0 0" }}>全局 TTS（保留现有 Edge / OpenAI 兼容配置）</h4></div>
            <label>全局默认 TTS 方案
              <select value={ttsAdmin.defaultProvider} onChange={(e) => setTtsAdmin({ ...ttsAdmin, defaultProvider: e.target.value })}>
                <option value="edge-tts">Edge TTS</option>
                <option value="openai-tts">OpenAI 兼容 TTS</option>
              </select>
            </label>
            <label>Edge TTS 命令<input value={ttsAdmin.edgeTts.command} onChange={(e) => setTtsAdmin({ ...ttsAdmin, edgeTts: { ...ttsAdmin.edgeTts, command: e.target.value } })} /></label>
            <label>Edge TTS 代理<input value={ttsAdmin.edgeTts.proxy} onChange={(e) => setTtsAdmin({ ...ttsAdmin, edgeTts: { ...ttsAdmin.edgeTts, proxy: e.target.value } })} placeholder="http://127.0.0.1:7897" /></label>
            <label>Edge TTS 默认音色<input value={ttsAdmin.edgeTts.defaultVoice} onChange={(e) => setTtsAdmin({ ...ttsAdmin, edgeTts: { ...ttsAdmin.edgeTts, defaultVoice: e.target.value } })} /></label>
            <label className="check-row"><input type="checkbox" checked={!!ttsAdmin.openai.enabled} onChange={(e) => setTtsAdmin({ ...ttsAdmin, openai: { ...ttsAdmin.openai, enabled: e.target.checked } })} />启用全局 OpenAI 兼容 TTS</label>
            <label>全局 TTS Base URL<input value={ttsAdmin.openai.baseUrl} onChange={(e) => setTtsAdmin({ ...ttsAdmin, openai: { ...ttsAdmin.openai, baseUrl: e.target.value } })} placeholder="https://api.example.com/v1" /></label>
            <label>全局 TTS 模型<input value={ttsAdmin.openai.model} onChange={(e) => setTtsAdmin({ ...ttsAdmin, openai: { ...ttsAdmin.openai, model: e.target.value } })} /></label>
            <label>全局 TTS 音色<input value={ttsAdmin.openai.voice} onChange={(e) => setTtsAdmin({ ...ttsAdmin, openai: { ...ttsAdmin.openai, voice: e.target.value } })} /></label>
            <label>全局 TTS API Key（{ttsAdmin.openai.apiKeySet ? "已设置" : "未设置"}）<input type="password" value={adminKeys.tts} onChange={(e) => setAdminKeys({ ...adminKeys, tts: e.target.value })} autoComplete="off" /></label>

            <div className="full-span"><h4 style={{ margin: "2px 0 0" }}>全局 STT API（OpenAI 兼容 <code>POST /audio/transcriptions</code>）</h4></div>
            <label className="check-row"><input type="checkbox" checked={!!admin.stt.enabled} onChange={(e) => setAdmin({ ...admin, stt: { ...admin.stt, enabled: e.target.checked } })} />启用全局自定义 STT API</label>
            <label>全局 STT Base URL<input value={admin.stt.baseUrl} onChange={(e) => setAdmin({ ...admin, stt: { ...admin.stt, baseUrl: e.target.value } })} placeholder="https://api.example.com/v1" /></label>
            <label>全局 STT API Key（{admin.stt.apiKeySet ? "已设置" : "未设置"}）<input type="password" value={adminKeys.stt} onChange={(e) => setAdminKeys({ ...adminKeys, stt: e.target.value })} autoComplete="off" /></label>
            <label>全局 STT 模型<input value={admin.stt.model} onChange={(e) => setAdmin({ ...admin, stt: { ...admin.stt, model: e.target.value } })} placeholder="whisper-1" /></label>
            <label>全局 STT 语言<input value={admin.stt.language} onChange={(e) => setAdmin({ ...admin, stt: { ...admin.stt, language: e.target.value } })} placeholder="zh" /></label>

            <div className="full-span"><h4 style={{ margin: "2px 0 0" }}>实时通话策略与本地模型运行环境</h4></div>
            <label>单次通话最长（分钟）<input type="number" min={1} max={480} value={admin.realtime.maxCallMinutes} onChange={(e) => setAdmin({ ...admin, realtime: { ...admin.realtime, maxCallMinutes: Number(e.target.value) } })} /></label>
            <label>静音自动挂断（分钟，0=关闭）<input type="number" min={0} step={0.5} value={admin.realtime.idleMinutes} onChange={(e) => setAdmin({ ...admin, realtime: { ...admin.realtime, idleMinutes: Number(e.target.value) } })} /></label>
            <label>录制策略
              <select value={admin.realtime.recordingPolicy} onChange={(e) => setAdmin({ ...admin, realtime: { ...admin.realtime, recordingPolicy: e.target.value } })}>
                <option value="user">允许用户按个人设置保存</option>
                <option value="forced-off">强制关闭录制</option>
              </select>
            </label>
            <label className="check-row"><input type="checkbox" checked={!!admin.realtime.allowUserCustomApis} onChange={(e) => setAdmin({ ...admin, realtime: { ...admin.realtime, allowUserCustomApis: e.target.checked } })} />允许普通用户自配 TTS/STT API</label>
            <label>本地模型目录<input value={admin.models.dir} onChange={(e) => setAdmin({ ...admin, models: { ...admin.models, dir: e.target.value } })} /></label>
            <label>模型下载代理<input value={admin.models.proxy} onChange={(e) => setAdmin({ ...admin, models: { ...admin.models, proxy: e.target.value } })} placeholder="http://127.0.0.1:7897" /></label>
            <label>Python 可执行文件（可选）<input value={admin.models.pythonPath} onChange={(e) => setAdmin({ ...admin, models: { ...admin.models, pythonPath: e.target.value } })} placeholder="留空自动查找" /></label>
            <label>CosyVoice 代码目录（可选）<input value={admin.models.cosyvoiceRepoDir || ""} onChange={(e) => setAdmin({ ...admin, models: { ...admin.models, cosyvoiceRepoDir: e.target.value } })} placeholder="FunAudioLLM/CosyVoice 仓库目录" /></label>
            <div className="form-actions">
              <button className="primary" type="submit" disabled={busyAdmin}>{busyAdmin ? "保存中…" : "保存管理员设置"}</button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}
