import type { AudioChunk } from "../types";

export interface TTS {
  synthesizeStream(text: string): AsyncIterable<AudioChunk>;
}
