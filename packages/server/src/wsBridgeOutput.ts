import type WebSocket from "ws";
import type { AudioChunk, BridgeOutput, BridgeState, EarconSound, TranscriptDelta } from "@voice-agent/core";
import type { ServerMessage } from "./wireProtocol";

/** Forwards everything the Bridge emits to one client over its WebSocket. */
export class WsBridgeOutput implements BridgeOutput {
  private seq = 0;
  // Resolvers for in-flight waitForPlayback() calls, keyed by the seq
  // onAudioChunk assigned that chunk. Binary audio frames carry no envelope
  // (see wireProtocol.ts — audio is the hot path), so this seq is never sent
  // alongside the chunk itself; it's implicit. The client independently
  // assigns its own local seq to each binary frame in the order it receives
  // them (see useVoiceSession.ts's audioSeqRef) — since onAudioChunk is
  // called once per ws.send() in send order and WS preserves per-connection
  // message order, the server's seq here and the client's seq there count
  // the exact same stream in lockstep without ever needing to be carried on
  // the wire.
  private pending = new Map<number, () => void>();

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

  onAudioChunk(chunk: AudioChunk): number {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(chunk);
    return ++this.seq;
  }

  // ACK_SLACK_MS pads the caller's plain byte-length timeout estimate before
  // this actually gives up on the real ack and falls back to it — a genuine
  // "played" ack routinely arrives somewhat later than the pure
  // playback-duration estimate (network transit both ways, plus whatever's
  // still ahead of this chunk in the client's own playback queue), and
  // should essentially always win the race while the ack channel is alive.
  // Deliberately not applied in Bridge.paceForPlayback itself — see that
  // method's doc comment for why this is this class's call to make, not a
  // core concern (RecordingOutput in tests intentionally doesn't pad).
  private static readonly ACK_SLACK_MS = 2000;

  waitForPlayback(seq: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        resolve();
      }, timeoutMs + WsBridgeOutput.ACK_SLACK_MS);
      this.pending.set(seq, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Called from index.ts's message handler on an incoming `{type:"played"}`
   * client message. The client's playedSeqRef only moves forward (see
   * useVoiceSession.ts), so one ack resolves every still-pending wait up to
   * and including this seq, not just an exact match — covers a wait that
   * started after the client had already played past it (e.g. this
   * WsBridgeOutput instance's own timeout raced ahead once already for an
   * earlier chunk in the same sentence). */
  onPlayedAck(seq: number): void {
    for (const [pendingSeq, resolve] of this.pending) {
      if (pendingSeq <= seq) {
        this.pending.delete(pendingSeq);
        resolve();
      }
    }
  }

  private send(msg: ServerMessage): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
