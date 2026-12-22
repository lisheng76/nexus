import { useSyncExternalStore } from "react";
import { cleanSpeechText, splitSpeechChunks } from "./speech-text";
export { cleanSpeechText, splitSpeechChunks } from "./speech-text";

export type SpeechStatus = "idle" | "loading" | "playing" | "paused";
export interface SpeechSnapshot {
  key: string | null;
  status: SpeechStatus;
}

let currentAudio: HTMLAudioElement | null = null;
let currentUrl = "";
let pendingEnd: (() => void) | null = null;
let activeController: AbortController | null = null;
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

function abortFetch(): void {
  if (activeController) {
    try { activeController.abort(); } catch { /* ignore */ }
    activeController = null;
  }
}

function clearAudio(): void {
  if (pendingEnd) {
    const resolve = pendingEnd;
    pendingEnd = null;
    try { resolve(); } catch { /* ignore */ }
  }
  if (currentAudio) {
    try {
      currentAudio.onended = null;
      currentAudio.onerror = null;
      currentAudio.pause();
    } catch { /* ignore */ }
    currentAudio = null;
  }
  if (currentUrl) {
    try { URL.revokeObjectURL(currentUrl); } catch { /* ignore */ }
    currentUrl = "";
  }
}

function stopAll(): void {
  generation++;
  abortFetch();
  clearAudio();
  setSnapshot({ key: null, status: "idle" });
}

async function startSpeech(key: string, text: string): Promise<void> {
  const cleaned = cleanSpeechText(text);
  if (!cleaned) return;
  const chunks = splitSpeechChunks(cleaned);
  if (!chunks.length) return;
  generation++;
  const token = generation;
  abortFetch();
  clearAudio();
  const controller = new AbortController();
  activeController = controller;
  setSnapshot({ key, status: "loading" });

  const blobCache = new Map<number, Promise<Blob>>();
  const getBlob = (index: number): Promise<Blob> => {
    let pending = blobCache.get(index);
    if (!pending) {
      pending = (async () => {
        const res = await fetch("/api/v1/tts/synthesize", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: chunks[index] }),
          signal: controller.signal,
        });
        if (!res.ok) {
          let message = `TTS HTTP ${res.status}`;
          try {
            const j = await res.json();
            message = j?.error?.message || message;
          } catch { /* ignore */ }
          throw new Error(message);
        }
        return await res.blob();
      })();
      blobCache.set(index, pending);
    }
    return pending;
  };

  try {
    let started = false;
    for (let i = 0; i < chunks.length; i++) {
      if (token !== generation) return;
      const blobPromise = getBlob(i);
      if (i === 0 && chunks.length > 1) getBlob(1).catch(() => {});
      let blob: Blob;
      try {
        blob = await blobPromise;
      } catch (e) {
        if (token !== generation) return;
        throw e;
      }
      if (token !== generation) return;
      if (i + 2 < chunks.length) getBlob(i + 2).catch(() => {});
      const url = URL.createObjectURL(blob);
      if (token !== generation) { URL.revokeObjectURL(url); return; }
      currentUrl = url;
      const audio = new Audio(url);
      currentAudio = audio;
      let resolveEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => { resolveEnded = resolve; });
      const finish = () => {
        if (pendingEnd === finish) pendingEnd = null;
        resolveEnded();
      };
      pendingEnd = finish;
      audio.onended = finish;
      audio.onerror = finish;
      try {
        await audio.play();
      } catch (e) {
        if (pendingEnd === finish) pendingEnd = null;
        if (token === generation) throw e;
        return;
      }
      if (token !== generation) {
        try { audio.pause(); } catch { /* ignore */ }
        return;
      }
      if (!started) {
        started = true;
        setSnapshot({ key, status: "playing" });
      }
      await ended;
      if (pendingEnd === finish) pendingEnd = null;
      if (token !== generation) return;
      if (currentAudio === audio) {
        try { audio.onended = null; audio.onerror = null; } catch { /* ignore */ }
        currentAudio = null;
      }
      if (currentUrl === url) {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        currentUrl = "";
      }
    }
    if (token === generation) stopAll();
  } catch (e) {
    if (token === generation) stopAll();
    throw e;
  }
}

/**
 * Speaker toggle:
 * - idle/another message -> synthesize & play
 * - playing/loading same message -> pause (stop sound), status becomes "paused" (muted icon)
 * - paused same message -> resume playback from where it stopped (speaker icon restored)
 */
export async function toggleSpeech(key: string, text: string): Promise<void> {
  if (!cleanSpeechText(text)) return;
  if (snapshot.key === key) {
    if (snapshot.status === "playing" || snapshot.status === "loading") {
      if (snapshot.status === "loading") {
        // Cancel an in-flight synthesis; keep the key so a second click can retry.
        generation++;
        abortFetch();
        clearAudio();
        setSnapshot({ key, status: "paused" });
        return;
      }
      if (currentAudio && !currentAudio.paused) {
        currentAudio.pause();
        setSnapshot({ key, status: "paused" });
        return;
      }
      setSnapshot({ key, status: "paused" });
      return;
    }
    if (snapshot.status === "paused") {
      if (currentAudio) {
        try {
          if (currentAudio.ended) currentAudio.currentTime = 0;
          await currentAudio.play();
        } catch (e) {
          stopAll();
          throw e;
        }
        setSnapshot({ key, status: "playing" });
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
