import type WebSocket from "ws";
import type { AudioChunk, BridgeOutput, BridgeState, EarconSound, TranscriptDelta } from "@voice-agent/core";
import type { ServerMessage } from "./wireProtocol";

/** Forwards everything the Bridge emits to one client over its WebSocket. */
export class WsBridgeOutput implements BridgeOutput {
  constructor(private ws: WebSocket) {}

  onStateChange(state: BridgeState): void {
    this.send({ type: "state", state });
  }

  onTranscriptDelta(delta: TranscriptDelta): void {
    this.send({ type: "transcript", delta });
  }

  onEarcon(sound: EarconSound): void {
    this.send({ type: "earcon", sound });
  }

  onAudioChunk(chunk: AudioChunk): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(chunk);
  }

  private send(msg: ServerMessage): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
