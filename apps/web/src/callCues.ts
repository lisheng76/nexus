export const defaultReplyLevel = 0.14;

// Measure active speech in 20 ms frames so pauses don't lower the cue level.
export function replyLevel(buffer: AudioBuffer, previous: number) {
  const frame = Math.round(buffer.sampleRate * 0.02);
  const powers: number[] = [];
  let peak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i += frame) {
      const end = Math.min(data.length, i + frame);
      let power = 0;
      for (let j = i; j < end; j++) power += data[j] * data[j];
      power /= end - i;
      powers.push(power);
      peak = Math.max(peak, power);
    }
  }
  if (peak < 0.0001) return previous;
  let total = 0, count = 0;
  for (const power of powers) {
    if (power >= peak * 0.01) { total += power; count++; }
  }
  return Math.min(0.28, Math.sqrt(total / count));
}

export function cueSamples(kind: "recognized" | "finished", rate: number, level: number) {
  const samples = new Float32Array(Math.round(rate * (kind === "recognized" ? 0.17 : 0.35)));
  function pulse(start: number, duration: number, frequency: number, overtone: number) {
    const offset = Math.round(start * rate);
    const length = Math.round(duration * rate);
    let power = 0;
    for (let i = 0; i < length; i++) {
      const t = i / rate;
      const phase = 2 * Math.PI * t * frequency;
      // Rounded attack and a fading overtone give the strike a soft bell timbre.
      const fade = Math.min(1, t / 0.011, (duration - t) / 0.05);
      const envelope = Math.sin(fade * Math.PI / 2) ** 2 * Math.exp(-1.45 * t / duration);
      const value = envelope * (Math.sin(phase) + 0.18 * Math.exp(-32 * t) * Math.sin(overtone * phase));
      samples[offset + i] = value;
      power += value * value;
    }
    const scale = level / Math.sqrt(power / length);
    for (let i = 0; i < length; i++) samples[offset + i] *= scale;
  }
  if (kind === "recognized") {
    pulse(0, 0.17, 1046.5, 2.01);
  } else {
    // Independent envelopes keep the second pulse as audible as the first.
    pulse(0, 0.125, 587.33, 3);
    pulse(0.19, 0.16, 392, 3);
  }
  return samples;
}
