import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "./api";
import RichText from "./RichText";

type CallInfo = {
  id: string;
  scope: "chat" | "group";
  targetId: string;
  agentId: string;
  status: "active" | "ended";
  voiceProvider: string;
  voiceId: string;
  cameraEnabled?: boolean;
  recordingEnabled?: boolean;
  recordingAllowed?: boolean;
  recordingPolicy?: string;
  startedAt: string;
  endedAt?: string | null;
  endReason?: string;
  maxCallMinutes?: number;
  idleMinutes?: number;
  isOwner?: boolean;
  canJoin?: boolean;
  userName?: string;
  participants?: CallParticipant[];
};

type CallParticipant = {
  userId: string;
  userName: string;
  role?: string;
  status: string;
  cameraEnabled?: boolean;
};

type CallReply = {
  id: string;
  agentId?: string;
  agentName?: string;
  text: string;
  status: string;
  error?: string;
};

type Turn = {
  id: string;
  seq: number;
  userId?: string;
  userName?: string;
  userText: string;
  assistantText: string;
  replies?: CallReply[];
  status: string;
  error?: string;
};

type Recording = { id: string; mime: string; size: number; createdAt: string; downloadUrl: string };
type PlaybackItem = {
  turnId: string;
  buffer: AudioBuffer | null;
  ready: Promise<AudioBuffer | null>;
  agentId?: string;
  agentName?: string;
  replyId?: string;
};
type SpeakingAgent = { agentId?: string; agentName?: string; replyId?: string; turnId?: string };

export type RealtimeCallProps = {
  scope: "chat" | "group";
  targetId: string;
  agentId?: string;
  agentName?: string;
  currentUserId?: string;
  initialCallId?: string;
  onClose: () => void;
  onEnded?: () => void;
};

function errMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

function pickAudioMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || "";
}

function pickVideoMime(hasVideo: boolean): { mime: string; ext: string } {
  if (typeof MediaRecorder === "undefined") return { mime: "", ext: "webm" };
  if (hasVideo) {
    const candidates: Array<[string, string]> = [
      ["video/webm;codecs=vp8,opus", "webm"],
      ["video/webm;codecs=vp9,opus", "webm"],
      ["video/webm", "webm"],
      ["video/mp4", "mp4"],
    ];
    for (const [mime, ext] of candidates) if (MediaRecorder.isTypeSupported(mime)) return { mime, ext };
    return { mime: "", ext: "webm" };
  }
  const candidates: Array<[string, string]> = [
    ["audio/webm;codecs=opus", "webm"],
    ["audio/webm", "webm"],
    ["audio/mp4", "m4a"],
  ];
  for (const [mime, ext] of candidates) if (MediaRecorder.isTypeSupported(mime)) return { mime, ext };
  return { mime: "", ext: "webm" };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { const s = String(reader.result || ""); resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s); };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const bin = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function resampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (!fromRate || fromRate === 16000) return input;
  const ratio = fromRate / 16000;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const s0 = input[i0] || 0;
    const s1 = input[Math.min(input.length - 1, i0 + 1)] || 0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

function encodeWavPcm16(samples: Float32Array, sampleRate = 16000): Blob {
  const data = new ArrayBuffer(samples.length * 2);
  const view = new DataView(data);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, Math.round(s * 32767), true);
  }
  const header = new ArrayBuffer(44);
  const hv = new DataView(header);
  const writeStr = (offset: number, str: string) => { for (let i = 0; i < str.length; i++) hv.setUint8(offset + i, str.charCodeAt(i)); };
  writeStr(0, "RIFF");
  hv.setUint32(4, 36 + data.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  hv.setUint32(16, 16, true);
  hv.setUint16(20, 1, true);
  hv.setUint16(22, 1, true);
  hv.setUint32(24, sampleRate, true);
  hv.setUint32(28, sampleRate * 2, true);
  hv.setUint16(32, 2, true);
  hv.setUint16(34, 16, true);
  writeStr(36, "data");
  hv.setUint32(40, data.byteLength, true);
  return new Blob([header, data], { type: "audio/wav" });
}

function stageLabel(stage: string, listening: boolean): string {
  if (listening) return "正在聆听…";
  switch (stage) {
    case "recognizing": return "正在识别语音…";
    case "vision": return "正在看画面…";
    case "thinking": return "Agent 思考中…";
    case "speaking": return "Agent 回复中…";
    case "idle": return "等待说话";
    default: return "准备中…";
  }
}

function isSecureOrigin(): boolean {
  const host = window.location.hostname;
  return !!window.isSecureContext || window.location.protocol === "https:" || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function isMobileClient(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  return (navigator.maxTouchPoints || 0) > 1 && /Macintosh/i.test(ua);
}
const MOBILE_CLIENT = isMobileClient();

function currentHttpsUrl(): string {
  const port = window.location.port ? `:${window.location.port}` : "";
  return `https://${window.location.hostname}${port}${window.location.pathname}${window.location.search}`;
}

export default function RealtimeCall({ scope, targetId, agentId, agentName, currentUserId, initialCallId, onClose, onEnded }: RealtimeCallProps) {
  const [call, setCall] = useState<CallInfo | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [participants, setParticipants] = useState<CallParticipant[]>([]);
  const peers = useRef(new Set<string>());
  const clocks = useRef(new Map<string, { next: number; offset: number }>());
  const videoTimers = useRef(new Map<string, number>());
  const [peerFrames, setPeerFrames] = useState<Record<string, { userName: string; dataUrl: string; at: number }>>({});
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [error, setError] = useState("");
  const [httpsHint, setHttpsHint] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [stage, setStage] = useState("preparing");
  const [listening, setListening] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [transport, setTransport] = useState<"connecting" | "websocket" | "http">("connecting");
  const [wakeState, setWakeState] = useState<"idle" | "active" | "unsupported" | "failed">("idle");
  const [ending, setEnding] = useState(false);
  const [ended, setEnded] = useState(false);
  const [endingReason, setEndingReason] = useState("");
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraAvailable, setCameraAvailable] = useState(true);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const facingModeRef = useRef<"user" | "environment">("user");
  const [speakMuted, setSpeakMuted] = useState(false);
  const [recordingActive, setRecordingActive] = useState(false);
  const [recordingStopped, setRecordingStopped] = useState(false);
  const [voices, setVoices] = useState<Array<{ id: string; label: string; provider: string }>>([]);
  const [defaultVoice, setDefaultVoice] = useState<{ provider: string; voice: string } | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [initialized, setInitialized] = useState(false);
  const [speakingAgent, setSpeakingAgent] = useState<SpeakingAgent | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const callRef = useRef<CallInfo | null>(null);
  const endedRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const initRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const wsOpenRef = useRef(false);
  const wsPingTimerRef = useRef<number | null>(null);
  const wsReconnectTimerRef = useRef<number | null>(null);
  const connectWsRef = useRef<(callId: string) => Promise<boolean>>(async () => false);
  const wakeLockRef = useRef<any>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const noiseFloorRef = useRef(0);
  const echoFactorRef = useRef(0);
  const echoCalibFramesRef = useRef(0);
  const echoCalibratedRef = useRef(false);
  const wasReplyingRef = useRef(false);
  const outHistoryRef = useRef<number[]>([]);
  const lastOutputAtRef = useRef(0);
  const bargeProbeRef = useRef<{ startedAt: number; baseRms: number; baseOut: number; dropFrames: number; voiceFrames: number } | null>(null);
  const utteranceFloorRef = useRef(0.0015);
  const voiceSensitivityRef = useRef(50);
  const utteranceSeqRef = useRef(0);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const recordingDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  const vadTimerRef = useRef<number | null>(null);
  const speechFramesRef = useRef(0);
  const lastSpeechRef = useRef(0);
  const utteranceRecRef = useRef<MediaRecorder | null>(null);
  const utteranceChunksRef = useRef<Blob[]>([]);
  const utteranceMimeRef = useRef("");
  const utteranceActiveRef = useRef(false);
  const utteranceStartRef = useRef(0);
  const bargeSentRef = useRef(false);
  // Turns whose playback is only ducked until ASR confirms the barge-in was real speech.
  const pendingBargeRef = useRef<{ turnIds: Set<string>; timer: number } | null>(null);
  const utteranceVoicedRef = useRef(0);
  const utteranceRmsSumRef = useRef(0);
  const utteranceRmsFramesRef = useRef(0);
  const lastUtteranceRmsRef = useRef(0);
  const captureNodeRef = useRef<ScriptProcessorNode | null>(null);
  const captureSinkRef = useRef<GainNode | null>(null);
  const captureSampleRateRef = useRef(48000);
  const preRollChunksRef = useRef<Float32Array[]>([]);
  const preRollSamplesRef = useRef(0);
  const utteranceSamplesRef = useRef<Float32Array[]>([]);
  const stageRef = useRef("preparing");
  const listeningRef = useRef(false);
  const activeTurnRef = useRef("");
  const ignoredTurnsRef = useRef<Set<string>>(new Set());
  const speakMutedRef = useRef(false);
  const cameraOnRef = useRef(false);
  const mutedRef = useRef(false);
  const playbackQueueRef = useRef<PlaybackItem[]>([]);
  const playbackRunningRef = useRef(false);
  const playingSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const playingTurnRef = useRef("");
  const playbackEpochRef = useRef(0);
  const audioPlayingRef = useRef(false);
  const turnEndedRef = useRef<Set<string>>(new Set());
  const cuedSegmentsRef = useRef<Set<string>>(new Set());
  const lastPlayedSegmentRef = useRef<{ turnId: string; seg: string } | null>(null);
  const recRef = useRef<MediaRecorder | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recMetaRef = useRef<{ mime: string; ext: string }>({ mime: "video/webm", ext: "webm" });
  const recStoppedRef = useRef(false);
  const recEnabledRef = useRef(false);
  const lastLevelUiRef = useRef(0);
  const frameWarnedRef = useRef(false);

  const releaseWakeLock = useCallback(() => {
    const wl = wakeLockRef.current;
    wakeLockRef.current = null;
    try { if (wl && !wl.released) void wl.release(); } catch { /* ignore */ }
  }, []);

  /** Keep the phone screen awake during a call (HTTPS + Screen Wake Lock API). */
  const acquireWakeLock = useCallback(async (): Promise<boolean> => {
    if (endedRef.current) return false;
    const wlApi = (navigator as any).wakeLock;
    if (!wlApi?.request) { setWakeState("unsupported"); return false; }
    try {
      const current = wakeLockRef.current;
      if (current && !current.released) { setWakeState("active"); return true; }
      const wl = await wlApi.request("screen");
      if (endedRef.current) { try { await wl.release(); } catch { /* ignore */ } return false; }
      wakeLockRef.current = wl;
      setWakeState("active");
      try {
        wl.addEventListener("release", () => {
          if (wakeLockRef.current === wl) {
            wakeLockRef.current = null;
            setWakeState((s) => s === "active" ? "idle" : s);
          }
        });
      } catch { /* ignore */ }
      return true;
    } catch {
      setWakeState("failed");
      return false;
    }
  }, []);

  const setStageBoth = useCallback((next: string) => {
    stageRef.current = next;
    setStage(next);
  }, []);

  const addWarning = useCallback((text: string) => {
    setWarnings((cur) => cur[cur.length - 1] === text ? cur : [...cur.slice(-4), text]);
  }, []);

  const updateTurn = useCallback((turnId: string, patch: Partial<Turn>) => {
    setTurns((cur) => {
      const idx = cur.findIndex((t) => t.id === turnId);
      if (idx < 0) return [...cur, { id: turnId, seq: cur.length + 1, userText: "", assistantText: "", status: "streaming", ...patch }];
      const next = cur.slice();
      next[idx] = { ...next[idx], ...patch };
      return next;
    });
  }, []);

  const updateTurnReply = useCallback((turnId: string, replyId: string, patch: Partial<CallReply>, meta?: { agentId?: string; agentName?: string }) => {
    setTurns((cur) => {
      const idx = cur.findIndex((t) => t.id === turnId);
      if (idx < 0) return cur;
      const next = cur.slice();
      const turn = next[idx];
      const replies = turn.replies ? turn.replies.slice() : [];
      const ridx = replies.findIndex((r) => r.id === replyId);
      if (ridx < 0) {
        replies.push({ id: replyId, agentId: meta?.agentId, agentName: meta?.agentName, text: "", status: "streaming", ...patch });
      } else {
        replies[ridx] = {
          ...replies[ridx], ...patch,
          ...(meta?.agentId ? { agentId: meta.agentId } : {}),
          ...(meta?.agentName ? { agentName: meta.agentName } : {}),
        };
      }
      next[idx] = { ...turn, replies };
      return next;
    });
  }, []);

  const playbackTimer = useRef<number | null>(null);
  const reportPlayback = useCallback(() => {
    const cid = callRef.current?.id;
    if (!cid || endedRef.current) return;
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "playback" })); return; } catch { /* HTTP fallback */ }
    }
    void api(`/api/v1/realtime/calls/${cid}/playback`, { method: "POST" }).catch(() => {});
  }, []);

  const finishPlaybackActivity = useCallback(() => {
    if (playbackTimer.current === null) return;
    window.clearInterval(playbackTimer.current);
    playbackTimer.current = null;
    reportPlayback();
  }, [reportPlayback]);

  const stopPlayback = useCallback(() => {
    finishPlaybackActivity();
    playbackQueueRef.current = [];
    bargeProbeRef.current = null;
    playbackEpochRef.current++;
    audioPlayingRef.current = false;
    playingTurnRef.current = "";
    lastPlayedSegmentRef.current = null;
    setSpeakingAgent(null);
    const src = playingSourceRef.current;
    playingSourceRef.current = null;
    if (src) {
      try { src.stop(); } catch { /* ignore */ }
      try { src.disconnect(); } catch { /* ignore */ }
    }
    setStageBoth(stageRef.current === "speaking" ? "idle" : stageRef.current);
  }, [finishPlaybackActivity, setStageBoth]);

  const cancelTurnAudio = useCallback((turnId: string) => {
    playbackQueueRef.current = playbackQueueRef.current.filter((item) => item.turnId !== turnId);
    if (lastPlayedSegmentRef.current?.turnId === turnId) lastPlayedSegmentRef.current = null;
    if (playingTurnRef.current === turnId) {
      const src = playingSourceRef.current;
      playingSourceRef.current = null;
      playingTurnRef.current = "";
      setSpeakingAgent(null);
      if (src) {
        try { src.stop(); } catch { /* ignore */ }
        try { src.disconnect(); } catch { /* ignore */ }
      }
    }
  }, []);

  const setOutputGainLevel = useCallback((level: number, immediate = false) => {
    const gain = outputGainRef.current;
    const ctx = audioCtxRef.current;
    if (!gain || !ctx) return;
    try {
      const t = ctx.currentTime;
      gain.gain.cancelScheduledValues(t);
      if (immediate) gain.gain.setValueAtTime(level, t);
      else gain.gain.setTargetAtTime(level, t, 0.04);
    } catch {
      gain.gain.value = level;
    }
  }, []);

  const setOutputDuck = useCallback((duck: boolean) => {
    setOutputGainLevel(duck ? 0.15 : 1);
  }, [setOutputGainLevel]);

  const playReplyEndCue = useCallback((): Promise<void> => {
    const ctx = audioCtxRef.current;
    if (!ctx) return Promise.resolve();
    try {
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const now = ctx.currentTime;
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      master.gain.exponentialRampToValueAtTime(0.2, now + 0.012);
      master.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
      master.connect(ctx.destination);
      const playTone = (freq: number, start: number, dur: number) => {
        const osc = ctx.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, start);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, start);
        g.gain.exponentialRampToValueAtTime(0.9, start + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(g);
        g.connect(master);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      // Two-note descending chime ("dong-da"), clearly different from the single high recognition "ding".
      playTone(659.25, now, 0.11);
      playTone(440, now + 0.12, 0.19);
      return new Promise<void>((resolve) => {
        window.setTimeout(() => {
          try { master.disconnect(); } catch { /* ignore */ }
          resolve();
        }, 350);
      });
    } catch {
      return Promise.resolve();
    }
  }, []);

  const playReplyEndCueFor = useCallback((turnId: string, seg: string): Promise<void> => {
    if (!turnId) return Promise.resolve();
    const key = `${turnId}:${seg}`;
    if (cuedSegmentsRef.current.has(key)) return Promise.resolve();
    cuedSegmentsRef.current.add(key);
    if (speakMutedRef.current || endedRef.current || pendingBargeRef.current) return Promise.resolve();
    return playReplyEndCue();
  }, [playReplyEndCue]);

  const drainPlayback = useCallback(async () => {
    if (playbackRunningRef.current) return;
    playbackRunningRef.current = true;
    try {
      while (playbackQueueRef.current.length) {
        const item = playbackQueueRef.current.shift()!;
        if (speakMutedRef.current || ignoredTurnsRef.current.has(item.turnId)) continue;
        const ctx = audioCtxRef.current;
        if (!ctx) continue;
        const epoch = playbackEpochRef.current;
        if (ctx.state === "suspended") await ctx.resume().catch(() => {});
        let buffer: AudioBuffer | null = item.buffer;
        if (!buffer) {
          try { buffer = await item.ready; } catch { buffer = null; }
        }
        if (!buffer) continue;
        if (epoch !== playbackEpochRef.current || speakMutedRef.current || ignoredTurnsRef.current.has(item.turnId)) continue;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(outputGainRef.current || ctx.destination);
        if (recordingDestRef.current) {
          try { src.connect(recordingDestRef.current); } catch { /* ignore */ }
        }
        if (pendingBargeRef.current) setOutputGainLevel(0.12);
        else setOutputDuck(false);
        playingSourceRef.current = src;
        playingTurnRef.current = item.turnId;
        audioPlayingRef.current = true;
        setSpeakingAgent({
          agentId: item.agentId,
          agentName: item.agentName,
          replyId: item.replyId,
          turnId: item.turnId,
        });
        setStageBoth("speaking");
        const seg = item.replyId || "";
        const prevSegment = lastPlayedSegmentRef.current;
        if (prevSegment && (prevSegment.turnId !== item.turnId || prevSegment.seg !== seg)) {
          await playReplyEndCueFor(prevSegment.turnId, prevSegment.seg);
          if (epoch !== playbackEpochRef.current) continue;
        }
        lastPlayedSegmentRef.current = { turnId: item.turnId, seg };
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => { if (settled) return; settled = true; clearTimeout(fallback); resolve(); };
          const fallback = window.setTimeout(done, Math.max(1500, (buffer?.duration || 1) * 1000 + 800));
          src.onended = done;
          try { src.start(); } catch { done(); return; }
          if (playbackTimer.current === null) {
            // Shorter than the minimum nonzero idle limit (30s). A lost client
            // stops refreshing activity without leaving the call busy forever.
            reportPlayback();
            playbackTimer.current = window.setInterval(() => {
              if (playingSourceRef.current && audioCtxRef.current?.state === "running") reportPlayback();
            }, 10000);
          }
        });
        try { src.disconnect(); } catch { /* ignore */ }
        if (playingSourceRef.current === src) playingSourceRef.current = null;
        if (playingTurnRef.current === item.turnId) playingTurnRef.current = "";
        if (epoch === playbackEpochRef.current && playbackQueueRef.current.length === 0) audioPlayingRef.current = false;
        if (epoch === playbackEpochRef.current) {
          const next = playbackQueueRef.current[0];
          const nextSeg = next ? (next.replyId || "") : "";
          if (next) {
            if (next.turnId !== item.turnId || nextSeg !== seg) {
              await playReplyEndCueFor(item.turnId, seg);
              lastPlayedSegmentRef.current = null;
            }
          } else if (turnEndedRef.current.has(item.turnId)) {
            await playReplyEndCueFor(item.turnId, seg);
            lastPlayedSegmentRef.current = null;
          }
        }
      }
    } finally {
      playbackRunningRef.current = false;
      finishPlaybackActivity();
      if (!playbackQueueRef.current.length) {
        audioPlayingRef.current = false;
        setSpeakingAgent(null);
        if (!endedRef.current && !activeTurnRef.current && stageRef.current === "speaking") setStageBoth("idle");
      }
    }
  }, [finishPlaybackActivity, playReplyEndCueFor, reportPlayback, setOutputDuck, setStageBoth]);

  const enqueueAudio = useCallback((turnId: string, _mime: string, base64: string, meta?: { agentId?: string; agentName?: string; replyId?: string }) => {
    if (!base64 || speakMutedRef.current || ignoredTurnsRef.current.has(turnId)) return;
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    // Decode immediately in parallel with the currently playing chunk so the next chunk is ready
    // before playback reaches it (no decode gaps between sentences).
    const item: PlaybackItem = {
      turnId, buffer: null, ready: Promise.resolve(null),
      agentId: meta?.agentId, agentName: meta?.agentName, replyId: meta?.replyId,
    };
    item.ready = (async (): Promise<AudioBuffer | null> => {
      try {
        const buffer = await ctx.decodeAudioData(base64ToArrayBuffer(base64));
        item.buffer = buffer;
        return buffer;
      } catch {
        return null;
      }
    })();
    playbackQueueRef.current.push(item);
    void drainPlayback();
  }, [drainPlayback]);

  const stopRecSegment = useCallback(async (upload: boolean): Promise<void> => {
    const rec = recRef.current;
    if (!rec || rec.state === "inactive") return;
    await new Promise<void>((resolve) => {
      const originalStop = rec.onstop;
      rec.onstop = async (ev) => {
        try {
          const blob = new Blob(recChunksRef.current, { type: recMetaRef.current.mime || "video/webm" });
          recChunksRef.current = [];
          recRef.current = null;
          setRecordingActive(false);
          if (upload && blob.size) {
            const cid = callRef.current?.id;
            if (cid) {
              try {
                const res = await fetch(`/api/v1/realtime/calls/${cid}/recordings`, {
                  method: "POST",
                  credentials: "same-origin",
                  headers: {
                    "content-type": recMetaRef.current.mime.split(";")[0] || "application/octet-stream",
                    "x-recording-mime": recMetaRef.current.mime,
                    "x-recording-ext": recMetaRef.current.ext,
                  },
                  body: blob,
                });
                if (res.ok) {
                  const data = await res.json().catch(() => null);
                  if (data?.recording) setRecordings((cur) => [...cur, data.recording]);
                }
              } catch { /* recording upload failure should not crash call */ }
            }
          }
        } finally {
          void originalStop;
          void ev;
          resolve();
        }
      };
      try { rec.stop(); } catch { resolve(); }
    });
  }, []);

  const startRecSegment = useCallback(() => {
    if (!callRef.current?.recordingEnabled || recStoppedRef.current) return;
    if (typeof MediaRecorder === "undefined") return;
    const audioTracks = micStreamRef.current?.getAudioTracks() || [];
    const videoTrack = cameraOnRef.current && videoTrackRef.current && videoTrackRef.current.readyState === "live" ? videoTrackRef.current : null;
    const tracks: MediaStreamTrack[] = [...audioTracks, ...(videoTrack ? [videoTrack] : [])].filter((t) => t.readyState === "live");
    if (!tracks.length) return;
    const stream = new MediaStream(tracks);
    const meta = pickVideoMime(!!videoTrack);
    let rec: MediaRecorder;
    try {
      rec = meta.mime ? new MediaRecorder(stream, { mimeType: meta.mime }) : new MediaRecorder(stream);
    } catch {
      return;
    }
    const actualMime = rec.mimeType || meta.mime || (videoTrack ? "video/webm" : "audio/webm");
    const actualExt = meta.ext || (actualMime.includes("mp4") ? "mp4" : "webm");
    recMetaRef.current = { mime: actualMime, ext: actualExt };
    recChunksRef.current = [];
    rec.ondataavailable = (ev) => { if (ev.data.size) recChunksRef.current.push(ev.data); };
    recRef.current = rec;
    rec.start();
    setRecordingActive(true);
  }, []);

  const uploadRecordingNow = useCallback(async (blob: Blob, meta: { mime: string; ext: string }) => {
    const cid = callRef.current?.id;
    if (!cid || !blob.size) return;
    try {
      const res = await fetch(`/api/v1/realtime/calls/${cid}/recordings`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": meta.mime.split(";")[0] || "application/octet-stream",
          "x-recording-mime": meta.mime,
          "x-recording-ext": meta.ext,
        },
        body: blob,
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.recording) setRecordings((cur) => [...cur, data.recording]);
      }
    } catch { /* ignore */ }
  }, []);

  const captureFrame = useCallback((): { base64: string; blob: Blob } | null => {
    const video = videoRef.current;
    if (!cameraOnRef.current || !video || !video.videoWidth || !video.videoHeight) return null;
    const scale = Math.min(1, 640 / video.videoWidth);
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
    const base64 = dataUrl.split(",")[1] || "";
    if (!base64) return null;
    const ab = base64ToArrayBuffer(base64);
    const blob = new Blob([ab], { type: "image/jpeg" });
    return { base64, blob };
  }, []);

  const interruptCurrent = useCallback(async () => {
    const activeId = activeTurnRef.current;
    if (activeId) ignoredTurnsRef.current.add(activeId);
    stopPlayback();
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "interrupt" })); return; } catch { /* fall through */ }
    }
    const cid = callRef.current?.id;
    if (cid) {
      try { await api(`/api/v1/realtime/calls/${cid}/interrupt`, { method: "POST" }); } catch { /* ignore */ }
    }
  }, [stopPlayback]);

  const sendUtterance = useCallback(async (blob: Blob, seq = 0) => {
    const c = callRef.current;
    if (!c || endedRef.current) return;
    setError("");
    const frame = captureFrame();
    const mime = blob.type || utteranceMimeRef.current || "audio/webm";
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        if (frame && cameraOnRef.current) ws.send(JSON.stringify({ type: "frame", mime: "image/jpeg", data: frame.base64 }));
        ws.send(JSON.stringify({ type: "utterance", audio: await blobToBase64(blob), mime, seq, liveAudio: c.scope === "group" }));
        return;
      } catch { /* fall back to HTTP */ }
    }
    try {
      if (frame && cameraOnRef.current) {
        await fetch(`/api/v1/realtime/calls/${c.id}/frame`, {
          method: "POST", credentials: "same-origin",
          headers: { "content-type": "image/jpeg", "x-frame-mime": "image/jpeg" },
          body: frame.blob,
        });
      }
      const res = await fetch(`/api/v1/realtime/calls/${c.id}/utterance${seq > 0 ? `?seq=${seq}` : ""}`, {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": mime, "x-audio-mime": mime },
        body: blob,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      await readNdjson(res, dispatchEvent);
    } catch (e) {
      setError(errMessage(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureFrame]);

  const releasePendingBarge = useCallback(() => {
    const pending = pendingBargeRef.current;
    if (!pending) return;
    pendingBargeRef.current = null;
    window.clearTimeout(pending.timer);
    setOutputGainLevel(1);
  }, [setOutputGainLevel]);

  const finishUtterance = useCallback(() => {
    if (!utteranceActiveRef.current) return;
    utteranceActiveRef.current = false;
    const chunks = utteranceSamplesRef.current;
    utteranceSamplesRef.current = [];
    listeningRef.current = false;
    setListening(false);
    const duration = Date.now() - utteranceStartRef.current;
    let total = 0;
    for (const c of chunks) total += c.length;
    const avgRms = utteranceRmsFramesRef.current ? utteranceRmsSumRef.current / utteranceRmsFramesRef.current : 0;
    lastUtteranceRmsRef.current = avgRms;
    const sensitivity = voiceSensitivityRef.current;
    const minVoiced = sensitivity >= 75 ? 3 : (sensitivity <= 25 ? 6 : 4);
    if (duration < 150 || total <= 0 || utteranceVoicedRef.current < minVoiced) {
      // Too little voiced speech: a noise burst. Don't send it, resume playback and learn the noise level.
      if (utteranceVoicedRef.current < minVoiced && avgRms > 0) {
        noiseFloorRef.current = Math.max(noiseFloorRef.current, Math.min(0.03, avgRms * 0.5));
      }
      releasePendingBarge();
      return;
    }
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    const wavSamples = resampleTo16k(merged, captureSampleRateRef.current || 48000);
    const blob = encodeWavPcm16(wavSamples, 16000);
    const seq = ++utteranceSeqRef.current;
    void sendUtterance(blob, seq);
  }, [releasePendingBarge, sendUtterance]);

  const sendBarge = useCallback(async () => {
    const cid = callRef.current?.id;
    if (!cid) return;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "barge" })); return; } catch { /* fall through */ }
    }
    try { await api(`/api/v1/realtime/calls/${cid}/barge`, { method: "POST" }); } catch { /* ignore */ }
  }, []);

  const startUtterance = useCallback(() => {
    if (endedRef.current || mutedRef.current || utteranceActiveRef.current) return;
    if (!micStreamRef.current || !analyserRef.current) return;
    const mic = micStreamRef.current;
    if (!mic.getAudioTracks().some((t) => t.readyState === "live")) return;
    utteranceActiveRef.current = true;
    utteranceFloorRef.current = Math.max(0.0015, Math.min(0.02, noiseFloorRef.current));
    bargeSentRef.current = false;
    utteranceStartRef.current = Date.now();
    lastSpeechRef.current = Date.now();
    utteranceVoicedRef.current = speechFramesRef.current;
    utteranceRmsSumRef.current = 0;
    utteranceRmsFramesRef.current = 0;
    utteranceSamplesRef.current = preRollChunksRef.current.slice();
    listeningRef.current = true;
    setListening(true);
    const oldAudioActive = audioPlayingRef.current || playbackQueueRef.current.length > 0 || stageRef.current === "speaking";
    if (oldAudioActive) {
      // Duck (not stop) the assistant right away so the user feels the barge-in, but only cut playback
      // once ASR confirms real speech (new turn starts). Noise is rejected and playback resumes at full volume.
      const oldIds = new Set<string>();
      if (activeTurnRef.current) oldIds.add(activeTurnRef.current);
      if (playingTurnRef.current) oldIds.add(playingTurnRef.current);
      for (const item of playbackQueueRef.current) oldIds.add(item.turnId);
      const prev = pendingBargeRef.current;
      if (prev) { window.clearTimeout(prev.timer); for (const id of prev.turnIds) oldIds.add(id); }
      pendingBargeRef.current = {
        turnIds: oldIds,
        timer: window.setTimeout(() => {
          if (pendingBargeRef.current && !utteranceActiveRef.current) { pendingBargeRef.current = null; setOutputGainLevel(1); }
        }, 12000),
      };
      setOutputGainLevel(0.12);
    }
  }, [setOutputGainLevel]);

  /** ASR confirmed the user really spoke: drop the audio that was only ducked while waiting. */
  const confirmPendingBarge = useCallback((newTurnId: string) => {
    const pending = pendingBargeRef.current;
    if (!pending) return;
    pendingBargeRef.current = null;
    window.clearTimeout(pending.timer);
    for (const id of pending.turnIds) {
      if (id === newTurnId) continue;
      ignoredTurnsRef.current.add(id);
      cancelTurnAudio(id);
    }
    setOutputGainLevel(1);
  }, [cancelTurnAudio, setOutputGainLevel]);

  /** Short "ding" cue when human voice is recognized and the agent starts working. */
  const playWorkCue = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    try {
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const now = ctx.currentTime;
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      master.gain.exponentialRampToValueAtTime(0.16, now + 0.008);
      master.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
      master.connect(ctx.destination);
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(1046.5, now);
      osc.connect(master);
      osc.start(now);
      osc.stop(now + 0.14);
      osc.onended = () => {
        try { osc.disconnect(); } catch { /* ignore */ }
        try { master.disconnect(); } catch { /* ignore */ }
      };
    } catch { /* audio cue is best-effort */ }
  }, []);

  const dispatchEvent = useCallback((ev: any) => {
    if (!ev || typeof ev !== "object") return;
    const type = String(ev.type || "");
    const roster: CallParticipant[] | undefined = ev.participants || ev.call?.participants;
    if (Array.isArray(roster)) {
      peers.current = new Set(roster.filter(p => p.status === "active" && p.userId !== currentUserId).map(p => p.userId));
      const cameras = new Set(roster.filter(p => p.status === "active" && p.cameraEnabled).map(p => p.userId));
      for (const [uid, timer] of videoTimers.current) if (!cameras.has(uid)) {
        window.clearTimeout(timer);
        videoTimers.current.delete(uid);
      }
      setPeerFrames(cur => Object.fromEntries(Object.entries(cur).filter(([uid]) => cameras.has(uid))));
      for (const uid of clocks.current.keys()) if (!peers.current.has(uid)) clocks.current.delete(uid);
    }
    if (type === "conference_audio") {
      const ctx = audioCtxRef.current;
      const uid = String(ev.userId);
      if (!ctx || endedRef.current || !peers.current.has(uid) || !ev.data) return;
      const pcm = new Int16Array(base64ToArrayBuffer(ev.data));
      const buffer = ctx.createBuffer(1, pcm.length, 16000);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
      // Independent playout clocks mix overlapping speakers. Bound the queue after a network stall.
      const now = ctx.currentTime;
      const next = clocks.current.get(uid)?.next || 0;
      if (next > now + 0.32) return;
      const start = next > now ? next : now + 0.09;
      clocks.current.set(uid, { next: start + buffer.duration, offset: start - Number(ev.ts) / 1000 });
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(start);
      return;
    }
    if (type === "hello" || type === "call_update") {
      if (ev.call) {
        callRef.current = { ...callRef.current, ...ev.call } as CallInfo;
        setCall((cur) => cur ? { ...cur, ...ev.call } : ev.call);
      }
      if (Array.isArray(ev.participants)) setParticipants(ev.participants);
      else if (Array.isArray(ev.call?.participants)) setParticipants(ev.call.participants);
      return;
    }
    if (type === "participants") {
      if (Array.isArray(ev.participants)) setParticipants(ev.participants);
      return;
    }
    if (type === "participant_frame") {
      const uid = String(ev.userId || "");
      const data = String(ev.data || "");
      if (!uid || !data || !peers.current.has(uid) || endedRef.current) return;
      const clock = clocks.current.get(uid);
      const delay = clock ? Number(ev.ts) + 1000 * (clock.offset - (audioCtxRef.current?.currentTime || 0)) : 0;
      const timer = window.setTimeout(() => {
        if (!endedRef.current && peers.current.has(uid) && videoTimers.current.has(uid)) {
          setPeerFrames(cur => ({ ...cur, [uid]: { userName: String(ev.userName || uid), dataUrl: `data:image/jpeg;base64,${data}`, at: Date.now() } }));
        }
      }, Math.max(0, Math.min(240, delay)));
      videoTimers.current.set(uid, timer);
      return;
    }
    if (type === "participant_audio") {
      const data = String(ev.data || "");
      if (data && !speakMutedRef.current) {
        audioPlayingRef.current = true;
        enqueueAudio(`peer:${String(ev.userId || "")}`, String(ev.mime || "audio/webm"), data);
      }
      return;
    }
    if (type === "call_end") {
      if (ev.call) {
        callRef.current = { ...callRef.current, ...ev.call } as CallInfo;
        setCall((cur) => cur ? { ...cur, ...ev.call } : ev.call);
      }
      if (!endedRef.current) {
        endedRef.current = true;
        setEnded(true);
        setEndingReason(String(ev.reason || ""));
        setStageBoth("ended");
        listeningRef.current = false;
        setListening(false);
        stopPlayback();
        if (recRef.current && recRef.current.state !== "inactive") {
          void stopRecSegment(true);
        }
        const cleanup = cleanupRef.current;
        if (cleanup) { cleanupRef.current = null; cleanup(); }
        onEnded?.();
      }
      return;
    }
    if (type === "turn_start") {
      const id = String(ev.turnId || "");
      if (!id) return;
      activeTurnRef.current = id;
      turnEndedRef.current.delete(id);
      ignoredTurnsRef.current.delete(id);
      confirmPendingBarge(id);
      setTurns((cur) => cur.some((t) => t.id === id) ? cur : [...cur, {
        id, seq: Number(ev.seq || cur.length + 1), userId: ev.userId ? String(ev.userId) : undefined,
        userName: ev.userName ? String(ev.userName) : undefined, userText: "", assistantText: "", status: "streaming",
      }]);
      setStageBoth("thinking");
      playWorkCue();
      return;
    }
    if (type === "status") {
      const stageNext = String(ev.stage || "");
      if (stageNext === "idle") {
        activeTurnRef.current = "";
        const stillAudio = audioPlayingRef.current || playbackQueueRef.current.length > 0 || !!playingSourceRef.current;
        setStageBoth(stillAudio ? "speaking" : "idle");
      } else if (stageNext) setStageBoth(stageNext);
      return;
    }
    if (type === "transcript") {
      updateTurn(String(ev.turnId || ""), {
        userText: String(ev.text || ""),
        ...(ev.userId ? { userId: String(ev.userId) } : {}),
        ...(ev.userName ? { userName: String(ev.userName) } : {}),
      });
      return;
    }
    if (type === "reply_start") {
      const id = String(ev.turnId || "");
      const replyId = String(ev.replyId || ev.messageId || ev.agentId || "");
      if (!id || !replyId) return;
      updateTurnReply(id, replyId, { status: "streaming", text: "" }, { agentId: ev.agentId ? String(ev.agentId) : undefined, agentName: ev.agentName ? String(ev.agentName) : undefined });
      return;
    }
    if (type === "assistant_delta") {
      const id = String(ev.turnId || "");
      const delta = String(ev.delta || "");
      const replyId = String(ev.replyId || "");
      if (replyId) {
        setTurns((cur) => cur.map((t) => {
          if (t.id !== id) return t;
          const replies = (t.replies || []).slice();
          const ridx = replies.findIndex((r) => r.id === replyId);
          if (ridx < 0) {
            replies.push({
              id: replyId,
              agentId: ev.agentId ? String(ev.agentId) : undefined,
              agentName: ev.agentName ? String(ev.agentName) : undefined,
              text: delta,
              status: "streaming",
            });
          } else {
            replies[ridx] = {
              ...replies[ridx],
              text: replies[ridx].text + delta,
              agentId: replies[ridx].agentId || (ev.agentId ? String(ev.agentId) : undefined),
              agentName: replies[ridx].agentName || (ev.agentName ? String(ev.agentName) : undefined),
            };
          }
          return { ...t, replies };
        }));
        return;
      }
      setTurns((cur) => cur.map((t) => t.id === id ? { ...t, assistantText: t.assistantText + delta } : t));
      return;
    }
    if (type === "reply_end") {
      const id = String(ev.turnId || "");
      const replyId = String(ev.replyId || ev.messageId || ev.agentId || "");
      if (!id || !replyId) return;
      updateTurnReply(id, replyId, {
        status: String(ev.status || "done"),
        error: ev.error ? String(ev.error) : undefined,
        ...(typeof ev.text === "string" && ev.text ? { text: ev.text } : {}),
      }, { agentId: ev.agentId ? String(ev.agentId) : undefined, agentName: ev.agentName ? String(ev.agentName) : undefined });
      return;
    }
    if (type === "assistant_message") {
      const replies = Array.isArray(ev.replies) ? ev.replies.map((r: any) => ({
        id: String(r.id || r.messageId || r.agentId || ""), agentId: r.agentId ? String(r.agentId) : undefined,
        agentName: r.agentName ? String(r.agentName) : undefined, text: String(r.text || ""),
        status: String(r.status || "done"), error: r.error ? String(r.error) : undefined,
      })) : undefined;
      updateTurn(String(ev.turnId || ""), {
        assistantText: String(ev.text || ""), ...(replies ? { replies } : {}),
        status: String(ev.status || "done"), error: ev.error ? String(ev.error) : undefined,
      });
      return;
    }
    if (type === "turn_end") {
      const id = String(ev.turnId || "");
      turnEndedRef.current.add(id);
      const replies = Array.isArray(ev.replies) ? ev.replies.map((r: any) => ({
        id: String(r.id || r.messageId || r.agentId || ""), agentId: r.agentId ? String(r.agentId) : undefined,
        agentName: r.agentName ? String(r.agentName) : undefined, text: String(r.text || ""),
        status: String(r.status || "done"), error: r.error ? String(r.error) : undefined,
      })) : undefined;
      updateTurn(id, {
        assistantText: String(ev.text || ""), ...(replies ? { replies } : {}),
        status: String(ev.status || "done"), error: ev.error ? String(ev.error) : undefined,
      });
      if (activeTurnRef.current === id) activeTurnRef.current = "";
      const stillAudio = audioPlayingRef.current || playbackQueueRef.current.length > 0 || !!playingSourceRef.current;
      if (!stillAudio && lastPlayedSegmentRef.current?.turnId === id) {
        const finished = lastPlayedSegmentRef.current;
        lastPlayedSegmentRef.current = null;
        void playReplyEndCueFor(finished.turnId, finished.seg);
      }
      setStageBoth(stillAudio ? "speaking" : "idle");
      return;
    }
    if (type === "audio") {
      const id = String(ev.turnId || "");
      if (!ignoredTurnsRef.current.has(id)) {
        if (!speakMutedRef.current) {
          audioPlayingRef.current = true;
          setStageBoth("speaking");
        }
        enqueueAudio(id, String(ev.mime || "audio/mpeg"), String(ev.data || ""), {
          agentId: ev.agentId ? String(ev.agentId) : undefined,
          agentName: ev.agentName ? String(ev.agentName) : undefined,
          replyId: ev.replyId ? String(ev.replyId) : undefined,
        });
      }
      return;
    }
    if (type === "warning") {
      addWarning(String(ev.message || "警告"));
      return;
    }
    if (type === "error") {
      setError(String(ev.message || "实时通话发生错误"));
      if (ev.turnId) updateTurn(String(ev.turnId), { status: "error", error: String(ev.message || "") });
      return;
    }
    if (type === "recording_saved" && ev.recording) {
      setRecordings((cur) => cur.some((r) => r.id === ev.recording.id) ? cur : [...cur, ev.recording]);
      return;
    }
    if (type === "audio_cancel") {
      cancelTurnAudio(String(ev.turnId || ""));
      setOutputDuck(false);
      return;
    }
    if (type === "noise_ignored") {
      // ASR heard no real speech: resume ducked playback and learn this noise level so it stops triggering.
      const lastRms = lastUtteranceRmsRef.current;
      if (lastRms > 0) noiseFloorRef.current = Math.max(noiseFloorRef.current, Math.min(0.03, lastRms * 0.6));
      if (pendingBargeRef.current) releasePendingBarge();
      else setOutputDuck(false);
      if (audioPlayingRef.current || playbackQueueRef.current.length > 0) setStageBoth("speaking");
      else if (!activeTurnRef.current) setStageBoth("idle");
      else if (stageRef.current === "recognizing") setStageBoth("thinking");
      return;
    }
    if (type === "interrupted") {
      setOutputDuck(false);
      return;
    }
    if (type === "frame_ready" || type === "heartbeat" || type === "pong" || type === "vision") return;
  }, [addWarning, cancelTurnAudio, confirmPendingBarge, currentUserId, enqueueAudio, onEnded, playReplyEndCueFor, releasePendingBarge, playWorkCue, setOutputDuck, setStageBoth, stopPlayback, stopRecSegment, updateTurn, updateTurnReply]);

  const readNdjson = useCallback(async (res: Response, onEvent: (ev: any) => void) => {
    const reader = res.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try { onEvent(JSON.parse(line)); } catch { /* ignore malformed line */ }
      }
    }
    const tail = buffer.trim();
    if (tail) { try { onEvent(JSON.parse(tail)); } catch { /* ignore */ } }
  }, []);

  const lookNow = useCallback(async () => {
    const c = callRef.current;
    if (!c || endedRef.current) return;
    const frame = captureFrame();
    if (!frame) {
      addWarning("请先开启摄像头后再查看当前画面");
      return;
    }
    const prompt = "请查看当前画面，简要描述你看到的内容";
    setError("");
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "look", prompt, frame: frame.base64, frameMime: "image/jpeg" })); return; } catch { /* fall through */ }
    }
    try {
      await fetch(`/api/v1/realtime/calls/${c.id}/frame`, {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": "image/jpeg", "x-frame-mime": "image/jpeg" },
        body: frame.blob,
      });
      const res = await fetch(`/api/v1/realtime/calls/${c.id}/look`, {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
      await readNdjson(res, dispatchEvent);
    } catch (e) { setError(errMessage(e)); }
  }, [addWarning, captureFrame, dispatchEvent, readNdjson]);

  const connectWs = useCallback((callId: string) => {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let ws: WebSocket;
      const clearPing = () => {
        if (wsPingTimerRef.current) { window.clearInterval(wsPingTimerRef.current); wsPingTimerRef.current = null; }
      };
      const scheduleReconnect = () => {
        if (endedRef.current || callRef.current?.id !== callId) return;
        if (wsReconnectTimerRef.current) return;
        wsReconnectTimerRef.current = window.setTimeout(() => {
          wsReconnectTimerRef.current = null;
          if (endedRef.current || callRef.current?.id !== callId) return;
          const cur = wsRef.current;
          if (!cur || cur.readyState === WebSocket.CLOSED || cur.readyState === WebSocket.CLOSING) {
            void connectWsRef.current(callId).then((ok) => { if (!ok) scheduleReconnect(); });
          }
        }, 2000);
      };
      const resyncTurns = () => {
        void api<any>(`/api/v1/realtime/calls/${encodeURIComponent(callId)}`).then((detail) => {
          if (endedRef.current || callRef.current?.id !== callId) return;
          const rows: any[] = Array.isArray(detail?.turns) ? detail.turns : [];
          const streaming = rows.some((t: any) => String(t.status || "") === "streaming");
          const mapped: Turn[] = rows.map((t: any) => ({
            id: String(t.id), seq: Number(t.seq || 0), userId: t.userId ? String(t.userId) : undefined,
            userName: t.userName ? String(t.userName) : undefined, userText: String(t.userText || ""),
            assistantText: String(t.assistantText || ""),
            replies: Array.isArray(t.replies) && t.replies.length ? t.replies.map((r: any) => ({
              id: String(r.id || r.messageId || r.agentId || ""), agentId: r.agentId ? String(r.agentId) : undefined,
              agentName: r.agentName ? String(r.agentName) : undefined, text: String(r.text || ""),
              status: String(r.status || "done"), error: r.error ? String(r.error) : undefined,
            })) : undefined,
            status: String(t.status || "done"),
            error: t.error ? String(t.error) : undefined,
          }));
          setTurns((cur) => {
            const prev = new Map(cur.map((t) => [t.id, t]));
            return mapped.map((m) => {
              const old = prev.get(m.id);
              if (old && old.status === "streaming" && m.status === "streaming" && !m.assistantText) {
                return { ...m, assistantText: old.assistantText, userText: old.userText || m.userText };
              }
              return m;
            });
          });
          if (!streaming && activeTurnRef.current && (stageRef.current === "thinking" || stageRef.current === "speaking")) {
            activeTurnRef.current = "";
            setStageBoth("idle");
          }
        }).catch(() => {});
      };
      try {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(`${proto}//${window.location.host}/api/v1/realtime/ws?callId=${encodeURIComponent(callId)}`);
      } catch {
        setTransport("http");
        scheduleReconnect();
        resolve(false);
        return;
      }
      wsRef.current = ws;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch { /* ignore */ }
          if (wsRef.current === ws) wsRef.current = null;
          resolve(false);
          scheduleReconnect();
        }
      }, 5000);
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        wsOpenRef.current = true;
        if (cameraOnRef.current) ws.send(JSON.stringify({ type: "camera", enabled: true }));
        setTransport("websocket");
        clearPing();
        wsPingTimerRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: "ping" })); } catch { /* ignore */ }
          }
        }, 20000);
        try { void audioCtxRef.current?.resume(); } catch { /* ignore */ }
        resyncTurns();
        resolve(true);
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        try { dispatchEvent(JSON.parse(ev.data)); } catch { /* ignore */ }
      };
      ws.onclose = () => {
        clearPing();
        wsOpenRef.current = false;
        if (wsRef.current === ws) wsRef.current = null;
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          resolve(false);
          scheduleReconnect();
        } else if (!endedRef.current) {
          setTransport("http");
          scheduleReconnect();
        }
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          resolve(false);
          scheduleReconnect();
        }
      };
    });
  }, [dispatchEvent, setStageBoth]);
  connectWsRef.current = connectWs;

  const cleanupMedia = useCallback(() => {
    peers.current.clear();
    clocks.current.clear();
    for (const timer of videoTimers.current.values()) window.clearTimeout(timer);
    videoTimers.current.clear();
    setPeerFrames({});
    if (vadTimerRef.current) { window.clearInterval(vadTimerRef.current); vadTimerRef.current = null; }
    const rec = utteranceRecRef.current;
    if (rec && rec.state !== "inactive") { try { rec.stop(); } catch { /* ignore */ } }
    utteranceRecRef.current = null;
    utteranceActiveRef.current = false;
    utteranceSamplesRef.current = [];
    preRollChunksRef.current = [];
    preRollSamplesRef.current = 0;
    listeningRef.current = false;
    setListening(false);
    stopPlayback();
    try { videoTrackRef.current?.stop(); } catch { /* ignore */ }
    videoTrackRef.current = null;
    try { micSourceRef.current?.disconnect(); } catch { /* ignore */ }
    micSourceRef.current = null;
    try { recordingDestRef.current?.disconnect(); } catch { /* ignore */ }
    recordingDestRef.current = null;
    try { micStreamRef.current?.getTracks().forEach((t) => { t.enabled = false; t.stop(); }); } catch { /* ignore */ }
    micStreamRef.current = null;
    try { captureNodeRef.current?.disconnect(); } catch { /* ignore */ }
    try { captureSinkRef.current?.disconnect(); } catch { /* ignore */ }
    captureNodeRef.current = null;
    captureSinkRef.current = null;
    try { outputGainRef.current?.disconnect(); } catch { /* ignore */ }
    outputGainRef.current = null;
    try { outputAnalyserRef.current?.disconnect(); } catch { /* ignore */ }
    outputAnalyserRef.current = null;
    noiseFloorRef.current = 0;
    echoFactorRef.current = 0;
    echoCalibFramesRef.current = 0;
    echoCalibratedRef.current = false;
    wasReplyingRef.current = false;
    outHistoryRef.current = [];
    lastOutputAtRef.current = 0;
    bargeProbeRef.current = null;
    turnEndedRef.current.clear();
    cuedSegmentsRef.current.clear();
    if (pendingBargeRef.current) { window.clearTimeout(pendingBargeRef.current.timer); pendingBargeRef.current = null; }
    lastPlayedSegmentRef.current = null;
    utteranceFloorRef.current = 0.0015;
    utteranceSeqRef.current = 0;
    if (vadTimerRef.current) { window.clearInterval(vadTimerRef.current); vadTimerRef.current = null; }
    if (wsPingTimerRef.current) { window.clearInterval(wsPingTimerRef.current); wsPingTimerRef.current = null; }
    if (wsReconnectTimerRef.current) { window.clearTimeout(wsReconnectTimerRef.current); wsReconnectTimerRef.current = null; }
    releaseWakeLock();
    try { wsRef.current?.close(); } catch { /* ignore */ }
    wsRef.current = null; wsOpenRef.current = false;
    try { audioCtxRef.current?.close(); } catch { /* ignore */ }
    audioCtxRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, [releaseWakeLock, stopPlayback]);

  const setupMedia = useCallback(async (prefs: any) => {
    if (!isSecureOrigin() || !navigator.mediaDevices?.getUserMedia) {
      let tlsAvailable = false;
      try {
        const meta = await api<{ https?: boolean }>("/api/v1/meta");
        tlsAvailable = !!meta.https;
      } catch { /* ignore */ }
      const httpsUrl = tlsAvailable ? currentHttpsUrl() : "";
      if (!isSecureOrigin()) {
        const err = new Error(tlsAvailable
          ? "当前通过 HTTP 访问，浏览器只允许在 HTTPS 或 localhost 下使用麦克风和摄像头。请打开下方 HTTPS 安全地址（自签证书首次访问需点击“高级 → 继续前往”）。"
          : "当前通过 HTTP 访问，浏览器只允许在 HTTPS 或 localhost 下使用麦克风和摄像头。请配置 HTTPS 反向代理后访问。");
        (err as any).httpsUrl = httpsUrl;
        throw err;
      }
      throw new Error("当前浏览器不支持麦克风/摄像头 API");
    }
    const audioDevice = typeof prefs?.micId === "string" ? prefs.micId : "";
    const rawSensitivity = Number(prefs?.voiceSensitivity);
    voiceSensitivityRef.current = Number.isFinite(rawSensitivity) ? Math.max(0, Math.min(100, rawSensitivity)) : 50;
    const baseAudio: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (audioDevice) baseAudio.deviceId = { exact: audioDevice };
    // Calls start in voice mode: the camera is only requested after the user clicks "开启摄像头".
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudio, video: false });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    }
    if (endedRef.current) { stream.getTracks().forEach(t => t.stop()); throw new Error("通话已结束"); }
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) throw new Error("未获取到麦克风音轨");
    micStreamRef.current = new MediaStream(audioTracks);
    for (const track of audioTracks) track.enabled = !mutedRef.current;
    videoTrackRef.current = null;
    cameraOnRef.current = false;
    setCameraOn(false);
    setCameraAvailable(true);
    facingModeRef.current = "user";
    setFacingMode("user");
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    const ctx: AudioContext = new Ctx();
    audioCtxRef.current = ctx;
    await ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(micStreamRef.current);
    micSourceRef.current = source;
    const outputGain = ctx.createGain();
    outputGain.gain.value = 1;
    const outputAnalyser = ctx.createAnalyser();
    outputAnalyser.fftSize = 1024;
    outputAnalyser.smoothingTimeConstant = 0.1;
    outputGain.connect(outputAnalyser);
    outputAnalyser.connect(ctx.destination);
    outputGainRef.current = outputGain;
    outputAnalyserRef.current = outputAnalyser;
    noiseFloorRef.current = 0.001;
    echoFactorRef.current = 0;
    echoCalibFramesRef.current = 0;
    echoCalibratedRef.current = false;
    wasReplyingRef.current = false;
    outHistoryRef.current = [];
    lastOutputAtRef.current = 0;
    bargeProbeRef.current = null;
    utteranceFloorRef.current = 0.0015;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.12;
    analyserRef.current = analyser;
    source.connect(analyser);
    const dest = ctx.createMediaStreamDestination();
    recordingDestRef.current = dest;
    source.connect(dest);
    // Continuous PCM capture with pre-roll keeps the first syllable that VAD would otherwise miss.
    captureSampleRateRef.current = ctx.sampleRate || 48000;
    preRollChunksRef.current = [];
    preRollSamplesRef.current = 0;
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const muteGain = ctx.createGain();
    muteGain.gain.value = 0;
    processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      const ws = wsRef.current;
      if (callRef.current?.scope === "group" && peers.current.size && !mutedRef.current && !endedRef.current &&
          ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 96000) {
        const samples = resampleTo16k(input, ctx.sampleRate);
        const pcm = Int16Array.from(samples, v => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
        const data = btoa(String.fromCharCode(...new Uint8Array(pcm.buffer)));
        ws.send(JSON.stringify({ type: "conference_audio", data, ts: performance.now() - input.length * 1000 / ctx.sampleRate }));
      }
      if (!callRef.current?.agentId) return;
      const copy = new Float32Array(input.length);
      copy.set(input);
      preRollChunksRef.current.push(copy);
      preRollSamplesRef.current += copy.length;
      const maxPre = Math.floor((ctx.sampleRate || 48000) * 0.7);
      while (preRollSamplesRef.current > maxPre && preRollChunksRef.current.length) {
        const first = preRollChunksRef.current[0];
        const excess = preRollSamplesRef.current - maxPre;
        if (first.length <= excess) {
          preRollChunksRef.current.shift();
          preRollSamplesRef.current -= first.length;
        } else {
          preRollChunksRef.current[0] = first.slice(excess);
          preRollSamplesRef.current -= excess;
        }
      }
      if (utteranceActiveRef.current) utteranceSamplesRef.current.push(copy);
    };
    source.connect(processor);
    processor.connect(muteGain);
    muteGain.connect(ctx.destination);
    captureNodeRef.current = processor;
    captureSinkRef.current = muteGain;
  }, []);

  const startVad = useCallback(() => {
    if (vadTimerRef.current) window.clearInterval(vadTimerRef.current);
    let timeData: any = null;
    let freqData: any = null;
    let outTimeData: any = null;
    vadTimerRef.current = window.setInterval(() => {
      if (endedRef.current) return;
      const analyser = analyserRef.current;
      if (!analyser || !micStreamRef.current) return;
      if (!timeData || timeData.length !== analyser.fftSize) timeData = new Float32Array(analyser.fftSize);
      if (!freqData || freqData.length !== analyser.frequencyBinCount) freqData = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatTimeDomainData(timeData);
      analyser.getFloatFrequencyData(freqData);
      let sum = 0;
      for (let i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i];
      const rms = Math.sqrt(sum / timeData.length);
      const now = Date.now();
      if (now - lastLevelUiRef.current > 120) {
        lastLevelUiRef.current = now;
        setAudioLevel((cur) => Math.abs(cur - rms) > 0.02 ? Math.min(1, rms * 6) : cur);
      }
      if (mutedRef.current) return;

      // Spectral voice check: human speech concentrates in 100-4000Hz and is less flat than broadband noise.
      const sr = audioCtxRef.current?.sampleRate || captureSampleRateRef.current || 48000;
      const fftSize = analyser.fftSize;
      let totalPower = 0;
      let voicePower = 0;
      let logSum = 0;
      let voiceBins = 0;
      for (let i = 1; i < freqData.length; i++) {
        const freq = (i * sr) / fftSize;
        const p = Math.pow(10, Math.max(-100, freqData[i]) / 10);
        totalPower += p;
        if (freq >= 100 && freq <= 4000) {
          voicePower += p;
          logSum += Math.log(p + 1e-12);
          voiceBins++;
        }
      }
      const voiceRatio = totalPower > 0 ? voicePower / totalPower : 0;
      const arithmetic = voiceBins ? voicePower / voiceBins : 0;
      const flatness = arithmetic > 0 ? Math.exp(logSum / Math.max(1, voiceBins)) / arithmetic : 1;
      // Voiced human speech is periodic (strong autocorrelation at pitch lags 80-600 samples); steady
      // ambient noise / fans / traffic / keyboard clicks are not. Use this to reject noise false alarms.
      let harmonicity = 0;
      {
        const N = Math.min(timeData.length, 1024);
        const minLag = 80;
        const maxLag = Math.min(560, Math.max(minLag + 2, Math.floor(N * 0.7)));
        for (let lag = minLag; lag <= maxLag; lag += 2) {
          let corr = 0, e1 = 0, e2 = 0;
          const limit = N - lag;
          for (let i = 0; i < limit; i += 2) {
            const a = timeData[i], b = timeData[i + lag];
            corr += a * b; e1 += a * a; e2 += b * b;
          }
          if (e1 > 1e-10 && e2 > 1e-10) {
            const c = corr / Math.sqrt(e1 * e2);
            if (c > harmonicity) harmonicity = c;
          }
        }
      }
      // Voice sensitivity 0-100 (default 50 = current default behavior).
      const sensitivity = voiceSensitivityRef.current;
      const sens = (sensitivity - 50) / 50; // -1..1
      const thresholdScale = 1 - sens * 0.35;
      const minReplyThreshold = Math.max(0.002, 0.004 * thresholdScale);
      const minIdleThreshold = Math.max(0.0035, 0.007 * thresholdScale);
      const periodicityThreshold = Math.max(0.08, 0.15 - sens * 0.05);
      const replyVoiceRatioMin = Math.max(0.08, 0.14 - sens * 0.05);
      const replyFlatnessMax = Math.min(0.98, 0.95 + sens * 0.03);
      const idleVoiceRatioMin = Math.max(0.18, 0.28 - sens * 0.06);
      const idleFlatnessMax = Math.min(0.9, 0.8 + sens * 0.05);
      const probeVoiceFramesNeeded = sensitivity >= 80 ? 1 : (sensitivity <= 20 ? 3 : 2);
      const replyNormalFrames = sensitivity >= 75 ? 1 : (sensitivity <= 25 ? 3 : 2);
      const idleNormalFrames = sensitivity >= 75 ? 2 : (sensitivity <= 25 ? 4 : 3);
      const strongRmsFactor = 1.25 - sens * 0.15;
      const periodicVoice = harmonicity >= periodicityThreshold;
      const playing = audioPlayingRef.current || stageRef.current === "speaking";
      const replying = !!activeTurnRef.current || audioPlayingRef.current || playing;
      // Measure the assistant's own output so echo leaking into the microphone (common on phones) can be
      // gated out. Keep a rolling max so delayed echo / TTS pauses are covered too.
      let outRms = 0;
      const outA = outputAnalyserRef.current;
      if (outA) {
        if (!outTimeData || outTimeData.length !== outA.fftSize) outTimeData = new Float32Array(outA.fftSize);
        outA.getFloatTimeDomainData(outTimeData);
        let osum = 0;
        for (let i = 0; i < outTimeData.length; i++) osum += outTimeData[i] * outTimeData[i];
        outRms = Math.sqrt(osum / outTimeData.length);
      }
      if (outRms > 0.005) lastOutputAtRef.current = now;
      const outHist = outHistoryRef.current;
      outHist.push(outRms);
      if (outHist.length > 14) outHist.shift();
      let maxOut = 0;
      for (const v of outHist) if (v > maxOut) maxOut = v;
      if (!replying) {
        wasReplyingRef.current = false;
      } else {
        wasReplyingRef.current = true;
        if (!echoCalibratedRef.current && outRms > 0.006 && !utteranceActiveRef.current) {
          const ratio = Math.min(0.9, rms / Math.max(0.001, maxOut));
          echoFactorRef.current = Math.max(echoFactorRef.current, ratio);
          echoCalibFramesRef.current++;
          if (echoCalibFramesRef.current >= 6) echoCalibratedRef.current = true;
        }
      }
      const calibrating = replying && !echoCalibratedRef.current && outRms > 0.006;
      const nf = noiseFloorRef.current;
      const baseThreshold = replying
        ? Math.max(minReplyThreshold, nf * 1.45 + 0.0015 * thresholdScale)
        : Math.max(minIdleThreshold, nf * 1.7 + 0.0025 * thresholdScale);
      const echoRecent = replying || (now - lastOutputAtRef.current < 700);
      const rawEchoGate = echoFactorRef.current * maxOut * 1.4 + 0.004;
      const echoGate = echoRecent && echoCalibratedRef.current
        ? Math.min(Math.max(0.03, baseThreshold * 1.6), rawEchoGate)
        : 0;
      const effectiveThreshold = Math.max(baseThreshold, echoGate);
      const voiceShape = echoRecent
        ? (voiceRatio >= replyVoiceRatioMin && flatness <= replyFlatnessMax)
        : (voiceRatio >= idleVoiceRatioMin && flatness <= idleFlatnessMax);

      // Echo probe: while assistant audio is playing and echo risk is high (mobile, or calibrated echo
      // present), duck playback briefly and check whether the sound persists. Echo disappears when the
      // assistant is muted; real human voice stays. Prevents mobile speaker echo from ever barging in.
      const probe = bargeProbeRef.current;
      if (probe) {
        speechFramesRef.current = 0;
        const elapsed = now - probe.startedAt;
        if (rms > baseThreshold * 0.85 && voiceShape && harmonicity >= Math.max(0.07, periodicityThreshold - 0.02)) probe.voiceFrames++;
        if (rms < baseThreshold * 0.8) probe.dropFrames++;
        else probe.dropFrames = 0;
        const learnEcho = () => {
          if (probe.baseOut <= 0.004) return;
          const ratio = probe.baseRms / Math.max(0.004, probe.baseOut);
          if (ratio > 0.9) return;
          echoFactorRef.current = Math.min(0.9, Math.max(echoFactorRef.current, Math.min(ratio, echoFactorRef.current + 0.25)));
          echoCalibratedRef.current = true;
        };
        if (elapsed >= 120 && probe.dropFrames >= 3) {
          // Sustained drop after ducking -> it was assistant echo.
          learnEcho();
          bargeProbeRef.current = null;
          setOutputGainLevel(1, false);
        } else if (elapsed >= 300) {
          // Human voice must show periodic voiced frames; persistent aperiodic ambient noise is rejected.
          const human = probe.voiceFrames >= probeVoiceFramesNeeded && rms > baseThreshold * 0.85 && voiceShape && rms > probe.baseRms * 0.05;
          bargeProbeRef.current = null;
          if (human) {
            startUtterance();
          } else {
            if (rms < probe.baseRms * 0.45) {
              // Echo-like drop (assistant audio muted) -> learn echo coefficient.
              learnEcho();
            } else {
              // Ambient noise: raise the noise floor (capped) so it won't repeatedly trigger.
              noiseFloorRef.current = Math.max(noiseFloorRef.current, Math.min(0.06, probe.baseRms * 0.8));
            }
            setOutputGainLevel(1, false);
          }
        }
        return;
      }

      const candidate = !calibrating && periodicVoice && rms > effectiveThreshold && voiceShape;
      if (utteranceActiveRef.current) {
        utteranceRmsSumRef.current += rms;
        utteranceRmsFramesRef.current++;
        if (candidate) utteranceVoicedRef.current++;
      }
      if (candidate) {
        speechFramesRef.current++;
        lastSpeechRef.current = now;
        const strongVoice = periodicVoice && harmonicity >= Math.max(0.15, periodicityThreshold + 0.10) && rms > effectiveThreshold * strongRmsFactor && voiceRatio >= Math.max(0.12, 0.22 - sens * 0.05) && flatness <= Math.min(0.95, 0.9 + sens * 0.03);
        const needed = replying ? (strongVoice ? 2 : replyNormalFrames + 1) : (echoRecent ? idleNormalFrames + 2 : idleNormalFrames);
        if (speechFramesRef.current >= needed && !utteranceActiveRef.current) {
          const audioEchoActive = (replying || echoRecent) && (audioPlayingRef.current || outRms > 0.003 || maxOut > 0.01);
          const needProbe = audioEchoActive && (MOBILE_CLIENT || echoFactorRef.current > 0.04);
          if (needProbe) {
            bargeProbeRef.current = { startedAt: now, baseRms: rms, baseOut: Math.max(0.004, maxOut), dropFrames: 0, voiceFrames: 1 };
            setOutputGainLevel(0.02, true);
            speechFramesRef.current = 0;
          } else {
            startUtterance();
          }
        }
      } else {
        speechFramesRef.current = replying ? Math.max(0, speechFramesRef.current - 1) : 0;
        if (utteranceActiveRef.current) {
          // Use a stable noise floor captured at utterance start so ambient noise never cuts speech early.
          const uf = utteranceFloorRef.current;
          const audible = rms > Math.max(Math.max(0.0025, 0.0038 * thresholdScale), uf * 1.15 + 0.001 * thresholdScale) * (playing ? 1.15 : 1);
          if (audible) lastSpeechRef.current = now;
          const replyingNow = !!activeTurnRef.current || audioPlayingRef.current;
          const silenceMs = replyingNow ? 260 : (cameraOnRef.current ? 520 : 380);
          if (!audible && now - lastSpeechRef.current > silenceMs) finishUtterance();
        } else if (!utteranceActiveRef.current && !replying && !echoRecent) {
          if (rms < noiseFloorRef.current) noiseFloorRef.current = noiseFloorRef.current * 0.8 + rms * 0.2;
          else noiseFloorRef.current = noiseFloorRef.current * 0.97 + rms * 0.03;
        }
      }
      if (utteranceActiveRef.current && now - utteranceStartRef.current > 30000) finishUtterance();
    }, 50);
  }, [finishUtterance, setOutputGainLevel, startUtterance]);

  const init = useCallback(async () => {
    setError("");
    // Request screen wake lock while user activation from opening the call is still valid.
    void acquireWakeLock();
    let activeCall: CallInfo | null = null;
    try {
      if (initialCallId) {
        const detail = await api<any>(`/api/v1/realtime/calls/${encodeURIComponent(initialCallId)}/join`, { method: "POST" });
        activeCall = detail.call;
        setParticipants(Array.isArray(detail.participants) ? detail.participants : (detail.call?.participants || []));
        setTurns((detail.turns || []).map((t: any) => ({
          id: String(t.id), seq: Number(t.seq || 0), userId: t.userId ? String(t.userId) : undefined,
          userName: t.userName ? String(t.userName) : undefined, userText: String(t.userText || ""), assistantText: String(t.assistantText || ""),
          replies: Array.isArray(t.replies) && t.replies.length ? t.replies.map((r: any) => ({
            id: String(r.id || r.messageId || r.agentId || ""), agentId: r.agentId ? String(r.agentId) : undefined,
            agentName: r.agentName ? String(r.agentName) : undefined, text: String(r.text || ""),
            status: String(r.status || "done"), error: r.error ? String(r.error) : undefined,
          })) : undefined,
          status: String(t.status || "done"), error: t.error ? String(t.error) : undefined,
        })));
        setRecordings(detail.recordings || []);
      } else {
        const body: Record<string, unknown> = { scope, targetId };
        if (scope === "group" && agentId) body.agentId = agentId;
        const started = await api<{ call: CallInfo }>("/api/v1/realtime/calls", { method: "POST", body: JSON.stringify(body) });
        activeCall = started.call;
        const detail = await api<any>(`/api/v1/realtime/calls/${encodeURIComponent(started.call.id)}`);
        activeCall = detail.call || started.call;
        setParticipants(Array.isArray(detail.participants) ? detail.participants : (started.call.participants || []));
        setTurns((detail.turns || []).map((t: any) => ({
          id: String(t.id), seq: Number(t.seq || 0), userId: t.userId ? String(t.userId) : undefined,
          userName: t.userName ? String(t.userName) : undefined, userText: String(t.userText || ""), assistantText: String(t.assistantText || ""),
          replies: Array.isArray(t.replies) && t.replies.length ? t.replies.map((r: any) => ({
            id: String(r.id || r.messageId || r.agentId || ""), agentId: r.agentId ? String(r.agentId) : undefined,
            agentName: r.agentName ? String(r.agentName) : undefined, text: String(r.text || ""),
            status: String(r.status || "done"), error: r.error ? String(r.error) : undefined,
          })) : undefined,
          status: String(t.status || "done"), error: t.error ? String(t.error) : undefined,
        })));
        setRecordings(detail.recordings || []);
      }
      if (!activeCall) throw new Error("未能创建实时通话");
      const ac: CallInfo = activeCall;
      if (endedRef.current) {
        if (ac.status === "active") void api(`/api/v1/realtime/calls/${ac.id}/end`, { method: "POST" }).catch(() => {});
        return;
      }
      callRef.current = ac;
      setCall(ac);
      if (ac.status !== "active") {
        endedRef.current = true;
        setEnded(true);
        setStageBoth("ended");
        return;
      }
      recEnabledRef.current = !!ac.recordingEnabled;
      const voiceCfg = await api<any>("/api/v1/voice/config").catch(() => null);
      const voicesRes = ac.agentId ? await api<{ voices: Array<{ id: string; label: string; provider: string }> }>("/api/v1/tts/voices").catch(() => ({ voices: [] })) : { voices: [] };
      setVoices(voicesRes.voices || []);
      setDefaultVoice(voiceCfg?.effective?.tts || null);
      if (endedRef.current) return;
      await setupMedia(voiceCfg?.personal?.prefs || {});
      if (endedRef.current) { cleanupMedia(); return; }
      void acquireWakeLock();
      const wsOk = await connectWs(ac.id);
      if (endedRef.current) return;
      if (!wsOk) setTransport("http");
      if (ac.recordingEnabled && !recStoppedRef.current) {
        window.setTimeout(() => startRecSegment(), 0);
      }
      if (ac.agentId) startVad();
      setStageBoth("idle");
      setInitialized(true);
    } catch (e) {
      const message = errMessage(e);
      const hint = (e as any)?.httpsUrl ? String((e as any).httpsUrl) : "";
      setHttpsHint(hint);
      setError(message);
      setStageBoth("ended");
      if (activeCall?.status === "active") {
        try { await api(`/api/v1/realtime/calls/${activeCall.id}/end`, { method: "POST" }); } catch { /* ignore */ }
      }
      cleanupMedia();
      endedRef.current = true;
      setEnded(true);
    }
  }, [acquireWakeLock, agentId, cleanupMedia, connectWs, initialCallId, scope, setStageBoth, setupMedia, startRecSegment, startVad, targetId]);

  const initFnRef = useRef(init);
  initFnRef.current = init;
  const cleanupFnRef = useRef(cleanupMedia);
  cleanupFnRef.current = cleanupMedia;

  useEffect(() => {
    if (!initRef.current) {
      initRef.current = true;
      cleanupRef.current = cleanupFnRef.current;
      void initFnRef.current();
    }
    const onPageHide = () => {
      // Mobile browsers fire pagehide when the screen locks or the app goes to background; keep the
      // call alive so unlocking can resume it (server idle timeout cleans up abandoned calls).
      if (MOBILE_CLIENT) return;
      const cid = callRef.current?.id;
      if (cid && !endedRef.current) {
        try { fetch(`/api/v1/realtime/calls/${cid}/end`, { method: "POST", credentials: "same-origin", keepalive: true }); } catch { /* ignore */ }
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (endedRef.current || !callRef.current) return;
      void acquireWakeLock();
      try { void audioCtxRef.current?.resume(); } catch { /* ignore */ }
      const cid = callRef.current.id;
      const ws = wsRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (wsReconnectTimerRef.current) { window.clearTimeout(wsReconnectTimerRef.current); wsReconnectTimerRef.current = null; }
        void connectWsRef.current(cid).then((ok) => { if (!ok && !endedRef.current) setTransport("http"); });
      }
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cleanupFnRef.current();
      if (recRef.current && recRef.current.state !== "inactive") { try { recRef.current.stop(); } catch { /* ignore */ } }
    };
  }, []);

  useEffect(() => {
    if (!call?.startedAt) return;
    const update = () => {
      const start = Date.parse(call.startedAt) || Date.now();
      setElapsed(Math.max(0, (Date.now() - start) / 1000));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [call?.startedAt]);

  // Relay camera frames to other call participants (lightweight video call over the call WebSocket).
  useEffect(() => {
    if (!cameraOn || ended || scope !== "group") return;
    const timer = window.setInterval(() => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !cameraOnRef.current || endedRef.current || !peers.current.size || ws.bufferedAmount > 24000) return;
      const ts = performance.now();
      const frame = captureFrame();
      if (!frame) return;
      try { ws.send(JSON.stringify({ type: "video_frame", mime: "image/jpeg", data: frame.base64, ts })); } catch { /* ignore */ }
    }, 100);
    return () => window.clearInterval(timer);
  }, [cameraOn, ended, captureFrame, scope]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (cameraOn && videoTrackRef.current) {
      const stream = new MediaStream([videoTrackRef.current]);
      video.srcObject = stream;
      void video.play().catch(() => {});
    } else {
      video.srcObject = null;
    }
  }, [cameraOn]);

  useEffect(() => { speakMutedRef.current = speakMuted; }, [speakMuted]);
  useEffect(() => { mutedRef.current = muted; const tracks = micStreamRef.current?.getAudioTracks() || []; for (const t of tracks) t.enabled = !muted; }, [muted]);
  useEffect(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const frame = window.requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [turns, warnings, stage, listening, cameraOn]);
  useEffect(() => {
    callRef.current = call ? { ...callRef.current, ...call } as CallInfo : call;
  }, [call]);

  async function toggleMic() {
    setMuted((v) => !v);
  }

  async function toggleCamera() {
    const c = callRef.current;
    if (!c || endedRef.current) return;
    setError("");
    audioCtxRef.current?.resume().catch(() => {});
    try {
      if (cameraOn) {
        if (recRef.current && recRef.current.state !== "inactive") await stopRecSegment(true);
        try { videoTrackRef.current?.stop(); } catch { /* ignore */ }
        videoTrackRef.current = null;
        cameraOnRef.current = false;
        setCameraOn(false);
        if (wsOpenRef.current) {
          try { wsRef.current?.send(JSON.stringify({ type: "camera", enabled: false })); } catch { /* ignore */ }
        }
        if (!wsOpenRef.current) await api(`/api/v1/realtime/calls/${c.id}`, { method: "PATCH", body: JSON.stringify({ cameraEnabled: false }) }).catch(() => {});
        if (recEnabledRef.current && !recStoppedRef.current) startRecSegment();
      } else {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("当前环境无法使用摄像头");
        const vcfg = await api<any>("/api/v1/voice/config").catch(() => null);
        const camId = vcfg?.personal?.prefs?.cameraId || "";
        const constraints: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 480 } };
        if (camId) constraints.deviceId = { exact: camId };
        else constraints.facingMode = { ideal: facingModeRef.current };
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: constraints });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true });
        }
        const track = stream.getVideoTracks()[0];
        if (!track) throw new Error("未获取到摄像头画面");
        if (recRef.current && recRef.current.state !== "inactive") await stopRecSegment(true);
        if (endedRef.current || cameraOnRef.current) { track.stop(); return; }
        videoTrackRef.current = track;
        const fm = String((track.getSettings?.() as any)?.facingMode || "");
        if (fm === "environment") { facingModeRef.current = "environment"; setFacingMode("environment"); }
        else if (fm === "user") { facingModeRef.current = "user"; setFacingMode("user"); }
        cameraOnRef.current = true;
        setCameraOn(true);
        setCameraAvailable(true);
        if (wsOpenRef.current) {
          try { wsRef.current?.send(JSON.stringify({ type: "camera", enabled: true })); } catch { /* ignore */ }
        }
        if (!wsOpenRef.current) await api(`/api/v1/realtime/calls/${c.id}`, { method: "PATCH", body: JSON.stringify({ cameraEnabled: true }) }).catch(() => {});
        if (recEnabledRef.current && !recStoppedRef.current) {
          window.setTimeout(() => startRecSegment(), 100);
        }
      }
    } catch (e) {
      setError(errMessage(e));
    }
  }

  async function switchCamera() {
    const c = callRef.current;
    if (!c || endedRef.current || !cameraOn) return;
    setError("");
    audioCtxRef.current?.resume().catch(() => {});
    const next: "user" | "environment" = facingModeRef.current === "user" ? "environment" : "user";
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("当前环境无法使用摄像头");
      if (recRef.current && recRef.current.state !== "inactive") await stopRecSegment(true);
      const constraints: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 480 } };
      let stream: MediaStream | null = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { ...constraints, facingMode: { exact: next } } });
      } catch {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: { ...constraints, facingMode: { ideal: next } } });
        } catch { /* fallback to cycling devices */ }
      }
      if (!stream) {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
        if (devices.length > 1) {
          const curId = String((videoTrackRef.current?.getSettings?.() as any)?.deviceId || "");
          const idx = devices.findIndex((d) => d.deviceId === curId);
          const target = devices[(idx + 1) % devices.length];
          stream = await navigator.mediaDevices.getUserMedia({ video: { ...constraints, deviceId: { exact: target.deviceId } } });
        }
      }
      if (!stream) throw new Error("未找到可切换的摄像头");
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error("未获取到摄像头画面");
      if (endedRef.current || !cameraOnRef.current) { track.stop(); return; }
      const old = videoTrackRef.current;
      videoTrackRef.current = track;
      try { old?.stop(); } catch { /* ignore */ }
      const fm = String((track.getSettings?.() as any)?.facingMode || "");
      const resolved: "user" | "environment" = fm === "environment" ? "environment" : fm === "user" ? "user" : next;
      facingModeRef.current = resolved;
      setFacingMode(resolved);
      if (videoRef.current) {
        videoRef.current.srcObject = new MediaStream([track]);
        void videoRef.current.play().catch(() => {});
      }
      if (recEnabledRef.current && !recStoppedRef.current) {
        window.setTimeout(() => startRecSegment(), 100);
      }
    } catch (e) {
      setError(errMessage(e));
    }
  }

  function toggleSpeakMuted() {
    if (speakMuted) {
      setSpeakMuted(false);
      speakMutedRef.current = false;
    } else {
      setSpeakMuted(true);
      speakMutedRef.current = true;
      stopPlayback();
    }
  }

  async function stopRecordingManually() {
    recStoppedRef.current = true;
    recEnabledRef.current = false;
    await stopRecSegment(true);
    setRecordingStopped(true);
    setRecordingActive(false);
  }

  function hangup() {
    if (ending || endedRef.current) return;
    setEnding(true);
    const c = callRef.current;
    endedRef.current = true;
    setEnded(true);
    setStageBoth("ended");
    // Notify the server before cleanup closes the WebSocket (owner ends the call; group members leave).
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try { wsRef.current.send(JSON.stringify({ type: "end" })); } catch { /* ignore */ }
    }
    if (recRef.current && recRef.current.state !== "inactive") {
      void stopRecSegment(true);
    }
    // Release the microphone immediately on hangup (before any network request completes).
    try { micStreamRef.current?.getTracks().forEach((t) => { t.enabled = false; t.stop(); }); } catch { /* ignore */ }
    try { micStreamRef.current?.getAudioTracks().forEach((t) => { t.enabled = false; t.stop(); }); } catch { /* ignore */ }
    try { micSourceRef.current?.disconnect(); } catch { /* ignore */ }
    const cleanup = cleanupRef.current;
    if (cleanup) { cleanupRef.current = null; cleanup(); }
    // Fire-and-forget the end/leave request so the call UI closes immediately (keepalive survives unmount).
    if (c) {
      try {
        void fetch(`/api/v1/realtime/calls/${encodeURIComponent(c.id)}/end`, {
          method: "POST", credentials: "same-origin", keepalive: true,
        }).catch(() => {});
      } catch { /* ignore */ }
    }
    setEnding(false);
    onEnded?.();
    onClose?.();
  }

  async function changeVoice(value: string) {
    const c = callRef.current;
    if (!c || endedRef.current) return;
    const [provider, ...rest] = value.split("::");
    const voice = rest.join("::");
    const optimistic = { ...c, voiceProvider: provider || "auto", voiceId: voice || "" };
    // Reflect the chosen voice immediately; the server resolves/normalizes it in the response.
    callRef.current = optimistic;
    setCall((cur) => cur ? { ...cur, voiceProvider: optimistic.voiceProvider, voiceId: optimistic.voiceId } : cur);
    try {
      const res = await api<{ call: CallInfo }>(`/api/v1/realtime/calls/${c.id}`, {
        method: "PATCH",
        body: JSON.stringify({ voiceProvider: provider || "auto", voice: voice || "" }),
      });
      callRef.current = { ...callRef.current, ...res.call } as CallInfo;
      setCall((cur) => cur ? { ...cur, ...res.call } : res.call);
    } catch (e) {
      callRef.current = { ...callRef.current, voiceProvider: c.voiceProvider, voiceId: c.voiceId } as CallInfo;
      setCall((cur) => cur ? { ...cur, voiceProvider: c.voiceProvider, voiceId: c.voiceId } : cur);
      setError(errMessage(e));
    }
  }

  const defaultVoiceValue = useMemo(() => {
    if (!defaultVoice?.provider || !defaultVoice?.voice) return "";
    return `${defaultVoice.provider}::${defaultVoice.voice}`;
  }, [defaultVoice]);
  const voiceValue = useMemo(() => {
    if (!call) return "";
    if (!call.voiceProvider || !call.voiceId) return "";
    const current = `${call.voiceProvider}::${call.voiceId}`;
    // The voice configured in Voice Models is shown/selected as the call's default option.
    return defaultVoiceValue && current === defaultVoiceValue ? "" : current;
  }, [call, defaultVoiceValue]);
  const voiceOptions = useMemo(() => {
    const defaultMatch = defaultVoice ? voices.find((v) => v.provider === defaultVoice.provider && v.id === defaultVoice.voice) : null;
    const defaultLabel = defaultVoiceValue
      ? `默认音色（${defaultMatch?.label || `${defaultVoice?.provider} · ${defaultVoice?.voice}`}）`
      : "跟随默认（自动）";
    const list: Array<{ value: string; label: string }> = [{ value: "", label: defaultLabel }];
    for (const v of voices) list.push({ value: `${v.provider}::${v.id}`, label: `${v.provider} · ${v.label}` });
    if (call && call.voiceProvider && voiceValue && !list.some((o) => o.value === voiceValue)) {
      list.push({ value: voiceValue, label: `${call.voiceProvider} · ${call.voiceId || "默认音色"}` });
    }
    return list;
  }, [call, defaultVoice, defaultVoiceValue, voiceValue, voices]);

  const humanOnly = scope === "group" && !!call && !call.agentId;
  const meetingStatus = participants.filter(p => p.status === "active").length > 1 ? "会议进行中" : "等待其他成员加入";
  const displayAgent = agentName || "Agent";
  const statusText = ended ? `通话已结束${endingReason ? `（${endingReason === "user_hangup" ? "手动挂断" : endingReason === "idle_timeout" ? "空闲超时" : endingReason === "max_duration" ? "达到时长上限" : endingReason}）` : ""}` : stageLabel(stage, listening);
  const speakingReply = speakingAgent?.replyId
    ? turns.flatMap((t) => t.replies || []).find((r) => r.id === speakingAgent.replyId)
    : null;
  const speakingAgentName = ended
    ? ""
    : (scope === "chat"
      ? (speakingAgent ? displayAgent : "")
      : (speakingAgent?.agentName || speakingReply?.agentName || ""));
  const headerHint = humanOnly && initialized && !ended ? meetingStatus : speakingAgentName ? `正在语音回复：${speakingAgentName}` : statusText;
  const transportLabel = transport === "websocket" ? "WebSocket" : transport === "http" ? "HTTP 降级" : "连接中";

  return (
    <div className="call-overlay" role="dialog" aria-label="实时通话">
      <section className={`call-panel${!cameraOn ? " voice-mode" : ""}`}>
        <header className="call-header">
          <div className="call-title">
            <b>实时通话 · {displayAgent}</b>
            <span className={`badge ${transport === "http" ? "warn" : ""}`}>{transportLabel}</span>
            {initialized && !cameraOn && !ended && <span className="tag">语音模式</span>}
            {recordingActive && <span className="badge error">● 录制中</span>}
          </div>
          <div className="call-header-right">
            <span className="muted small call-header-hint">{fmtTime(elapsed)} · {headerHint}</span>
            {ended ? (
              <button type="button" className="primary small-btn" onClick={onClose}>关闭</button>
            ) : (
              <button type="button" className="danger small-btn" onClick={() => void hangup()} disabled={ending}>{ending ? "挂断中…" : "挂断"}</button>
            )}
          </div>
        </header>

        {error && (
          <div className="banner error">
            <span>{error}</span>
            {httpsHint && <a className="button-link call-https-link" href={httpsHint}>打开 HTTPS 地址</a>}
            <button className="small-btn" type="button" onClick={() => setError("")}>关闭</button>
          </div>
        )}
        {warnings.map((w, i) => <div className="banner warn" key={`${i}:${w}`}>{w}</div>)}
        {initialized && !ended && (wakeState === "unsupported" || wakeState === "failed") && (
          <div className="banner warn">
            {wakeState === "unsupported"
              ? "当前浏览器不支持屏幕常亮，手机自动熄屏会暂停麦克风和语音播放。请调高系统自动锁屏时间，或使用支持屏幕常亮（Wake Lock）的浏览器。"
              : "屏幕常亮未生效：请点击“开启屏幕常亮”授权，或调高系统自动锁屏时间；熄屏会暂停通话。"}
          </div>
        )}

        {cameraOn ? (
          <div className="call-stage">
            <video ref={videoRef} className={`call-video${facingMode === "user" ? " mirrored" : ""}`} autoPlay muted playsInline />
            {!ended && (
              <div className="call-stage-overlay">
                <span className={`call-listen-dot${listening ? " active" : ""}`} />
                <span>{humanOnly ? meetingStatus : listening ? "正在聆听，说话结束后自动发送" : statusText}</span>
                <div className="call-level" title="输入音量"><span style={{ width: `${Math.min(100, Math.round(audioLevel * 100))}%` }} /></div>
              </div>
            )}
          </div>
        ) : (
          <div className={`call-stage call-voice-stage${ended ? " ended" : ""}`}>
            <div className="call-voice-mode-info">
              <span className="call-voice-icon" aria-hidden="true">🎙</span>
              <div className="call-voice-text">
                <b>{ended ? "通话已结束" : initialized ? "语音通话模式" : "正在准备麦克风…"}</b>
                {!ended && <div className="muted small">{humanOnly ? meetingStatus : listening ? "正在聆听，说话结束后自动发送" : statusText}</div>}
              </div>
              {!ended && (
                <div className="call-level" title="输入音量"><span style={{ width: `${Math.min(100, Math.round(audioLevel * 100))}%` }} /></div>
              )}
            </div>
          </div>
        )}

        {participants.filter((p) => p.status === "active").length > 1 && (
          <div className="call-participants">
            {participants.filter((p) => p.status === "active").map((p) => (
              <span key={p.userId} className="call-participant-chip">
                {p.userId === currentUserId ? "你" : p.userName}{p.role === "owner" ? " · 发起人" : ""}{p.cameraEnabled ? " · 视频" : ""}
              </span>
            ))}
          </div>
        )}
        {Object.keys(peerFrames).length > 0 && (
          <div className="call-peers">
            {Object.entries(peerFrames).map(([uid, f]) => (
              <div key={uid} className="call-peer">
                <img src={f.dataUrl} alt={`${f.userName} 画面`} />
                <span>{f.userName}</span>
              </div>
            ))}
          </div>
        )}

        {!ended && (
          <div className="call-controls">
            <button type="button" className={muted ? "active" : ""} onClick={() => void toggleMic()}>{muted ? "取消静音" : "静音麦克风"}</button>
            <button type="button" className={wakeState === "active" ? "active" : ""} onClick={() => void acquireWakeLock()} disabled={wakeState === "unsupported"}>{wakeState === "active" ? "屏幕常亮已开启" : "开启屏幕常亮"}</button>
            <button type="button" className={cameraOn ? "active" : ""} onClick={() => void toggleCamera()}>{cameraOn ? "关闭摄像头" : "开启摄像头"}</button>
            <button type="button" onClick={() => void switchCamera()} disabled={!cameraOn} title="切换前置/后置摄像头">切换摄像头</button>
            {!humanOnly && <>
            <button type="button" className={speakMuted ? "active" : ""} onClick={toggleSpeakMuted}>{speakMuted ? "恢复播报" : "停止播报"}</button>
            <button type="button" onClick={() => void lookNow()} disabled={!cameraOn}>看当前画面</button>
            <label className="call-voice-select">音色
              <select value={voiceOptions.some((o) => o.value === voiceValue) ? voiceValue : ""} onChange={(e) => void changeVoice(e.target.value)}>
                {voiceOptions.map((o) => <option key={o.value || "auto"} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            </>}
            {call?.recordingEnabled && !recordingStopped && (
              <button type="button" className="danger small-btn" onClick={() => void stopRecordingManually()} disabled={!recordingActive}>停止录制</button>
            )}
          </div>
        )}

        <div className="call-transcript" ref={transcriptRef}>
          {turns.map((t) => (
            <div key={t.id} className="call-turn">
              {t.userText && <div className="call-bubble user"><span className="call-who">{t.userId && currentUserId && t.userId === currentUserId ? "你" : (t.userName || "你")}</span><RichText text={t.userText} /></div>}
              {t.replies && t.replies.length > 0 ? t.replies.map((r) => {
                const speaking = !!speakingAgent && (
                  (!!speakingAgent.replyId && speakingAgent.replyId === r.id) ||
                  (!speakingAgent.replyId && !!speakingAgent.agentId && speakingAgent.agentId === r.agentId)
                );
                return (
                  <div key={`${t.id}:${r.id}`} className="call-bubble ai">
                    <span className="call-who">
                      {r.agentName || displayAgent}
                      {speaking && <span className="call-speaking-icon" title="正在语音回复" aria-label="正在语音回复">🔊</span>}
                    </span>
                    {r.text ? <RichText text={r.text} /> : r.status === "streaming" ? <div className="muted">等待智能体响应…</div> : null}
                    {(r.status === "aborted" || t.status === "aborted") && <div className="muted small">已打断</div>}
                    {(r.status === "error" || r.error) && <div className="chat-error">{r.error || "回复失败"}</div>}
                  </div>
                );
              }) : (
                (t.assistantText || t.status === "streaming" || t.status === "error" || t.error) && (
                  <div className="call-bubble ai">
                    <span className="call-who">
                      {displayAgent}
                      {!!speakingAgent && speakingAgent.turnId === t.id && <span className="call-speaking-icon" title="正在语音回复" aria-label="正在语音回复">🔊</span>}
                    </span>
                    {t.assistantText ? <RichText text={t.assistantText} /> : t.status === "streaming" ? <div className="muted">等待智能体响应…</div> : null}
                    {t.status === "aborted" && <div className="muted small">已打断</div>}
                    {(t.status === "error" || t.error) && <div className="chat-error">{t.error || "回复失败"}</div>}
                  </div>
                )
              )}
            </div>
          ))}
          {scope === "group" && initialized && !ended && transport === "http" && <div className="banner error">会议连接中断，正在重连，成员音视频暂不可用。</div>}
          {!humanOnly && !turns.length && initialized && !ended && (
            <div className="muted small" style={{ padding: "6px 2px" }}>可以直接开始说话；Agent 回复会同时显示文字并语音播报。说话打断会中止当前回复。</div>
          )}
        </div>

        {recordings.length > 0 && (
          <div className="call-recordings">
            <b className="small">已保存的通话录音/录像</b>
            {recordings.map((r) => (
              <a key={r.id} href={r.downloadUrl} target="_blank" rel="noreferrer">{r.mime.includes("video") ? "通话录像" : "通话录音"} · {(r.size / 1024 / 1024).toFixed(1)} MB</a>
            ))}
          </div>
        )}
        {ended && error && <div className="banner error">{error}</div>}
      </section>
    </div>
  );
}
