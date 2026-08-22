import type { BridgeState, EarconSound, TranscriptDelta } from "@voice-agent/core";

/**
 * Client <-> server wire protocol over a single WebSocket connection.
 *
 * Binary frames carry raw PCM16 mono audio in both directions (mic audio
 * up, TTS audio down) — no envelope, since audio is the hot path and JSON
 * framing every chunk would add avoidable latency and overhead.
 * Everything else (state, transcript, earcons, control) is a JSON text
 * frame. `ws` tags each incoming frame with `isBinary`, so the two never
 * need to be disambiguated by content.
 */

// ---- Client -> server (JSON text frames) ----------------------------------

// "played" acks a specific audio chunk (by the seq WsBridgeOutput assigned
// it, in send order — see that file) as actually rendered to the speaker,
// not just received. Bridge.paceForPlayback waits on these (with a
// timed-out sleep-based estimate as a fallback ceiling — see its doc
// comment) to track real playback instead of only guessing it from byte
// length.
export type ClientMessage = { type: "interrupt" } | { type: "played"; seq: number };

// ---- Server -> client (JSON text frames) -----------------------------------

export type ServerMessage =
  | { type: "state"; state: BridgeState }
  | { type: "transcript"; delta: TranscriptDelta }
  | { type: "earcon"; sound: EarconSound }
  | { type: "error"; message: string };

export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const msg = JSON.parse(raw);
    if (msg && msg.type === "interrupt") return { type: "interrupt" };
    if (msg && msg.type === "played" && typeof msg.seq === "number") return { type: "played", seq: msg.seq };
    return null;
  } catch {
    return null;
  }
}
