import type { LLM } from "../interfaces/llm";
import type { Message } from "../types";
import { sleep } from "./sleep";

export interface FakeLlmOptions {
  chunks: string[];
  delayMs?: number;
  /** Throw after emitting this many chunks (1-indexed). */
  errorAfterChunks?: number;
}

/** Canned, chunked reply — ignores the input messages beyond recording them. */
export class FakeLlm implements LLM {
  public calls: Message[][] = [];

  constructor(private opts: FakeLlmOptions) {}

  async *respond(messages: Message[]): AsyncIterable<{ text: string }> {
    this.calls.push(messages);
    for (let i = 0; i < this.opts.chunks.length; i++) {
      if (this.opts.delayMs) await sleep(this.opts.delayMs);
      yield { text: this.opts.chunks[i] };
      if (this.opts.errorAfterChunks === i + 1) {
        throw new Error("fake LLM provider hiccup");
      }
    }
  }
}
