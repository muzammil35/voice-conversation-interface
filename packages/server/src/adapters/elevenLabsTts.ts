import type { AudioChunk, TTS } from "@voice-agent/core";
import { SAMPLE_RATE } from "../constants";

const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM"; // ElevenLabs premade voice "Rachel"
const MODEL_ID = "eleven_flash_v2_5"; // lowest first-byte latency of ElevenLabs' streaming models

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * ElevenLabs streaming TTS. Requests raw `pcm_16000` output so the bytes
 * ElevenLabs sends are exactly the `AudioChunk` shape the core `TTS`
 * interface promises (no container/codec, no resampling at any hop in the
 * pipeline — see `constants.ts`).
 */
export class ElevenLabsTts implements TTS {
  constructor(private apiKey: string, private voiceId = DEFAULT_VOICE_ID) {}

  async *synthesizeStream(text: string): AsyncIterable<AudioChunk> {
    const url =
      `https://api.elevenlabs.io/v1/text-to-speech/${this.voiceId}/stream` +
      `?output_format=pcm_${SAMPLE_RATE}`;

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": this.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        model_id: MODEL_ID,
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`ElevenLabs TTS request failed: ${res.status} ${await res.text()}`);
    }

    const reader = res.body.getReader();
    // HTTP chunk boundaries from reader.read() are arbitrary byte offsets —
    // nothing guarantees they land on a 2-byte PCM16 sample boundary. Each
    // chunk here becomes its own WS frame, decoded independently on the
    // client as `new Int16Array(...)`, so a chunk with an odd byte length
    // would shift every sample after the split by one byte (audible as
    // harsh noise, not just a click at the boundary). Carry any trailing
    // odd byte over to the next chunk so every yielded chunk stays aligned.
    let carry: Uint8Array | null = null;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.length === 0) continue;

        const combined: Uint8Array = carry ? concat(carry, value) : value;
        carry = null;
        if (combined.length % 2 !== 0) {
          carry = combined.subarray(combined.length - 1);
          yield combined.subarray(0, combined.length - 1);
        } else {
          yield combined;
        }
      }
      if (carry && carry.length > 0) yield carry;
    } finally {
      reader.releaseLock();
    }
  }
}
