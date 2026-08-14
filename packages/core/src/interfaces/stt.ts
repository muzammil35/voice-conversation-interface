import type { AudioStream } from "../types";

export interface STT {
  transcribeStream(audio: AudioStream): AsyncIterable<{ text: string; final: boolean }>;
}
