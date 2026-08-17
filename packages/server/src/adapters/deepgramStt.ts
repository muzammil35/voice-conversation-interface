import { createClient, LiveTranscriptionEvents } from "@deepgram/sdk";
import type { AudioStream, STT } from "@voice-agent/core";
import { SAMPLE_RATE } from "../constants";

type Event = { text: string; final: boolean };

// Deepgram's live transcript events carry two different completion flags,
// and conflating them was a real bug here (found while chasing why raising
// `endpointing` from 300ms all the way to 2000ms had no effect on the
// assistant cutting in mid-pause): `is_final` means "this segment of
// transcript has stabilized and won't be revised" — it fires repeatedly
// *while the user keeps talking*, on ordinary linguistic/segment
// boundaries, with no relation to pauses at all. `speech_final` is the one
// `endpointing` actually controls — it's true only when that many ms of
// silence was detected, i.e. the user genuinely stopped. The adapter used
// to read `is_final` as "turn complete," which is why tuning `endpointing`
// did nothing: that setting was never gating the field being read. Per
// Deepgram's own docs: "Do not use `speech_final: true` alone to capture
// full transcripts. Long utterances may have multiple `is_final: true`
// responses before `speech_final: true` is returned" — so each `is_final`
// segment's text is accumulated here, and only flushed to the Bridge as
// `final: true` (ending the turn) once `speech_final` arrives.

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
    // Silence (ms) before Deepgram sets `speech_final: true` (see the
    // is_final/speech_final note above) — the actual turn-complete signal
    // Bridge.runSttLoop dispatches on. Live-tuned; a direct trade-off
    // between pause tolerance and reply latency after a genuinely finished
    // utterance, and only meaningful now that the is_final/speech_final bug
    // above is fixed — before that fix, this number wasn't actually gating
    // the field being read at all. 1200ms: comfortably past a normal
    // mid-thought hesitation beat (natural "let me think" pauses typically
    // run 800ms-1.5s — notably longer than a plain inter-turn gap, which is
    // a different, much shorter thing: ~200-600ms for someone else jumping
    // in), while a quick "yes"/"no" still gets a near-immediate reply
    // instead of feeling stalled. Going much past ~1500ms buys pause
    // tolerance this app mostly doesn't need at direct cost to every
    // ordinary reply's latency.
    const endpointingMs = 1200;
    const connection = deepgram.listen.live({
      model: "nova-2",
      encoding: "linear16",
      sample_rate: SAMPLE_RATE,
      channels: 1,
      interim_results: true,
      endpointing: endpointingMs,
      // Redundant, independently-computed end-of-turn signal alongside
      // `speech_final` above — found necessary via live testing, where the
      // agent sometimes stayed stuck in "listening" indefinitely after the
      // user had genuinely stopped talking. Per Deepgram's own docs,
      // `speech_final` alone has two documented failure modes: background
      // noise (a fan, room tone) can read as speech-adjacent to Deepgram's
      // VAD, which blocks the silence timer `endpointing` needs from ever
      // completing; and `smart_format` (enabled below) can itself delay the
      // final flag while waiting for more audio to format things like phone
      // numbers. `UtteranceEnd` works off word-timing gaps instead of raw
      // audio silence and explicitly ignores non-speech noise — a genuinely
      // different failure mode than endpointing's, not just a duplicate
      // signal, which is why it's a real fallback and not redundant despite
      // both nominally meaning "the user stopped." Deepgram recommends
      // pairing both and acting on whichever arrives first; see the
      // Transcript/UtteranceEnd handlers below, which both funnel through
      // flushTurn().
      //
      // MUST stay strictly greater than `endpointingMs` — this is a hard
      // Deepgram requirement, not just a tuning preference (confirmed via
      // Deepgram's own docs/community answers), and it's exactly what broke
      // here previously: with endpointingMs raised but this hardcoded lower,
      // UtteranceEnd fired *first* on every long pause, silently
      // undercutting endpointingMs regardless of how high it was raised.
      // Derived from endpointingMs, not a second independent literal, so
      // tuning one can't silently break that invariant again. +1000ms
      // margin (not the earlier +2000): this is a failure-mode backstop for
      // when speech_final gets defeated by noise or smart_format, not
      // something that should usually be the deciding signal — it only
      // needs enough headroom that speech_final reliably wins the race in
      // the normal case, not extra padding on top of that.
      utterance_end_ms: endpointingMs + 1000,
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
    // Accumulates finalized (`is_final: true`) segment text across one
    // utterance — Deepgram closes and restarts a segment at each internal
    // stabilization boundary, well before `speech_final`/`UtteranceEnd`
    // fires, so each segment's transcript covers only that slice, not the
    // whole utterance (see the doc comment above `Event`). Reset once the
    // turn is flushed as the turn-ending event.
    let accumulated = "";
    // Shared by both end-of-turn signals (speech_final and UtteranceEnd —
    // see utterance_end_ms's doc comment above for why there are two).
    // `segment` is the new text (if any) carried by whichever event fired;
    // UtteranceEnd never carries one, so its call site always passes "".
    // A no-op if `accumulated` is already empty and there's no new segment
    // either — e.g. the second of the two signals to arrive for the same
    // boundary, since flushing the first already reset it.
    const flushTurn = (segment: string) => {
      const full = segment ? (accumulated ? `${accumulated} ${segment}` : segment) : accumulated;
      accumulated = "";
      if (full) push({ text: full, final: true });
    };
    connection.on(LiveTranscriptionEvents.Transcript, (data) => {
      const segment: string = data.channel?.alternatives?.[0]?.transcript ?? "";

      if (data.speech_final) {
        flushTurn(segment);
        return;
      }
      if (!segment) return; // Deepgram sends empty interims/finals for pure-silence windows

      if (data.is_final) {
        accumulated = accumulated ? `${accumulated} ${segment}` : segment;
        // Not the real turn end — keep the live transcript showing the full
        // utterance-so-far (see transcript.ts: user deltas replace, not
        // append, so this must stay cumulative) without ending the turn.
        push({ text: accumulated, final: false });
      } else {
        const full = accumulated ? `${accumulated} ${segment}` : segment;
        push({ text: full, final: false });
      }
    });
    // No transcript of its own (just a word-timing marker) — flush whatever
    // is_final segments have already accumulated. See utterance_end_ms's
    // doc comment above for why this exists alongside speech_final.
    connection.on(LiveTranscriptionEvents.UtteranceEnd, () => flushTurn(""));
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
