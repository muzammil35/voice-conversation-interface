import type WebSocket from "ws";
import type { AudioChunk, AudioStream } from "@voice-agent/core";

/**
 * Adapts incoming binary WS frames (raw PCM16 mic audio) into the
 * `AudioStream` shape the core `STT` interface expects. Ends when the
 * socket closes; a receive error propagates as a thrown error out of the
 * iterator so it surfaces through the bridge's normal error handling.
 */
export function audioStreamFromWs(ws: WebSocket): AudioStream {
  const chunks: AudioChunk[] = [];
  const waiters: Array<(result: IteratorResult<AudioChunk>) => void> = [];
  let closed = false;
  let error: unknown;

  const push = (chunk: AudioChunk) => {
    const waiter = waiters.shift();
    if (waiter) waiter({ value: chunk, done: false });
    else chunks.push(chunk);
  };

  const finish = (err?: unknown) => {
    if (closed) return;
    closed = true;
    error = err;
    while (waiters.length > 0) {
      waiters.shift()!({ value: undefined as unknown as AudioChunk, done: true });
    }
  };

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary) return; // control messages are handled separately by the caller
    push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  });
  ws.on("close", () => finish());
  ws.on("error", (err) => finish(err));

  return {
    [Symbol.asyncIterator](): AsyncIterator<AudioChunk> {
      return {
        next(): Promise<IteratorResult<AudioChunk>> {
          if (chunks.length > 0) return Promise.resolve({ value: chunks.shift()!, done: false });
          if (closed) {
            if (error) return Promise.reject(error);
            return Promise.resolve({ value: undefined as unknown as AudioChunk, done: true });
          }
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
}
