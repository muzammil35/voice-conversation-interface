import type { BridgeState, EarconSound, TranscriptDelta } from "@voice-agent/core";

/**
 * Mirrors packages/server/src/wireProtocol.ts. Duplicated rather than
 * shared because the server package isn't browser-safe to import (it pulls
 * in `ws`/`node:http`); only these two small type unions need to stay in
 * sync, everything else (BridgeState, EarconSound, TranscriptDelta) comes
 * straight from @voice-agent/core as `import type`, so it's erased at
 * build time and never actually bundled.
 */
export type ClientMessage = { type: "interrupt" } | { type: "played"; seq: number };

export type ServerMessage =
  | { type: "state"; state: BridgeState }
  | { type: "transcript"; delta: TranscriptDelta }
  | { type: "earcon"; sound: EarconSound }
  | { type: "error"; message: string };

export function parseServerMessage(raw: string): ServerMessage | null {
  try {
    const msg = JSON.parse(raw);
    if (msg && typeof msg.type === "string") return msg as ServerMessage;
    return null;
  } catch {
    return null;
  }
}
