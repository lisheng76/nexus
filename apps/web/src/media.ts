let currentAudio: HTMLAudioElement | null = null;
let currentUrl = "";

export async function speakText(text: string): Promise<void> {
  const t = String(text || "").trim();
  if (!t) return;
  try {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
      currentUrl = "";
    }
  } catch { /* ignore */ }
  const res = await fetch("/api/v1/tts/synthesize", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: t.slice(0, 4000) }),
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
  currentUrl = URL.createObjectURL(blob);
  currentAudio = new Audio(currentUrl);
  await currentAudio.play();
}

export function blocksPlainText(blocks: any[]): string {
  return (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b && b.type === "text")
    .map((b) => String(b.text || ""))
    .join("\n")
    .trim();
}
