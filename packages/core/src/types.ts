/** Raw PCM16 mono audio frame. */
export type AudioChunk = Uint8Array;

export type AudioStream = AsyncIterable<AudioChunk>;

export interface Message {
  role: "user" | "assistant";
  content: string;
}
