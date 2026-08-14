import type { TTS } from "../interfaces/tts";
import type { AudioChunk } from "../types";
import { sleep } from "./sleep";

export interface FakeTtsOptions {
  chunkCount?: number;
  delayMs?: number;
  /** Throw after emitting this many chunks (1-indexed), on every call. */
  errorAtChunk?: number;
}

/**
 * Silent TTS: yields empty PCM frames instead of real audio. Tracks
 * cumulative chunks actually yielded and how many synthesizeStream calls
 * were made, so tests can assert the bridge stopped pulling from the
 * iterator immediately on interrupt rather than draining it.
 */
export class FakeTts implements TTS {
  public chunksYielded = 0;
  public callCount = 0;
  public calls: string[] = [];

  constructor(private opts: FakeTtsOptions = {}) {}

  async *synthesizeStream(text: string): AsyncIterable<AudioChunk> {
    this.callCount++;
    this.calls.push(text);
    const count = this.opts.chunkCount ?? 3;
    for (let i = 0; i < count; i++) {
      if (this.opts.delayMs) await sleep(this.opts.delayMs);
      this.chunksYielded++;
      yield new Uint8Array(4);
      if (this.opts.errorAtChunk === i + 1) {
        throw new Error("fake TTS provider hiccup");
      }
    }
  }
}
