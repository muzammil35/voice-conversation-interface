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
  onAudioChunk(chunk: AudioChunk): void;
}
