import type { BridgeOutput, BridgeState, EarconSound, TranscriptDelta } from "../../src/bridge/output";
import type { AudioChunk } from "../../src/types";

export class RecordingOutput implements BridgeOutput {
  states: BridgeState[] = [];
  transcript: TranscriptDelta[] = [];
  earcons: EarconSound[] = [];
  audioChunks: AudioChunk[] = [];
  private seq = 0;

  onStateChange(state: BridgeState): void {
    this.states.push(state);
  }
  onTranscriptDelta(delta: TranscriptDelta): void {
    this.transcript.push(delta);
  }
  onEarcon(sound: EarconSound): void {
    this.earcons.push(sound);
  }
  onAudioChunk(chunk: AudioChunk): number {
    this.audioChunks.push(chunk);
    return ++this.seq;
  }
  // No real ack channel here — just reproduces the old sleep-based estimate
  // by waiting out the full timeout every time (see BridgeOutput.waitForPlayback's
  // doc comment). Bridge.paceForPlayback races this against turn.whenAborted(),
  // so an interrupt() mid-wait still cuts it short in tests exactly like before.
  waitForPlayback(_seq: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, timeoutMs));
  }
}
