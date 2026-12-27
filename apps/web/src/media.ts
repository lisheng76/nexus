import { useSyncExternalStore } from "react";
import { cleanSpeechText, splitSpeechChunks } from "./speech-text";
export { cleanSpeechText, splitSpeechChunks } from "./speech-text";

export type SpeechStatus = "idle" | "loading" | "playing" | "paused";
export interface SpeechSnapshot {
  key: string | null;
  status: SpeechStatus;
}

type SpeechRun = {
  key: string;
  token: number;
  chunks: string[];
  controller: AbortController;
  bufferPromises: Map<number, Promise<AudioBuffer>>;
  index: number;
  offset: number;
  source: AudioBufferSourceNode | null;
  startedAt: number;
  duration: number;
  status: "loading" | "playing" | "paused";
  endResolver: (() => void) | null;
};

let audioCtx: AudioContext | null = null;
let audioCtxResume: Promise<void> | null = null;
let activeRun: SpeechRun | null = null;
let generation = 0;
let snapshot: SpeechSnapshot = { key: null, status: "idle" };
const listeners = new Set<() => void>();

function setSnapshot(next: SpeechSnapshot): void {
  snapshot = next;
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useSpeechState(): SpeechSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!audioCtx) {
    const Ctx = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    try { audioCtx = new Ctx(); } catch { return null; }
  }
  return audioCtx;
}

/**
 * Must be called synchronously inside the user's click gesture. Resumes the shared
 * AudioContext and starts a one-sample silent buffer so later BufferSource playback
 * (after async TTS synthesis) is still allowed by browser autoplay policies.
 */
function unlockAudio(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state !== "running") {
      audioCtxResume = ctx.resume().catch(() => {});
      void audioCtxResume;
    }
    const buffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
  } catch { /* ignore unlock errors */ }
}

async function ensureContextRunning(ctx: AudioContext): Promise<void> {
  if (ctx.state === "running") return;
  try {
    if (audioCtxResume) await audioCtxResume;
    if ((ctx.state as string) !== "running") await ctx.resume();
  } catch { /* playback will surface any real error */ }
}

function decodeAudio(ctx: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (buffer: AudioBuffer) => { if (!settled) { settled = true; resolve(buffer); } };
    const fail = (e: unknown) => { if (!settled) { settled = true; reject(e instanceof Error ? e : new Error(String(e))); } };
    try {
      const maybe = ctx.decodeAudioData(data, ok, fail);
      if (maybe && typeof (maybe as Promise<AudioBuffer>).then === "function") {
        (maybe as Promise<AudioBuffer>).then(ok, fail);
      }
    } catch (e) { fail(e); }
  });
}

function stopSource(run: SpeechRun): void {
  const source = run.source;
  run.source = null;
  const resolve = run.endResolver;
  run.endResolver = null;
  if (source) {
    try { source.onended = null; } catch { /* ignore */ }
    try { source.stop(); } catch { /* ignore */ }
  }
  if (resolve) { try { resolve(); } catch { /* ignore */ } }
}

function pauseCurrentSource(run: SpeechRun): void {
  const ctx = getAudioContext();
  if (run.source && ctx) {
    const elapsed = Math.max(0, ctx.currentTime - run.startedAt);
    run.offset = Math.max(0, Math.min(run.offset + elapsed, run.duration || Number.POSITIVE_INFINITY));
  }
  stopSource(run);
}

function stopAll(): void {
  generation++;
  const run = activeRun;
  activeRun = null;
  if (run) {
    try { run.controller.abort(); } catch { /* ignore */ }
    stopSource(run);
  }
  setSnapshot({ key: null, status: "idle" });
}

function getBuffer(run: SpeechRun, index: number): Promise<AudioBuffer> {
  let pending = run.bufferPromises.get(index);
  if (!pending) {
    pending = (async () => {
      const res = await fetch("/api/v1/tts/synthesize", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: run.chunks[index] }),
        signal: run.controller.signal,
      });
      if (!res.ok) {
        let message = `TTS HTTP ${res.status}`;
        try {
          const j = await res.json();
          message = j?.error?.message || message;
        } catch { /* ignore */ }
        throw new Error(message);
      }
      const blob = await res.blob();
      const ctx = getAudioContext();
      if (!ctx) throw new Error("当前浏览器不支持音频播放");
      await ensureContextRunning(ctx);
      return await decodeAudio(ctx, await blob.arrayBuffer());
    })();
    run.bufferPromises.set(index, pending);
  }
  return pending;
}

function playBuffer(run: SpeechRun, buffer: AudioBuffer, offset: number): Promise<void> {
  const ctx = getAudioContext();
  if (!ctx) return Promise.reject(new Error("当前浏览器不支持音频播放"));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (run.endResolver === settle) run.endResolver = null;
      resolve();
    };
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    run.source = source;
    run.offset = offset;
    run.startedAt = ctx.currentTime;
    run.duration = buffer.duration;
    run.endResolver = settle;
    source.onended = () => {
      if (run.source === source) run.source = null;
      settle();
    };
    const safeOffset = Math.max(0, Math.min(offset, Math.max(0, buffer.duration - 0.001)));
    try {
      source.start(0, safeOffset);
    } catch (e) {
      run.source = null;
      settle();
      reject(e);
    }
  });
}

function isPaused(run: SpeechRun): boolean {
  return run.status === "paused";
}

async function playRun(run: SpeechRun): Promise<void> {
  try {
    const startIndex = run.index;
    const startOffset = run.offset;
    for (let i = startIndex; i < run.chunks.length; i++) {
      if (activeRun !== run || run.token !== generation) return;
      const buffer = await getBuffer(run, i);
      if (activeRun !== run || run.token !== generation) return;
      if (isPaused(run)) return;
      if (i + 1 < run.chunks.length) void getBuffer(run, i + 1).catch(() => {});
      const offset = i === startIndex ? startOffset : 0;
      run.index = i;
      run.offset = offset;
      run.status = "playing";
      if (snapshot.key !== run.key || snapshot.status !== "playing") setSnapshot({ key: run.key, status: "playing" });
      await playBuffer(run, buffer, offset);
      if (activeRun !== run || run.token !== generation) return;
      if (isPaused(run)) return;
      run.index = i + 1;
      run.offset = 0;
    }
    if (activeRun === run && run.token === generation) stopAll();
  } catch (e) {
    if (activeRun === run && run.token === generation) {
      stopAll();
      throw e;
    }
  }
}

async function startSpeech(key: string, text: string): Promise<void> {
  const cleaned = cleanSpeechText(text);
  if (!cleaned) return;
  const chunks = splitSpeechChunks(cleaned);
  if (!chunks.length) return;
  generation++;
  const token = generation;
  const prev = activeRun;
  activeRun = null;
  if (prev) {
    try { prev.controller.abort(); } catch { /* ignore */ }
    stopSource(prev);
  }
  const run: SpeechRun = {
    key, token, chunks, controller: new AbortController(), bufferPromises: new Map(),
    index: 0, offset: 0, source: null, startedAt: 0, duration: 0, status: "loading", endResolver: null,
  };
  activeRun = run;
  setSnapshot({ key, status: "loading" });
  await playRun(run);
}

/**
 * Speaker toggle:
 * - idle/another message -> synthesize & play
 * - playing/loading same message -> pause (stop sound), status becomes "paused" (muted icon)
 * - paused same message -> resume playback from where it stopped (speaker icon restored)
 */
export async function toggleSpeech(key: string, text: string): Promise<void> {
  unlockAudio();
  if (!cleanSpeechText(text)) return;
  if (snapshot.key === key) {
    if (snapshot.status === "playing" || snapshot.status === "loading") {
      if (snapshot.status === "loading") {
        // Cancel an in-flight synthesis; keep the key so a second click can retry.
        generation++;
        const run = activeRun;
        activeRun = null;
        if (run) {
          try { run.controller.abort(); } catch { /* ignore */ }
          stopSource(run);
        }
        setSnapshot({ key, status: "paused" });
        return;
      }
      const run = activeRun;
      if (run) {
        run.status = "paused";
        pauseCurrentSource(run);
      }
      setSnapshot({ key, status: "paused" });
      return;
    }
    if (snapshot.status === "paused") {
      const run = activeRun;
      if (run && run.key === key) {
        run.status = "playing";
        setSnapshot({ key, status: "playing" });
        await playRun(run);
        return;
      }
      await startSpeech(key, text);
      return;
    }
  }
  await startSpeech(key, text);
}

/** Stop any playing speech (e.g. when switching conversations). */
export function stopSpeech(): void {
  if (snapshot.status !== "idle") stopAll();
}

export function blocksPlainText(blocks: any[]): string {
  return (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b && b.type === "text")
    .map((b) => String(b.text || ""))
    .join("\n")
    .trim();
}

export function blocksSpeechText(blocks: any[]): string {
  return cleanSpeechText(blocksPlainText(blocks));
}
