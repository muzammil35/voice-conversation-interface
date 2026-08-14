import type { STT } from "../interfaces/stt";
import type { AudioStream } from "../types";
import { sleep } from "./sleep";

export interface FakeSttEvent {
  text: string;
  final: boolean;
  /** Delay before this event is emitted, relative to the previous one. */
  delayMs?: number;
}

/**
 * Scripted STT: ignores the input audio stream entirely and replays a fixed
 * sequence of partial/final transcript events, optionally with gaps
 * (to exercise endpointing) and an injected mid-stream error (to exercise
 * the failure path).
 */
export class FakeStt implements STT {
  constructor(
    private script: FakeSttEvent[],
    private errorAtIndex?: number,
  ) {}

  async *transcribeStream(_audio: AudioStream): AsyncIterable<{ text: string; final: boolean }> {
    for (let i = 0; i < this.script.length; i++) {
      const event = this.script[i];
      if (event.delayMs) await sleep(event.delayMs);
      yield { text: event.text, final: event.final };
      if (this.errorAtIndex === i) {
        throw new Error("fake STT provider hiccup");
      }
    }
  }
}
