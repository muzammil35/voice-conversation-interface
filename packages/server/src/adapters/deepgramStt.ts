import { createClient, LiveTranscriptionEvents } from "@deepgram/sdk";
import type { AudioStream, STT } from "@voice-agent/core";
import { SAMPLE_RATE } from "../constants";

type Event = { text: string; final: boolean };

/**
 * Deepgram streaming STT. Bridges Deepgram's event-emitter live client into
 * the pull-based `AsyncIterable` the core `STT` interface expects: a small
 * queue collects `Transcript` events while a separate loop pumps the input
 * `AudioStream` into the socket, so sending and receiving run concurrently.
 */
export class DeepgramStt implements STT {
  constructor(private apiKey: string) {}

  transcribeStream(audio: AudioStream): AsyncIterable<Event> {
    const deepgram = createClient(this.apiKey);
    const connection = deepgram.listen.live({
      model: "nova-2",
      encoding: "linear16",
      sample_rate: SAMPLE_RATE,
      channels: 1,
      interim_results: true,
      endpointing: 300,
      smart_format: true,
    });

    const buffered: Event[] = [];
    const waiters: Array<(r: IteratorResult<Event>) => void> = [];
    let closed = false;
    let error: unknown;

    const push = (event: Event) => {
      const waiter = waiters.shift();
      if (waiter) waiter({ value: event, done: false });
      else buffered.push(event);
    };
    const finish = (err?: unknown) => {
      if (closed) return;
      closed = true;
      error = err;
      while (waiters.length > 0) waiters.shift()!({ value: undefined as unknown as Event, done: true });
    };

    connection.on(LiveTranscriptionEvents.Open, () => {
      void (async () => {
        try {
          for await (const chunk of audio) {
            if (closed) return;
            connection.send(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
          }
        } catch (err) {
          finish(err);
          return;
        }
        if (connection.getReadyState() === 1) connection.requestClose();
      })();
    });
    connection.on(LiveTranscriptionEvents.Transcript, (data) => {
      const text: string = data.channel?.alternatives?.[0]?.transcript ?? "";
      if (!text) return; // Deepgram sends empty finals for pure-silence windows
      push({ text, final: Boolean(data.is_final) });
    });
    connection.on(LiveTranscriptionEvents.Error, (err) => finish(err));
    connection.on(LiveTranscriptionEvents.Close, () => finish());

    return {
      [Symbol.asyncIterator](): AsyncIterator<Event> {
        return {
          next(): Promise<IteratorResult<Event>> {
            if (buffered.length > 0) return Promise.resolve({ value: buffered.shift()!, done: false });
            if (closed) {
              if (error) return Promise.reject(error);
              return Promise.resolve({ value: undefined as unknown as Event, done: true });
            }
            return new Promise((resolve) => waiters.push(resolve));
          },
          return(): Promise<IteratorResult<Event>> {
            // Caller stopped iterating early (e.g. session ended) — tear the socket down.
            if (connection.getReadyState() === 1) connection.requestClose();
            finish();
            return Promise.resolve({ value: undefined as unknown as Event, done: true });
          },
        };
      },
    };
  }
}
