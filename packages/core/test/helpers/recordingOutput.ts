import type { BridgeOutput, BridgeState, EarconSound, TranscriptDelta } from "../../src/bridge/output";
import type { AudioChunk } from "../../src/types";

export class RecordingOutput implements BridgeOutput {
  states: BridgeState[] = [];
  transcript: TranscriptDelta[] = [];
  earcons: EarconSound[] = [];
  audioChunks: AudioChunk[] = [];

  onStateChange(state: BridgeState): void {
    this.states.push(state);
  }
  onTranscriptDelta(delta: TranscriptDelta): void {
    this.transcript.push(delta);
  }
  onEarcon(sound: EarconSound): void {
    this.earcons.push(sound);
  }
  onAudioChunk(chunk: AudioChunk): void {
    this.audioChunks.push(chunk);
  }
}
