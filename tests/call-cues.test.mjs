import assert from 'node:assert/strict';
import test from 'node:test';
import { cueSamples, defaultReplyLevel, replyLevel } from '../apps/web/src/callCues.ts';

const rms = data => Math.sqrt(data.reduce((sum, x) => sum + x*x, 0) / data.length);
const crossings = data => data.reduce((n, x, i) => n + Number(x > 0 && data[i-1] <= 0), 0);

for (const rate of [16000, 44100, 48000]) {
  test(`call cues follow active voice level at ${rate} Hz`, () => {
    const voice = new Float32Array(rate);
    const buffer = { sampleRate: rate, numberOfChannels: 1, getChannelData: () => voice };
    assert.equal(replyLevel(buffer, defaultReplyLevel), defaultReplyLevel);
    for (const amplitude of [0.08, 0.2, 0.6]) {
      const active = voice.subarray(0, rate / 2);
      for (let i = 0; i < active.length; i++) active[i] = amplitude * Math.sin(2*Math.PI*200*i/rate);
      const level = replyLevel(buffer, defaultReplyLevel);
      assert.ok(Math.abs(level - Math.min(0.28, rms(active))) < 1e-5);
      const high = cueSamples('recognized', rate, level);
      const low = cueSamples('finished', rate, level);
      const first = low.slice(0, Math.round(rate * 0.125));
      const second = low.slice(Math.round(rate * 0.19));
      assert.equal(rms(low.slice(first.length, low.length - second.length)), 0);
      for (const pulse of [high, first, second]) {
        assert.ok(Math.abs(rms(pulse) - level) < 1e-5);
        assert.ok(pulse.every(x => Math.abs(x) < 1));
      }
      assert.ok(crossings(high)/0.17 > 1000);
      assert.ok(crossings(first)/0.125 < 650);
      assert.ok(crossings(second)/0.16 < 450);
    }
  });
}
