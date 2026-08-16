import type { EarconSound } from "@voice-agent/core";

/**
 * Earcons are synthesized on the fly with Web Audio oscillators rather
 * than shipped as audio assets — no files to source/host, and it keeps
 * duration/pitch trivially tunable. Each is routed through its own
 * GainNode straight to `destination`, entirely separate from the speech
 * playback worklet node, so an earcon can never clobber or get clobbered
 * by in-flight speech — it just layers additively.
 */
export function playEarcon(ctx: AudioContext, destination: AudioNode, sound: EarconSound): void {
  const now = ctx.currentTime;
  switch (sound) {
    case "listening":
      tone(ctx, destination, { freq: 660, duration: 0.15, peak: 0.07, startAt: now });
      break;
    case "accepted":
      tone(ctx, destination, { freq: 880, duration: 0.08, peak: 0.09, startAt: now });
      break;
    case "ready":
      tone(ctx, destination, { freq: 880, duration: 0.09, peak: 0.09, startAt: now });
      tone(ctx, destination, { freq: 1318.5, duration: 0.12, peak: 0.09, startAt: now + 0.09 });
      break;
    case "failed":
      sweep(ctx, destination, { fromFreq: 500, toFreq: 220, duration: 0.35, peak: 0.11, startAt: now });
      break;
  }
}

function tone(
  ctx: AudioContext,
  destination: AudioNode,
  opts: { freq: number; duration: number; peak: number; startAt: number },
): void {
  const { freq, duration, peak, startAt } = opts;
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.value = freq;

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, startAt);
  gain.gain.linearRampToValueAtTime(peak, startAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

  osc.connect(gain).connect(destination);
  osc.start(startAt);
  osc.stop(startAt + duration + 0.02);
}

function sweep(
  ctx: AudioContext,
  destination: AudioNode,
  opts: { fromFreq: number; toFreq: number; duration: number; peak: number; startAt: number },
): void {
  const { fromFreq, toFreq, duration, peak, startAt } = opts;
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(fromFreq, startAt);
  osc.frequency.exponentialRampToValueAtTime(toFreq, startAt + duration);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, startAt);
  gain.gain.linearRampToValueAtTime(peak, startAt + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

  osc.connect(gain).connect(destination);
  osc.start(startAt);
  osc.stop(startAt + duration + 0.02);
}
