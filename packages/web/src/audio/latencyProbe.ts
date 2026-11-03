import { SAMPLE_RATE } from "./constants";

// Barge-in latency instrumentation. Replaces the old temporary per-frame
// [vad-debug] logging (removed in 05ed9ed), which only covered the detection
// step and was read off the console by hand. Every trial is split into
// stages on one clock (main-thread performance.now()), so each number says
// exactly which part of the path it covers:
//
//   speechStart  Silero's first speech-classified frame (onSpeechStart)
//   onset        Silero confirms real speech (onSpeechRealStart) -> flush sent
//   silenced     playback worklet reports the first all-silent render quantum
//                after the flush (round trip back to the main thread included,
//                so this is an upper bound on the worklet-side cutoff)
//
// Not directly measurable from here, so added as estimates:
// - the audio inside the first speech frame was already being spoken for up
//   to one VAD frame before Silero scored it (VAD_FRAME_MS)
// - the output path after the worklet (ctx.baseLatency + ctx.outputLatency).
//   Playback goes through an <audio> element (see playbackAudioElRef), which
//   can add buffering these two fields don't report, so treat it as a floor.
// Mic input latency isn't covered at all — browsers don't expose it reliably.
// The real end-to-end check is still an acoustic loopback recording.

// Silero v5 scores 512-sample frames at 16 kHz.
const VAD_FRAME_MS = (512 / SAMPLE_RATE) * 1000;

export interface BargeInTrial {
  detectMs: number;
  cutoffMs: number;
  outputMs: number;
  totalMs: number;
}

export class BargeInLatencyProbe {
  readonly trials: BargeInTrial[] = [];
  private speechStartAt: number | null = null;
  private onsetAt: number | null = null;

  constructor(private ctx: AudioContext) {
    // Exposed so a session's trials can be copied out of the console
    // (`copy(__bargeInLatency)`) without adding UI for it.
    (globalThis as { __bargeInLatency?: BargeInTrial[] }).__bargeInLatency = this.trials;
  }

  markSpeechStart(): void {
    this.speechStartAt = performance.now();
  }

  markOnset(): void {
    this.onsetAt = this.speechStartAt === null ? null : performance.now();
  }

  markSilenced(): void {
    if (this.speechStartAt === null || this.onsetAt === null) return;
    const detectMs = this.onsetAt - this.speechStartAt;
    const cutoffMs = performance.now() - this.onsetAt;
    const outputMs = ((this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0)) * 1000;
    const totalMs = VAD_FRAME_MS + detectMs + cutoffMs + outputMs;
    this.speechStartAt = null;
    this.onsetAt = null;
    this.trials.push({ detectMs, cutoffMs, outputMs, totalMs });

    console.log(
      `[latency] trial ${this.trials.length}: detect ${detectMs.toFixed(1)}ms | cutoff ${cutoffMs.toFixed(1)}ms | ` +
        `output ~${outputMs.toFixed(1)}ms | est. speech->speaker ${totalMs.toFixed(1)}ms`,
    );
    const total = this.trials.map((t) => t.totalMs);
    const detect = this.trials.map((t) => t.detectMs);
    const cutoff = this.trials.map((t) => t.cutoffMs);
    console.log(
      `[latency] n=${this.trials.length} median/p90: detect ${fmt(detect)} | cutoff ${fmt(cutoff)} | total ${fmt(total)}`,
    );
  }
}

function fmt(values: number[]): string {
  return `${percentile(values, 50).toFixed(1)}/${percentile(values, 90).toFixed(1)}ms`;
}

// Nearest-rank percentile — fine for the handful-to-dozens of trials a
// manual barge-in session produces.
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}
