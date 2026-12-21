import { useSyncExternalStore } from "react";

export type SpeechStatus = "idle" | "loading" | "playing" | "paused";
export interface SpeechSnapshot {
  key: string | null;
  status: SpeechStatus;
}

let currentAudio: HTMLAudioElement | null = null;
let currentUrl = "";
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

function clearAudio(): void {
  if (currentAudio) {
    try {
      currentAudio.onended = null;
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
  clearAudio();
  setSnapshot({ key: null, status: "idle" });
}

async function startSpeech(key: string, text: string): Promise<void> {
  const t = String(text || "").trim();
  if (!t) return;
  generation++;
  const token = generation;
  clearAudio();
  setSnapshot({ key, status: "loading" });
  const res = await fetch("/api/v1/tts/synthesize", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: t.slice(0, 4000) }),
  });
  if (token !== generation) return;
  if (!res.ok) {
    let message = `TTS HTTP ${res.status}`;
    try {
      const j = await res.json();
      message = j?.error?.message || message;
    } catch { /* ignore */ }
    setSnapshot({ key: null, status: "idle" });
    throw new Error(message);
  }
  const blob = await res.blob();
  if (token !== generation) return;
  const url = URL.createObjectURL(blob);
  if (token !== generation) { URL.revokeObjectURL(url); return; }
  currentUrl = url;
  const audio = new Audio(url);
  currentAudio = audio;
  audio.onended = () => {
    if (token === generation) stopAll();
  };
  try {
    await audio.play();
  } catch (e) {
    if (token === generation) stopAll();
    throw e;
  }
  if (token !== generation) {
    try { audio.pause(); } catch { /* ignore */ }
    return;
  }
  setSnapshot({ key, status: "playing" });
}

/**
 * Speaker toggle:
 * - idle/another message -> synthesize & play
 * - playing/loading same message -> pause (stop sound), status becomes "paused" (muted icon)
 * - paused same message -> resume playback from where it stopped (speaker icon restored)
 */
export async function toggleSpeech(key: string, text: string): Promise<void> {
  if (!String(text || "").trim()) return;
  if (snapshot.key === key) {
    if (snapshot.status === "playing" || snapshot.status === "loading") {
      if (snapshot.status === "loading") {
        // Cancel an in-flight synthesis; keep the key so a second click can retry.
        generation++;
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
