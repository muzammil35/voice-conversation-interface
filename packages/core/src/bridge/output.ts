import type { AudioChunk } from "../types";

export type BridgeState = "idle" | "listening" | "thinking" | "speaking" | "paused";
export type EarconSound = "listening" | "accepted" | "ready" | "failed";

export interface TranscriptDelta {
  speaker: "user" | "assistant";
  text: string;
  final: boolean;
}

/**
 * Everything the bridge emits outward. Implemented by a recording fake in
 * tests, and later by the WS server (real audio playback / transcript push
 * to the browser). Swapping the implementation never touches bridge.ts.
 */
export interface BridgeOutput {
  onStateChange(state: BridgeState): void;
  onTranscriptDelta(delta: TranscriptDelta): void;
  onEarcon(sound: EarconSound): void;
  /** Returns a sequence number identifying this chunk, correlated against a
   * later waitForPlayback(seq, ...) call for the same chunk. */
  onAudioChunk(chunk: AudioChunk): number;
  /**
   * Resolves once the chunk identified by `seq` (as returned from
   * onAudioChunk) has been confirmed actually played on the client, or once
   * `timeoutMs` elapses without confirmation, whichever comes first — this
   * is what lets Bridge.paceForPlayback track real playback instead of
   * guessing it from byte length alone (see that method's doc comment for
   * why an accurate guess isn't good enough). An implementation with no real
   * ack channel (e.g. RecordingOutput in tests) can just resolve after
   * timeoutMs unconditionally, which reproduces the old sleep-based
   * estimate exactly.
   */
  waitForPlayback(seq: number, timeoutMs: number): Promise<void>;
}
